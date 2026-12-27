// A synced repository, checked with `--enforce`, runs every step of its language or fails. Nothing may be passed over:
// each case syncs the real standards tree into an empty repository, runs the synced check.mjs with stand-in tools, and
// holds the rows to the full list of steps. A step that is skipped, not applicable or missing fails here.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { STEPS } from "../../check/check.mjs";
import { git } from "../../check/test/helpers.mjs";
import { put, REAL_STANDARDS, read, removeFixturesAfterEachTest, sync, tmp } from "./helpers.mjs";

removeFixturesAfterEachTest();

type Lang = "typescript" | "python" | "rust";
interface Row {
  language: string;
  step: string;
  status: string;
  detail: string;
}

// Every step a full enforced run owes each language. A new step in check.mjs has to be listed here or below.
const RUNS: Record<Lang, readonly string[]> = {
  typescript: ["format", "lint", "lint:typed", "typecheck", "knip", "test", "coverage"],
  python: ["format", "lint", "typecheck", "imports", "deadcode", "ast", "ratchet", "test", "coverage"],
  rust: ["format", "lint", "ast", "unsafe-allowlist", "ratchet", "test", "deps"],
};
// Steps that are not part of an enforced run of that language, and why.
const NOT_OWED: Record<Lang, Record<string, string>> = {
  typescript: {
    vet: "go only",
    imports: "dependency-cruiser runs inside the lint script",
    deadcode: "knip is this language's dead-code step",
    ast: "ast-grep runs inside the lint script",
    "unsafe-allowlist": "rust only",
    arch: "go only",
    ratchet: "the lint:ratchet script runs inside the lint script",
    deps: "rust only",
    mutation: "opt-in",
    obfuscation: "judged once per repository, only where it ships a UI",
  },
  python: {
    vet: "go only",
    "unsafe-allowlist": "rust only",
    arch: "go only",
    knip: "typescript only",
    deps: "rust only",
    mutation: "opt-in",
    obfuscation: "judged once per repository, only where it ships a UI",
  },
  rust: {
    typecheck: "covered by clippy",
    coverage: "not in the uniform command set",
    vet: "go only",
    imports: "python only",
    deadcode: "python only",
    arch: "go only",
    knip: "typescript only",
    mutation: "opt-in",
    obfuscation: "judged once per repository, only where it ships a UI",
  },
};

const astGrepPin = /^ast-grep(?:-cli)? = "([^"]+)"/m;
const pin = (lang: "python" | "rust"): string => {
  const found = astGrepPin.exec(read(REAL_STANDARDS, `${lang}/versions.toml`))?.[1];
  assert.ok(found, `${lang} pins ast-grep`);
  return found;
};

const shim = (bin: string, name: string, body: string): void => {
  writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${bin}/calls.log"\n${body}\nexit 0\n`);
  chmodSync(join(bin, name), 0o755);
};

const which = (name: string): string => spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).stdout.trim();

function tools(lang: Lang): string {
  const bin = tmp("std-noskip-bin-");
  writeFileSync(join(bin, "calls.log"), "");
  if (lang === "typescript") shim(bin, "npm", "");
  if (lang === "python") {
    const report = 'case "$*" in *"output-format json"*) echo "[]";; *"--help"*) echo "--cov --cov-fail-under";; esac';
    for (const name of ["ruff", "mypy", "pytest", "lint-imports", "vulture"]) shim(bin, name, report);
    // The ratchet helper is run for real under either name; only `python -m <tool>` is a stand-in.
    for (const name of ["python", "python3"])
      shim(bin, name, `case "$1" in -m) ${report};; *) exec ${which("python3")} "$@";; esac`);
    shim(bin, "ast-grep", `case "$*" in --version) echo "ast-grep ${pin("python")}";; esac`);
  }
  if (lang === "rust") {
    shim(bin, "cargo", `case "$*" in *"message-format json"*) echo '{"reason":"build-finished","success":true}';; esac`);
    shim(bin, "ast-grep", `case "$*" in --version) echo "ast-grep ${pin("rust")}";; *json=compact*) echo "[]";; esac`);
  }
  return bin;
}

const npmScripts = (): string =>
  JSON.stringify({
    name: "x",
    scripts: Object.fromEntries(
      ["format:check", "lint", "lint:typed", "typecheck", "knip", "test", "test:coverage"].map((name) => [name, "true"]),
    ),
  });

const SOURCES: Record<Lang, Record<string, string>> = {
  typescript: { "package.json": npmScripts() },
  python: { "pyproject.toml": '[project]\nname = "x"\nversion = "0.0.0"\n', "ratchet-baseline.json": "{}\n" },
  rust: {
    "Cargo.toml": '[package]\nname = "x"\nversion = "0.0.0"\nedition = "2024"\n',
    "src/lib.rs": "",
    "ratchet-baseline.json": "{}\n",
    "unsafe-allowlist.txt": "",
  },
};

