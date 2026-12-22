// The JavaScript ratchet on real git repositories: each case builds a base
// commit, changes the tree as a pull request would, and runs the script.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";

const SCRIPT = join(import.meta.dirname, "..", "js-ratchet.ts");
const CONFIG = ".github/js-ratchet.json";
const made: string[] = [];
after(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

interface Exception {
  path: string;
  reason: string;
}

function git(cwd: string, ...args: string[]): string {
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@t",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@t",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function write(dir: string, path: string, text = "export {};\n"): void {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
}

function config(dir: string, baseline: string[], exceptions: Exception[] = []): void {
  write(dir, CONFIG, JSON.stringify({ baseline, exceptions }));
}

function commit(dir: string, message: string): void {
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "--allow-empty", "-m", message);
}

/** A repository whose main holds `files` (and a config, unless null), on a new branch. */
function repo(
  files: string[],
  baseline: string[] | null = files,
  exceptions: Exception[] = [],
): string {
  const dir = mkdtempSync(join(tmpdir(), "js-ratchet-"));
  made.push(dir);
  git(dir, "init", "-q", "-b", "main");
  for (const f of files) write(dir, f, `// ${f}\nexport const name = ${JSON.stringify(f)};\n`);
  if (baseline) config(dir, baseline, exceptions);
  commit(dir, "base");
  git(dir, "checkout", "-q", "-b", "change");
  return dir;
}

function run(dir: string, ...args: string[]) {
  const r = spawnSync(process.execPath, [SCRIPT, ...(args.length ? args : ["--base", "main"])], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, GITHUB_ACTIONS: "" },
  });
  return { status: r.status, out: r.stdout + r.stderr };
}

/** Commit the change and run the check against main. */
function judge(dir: string) {
  commit(dir, "change");
  return run(dir);
}

function passes(dir: string): string {
  const r = judge(dir);
  assert.equal(r.status, 0, r.out);
  return r.out;
}

function fails(dir: string, ...expected: RegExp[]): void {
  const r = judge(dir);
  assert.equal(r.status, 1, r.out);
  for (const e of expected) assert.match(r.out, e);
}

test("an untouched baseline passes", () => {
  passes(repo(["a.mjs", "lib/b.js", "c.cjs"]));
});

for (const added of [
  "new.js",
  "new.mjs",
  "new.cjs",
  "deep/er/new.mjs",
  "NEW.JS",
  "new.Mjs",
  "new.cJs",
  "new.jsx",
]) {
  test(`a new ${added} fails`, () => {
    const dir = repo(["a.mjs"]);
    write(dir, added);
    fails(dir, /new JavaScript file/, new RegExp(added.replaceAll(".", "\\.")));
  });
}

test("TypeScript, JSON and names that only look like JavaScript pass", () => {
  const dir = repo(["a.mjs"]);
  for (const f of ["new.ts", "new.mts", "new.cts", "data.json", "a.mjs.md", "js", "notjs"])
    write(dir, f);
  passes(dir);
});

test("a new file fails even when the same change adds it to the baseline", () => {
  const dir = repo(["a.mjs"]);
  write(dir, "new.mjs");
  config(dir, ["a.mjs", "new.mjs"]);
  fails(dir, /new\.mjs/, /only shrinks/);
});

test("a new file fails even when the same change adds it to the exceptions", () => {
  const dir = repo(["a.mjs"]);
  write(dir, "web/widget.js");
  config(dir, ["a.mjs"], [{ path: "web/widget.js", reason: "loaded by the browser" }]);
  fails(dir, /web\/widget\.js/, /new JavaScript file/);
});

test("the baseline cannot gain an entry ahead of its file", () => {
  const dir = repo(["a.mjs"]);
  config(dir, ["a.mjs", "later.mjs"]);
  fails(dir, /later\.mjs/, /only shrinks/);
});

test("an exception agreed in an earlier change admits the file in a later one", () => {
  const dir = repo(["a.mjs"]);
  config(dir, ["a.mjs"], [{ path: "web/widget.js", reason: "loaded by the browser" }]);
  assert.match(passes(dir), /not yet present: "web\/widget\.js"/);
  git(dir, "checkout", "-q", "main");
  git(dir, "merge", "-q", "--ff-only", "change");
  git(dir, "checkout", "-q", "-b", "second");
  write(dir, "web/widget.js");
  passes(dir);
});

test("an existing file may move from the baseline to the exceptions", () => {
  const dir = repo(["a.mjs"]);
  config(dir, [], [{ path: "a.mjs", reason: "shipped inside the package" }]);
  passes(dir);
});

test("a renamed file is a new file", () => {
  const dir = repo(["a.mjs"]);
  git(dir, "mv", "a.mjs", "b.mjs");
  config(dir, ["b.mjs"]);
  fails(dir, /b\.mjs/, /new JavaScript file/);
});

test("a rename that only changes case is a new file", () => {
  const dir = repo(["a.mjs"]);
  git(dir, "mv", "-f", "a.mjs", "A.mjs");
  config(dir, ["A.mjs"]);
  fails(dir, /A\.mjs/);
});

test("a TypeScript file renamed to JavaScript fails", () => {
  const dir = repo(["a.mjs"]);
  write(dir, "x.ts");
  commit(dir, "ts");
  git(dir, "mv", "x.ts", "x.mjs");
  fails(dir, /x\.mjs/);
});

test("a copy of a baselined file fails", () => {
  const dir = repo(["a.mjs"]);
  write(dir, "copy/a.mjs", '// a.mjs\nexport const name = "a.mjs";\n');
  fails(dir, /copy\/a\.mjs/);
});

