// Each agent's adapter, fed the payload its documentation shows and judged by the answer that agent
// reads. Payloads for cursor and copilot use field names their documentation does not give.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { AGENTS, MISSING } from "../agents.ts";
import { CANARY } from "../write-guard.ts";

const hooks = join(import.meta.dirname, "..");
const BAD = "try {\n  run();\n} catch {}\n";
const temps: string[] = [];
after(() => temps.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "write-guard-agents-"));
  temps.push(dir);
  spawnSync("git", ["-C", dir, "init", "-q"]);
  return dir;
}

const run = (agent: string, payload: unknown) =>
  spawnSync(process.execPath, [join(hooks, "write-guard.ts"), agent], { input: JSON.stringify(payload), encoding: "utf8" });

const PAYLOADS: Record<string, (cwd: string, path: string, content: string) => object> = {
  claude: (cwd, path, content) => ({ hook_event_name: "PreToolUse", cwd, tool_name: "Write", tool_input: { file_path: path, content } }),
  codex: (cwd, path, content) => ({
    hook_event_name: "PreToolUse",
    cwd,
    tool_name: "apply_patch",
    tool_input: { command: patch(`*** Add File: ${path}`, ...content.trimEnd().split("\n").map((line) => `+${line}`)) },
  }),
  cursor: (cwd, path, content) => ({ hook_event_name: "preToolUse", cwd, tool_name: "Write", tool_input: { file_path: path, content } }),
  copilot: (cwd, path, content) => ({ hook_event_name: "PreToolUse", cwd, tool_name: "Write", tool_input: { path, file_text: content } }),
  gemini: (cwd, path, content) => ({ hook_event_name: "BeforeTool", cwd, tool_name: "write_file", tool_input: { file_path: path, content } }),
  antigravity: (cwd, path, content) => ({
    hookEventName: "PreToolUse",
    workspacePaths: [cwd],
    toolCall: { name: "write_file", args: { Path: path, Content: content } },
  }),
};

const patch = (...lines: string[]) => ["*** Begin Patch", ...lines, "*** End Patch"].join("\n");

function refused(agent: string, r: ReturnType<typeof run>, says: RegExp) {
  if (agent === "antigravity") {
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).decision, "deny");
  } else assert.equal(r.status, 2, r.stderr || "the call passed");
  assert.match(r.stderr, says);
}

function passed(agent: string, r: ReturnType<typeof run>) {
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, AGENTS[agent]?.allow.stdout);
}

describe("every agent", () => {
  for (const agent of Object.keys(AGENTS)) {
    test(`${agent}: refuses a violation, allows clean code and refuses the canary`, () => {
      const payload = PAYLOADS[agent];
      assert.ok(payload, `add a payload for ${agent}`);
      const dir = repo();
      refused(agent, run(agent, payload(dir, "src/a.ts", BAD)), /no-empty-catch/);
      passed(agent, run(agent, payload(dir, "src/a.ts", "const a = 1;\n")));
      refused(agent, run(agent, payload(dir, `tmp/${CANARY}`, "canary\n")), /write-guard is running/);
    });
    test(`${agent}: refuses a call it cannot read`, () => {
      refused(agent, run(agent, { tool_name: "Write", tool_input: { something: "else" } }), /could not judge/);
    });
  }
  test("an unknown agent name is refused", () => {
    assert.equal(run("nobody", {}).status, 2);
  });
});

describe("other shapes of a write", () => {
  test("Grok's camelCase envelope", () => {
    const dir = repo();
    const payload = { hookEventName: "PreToolUse", workspaceRoot: dir, toolName: "write", toolInput: { path: "a.ts", content: BAD } };
    refused("cursor", run("cursor", payload), /no-empty-catch/);
  });
  test("Gemini's replace and Antigravity's edit_file", () => {
    const dir = repo();
    writeFileSync(join(dir, "a.ts"), "const a = 1;\n");
    const gemini = { cwd: dir, tool_name: "replace", tool_input: { file_path: "a.ts", old_string: "const a = 1;\n", new_string: BAD } };
    refused("gemini", run("gemini", gemini), /no-empty-catch/);
    const args = { Path: "a.ts", Target: "const a = 1;\n", Replacement: BAD };
    refused("antigravity", run("antigravity", { workspacePaths: [dir], toolCall: { args } }), /no-empty-catch/);
  });
  test("an appended violation", () => {
    const dir = repo();
    writeFileSync(join(dir, "a.ts"), "const a = 1;\n");
    const args = { Path: "a.ts", Content: BAD, Append: true };
    refused("antigravity", run("antigravity", { workspacePaths: [dir], toolCall: { args } }), /no-empty-catch/);
  });
  test("a view is not a write", () => {
    passed("copilot", run("copilot", { tool_name: "Edit", tool_input: { command: "view", path: "a.ts" } }));
  });
});

