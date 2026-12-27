// One hook for every event: it tells the session the rule, and refuses the tool
// calls that would add JavaScript. Claude Code and Codex both run it: exit 2
// blocks the call and hands stderr back to the agent. A check that cannot run
// refuses too: hooks.json turns any other failure into exit 2.
import { spawnSync } from "node:child_process";
import { existsSync, globSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { actions, type Ask, type Made, type Publish, type Sent } from "./actions.ts";
import { excepted, unloaded } from "./exceptions.ts";

type Rule = { extensions: string[]; owners: string[]; message: string };
type ToolInput = {
  file_path?: string;
  command?: string;
  path?: string;
  sha?: string;
  owner?: string;
  files?: { path?: string; devicePath?: string }[];
};
type Input = { hook_event_name: string; tool_name?: string; tool_input?: ToolInput; cwd?: string };
/** Where Git is asked: a folder, and any GIT_DIR or GIT_WORK_TREE the command sets. */
type Repo = { dir: string; env: Record<string, string> };

const rule = JSON.parse(readFileSync(join(import.meta.dirname, "..", "rule.json"), "utf8")) as Rule;
const isJavaScript = new RegExp(`\\.(?:${rule.extensions.join("|")})$`, "i");
const owners = rule.owners.map((o) => o.toLowerCase());

const at = (dir: string, env: Record<string, string> = {}): Repo => ({ dir, env });

/** Git's answer. Throws when it has none, so the call is refused. */
function git({ dir, env }: Repo, ...args: string[]): string {
  const r = spawnSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    // The C locale, so that what Git says can be recognised.
    env: { ...process.env, ...env, LC_ALL: "C" },
    maxBuffer: 1 << 28,
  });
  if (r.status !== 0) throw new Error(`git ${args[0]} failed in ${dir}: ${r.error?.message ?? r.stderr.trim()}`);
  return r.stdout.replace(/\n$/, "");
}

/** For questions where "no" is an answer (exit 1, or a missing ref, object or remote). */
function ask(repo: Repo, ...args: string[]): string | null {
  try {
    return git(repo, ...args);
  } catch {
    return null;
  }
}

/** The top of the repository, or null outside one. */
function top(repo: Repo): Repo | null {
  try {
    return { ...repo, dir: git(repo, "rev-parse", "--show-toplevel") };
  } catch (e) {
    if (e instanceof Error && /not a git repository|must be run in a work tree/i.test(e.message)) return null;
    throw e;
  }
}

/** The owner a remote address names, whatever its form. */
function ownerOf(url: string): string | undefined {
  const github = /^(?:(?:ssh|https?|git):\/\/)?(?:[^@/]+@)?(?:ssh\.|www\.)?github\.com(?::\d+\/|[:/])\/?([^/]+)\//i;
  return github.exec(url)?.[1] ?? /\/git\/([^/]+)\/[^/]+$/.exec(url)?.[1];
}

/** The remotes that speak for the repository: `origin`, or every remote when none is called that. */
function remotesOf(repo: Repo): string[] {
  const names = git(repo, "remote").split("\n").filter(Boolean);
  return names.length === 0 || names.includes("origin") ? ["origin"] : names;
}

/** Where each of those remotes keeps its main branch. */
const mains = (repo: Repo): string[] => remotesOf(repo).flatMap((r) => [`${r}/HEAD`, `${r}/main`, `${r}/master`]);

/** A repository with another owner's remote keeps its own rules. */
function ours(repo: Repo): boolean {
  return remotesOf(repo).some((remote) => {
    const url = ask(repo, "remote", "get-url", remote);
    const owner = url === null ? undefined : ownerOf(url);
    return !owner || owners.includes(owner.toLowerCase());
  });
}

/**
 * The commits whose files are already there, so are not being added:
 * - the remote's main (`origin`, or each remote when none is called that), and
 *   where the branch checked (`of`) left it;
 * - a merge in progress, if what it brings in was fetched from a remote;
 * - with no remote at all, HEAD;
 * - in a shallow clone with no common commit, the commits the clone starts at.
 * A repository with a remote but nothing above has no such commit: all is new.
 */
