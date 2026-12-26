// Refuses a write that would add a finding of the shared rules, for every agent in agents.ts. The
// rules, ignore list, pins and suppression patterns are read from the files CI uses, beside this one;
// none is restated here. Each file is judged before and after the call, per rule, so existing findings
// never block and may only shrink. Anything that cannot be judged is refused.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { AGENTS } from "./agents.ts";
import { changes, type Input } from "./changes.ts";

type Language = "typescript" | "python" | "rust" | "go";
type Finding = { rule: string; line: number; text: string; message: string };
type Target = { path: string; rel: string; top: string | null; language: Language };
type Match = { ruleId: string; severity: string; message: string; text: string; range: { start: { line: number } } };

export const OWNERS = ["TanksterAI", "rishitank"];
/** Writing a file of this name is always refused: it shows whether a session runs the hook. */
export const CANARY = "write-guard-canary";
const root = join(import.meta.dirname, "..");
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

function run(command: string, args: string[], options: { cwd?: string; input?: string } = {}) {
  return spawnSync(command, args, { ...options, encoding: "utf8", timeout: 20_000, maxBuffer: 1 << 28, env: { ...process.env, LC_ALL: "C" } });
}

/** ast-grep at the pinned version: the one on PATH, else the repository's own install. */
function astGrep(top: string | null): string {
  const found = ["ast-grep", ...(top ? [join(top, "node_modules", ".bin", "ast-grep")] : [])].find(
    (name) => run(name, ["--version"]).stdout?.trim() === `ast-grep ${pin()}`,
  );
  if (found) return found;
  throw new Error(`ast-grep ${pin()} is not installed. Run: npm install -g @ast-grep/cli@${pin()}  then try again.`);
}

function matches(command: string, args: string[], options: { cwd?: string; input?: string }): Match[] {
  const r = run(command, ["scan", ...args, "--json=stream"], options);
  // 1 is a run with error findings. Anything else, or 1 with no report, means the rules did not run.
  if (r.status !== 0 && !(r.status === 1 && r.stdout)) throw new Error(`ast-grep did not run: ${r.error?.message ?? r.stderr}`);
  return r.stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Match);
}

/** Whether the repository's allow-list lets this Rust file hold `unsafe`, as CI's script reads it. */
function allowed(top: string | null, rel: string): boolean {
  if (!top) return false;
  const args = [join(root, "rust", "unsafe-allowlist.py"), join(top, "unsafe-allowlist.txt")];
  const r = run("python3", args, { input: JSON.stringify([{ file: rel }]) });
  if (r.status !== 0 && r.status !== 1) throw new Error(`unsafe-allowlist.py did not run: ${r.error?.message ?? r.stderr}`);
  return !r.stderr.includes(`unsafe-allowlist: ${rel}: unsafe code, but not in the allow-list`);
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
  return existsSync(path) ? realpathSync(path) : join(real(dirname(path)), basename(path));
}

function git(dir: string, ...args: string[]) {
  return run("git", ["-C", dir, ...args]);
}

/** The file to judge, or null when CI would not: another language, another owner, or git-ignored. */
function target(filePath: string): Target | null {
  const path = real(resolve(filePath));
  const extension = extname(path).slice(1);
  const language = (Object.keys(EXTENSIONS) as Language[]).find((l) => EXTENSIONS[l].includes(extension));
  if (!language) return null;
  let dir = dirname(path);
  while (!existsSync(dir)) dir = dirname(dir);
  const found = git(dir, "rev-parse", "--show-toplevel");
  if (found.error) throw new Error(`git did not run: ${found.error.message}`);
  if (found.status !== 0) return { path, rel: join(basename(dirname(path)), basename(path)), top: null, language };
  const top = found.stdout.trim();
  const url = git(top, "remote", "get-url", "origin").stdout.trim();
  const owner = /(?:github\.com(?::\d+)?[:/]|\/git\/)([^/]+)\/[^/]+$/i.exec(url)?.[1]?.toLowerCase();
  if (owner && !OWNERS.some((o) => o.toLowerCase() === owner)) return null;
  const rel = relative(top, path);
  return git(top, "check-ignore", "-q", "--", rel).status === 0 ? null : { path, rel, top, language };
}

async function findings(command: string, file: Target, content: string): Promise<Finding[]> {
  return [...ruleFindings(command, file, content), ...(await suppressions(command, file.language, content))];
}

export async function judge(input: Input): Promise<string | null> {
  const base = input.cwd ?? input.workspaceRoot ?? input.workspacePaths?.[0] ?? process.cwd();
  const written = new Map<string, string>();
  const refusals: string[] = [];
  for (const { from, to, after } of changes(input)) {
    const [source, destination] = [resolve(base, from), resolve(base, to)];
    if (basename(destination) === CANARY) return "write-guard is running: this write was refused on purpose.";
    const file = target(destination);
    if (!file) continue;
    const before = written.get(source) ?? (existsSync(source) ? readFileSync(source, "utf8").replaceAll("\r\n", "\n") : "");
    const content = after(before);
    written.set(destination, content);
    const command = astGrep(file.top);
    // A file moved in from where CI does not look brings no debt with it.
    const old = source === destination ? file : target(source);
    const fresh = added(old ? await findings(command, old, before) : [], await findings(command, file, content));
    refusals.push(...fresh.map((f) => `  ${file.rel}:${f.line} ${f.rule}: ${f.message}`));
  }
  if (refusals.length === 0) return null;
  return [
    "write-guard refused this write: it would add findings that CI refuses.",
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
