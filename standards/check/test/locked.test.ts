// Two ways a run stayed green over something stale or unchecked: an outdated uv lock, and a Cargo warning.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { makeRepo, makeTools, run } from "./helpers.mjs";

const PYTHON = { "pyproject.toml": '[project]\nname = "x"\n', "a.py": "x = 1\n", "uv.lock": "" };

for (const [flags, lock] of [
  [["--enforce"], "--locked"],
  [[], "--frozen"],
] as const) {
  test(`a uv repository's steps run with ${lock} ${flags.length ? "under --enforce" : "locally"}`, () => {
    const tools = makeTools(["uv"]);
    run(makeRepo(PYTHON), [...flags, "--only", "lint", "--base", "main"], { bin: tools.bin });
    const lint = tools.calls().filter((call: string) => call.includes("ruff check"));
    assert.ok(lint.length > 0 && lint.every((call: string) => call.startsWith(`uv run ${lock} `)), tools.calls().join("\n"));
  });
}

const WORKFLOW = join(dirname(fileURLToPath(import.meta.url)), "../../../.github/workflows/rust-ci.yml");

test("the Clippy step's environment fails a workspace member that inherits no lints", () => {
  const step = readFileSync(WORKFLOW, "utf8").split("- name: Clippy")[1]?.split("- name: Test")[0] ?? "";
  const denied = /^ +CARGO_BUILD_WARNINGS: (\S+)$/m.exec(step)?.[1];
  const dir = mkdtempSync(join(tmpdir(), "rust-lints-"));
  try {
    writeFileSync(join(dir, "Cargo.toml"), '[workspace]\nmembers = ["m"]\nresolver = "3"\n[workspace.lints.rust]\nunsafe_code = "forbid"\n');
    mkdirSync(join(dir, "m/src"), { recursive: true });
    writeFileSync(join(dir, "m/Cargo.toml"), '[package]\nname = "m"\nversion = "0.0.0"\nedition = "2024"\n');
    writeFileSync(join(dir, "m/src/lib.rs"), "");
    const env = { ...process.env, ...(denied ? { CARGO_BUILD_WARNINGS: denied } : {}) };
    const clippy = spawnSync("cargo", ["clippy", "--", "-D", "warnings"], { cwd: dir, env, encoding: "utf8" });
    assert.equal(clippy.status, 101, `${clippy.error ?? ""}${clippy.stderr}`);
    assert.match(clippy.stderr, /build\.warnings/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
