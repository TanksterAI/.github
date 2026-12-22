#!/usr/bin/env node
// Lockfiles are updated on the machine that changes a manifest, never by CI.
//   lockfile.mjs update   pre-commit: relock for the staged manifests and stage the result
//   lockfile.mjs check    the gate: every lockfile matches its manifests; nothing is written
// npm, uv and Cargo. No install script runs. A new resolution waits the release age below, as Renovate's does
// (default.json); LOCKFILE_MIN_AGE_DAYS=0 is for a security fix that cannot wait.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const RENOVATE_WAIT_DAYS = 3;
const AGE_DAYS = Number(process.env.LOCKFILE_MIN_AGE_DAYS ?? RENOVATE_WAIT_DAYS);
// Our own packages carry no wait: a regression in them is ours to find (tanksterai-ui.json).
// The first Cargo 1.x that honours a minimum publish age.
const CARGO_WITH_AGE_MINOR = 100;
const DAY_MS = 86_400_000;
const OUTPUT_BYTES = 268_435_456;
const OWN_SCOPE = "@tanksterai/*";
const DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
];
const KINDS = [
  { manifest: "package.json", lock: "package-lock.json" },
  { manifest: "pyproject.toml", lock: "uv.lock" },
  { manifest: "Cargo.toml", lock: "Cargo.lock" },
];

class Failure extends Error {}

/** `line` is the command and its arguments. */
function run(line, { cwd, env = {} }) {
  const [cmd, ...args] = line;
  const r = spawnSync(cmd, args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
    maxBuffer: OUTPUT_BYTES,
  });
  if (r.error) throw new Failure(`${cmd} could not be run (${r.error.code})`);
  return r;
}
function must(line, options) {
  const [cmd, ...args] = line;
  const r = run(line, options);
  if (r.status !== 0) throw new Failure(`${cmd} ${args[0]} failed in ${cwd}:\n${r.stderr.trim()}`);
  return r.stdout;
}

const root = must(["git", "rev-parse", "--show-toplevel"], { cwd: process.cwd() }).trim();
const at = (dir, file) => (dir === "." ? file : `${dir}/${file}`);
const read = (file) => readFileSync(join(root, file), "utf8");
const json = (file) => JSON.parse(read(file));
const zList = (...args) =>
  must(["git", ...args, "-z"], { cwd: root })
    .split("\0")
    .filter(Boolean);

/** The root's own manifest must have a lockfile once it declares dependencies. */
function needsLock(manifest) {
  if (!existsSync(join(root, manifest))) return false;
  if (manifest === "Cargo.toml")
    return run(["git", "check-ignore", "-q", "Cargo.lock"], { cwd: root }).status !== 0;
  if (manifest !== "package.json") return false;
  if (["pnpm-lock.yaml", "yarn.lock", "bun.lock"].some((f) => existsSync(join(root, f))))
    return false;
  const pkg = json(manifest);
  return DEPENDENCY_FIELDS.some((f) => Object.keys(pkg[f] ?? {}).length > 0);
}

// ------------------------------------------------------------------------- check

const sorted = (o) =>
  JSON.stringify(Object.entries(o ?? {}).sort(([a], [b]) => a.localeCompare(b)));
/** A name that is also optional is recorded as optional only, which is how npm writes it. */
function declared(entry, field) {
  const all = { ...entry[field] };
  if (field === "dependencies")
    for (const name of Object.keys(entry.optionalDependencies ?? {})) delete all[name];
  return sorted(all);
}

// `npm ci` accepts a lockfile that still lists a removed dependency, so the recorded manifests are compared too.
const CHECKS = {
  "package.json": (dir) => {
    const lock = json(at(dir, "package-lock.json"));
    for (const [path, entry] of Object.entries(lock.packages ?? {})) {
      if (path.split("/").includes("node_modules")) continue;
      const file = at(dir, path ? `${path}/package.json` : "package.json");
      if (!existsSync(join(root, file))) return `${file} is gone`;
      const pkg = json(file);
      // A package outside this project (a file: dependency) is recorded without its development dependencies.
      const fields =
        path.startsWith("..") || (path && !lock.packages[""].workspaces) ? [] : DEPENDENCY_FIELDS;
      const field = fields.find((f) => declared(pkg, f) !== declared(entry, f));
      if (field) return `${field} of ${file} differ`;
    }
    const r = run(["npm", "ci", "--dry-run", "--ignore-scripts", "--no-audit", "--no-fund"], {
      cwd: join(root, dir),
    });
    return r.status === 0 ? null : r.stderr.trim();
  },
  "pyproject.toml": (dir) => {
    const r = run(["uv", "lock", "--check"], { cwd: join(root, dir) });
    return r.status === 0 ? null : r.stderr.trim();
  },
  "Cargo.toml": (dir) => {
    const r = run(["cargo", "metadata", "--locked", "--format-version", "1"], {
      cwd: join(root, dir),
    });
    return r.status === 0 ? null : r.stderr.trim();
  },
};