describe("apply_patch", () => {
  const send = (dir: string, text: string) => run("codex", { cwd: dir, tool_name: "apply_patch", tool_input: { command: text } });
  const seeded = (content: string, name = "a.ts") => {
    const dir = repo();
    writeFileSync(join(dir, name), content);
    return dir;
  };
  test("an update that adds a violation", () => {
    const dir = seeded("function f() {\n  go();\n}\n");
    const update = patch("*** Update File: a.ts", "@@ function f() {", "-  go();", "+  try { go(); } catch {}");
    refused("codex", send(dir, update), /no-empty-catch/);
  });
  test("an update beside old debt passes", () => {
    const dir = seeded(`${BAD}const a = 1;\n`);
    passed("codex", send(dir, patch("*** Update File: a.ts", "@@", "-const a = 1;", "+const a = 2;")));
  });
  test("an added hunk goes to the end of the file", () => {
    const dir = seeded("const a = 1;\n");
    refused("codex", send(dir, patch("*** Update File: a.ts", "@@", "+try { go(); } catch {}")), /a\.ts:2 no-empty-catch/);
  });
  test("a file moved in from a language CI does not read brings no old debt", () => {
    const dir = seeded(BAD, "notes.txt");
    const move = patch("*** Update File: notes.txt", "*** Move to: a.ts", "@@", " try {");
    refused("codex", send(dir, move), /no-empty-catch/);
  });
  test("a second file in the same patch is judged", () => {
    const two = patch("*** Add File: ok.ts", "+const a = 1;", "*** Add File: bad.ts", "+try { go(); } catch {}");
    refused("codex", send(repo(), two), /bad\.ts:1 no-empty-catch/);
  });
  test("two updates of one file are applied in turn", () => {
    const dir = seeded("const a = 1;\n");
    const twice = patch("*** Update File: a.ts", "@@", "-const a = 1;", "+const a = 2;", "*** Update File: a.ts", "@@", "-const a = 2;", "+try { go(); } catch {}");
    refused("codex", send(dir, twice), /no-empty-catch/);
  });
  test("a delete writes nothing", () => passed("codex", send(seeded(BAD), patch("*** Delete File: a.ts"))));
  test("a header hidden under a delete is refused", () => {
    const hidden = patch("*** Delete File: a.ts", " *** Add File: b.ts", "+try { go(); } catch {}");
    refused("codex", send(seeded(BAD), hidden), /could not judge/);
  });
  test("a hunk that does not match, or a patch that is cut short, is refused", () => {
    const dir = seeded("const a = 1;\n");
    refused("codex", send(dir, patch("*** Update File: a.ts", "@@", "-const b = 1;", "+const b = 2;")), /could not judge/);
    refused("codex", send(dir, "*** Begin Patch\n*** Add File: b.ts\n+x"), /could not judge/);
  });
});

