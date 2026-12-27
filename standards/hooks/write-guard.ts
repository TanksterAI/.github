// Refuses a write that would add a finding of the shared rules, for every agent in agents.ts. The
// rules, ignore list, pins and suppression patterns are read from the files CI uses, beside this one;
// none is restated here. Each file is judged before and after the call, per rule, so existing findings
// never block and may only shrink. Anything that cannot be judged is refused.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { AGENTS, REMOTE } from "./agents.ts";
import { changes, type Input } from "./changes.ts";

type Language = "typescript" | "python" | "rust" | "go";
type Finding = { rule: string; line: number; text: string; message: string };
type Target = { path: string; rel: string; top: string | null; language: Language };
type Match = { ruleId: string; severity: string; message: string; text: string; range: { start: { line: number } } };

/** Writing a file of this name is always refused: it shows whether a session runs the hook. */
export const CANARY = "write-guard-canary";
const root = join(import.meta.dirname, "..");
/** ast-grep loads the sgconfig.yml it finds from its folder up, custom libraries included: give it ours. */
const AT_HOME = join(root, "lint", "ast-grep", "typescript");
const read = (path: string): string => readFileSync(join(root, path), "utf8");

const EXTENSIONS: Record<Language, string[]> = {
  typescript: ["ts", "mts", "cts", "tsx", "js", "jsx", "mjs", "cjs"],
  python: ["py", "pyi", "py3", "bzl", "bazel"],
  rust: ["rs"],
  go: ["go"],
};

/** The first capture of `pattern` in a shared file. Throws when the file no longer says it. */
function from(file: string, pattern: RegExp): string {
  const found = pattern.exec(read(file))?.[1];
  if (!found) throw new Error(`${file} no longer holds ${pattern}`);
  return found;
}

const pin = (): string => from("python/versions.toml", /^ast-grep-cli = "([^"]+)"/m);

function run(command: string, args: string[], options: { cwd?: string; input?: string; env?: Record<string, string> } = {}) {
  // A relative PATH entry would run a program out of the folder being judged.
  const PATH = (process.env.PATH ?? "").split(delimiter).filter((entry) => isAbsolute(entry)).join(delimiter);
  const env = { ...process.env, ...options.env, PATH, LC_ALL: "C" };
  return spawnSync(command, args, { ...options, encoding: "utf8", timeout: 20_000, maxBuffer: 1 << 28, env });
}

/** ast-grep at the pinned version, from PATH only: a copy inside a repository could be anything. */
function astGrep(): string {
  if (run("ast-grep", ["--version"], { cwd: AT_HOME }).stdout?.trim() === `ast-grep ${pin()}`) return "ast-grep";
  throw new Error(`ast-grep ${pin()} is not installed. Run: npm install -g @ast-grep/cli@${pin()}  then try again.`);
}

function matches(command: string, args: string[], options: { cwd?: string; input?: string }): Match[] {
  const r = run(command, ["scan", ...args, "--json=stream"], { cwd: AT_HOME, ...options });
  // 1 is a run with error findings. Anything else, or 1 with no report, means the rules did not run.
  if (r.status !== 0 && !(r.status === 1 && r.stdout)) throw new Error(`ast-grep did not run: ${r.error?.message ?? r.stderr}`);
  return r.stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Match);
}

const listed = new Map<string, boolean>();

/** Whether the repository's allow-list lets this Rust file hold `unsafe`, as CI's script reads it. */
function allowed(top: string | null, rel: string): boolean {
  if (!top) return false;
  const key = join(top, rel);
  const known = listed.get(key);
  if (known !== undefined) return known;
  const args = [join(root, "rust", "unsafe-allowlist.py"), join(top, "unsafe-allowlist.txt")];
  const r = run("python3", args, { input: JSON.stringify([{ file: rel }]) });
  if (r.status !== 0 && r.status !== 1) throw new Error(`unsafe-allowlist.py did not run: ${r.error?.message ?? r.stderr}`);
  listed.set(key, !r.stderr.includes(`unsafe-allowlist: ${rel}: unsafe code, but not in the allow-list`));
  return listed.get(key) === true;
}

