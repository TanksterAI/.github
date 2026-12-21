// The standards files that live outside template/ (check script, schema, lefthook file, limits),
// the single owner of every managed path, the seed against the schema, and no config in markdown.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, lstatSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { FIXTURES, REAL_STANDARDS, exists, headFile, isOwnDoc, makeStandards, makeTarget, put, read, realStandards, rewriteManifest, run, snapshot, upstreamEntries, upstreamMissing, removeFixturesAfterEachTest } from "./helpers.mjs";

removeFixturesAfterEachTest();

const json = (root, rel) => JSON.parse(readFileSync(join(root, rel), "utf8"));
const MANIFEST = json(REAL_STANDARDS, "sync/manifest.json");
const LAYOUT = json(REAL_STANDARDS, "template/layout.json");

/** A fixture standards tree that also has standards-root sources. */
function withUpstream() {
  const std = makeStandards();
  put(std, "check/check.mjs", "// check\n");
  put(std, "check/quality.schema.json", "{}\n");
  put(std, "pr-policy/limits.json", '{"max_changed_lines": 1}\n');
  rewriteManifest(std, (m) => {
    for (const [path, source] of [["standards/check/check.mjs", "check/check.mjs"], ["standards/check/quality.schema.json", "check/quality.schema.json"], ["standards/pr-policy/limits.json", "pr-policy/limits.json"]]) {
      m.files.push({ path, source, root: "standards", mode: "managed", languages: "all" });
    }
  });
  return std;
}

// ---- 1. the check script, its schema and the org limits are managed, at the same path --------
test("the real manifest ships the check script, its schema and the limits as managed files at the same path", () => {
  const want = { "standards/check/check.mjs": "check/check.mjs", "standards/check/quality.schema.json": "check/quality.schema.json", "standards/pr-policy/limits.json": "pr-policy/limits.json" };
  for (const [path, source] of Object.entries(want)) {
    const e = MANIFEST.files.find((f) => f.path === path);
    assert.ok(e, `${path} is in the manifest`);
    assert.equal(e.mode, "managed", path);
    assert.equal(e.root, "standards", path);
    assert.equal(e.source, source, path);
    assert.equal(e.languages, "all", path);
  }
});

test("a standards-root source is copied to the target, hash-tracked in the lock", () => {
  const tgt = makeTarget("node");
  const std = withUpstream();
  const w = run(["--standards", std, "--target", tgt, "--write", "--json"]);
  assert.equal(w.code, 0, w.stderr);
  assert.equal(read(tgt, "standards/check/check.mjs"), "// check\n");
  assert.equal(read(tgt, "standards/pr-policy/limits.json"), '{"max_changed_lines": 1}\n');
  const lock = json(tgt, ".github/standards.lock");
  for (const p of ["standards/check/check.mjs", "standards/check/quality.schema.json", "standards/pr-policy/limits.json"]) assert.ok(p in lock.files, p);
  assert.equal(run(["--standards", std, "--target", tgt, "--check"]).code, 0);
  put(tgt, "standards/check/check.mjs", "// edited\n");
  const c = run(["--standards", std, "--target", tgt, "--check", "--json"]);
  assert.equal(c.code, 1);
  assert.equal(c.json.files.find((f) => f.path === "standards/check/check.mjs").state, "locally-edited");
});

test("a managed source missing from the standards checkout fails loudly, names the file, points to the manifest, writes nothing", () => {
  const tgt = makeTarget("node");
  const std = withUpstream();
  rewriteManifest(std, () => {});
  put(std, "check/check.mjs", "x");
  rmSync(join(std, "check", "check.mjs"));
  const before = snapshot(tgt);
  for (const flags of [[], ["--check"], ["--write"]]) {
    const r = run(["--standards", std, "--target", tgt, ...flags]);
    assert.equal(r.code, 2, flags.join(" "));
    assert.match(r.stderr, /standards\/check\/check\.mjs/);
    assert.match(r.stderr, /missing from the standards checkout/);
    assert.match(r.stderr, /manifest\.json/);
  }
  assert.deepEqual(snapshot(tgt), before);
});