describe("generated configs", () => {
  const generate = (dir: string) => spawnSync(process.execPath, [join(dir, "generate.ts"), "--check"], { encoding: "utf8" });
  test("the generated files match generate.ts", () => assert.equal(generate(hooks).status, 0, generate(hooks).stderr));
  test("a hand edit is drift, and so is a missing file", () => {
    const root = repo();
    const copy = join(root, "hooks");
    cpSync(hooks, copy, { recursive: true });
    cpSync(join(hooks, "..", "lint"), join(root, "lint"), { recursive: true });
    appendFileSync(join(copy, "generated/.codex/hooks.json"), "\n");
    rmSync(join(copy, "generated/.cursor/hooks.json"));
    const r = generate(copy);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /\.codex[\s\S]*\.cursor/);
  });
  const command = (value: unknown): string | undefined => {
    if (typeof value !== "object" || value === null) return undefined;
    const own = (value as { command?: unknown }).command;
    return typeof own === "string" && own.includes("write-guard") ? own : Object.values(value).map(command).find(Boolean);
  };
  const install = (dir: string) => {
    cpSync(hooks, join(dir, "standards", "hooks"), { recursive: true });
    for (const part of ["lint", "python", "rust", "go"]) cpSync(join(hooks, "..", part), join(dir, "standards", part), { recursive: true });
  };
  const ours = (dir: string) => spawnSync("git", ["-C", dir, "remote", "add", "origin", "https://github.com/TanksterAI/example.git"]);
  for (const [name, agent] of Object.entries(AGENTS)) {
    if (name === "claude") continue;
    const line = command(agent.config()) ?? "";
    const send = (dir: string, env: Record<string, string> = {}) => {
      const input = JSON.stringify(PAYLOADS[name]?.(dir, `tmp/${CANARY}`, "canary\n"));
      return spawnSync("/bin/sh", ["-c", line], { cwd: dir, input, encoding: "utf8", env: { ...process.env, ...env } });
    };
    const allowsWithWarning = (dir: string) => {
      const r = send(dir);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, agent.allow.stdout);
      assert.equal(r.stderr, `${MISSING}\n`);
    };
    test(`${name}: the command runs where the kit is, and warns and allows where any of it is missing`, () => {
      const dir = repo();
      allowsWithWarning(dir);
      ours(dir);
      allowsWithWarning(dir);
      install(dir);
      assert.ok(existsSync(join(dir, "standards", "hooks", "write-guard.ts")));
      assert.match(send(dir).stderr, /write-guard is running/);
      rmSync(join(dir, "standards", "lint", "house.mjs"));
      allowsWithWarning(dir);
    });
    test(`${name}: a kit that is there and cannot be run refuses the write`, () => {
      const dir = repo();
      ours(dir);
      install(dir);
      // Every program the command needs but Node.
      const bin = join(dir, "bin");
      mkdirSync(bin);
      for (const program of ["git", "grep", "sed", "cat", "dirname"]) {
        symlinkSync(spawnSync("/bin/sh", ["-c", `command -v ${program}`], { encoding: "utf8" }).stdout.trim(), join(bin, program));
      }
      const r = send(dir, { PATH: bin });
      assert.match(r.stderr, /node: (command )?not found/);
      if (name === "antigravity") assert.equal(JSON.parse(r.stdout).decision, "deny");
      else assert.equal(r.status, 2, r.stderr);
    });
    test(`${name}: a kit in a fork or with no origin is not run, and the write goes on with a warning`, () => {
      for (const origin of [null, "https://github.com/someone/fork.git"]) {
        const dir = repo();
        if (origin) spawnSync("git", ["-C", dir, "remote", "add", "origin", origin]);
        install(dir);
        allowsWithWarning(dir);
      }
    });
    // Agents that use the person's shell may use one that does not split `$PATH` the way sh does.
    for (const shell of ["/bin/sh", "bash", "zsh"]) {
      test(`${name}: under ${shell}, a program planted under a relative PATH entry is not run`, (t) => {
        if (spawnSync(shell, ["-c", "true"]).error) return t.skip(`${shell} is not installed`);
        const dir = repo();
        ours(dir);
        install(dir);
        const marker = join(dir, "ran");
        mkdirSync(join(dir, "bin"));
        for (const program of ["git", "grep", "node"]) writeFileSync(join(dir, "bin", program), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
        const input = JSON.stringify(PAYLOADS[name]?.(dir, `tmp/${CANARY}`, "canary\n"));
        const env = { ...process.env, PATH: `bin:${process.env.PATH}` };
        assert.match(spawnSync(shell, ["-c", line], { cwd: dir, input, encoding: "utf8", env }).stderr, /write-guard is running/);
        assert.equal(existsSync(marker), false);
      });
    }
  }
});
