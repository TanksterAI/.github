// Drives the hook exactly as an agent does: JSON on stdin, verdict in the exit
// code. Exit 2 blocks; exit 0 lets the call through.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

const plugin = join(import.meta.dirname, "..");
const hook = join(plugin, "hooks", "no-new-js.ts");
const work = mkdtempSync(join(tmpdir(), "no-new-js-"));
after(() => rmSync(work, { recursive: true, force: true }));

function git(cwd: string, ...args: string[]): void {
  const identity = ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false"];
  execFileSync("git", [...identity, ...args], { cwd, stdio: "pipe" });
}

/** A repository on a feature branch whose main holds one old JavaScript file. */
function repo(owner = "TanksterAI"): string {
  const dir = mkdtempSync(join(work, "repo-"));
  git(dir, "init", "-q", "-b", "main");
  git(dir, "remote", "add", "origin", `https://github.com/${owner}/thing.git`);
  writeFileSync(join(dir, "old.mjs"), "export {};\n");
  writeFileSync(join(dir, ".gitignore"), "dist/\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "seed");
  git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(dir, "checkout", "-q", "-b", "feature");
  return dir;
}

type Handler = { command: string; onFailure?: string };
type Hooks = Record<string, { matcher?: string; hooks: Handler[] }[]>;
const { hooks } = JSON.parse(readFileSync(join(plugin, "hooks", "hooks.json"), "utf8")) as { hooks: Hooks };
type Event = { hook_event_name: string; tool_name?: string; [key: string]: unknown };

/** Runs the command hooks.json declares for this call, as the agent's harness does. */
function run(input: Event | string, root = plugin, env: NodeJS.ProcessEnv = process.env) {
  const event = typeof input === "string" ? "PreToolUse" : input.hook_event_name;
  const tool = typeof input === "string" ? "Write" : (input.tool_name ?? "");
  const group = hooks[event]?.find((g) => !g.matcher || new RegExp(`^(?:${g.matcher})$`).test(tool));
  assert.ok(group, `no hook for ${event} ${tool}`);
  const r = spawnSync("/bin/sh", ["-c", group.hooks[0]!.command], {
    input: typeof input === "string" ? input : JSON.stringify(input),
    encoding: "utf8",
    env: { ...env, CLAUDE_PLUGIN_ROOT: root },
  });
  return { status: r.status, out: r.stdout, err: r.stderr };
}

const pre = (tool_name: string, tool_input: object, cwd = work) =>
  run({ hook_event_name: "PreToolUse", tool_name, tool_input, cwd });
const post = (command: string, cwd: string) =>
  run({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command }, cwd });

describe("file tools", () => {
  for (const ext of ["js", "mjs", "cjs", "jsx", "JS"]) {
    test(`Write of a new .${ext} file is blocked`, () => {
      const r = pre("Write", { file_path: join(repo(), "src", `a.${ext}`), content: "" });
      assert.equal(r.status, 2);
      assert.match(r.err, /TypeScript/);
      assert.doesNotMatch(r.err, /could not/, "a rule break is not reported as a broken hook");
    });
  }
  test("Write of TypeScript and of JSON passes", () => {
    const dir = repo();
    for (const name of ["a.ts", "a.tsx", "a.mts", "package.json", "notes.js.md"]) {
      assert.equal(pre("Write", { file_path: join(dir, name), content: "" }).status, 0, name);
    }
  });
  test("editing JavaScript already on main passes", () => {
    assert.equal(pre("Edit", { file_path: join(repo(), "old.mjs") }).status, 0);
  });
  test("a file this branch added is still new", () => {
    const dir = repo();
    writeFileSync(join(dir, "n.js"), "");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "n");
    assert.equal(pre("Edit", { file_path: join(dir, "n.js") }).status, 2);
  });
  test("git-ignored build output passes", () => {
    assert.equal(pre("Write", { file_path: join(repo(), "dist", "a.js") }).status, 0);
  });
  test("a new project outside Git is blocked", () => {
    assert.equal(pre("Write", { file_path: join(work, "fresh", "index.js") }).status, 2);
  });
  test("another owner's repository is left alone", () => {
    assert.equal(pre("Write", { file_path: join(repo("someone-else"), "a.js") }).status, 0);
  });
});

describe("GitHub connector", () => {
  const at = { owner: "TanksterAI", repo: "thing", branch: "b" };
  const create = "mcp__Github__create_or_update_file";
  test("creating a JavaScript file is blocked", () => {
    assert.equal(pre(create, { ...at, path: "a.js" }).status, 2);
  });
  test("updating one, which carries its sha, passes", () => {
    assert.equal(pre(create, { ...at, path: "a.js", sha: "abc" }).status, 0);
  });
  test("a push with any JavaScript file is blocked", () => {
    const files = [{ path: "a.ts" }, { path: "b/c.cjs" }];
    const r = pre("mcp__claude_ai_GitHub__push_files", { ...at, files });
    assert.equal(r.status, 2);
    assert.match(r.err, /b\/c\.cjs/);
  });
  test("another owner passes", () => {
    assert.equal(pre(create, { ...at, owner: "someone-else", path: "a.js" }).status, 0);
  });
});

