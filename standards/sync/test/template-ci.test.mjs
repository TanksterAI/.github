// A new repository passes its own CI: each template is assembled, installed and put through the commands the
// shared workflows really run, read from those workflows, plus the baseline's own full gate where it has one.
// The tools come from the package registries, so without a network the test says so and is skipped; under
// REQUIRE_HEADS (CI) it fails instead.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { REAL_STANDARDS, assertHeadsWhenRequired, headsTree, put, read, tmp, upstreamEntries, removeFixturesAfterEachTest } from "./helpers.mjs";

removeFixturesAfterEachTest();

const HEADS = headsTree();
assertHeadsWhenRequired(HEADS);
const WORKFLOWS = join(REAL_STANDARDS, "..", ".github", "workflows");
const { NODE_TEST_CONTEXT: _marker, ...ENV } = process.env;

const sh = (cwd, command, env = {}) => {
  const r = spawnSync("bash", ["-c", command], { cwd, encoding: "utf8", timeout: 10 * 60_000, maxBuffer: 64 * 1024 * 1024, env: { ...ENV, CI: "1", NO_COLOR: "1", WRANGLER_SEND_METRICS: "false", ASTRO_TELEMETRY_DISABLED: "1", ...env } });
  return { status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
};
const passes = (cwd, command, env) => {
  const r = sh(cwd, command, env);
  assert.equal(r.status, 0, `${command}\n${r.out.slice(-6000)}`);
  return r.out;
};
/** Runs an install; false (after a loud skip) when it cannot work here, a failure where the run must prove it. */
const installed = (ctx, cwd, command) => {
  const r = sh(cwd, command);
  if (r.status === 0) return true;
  if (process.env.REQUIRE_HEADS) assert.fail(`${command}\n${r.out.slice(-6000)}`);
  ctx.skip(`could not install, so nothing was run: ${command}`);
  return false;
};

const assembled = (lang, profile) => {
  const out = join(tmp("std-ci-"), "repo");
  const r = spawnSync(process.execPath, [join(HEADS.dir, "template", "assemble.mjs"), "--lang", lang, ...(profile ? ["--profile", profile] : []), "--out", out], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  passes(out, "git init -q -b main && git add -A && git -c user.name=t -c user.email=t@example.invalid commit -qm init");
  return out;
};
/** An input of a reusable workflow: what the template's caller passes, else the workflow's default. */
const input = (repo, workflow, name) => {
  const passed = new RegExp(`^      ${name}: *(.*)$`, "m").exec(read(repo, ".github/workflows/ci.yml"));
  const declared = new RegExp(`^      ${name}:\\n(?:        .*\\n)*?        default: *(.*)$`, "m").exec(readFileSync(join(WORKFLOWS, workflow), "utf8"));
  const value = passed ?? declared;
  assert.ok(value, `${workflow} has an input ${name}`);
  return value[1].replace(/^"(.*)"$/, "$1");
};
/** Nothing the tools made is left for git to pick up, so the first commit after a run is not full of output. */
const nothingToCommit = (repo, except = []) => {
  const left = passes(repo, "git status --porcelain --untracked-files=all").split("\n").filter(Boolean).map((l) => l.slice(3));
  assert.deepEqual(left.filter((f) => !except.includes(f)), []);
};

/**
 * Managed files that another open change ships. A finding in one of them is that change's to fix, and it stops
 * being excused the moment the file is merged here: the list is then empty and every file counts.
 */
const PENDING = upstreamEntries().filter((e) => e.source && !existsSync(join(REAL_STANDARDS, e.source))).map((e) => e.path);

for (const profile of ["node", "workers", "astro"]) {
  test(`a new ${profile} repository keeps the profile's own dependencies`, async () => {
    const out = join(tmp("std-deps-"), "repo");
    const made = spawnSync(process.execPath, [join(HEADS.dir, "template", "assemble.mjs"), "--lang", "node", "--profile", profile, "--out", out], { encoding: "utf8" });
    assert.equal(made.status, 0, made.stderr);
    const { fragment } = await import(join(HEADS.dir, "typescript", "package-fragment.mjs"));
    const { dependencies } = JSON.parse(read(out, "package.json"));
    assert.ok(dependencies?.["ts-pattern"], JSON.stringify(dependencies));
    for (const [name, version] of Object.entries(fragment(profile).dependencies)) assert.equal(dependencies[name], version, name);
  });
}

for (const profile of ["node", "workers", "astro"]) {
  test(`a new ${profile} repository passes its own CI and the baseline's gate`, (ctx) => {
    const repo = assembled("node", profile);
    if (!installed(ctx, repo, "npm install --no-audit --no-fund")) return;
    const stages = ["lint", "typecheck", "test"].map((stage) => input(repo, "node-ci.yml", stage));
    assert.deepEqual(stages, ["npm run lint", "npm run typecheck", "npm test"], "the stages the caller leaves on");
    const format = "npm run format:check";
    for (const command of [...stages.slice(1), "npm run test:coverage", "npm run knip"]) passes(repo, command);
    nothingToCommit(repo, ["package-lock.json"]);
    for (const command of [stages[0], format]) {
      const r = sh(repo, command);
      if (r.status === 0) continue;
      if (PENDING.length === 0) assert.fail(`${command}\n${r.out.slice(-6000)}`);
      ctx.diagnostic(`${command} fails on files another change ships; it must pass without them`);
      const kept = PENDING.filter((f) => existsSync(join(repo, f))).map((f) => [f, readFileSync(join(repo, f))]);
      for (const [f] of kept) rmSync(join(repo, f));
      passes(repo, command);
      for (const [f, bytes] of kept) put(repo, f, bytes);
    }
  });
}

test("a new Python repository passes its own CI and the baseline's gate", (ctx) => {
  const repo = assembled("python");
  const venv = join(tmp("std-venv-"), "v");
  const env = `. "${venv}/bin/activate"`;
  if (!installed(ctx, repo, `python3 -m venv "${venv}" && ${env} && python -m pip install -q ruff`)) return;
  passes(repo, `${env} && ruff check . && ruff format --check .`);
  if (!installed(ctx, repo, `${env} && ${input(repo, "python-ci.yml", "install")} && ${input(repo, "python-ci.yml", "extra-install")}`)) return;
  passes(repo, `${env} && ${input(repo, "python-ci.yml", "verify")}`);
  // the baseline's typecheck and coverage commands, with nothing installed but the template's own dev group
  passes(repo, `${env} && python -m mypy && python -m pytest --cov`);
  // and the organisation's own gate, as the enforce lane runs it: no step may be missing, only passed.
  const gate = passes(repo, `${env} && node standards/check/check.mjs --enforce --base main`);
  assert.doesNotMatch(gate, /^(MISSING|WARN) /m, gate.slice(-4000));
  nothingToCommit(repo);
});

test("a new Rust repository passes its own CI", (ctx) => {
  if (spawnSync("cargo", ["--version"]).status !== 0) return process.env.REQUIRE_HEADS ? assert.fail("cargo is required") : ctx.skip("no cargo");
  const repo = assembled("rust");
  passes(repo, "cargo fmt --all -- --check");
  passes(repo, `cargo clippy ${input(repo, "rust-ci.yml", "clippy-args")}`);
  const out = passes(repo, `cargo test ${input(repo, "rust-ci.yml", "test-args")}`);
  assert.match(out, /test result: ok\. [1-9]\d* passed/, "there is a test to run (nextest fails a crate that has none)");
  // rust-ci's panic scan, which looks under src/ outside the test items
  assert.doesNotMatch(read(repo, "src/lib.rs").split("#[cfg(test)]")[0], /\.unwrap\(\)|\.expect\(|panic!|todo!|unimplemented!/);
  nothingToCommit(repo, ["Cargo.lock"]);
});