test("a symbolic link with a JavaScript name fails", () => {
  const dir = repo(["a.mjs"]);
  symlinkSync("a.mjs", join(dir, "link.mjs"));
  fails(dir, /link\.mjs/);
});

test("odd names are read whole", () => {
  const dir = repo(["a.mjs"]);
  write(dir, 'sp ace/é "q"\n::warning::x.mjs');
  commit(dir, "change");
  const r = spawnSync(process.execPath, [SCRIPT, "--base", "main"], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, GITHUB_ACTIONS: "true" },
  });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /::error/);
  assert.doesNotMatch(r.stdout, /^::warning/m);
});

test("a deleted file must leave the baseline", () => {
  const dir = repo(["a.mjs", "b.mjs"]);
  rmSync(join(dir, "b.mjs"));
  fails(dir, /b\.mjs/, /no longer exists/);
});

test("deleting a file and its entry passes", () => {
  const dir = repo(["a.mjs", "b.mjs"]);
  rmSync(join(dir, "b.mjs"));
  config(dir, ["a.mjs"]);
  passes(dir);
});

test("a deleted file must leave the exceptions", () => {
  const dir = repo(["w.js"], [], [{ path: "w.js", reason: "loaded by the browser" }]);
  rmSync(join(dir, "w.js"));
  fails(dir, /w\.js/, /no longer exists/);
});

test("a file that stays may not be dropped from the lists", () => {
  const dir = repo(["a.mjs"]);
  config(dir, []);
  fails(dir, /a\.mjs/);
});

test("a removed entry cannot come back", () => {
  const dir = repo(["a.mjs"]);
  git(dir, "checkout", "-q", "main");
  rmSync(join(dir, "a.mjs"));
  config(dir, []);
  commit(dir, "converted");
  git(dir, "checkout", "-q", "-b", "back");
  write(dir, "a.mjs");
  config(dir, ["a.mjs"]);
  fails(dir, /a\.mjs/, /only shrinks/);
});

test("deleting the config fails", () => {
  const dir = repo(["a.mjs"]);
  rmSync(join(dir, CONFIG));
  fails(dir, /a\.mjs/, /config was deleted/);
});

test("a repository with no JavaScript and no config passes, and any new file fails", () => {
  const dir = repo([], null);
  passes(dir);
  write(dir, "new.js");
  fails(dir, /new\.js/);
});

test("the first config may list only files the base already has", () => {
  const dir = repo(["a.mjs", "w.js"], null);
  config(dir, ["a.mjs"], [{ path: "w.js", reason: "loaded by the browser" }]);
  passes(dir);
  write(dir, "new.mjs");
  config(dir, ["a.mjs", "new.mjs"], [{ path: "w.js", reason: "loaded by the browser" }]);
  fails(dir, /new\.mjs/);
});

test("the first config may not pre-approve a file in the exceptions", () => {
  const dir = repo(["a.mjs"], null);
  config(dir, ["a.mjs"], [{ path: "later.js", reason: "loaded by the browser" }]);
  fails(dir, /later\.js/);
});

test("the first config may not admit a new file as an exception either", () => {
  const dir = repo(["a.mjs"], null);
  write(dir, "new.js");
  config(dir, ["a.mjs"], [{ path: "new.js", reason: "loaded by the browser" }]);
  fails(dir, /"new\.js" is a new JavaScript file/);
});

test("a base that has moved on is compared where the branch left it", () => {
  const dir = repo(["a.mjs", "b.mjs"]);
  write(dir, "x.ts");
  commit(dir, "change");
  git(dir, "checkout", "-q", "main");
  rmSync(join(dir, "b.mjs"));
  config(dir, ["a.mjs"]);
  commit(dir, "shrunk");
  git(dir, "checkout", "-q", "change");
  const r = run(dir);
  assert.equal(r.status, 0, r.out);
});

test("an uncommitted but staged file is judged, as a commit hook needs", () => {
  const dir = repo(["a.mjs"]);
  write(dir, "new.mjs");
  git(dir, "add", "new.mjs");
  assert.equal(run(dir).status, 1);
});

test("it judges the whole repository from a sub-folder", () => {
  const dir = repo(["sub/a.mjs"]);
  write(dir, "new.mjs");
  commit(dir, "change");
  const r = run(join(dir, "sub"));
  assert.equal(r.status, 1, r.out);
});

for (const [name, text] of [
  ["is not JSON", "{"],
  [
    "has no reason for an exception",
    '{"baseline":[],"exceptions":[{"path":"a.mjs","reason":" "}]}',
  ],
  ["has an unknown key", '{"baseline":["a.mjs"],"exceptions":[],"ignore":["*"]}'],
  ["lists a path twice", '{"baseline":["a.mjs","a.mjs"],"exceptions":[]}'],
  ["lists something that is not JavaScript", '{"baseline":["a.mjs","x.ts"],"exceptions":[]}'],
] as const) {
  test(`a config that ${name} fails`, () => {
    const dir = repo(["a.mjs"]);
    write(dir, CONFIG, text);
    fails(dir, /js-ratchet\.json/);
  });
}

test("without a base it cannot judge, and says so", () => {
  const dir = repo(["a.mjs"]);
  const r = run(dir, "--base", "no-such-ref");
  assert.equal(r.status, 2, r.out);
});

test("--base that looks like an option is refused", () => {
  const r = run(repo(["a.mjs"]), "--base", "--help");
  assert.equal(r.status, 2, r.out);
});

test("--init records what is tracked, and never overwrites", () => {
  const dir = repo(["a.mjs", "b/c.JS"], null);
  assert.equal(run(dir, "--init").status, 0);
  passes(dir);
  assert.equal(run(dir, "--init").status, 2);
});
