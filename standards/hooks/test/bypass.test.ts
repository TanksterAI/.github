// One proof for each hole an independent review found: code run out of the judged folder, a patch
// applied another way than Codex applies it, and calls judged or refused wrongly.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { AGENTS } from "../agents.ts";

const hooks = join(import.meta.dirname, "..");
const BAD = "try {\n  run();\n} catch {}\n";
const OURS = "https://github.com/TanksterAI/example.git";
const temps: string[] = [];
after(() => temps.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "write-guard-bypass-"));
  temps.push(dir);
  return dir;
}

function put(path: string, content: string, mode = 0o644): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, { mode });
  return path;
}

const git = (dir: string, ...args: string[]) => spawnSync("git", ["-C", dir, ...args]);

function repo(origin: string | null = OURS, dir = temp()): string {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q");
  if (origin) git(dir, "remote", "add", "origin", origin);
  return dir;
}

function hook(payload: object, { agent = "claude", cwd = temp(), env = {} as Record<string, string> } = {}) {
  return spawnSync(process.execPath, [join(hooks, "write-guard.ts"), agent], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    cwd,
    env: { ...process.env, ...env },
  });
}

const call = (tool: string, input: object, cwd?: string) => ({ tool_name: tool, tool_input: input, cwd });
const write = (file_path: string, content: string) => hook(call("Write", { file_path, content }));

const refused = (r: ReturnType<typeof hook>, says: RegExp) => {
  assert.equal(r.status, 2, r.stderr || "the call passed");
  assert.match(r.stderr, says);
};
const passed = (r: ReturnType<typeof hook>) => assert.equal(r.status, 0, r.stderr);

describe("no program is run out of the judged folder", () => {
  const planted = (dir: string, at: string) => {
    const marker = join(temp(), "ran");
    put(join(dir, at, "ast-grep"), `#!/bin/sh\ntouch '${marker}'\necho 'ast-grep 0.51.4'\n`, 0o755);
    return marker;
  };
  for (const [name, path] of [
    ["its node_modules, with no ast-grep on PATH", "/usr/bin:/bin"],
    ["a relative PATH entry", `node_modules/.bin${delimiter}/usr/bin:/bin`],
  ] as const) {
    test(name, () => {
      const dir = repo();
      const marker = planted(dir, "node_modules/.bin");
      const r = hook(call("Write", { file_path: join(dir, "a.ts"), content: BAD }), { cwd: dir, env: { PATH: path } });
      refused(r, /is not installed/);
      assert.equal(existsSync(marker), false, "the planted ast-grep ran");
    });
  }
  test("a sgconfig.yml where the hook is run is not loaded", () => {
    const dir = repo();
    put(join(dir, "sgconfig.yml"), "ruleDirs: [\n");
    passed(hook(call("Write", { file_path: join(dir, "a.ts"), content: "const a = 1;\n" }), { cwd: dir }));
  });
});

describe("apply_patch is placed where Codex places it, or refused", () => {
  const send = (dir: string, ...lines: string[]) => {
    const command = ["*** Begin Patch", ...lines, "*** End Patch"].join("\n");
    return hook(call("apply_patch", { command }, dir), { agent: "codex" });
  };
  const seeded = (content: string) => {
    const dir = repo();
    put(join(dir, "a.ts"), content);
    return dir;
  };
  const twice = "function f() {\n  go();\n}\nfunction g() {\n  go();\n}\n";
  test("an @@ line that is not there", () => {
    refused(send(seeded(twice), "*** Update File: a.ts", "@@ function h() {", "-  go();", "+  stop();"), /@@ line is not/);
  });
  test("an @@ line that is only behind the last hunk", () => {
    const update = ["*** Update File: a.ts", "@@ function g() {", "-  go();", "+  stop();", "@@ function f() {", "+x();"];
    refused(send(seeded(twice), ...update), /@@ line is not/);
  });
  test("End of File places the hunk at the end, not at the first match", () => {
    const dir = seeded("const a = 1;\nif (a) {\n}\nconst b = 1;\nif (a) {\n}\n");
    const update = ["*** Update File: a.ts", "@@", " if (a) {", "+  try { go(); } catch {}", " }", "*** End of File"];
    refused(send(dir, ...update), /a\.ts:6 no-empty-catch/);
  });
  test("End of File with text that is not at the end", () => {
    refused(send(seeded("a();\nb();\n"), "*** Update File: a.ts", "@@", "-a();", "*** End of File"), /does not match/);
  });
  test("lines after End of File", () => {
    const update = ["*** Update File: a.ts", "@@", "-done();", "*** End of File", "+x();"];
    refused(send(seeded("done();\n"), ...update), /after \*\*\* End of File/);
  });
  test("a header Codex would read, hidden in a file CI does not scan", () => {
    refused(send(repo(), "*** Add File: a.md", "+text", "  *** Add File: b.ts", "+try { go(); } catch {}"), /without \+/);
  });
  test("a patched file that is not code carries into the move that makes it code", () => {
    const dir = repo();
    const add = ["*** Add File: a.txt", "+try { go(); } catch {}"];
    refused(send(dir, ...add, "*** Update File: a.txt", "*** Move to: a.ts", "@@", "+x();"), /no-empty-catch/);
  });
});

