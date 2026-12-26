// Checks on the real standards tree: manifest, template, assembled repositories.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ALLOWED_PATHS, loadStandards, validateSettings } from "../sync.mjs";
import { REAL_STANDARDS, exists, put, read, realStandards, run, snapshot, tmp, removeFixturesAfterEachTest } from "./helpers.mjs";

removeFixturesAfterEachTest();

const TEMPLATE = join(REAL_STANDARDS, "template");
const STD = realStandards(); // the real tree, with stand-ins for sources another change ships

const walk = (dir, base = dir, out = []) => {
  for (const n of readdirSync(dir).sort()) {
    const p = join(dir, n);
    if (lstatSync(p).isDirectory()) walk(p, base, out);
    else out.push(p.slice(base.length + 1));
  }
  return out;
};

test("the real manifest loads, and every entry is in the allow-list", () => {
  const { manifest, entries } = loadStandards(STD);
  assert.ok(entries.length > 0);
  for (const e of entries) assert.ok(ALLOWED_PATHS.includes(e.path), e.path);
  assert.deepEqual(Object.keys(manifest.detect), ["node", "python", "rust"]);
});

// ast-grep reads its rules as YAML and nothing else; only these rule folders may be.
const LINT_RULE = /^(standards\/lint\/ast-grep\/(typescript|python|rust|go)|\.ast-grep\/(python|rust))\/(sgconfig|rules\/[a-z0-9-]+)\.yml$/;

test("no manifest entry, and nothing in the allow-list, is a workflow file", () => {
  const { entries } = loadStandards(STD);
  for (const p of [...entries.map((e) => e.path), ...ALLOWED_PATHS]) {
    assert.ok(!/^\.github\/workflows(\/|$)/i.test(p), p);
    assert.ok(!/\.ya?ml$/.test(p) || p === "lefthook.yml" || LINT_RULE.test(p), `${p}: only lefthook.yml and the ast-grep lint rules may be YAML`);
  }
});

// What the lint slice keeps in the standards tree for people or for other languages, not for a repository's tools to read.
const LINT_NOT_SHIPPED = /^(test\/|README\.md$|agents-only\.json$|branded\.example\.ts$|new-language\.toml$|ast-grep\/(go|python|rust)\/)/;

test("every TypeScript lint file of the standards tree is shipped by the sync, or named as not shipped", () => {
  const { entries } = loadStandards(STD);
  const shipped = new Set(entries.filter((e) => e.root === "standards").flatMap((e) => [...e.variants.values()].map((v) => v.source)));
  const files = walk(join(STD, "lint")).filter((f) => !LINT_NOT_SHIPPED.test(f));
  assert.ok(files.length > 0);
  for (const f of files) assert.ok(shipped.has(`lint/${f}`), `lint/${f} has no manifest entry`);
});

test("every file under template/ is either a manifest source or a layout entry", () => {
  const { entries } = loadStandards(STD);
  const layout = JSON.parse(readFileSync(join(TEMPLATE, "layout.json"), "utf8"));
  const known = new Set([...entries.filter((e) => e.root === "template").flatMap((e) => [...e.variants.values()].map((v) => v.source)), ...layout.files.filter((f) => f.root === undefined).map((f) => f.from), "layout.json", "assemble.mjs", "README.md"]);
  for (const f of walk(TEMPLATE)) assert.ok(known.has(f), `unreferenced template file ${f}`);
  for (const f of known) assert.ok(exists(TEMPLATE, f), `missing ${f}`);
});

