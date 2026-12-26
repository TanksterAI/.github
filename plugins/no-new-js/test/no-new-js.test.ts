// Drives the hook exactly as an agent does: JSON on stdin, verdict in the exit
// code. Exit 2 blocks; exit 0 lets the call through.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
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

/**
 * Claude Code's matcher rule: empty or `*` is everything; a plain list of names
 * is compared whole; anything else is a regular expression, NOT anchored.
 */
function matches(matcher: string | undefined, tool: string): boolean {
  if (!matcher || matcher === "*") return true;
  if (/^[\w\- ,|]+$/.test(matcher)) return matcher.split(/[|,]/).some((name) => name.trim() === tool);
  return new RegExp(matcher).test(tool);
}

/** Runs the command hooks.json declares for this call, as the agent's harness does. */
function run(input: Event | string, root = plugin, env: NodeJS.ProcessEnv = process.env) {
  const event = typeof input === "string" ? "PreToolUse" : input.hook_event_name;
  const tool = typeof input === "string" ? "Write" : (input.tool_name ?? "");
  const group = hooks[event]?.find((g) => matches(g.matcher, tool));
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
  const noTools = { PATH: "/nonexistent" };

  test("the script or its rule is broken, or no tool is on PATH: exit 2 with the reason", () => {
    const calls = [
      write(join(work, "a.ts")),
      { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" }, cwd: work },
      { hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "ls" }, cwd: work },
      { hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_input: { command: "ls" }, cwd: work },
    ];
    for (const call of calls) {
      for (const r of [run(call, broken("hooks/no-new-js.ts")), run(call, broken("rule.json")), run(call, plugin, noTools)]) {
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
      for (const hook of group.hooks) assert.equal(hook.onFailure, "block", group.matcher ?? "");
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
    for (const c of ['echo x > "$DIR/a.js"', "echo x > $(cat where)/a.js", "echo x | tee ${OUT}.mjs"]) {
      const r = commit(c, repo());
      assert.equal(r.status, 2, c);
      assert.match(r.err, /name the file in full/, c);
    }
    assert.equal(commit('echo "$HOME" > a.txt; ls ./*.js', repo()).status, 0);
    assert.match(commit("echo x > $(pwd)/a.js", repo()).err, /JavaScript would be added/);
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

const bashIn = (command: string, cwd: string, tool_name = "Bash", env: NodeJS.ProcessEnv = process.env) =>
  run({ hook_event_name: "PreToolUse", tool_name, tool_input: { command }, cwd }, plugin, env);
const passes = (commands: string[], cwd: string, tool_name = "Bash") => {
  for (const c of commands) {
    const r = bashIn(c, cwd, tool_name);
    assert.equal(r.status, 0, `${c}\n${r.err}`);
  }
};
const refused = (commands: string[], cwd: string, tool_name = "Bash") => {
  for (const c of commands) assert.equal(bashIn(c, cwd, tool_name).status, 2, c);
};

/** A JavaScript file nobody has published yet. */
function dirtyRepo(owner = "TanksterAI", name = "new.js"): string {
  const dir = repo(owner);
  writeFileSync(join(dir, name), "");
  return dir;
}

/** Commits a file on the current branch. */
function add(dir: string, name: string): void {
  writeFileSync(join(dir, name), "");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", name);
}

/** A server copy: `main` has old.mjs and has moved on since `feature` left it. */
function server(): string {
  const dir = repo();
  add(dir, "work.ts");
  git(dir, "checkout", "-q", "main");
  add(dir, "later.ts");
  return dir;
}

function clone(from: string, ...args: string[]): string {
  const to = mkdtempSync(join(work, "clone-"));
  git(work, "clone", "-q", ...args, `file://${from}`, to);
  return to;
}

describe("repositories with little history", () => {
  test("a shallow clone with no merge base does not count old files as new", () => {
    const dir = clone(server(), "--depth", "1", "--no-single-branch");
    git(dir, "checkout", "-q", "feature");
    passes(["git commit -m x", "git push"], dir);
    assert.equal(post("true", dir).status, 0);
    assert.equal(pre("Edit", { file_path: join(dir, "old.mjs") }).status, 0);
    writeFileSync(join(dir, "n.js"), "");
    refused(["git commit -m x"], dir);
  });
  test("a shallow clone of one branch, with no main at all", () => {
    const dir = clone(server(), "--depth", "1", "--branch", "feature");
    passes(["git push"], dir);
    writeFileSync(join(dir, "n.js"), "");
    refused(["git push"], dir);
  });
  test("a repository with no remote", () => {
    const dir = repo();
    git(dir, "remote", "remove", "origin");
    passes(["git commit -m x"], dir);
    assert.equal(post("true", dir).status, 0);
    writeFileSync(join(dir, "n.js"), "");
    refused(["git commit -m x"], dir);
  });
  test("only origin/master, or only origin/HEAD, to compare with", () => {
    for (const ref of ["refs/remotes/origin/master", "refs/remotes/origin/trunk"]) {
      const dir = repo();
      git(dir, "update-ref", ref, "refs/remotes/origin/main");
      git(dir, "update-ref", "-d", "refs/remotes/origin/main");
      if (ref.endsWith("trunk")) git(dir, "symbolic-ref", "refs/remotes/origin/HEAD", ref);
      add(dir, "a.ts");
      passes(["git push"], dir);
    }
  });
});

describe("merging a main that gained JavaScript", () => {
  /** `main` on the server gains vendor.js after `dir` left it. */
  function upstreamGains(upstream: string): void {
    git(upstream, "checkout", "-q", "main");
    add(upstream, "vendor.js");
  }
  test("the merge commit passes", () => {
    const upstream = server();
    const dir = clone(upstream);
    git(dir, "checkout", "-q", "feature");
    upstreamGains(upstream);
    git(dir, "fetch", "-q", "origin");
    git(dir, "merge", "-q", "--no-commit", "--no-ff", "origin/main");
    passes(["git commit -m merge"], dir);
    git(dir, "commit", "-q", "-m", "merge");
    passes(["git push"], dir);
  });
  test("so does one fetched without a tracking ref", () => {
    const upstream = server();
    const dir = clone(upstream, "--single-branch", "--branch", "feature");
    upstreamGains(upstream);
    git(dir, "fetch", "-q", "origin", "main");
    git(dir, "merge", "-q", "--no-commit", "--no-ff", "FETCH_HEAD");
    passes(["git commit -m merge"], dir);
  });
  test("merging an unpublished local branch that added JavaScript does not", () => {
    const dir = repo();
    add(dir, "a.ts");
    git(dir, "checkout", "-q", "-b", "side", "main");
    add(dir, "n.js");
    git(dir, "checkout", "-q", "feature");
    git(dir, "merge", "-q", "--no-commit", "--no-ff", "side");
    refused(["git commit -m merge"], dir);
  });
});

describe("a relative target belongs to the folder in force at that point", () => {
  test("a later `cd`, or one inside brackets, does not move an earlier write", () => {
    const dir = repo();
    mkdirSync(join(dir, "dist"));
    refused(["echo x > a.js && cd dist", "(cd dist && true); echo x > a.js", "pushd dist; popd; touch a.js"], dir);
    passes(["cd dist && echo x > a.js", "cd -- dist && git commit -m x"], dir);
  });
  test("a `cd` into one of ours is followed", () => {
    refused([`cd ${repo()} && echo x > a.js`], repo("someone-else"));
  });
  test("a folder the hook cannot name", () => {
    refused(['cd "$DIR" && echo x > a.js'], repo());
    passes(['cd "$DIR" && echo x > a.ts'], repo());
  });
});

describe("ordinary work is not refused", () => {
  test("JavaScript-looking text that writes nothing", () => {
    passes(
      [
        'node -e "[1].map((x) => x.js)"',
        'git log --grep "a > b.js"',
        "git log --grep commit",
        "git log --oneline | grep push",
        'git commit -m "fix; cd to the root"',
        "[[ $a > b.js ]] && true",
        "echo ok # > a.js",
        "echo 'touch a.js'",
        "touch -c a.js",
        "touch -r old.mjs b.ts",
        "cat > n.md <<'EOF'\ncd nowhere\nEOF\ngit commit -m x",
        "echo x 2>&1 >/dev/null",
        "case $1 in a) echo;; esac; git status",
      ],
      repo(),
    );
  });
  test("a very large untracked tree", () => {
    const dir = repo();
    for (let i = 0; i < 6000; i++) writeFileSync(join(dir, `${"n".repeat(200)}${i}`), "");
    passes(["git commit -m x"], dir);
    assert.equal(post("true", dir).status, 0);
  });
  test("a long list of new files is cut short", () => {
    const dir = repo();
    for (let i = 0; i < 40; i++) writeFileSync(join(dir, `n${i}.js`), "");
    const r = post("true", dir);
    assert.equal(r.status, 2);
    assert.match(r.err, /and 30 more/);
  });
});

describe("writes the shell hides", () => {
  const writes = [
    "echo x >| a.js",
    "echo x &> a.js",
    "echo x 2> a.js",
    "touch a.ts b.js",
    "tee a.txt b.js </dev/null",
    "f=a.js; echo > $f",
    'f=a; echo > "${f}.js"',
    "export f=a.js && touch $f",
    "echo > a.{js,txt}",
    "curl -o a.js https://example.invalid/x",
    "curl -sSLo a.js https://example.invalid/x",
    "curl --output=a.js https://example.invalid/x",
    "curl -O https://example.invalid/lib/a.js?v=1",
    "wget https://example.invalid/a.js",
    "wget -qO a.js https://example.invalid/x",
    "bash <<EOF\necho x > a.js\nEOF",
    "cat <<'EOF' | sh\ntouch a.js\nEOF",
    "sh -c 'touch a.js'",
    'eval "touch a.js"',
    "sudo tee a.js </dev/null",
    "timeout 5 env A=1 touch a.js",
    "echo a | xargs touch a.js",
    'echo "$(touch a.js)"',
    "echo `touch a.js`",
    "cat <(touch a.js)",
    "echo x >\\\n a.js",
    "apply_patch <<'EOF'\n*** Begin Patch\n*** Add File: a.js\n+x\n*** End Patch\nEOF",
  ];
  test("each is refused", () => refused(writes, repo()));
  test("with Monitor too", () => refused(["touch a.js"], repo(), "Monitor"));
  test("a Monitor with no command passes", () => {
    assert.equal(pre("Monitor", { ws: { url: "wss://example.invalid" } }).status, 0);
  });
  test("other connectors' file writers", () => {
    const dir = repo();
    for (const tool of ["mcp__filesystem__write_file", "mcp__fs__edit_file"]) {
      assert.equal(pre(tool, { path: join(dir, "a.js") }).status, 2, tool);
      assert.equal(pre(tool, { path: join(dir, "a.ts") }).status, 0, tool);
    }
  });
});

describe("commits and pushes the shell hides", () => {
  test("in the folder the command runs in", () => {
    const dir = dirtyRepo();
    git(dir, "config", "alias.ci", "commit -v");
    git(dir, "config", "alias.ship", "!git push");
    git(dir, "config", "alias.st", "status");
    refused(
      [
        'git "commit" -m x',
        'git -c core.pager="a;b" commit -m x',
        "g=git; $g commit -m x",
        '"$GIT" commit -m x',
        "/usr/bin/git commit -m x",
        "env A=1 git commit -m x",
        "bash -c 'git commit -m x'",
        "git ci -m x",
        "git ship",
        "git -c alias.z=push z",
        "gh pr create --fill",
        "echo y | git commit -F -",
        "function f { git commit -m x; }; f",
        "f() { git push; }; f",
      ],
      dir,
    );
    passes(["git st", "gh pr view"], dir);
  });
  test("in a folder named some other way", () => {
    const dir = dirtyRepo();
    refused(
      [
        `git --git-dir=${dir}/.git --work-tree=${dir} commit -m x`,
        `git --git-dir ${dir}/.git --work-tree ${dir} push`,
        `GIT_DIR=${dir}/.git GIT_WORK_TREE=${dir} git commit -m x`,
        `if true; then cd ${dir}; git commit -m x; fi`,
        `pushd ${dir} && git commit -m x`,
        `for i in 1; do git -C ${dir} push; done`,
      ],
      work,
    );
    refused(['git -C "$D" push', 'git --git-dir="$D" push'], repo());
  });
  test("an upper-case extension", () => refused(["git commit -m x"], dirtyRepo("TanksterAI", "A.JS")));
  test("another owner's repository is left alone", () => passes(["git commit -m x"], dirtyRepo("someone-else")));
  test("a failed command is still checked afterwards", () => {
    const r = run({ hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_input: { command: "false" }, cwd: dirtyRepo() });
    assert.equal(r.status, 2);
    assert.match(r.err, /new\.js/);
  });
});

test("the owner is read from every form of remote address", () => {
  const forms = (owner: string) => [
    `ssh://git@github.com:22/${owner}/thing.git`,
    `ssh://git@ssh.github.com:443/${owner}/thing.git`,
    `git@github.com:${owner}/thing.git`,
    `http://proxy@127.0.0.1:1/git/${owner}/thing`,
  ];
  for (const [owner, status] of [["TanksterAI", 2], ["someone-else", 0]] as const) {
    for (const url of forms(owner)) {
      const dir = repo();
      git(dir, "remote", "set-url", "origin", url);
      assert.equal(pre("Write", { file_path: join(dir, "a.js") }).status, status, url);
    }
  }
});

describe("the owner's computer", () => {
  const device = "mcp__remote-devices__device_bash";
  test("commits and pushes are allowed: Git hooks and the merge check them later", () => {
    passes(
      [
        "git commit -m x",
        "git add -A && git commit -m x && git push -u origin HEAD",
        "cd ~/anywhere && npm test && git commit -m x",
        "gh pr create --fill",
        "git log --grep commit",
        'git commit -m "unclosed',
      ],
      work,
      device,
    );
  });
  test("a commit elsewhere is still checked, whatever the tool is called", () => {
    for (const tool of ["Bash", "Monitor"]) refused(["git commit -m x"], dirtyRepo(), tool);
  });
  test("appending to a file the command has checked exists", () => {
    passes(["[ -f old.mjs ] && echo x >> old.mjs", "test -e old.mjs && cd . && echo x | tee -a old.mjs"], work, device);
  });
  test("an unchecked one is refused, and the agent is told the form that passes", () => {
    const r = bashIn("echo x >> old.mjs", work, device);
    assert.equal(r.status, 2);
    assert.match(r.err, /\[ -f old\.mjs \] &&/);
    refused(
      [
        "[ -f a.js ]; echo x > a.js",
        "[ -f a.js ] || echo x > a.js",
        "true || [ -f a.js ] && echo x > a.js",
        "[ ! -f a.js ] && echo x > a.js",
        "[ -f b.js ] && echo x > a.js",
      ],
      work,
      device,
    );
  });
});

describe("with Node missing or too old", () => {
  /** A PATH with the shell's own tools and, optionally, a Node that cannot run TypeScript. */
  function without(oldNode: boolean): NodeJS.ProcessEnv {
    const bin = mkdtempSync(join(work, "bin-"));
    for (const tool of ["grep", "sed", "cat"]) {
      const found = ["/usr/bin", "/bin"].map((d) => join(d, tool)).find((p) => existsSync(p));
      symlinkSync(found!, join(bin, tool));
    }
    if (oldNode) writeFileSync(join(bin, "node"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    return { PATH: bin };
  }
  const call = (env: NodeJS.ProcessEnv, tool_name: string, tool_input: object, hook_event_name = "PreToolUse") =>
    run({ hook_event_name, tool_name, tool_input, cwd: work }, plugin, env);

  for (const [name, oldNode] of [["missing", false], ["too old", true]] as const) {
    test(`Node ${name}: Node can be installed and other work goes on`, () => {
      const env = without(oldNode);
      for (const command of [
        "curl -fsSL https://nodejs.org/dist/latest/SHASUMS256.txt",
        "brew install node",
        "apt-get install -y nodejs && node --version",
        "tar -xzf node.tar.gz -C ~/.local --strip-components=1",
        "cat package.json",
      ]) {
        for (const event of ["PreToolUse", "PostToolUse", "PostToolUseFailure"]) {
          const r = call(env, "Bash", { command, description: "install Node.js, then commit" }, event);
          assert.equal(r.status, 0, `${event} ${command}\n${r.err}`);
        }
      }
      assert.equal(call(env, "Write", { file_path: "/x/a.ts", content: 'see Node.js and "path": "a.js"' }).status, 0);
    });
    test(`Node ${name}: anything naming JavaScript, a commit or a push is refused`, () => {
      const env = without(oldNode);
      const calls: [string, object][] = [
        ["Write", { file_path: "/x/a.js", content: "" }],
        ["Edit", { file_path: "/x/a.MJS" }],
        ["mcp__Github__create_or_update_file", { path: "a.cjs" }],
        ["mcp__Github__push_files", { files: [{ path: "a.ts" }, { path: "b.jsx" }] }],
        ["mcp__remote-devices__device_commit_files", { files: [{ devicePath: "/a.js" }] }],
        ["Bash", { command: "touch a.js" }],
        ["Bash", { command: 'echo x > "a.js"' }],
        ["Bash", { command: "git commit -m x" }],
        ["Bash", { command: "git push" }],
        ["Bash", { cmd: "ls" }],
        ["apply_patch", { command: "*** Add File: a.js\n+x" }],
        ["mcp__remote-devices__device_bash", { command: "touch a.js" }],
      ];
      for (const [tool, input] of calls) {
        const r = call(env, tool, input);
        assert.equal(r.status, 2, `${tool} ${JSON.stringify(input)}`);
        assert.match(r.err, /latest stable Node/);
      }
    });
  }
  test("a commit on the owner's computer passes without Node too", () => {
    const env = without(false);
    const tool = "mcp__remote-devices__device_bash";
    assert.equal(call(env, tool, { command: "git commit -m x && git push" }).status, 0);
  });
  test("the session is told", () => {
    const r = run({ hook_event_name: "SessionStart" }, plugin, without(false));
    assert.match(r.out, /Node/);
    assert.match(r.out, /refused/);
  });
  test("the fallback names the same extensions as the rule", () => {
    const { extensions } = JSON.parse(readFileSync(join(plugin, "rule.json"), "utf8")) as { extensions: string[] };
    const script = readFileSync(join(plugin, "hooks", "run.sh"), "utf8");
    assert.equal(/^extensions='([a-z|]+)'$/m.exec(script)?.[1], extensions.join("|"));
  });
});

describe("matchers, as Claude Code applies them", () => {
  test("every matcher is anchored", () => {
    for (const [event, groups] of Object.entries(hooks)) {
      for (const { matcher } of groups) if (matcher) assert.match(matcher, /^\^\(.*\)\$$/, event);
    }
  });
  test("a tool whose name only contains a matched name is not hooked", () => {
    const unrelated = [
      "NotebookEdit",
      "TodoWrite",
      "BashOutput",
      "mcp__Linear__EditComment",
      "mcp__Linear__EditAutomation",
      "mcp__Google_Cloud_Monitoring__authenticate",
      "mcp__x__write_file_status",
    ];
    for (const event of ["PreToolUse", "PostToolUse", "PostToolUseFailure"]) {
      for (const tool of unrelated) {
        assert.ok(!hooks[event]?.some((g) => matches(g.matcher, tool)), `${event} ${tool}`);
      }
    }
  });
});

describe("one command that makes JavaScript and then publishes it", () => {
  test("is refused before it runs", () => {
    const commands = [
      "cp old.mjs new.mjs && git add -A && git commit -qm x",
      "cp old.mjs new.mjs && git add -A && git commit -qm x && git push",
      "git mv old.mjs new.mjs; git commit -m x",
      "python3 gen.py && git add -A && git commit -m x",
      "sh gen.sh; git push",
      "curl -s https://example.invalid/x | sh && git push",
      "./make && git commit -am x",
      "git add -f dist/a.js && git commit -m x",
      "git stash pop && git commit -am x",
      "git checkout side -- . && git commit -m x",
      "git merge side && git push",
      "git cherry-pick side && git push",
      "find . -name '*.ts' -exec cp {} {}.mjs ';' && git commit -m x",
      "x=$(python3 gen.py); git commit -m x",
      "npm run build && git push",
    ];
    for (const c of commands) {
      const r = bashIn(c, repo());
      assert.equal(r.status, 2, c);
      assert.match(r.err, /call of its own/, c);
    }
  });
  test("steps that create nothing may share the call", () => {
    passes(
      [
        "git status && git add -A && git commit -m x && git push -u origin HEAD",
        "git fetch origin && git rebase origin/main && git push",
        "git pull --rebase && git push",
        "git merge --no-edit origin/main && git push",
        "git checkout -b other && git commit -m x",
        "git switch -c other && git commit -m x",
        "git commit -m \"$(cat <<'EOF'\nit's done\nEOF\n)\"",
        "rm -f a.log; echo done > n.txt; sed 's/a/b/' n.txt | head; git add n.txt && git commit -m x",
        "git commit -m x && npm test",
        "git fetch origin && git checkout -b other origin/main && git commit --allow-empty -m x",
        "set -euo pipefail; for f in a b; do echo $f; done; git commit -m x",
      ],
      repo(),
    );
  });
  test("another owner's repository is left alone", () => {
    passes(["python3 gen.py && git commit -m x"], repo("someone-else"));
  });
});

describe("a `cd` the committing shell may not make", () => {
  test("does not move the check away from the folder it starts in", () => {
    const clean = repo();
    const commands = [
      `cd ${clean} | cat; git commit -m x`,
      `echo | cd ${clean}; git commit -m x`,
      `cd ${clean} & git commit -m x`,
      `cd ${clean} && true & git commit -m x`,
      `false && cd ${clean}; git commit -m x`,
      `true || cd ${clean}; git commit -m x`,
      `if false; then cd ${clean}; fi; git commit -m x`,
      `if false\nthen\n cd ${clean}\nfi\ngit commit -m x`,
      `while false; do cd ${clean}; done; git commit -m x`,
      `case a in b) cd ${clean};; esac; git commit -m x`,
      `go() { cd ${clean}; }; git commit -m x`,
      `function go { cd ${clean}; }; git commit -m x`,
      `false && { cd ${clean}; }; git commit -m x`,
    ];
    const dir = dirtyRepo();
    for (const c of commands) {
      const r = bashIn(c, dir);
      assert.equal(r.status, 2, c);
      assert.match(r.err, /new\.js/, c);
    }
  });
  test("a `cd` that leads to the commit still does", () => {
    const clean = repo();
    const dir = dirtyRepo();
    passes(
      [
        `cd ${clean} && git commit -m x`,
        `cd ${clean}; git commit -m x`,
        `cd ${clean} || exit 1; git commit -m x`,
        `true && cd ${clean} && git commit -m "$(cat <<'EOF'\nx\nEOF\n)"`,
      ],
      dir,
    );
  });
});

describe("more commits, pushes and writes the shell hides", () => {
  test("commits and pushes", () => {
    refused(
      [
        "flock /tmp/l git commit -m x",
        "flock -w 5 /tmp/l git push",
        "flock /tmp/l -c 'git push'",
        "coproc git push",
        "git subtree push --prefix=a origin b",
        "cat <<EOF\n$(git push)\nEOF",
        "cat <<EOF\n\"`git push`\"\nEOF",
      ],
      dirtyRepo(),
    );
    passes(["cat <<'EOF'\n$(git push)\nEOF", "cat <<EOF\n\\$(git push) it's\nEOF"], dirtyRepo());
  });
  test("writes", () => {
    refused(
      [
        "truncate -s 0 a.js",
        "sort -o a.js old.mjs",
        "sort -uoa.js old.mjs",
        "sort --output=a.js old.mjs",
        "install -m 644 old.mjs a.js",
        "mkdir d && install -t d old.mjs",
        "touch new?.js",
        "echo x > new[1].js",
      ],
      repo(),
    );
    passes(["truncate -c -s 0 a.js", "truncate -r a.js b.txt", "touch ol?.mjs", "sort old.mjs"], repo());
  });
});

describe("cloud sessions: folders made or named by the command itself", () => {
  const url = "https://github.com/TanksterAI/thing.git";
  test("a folder the command creates", () => {
    const commands = [
      `git clone ${url} x && cd x && git commit --allow-empty -m x`,
      `git clone --depth 1 -b main ${url} && cd thing && git push`,
      "mkdir n && cd n && git init && git commit --allow-empty -m x",
      "git init -q n && git -C n commit --allow-empty -m x",
      "git worktree add ../w-new && cd ../w-new && git push",
      "git worktree add -b topic ../w-topic main && git -C ../w-topic push",
    ];
    for (const c of commands) passes([c], repo());
  });
  test("but not one that brings unpublished JavaScript", () => {
    const dir = repo();
    git(dir, "checkout", "-q", "-b", "side");
    add(dir, "n.js");
    git(dir, "checkout", "-q", "feature");
    refused(
      [
        "git worktree add ../w-side side && cd ../w-side && git push",
        `git clone ${dir} x && cd x && git push`,
        "mkdir n && cp old.mjs n/a.mjs && cd n && git init && git add -A && git commit -m x",
      ],
      dir,
    );
    refused(["mkdir sub && cd sub && git commit -m x"], dirtyRepo());
  });
  test("`git init` over JavaScript that is already lying there", () => {
    const loose = mkdtempSync(join(work, "loose-"));
    writeFileSync(join(loose, "a.js"), "");
    refused(["git init && git add -A && git commit -m x"], loose);
  });
  test("folders named by `$(pwd)`, the top of the repository, or a list", () => {
    const dir = repo();
    mkdirSync(join(dir, "src"));
    const two = `${repo()} ${repo()}`;
    passes(
      [
        'cd "$(git rev-parse --show-toplevel)" && git commit -m x',
        'R=$(pwd); git -C "$R" push',
        "R=`pwd`; git -C $R push",
        `for r in ${two}; do git -C "$r" push; done`,
        `for r in ${two}; do cd "$r" && git push; done`,
        `for r in ${two}\ndo\n  echo for\n  git -C "$r" push\ndone`,
      ],
      join(dir, "src"),
    );
    const dirty = dirtyRepo();
    refused(
      [
        'cd "$(git rev-parse --show-toplevel)" && git commit -m x',
        'R=$(pwd); git -C "$R" push',
        `for r in ${repo()} ${dirty}; do git -C "$r" push; done`,
        `for r in ${dirty} ${repo()}; do cd $r; git push; done`,
        'for r in */; do git -C "$r" push; done',
        'R=$(cat where); git -C "$R" push',
      ],
      dirty,
    );
  });
});

describe("standing exceptions, declared in the repository", () => {
  const list = ".github/javascript-exceptions.json";
  const entry = { path: "web/sw.js", kind: "browser", loadedBy: "web/index.html", reason: "service worker" };
  /** A repository whose main declares `entries`, with `files` written but not committed. */
  function declaring(entries: object[], files: Record<string, string> = {}): string {
    const dir = repo();
    mkdirSync(join(dir, ".github"));
    mkdirSync(join(dir, "web"));
    writeFileSync(join(dir, list), JSON.stringify({ exceptions: entries }));
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "declare");
    git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
    for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
    return dir;
  }
  const html = { "web/index.html": '<script src="./sw.js"></script>' };

  test("a declared file may be written, and committed once something loads it", () => {
    const dir = declaring([entry]);
    assert.equal(pre("Write", { file_path: join(dir, "web/sw.js") }).status, 0);
    writeFileSync(join(dir, "web/sw.js"), "");
    const unloaded = bashIn("git commit -m x", dir);
    assert.equal(unloaded.status, 2);
    assert.match(unloaded.err, /web\/index\.html/);
    writeFileSync(join(dir, "web/index.html"), html["web/index.html"]);
    passes(["git add -A && git commit -m x"], dir);
    assert.equal(post("true", dir).status, 0);
  });
  test("only that file", () => {
    const dir = declaring([entry], html);
    assert.equal(pre("Write", { file_path: join(dir, "web/other.js") }).status, 2);
    assert.equal(pre("Write", { file_path: join(dir, "sw.js") }).status, 2);
  });
  test("a file a package ships", () => {
    const shipped = { path: "bin/cli.js", kind: "package", loadedBy: "package.json", reason: "npm bin" };
    const dir = declaring([shipped]);
    mkdirSync(join(dir, "bin"));
    writeFileSync(join(dir, "bin/cli.js"), "");
    for (const [manifest, status] of [
      [{ bin: { x: "./bin/cli.js" } }, 0],
      [{ files: ["bin"] }, 0],
      [{ private: true, bin: "bin/cli.js" }, 2],
      [{ scripts: { x: "node bin/cli.js" } }, 2],
    ] as const) {
      writeFileSync(join(dir, "package.json"), JSON.stringify(manifest));
      assert.equal(bashIn("git commit -m x", dir).status, status, JSON.stringify(manifest));
    }
  });
  test("a declaration that is not on the remote's main counts for nothing", () => {
    const dir = repo();
    mkdirSync(join(dir, ".github"));
    writeFileSync(join(dir, list), JSON.stringify({ exceptions: [{ ...entry, path: "a.js" }] }));
    assert.equal(pre("Write", { file_path: join(dir, "a.js") }).status, 2);
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "declare");
    assert.equal(pre("Write", { file_path: join(dir, "a.js") }).status, 2);
  });
  test("a declaration that cannot be checked is refused", () => {
    for (const bad of [
      { ...entry, kind: "node" },
      { ...entry, reason: "" },
      { ...entry, path: "web/*.js" },
      { ...entry, loadedBy: "README.md" },
      { ...entry, kind: "package" },
    ]) {
      const r = pre("Write", { file_path: join(declaring([bad]), "web/sw.js") });
      assert.equal(r.status, 2, JSON.stringify(bad));
      assert.match(r.err, /javascript-exceptions/);
    }
  });
});

describe("fail-closed paths", () => {
  const why = (command: string, reason: RegExp, cwd = repo()) => {
    const r = bashIn(command, cwd);
    assert.equal(r.status, 2, command);
    assert.match(r.err, reason, command);
  };
  test("a command that cannot be read is refused if it could matter", () => {
    why("echo 'x; git commit -m y", /leaves a quote open/);
    why('echo "x; git push', /leaves a quote open/);
    why("echo $(touch a.js", /open/);
    passes(["echo 'x", 'echo "x'], repo());
  });
  test("nesting too deep to follow", () => {
    why(`${"eval ".repeat(9)}git commit -m x`, /too deeply/);
  });
  test("a folder that cannot be named", () => {
    for (const c of ['cd "$DIR" && git commit -m x', "git -C $REPO push", 'git --git-dir="$D" push', "cd - && git push"]) {
      why(c, /name a folder that exists/);
    }
  });
  test("the after-run check looks in every folder the command worked in", () => {
    const dir = dirtyRepo();
    for (const c of [`cd ${dir} && python3 gen.py`, `git -C ${dir} status`, `pushd ${dir}; make; popd`]) {
      const r = post(c, work);
      assert.equal(r.status, 2, c);
      assert.match(r.err, /new\.js/, c);
    }
  });
});

/** A clean checkout of `feature`, with JavaScript committed only on the local branch `side`. */
function sideRepo(): string {
  const dir = repo();
  git(dir, "checkout", "-q", "-b", "side");
  add(dir, "n.js");
  git(dir, "checkout", "-q", "feature");
  return dir;
}

describe("`env -C` and `sudo -D` move the wrapped command", () => {
  test("a commit is checked in the folder named", () => {
    const dir = dirtyRepo();
    refused(
      [
        `env -C ${dir} git commit -am x`,
        `env -C${dir} git commit -am x`,
        `env --chdir=${dir} git push`,
        `env --chdir ${dir} git commit -am x`,
        `env -iC ${dir} git commit -am x`,
        `sudo -D ${dir} git commit -am x`,
        `env -C ${dir} env -C . git commit -am x`,
        `env -C "$D" git commit -am x`,
        `env -S 'git commit -am x'`,
      ],
      work,
    );
    passes([`env -C ${repo()} git commit -m x`], dir);
    passes(["git commit -m x"], repo());
  });
  test("a write lands in the folder named, and a redirect stays outside it", () => {
    const dir = repo();
    mkdirSync(join(dir, "sub"));
    writeFileSync(join(dir, "a.js"), "");
    refused(["env --chdir=sub touch a.js", "env -C sub tee a.js </dev/null"], dir);
    passes(["env -C sub touch a.ts"], dir);
    refused(["env -C sub echo x > b.js"], dir);
  });
  test("the after-run check looks there too", () => {
    const r = post(`env -C ${dirtyRepo()} python3 gen.py`, work);
    assert.equal(r.status, 2);
  });
});

describe("targets `xargs` reads from standard input", () => {
  test("a program that writes them cannot share a call with a commit", () => {
    for (const c of [
      "echo a.js | xargs touch && git add -A && git commit -m x",
      "echo a.js | xargs -0 tee && git commit -m x",
      "echo a.js | xargs -n1 truncate -s 0 && git commit -m x",
      "echo a.js | xargs sort old.mjs -o && git commit -m x",
      "echo a.js | xargs install old.mjs && git push",
      "echo a.js | xargs -I{} sh -c 'touch {}' && git push",
      "echo a.js | xargs uniq old.mjs && git push",
    ]) {
      const r = bashIn(c, repo());
      assert.equal(r.status, 2, c);
      assert.match(r.err, /call of its own/, c);
    }
  });
  test("a Git command that arrives on standard input is still checked", () => {
    refused(["echo push | xargs git", "echo commit | xargs -I{} git {} -m x", "echo side | xargs git push origin"], sideRepo());
  });
  test("reading and staging under xargs stays ordinary work", () => {
    passes(
      [
        "git ls-files | xargs grep -l x && git commit -m x",
        "git diff --name-only | xargs git add && git commit -m x",
        "find . -name '*.log' | xargs rm -f && git push",
        "git ls-files | xargs wc -l | tail -1; git commit -m x",
        "echo a.ts | xargs touch",
      ],
      repo(),
    );
  });
});

describe("single quotes take a backslash as itself", () => {
  test("what follows the closing quote is still read", () => {
    refused(["echo 'a\\' > x.js #'", "echo 'a\\'; touch x.js #'"], repo());
    refused(["echo 'a\\'; git commit -m x #'"], dirtyRepo());
    passes(["echo 'a\\' > x.txt", "printf '%s\\n' x && git commit -m x", "echo $'it\\'s' && git push"], repo());
  });
});

describe("$'…' is decoded as the shell decodes it", () => {
  test("an encoded name is read", () => {
    refused(
      [
        "echo x > $'a.\\x6as'",
        "echo x > $'a.\\152s'",
        "echo x > $'a.\\u006as'",
        "echo x > $'a\\U0000002ejs'",
        "touch $'a.js\\0.txt'",
        "touch $'a.js\\x00.txt'",
      ],
      repo(),
    );
    passes(["touch $'a.ts'", "echo $'a\\tb\\n' > x.txt", "touch $'x.js.\\x74xt'", "IFS=$'\\n'; git commit -m x"], repo());
  });
});

describe("substitutions inside expansions, arithmetic and arrays", () => {
  test("their writes are seen", () => {
    refused(
      [
        ": ${X:=$(echo hi > a.js)}",
        'echo "${X:-$(touch a.js)}"',
        "echo \"${X:-'$(touch a.js)'}\"",
        ": ${X:-`touch a.js`}",
        ": ${X:-${Y:-$(touch a.js)}}",
        "cat ${X:-<(touch a.js)}",
        "echo $(( $(echo x > a.js; echo 1) ))",
        "echo $(( '$(touch a.js)' + 1 ))",
        "(( x = $(touch a.js; echo 1) ))",
        "a=($(touch a.js))",
        'a+=("$(touch a.js)")',
        "a=(one\n# ) a comment\n$(touch a.js))",
        "((echo x > a.js); true)",
        "echo $((echo x > a.js); true)",
        "cat <<EOF\n${X:-$(touch a.js)}\nEOF",
      ],
      repo(),
    );
  });
  test("and their commits", () => {
    refused(["a=($(git commit -m x))", ": ${X:-$(git push)}", "echo $(( $(git push) 1 ))", "((git push); true)"], dirtyRepo());
    refused(["echo ${ git push; }", "echo ${| git push; }"], dirtyRepo());
  });
  test("ordinary ones pass", () => {
    passes(
      [
        "echo ${HOME:-/tmp} ${#x} ${x//\\}/} ${x:-'}'} && git commit -m x",
        "echo $(( 1 + (2 > 1) )) && git push",
        "(( i++ )); git commit -m x",
        "a=(x.js 'y z' $(git rev-parse HEAD)) && git push",
        "a=(git push); echo ${a[0]}",
      ],
      repo(),
    );
    passes(["a=(git push)"], dirtyRepo());
  });
});

describe("a `case` pattern does not end a substitution", () => {
  test("what follows the pattern is still read", () => {
    refused(
      [
        'echo "$(case x in x) echo hi > a.js;; esac)"',
        'echo "$(case x in (x) echo hi > a.js;; esac)"',
        'echo "$(case x in a) ;; b|c) touch a.js;; esac)"',
        'echo "$( (case x in x) touch a.js;; esac) )"',
        'echo "$(if true; then case x in\n x)\n (cd .);;\n esac; fi; touch a.js)"',
        'echo "$(case x in x) case y in y) :;; esac; touch a.js;; esac)"',
      ],
      repo(),
    );
    refused(['echo "$(case x in x) git push;; esac)"'], dirtyRepo());
    passes(['echo "$(case x in x) echo case;; esac)" && git commit -m x', 'echo "$(echo case)" && git push'], repo());
  });
});

describe("programs that write a file named in an argument", () => {
  test("a new name is refused", () => {
    refused(
      [
        "uniq old.mjs new.js",
        "uniq -c -f 1 old.mjs new.js",
        "find . -fprint new.js",
        "find . -fprint0 new.js",
        "find . -fprintf new.js '%p'",
        "find . -fls new.js",
        "sed -n 'w new.js' old.mjs",
        "sed -n '/a;b/{w new.js\n}' old.mjs",
        "sed 's/a/b/w new.js' old.mjs",
        "sed -e p -e '1,$W new.js' old.mjs",
        "sed --expression='$!w new.js' old.mjs",
        "git diff --output=new.js",
        "git log --output new.js",
        "git show --outp=new.js",
        "git config -f new.js a.b c",
        "sort --outp=new.js old.mjs",
        "flock new.js true",
      ],
      repo(),
    );
    passes(
      [
        "uniq old.mjs",
        "uniq -f 1 old.mjs out.txt",
        "find . -name '*.js' -print",
        "sed 's/new.js/w old/g' old.mjs",
        "sed -n '/w x.js/p' old.mjs",
        "git diff --output=x.patch",
      ],
      repo(),
    );
  });
  test("ordinary sed may share a call with a commit", () => {
    passes(
      [
        "sed -n '1,20p' old.mjs && git commit -m x",
        "sed -E 's#(a)/b#\\1#g; /^$/d; y/ab/cd/; $a\\ tail' old.mjs && git push",
        'v=1; sed "s/a/$v/" old.mjs && git push',
        "sed -n -e '/x/,+2{p;q}' old.mjs && git commit -m x",
      ],
      repo(),
    );
  });
  test("a sed script the hook cannot read, or one that runs programs, may not", () => {
    for (const c of ["sed -f s.sed old.mjs && git push", "sed '1e make' old.mjs && git push", "sed 's/a/b/e' old.mjs && git push"]) {
      const r = bashIn(c, repo());
      assert.equal(r.status, 2, c);
      assert.match(r.err, /call of its own/, c);
    }
  });
});

describe("a push is checked against the commits it sends", () => {
  test("a branch that is not checked out", () => {
    const dir = sideRepo();
    git(dir, "config", "alias.p", "push origin");
    for (const c of [
      "git push origin side",
      "git push -u origin +side:other",
      "git push origin refs/heads/side",
      "git push --all",
      "git push --mirror origin",
      "git push origin 'refs/heads/*:refs/heads/*'",
      'git push origin "$B"',
      'git push -u origin "$(git branch --show-current)"',
      "git branch new side && git push origin new",
      "git p side",
      "git push -o ci.skip origin side",
    ]) {
      const r = bashIn(c, dir);
      assert.equal(r.status, 2, c);
      assert.match(r.err, /n\.js/, c);
    }
    git(dir, "tag", "v1", "side");
    refused(["git push --tags", "git push origin tag v1", "git push origin v1"], dir);
    git(dir, "config", "push.default", "matching");
    refused(["git push"], dir);
  });
  test("a committed file that is gone from the working tree", () => {
    const dir = repo();
    add(dir, "n.js");
    git(dir, "rm", "-q", "n.js");
    refused(["git push", "git push -u origin HEAD"], dir);
  });
  test("what is clean, deleted or already on the remote passes", () => {
    const dir = sideRepo();
    passes(
      [
        "git push",
        "git push -u origin HEAD",
        "git push origin feature",
        "git push origin :side",
        "git push origin --delete side",
        "git checkout -b other && git commit --allow-empty -m x",
      ],
      dir,
    );
    git(dir, "update-ref", "refs/remotes/origin/side", "side");
    passes(["git push origin side", "git push --all", 'git push origin "$B"'], dir);
  });
  test("names that only the command makes, in a clean repository", () => {
    passes(["git checkout -b new && git push -u origin new", 'B=feature; git push origin "$B"', 'git push origin "$B"'], repo());
  });
});

test("outside a repository is recognised whatever language Git speaks", () => {
  const bin = mkdtempSync(join(work, "lang-"));
  const real = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const script = `#!/bin/sh\n[ "$LC_ALL" = C ] || { echo "Schwerwiegend: Kein Git-Repository" >&2; exit 128; }\nexec ${real} "$@"\n`;
  writeFileSync(join(bin, "git"), script, { mode: 0o755 });
  const env = { ...process.env, PATH: `${bin}:${process.env["PATH"]}`, LANG: "de_DE.UTF-8" };
  const r = run({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "ls" }, cwd: work }, plugin, env);
  assert.equal(r.status, 0, r.err);
});

test("sed: a delimiter inside brackets belongs to the expression", () => {
  refused(["sed 's/[/]/x/w new.js' old.mjs", "sed -n '/[]/]/w new.js' old.mjs", "sed 's|[[:space:]|]|x|w new.js' old.mjs"], repo());
  passes(["sed 's/\\(.*\\)\\/[^/]*$/\\1/' old.mjs && git commit -m x", "sed -E 's/[^]/[:digit:]]+//g' old.mjs && git push"], repo());
});

test("other spellings of `env`'s flags", () => {
  refused([`env --ch=${dirtyRepo()} git commit -m x`], work);
  refused(["env -a name git commit -m x", "env --argv0 name git push", "env --split='git push'"], dirtyRepo());
});

test("arithmetic after a keyword writes nothing", () => {
  passes(["if ((x > 1)); then git push; fi", "while ((i < 3)); do ((i++)); done; git commit -m x", "for ((i=0;i<3;i++)); do :; done; git push"], repo());
});

test("`git push` accepts its flags shortened", () => {
  refused(["git push --al", "git push --mirr origin", "git push --br origin"], sideRepo());
});

describe("BSD sed takes the backup suffix as its own argument", () => {
  test("an empty one is not the script", () => {
    refused(["sed -i '' 's/a/b/w new.js' old.mjs", "sed -E -i '' -e 's/a/b/w new.js' old.mjs", "sed -I '' 's/a/b/w new.js' old.mjs", "sed -i '' 'w new.js' old.mjs"], repo());
    passes(["sed -i '' 's/a/b/' old.mjs", "sed -i.bak 's/a/b/' old.mjs"], repo());
  });
  test("`-I` edits files too, so it cannot share a call with a commit", () => {
    for (const c of ["sed -I .js s/a/b/ old.mjs && git push", "sed -I '' s/a/b/ old.mjs && git commit -am x"]) {
      const r = bashIn(c, repo());
      assert.equal(r.status, 2, c);
      assert.match(r.err, /call of its own/, c);
    }
  });
});

test("apply_patch: a header may be indented, as Codex reads it", () => {
  const patch = (body: string) => pre("apply_patch", { command: `*** Begin Patch\n${body}\n*** End Patch` }, repo());
  for (const body of ["  *** Add File: n.js\n+x", "\t*** Add File: n.js  \n+x", "*** Update File: a.ts\n   *** Move to: a.mjs"]) {
    assert.equal(patch(body).status, 2, body);
  }
  refused(["apply_patch <<'EOF'\n*** Begin Patch\n  *** Add File: n.js\n+x\n*** End Patch\nEOF"], repo());
});

test("apply_patch: lines are split and trimmed as Codex does, by Rust's whitespace", () => {
  const patch = (body: string) => pre("apply_patch", { command: `*** Begin Patch\n${body}\n*** End Patch` }, repo());
  for (const body of [
    "\u0085*** Add File: n.js\n+x",
    "*** Add File: n.js\u0085\n+x",
    "*** Add File: n.js \u0085\r\n+x",
    "*** Update File: a.ts\n\u0085*** Move to: a.mjs",
    "*** Update File: a.ts\n*** Move to: a.mjs\u0085",
    // Only a newline ends a line, so these are part of the name.
    "*** Add File: a\u2028b.js\n+x",
    "*** Add File: a\rb.js\n+x",
    // A second space is part of the name, so this is a new file, not old.mjs.
    "*** Add File:  old.mjs\n+x",
  ]) {
    assert.equal(patch(body).status, 2, JSON.stringify(body));
  }
});

test("apply_patch: a long run of spaces inside a line is read in linear time", () => {
  const started = performance.now();
  const body = `*** Begin Patch\n*** Add File: a.ts\n+${" ".repeat(300_000)}x\n*** End Patch`;
  assert.equal(pre("apply_patch", { command: body }, repo()).status, 0);
  assert.ok(performance.now() - started < 10_000, "took 10 s or more");
});

test("`applypatch`, Codex's other name for apply_patch, is read the same way", () => {
  const body = "<<'EOF'\n*** Begin Patch\n*** Add File: n.js\n+x\n*** End Patch\nEOF";
  refused([`true; applypatch ${body}`, `cd . && ls; applypatch ${body}`], repo());
});

describe("a remote that is not called `origin`", () => {
  function upstream(owner = "TanksterAI"): string {
    const dir = repo(owner);
    git(dir, "remote", "rename", "origin", "upstream");
    return dir;
  }
  test("what is on its main is already there", () => {
    const dir = upstream();
    assert.equal(pre("Edit", { file_path: join(dir, "old.mjs") }).status, 0);
    passes(["echo x >> old.mjs", "git commit -am x", "git push"], dir);
    writeFileSync(join(dir, "n.js"), "");
    refused(["git commit -m x"], dir);
  });
  test("another owner's repository is left alone", () => {
    const dir = upstream("someone-else");
    assert.equal(pre("Write", { file_path: join(dir, "a.js") }).status, 0);
    git(dir, "remote", "add", "mine", "https://github.com/TanksterAI/thing.git");
    assert.equal(pre("Write", { file_path: join(dir, "a.js") }).status, 2);
  });
});

describe("`case` patterns are not commands", () => {
  test("ordinary ones may lead to a push", () => {
    passes(
      [
        "case x in (a) git push;; esac",
        "case x in a|b) git push;; esac",
        "case $1 in\n  a) echo ;;\n  *.txt|make) echo ;;\nesac\ngit push",
        "case x\nin\n  (cp) echo ;&\n  mv) echo ;;&\n  *) git commit -m x\nesac && git push",
        "case x in esac; git push",
        "case x in a) case y in b|c) echo;; esac;; d) echo;; esac; git push",
        'echo "$(case x in a|b) echo;; esac)" && git push',
      ],
      repo(),
    );
  });
  test("what an arm runs is still read", () => {
    refused(
      [
        "case x in a|b) touch a.js;; esac",
        "case x in\n (a) echo;;\n b) echo x > a.js\nesac",
        "case x in a) echo;; esac; touch a.js",
        "case x in (esac) touch a.js;; esac",
        "case x in $(touch a.js)) ;; esac",
        "case x in a) echo;& b) touch a.js;; esac",
      ],
      repo(),
    );
    refused(["case x in a|b) git push;; esac"], dirtyRepo());
    const r = bashIn("case x in a|b) make;; esac; git push", repo());
    assert.match(r.err, /`make` runs first/);
  });
});

test("a pushed branch's exception needs its loader too", () => {
  const dir = repo();
  mkdirSync(join(dir, ".github"));
  const entry = { path: "web/sw.js", kind: "browser", loadedBy: "web/index.html", reason: "service worker" };
  writeFileSync(join(dir, ".github/javascript-exceptions.json"), JSON.stringify({ exceptions: [entry] }));
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "declare");
  git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(dir, "checkout", "-q", "-b", "side");
  mkdirSync(join(dir, "web"));
  add(dir, "web/sw.js");
  git(dir, "checkout", "-q", "feature");
  const r = bashIn("git push origin side", dir);
  assert.equal(r.status, 2);
  assert.match(r.err, /web\/index\.html/);
  git(dir, "checkout", "-q", "side");
  writeFileSync(join(dir, "web/index.html"), '<script src="./sw.js"></script>');
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "load");
  git(dir, "checkout", "-q", "feature");
  passes(["git push origin side"], dir);
});

describe("other spellings of publishing and writing", () => {
  test("`gh pr new`, flags before `pr`, and Git's `--attr-source`", () => {
    refused(
      ["gh pr new -f", "gh -R TanksterAI/x pr create -f", "gh pr --repo TanksterAI/x new", "git --attr-source HEAD commit -m x"],
      dirtyRepo(),
    );
    passes(["gh -R TanksterAI/x pr view", "gh issue create -t new"], dirtyRepo());
  });
  test("a name taken from a default in `${…}`", () => {
    refused(
      ["echo x > ${F:-n.js}", "echo x > n.${E:-js}", 'touch "${F-n.js}"', "echo x > ${F:=${G:-n.js}}", "echo x | tee ${1:-n.js}", 'echo x > "${D:-.}/n.js"'],
      repo(),
    );
    passes(["echo x > ${F:-out.txt}", "echo x > ${F:-/dev/null}", "echo x > n.${E:-ts}", "${GIT:-git} status"], repo());
    refused(["${GIT:-git} commit -m x"], dirtyRepo());
    refused(["${RUN:-echo} && git push"], repo());
  });
});