test("a standards-root source must sit under check/ or pr-policy/, inside the tree, and root must be known", () => {
  const bad = [
    { root: "standards", source: "sync/sync.mjs" },
    { root: "standards", source: "../README.md" },
    { root: "standards", source: "check/../sync/manifest.json" },
    { root: "elsewhere", source: "check/check.mjs" },
  ];
  for (const b of bad) {
    const std = withUpstream();
    rewriteManifest(std, (m) => Object.assign(m.files.find((f) => f.path === "standards/check/check.mjs"), b));
    const r = run(["--standards", std, "--target", makeTarget("node")]);
    assert.equal(r.code, 2, JSON.stringify(b));
    assert.match(r.stderr, /root|escapes|check\/ or pr-policy\//, `${JSON.stringify(b)} is refused for its root or location, not for a missing file`);
  }
});

test("the new standards paths are in the allow-list, and nothing else was added to it", async () => {
  const { ALLOWED_PATHS } = await import("../sync.mjs");
  for (const f of MANIFEST.files) assert.ok(ALLOWED_PATHS.includes(f.path), f.path);
  assert.ok(ALLOWED_PATHS.every((p) => !p.startsWith(".github/workflows")));
});

// ---- 2. one owner per path -------------------------------------------------------------------
test("no two files in the manifest target the same path", () => {
  const seen = new Map();
  for (const f of MANIFEST.files) {
    assert.ok(!seen.has(f.path), `${f.path} is claimed twice (${seen.get(f.path)} and ${f.source})`);
    seen.set(f.path, f.source);
  }
});

test("no template-only layout entry targets a path the sync manages, except one it only appends to", () => {
  const managed = new Set(MANIFEST.files.filter((f) => f.mode !== "append-if-absent").map((f) => f.path));
  for (const f of LAYOUT.files) assert.ok(!managed.has(f.to), `${f.to} is in both the layout and the manifest`);
});

test("the lefthook file has one owner: the check script's own file, for every language", () => {
  const owners = MANIFEST.files.filter((f) => f.path === "lefthook.yml");
  assert.equal(owners.length, 1);
  assert.equal(owners[0].root, "standards");
  assert.equal(owners[0].source, "check/lefthook.yml");
  assert.equal(owners[0].languages, "all");
  for (const lang of ["node", "python", "rust"]) assert.ok(!exists(REAL_STANDARDS, `template/lang/${lang}/lefthook.yml`), `${lang} still has its own lefthook template`);
});

test("the shipped lefthook file calls the one check script, --fast before a commit and --full before a push", () => {
  const y = readFileSync(join(FIXTURES, "check", "lefthook.yml"), "utf8");
  assert.match(y, /pre-commit:[\s\S]*node standards\/check\/check\.mjs --fast[\s\S]*pre-push:[\s\S]*node standards\/check\/check\.mjs --full/);
  const real = headFile("check/lefthook.yml");
  if (real !== null) assert.equal(real.toString("utf8"), y, "fixture is pinned to the real file");
  else assert.ok(!process.env.REQUIRE_HEADS, "the real lefthook file cannot be read");
});

// ---- 3. the seed against the schema ------------------------------------------------------------
/** The subset of JSON Schema the quality schema uses. Returns a list of problems. */
function validate(schema, v, at = "$") {
  const out = [];
  const t = (x) => (Array.isArray(x) ? "array" : x === null ? "null" : Number.isInteger(x) ? "integer" : typeof x);
  if ("const" in schema && v !== schema.const) out.push(`${at}: must be ${JSON.stringify(schema.const)}`);
  if (schema.enum && !schema.enum.includes(v)) out.push(`${at}: not one of ${schema.enum.join(", ")}`);
  if (schema.type) {
    const ok = schema.type === "number" ? typeof v === "number" : schema.type === "object" ? t(v) === "object" : t(v) === schema.type;
    if (!ok) return [...out, `${at}: must be ${schema.type}`];
  }
  if (typeof v === "number") {
    if (schema.minimum !== undefined && v < schema.minimum) out.push(`${at}: below ${schema.minimum}`);
    if (schema.maximum !== undefined && v > schema.maximum) out.push(`${at}: above ${schema.maximum}`);
  }
  if (typeof v === "string" && schema.minLength !== undefined && v.length < schema.minLength) out.push(`${at}: too short`);
  if (Array.isArray(v)) {
    if (schema.uniqueItems && new Set(v.map((x) => JSON.stringify(x))).size !== v.length) out.push(`${at}: items repeat`);
    if (schema.items) v.forEach((x, i) => out.push(...validate(schema.items, x, `${at}[${i}]`)));
  }
  if (v && typeof v === "object" && !Array.isArray(v)) {
    for (const k of schema.required ?? []) if (!(k in v)) out.push(`${at}: missing ${k}`);
    for (const [k, x] of Object.entries(v)) {
      if (schema.properties?.[k]) out.push(...validate(schema.properties[k], x, `${at}.${k}`));
      else if (schema.additionalProperties === false) out.push(`${at}: unknown key ${k}`);
    }
  }
  return out;
}

const SCHEMA = json(FIXTURES, "check/quality.schema.json");

test("the schema fixture is the real one when the real one can be read", (t) => {
  const real = headFile("check/quality.schema.json");
  if (real === null) {
    assert.ok(!process.env.REQUIRE_HEADS, "the real schema cannot be read");
    return t.skip("check/quality.schema.json is not reachable from this checkout");
  }
  assert.deepEqual(JSON.parse(real.toString("utf8")), SCHEMA);
});

test("the schema validator rejects what the schema forbids", () => {
  assert.ok(validate(SCHEMA, { version: 1, nope: true }).length > 0, "unknown key");
  assert.ok(validate(SCHEMA, { version: 2 }).length > 0, "wrong version");
  assert.ok(validate(SCHEMA, {}).length > 0, "missing version");
  assert.ok(validate(SCHEMA, { version: 1, lint_scope: "some" }).length > 0, "bad enum");
});

test("the seed .github/quality.json validates against the check script's schema", () => {
  const seed = json(REAL_STANDARDS, "template/common/quality.json");
  assert.deepEqual(validate(SCHEMA, seed), []);
  for (const k of ["version", "lint_profile", "lint_scope", "trunk"]) assert.ok(k in seed, k);
});

// ---- 4. callers --------------------------------------------------------------------------------
test("a template CI caller that calls the quality action checks out full history", () => {
  for (const lang of ["node", "python", "rust"]) {
    const y = read(join(REAL_STANDARDS, "template"), `lang/${lang}/.github/workflows/ci.yml`);
    if (/actions\/quality/.test(y)) assert.match(y, /fetch-depth:\s*0/, `${lang} caller needs full history for the enforce lane`);
  }
});

test("the template README points to the quality action for what its caller needs", () => {
  assert.match(read(join(REAL_STANDARDS, "template"), "README.md"), /\.github\/actions\/quality\/action\.yml/);
});

// ---- 5. no config values in markdown ----------------------------------------------------------
const ROOT = join(REAL_STANDARDS, "..");
const walkMd = (dir, out = []) => {
  for (const n of readdirSync(dir).sort()) {
    const p = join(dir, n);
    if (n === "node_modules" || n === "fixtures") continue;
    if (lstatSync(p).isDirectory()) walkMd(p, out);
    else if (n.endsWith(".md")) out.push(p);
  }
  return out;
};
const markdown = () => [...walkMd(join(ROOT, "standards")), ...walkMd(join(ROOT, "docs"))]
  .map((p) => ({ rel: p.slice(ROOT.length + 1), text: readFileSync(p, "utf8") }))
  .filter((f) => isOwnDoc(f.rel));

test("the App permissions are in one config file, with a reason for each", () => {
  const cfg = json(REAL_STANDARDS, "sync/app-permissions.json");
  assert.deepEqual(Object.keys(cfg.granted).sort(), ["contents", "metadata", "pull_requests"]);
  assert.ok(Object.values(cfg.granted).every((g) => ["read", "write"].includes(g.level) && g.label && g.why));
  assert.ok(cfg.withheld.every((w) => w.id && w.label));
  assert.ok(cfg.withheld.some((w) => w.id === "workflows"));
  assert.equal(cfg.webhook_active, false);
});

test("no markdown of the sync or the template repeats a value from the manifest, the layout or the App permissions", () => {
  const cfg = json(REAL_STANDARDS, "sync/app-permissions.json");
  const entries = [
    ...MANIFEST.files.map((f) => [f.path, f.source].filter(Boolean)),
    ...LAYOUT.files.map((f) => [f.to, f.from]),
  ];
  const problems = [];
  const docs = markdown();
  for (const must of ["standards/sync/README.md", "standards/template/README.md", "docs/standards-github-app.md"]) assert.ok(docs.some((d) => d.rel === must), `${must} is checked`);
  for (const { rel, text } of docs) {
    text.split("\n").forEach((line, i) => {
      const at = `${rel}:${i + 1}`;
      // file lists: two different files from the config on one line
      const hit = [...new Set(entries.filter((names) => names.some((n) => line.includes(n))).map((h) => h[0]))];
      if (hit.length >= 2) problems.push(`${at}: lists files (${hit.join(", ")}); point to the manifest or layout instead`);
      // pinned versions
      if (new RegExp(`"standards_version"\\s*:\\s*"${MANIFEST.standards_version}"`).test(line)) problems.push(`${at}: repeats standards_version`);
      if (cfg.token_action && line.includes(`${cfg.token_action.uses}@`)) problems.push(`${at}: repeats the pinned token action`);
      // permission names, with a level or as an id
      for (const [id, g] of Object.entries(cfg.granted)) {
        if (line.includes(`\`${id}\``)) problems.push(`${at}: names permission ${id}`);
        if (new RegExp(`\\b${g.label}\\b[^\\n]{0,24}\\b(read|write|Read|Write|No access)\\b`).test(line)) problems.push(`${at}: states the level of ${g.label}`);
      }
      for (const w of cfg.withheld) if (line.includes(`\`${w.id}\``) || new RegExp(`\\b${w.label}\\b\\s*[:|]`).test(line)) problems.push(`${at}: names withheld permission ${w.id}`);
    });
  }
  assert.deepEqual(problems, []);
});

test("the markdown rule catches what it is meant to catch", () => {
  const cfg = json(REAL_STANDARDS, "sync/app-permissions.json");
  const g = Object.values(cfg.granted)[0];
  assert.match(`| ${g.label} | Read and write |`, new RegExp(`\\b${g.label}\\b[^\\n]{0,24}\\b(read|write|Read|Write|No access)\\b`));
});

test("the real tree works end to end with the stand-ins where the sources are not yet merged", () => {
  const std = realStandards();
  const tgt = makeTarget("node");
  const w = run(["--standards", std, "--target", tgt, "--write", "--json"]);
  assert.equal(w.code, 0, w.stderr);
  assert.ok(upstreamEntries().length >= 4, "the real manifest has standards-root entries");
  for (const e of upstreamEntries().filter((f) => f.languages === "all")) assert.ok(exists(tgt, e.path), e.path);
  assert.ok(exists(tgt, "lefthook.yml"));
});


