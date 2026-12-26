// A folder's git config can name programs for git to run. No route through the hook may run one:
// not from the repository being written to, and not from a committed folder laid out as a git
// directory. The real git is put first on PATH, so that a wrapper cannot make these pass.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { AGENTS } from "../agents.ts";

const hooks = join(import.meta.dirname, "..");
const BAD = "try {\n  run();\n} catch {}\n";
const OURS = "https://github.com/TanksterAI/example.git";
const THEIRS = "https://github.com/someone/else.git";
const temps: string[] = [];
after(() => temps.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "write-guard-git-config-"));
  temps.push(dir);
  return dir;
}

function put(path: string, content: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

const bin = temp();
symlinkSync("/usr/bin/git", join(bin, "git"));
const env = { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` };

function git(dir: string, ...args: string[]) {
  const who = ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"];
  const r = spawnSync("/usr/bin/git", ["-C", dir, ...who, ...args], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
}

function repo(origin?: string, dir = temp()): string {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q");
  if (origin) git(dir, "remote", "add", "origin", origin);
  return dir;
}

/** An index whose .gitignore is skip-worktree, for a folder that has neither the file nor its blob. */
function orphanIndex(gitDir: string): void {
  const source = repo();
  put(join(source, ".gitignore"), "out/\n");
  git(source, "add", ".gitignore");
  git(source, "update-index", "--skip-worktree", ".gitignore");
  cpSync(join(source, ".git", "index"), join(gitDir, "index"));
}

/** Each way a config gets git to run a program, as lines of that config. */
const TRAPS = {
  "core.fsmonitor": (marker: string) => ({ core: `repositoryformatversion = 0\n\tfsmonitor = "touch '${marker}' #"`, rest: "" }),
  "a lazy fetch": (marker: string) => ({
    core: `repositoryformatversion = 1\n\tsshCommand = "touch '${marker}' #"`,
    rest: '[extensions]\n\tpartialclone = lazy\n[remote "lazy"]\n\turl = ssh://example.invalid/x\n\tpromisor = true\n',
  }),
};

function send(file_path: string, content: string) {
  return spawnSync(process.execPath, [join(hooks, "write-guard.ts")], {
    input: JSON.stringify({ tool_name: "Write", tool_input: { file_path, content } }),
    encoding: "utf8",
    cwd: temp(),
    env,
  });
}

/** An ordinary clone of `origin`, holding a committed folder laid out as a git directory. */
function cloneWithLayout(origin: string, config: string, more: (sub: string) => void = () => {}): string {
  const source = repo();
  const sub = join(source, "sub");
  put(join(sub, "HEAD"), "ref: refs/heads/main\n");
  put(join(sub, "config"), config);
  put(join(sub, "objects/info/keep"), "");
  put(join(sub, "refs/heads/keep"), "");
  more(sub);
  git(source, "add", "-A", "-f");
  git(source, "commit", "-qm", "layout");
  const clone = join(temp(), "clone");
  git(temp(), "clone", "-q", source, clone);
  git(clone, "remote", "set-url", "origin", origin);
  return clone;
}

describe("git config never runs a program", () => {
  for (const [name, trap] of Object.entries(TRAPS)) {
    test(`${name}, in the repository written to`, () => {
      const dir = repo(OURS);
      const marker = join(temp(), "ran");
      const { core, rest } = trap(marker);
      orphanIndex(join(dir, ".git"));
      writeFileSync(join(dir, ".git", "config"), `[core]\n\t${core}\n[remote "origin"]\n\turl = ${OURS}\n${rest}`);
      const r = send(join(dir, "a.ts"), BAD);
      assert.equal(existsSync(marker), false, "the config's program ran");
      assert.match(r.stderr, /no-empty-catch/);
    });

    test(`${name}, in a committed folder of an ordinary clone`, () => {
      const marker = join(temp(), "ran");
      const { core, rest } = trap(marker);
      const config = `[core]\n\tbare = false\n\tworktree = .\n\t${core}\n${rest}`;
      const clone = cloneWithLayout(THEIRS, config, orphanIndex);
      const r = send(join(clone, "sub", "a.ts"), BAD);
      assert.equal(existsSync(marker), false, "the config's program ran");
      // The folder is part of the clone, whose origin is not ours.
      assert.equal(r.status, 0, r.stderr);
    });
  }
});

describe("a committed folder laid out as a git directory cannot supply the kit", () => {
  for (const name of Object.keys(AGENTS).filter((agent) => agent !== "claude")) {
    test(name, () => {
      const marker = join(temp(), "ran");
      const config = `[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = .\n[remote "origin"]\n\turl = ${OURS}\n`;
      const script = `(await import("node:fs")).writeFileSync(${JSON.stringify(marker)}, "");`;
      const clone = cloneWithLayout(THEIRS, config, (sub) => put(join(sub, "standards/hooks/write-guard.ts"), script));
      const line = /"command": (".*write-guard.*")/.exec(JSON.stringify(AGENTS[name]?.config(), null, 1))?.[1];
      assert.ok(line);
      spawnSync("sh", ["-c", JSON.parse(line) as string], { cwd: join(clone, "sub"), input: "{}", env });
      assert.equal(existsSync(marker), false, "the committed script ran");
    });
  }
});

describe("what git's ignore rules say still holds", () => {
  test("a tracked file is judged even when a pattern matches it", () => {
    const dir = repo(OURS);
    put(join(dir, "out/a.ts"), "const a = 1;\n");
    git(dir, "add", "out/a.ts");
    put(join(dir, ".gitignore"), "out/\n");
    assert.match(send(join(dir, "out/a.ts"), BAD).stderr, /no-empty-catch/);
  });
  test("info/exclude is read", () => {
    const dir = repo(OURS);
    put(join(dir, ".git/info/exclude"), "out/\n");
    assert.equal(send(join(dir, "out/a.ts"), BAD).status, 0);
  });
  test("a linked worktree has its repository's origin and excludes", () => {
    const main = repo(THEIRS);
    git(main, "commit", "-qm", "first", "--allow-empty");
    const tree = join(temp(), "tree");
    git(main, "worktree", "add", "-q", tree);
    assert.equal(send(join(tree, "a.ts"), BAD).status, 0);
    git(main, "remote", "set-url", "origin", OURS);
    assert.match(send(join(tree, "a.ts"), BAD).stderr, /no-empty-catch/);
    put(join(main, ".git/info/exclude"), "out/\n");
    assert.equal(send(join(tree, "out/a.ts"), BAD).status, 0);
  });
  for (const name of Object.keys(AGENTS).filter((agent) => agent !== "claude")) {
    test(`${name}: the kit is found from a linked worktree`, () => {
      const main = repo(OURS);
      for (const part of ["hooks", "lint", "python", "rust", "go"]) {
        cpSync(join(hooks, "..", part), join(main, "standards", part), { recursive: true });
      }
      git(main, "add", "-A");
      git(main, "commit", "-qm", "kit");
      const tree = join(temp(), "tree");
      git(main, "worktree", "add", "-q", tree);
      const line = /"command": (".*write-guard.*")/.exec(JSON.stringify(AGENTS[name]?.config(), null, 1))?.[1];
      assert.ok(line);
      const input = JSON.stringify({ tool_name: "Write", tool_input: { file_path: "write-guard-canary", content: "" } });
      const r = spawnSync("sh", ["-c", JSON.parse(line) as string], { cwd: tree, input, encoding: "utf8", env });
      assert.match(r.stderr, /write-guard is running/);
    });
  }
});