function bases(repo: Repo, of = "HEAD"): string[] {
  const commit = (ref: string) => ask(repo, "rev-parse", "-q", "--verify", `${ref}^{commit}`);
  const head = commit(of);
  const remotes = git(repo, "remote").split("\n").filter(Boolean);
  const found: string[] = [];
  let joined = false;
  for (const ref of mains(repo)) {
    const tip = commit(ref);
    if (!tip) continue;
    found.push(tip);
    const fork = head && ask(repo, "merge-base", head, tip);
    if (fork) {
      found.push(fork);
      joined = true;
    }
  }
  const current = commit("HEAD");
  if (remotes.length === 0 && current) found.push(current);
  const merging = commit("MERGE_HEAD");
  if (merging) {
    const fetched = () => {
      const file = resolve(repo.dir, git(repo, "rev-parse", "--git-path", "FETCH_HEAD"));
      return existsSync(file) && readFileSync(file, "utf8").includes(merging);
    };
    const published = () => git(repo, "for-each-ref", "--contains", merging, "refs/remotes") !== "";
    if (remotes.length === 0 || published() || fetched()) found.push(merging);
  }
  if (!joined && head && remotes.length > 0) {
    const shallow = resolve(repo.dir, git(repo, "rev-parse", "--git-path", "shallow"));
    if (existsSync(shallow)) {
      for (const start of readFileSync(shallow, "utf8").split("\n").filter(Boolean)) {
        if (ask(repo, "merge-base", "--is-ancestor", start, head) !== null) found.push(start);
      }
    }
  }
  return [...new Set(found)];
}

function addsFile(path: string): boolean {
  if (!isJavaScript.test(path)) return false;
  let dir = dirname(path);
  while (!existsSync(dir)) dir = dirname(dir);
  const repo = top(at(dir));
  if (!repo) return !existsSync(path);
  if (!ours(repo)) return false;
  const inRepo = join(git(at(dir), "rev-parse", "--show-prefix"), relative(dir, path));
  if (bases(repo).some((base) => ask(repo, "cat-file", "-e", `${base}:${inRepo}`) !== null)) return false;
  if (excepted(declaredIn(repo)).has(inRepo)) return false;
  return ask(repo, "check-ignore", "-q", inRepo) === null;
}

/** The exception list as each main branch of the remote has it: one not yet reviewed counts for nothing. */
function declaredIn(repo: Repo): string[] {
  const remote = git(repo, "remote") !== "";
  const refs = remote ? mains(repo) : ["HEAD"];
  return refs.flatMap((ref) => ask(repo, "show", `${ref}:.github/javascript-exceptions.json`) ?? []);
}

/** JavaScript files this working tree, or one `commit` of it, would add. */
function addedIn(dir: string, env: Record<string, string> = {}, commit?: string): string[] {
  const repo = top(at(dir, env));
  if (!repo || !ours(repo)) return [];
  const javaScript = (...args: string[]) => git(repo, ...args).split("\0").filter((p) => isJavaScript.test(p));
  const here = commit
    ? javaScript("ls-tree", "-r", "-z", "--name-only", commit)
    : javaScript("ls-files", "-z", "--cached", "--others", "--exclude-standard");
  if (here.length === 0) return [];
  const there = new Set(bases(repo, commit).flatMap((base) => javaScript("ls-tree", "-r", "-z", "--name-only", base)));
  const added = [...new Set(here.filter((p) => !there.has(p)))];
  if (added.length === 0) return added;
  const declared = excepted(declaredIn(repo));
  // The loader is read from what is checked: the working tree, or the commit.
  const content = (path: string): string | null => {
    if (commit) return ask(repo, "show", `${commit}:${path}`);
    const file = join(repo.dir, path);
    return existsSync(file) ? readFileSync(file, "utf8") : null;
  };
  for (const path of added) {
    const entry = declared.get(path);
    if (entry) {
      const missing = unloaded(content, entry);
      if (missing) throw new Error(missing);
    }
  }
  return added.filter((p) => !declared.has(p));
}

/**
 * JavaScript files that the commits a push sends would add. A commit the remote
 * already holds adds nothing. A ref the hook cannot name, or one the command has
 * yet to make, could be any local one, so all of them are checked.
 */