/** The rules over one file, laid out in an empty folder as it sits in its repository. */
function ruleFindings(command: string, { rel, language, top }: Target, content: string): Finding[] {
  const dir = mkdtempSync(join(tmpdir(), "write-guard-"));
  try {
    mkdirSync(join(dir, dirname(rel)), { recursive: true });
    writeFileSync(join(dir, rel), content);
    // TypeScript is scanned as lint/counts.mjs does it, the others as their `ast` commands do.
    const options =
      language === "typescript"
        ? (JSON.parse(read("lint/lint.config.json")) as { ignore: string[] }).ignore.flatMap((glob) => [
            "--globs",
            `!${glob.includes("/") ? glob : `/${glob}`}`,
          ])
        : ["hidden", "dot", "exclude", "global", "parent", "vcs"].flatMap((kind) => ["--no-ignore", kind]);
    const config = join(root, "lint", "ast-grep", language, "sgconfig.yml");
    return matches(command, ["-c", config, ...options, "."], { cwd: dir })
      .filter((m) => language === "typescript" || m.severity === "error" || (m.ruleId === "unsafe-code" && !allowed(top, rel)))
      .map((m) => ({ rule: m.ruleId, line: m.range.start.line + 1, text: m.text, message: m.message }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Suppressions CI refuses: they can switch off the very rule that would report them. */
async function suppressions(command: string, language: Language, content: string): Promise<Finding[]> {
  const found = (line: number, text: string, message: string): Finding => ({ rule: "suppression", line, text, message });
  if (language !== "typescript") {
    const pattern =
      language === "python"
        ? ["-E", from("python/commands.toml", /'(#[^']*ast-grep-ignore[^']*)'/)]
        : ["-F", from(`${language}/commands.toml`, /grep -HnaF ([\w-]+)/)];
    const r = run("grep", ["-na", ...pattern], { input: content });
    if (r.status !== 0 && r.status !== 1) throw new Error(`grep did not run: ${r.error?.message ?? r.stderr}`);
    return r.stdout.split("\n").filter(Boolean).map((hit) => {
      const [line, ...text] = hit.split(":");
      return found(Number(line), text.join(":"), "This suppression is refused by the language's `ast` command.");
    });
  }
  const comments = matches(command, ["--stdin", "--inline-rules", "{id: c, language: Tsx, rule: {kind: comment}}"], {
    input: content,
  }).map((m) => ({ line: m.range.start.line + 1, value: m.text.replace(/^\/[/*]|\*\/$/g, "") }));
  // The ESLint rule itself, given the comments ast-grep read.
  const { house } = await import("../lint/house.mjs" as string);
  const out: Finding[] = [];
  house.rules["suppression-reason"]
    .create({
      sourceCode: { getAllComments: () => comments },
      report: ({ node }: { node: (typeof comments)[number] }) =>
        out.push(found(node.line, node.value, "A suppression needs the rule and a reason in words.")),
    })
    .Program();
  // The directives ban-ts-comment refuses outright.
  const banned = [...read("lint/eslint.shared.mjs").matchAll(/'(ts-[\w-]+)': true/g)].map((m) => m[1]);
  if (banned.length === 0) throw new Error("lint/eslint.shared.mjs no longer lists banned directives");
  const directive = new RegExp(`^[\\s/*]*@(?:${banned.join("|")})\\b`);
  return [
    ...out,
    ...comments.filter((c) => directive.test(c.value)).map((c) => found(c.line, c.value, "This directive is banned.")),
  ];
}

/** What the call adds: per rule, only when the count rises. */
function added(before: Finding[], after: Finding[]): Finding[] {
  const count = (list: Finding[], rule: string) => list.filter((f) => f.rule === rule).length;
  return [...new Set(after.map((f) => f.rule))]
    .filter((rule) => count(after, rule) > count(before, rule))
    .flatMap((rule) => {
      const same = after.filter((f) => f.rule === rule);
      const fresh = same.filter((f) => !before.some((old) => old.rule === rule && old.text === f.text));
      return fresh.length > 0 ? fresh : same;
    });
}

/** The path with every link in it followed, whether or not the file is there yet. */
function real(path: string): string {
  if (existsSync(path)) return realpathSync(path);
  // A link to a file not there yet: the write lands where it points.
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) return real(resolve(real(dirname(path)), readlinkSync(path)));
  return join(real(dirname(path)), basename(path));
}

// No git command here reads the judged folder's config: git runs programs that a config names
// (core.fsmonitor, core.sshCommand for a lazy fetch), and a committed folder can be laid out to have one.

type Repository = { top: string; gitDir: string; common: string };

/** The work tree holding `dir`, found by its `.git`, which no commit can carry. */
function repository(dir: string): Repository | null {
  for (let top = dir; ; top = dirname(top)) {
    const dot = join(top, ".git");
    const found = statSync(dot, { throwIfNoEntry: false });
    if (found) {
      // A linked worktree or submodule has a file that names the folder.
      const gitDir = found.isDirectory() ? dot : resolve(top, /^gitdir: (.+)$/m.exec(readFileSync(dot, "utf8"))?.[1] ?? "");
      if (existsSync(join(gitDir, "HEAD"))) {
        const link = join(gitDir, "commondir");
        return { top, gitDir, common: existsSync(link) ? resolve(gitDir, readFileSync(link, "utf8").trim()) : gitDir };
      }
    }
    if (dirname(top) === top) return null;
  }
}

/** The `origin` address as the config file says it, or "" when it names none. */
function origin({ common }: Repository): string {
  const args = ["config", "--file", join(common, "config"), "--get", "remote.origin.url"];
  const r = run("git", args, { cwd: AT_HOME, env: { GIT_DIR: "/dev/null" } });
  if (r.status !== 0 && r.status !== 1) throw new Error(`git did not run: ${r.error?.message ?? r.stderr}`);
  return r.stdout.trim();
}

/**
 * git's own answer, from an empty git directory of ours that borrows the repository's index, so a
 * tracked file is never ignored, and its info/exclude. Any failure means not ignored: it is judged.
 */
function ignored({ top, gitDir, common }: Repository, rel: string): boolean {
  const own = mkdtempSync(join(tmpdir(), "write-guard-git-"));
  try {
    for (const part of ["objects", "refs", "info"]) mkdirSync(join(own, part));
    writeFileSync(join(own, "HEAD"), "ref: refs/heads/none\n");
    const exclude = join(common, "info", "exclude");
    if (existsSync(exclude)) copyFileSync(exclude, join(own, "info", "exclude"));
    // The settings off here could only come from the user's own config; no missing object is fetched.
    const args = ["-c", "core.fsmonitor=false", "--git-dir", own, "--work-tree", top, "check-ignore", "-q", "--", rel];
    const env = { GIT_INDEX_FILE: join(gitDir, "index"), GIT_ALLOW_PROTOCOL: "none" };
    return run("git", args, { cwd: top, env }).status === 0;
  } finally {
    rmSync(own, { recursive: true, force: true });
  }
}

/**
 * How a repository that is not ours asks to be judged: a file of this name at its top. It is only looked
 * for, never read or run: the guard and its rules stay the ones beside this file.
 */
export const OPT_IN = ".write-guard";
const optedIn = ({ top }: Repository): boolean => statSync(join(top, OPT_IN), { throwIfNoEntry: false })?.isFile() === true;

/** The file to judge, or null when CI would not: another language, another owner who has not opted in, or git-ignored. */
function target(filePath: string): Target | null {
  const path = real(resolve(filePath));
  const extension = extname(path).slice(1);
  const language = (Object.keys(EXTENSIONS) as Language[]).find((l) => EXTENSIONS[l].includes(extension));
  if (!language) return null;
  let dir = dirname(path);
  while (!existsSync(dir)) dir = dirname(dir);
  const found = repository(dir);
  if (!found) return { path, rel: join(basename(dirname(path)), basename(path)), top: null, language };
  // No origin is a new repository of ours; any other address is one CI does not scan, unless it asks.
  const url = origin(found);
  if (url && !new RegExp(REMOTE, "i").test(url) && !optedIn(found)) return null;
  const rel = relative(found.top, path);
  return ignored(found, rel) ? null : { path, rel, top: found.top, language };
}

async function findings(command: string, file: Target, content: string): Promise<Finding[]> {
  return [...ruleFindings(command, file, content), ...(await suppressions(command, file.language, content))];
}

export async function judge(input: Input): Promise<string | null> {
  const base = input.cwd ?? input.workspaceRoot ?? input.workspacePaths?.[0] ?? process.cwd();
  const written = new Map<string, () => string>();
  const refusals: string[] = [];
  for (const { from, to, after } of changes(input)) {
    const [source, destination] = [resolve(base, from), resolve(base, to)];
    if (basename(destination) === CANARY) return "write-guard is running: this write was refused on purpose.";
    const previous = written.get(source) ?? (() => (existsSync(source) ? readFileSync(source, "utf8").replaceAll("\r\n", "\n") : ""));
    // Worked out only when asked: a file CI does not read is not refused for text this hook cannot apply.
    let done: string | undefined;
    const next = (): string => (done ??= after(previous()));
    written.set(destination, next);
    const file = target(destination);
    if (!file) continue;
    const [before, content] = [previous(), next()];
    const command = astGrep();
    // A file moved in from where CI does not look brings no debt with it.
    const old = source === destination ? file : target(source);
    const fresh = added(old ? await findings(command, old, before) : [], await findings(command, file, content));
    refusals.push(...fresh.map((f) => `  ${file.rel}:${f.line} ${f.rule}: ${f.message}`));
  }
  if (refusals.length === 0) return null;
  return [
    "write-guard refused this write: it would add findings that the shared rules refuse.",
    ...refusals.slice(0, 20),
    "Fix the code and write it again. Do not write it another way.",
  ].join("\n");
}

async function main(name = "claude"): Promise<void> {
  const agent = AGENTS[name];
  if (!agent) throw new Error(`no agent named ${name} in agents.ts`);
  let refusal: string | null;
  try {
    const input = JSON.parse(readFileSync(0, "utf8") || "{}") as Input;
    if ((input.hook_event_name ?? input.hookEventName) === "SessionStart") {
      process.stdout.write(
        `write-guard: a write that adds a finding of the shared rules is refused. It needs ast-grep ${pin()} ` +
          `(npm install -g @ast-grep/cli@${pin()}). Shell writes are not judged here; CI is the gate.\n`,
      );
      return;
    }
    refusal = await judge(input);
  } catch (error) {
    refusal = `write-guard could not judge this call, so it is refused: ${error instanceof Error ? error.message : error}`;
  }
  const { stdout, status } = refusal ? agent.deny(refusal) : agent.allow;
  if (refusal) process.stderr.write(`${refusal}\n`);
  process.stdout.write(stdout);
  process.exitCode = status;
}

if (import.meta.main ?? process.argv[1] === import.meta.filename) {
  main(process.argv[2]).catch((error: unknown) => {
    process.stderr.write(`write-guard could not run, so this call is refused: ${error instanceof Error ? error.message : error}\n`);
    process.exitCode = 2;
  });
}
