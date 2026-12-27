// Runs the hook as Claude Code does: JSON on stdin, the verdict in the exit code. Needs the pinned
// ast-grep on PATH; without it these fail rather than skip.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join } from "node:path";
import { after, describe, test } from "node:test";
import { OWNERS } from "../agents.ts";

const standards = join(import.meta.dirname, "..", "..");
const temps: string[] = [];
after(() => temps.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "write-guard-test-"));
  temps.push(dir);
  return dir;
}

function put(path: string, content: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

function repo(origin = "https://github.com/TanksterAI/example.git"): string {
  const dir = temp();
  for (const args of [["init", "-q"], ["remote", "add", "origin", origin]]) spawnSync("git", ["-C", dir, ...args]);
  return dir;
}

function hook(payload: unknown, env: Record<string, string> = {}, root = standards) {
  return spawnSync(process.execPath, [join(root, "hooks", "write-guard.ts")], {
    input: typeof payload === "string" ? payload : JSON.stringify(payload),
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

const call = (tool: string, input: Record<string, unknown>) => ({
  hook_event_name: "PreToolUse",
  tool_name: tool,
  tool_input: input,
});
const write = (file_path: string, content: string) => hook(call("Write", { file_path, content }));
const edit = (file_path: string, old_string: string, new_string: string, more: { replace_all?: boolean } = {}) =>
  hook(call("Edit", { file_path, old_string, new_string, ...more }));

const refused = (r: ReturnType<typeof hook>, says: RegExp) => {
  assert.equal(r.status, 2, r.stderr || "the call passed");
  assert.match(r.stderr, says);
};
const passed = (r: ReturnType<typeof hook>) => assert.equal(r.status, 0, r.stderr);

const EMPTY_CATCH = "try {\n  run();\n} catch {}\n";

describe("the same verdict as the rules' own samples", () => {
  const places: Record<string, string> = { go: "go", python: "python", rust: "rust" };
  for (const [language, folder] of Object.entries(places)) {
    const samples = join(standards, folder, "test", "lint-cases", "ast-grep");
    const rules = readdirSync(join(standards, "lint", "ast-grep", language, "rules")).map((file) => file.replace(".yml", ""));
    for (const name of readdirSync(samples)) {
      const rule = rules.filter((id) => name.replace(/^(bad|good)_/, "").startsWith(id)).sort((a, b) => b.length - a.length)[0];
      if (!rule) continue;
      test(`${language}: ${name}`, () => {
        const suffix = name.endsWith("_test.go") ? "_test.go" : extname(name);
        const r = write(join(repo(), "tests", `sample${suffix}`), readFileSync(join(samples, name), "utf8"));
        if (name.startsWith("bad_")) refused(r, new RegExp(` ${rule}: |:\\d+ suppression: `));
        else assert.doesNotMatch(r.stderr, new RegExp(` ${rule}: `));
      });
    }
  }
});

describe("judges what is being written", () => {
  test("a new violation is refused and named with its line", () => {
    refused(write(join(repo(), "src/a.ts"), EMPTY_CATCH), /src\/a\.ts:3 no-empty-catch/);
  });
  test("existing debt does not block, and may shrink", () => {
    const file = put(join(repo(), "src/a.ts"), `${EMPTY_CATCH}const a = 1;\n`);
    passed(edit(file, "const a = 1;", "const a = 2;"));
    passed(write(file, "const a = 2;\n"));
  });
  test("a second violation of an existing rule is refused", () => {
    const file = put(join(repo(), "src/a.ts"), `${EMPTY_CATCH}const a = 1;\n`);
    refused(edit(file, "const a = 1;\n", EMPTY_CATCH), /no-empty-catch/);
  });
  test("replace_all is applied to every place", () => {
    const file = put(join(repo(), "src/a.ts"), "a();\na();\n");
    refused(edit(file, "a();", "try { a(); } catch {}", { replace_all: true }), /no-empty-catch/);
  });
  test("an Edit that empties a test of its assertion is refused", () => {
    const file = put(join(repo(), "tests/test_a.py"), "def test_a():\n    assert f() == 1\n");
    refused(edit(file, "assert f() == 1", "f()"), /test-without-assert/);
  });
  test("CRLF text matches as it does in the Edit tool", () => {
    const file = put(join(repo(), "src/a.ts"), "const a = 1;\r\nconst b = 2;\r\n");
    refused(edit(file, "const a = 1;\nconst b = 2;", EMPTY_CATCH), /no-empty-catch/);
  });
});

describe("bypass attempts", () => {
  const silenced = `// ast-grep-ignore\n${"try { run(); } catch {}"}\n`;
  test("an unexplained ignore comment, TypeScript", () => {
    refused(write(join(repo(), "src/a.ts"), silenced), /suppression/);
  });
  test("an ignore comment with a rule and a reason passes, as in CI", () => {
    const reason = "// ast-grep-ignore: no-empty-catch -- the socket is already closed here\n";
    passed(write(join(repo(), "src/a.ts"), `${reason}try { run(); } catch {}\n`));
  });
  for (const comment of ["// eslint-disable-next-line", "// @ts-ignore", "// @ts-nocheck", "// @ts-expect-error"]) {
    test(`${comment} without a reason`, () => {
      refused(write(join(repo(), "src/a.ts"), `${comment}\nconst a = 1;\n`), /suppression/);
    });
  }
  test("a bare ignore comment, Python", () => {
    refused(write(join(repo(), "a.py"), "# ast-grep-ignore\nx = 1\n"), /suppression/);
  });
  for (const name of ["a.rs", "a.go"]) {
    test(`any ignore comment, ${name}`, () => {
      refused(write(join(repo(), name), "// ast-grep-ignore: swallowed-err -- reason given\n"), /suppression/);
    });
  }
  test("a NUL byte does not hide the file from the rules", () => {
    refused(write(join(repo(), "src/a.ts"), `${EMPTY_CATCH}\0\n`), /no-empty-catch/);
  });
  test("a link into an ignored folder is judged where it lands", () => {
    const dir = repo();
    put(join(dir, "src/a.ts"), "");
    symlinkSync(join(dir, "src"), join(dir, "fixtures"));
    refused(write(join(dir, "fixtures/a.ts"), EMPTY_CATCH), /src\/a\.ts/);
  });
  test("a link with another name to a source file is judged as the source file", () => {
    const dir = repo();
    symlinkSync(put(join(dir, "src/a.ts"), ""), join(dir, "notes.txt"));
    refused(write(join(dir, "notes.txt"), EMPTY_CATCH), /no-empty-catch/);
  });
  test("dot-dot segments do not move a file into an ignored folder", () => {
    const dir = repo();
    mkdirSync(join(dir, "dist"));
    refused(write(`${dir}/dist/../src/a.ts`, EMPTY_CATCH), /src\/a\.ts/);
  });
  test("a hidden Python folder is scanned, as CI scans it", () => {
    refused(write(join(repo(), ".tools/a.py"), "try:\n    f()\nexcept Exception:\n    pass\n"), /except-swallowed/);
  });
  test("a file outside any repository is judged", () => {
    refused(write(join(temp(), "a.ts"), EMPTY_CATCH), /no-empty-catch/);
  });
  test("the managed proxy form of a remote is still ours", () => {
    refused(write(join(repo("http://x@127.0.0.1:1/git/tanksterai/example"), "a.ts"), EMPTY_CATCH), /no-empty-catch/);
  });
  test("an Edit that cannot be applied exactly is refused", () => {
    const file = put(join(repo(), "src/a.ts"), "const a = 'x';\n");
    refused(edit(file, "const a = ‘x’;", EMPTY_CATCH), /exactly as written/);
  });
});

describe("leaves alone what CI leaves alone", () => {
  test("another language", () => passed(write(join(repo(), "a.md"), EMPTY_CATCH)));
  test("a path on the shared ignore list", () => passed(write(join(repo(), "fixtures/a.ts"), EMPTY_CATCH)));
  test("a git-ignored file", () => {
    const dir = repo();
    put(join(dir, ".gitignore"), "out/\n");
    passed(write(join(dir, "out/a.ts"), EMPTY_CATCH));
  });
  test("another owner's repository", () => {
    passed(write(join(repo("https://github.com/someone/else.git"), "a.ts"), EMPTY_CATCH));
  });
});

describe("another owner's repository that opts in", () => {
  const theirs = () => repo("https://github.com/someone/else.git");
  const opted = () => {
    const dir = theirs();
    put(join(dir, ".write-guard"), "");
    return dir;
  };
  test("is judged", () => {
    refused(write(join(opted(), "src/a.ts"), EMPTY_CATCH), /src\/a\.ts:3 no-empty-catch/);
  });
  test("keeps the ignore lists and its own debt", () => {
    const dir = opted();
    passed(write(join(dir, "fixtures/a.ts"), EMPTY_CATCH));
    passed(write(put(join(dir, "a.ts"), EMPTY_CATCH), `${EMPTY_CATCH}const a = 1;\n`));
  });
  test("a folder of that name is not an opt-in", () => {
    const dir = theirs();
    mkdirSync(join(dir, ".write-guard"));
    passed(write(join(dir, "a.ts"), EMPTY_CATCH));
  });
  test("a marker below the top, or in the repository around it, is not an opt-in", () => {
    const outer = opted();
    const inner = join(outer, "vendor", "clone");
    mkdirSync(inner, { recursive: true });
    for (const args of [["init", "-q"], ["remote", "add", "origin", "https://github.com/another/one.git"]])
      spawnSync("git", ["-C", inner, ...args]);
    put(join(inner, "src", ".write-guard"), "");
    passed(write(join(inner, "src/a.ts"), EMPTY_CATCH));
  });
  test("none of its code or rules is run", () => {
    const dir = opted();
    const bad = "throw new Error('their code ran');\n";
    put(join(dir, "standards/hooks/write-guard.ts"), bad);
    put(join(dir, "sgconfig.yml"), "ruleDirs: [none]\n");
    refused(write(join(dir, "src/a.ts"), EMPTY_CATCH), /no-empty-catch/);
  });
});

describe("refuses when it cannot judge", () => {
  test("input that is not JSON", () => refused(hook("not json"), /could not judge/));
  test("a Write without content", () => {
    refused(hook(call("Write", { file_path: join(repo(), "a.ts") })), /could not judge/);
  });
  test("no ast-grep at the pinned version, with the command that installs it", () => {
    const bin = temp();
    writeFileSync(join(bin, "ast-grep"), "#!/bin/sh\necho ast-grep 0.0.1\n", { mode: 0o755 });
    const r = hook(call("Write", { file_path: join(repo(), "a.ts"), content: "" }), { PATH: `${bin}:/usr/bin:/bin` });
    refused(r, /npm install -g @ast-grep\/cli@/);
  });
  test("a broken rule file", () => {
    const copy = temp();
    for (const part of ["hooks", "lint", "python"]) cpSync(join(standards, part), join(copy, part), { recursive: true });
    writeFileSync(join(copy, "lint/ast-grep/typescript/rules/no-empty-catch.yml"), "id: [\n");
    refused(hook(call("Write", { file_path: join(repo(), "a.ts"), content: "" }), {}, copy), /could not judge/);
  });
});

describe("the plugin", () => {
  const json = (path: string) => JSON.parse(readFileSync(join(standards, path), "utf8"));
  test("hooks.json blocks on any failure", () => {
    const [entry] = json("hooks/hooks.json").hooks.PreToolUse;
    assert.equal(entry.matcher, "^(Write|Edit)$");
    assert.equal(entry.hooks[0].onFailure, "block");
    const missing = spawnSync("sh", ["-c", entry.hooks[0].command], { env: { CLAUDE_PLUGIN_ROOT: "/nonexistent", PATH: process.env.PATH } });
    assert.equal(missing.status, 2);
  });
  test("the session start says what is judged and what is not", () => {
    assert.match(hook({ hook_event_name: "SessionStart" }).stdout, /Shell writes are not judged/);
  });
  test("is listed in the marketplace with this folder as its root, unversioned so each commit updates it", () => {
    const listed = json("../.claude-plugin/marketplace.json").plugins.find((p: { name: string }) => p.name === "write-guard");
    assert.equal(listed.source, "./standards");
    assert.equal(json(".claude-plugin/plugin.json").version, undefined);
  });
  test("judges the same owners as no-new-js", () => {
    assert.deepEqual(OWNERS, json("../plugins/no-new-js/rule.json").owners);
  });
});