function addedInPush(dir: string, env: Record<string, string>, sent: Sent): string[] {
  const repo = top(at(dir, env));
  if (sent.length === 0 || !repo || !ours(repo)) return [];
  const commit = (ref: string) => ask(repo, "rev-parse", "-q", "--verify", `${ref}^{commit}`);
  const every = () => [
    "HEAD",
    ...git(repo, "for-each-ref", "--format=%(refname)", "refs/heads", "refs/tags").split("\n").filter(Boolean),
  ];
  // Configured to send more than the branch checked out.
  const more =
    sent.includes("HEAD") &&
    (ask(repo, "config", "push.default") === "matching" ||
      ask(repo, "config", "--get-regexp", "^remote\\..*\\.(push|mirror)$") !== null);
  const names = (more ? [...sent, null] : sent).flatMap((ref) =>
    ref === null || (ref !== "HEAD" && commit(ref) === null) ? every() : [ref],
  );
  const commits = [...new Set(names.flatMap((ref) => commit(ref) ?? []))];
  return commits
    .filter((c) => git(repo, "for-each-ref", "--contains", c, "refs/remotes") === "")
    .flatMap((c) => addedIn(repo.dir, env, c));
}

const answers: Ask = {
  alias: (dir, env, name) => ask(at(dir, env), "config", "--get", `alias.${name}`),
  top: (dir) => ask(at(dir), "rev-parse", "--show-toplevel"),
};
/** For the owner's computer, which this hook cannot ask. */
const deaf: Ask = { alias: () => null, top: () => null };

// What Rust's `char::is_whitespace` counts: unlike `\s`, U+0085 and not U+FEFF.
// The lookbehind starts a trailing match only where a run starts, so a long line stays linear.
const padding = /^\p{White_Space}+|(?<!\p{White_Space})\p{White_Space}+$/gu;

/** The files a patch adds or renames to. As Codex does, only a newline ends a line, and each is trimmed. */
function patchTargets(patch: string): string[] {
  return patch.split("\n").flatMap((line) => /^\*\*\* (?:Add File|Move to): (.+)$/s.exec(line.replace(padding, ""))?.[1] ?? []);
}

const within = (dir: string, parent: string) => dir === parent || dir.startsWith(`${parent}/`);

function existing(dir: string): string {
  while (!existsSync(dir)) dir = dirname(dir);
  return dir;
}

/** What a commit or push would add, in a folder that is there or that the command makes. */
function published({ named, dir, env, after, sent }: Publish, made: Made[]): string[] {
  const unnamed = `Cannot check ${named}: name a folder that exists, in full, then commit or push.`;
  if (dir === null) throw new Error(unnamed);
  const covering = made.filter((m) => within(dir, m.path)).sort((a, b) => b.path.length - a.path.length);
  const there = existsSync(dir);
  if (!there && covering.length === 0) throw new Error(unnamed);
  const repo = top(at(existing(dir), env));
  const own = covering.find((m) => m.kind !== "folder" && (!there || !repo));
  const elsewhere = own?.kind === "clone" && ownerOf(own.url!) !== undefined && !owners.includes(ownerOf(own.url!)!.toLowerCase());
  if (elsewhere || (repo && !own && !ours(repo))) return [];
  if (after !== null) {
    throw new Error(
      `Cannot check ${named}: \`${after}\` runs first in the same command and could create JavaScript. ` +
        "Run it first, then commit or push in a call of its own.",
    );
  }
  if (own?.kind === "clone") {
    // Only what a server holds is known to be published.
    if (/^(?:https?|ssh|git):\/\/|^[\w.-]+@[\w.-]+:/.test(own.url!)) return [];
    throw new Error(unnamed);
  }
  if (own?.kind === "worktree") {
    const others = sent.filter((ref) => ref !== "HEAD"); // HEAD is the new worktree's own.
    return [...addedIn(own.source!, env, commitIn(own.source!, own.ref!)), ...addedInPush(own.source!, env, others)];
  }
  if (repo) return [...addedIn(repo.dir, env), ...addedInPush(repo.dir, env, sent)];
  // `git init` over a folder that is not yet a repository takes in what lies there.
  if (own?.kind === "init" && there) {
    return globSync(`**/*.{${rule.extensions.join(",")}}`, { cwd: dir, exclude: ["**/node_modules/**", "**/.git/**"] });
  }
  return [];
}

/** The commit a new worktree checks out: the ref named, or HEAD when that names none. */
function commitIn(dir: string, ref: string): string {
  return ask(at(dir), "rev-parse", "-q", "--verify", `${ref}^{commit}`) === null ? "HEAD" : ref;
}

