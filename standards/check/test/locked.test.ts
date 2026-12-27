// Two ways a run stayed green over something stale or unchecked: an outdated uv lock, and a Cargo warning.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  installCheck,
  makeRepo,
  makeTools,
  realPython,
  run,
  tempDir,
  unreachable,
  write,
} from "./helpers.mjs";

const PYTHON = { "pyproject.toml": '[project]\nname = "x"\n', "a.py": "x = 1\n", "uv.lock": "" };

for (const [flags, lock] of [
  [["--enforce"], "--locked"],
  [[], "--frozen"],
] as const) {
  test(`a uv repository's steps run with ${lock} ${flags.length ? "under --enforce" : "locally"}`, () => {
    const tools = makeTools(["uv"]);
    run(makeRepo(PYTHON), [...flags, "--only", "lint", "--base", "main"], { bin: tools.bin });
    const lint = tools.calls().filter((call: string) => call.includes("ruff check"));
    assert.ok(
      lint.length > 0 && lint.every((call: string) => call.startsWith(`uv run ${lock} `)),
      tools.calls().join("\n"),
    );
  });
}

const WORKFLOW = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../../.github/workflows/rust-ci.yml",
);

test("the Clippy step's environment fails a workspace member that inherits no lints", () => {
  const step =
    readFileSync(WORKFLOW, "utf8").split("- name: Clippy")[1]?.split("- name: Test")[0] ?? "";
  const denied = /^ +CARGO_BUILD_WARNINGS: (\S+)$/m.exec(step)?.[1];
  const dir = mkdtempSync(join(tmpdir(), "rust-lints-"));
  try {
    writeFileSync(
      join(dir, "Cargo.toml"),
      '[workspace]\nmembers = ["m"]\nresolver = "3"\n[workspace.lints.rust]\nunsafe_code = "forbid"\n',
    );
    mkdirSync(join(dir, "m/src"), { recursive: true });
    writeFileSync(
      join(dir, "m/Cargo.toml"),
      '[package]\nname = "m"\nversion = "0.0.0"\nedition = "2024"\n',
    );
    writeFileSync(join(dir, "m/src/lib.rs"), "");
    const env = { ...process.env, ...(denied ? { CARGO_BUILD_WARNINGS: denied } : {}) };
    const clippy = spawnSync("cargo", ["clippy", "--", "-D", "warnings"], {
      cwd: dir,
      env,
      encoding: "utf8",
    });
    assert.equal(clippy.status, 101, `${clippy.error ?? ""}${clippy.stderr}`);
    assert.match(clippy.stderr, /build\.warnings/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// A uv shim that also records the variables that switch the lock check off.
function uvShim(body = "exit 0") {
  const tools = makeTools(["uv"]);
  const log = join(tools.bin, "env.log");
  writeFileSync(
    join(tools.bin, "uv"),
    `#!/bin/sh\ncase "$*" in *--version) exit 0;; esac\necho "$* NO_SYNC=\${UV_NO_SYNC-} NO_PROJECT=\${UV_NO_PROJECT-}" >> "${log}"\ncase "$*" in\n${body}\nesac\n`,
  );
  return { bin: tools.bin, calls: () => readFileSync(log, "utf8").split("\n").filter(Boolean) };
}

test("--enforce drops the variables that make uv ignore --locked", () => {
  const uv = uvShim("*) exit 0;;");
  run(makeRepo(PYTHON), ["--enforce", "--only", "lint", "--base", "main"], {
    bin: uv.bin,
    env: { UV_NO_SYNC: "1", UV_NO_PROJECT: "1" },
  });
  const lint = uv.calls().filter((call) => call.includes("ruff check"));
  assert.ok(
    lint.length > 0 && lint.every((call) => call.endsWith("NO_SYNC= NO_PROJECT=")),
    uv.calls().join("\n"),
  );
});

test("an enforced mutation run refuses an outdated lock too", () => {
  const uv = uvShim("*) exit 0;;");
  const script = installCheck({
    commands: null,
    versions: null,
    python: { wrapper: "# wrapper\n" },
  });
  const repo = makeRepo(PYTHON);
  write(repo, "a.py", "x = 2\n");
  run(repo, ["--enforce", "--only", "mutation", "--base", "main"], { bin: uv.bin, script });
  const mutation = uv
    .calls()
    .filter((call) => call.includes("mutmut-diff.py") && call.includes("--run"));
  assert.ok(
    mutation.length > 0 && mutation.every((call) => call.startsWith("run --locked ")),
    uv.calls().join("\n"),
  );
});

test("an outdated lock is not reported as a missing coverage plugin", () => {
  const uv = uvShim(
    '"run --locked"*) echo "error: the lockfile needs to be updated" >&2; exit 2;;\n*--help) echo "--cov";;',
  );
  const result = run(makeRepo(PYTHON), ["--enforce", "--only", "coverage", "--base", "main"], {
    bin: uv.bin,
  });
  assert.notEqual(result.code, 0);
  assert.doesNotMatch(result.all, /pytest-cov/);
  assert.match(result.all, /lockfile needs to be updated/);
});

test("an enforced Rust lint fails a workspace member that inherits no lints, as CI does", () => {
  const tools = makeTools(["cargo"]);
  const log = join(tools.bin, "env.log");
  writeFileSync(
    join(tools.bin, "cargo"),
    `#!/bin/sh\ncase "$*" in *--version) exit 0;; esac\necho "$* WARNINGS=\${CARGO_BUILD_WARNINGS-}" >> "${log}"\n`,
  );
  const repo = makeRepo({ "Cargo.toml": '[package]\nname = "x"\n', "src/lib.rs": "" });
  run(repo, ["--enforce", "--only", "lint", "--base", "main"], {
    bin: tools.bin,
    env: { CARGO_BUILD_WARNINGS: "allow" },
    script: installCheck(),
  });
  assert.match(readFileSync(log, "utf8"), /^clippy .*WARNINGS=deny$/m);
});

test("a change to the reusable Rust workflow runs these tests", () => {
  const own = readFileSync(join(WORKFLOW, "../standards-check.yml"), "utf8");
  assert.match(own, /^ +- "\.github\/workflows\/rust-ci\.yml"$/m);
});

test("the Clippy step says when the toolchain cannot check lint inheritance", () => {
  const step =
    readFileSync(WORKFLOW, "utf8").split("- name: Clippy")[1]?.split("- name: Test")[0] ?? "";
  const script =
    step
      .split("run: |\n")[1]
      ?.split("\n        env:")[0]
      ?.replace(/^ {10}/gm, "") ?? "";
  for (const [version, warns] of [
    ["1.99.0", true],
    ["1.100.0", false],
    ["2.0.0", false],
  ] as const) {
    const tools = makeTools(["cargo"]);
    writeFileSync(
      join(tools.bin, "cargo"),
      `#!/bin/sh\ncase "$*" in *--version) echo "cargo ${version} (abc 2026-01-01)";; esac\n`,
    );
    const out = spawnSync("bash", ["-c", script], {
      env: { PATH: `${tools.bin}:/usr/bin:/bin`, CLIPPY_ARGS: "--all-targets" },
      encoding: "utf8",
    });
    assert.equal(out.status, 0, out.stderr);
    assert.equal(out.stdout.includes("::warning::"), warns, `${version}: ${out.stdout}`);
  }
});

test("--enforce passes only the uv variables that say where to fetch, cache and find Python", () => {
  const tools = makeTools(["uv"]);
  const log = join(tools.bin, "env.log");
  const names = [
    "UV_PROJECT",
    "UV_WORKING_DIR",
    "UV_CONFIG_FILE",
    "UV_ISOLATED",
    "UV_SOMETHING_NEW",
    "UV_CACHE_DIR",
    "UV_INDEX_URL",
    "UV_PYTHON",
    "UV_NO_BUILD",
    "UV_NO_BUILD_PACKAGE",
  ];
  const shown = names.map((name) => `${name}=\${${name}-}`).join(" ");
  writeFileSync(join(tools.bin, "uv"), `#!/bin/sh\necho "$* :: ${shown}" >> "${log}"\n`);
  run(makeRepo(PYTHON), ["--enforce", "--only", "lint", "--base", "main"], {
    bin: tools.bin,
    env: Object.fromEntries(names.map((name) => [name, "set"])),
  });
  const calls = readFileSync(log, "utf8").split("\n").filter(Boolean);
  const passed =
    "UV_PROJECT= UV_WORKING_DIR= UV_CONFIG_FILE= UV_ISOLATED= UV_SOMETHING_NEW= UV_CACHE_DIR=set UV_INDEX_URL=set UV_PYTHON=set UV_NO_BUILD=set UV_NO_BUILD_PACKAGE=set";
  assert.ok(calls.length > 1 && calls.every((call) => call.endsWith(passed)), calls.join("\n"));
});

// uv answers everything except the lock check, as it does for an outdated, unparseable or unmanaged project.
for (const [name, frozen] of [
  ["outdated", 0],
  ["unparseable", 2],
] as const) {
  test(`an ${name} lock fails every enforced Python step as a lock failure`, () => {
    const tools = makeTools(["uv", "ruff"]);
    writeFileSync(
      join(tools.bin, "uv"),
      `#!/bin/sh\ncase "$*" in\n"--version") exit 0;;\n"lock --check"|"run --locked"*) echo "error: the lockfile is not current" >&2; exit 2;;\n"run --frozen"*) exit ${frozen};;\nesac\n`,
    );
    const script = installCheck({
      python: { commands: realPython().commands.text, versions: realPython().versions.text },
    });
    const repo = makeRepo({
      ...PYTHON,
      ".github/quality.json": { version: 1, lint_scope: "diff" },
    });
    write(repo, "a.py", "x = 2\n");
    const result = run(
      repo,
      ["--enforce", "--only", "format,lint,ast,coverage", "--base", "main"],
      { bin: tools.bin, script },
    );
    assert.equal(result.code, 1, result.all);
    for (const step of ["format", "lint", "ast", "coverage"])
      assert.match(result.out, new RegExp(`^FAIL +python +${step} +.*exit 2`, "m"), result.all);
    assert.doesNotMatch(result.all, /not installed/);
    assert.deepEqual(
      tools.calls().filter((call: string) => call.startsWith("ruff ")),
      [],
    );
  });
}

// The settings and variables that made uv itself exit 0 over an outdated lock, run through the real uv.
const realUv = spawnSync("sh", ["-c", "command -v uv"], { encoding: "utf8" }).stdout.trim();
const python = spawnSync("sh", ["-c", "command -v python3"], { encoding: "utf8" }).stdout.trim();
const project = (version: string, extra = "") =>
  `[project]\nname = "x"\nversion = "${version}"\nrequires-python = ">=3.11"\ndependencies = []\n${extra}`;

test("the real uv cannot be talked out of the lock check", (t) => {
  if (!realUv) return unreachable(t, "uv");
  const tools = makeTools(["ruff"]);
  symlinkSync(realUv, join(tools.bin, "uv"));
  const cache = tempDir("uv-cache-");
  const env = { UV_CACHE_DIR: cache, UV_PYTHON: python, UV_OFFLINE: "1" };
  const locked = (files: Record<string, string>) => {
    const repo = makeRepo(files);
    const made = spawnSync(realUv, ["lock", "-q"], {
      cwd: repo,
      env: { ...process.env, ...env },
      encoding: "utf8",
    });
    assert.equal(made.status, 0, made.stderr);
    return repo;
  };
  const lint = (repo: string, extra = {}) =>
    run(repo, ["--enforce", "--only", "lint", "--base", "main"], {
      bin: tools.bin,
      env: { ...env, ...extra },
    });
  const current = locked({ "pyproject.toml": project("0"), "a.py": "x = 1\n" });
  assert.equal(lint(current).code, 0, lint(current).all);
  const stale = () => {
    const repo = locked({ "pyproject.toml": project("0"), "a.py": "x = 1\n" });
    write(repo, "pyproject.toml", project("1"));
    return repo;
  };
  for (const variable of ["UV_NO_SYNC", "UV_NO_PROJECT", "UV_PROJECT", "UV_WORKING_DIR"]) {
    const result = lint(stale(), { [variable]: variable.startsWith("UV_NO") ? "1" : current });
    assert.equal(result.code, 1, `${variable}: ${result.all}`);
  }
  const unmanaged = stale();
  write(unmanaged, "pyproject.toml", project("1", "[tool.uv]\nmanaged = false\n"));
  assert.equal(lint(unmanaged).code, 1, lint(unmanaged).all);
});

// A network blip, or an answer slower than the probe limit: the check fails once and succeeds when asked again.
test("a step replaced by the lock check cannot pass, even when the check then succeeds", () => {
  const tools = makeTools(["uv"]);
  const asked = join(tools.bin, "asked");
  writeFileSync(
    join(tools.bin, "uv"),
    `#!/bin/sh\necho "$*" >> "${join(tools.bin, "calls.log")}"\ncase "$*" in\n"lock --check") [ -e "${asked}" ] && exit 0; : > "${asked}"; echo "error: Failed to fetch" >&2; exit 2;;\nesac\n`,
  );
  const result = run(
    makeRepo(PYTHON),
    ["--enforce", "--only", "format,lint,coverage", "--base", "main"],
    { bin: tools.bin },
  );
  assert.equal(result.code, 1, result.all);
  for (const step of ["format", "lint", "coverage"])
    assert.match(result.out, new RegExp(`^FAIL +python +${step} `, "m"), result.all);
  assert.doesNotMatch(result.out, /^PASS/m);
  assert.match(result.all, /did not run/);
  assert.deepEqual(
    tools
      .calls()
      .filter((call: string) => call.includes("ruff check") || call.includes("--cov-branch")),
    [],
  );
});