function check() {
  const tracked = zList("ls-files");
  const problems = [];
  for (const { manifest, lock } of KINDS) {
    const locks = tracked.filter((f) => basename(f) === lock);
    if (!locks.includes(lock) && needsLock(manifest))
      problems.push(`${manifest} has no lockfile: add ${lock}`);
    for (const file of locks) {
      const before = read(file);
      const why = CHECKS[manifest](dirname(file));
      if (why) problems.push(`${file} does not match ${manifest}: ${why}`);
      else if (read(file) !== before) problems.push(`${file} was rewritten by the check`);
    }
  }
  return problems;
}

// ------------------------------------------------------------------------ update

/** `--min-release-age` is newer than `--before`, and only it can leave our own packages out. */
function npmAge(cwd) {
  if (/^min-release-age\b/m.test(must(["npm", "config", "list", "-l"], { cwd })))
    return [`--min-release-age=${AGE_DAYS}`, `--min-release-age-exclude=${OWN_SCOPE}`];
  return [`--before=${new Date(Date.now() - AGE_DAYS * DAY_MS).toISOString()}`];
}

const UPDATES = {
  "package.json": (cwd) => {
    const flags = ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"];
    must(["npm", ...flags, ...(AGE_DAYS > 0 ? npmAge(cwd) : [])], { cwd });
  },
  "pyproject.toml": (cwd) => {
    // uv records the wait in the lockfile, so it has to be the project's own setting or `--check` fails later.
    const configured = ["pyproject.toml", "uv.toml"].some(
      (f) =>
        existsSync(join(cwd, f)) &&
        /^\s*exclude-newer\s*=/m.test(readFileSync(join(cwd, f), "utf8")),
    );
    if (!configured)
      throw new Failure(`${cwd}: add exclude-newer = "3 days" under [tool.uv], then commit again`);
    must(["uv", "lock"], { cwd });
  },
  "Cargo.toml": (cwd) => {
    const version = /cargo (\d+)\.(\d+)/.exec(must(["cargo", "--version"], { cwd }));
    if (AGE_DAYS > 0 && !(Number(version?.[1]) > 1 || Number(version?.[2]) >= CARGO_WITH_AGE_MINOR))
      throw new Failure("this Cargo ignores the release-age wait: run `rustup update stable`");
    const env = { CARGO_REGISTRY_GLOBAL_MIN_PUBLISH_AGE: `${AGE_DAYS} days` };
    must(["cargo", "update", "--workspace"], { cwd, env });
  },
};

/** The nearest directory at or above the manifest's that holds this kind of lockfile; else the root's, if it needs one. */
function projectOf(file, { manifest, lock }) {
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    if (existsSync(join(root, at(dir, lock)))) return dir;
    if (dir === ".") return needsLock(manifest) ? "." : null;
  }
}

function update() {
  const staged = zList("diff", "--cached", "--name-only", "--no-renames");
  const projects = new Map();
  for (const file of staged) {
    const kind = KINDS.find((k) => k.manifest === basename(file));
    const dir = kind && projectOf(file, kind);
    if (dir === null || dir === undefined) continue;
    const key = `${dir}\0${kind.manifest}`;
    projects.set(key, { dir, ...kind, files: [...(projects.get(key)?.files ?? []), file] });
  }
  for (const { dir, manifest, lock, files } of projects.values()) {
    const lockPath = at(dir, lock);
    // The lockfile is resolved from the files on disk, so those must be the ones being committed.
    const loose = zList(
      "diff",
      "--name-only",
      "--",
      ...files,
      ...(existsSync(join(root, lockPath)) ? [lockPath] : []),
    );
    if (loose.length)
      throw new Failure(`${loose.join(", ")}: changes not staged. Stage or stash them first.`);
    UPDATES[manifest](join(root, dir));
    if (existsSync(join(root, lockPath))) must(["git", "add", "--", lockPath], { cwd: root });
  }
  return [];
}

try {
  const mode = { check, update }[process.argv[2]];
  if (!mode) throw new Failure("usage: lockfile.mjs check | update");
  const problems = mode();
  for (const p of problems) process.stderr.write(`${p}\n`);
  process.exitCode = problems.length ? 1 : 0;
} catch (e) {
  if (!(e instanceof Failure)) throw e;
  process.stderr.write(`${e.message}\n`);
  process.exitCode = 1;
}