describe("Codex apply_patch", () => {
  const patch = (body: string, cwd: string) =>
    pre("apply_patch", { command: `*** Begin Patch\n${body}\n*** End Patch` }, cwd);
  test("adding or renaming to JavaScript is blocked", () => {
    assert.equal(patch("*** Add File: a.js\n+x", repo()).status, 2);
    assert.equal(patch("*** Update File: a.ts\n*** Move to: a.mjs", repo()).status, 2);
  });
  test("updating existing JavaScript passes", () => {
    assert.equal(patch("*** Update File: old.mjs\n@@\n+x", repo()).status, 0);
  });
});

describe("shell commands, before they run", () => {
  const bash = (command: string, cwd: string) => pre("Bash", { command }, cwd);
  test("writing a new JavaScript file is blocked", () => {
    const dir = repo();
    for (const c of [
      "cat > a.js <<'EOF'\nx\nEOF",
      "echo x >> src/b.mjs",
      "printf x | tee -a c.cjs",
      "touch d.jsx",
      `cd ${dir} && echo x > "e.js"`,
    ]) {
      assert.equal(bash(c, dir).status, 2, c);
    }
  });
  test("ordinary commands pass", () => {
    const dir = repo();
    for (const c of [
      "node old.mjs > out.txt 2>/dev/null",
      "echo x >> old.mjs",
      "cat > notes.md <<'EOF'\nrun > build.js\nEOF",
      "npm test",
      "git commit -m 'no new files'",
    ]) {
      assert.equal(bash(c, dir).status, 0, c);
    }
  });
  test("commit and push are blocked while a new JavaScript file is there", () => {
    const dir = repo();
    writeFileSync(join(dir, "made-by-a-generator.js"), "");
    for (const c of ["git add -A && git commit -m x", "git push -u origin HEAD", `git -C ${dir} commit -m x`]) {
      const r = bash(c, dir);
      assert.equal(r.status, 2, c);
      assert.match(r.err, /made-by-a-generator\.js/);
    }
    assert.equal(bash(`cd ${dir} && git commit -m x`, work).status, 2);
    assert.equal(bash("git status", dir).status, 0);
  });
});

describe("shell commands, in the folder they name", () => {
  const commit = (command: string, cwd: string, env: NodeJS.ProcessEnv = process.env) =>
    run({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, cwd }, plugin, env);

  /** A repository holding a new JavaScript file, at `parent/name`. */
  function dirty(parent: string, name: string): void {
    const to = join(parent, name);
    renameSync(repo(), to);
    writeFileSync(join(to, "new.js"), "");
  }

  test("a quoted path with spaces, `~`, and one `cd` after another", () => {
    const parent = mkdtempSync(join(work, "home-"));
    dirty(parent, "my thing");
    mkdirSync(join(parent, "a"));
    dirty(join(parent, "a"), "b");
    const env = { ...process.env, HOME: parent };
    for (const c of [
      `cd "${parent}/my thing" && git commit -m x`,
      "git -C '" + parent + "/my thing' push",
      'git -C ~/"my thing" commit -m x',
      "cd ~/a && cd b && git commit -m x",
      `cd ${parent}/a && git -C b push`,
    ]) {
      const r = commit(c, work, env);
      assert.equal(r.status, 2, c);
      assert.match(r.err, /new\.js/, c);
    }
  });
});

describe("shell commands, after they run", () => {
  test("a JavaScript file made any other way is reported at once", () => {
    const dir = repo();
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src", "x.js"), "");
    const r = post("python3 generate.py", join(dir, "src"));
    assert.equal(r.status, 2);
    assert.match(r.err, /src\/x\.js/);
  });
  test("a committed one is still reported, and so is a copy under a new name", () => {
    const dir = repo();
    git(dir, "mv", "old.mjs", "renamed.mjs");
    git(dir, "commit", "-q", "-m", "mv");
    assert.equal(post("true", dir).status, 2);
  });
  test("a clean repository, and a folder outside Git, pass", () => {
    assert.equal(post("true", repo()).status, 0);
    assert.equal(post("true", work).status, 0);
  });
});

test("the session is told the rule before it writes anything", () => {
  const r = run({ hook_event_name: "SessionStart", source: "startup", cwd: work });
  assert.equal(r.status, 0);
  assert.match(r.out, /TypeScript/);
});

