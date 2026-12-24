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
  test("commands that only mention a commit pass", () => passes(["git log --grep commit"], work, device));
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
      ];
      for (const [tool, input] of calls) {
        const r = call(env, tool, input);
        assert.equal(r.status, 2, `${tool} ${JSON.stringify(input)}`);
        assert.match(r.err, /latest stable Node/);
      }
    });
  }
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