/** What the shell command would write or publish that it must not. */
function inShell(command: string, cwd: string, device: boolean): string[] {
  let found;
  try {
    found = actions(command, cwd, device ? deaf : answers);
  } catch (e) {
    // The shell may still run what this hook cannot read, so refuse only what could matter.
    const javaScript = `\\.(?:${rule.extensions.join("|")})\\b`;
    const risky = new RegExp(device ? javaScript : `${javaScript}|\\b(?:commit|push)\\b`, "i");
    if (risky.test(command)) throw e;
    return [];
  }
  const added: string[] = [];
  for (const { name, path, dynamic, checkedFirst } of found.writes) {
    if (!isJavaScript.test(name)) continue;
    if (dynamic) throw new Error(`Cannot check ${name}: name the file in full.`);
    if (device) {
      if (checkedFirst) continue;
      throw new Error(
        `This hook cannot see the owner's computer, so cannot tell whether ${name} exists. ` +
          `To change a file that does, write: [ -f ${name} ] && … >> ${name}`,
      );
    }
    if (path === null) throw new Error(`Cannot check ${name}: its folder is not known. Name the file in full.`);
    if (addsFile(path)) added.push(name);
  }
  added.push(...found.patches.flatMap(patchTargets).filter((p) => addsFile(resolve(cwd, p))));
  // On the owner's computer this hook can read nothing, and the owner has decided
  // that commits and pushes there go ahead: Git hooks and the merge check them.
  if (!device) added.push(...found.publishes.flatMap((p) => published(p, found.made)));
  return added;
}

/** Every folder the command works in, checked once it has run. */
function afterwards(command: string, cwd: string): string[] {
  let dirs = [cwd];
  try {
    dirs = actions(command, cwd, answers).dirs;
  } catch {
    // Unreadable: the folder it started in is still worth a look.
  }
  return dirs.filter((dir) => existsSync(dir)).flatMap((dir) => addedIn(dir));
}

/** A field this hook has to read. A call without it has a shape the hook cannot check. */
function text(value: unknown, name: string): string {
  if (typeof value !== "string") throw new Error(`The call has no ${name}.`);
  return value;
}

function each(files: ToolInput["files"], name: "path" | "devicePath"): string[] {
  if (!Array.isArray(files)) throw new Error("The call has no files.");
  return files.map((f) => text(f[name], `files[].${name}`));
}

/** What this call would add, or has just added. */
function offending({ hook_event_name, tool_name = "", tool_input = {}, cwd = process.cwd() }: Input): string[] {
  const { command = "", path, sha, owner, files } = tool_input;
  if (hook_event_name.startsWith("PostToolUse")) return afterwards(command, cwd);
  if (/__(create_or_update_file|push_files)$/.test(tool_name)) {
    if (owner && !owners.includes(owner.toLowerCase())) return [];
    // A sha means the file exists. push_files cannot say, so any JavaScript in it is refused.
    if (tool_name.endsWith("push_files")) return each(files, "path").filter((p) => isJavaScript.test(p));
    const added = text(path, "path");
    return !sha && isJavaScript.test(added) ? [added] : [];
  }
  // Files copied to the owner's computer, where nothing can say whether they exist.
  if (tool_name.endsWith("__device_commit_files")) {
    return each(files, "devicePath").filter((p) => isJavaScript.test(p));
  }
  if (tool_name === "Write" || tool_name === "Edit" || /__(write_file|edit_file)$/.test(tool_name)) {
    const file = text(tool_input.file_path ?? path, "file_path");
    return addsFile(resolve(cwd, file)) ? [file] : [];
  }
  // A monitor that listens to a socket runs no command.
  if (tool_name === "Monitor" && tool_input.command === undefined) return [];
  const shell = text(tool_input.command, "command");
  if (tool_name === "apply_patch") return patchTargets(shell).filter((p) => addsFile(resolve(cwd, p)));
  return inShell(shell, cwd, tool_name.endsWith("__device_bash"));
}

const input = JSON.parse(readFileSync(0, "utf8")) as Input;
if (input.hook_event_name === "SessionStart") {
  console.log(rule.message);
} else {
  try {
    const found = [...new Set(offending(input))];
    if (found.length > 0) {
      const more = found.length > 10 ? ` and ${found.length - 10} more` : "";
      console.error(`JavaScript would be added: ${found.slice(0, 10).join(", ")}${more}\n${rule.message}`);
      process.exitCode = 2;
    }
  } catch (e) {
    console.error(`Refused: this call could not be checked. ${e instanceof Error ? e.message : e}\n${rule.message}`);
    process.exitCode = 2;
  }
}