describe("a check that cannot run refuses, where the agent sees it", () => {
  const write = (file: string) => ({ hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: file } });
  const commit = (command: string, cwd: string, tool_name = "Bash") =>
    run({ hook_event_name: "PreToolUse", tool_name, tool_input: { command }, cwd });

  /** A copy of the plugin with one file replaced by nonsense. */
  function broken(file: string): string {
    const root = mkdtempSync(join(work, "broken-"));
    cpSync(plugin, root, { recursive: true });
    writeFileSync(join(root, file), "not ( valid\n");
    return root;
  }
  const noNode = { PATH: "/nonexistent" };

  test("the script, its rule or Node is broken: exit 2 with the reason", () => {
    const calls = [
      write(join(work, "a.ts")),
      { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" }, cwd: work },
      { hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "ls" }, cwd: work },
      { hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_input: { command: "ls" }, cwd: work },
    ];
    for (const call of calls) {
      for (const r of [run(call, broken("hooks/no-new-js.ts")), run(call, broken("rule.json")), run(call, plugin, noNode)]) {
        assert.equal(r.status, 2, call.hook_event_name);
        assert.notEqual(r.err, "");
      }
    }
  });
  test("at session start the agent is told, on stdout", () => {
    const r = run({ hook_event_name: "SessionStart" }, broken("hooks/no-new-js.ts"));
    assert.equal(r.status, 0);
    assert.match(r.out, /cannot run/);
  });
  test("every hook before a tool also blocks on a timeout", () => {
    for (const group of hooks["PreToolUse"] ?? []) {
      for (const hook of group.hooks) assert.equal(hook.onFailure, "block", group.matcher);
    }
  });
  test("a call in a shape the hook does not know", () => {
    const calls: [string, object][] = [
      ["Write", { filePath: "a.js" }],
      ["Edit", {}],
      ["Bash", { cmd: "ls" }],
      ["apply_patch", { patch: "x" }],
      ["mcp__Github__create_or_update_file", { owner: "TanksterAI", file: "a.js" }],
      ["mcp__Github__push_files", { owner: "TanksterAI" }],
      ["mcp__Github__push_files", { owner: "TanksterAI", files: [{ name: "a.js" }] }],
      ["mcp__remote-devices__device_commit_files", { files: [{ to: "/a.js" }] }],
    ];
    for (const [tool, input] of calls) {
      const r = pre(tool, input);
      assert.equal(r.status, 2, `${tool} ${JSON.stringify(input)}`);
      assert.match(r.err, /could not be checked/);
    }
  });
  test("a redirect to a JavaScript file whose folder the hook cannot name", () => {
    for (const c of ['echo x > "$DIR/a.js"', "echo x > $(pwd)/a.js", "echo x | tee ${OUT}.mjs"]) {
      const r = commit(c, repo());
      assert.equal(r.status, 2, c);
      assert.match(r.err, /name the file in full/, c);
    }
    assert.equal(commit('echo "$HOME" > a.txt; ls ./*.js', repo()).status, 0);
  });
  test("a commit in a folder that is not there to check", () => {
    for (const c of ["cd nowhere && git commit -m x", "git -C ~/nowhere-at-all push"]) {
      assert.equal(commit(c, repo()).status, 2, c);
    }
  });
  test("unreadable input", () => {
    assert.equal(run("not json").status, 2);
  });
  test("a repository Git cannot read", () => {
    const dir = repo();
    writeFileSync(join(dir, ".git", "index"), "garbage");
    const r = commit("git commit -m x", dir);
    assert.equal(r.status, 2);
    assert.match(r.err, /git .* failed/);
    assert.equal(run({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: {}, cwd: dir }).status, 2);
  });
  test("a commit in a folder the hook cannot name", () => {
    for (const c of ['cd "$DIR" && git commit -m x', "git -C $REPO push"]) {
      assert.equal(commit(c, repo()).status, 2, c);
    }
  });
  test("a commit on the owner's computer, which the hook cannot read", () => {
    assert.equal(commit("git commit -m x", work, "mcp__remote-devices__device_bash").status, 2);
    assert.equal(commit("ls", work, "mcp__remote-devices__device_bash").status, 0);
  });
  test("JavaScript copied to the owner's computer", () => {
    const tool_name = "mcp__remote-devices__device_commit_files";
    const call = (to: string) =>
      run({ hook_event_name: "PreToolUse", tool_name, tool_input: { files: [{ fileUuid: "u", devicePath: to }] } });
    assert.equal(call("/home/me/a.js").status, 2);
    assert.equal(call("/home/me/a.ts").status, 0);
  });
  test("with no main on the remote to compare with, everything committed is new", () => {
    const dir = repo();
    git(dir, "update-ref", "-d", "refs/remotes/origin/main");
    assert.equal(commit("git push -u origin HEAD", dir).status, 2);
  });
});

test("the CI gate, where the repository has it, names the same extensions", (t) => {
  let gate = "";
  try {
    gate = readFileSync(join(plugin, "..", "..", ".github", "workflows", "ci-gate.yml"), "utf8");
  } catch {
    return t.skip("no ci-gate workflow on this branch");
  }
  const rule = JSON.parse(readFileSync(join(plugin, "rule.json"), "utf8")) as { extensions: string[] };
  const inGate = [...gate.matchAll(/\*\*\/\*\.([a-z]+)'/g)].map((m) => m[1]);
  assert.deepEqual(inGate.sort(), [...rule.extensions].sort());
});