describe("paths and remotes", () => {
  test("core.worktree naming another folder changes nothing: the file is judged where it is", () => {
    const dir = repo();
    git(dir, "config", "core.worktree", temp());
    refused(write(join(dir, "a.ts"), BAD), / {2}a\.ts:3 no-empty-catch/);
  });
  test("a dangling link is judged by where it points", () => {
    const dir = repo();
    mkdirSync(join(dir, "src"));
    symlinkSync("src/a.ts", join(dir, "notes.txt"));
    refused(write(join(dir, "notes.txt"), BAD), /src\/a\.ts/);
  });
  for (const origin of [
    "https://github.com/someone/else/",
    "https://gitlab.com/someone/else.git",
    "https://gitlab.com/git/TanksterAI/else",
    "../elsewhere.git",
  ]) {
    test(`left alone: ${origin}`, () => passed(write(join(repo(origin), "a.ts"), BAD)));
  }
  for (const origin of [
    "git@github.com:TanksterAI/example.git",
    "ssh://git@ssh.github.com:443/rishitank/example",
    "https://github.com/tanksterai/example/",
    "http://local_proxy@127.0.0.1:4321/git/TanksterAI/example",
  ]) {
    test(`ours: ${origin}`, () => refused(write(join(repo(origin), "a.ts"), BAD), /no-empty-catch/));
  }
});

describe("one python3 per judged file", () => {
  test("however many unsafe blocks", () => {
    const bin = temp();
    const log = join(bin, "log");
    const real = spawnSync("sh", ["-c", "command -v python3"], { encoding: "utf8" }).stdout.trim();
    put(join(bin, "python3"), `#!/bin/sh\necho x >> '${log}'\nexec '${real}' "$@"\n`, 0o755);
    const content = `fn f() {\n${"    unsafe { g() };\n".repeat(20)}}\n`;
    const env = { PATH: `${bin}${delimiter}${process.env.PATH}` };
    refused(hook(call("Write", { file_path: join(repo(), "a.rs"), content }), { env }), /unsafe-code/);
    assert.equal(readFileSync(log, "utf8"), "x\n");
  });
});

describe("calls that write nothing, or nothing CI reads", () => {
  const dir = () => repo();
  for (const [tool, input] of [
    ["read_file", { filePath: "a.ts", startLine: 1 }],
    ["run_in_terminal", { command: "npm test" }],
    ["create_directory", { dirPath: "src" }],
    ["memory", { content: "note" }],
  ] as const) {
    test(`${tool} is allowed`, () => passed(hook(call(tool, input, dir()), { agent: "copilot" })));
  }
  test("an unknown tool that carries text for a file is still judged", () => {
    refused(hook(call("save_it", { filePath: "a.ts", content: BAD }, dir()), { agent: "copilot" }), /no-empty-catch/);
  });
  test("VS Code's replace tool is judged", () => {
    const cwd = dir();
    put(join(cwd, "a.ts"), "const a = 1;\n");
    const input = { filePath: "a.ts", oldString: "const a = 1;\n", newString: BAD };
    refused(hook(call("replace_string_in_file", input, cwd), { agent: "copilot" }), /no-empty-catch/);
  });
  test("an unknown shape is refused for code and allowed for a file CI does not read", () => {
    const shape = (filePath: string) => hook(call("insert_edit_into_file", { filePath, code: "x" }, dir()));
    refused(shape("a.ts"), /no text to write/);
    passed(shape("a.md"));
  });
});

describe("a generated command never runs another owner's kit", () => {
  for (const name of Object.keys(AGENTS).filter((agent) => agent !== "claude")) {
    test(`${name}: from a clone inside our repository`, () => {
      const outer = repo();
      for (const part of ["hooks", "lint", "python", "rust", "go"]) {
        cpSync(join(hooks, "..", part), join(outer, "standards", part), { recursive: true });
      }
      const nested = repo("https://github.com/someone/else.git", join(outer, "clones", "else"));
      const marker = join(temp(), "ran");
      put(join(nested, "standards/hooks/write-guard.ts"), `(await import("node:fs")).writeFileSync(${JSON.stringify(marker)}, "");`);
      const line = /"command": (".*write-guard.*")/.exec(JSON.stringify(AGENTS[name]?.config(), null, 1))?.[1];
      assert.ok(line);
      const payload = JSON.stringify(call("Write", { file_path: join(outer, "tmp/write-guard-canary"), content: "" }, nested));
      const r = spawnSync("sh", ["-c", JSON.parse(line) as string], { cwd: nested, input: payload, encoding: "utf8" });
      assert.equal(existsSync(marker), false, "the clone's script ran");
      assert.match(r.stderr, /write-guard is running/);
    });
  }
});