function repository(lang: Lang): string {
  const dir = tmp(`std-noskip-${lang}-`);
  for (const [rel, text] of Object.entries(SOURCES[lang])) put(dir, rel, text);
  const result = sync(REAL_STANDARDS, dir, "--write");
  assert.equal(result.code, 0, result.stderr);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "commit.gpgsign", "false");
  git(dir, "add", "-A");
  git(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
  return dir;
}

function enforce(dir: string, bin: string): { code: number | null; rows: Row[]; output: string } {
  const run = spawnSync(process.execPath, ["standards/check/check.mjs", "--enforce", "--json", "--base", "main"], {
    cwd: dir,
    encoding: "utf8",
    env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dir },
  });
  const rows: Row[] = run.stdout.startsWith("{") ? JSON.parse(run.stdout).steps : [];
  return { code: run.status, rows, output: run.stdout + run.stderr };
}

for (const lang of Object.keys(RUNS) as Lang[]) {
  test(`${lang}: every step is either owed by an enforced run or has a stated reason not to be`, () => {
    const listed = [...RUNS[lang], ...Object.keys(NOT_OWED[lang])].filter((step) => step !== "lint:typed");
    assert.deepEqual(listed.toSorted(), STEPS.toSorted());
  });

  test(`${lang}: an enforced run of a synced repository runs every step`, () => {
    const result = enforce(repository(lang), tools(lang));
    const ran = result.rows.filter((row) => row.step !== "floor" && row.status !== "na");
    for (const row of result.rows.filter((r) => r.status === "na")) assert.ok(NOT_OWED[lang][row.step], row.step);
    assert.deepEqual(ran.map((row) => row.step).toSorted(), RUNS[lang].toSorted(), result.output);
    const passedOver = ran.filter((row) => !["pass", "delegated"].includes(row.status));
    assert.deepEqual(passedOver, [], result.output);
    assert.equal(result.code, 0, result.output);
  });
}

// What each step needs from the synced tree (the ratchet helper is read from the base commit when it is gone). Without it the run must fail, never pass with the step passed over.
const NEEDS: Record<"python" | "rust", readonly string[]> = {
  python: ["standards/python/commands.toml", "standards/python/versions.toml", ".ast-grep/python"],
  rust: ["standards/rust/commands.toml", "standards/rust/versions.toml", ".ast-grep/rust"],
};

for (const lang of Object.keys(NEEDS) as (keyof typeof NEEDS)[]) {
  for (const path of NEEDS[lang]) {
    test(`${lang}: without ${path} an enforced run fails`, () => {
      const dir = repository(lang);
      rmSync(join(dir, path), { recursive: true });
      const result = enforce(dir, tools(lang));
      assert.equal(result.code, 1, result.output);
    });
  }

  test(`${lang}: a quality.json that turns strict_missing off does not let a missing step pass`, () => {
    const dir = repository(lang);
    const quality = JSON.parse(read(dir, ".github/quality.json"));
    put(dir, ".github/quality.json", JSON.stringify({ ...quality, strict_missing: false }));
    git(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", "lax");
    rmSync(join(dir, `.ast-grep/${lang}`), { recursive: true });
    const result = enforce(dir, tools(lang));
    assert.equal(result.code, 1, result.output);
  });
}

for (const [lang, manifest, source] of [
  ["python", "pyproject.toml", "app.py"],
  ["typescript", "package.json", "app.ts"],
  ["typescript", "package.json", "tailwind.config.ts"],
] as const) {
  test(`${lang}: deleting ${manifest} beside another language does not drop ${source}'s checks in silence`, () => {
    const other = lang === "python" ? "typescript" : "python";
    const dir = tmp("std-noskip-mixed-");
    for (const [rel, text] of Object.entries({ ...SOURCES[lang], ...SOURCES[other], [source]: "" })) put(dir, rel, text);
    assert.equal(sync(REAL_STANDARDS, dir, "--write").code, 0);
    git(dir, "init", "-q", "-b", "main");
    git(dir, "add", "-A");
    git(dir, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-qm", "init");
    rmSync(join(dir, manifest));
    const result = enforce(dir, tools(other));
    const row = result.rows.find((r) => r.step === "manifest");
    assert.deepEqual([row?.language, row?.status], [lang, "missing"], result.output);
    assert.equal(result.code, 1, result.output);
    rmSync(join(dir, source));
    const after = enforce(dir, tools(other));
    assert.ok(after.rows.length > 0, after.output);
    assert.ok(!after.rows.some((r) => r.step === "manifest"), after.output);
  });
}

test("rust: the Python files the sync ships do not count as the repository's own Python", () => {
  const dir = tmp("std-noskip-rustpy-");
  for (const [rel, text] of Object.entries({ ...SOURCES.rust, ...SOURCES.python, "app.py": "" })) put(dir, rel, text);
  assert.equal(sync(REAL_STANDARDS, dir, "--write").code, 0);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", "-A");
  git(dir, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-qm", "init");
  rmSync(join(dir, "pyproject.toml"));
  rmSync(join(dir, "app.py"));
  const result = enforce(dir, tools("rust"));
  assert.ok(result.rows.length > 0, result.output);
  assert.ok(!result.rows.some((row) => row.step === "manifest"), result.output);
});