test("the template has no placeholders", () => {
  const bad = /(?<!\$)\{\{|<[A-Z_ -]{3,}>|\bTODO\b|\bFIXME\b|YOUR[_-]|CHANGEME|\bREPO[_-]?NAME\b|\bxxx+\b/;
  for (const f of walk(TEMPLATE)) {
    if (f === "README.md") continue; // the README explains placeholders by name
    assert.doesNotMatch(readFileSync(join(TEMPLATE, f), "utf8"), bad, f);
  }
});

test("the template carries no secrets or private names", () => {
  const bad = /ghp_|github_pat_|-----BEGIN|AKIA[0-9A-Z]{8}|api[_-]?key\s*[:=]|password\s*[:=]/i;
  for (const f of walk(TEMPLATE)) assert.doesNotMatch(readFileSync(join(TEMPLATE, f), "utf8"), bad, f);
});

test("the shipped agent settings pass the hooks-only validator and carry nothing else", () => {
  const text = read(TEMPLATE, "common/.claude/settings.json");
  validateSettings(text);
  assert.deepEqual(Object.keys(JSON.parse(text)), ["hooks"]);
  assert.doesNotMatch(text, /permission|allow|deny|"env"|"model"|bypass/i);
});

test("every JSON file in the template parses", () => {
  for (const f of walk(TEMPLATE).filter((p) => p.endsWith(".json"))) JSON.parse(readFileSync(join(TEMPLATE, f), "utf8"));
});

test("CI callers use the org workflows at @v1, nothing at a moving branch, and no quality-lane call", () => {
  for (const lang of ["node", "python", "rust"]) {
    const y = read(TEMPLATE, `lang/${lang}/.github/workflows/ci.yml`);
    // job-level calls are org workflows at @v1; the only step a caller may have is the pinned checkout
    const calls = [...y.matchAll(/^    uses:\s*(\S+)\s*$/gm)].map((m) => m[1]);
    assert.ok(calls.length >= 3, lang);
    for (const u of calls) assert.match(u, /^TanksterAI\/\.github\/\.github\/workflows\/[a-z-]+\.yml@v1$/, u);
    for (const m of y.matchAll(/^\s+- uses:\s*(.*)$/gm)) assert.match(m[1], /^actions\/checkout@[0-9a-f]{40} # v\d+\.\d+\.\d+$/, m[1]);
    assert.match(y, new RegExp(`${lang}-ci\\.yml@v1`));
    assert.match(y, /ci-gate:/);
    assert.match(y, /permissions:\n  contents: read/);
    assert.doesNotMatch(y, /quality[a-z-]*\.yml/, "the quality lane stays off until its workflow exists");
    assert.doesNotMatch(y, /runs-on:\s*ubuntu-latest\s*$/m, "runners follow CI_RUNNER");
  }
});

test("AGENTS.md and CLAUDE.md tell agents the three required things", () => {
  for (const f of ["common/AGENTS.md", "common/CLAUDE.md"]) {
    const t = read(TEMPLATE, f);
    assert.match(t, /check\.mjs --preflight/, f);
    assert.match(t, /check\.mjs --fast/, f);
    assert.match(t, /size limit/i, f);
  }
  assert.match(read(TEMPLATE, "common/CLAUDE.md"), /AGENTS\.md/);
});

test(".nvmrc is the single word node", () => {
  assert.equal(read(TEMPLATE, "lang/node/.nvmrc"), "node\n");
});

for (const lang of ["node", "python", "rust"]) {
  test(`${lang}: an assembled template repo is already in sync, with the quality lane off`, () => {
    const out = join(tmp("std-asm-"), "repo");
    const r = spawnSync(process.execPath, [join(STD, "template", "assemble.mjs"), "--lang", lang, "--out", out], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    for (const f of [".editorconfig", "AGENTS.md", "CLAUDE.md", "CONTRIBUTING.md", ".claude/settings.json", ".github/PULL_REQUEST_TEMPLATE.md", ".github/quality.json", ".github/workflows/ci.yml", ".github/standards.lock", "lefthook.yml", "standards/check/check.mjs", "standards/pr-policy/limits.json"]) {
      assert.ok(exists(out, f), f);
    }
    assert.equal(exists(out, ".nvmrc"), lang === "node");
    const c = run(["--standards", STD, "--target", out, "--lang", lang, "--check", "--json"]);
    assert.equal(c.code, 0, c.stdout);
    const lock = JSON.parse(read(out, ".github/standards.lock"));
    assert.ok(Object.keys(lock.files).every((p) => !p.startsWith(".github/workflows/")));
    assert.ok(!(".github/quality.json" in lock.files), "quality.json is a seed");
    assert.equal(JSON.parse(read(out, ".github/quality.json")).trunk, true);
    // the sync leaves the workflow it did not write alone
    const before = snapshot(join(out, ".github", "workflows"));
    run(["--standards", STD, "--target", out, "--lang", lang, "--write"]);
    assert.deepEqual(snapshot(join(out, ".github", "workflows")), before);
  });
}

test("assemble refuses a directory that has files, says so, and leaves them alone", () => {
  for (const lang of ["node", "python", "rust"]) {
    const dir = tmp("std-asm-");
    put(dir, "mine/notes.txt", "precious\n");
    const before = snapshot(dir);
    const r = spawnSync(process.execPath, [join(STD, "template", "assemble.mjs"), "--lang", lang, "--out", dir], { encoding: "utf8" });
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /is not empty/);
    assert.deepEqual(snapshot(dir), before, "nothing added, changed or deleted");
  }
});

test("assemble refuses an unknown language", () => {
  const r = spawnSync(process.execPath, [join(STD, "template", "assemble.mjs"), "--lang", "cobol", "--out", join(tmp("std-asm-"), "x")], { encoding: "utf8" });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--lang must be one of/);
});

test("sync against a real-looking node repo is a dry run that writes nothing", () => {
  const repo = tmp("std-repo-");
  spawnSync("sh", ["-c", `echo '{}' > package.json`], { cwd: repo });
  const before = snapshot(repo);
  const r = run(["--standards", STD, "--target", repo, "--json"]);
  assert.equal(r.code, 0);
  assert.deepEqual(r.json.languages, ["node"]);
  assert.deepEqual(snapshot(repo), before);
});
