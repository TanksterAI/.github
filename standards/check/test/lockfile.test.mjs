// Lockfiles are written at commit time and checked by the gate. These run the real npm (and cargo and uv where
// installed) on local path dependencies, so no registry is needed.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "lockfile.mjs");
const made = [];
after(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

const put = (root, file, value) => {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(
    join(root, file),
    typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`,
  );
};
const git = (root, ...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
const run = (root, mode, env = {}) =>
  spawnSync(process.execPath, [SCRIPT, mode], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
const manifest = (deps = {}) => ({ name: "app", version: "1.0.0", dependencies: deps });
const lockOf = (root, file = "package-lock.json") => JSON.parse(readFileSync(join(root, file)));

/** A committed repository with two local packages and a lockfile that holds the first. */
function repo() {
  const root = mkdtempSync(join(tmpdir(), "lockfile-"));
  made.push(root);
  for (const name of ["one", "two"])
    put(root, `deps/${name}/package.json`, { name, version: "1.0.0" });
  put(root, "package.json", manifest({ one: "file:deps/one" }));
  execFileSync("npm", ["install", "--package-lock-only", "--ignore-scripts"], { cwd: root });
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "user.name", "test");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "start");
  return root;
}

test("check passes on a lockfile that matches, and changes nothing", () => {
  const root = repo();
  const r = run(root, "check");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(git(root, "status", "--porcelain"), "");
});

test("check fails on an added dependency the lockfile lacks, and does not write it", () => {
  const root = repo();
  put(root, "package.json", manifest({ one: "file:deps/one", two: "file:deps/two" }));
  const before = readFileSync(join(root, "package-lock.json"), "utf8");
  const r = run(root, "check");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /package-lock\.json does not match package\.json/);
  assert.equal(readFileSync(join(root, "package-lock.json"), "utf8"), before);
});

// `npm ci` accepts this one, so the comparison has to see it.
test("check fails on a removed dependency the lockfile still lists", () => {
  const root = repo();
  put(root, "package.json", manifest());
  assert.equal(run(root, "check").status, 1);
});

test("check fails when the root manifest has dependencies and no lockfile", () => {
  const root = repo();
  git(root, "rm", "-q", "package-lock.json");
  const r = run(root, "check");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no lockfile/);
});

test("update writes and stages the lockfile when a manifest is staged", () => {
  const root = repo();
  put(root, "package.json", manifest({ one: "file:deps/one", two: "file:deps/two" }));
  git(root, "add", "package.json");
  const r = run(root, "update");
  assert.equal(r.status, 0, r.stderr);
  assert.match(git(root, "diff", "--cached", "--name-only"), /package-lock\.json/);
  assert.ok(lockOf(root).packages["node_modules/two"]);
  assert.equal(git(root, "diff", "--name-only"), "");
  assert.equal(run(root, "check").status, 0);
});

test("update uses the lockfile nearest to the manifest and leaves the others", () => {
  const root = repo();
  put(root, "worker/package.json", manifest());
  execFileSync("npm", ["install", "--package-lock-only", "--ignore-scripts"], {
    cwd: join(root, "worker"),
  });
  git(root, "add", "worker");
  git(root, "commit", "-qm", "worker");
  put(root, "worker/package.json", manifest({ two: "file:../deps/two" }));
  git(root, "add", "worker/package.json");
  const r = run(root, "update");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(git(root, "diff", "--cached", "--name-only"), "worker/package-lock.json\nworker/package.json\n");
});

test("update does nothing when no manifest is staged", () => {
  const root = repo();
  put(root, "notes.txt", "x\n");
  git(root, "add", "notes.txt");
  assert.equal(run(root, "update").status, 0);
  assert.equal(git(root, "diff", "--cached", "--name-only"), "notes.txt\n");
});

test("update refuses a manifest with changes that are not staged", () => {
  const root = repo();
  put(root, "package.json", manifest({ one: "file:deps/one", two: "file:deps/two" }));
  git(root, "add", "package.json");
  put(root, "package.json", manifest());
  const r = run(root, "update");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /not staged/);
});

test("update runs no install script", () => {
  const root = repo();
  put(root, "deps/two/package.json", {
    name: "two",
    version: "1.0.0",
    scripts: { install: "node -e \"require('fs').writeFileSync('ran','')\"" },
  });
  put(root, "package.json", manifest({ two: "file:deps/two" }));
  git(root, "add", "-A");
  assert.equal(run(root, "update").status, 0);
  assert.ok(!existsSync(join(root, "deps/two/ran")));
});

const has = (cmd) => spawnSync(cmd, ["--version"]).status === 0;

test("cargo: check fails on a stale lockfile and update repairs it", { skip: !has("cargo") }, () => {
  const root = repo();
  const crate = (name, deps = "") =>
    `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n[dependencies]\n${deps}`;
  put(root, "rs/Cargo.toml", crate("app"));
  put(root, "rs/src/lib.rs", "");
  put(root, "rs/two/Cargo.toml", crate("two"));
  put(root, "rs/two/src/lib.rs", "");
  execFileSync("cargo", ["generate-lockfile", "--offline"], { cwd: join(root, "rs") });
  put(root, "rs/.gitignore", "target\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "rust");
  put(root, "rs/Cargo.toml", crate("app", 'two = { path = "two" }\n'));
  git(root, "add", "rs/Cargo.toml");
  assert.equal(run(root, "check").status, 1);
  const r = run(root, "update");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(run(root, "check").status, 0);
});

test("uv: update needs the release-age wait in the project's own settings", { skip: !has("uv") }, () => {
  const root = repo();
  const project = '[project]\nname = "app"\nversion = "0.1.0"\nrequires-python = ">=3.11"\n';
  put(root, "py/pyproject.toml", project);
  execFileSync("uv", ["lock", "--offline"], { cwd: join(root, "py"), stdio: "ignore" });
  git(root, "add", "-A");
  git(root, "commit", "-qm", "python");
  put(root, "py/pyproject.toml", `${project}dependencies = []\n`);
  git(root, "add", "py/pyproject.toml");
  const r = run(root, "update");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /exclude-newer = "3 days"/);
  put(root, "py/pyproject.toml", `${project}[tool.uv]\nexclude-newer = "3 days"\n`);
  git(root, "add", "py/pyproject.toml");
  const ok = run(root, "update");
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(run(root, "check").status, 0);
});
