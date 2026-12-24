// One hook for every event: it tells the session the rule, and refuses the tool
// calls that would add JavaScript. Claude Code and Codex both run it: exit 2
// blocks the call and hands stderr back to the agent. A check that cannot run
// refuses too: hooks.json turns any other failure into exit 2.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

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

const rule = JSON.parse(readFileSync(join(import.meta.dirname, "..", "rule.json"), "utf8")) as Rule;
const extension = `(?:${rule.extensions.join("|")})`;
const isJavaScript = new RegExp(`\\.${extension}$`, "i");
const owners = rule.owners.map((o) => o.toLowerCase());

/** Git's answer. Throws when it has none, so the call is refused. */
function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args[0]} failed in ${cwd}: ${r.error?.message ?? r.stderr.trim()}`);
  return r.stdout.trim();
}

/** For questions where "no" is an answer (exit 1, or a missing ref, object or remote). */
function ask(cwd: string, ...args: string[]): string | null {
  try {
    return git(cwd, ...args);
  } catch {
    return null;
  }
}

/** The top of the repository holding `dir`, or null outside one. */
function top(dir: string): string | null {
  try {
    return git(dir, "rev-parse", "--show-toplevel");
  } catch (e) {
    if (e instanceof Error && /not a git repository|must be run in a work tree/i.test(e.message)) return null;
    throw e;
  }
}

/** A repository with another owner's remote keeps its own rules. */
function ours(dir: string): boolean {
  const url = ask(dir, "remote", "get-url", "origin");
  const owner = url?.match(/github\.com[:/]([^/]+)\//i)?.[1] ?? url?.match(/\/git\/([^/]+)\/[^/]+$/)?.[1];
  return !owner || owners.includes(owner.toLowerCase());
}

/** What a pull request from here would be compared with. With no main to compare, every file is new. */
function base(dir: string): string {
  for (const ref of ["origin/HEAD", "origin/main", "origin/master"]) {
    const found = ask(dir, "merge-base", "HEAD", ref);
    if (found) return found;
  }
  return git(dir, "hash-object", "-t", "tree", "/dev/null");
}

function addsFile(path: string): boolean {
  if (!isJavaScript.test(path)) return false;
  let dir = dirname(path);
  while (!existsSync(dir)) dir = dirname(dir);
  const root = top(dir);
  if (!root) return !existsSync(path);
  if (!ours(dir)) return false;
  const inRepo = join(relative(root, dir), relative(dir, path));
  if (ask(root, "cat-file", "-e", `${base(root)}:${inRepo}`) !== null) return false;
  return ask(root, "check-ignore", "-q", inRepo) === null;
}

/** JavaScript files this working tree would add: committed, staged or untracked. */
function addedIn(dir: string): string[] {
  const root = top(dir);
  if (!root || !ours(root)) return [];
  const paths = rule.extensions.map((e) => `:(icase,glob)**/*.${e}`);
  const tracked = git(root, "diff", "--no-renames", "--diff-filter=A", "--name-only", base(root), "--", ...paths);
  const untracked = git(root, "ls-files", "--others", "--exclude-standard", "--", ...paths);
  return [...new Set(`${tracked}\n${untracked}`.split("\n").filter(Boolean))];
}

/** One shell word: quoted parts, substitutions and bare characters run together. */
const word = `((?:"[^"]*"|'[^']*'|\\$\\([^)]*\\)|\\$\\{[^}]*\\}|[^\\s;&|()<>"'])+)`;

/** The words that follow each match of `before`, with their quotes removed. */
function wordsAfter(code: string, before: string): { at: string; value: string }[] {
  const found = code.matchAll(new RegExp(`(${before})${word}`, "g"));
  return [...found].map((m) => ({ at: m[1] ?? "", value: (m[2] ?? "").replace(/["']/g, "") }));
}

/** The command without the text of its here-documents, which is data. */
function withoutHereDocuments(command: string): string {
  return command.replace(/(<<-?\s*["']?(\w+)["']?[^\n]*)\n[\s\S]*?\n\s*\2(?=\n|$)/g, "$1");
}

/** `cwd`, then each folder the command names with `cd` or `git -C`, in the order the shell reaches them. */
function folders(command: string, cwd: string): { dirs: string[]; unknown: string | undefined } {
  const dirs = [cwd];
  let here = cwd;
  let unknown: string | undefined;
  for (const { at, value } of wordsAfter(withoutHereDocuments(command), "(?:^|[;&|\\n(])\\s*cd\\s+|\\bgit\\s+-C\\s+")) {
    const dir = resolve(here, value.replace(/^~(?=\/|$)/, process.env["HOME"] ?? "~"));
    if (/[$`]/.test(value) || !existsSync(dir)) unknown ??= value;
    else dirs.push(dir);
    if (at.includes("cd")) here = dir;
  }
  return { dirs, unknown };
}

/** JavaScript targets of `>`, `>>`, `tee` and `touch`. */
function writeTargets(command: string): string[] {
  const targets = wordsAfter(withoutHereDocuments(command), "(?:>>?|\\btee(?:\\s+-a)?|\\btouch)\\s*")
    .map((t) => t.value)
    .filter((t) => isJavaScript.test(t));
  const hidden = targets.find((t) => /[$`]/.test(t));
  if (hidden) throw new Error(`Cannot check ${hidden}: name the file in full.`);
  return targets;
}

function patchTargets(patch: string): string[] {
  return [...patch.matchAll(/^\*\*\* (?:Add File|Move to): (.+)$/gm)].map((m) => (m[1] ?? "").trim());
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
  if (hook_event_name.startsWith("PostToolUse")) return folders(command, cwd).dirs.flatMap(addedIn);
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
  if (tool_name === "Write" || tool_name === "Edit") {
    const file = text(tool_input.file_path, "file_path");
    return addsFile(resolve(cwd, file)) ? [file] : [];
  }
  const shell = text(tool_input.command, "command");
  if (tool_name === "apply_patch") return patchTargets(shell).filter((p) => addsFile(resolve(cwd, p)));
  const { dirs, unknown } = folders(shell, cwd);
  const written = writeTargets(shell).filter((p) => addsFile(resolve(dirs.at(-1) ?? cwd, p)));
  if (!/\bgit\b[^\n;&|]*\s(commit|push)(?=$|[\s;&|)])/.test(shell)) return written;
  if (tool_name.endsWith("__device_bash")) {
    throw new Error("Cannot check a commit or push on the owner's computer: this hook cannot read its files.");
  }
  if (unknown) throw new Error(`Cannot check ${unknown}: name a folder that exists, in full, then commit or push.`);
  return [...written, ...dirs.flatMap(addedIn)];
}

const input = JSON.parse(readFileSync(0, "utf8")) as Input;
if (input.hook_event_name === "SessionStart") {
  console.log(rule.message);
} else {
  try {
    const found = [...new Set(offending(input))];
    if (found.length > 0) {
      console.error(`JavaScript would be added: ${found.join(", ")}\n${rule.message}`);
      process.exit(2);
    }
  } catch (e) {
    console.error(`Refused: this call could not be checked. ${e instanceof Error ? e.message : e}\n${rule.message}`);
    process.exit(2);
  }
}
