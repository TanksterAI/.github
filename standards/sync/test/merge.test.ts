// A hook config the repository already has: the standard's entry goes in beside its own, by insertion only,
// and a file that cannot take it safely is left alone.
import assert from "node:assert/strict";
import { cpSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { AGENTS } from "../../hooks/agents.ts";
import { entryOf, mergeConfig } from "../merge.mjs";
import { exists, makeTarget, put, read, REAL_STANDARDS, removeFixturesAfterEachTest, sync, tmp } from "./helpers.mjs";

removeFixturesAfterEachTest();

const CONFIGS = Object.entries(AGENTS).filter(([name]) => name !== "claude")
  .map(([name, agent]) => ({ name, path: agent.file.replace(/^generated\//, ""), source: join(REAL_STANDARDS, "hooks", agent.file) }));
const standard = (name: string) => readFileSync(CONFIGS.find((c) => c.name === name)?.source ?? "");
const OWN = { matcher: "shell", hooks: [{ type: "command", command: "./own.sh" }] };

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
/** Every value of `before` is still in `after`, and list items keep their order. */
function keeps(before: Json, after: Json): boolean {
  if (Array.isArray(before)) return Array.isArray(after) && before.every((v, i) => keeps(v, after[i] ?? null));
  if (before === null || typeof before !== "object") return before === after;
  if (after === null || typeof after !== "object" || Array.isArray(after)) return false;
  return Object.entries(before).every(([k, v]) => k in after && keeps(v, after[k] ?? null));
}

/** Whether `after` is `before` with text put in: nothing of it taken out or changed. */
function onlyInserted(before: string, after: string): boolean {
  let at = 0;
  for (const c of after) if (c === before[at]) at++;
  return at === before.length;
}

const state = (r: ReturnType<typeof sync>, path: string) =>
  (r.json.files as { path: string; state: string; detail?: string }[]).find((f) => f.path === path);

const event = (name: string) => entryOf(JSON.parse(standard(name).toString("utf8")))!.path;
/** A repository's own config of an agent: one hook of its own where ours goes, and a setting beside it. */
function ownConfig(name: string): Json {
  const path = event(name);
  let doc: Json = [OWN];
  for (const key of [...path].reverse()) doc = { [key]: doc };
  return { theme: { name: "dark" }, ...(doc as object) };
}

const LAYOUTS: Record<string, (doc: Json) => string> = {
  "two spaces": (d) => `${JSON.stringify(d, null, 2)}\n`,
  "tabs, CRLF, no final newline": (d) => JSON.stringify(d, null, "\t").replace(/\n/g, "\r\n"),
  "one line": (d) => `${JSON.stringify(d)}\n`,
  "a byte-order mark": (d) => `\uFEFF${JSON.stringify(d, null, 4)}\n`,
  "empty containers": () => `{\n  "hooks": {},\n  "other": []\n}\n`,
  "an empty object": () => "{}",
};

for (const { name } of CONFIGS) {
  for (const [layout, write] of Object.entries(LAYOUTS)) {
    test(`${name}, ${layout}: the entry is added, nothing is taken out, and again changes nothing`, () => {
      const before = write(ownConfig(name));
      const r = mergeConfig(Buffer.from(before), standard(name), undefined);
      assert.equal(r.state, "merge-pending", r.detail);
      const after = r.data!.toString("utf8");
      assert.ok(onlyInserted(before, after) || layout === "empty containers" || layout === "an empty object", after);
      const parsed = JSON.parse(after.replace(/^\uFEFF/, ""));
      assert.ok(keeps(JSON.parse(before.replace(/^\uFEFF/, "")), parsed), after);
      assert.ok(keeps(JSON.parse(standard(name).toString("utf8")), withOnlyOurs(parsed, name)), after);
      if (before.includes("\r\n")) assert.doesNotMatch(after, /[^\r]\n/);
      if (!before.trim().includes("\n")) assert.ok(!after.trim().includes("\n"), after);
      assert.deepEqual(mergeConfig(r.data!, standard(name), undefined), { state: "ok" });
    });
  }
}

/** The merged document with the entry list cut down to the standard's entry, to compare with the standard. */
function withOnlyOurs(doc: Json, name: string): Json {
  const copy = structuredClone(doc);
  const path = event(name);
  let at = copy as Record<string, Json>;
  for (const key of path.slice(0, -1)) at = at[key] as Record<string, Json>;
  const list = at[path.at(-1)!] as Json[];
  at[path.at(-1)!] = list.slice(-1);
  return copy;
}

const UNSAFE: [string, string, RegExp][] = [
  ["a comment", '{\n  // mine\n  "hooks": {}\n}\n', /not plain JSON/],
  ["a trailing comma", '{"hooks": {},}', /not plain JSON/],
  ["nothing", "", /not plain JSON/],
  ["a list on top", "[]", /top level is not an object/],
  ["hooks that are a list", '{"hooks": []}', /hooks is not an object/],
  ["an event that is no list", '{"hooks": {"PreToolUse": {}}}', /hooks\.PreToolUse is not a list/],
  ["a repeated key", '{"hooks": {}, "hooks": {"PreToolUse": []}}', /"hooks" twice/],
  ["its own guard hook", '{"hooks": {"Stop": [{"command": "node standards/hooks/write-guard.ts codex"}]}}', /already runs write-guard\.ts/],
];
for (const [what, text, why] of UNSAFE) {
  test(`a config with ${what} is left alone, with the reason`, () => {
    const r = mergeConfig(Buffer.from(text), standard("codex"), undefined);
    assert.equal(r.state, "blocked");
    assert.match(r.detail!, why);
    assert.equal(r.data, undefined);
  });
}

test("bytes that are not UTF-8, and another config version, are left alone", () => {
  assert.match(mergeConfig(Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]), standard("codex"), undefined).detail!, /not UTF-8/);
  assert.match(mergeConfig(Buffer.from('{"version": 2}'), standard("cursor"), undefined).detail!, /version is 2, not 1/);
});

test("a sync adds to every agent's own config, writes the whole bundle, and then has nothing to do", () => {
  const target = makeTarget("node");
  for (const c of CONFIGS) put(target, c.path, LAYOUTS["two spaces"]!(ownConfig(c.name)));
  const dry = sync(REAL_STANDARDS, target, "--check");
  assert.equal(dry.code, 1, dry.stderr);
  const r = sync(REAL_STANDARDS, target, "--write");
  assert.equal(r.code, 0, r.stdout);
  for (const c of CONFIGS) {
    assert.equal(state(r, c.path)?.state, "merge-pending", c.path);
    assert.match(read(target, c.path), /\.\/own\.sh[\s\S]*write-guard\.ts/, c.path);
  }
  assert.ok(exists(target, "standards/hooks/write-guard.ts"));
  const lock = JSON.parse(read(target, ".github/standards.lock"));
  for (const c of CONFIGS) assert.ok(!(c.path in lock.files) && c.path in lock.merged, c.path);
  const merged = CONFIGS.map((c) => read(target, c.path));
  const again = sync(REAL_STANDARDS, target, "--write");
  assert.equal(again.code, 0, again.stdout);
  assert.deepEqual(again.json.changed, []);
  assert.deepEqual(CONFIGS.map((c) => read(target, c.path)), merged);
});

/** A copy of the standards whose Codex entry has another timeout. */
function movedOn(): string {
  const dir = join(tmp("std-next-"), "standards");
  cpSync(REAL_STANDARDS, dir, { recursive: true, filter: (from) => !from.includes("node_modules") });
  const file = join(dir, "hooks/generated/.codex/hooks.json");
  put(dir, "hooks/generated/.codex/hooks.json", readFileSync(file, "utf8").replace('"timeout": 60', '"timeout": 90'));
  return dir;
}

test("a later standard replaces the entry it added, beside the repository's own, and never an edited one", () => {
  const next = movedOn();
  const path = ".codex/hooks.json";
  const target = makeTarget("node");
  put(target, path, LAYOUTS["two spaces"]!(ownConfig("codex")));
  assert.equal(sync(REAL_STANDARDS, target, "--write").code, 0);
  const merged = read(target, path);
  const r = sync(next, target, "--write");
  assert.equal(r.code, 0, r.stdout);
  assert.equal(state(r, path)?.state, "merge-outdated");
  assert.equal(read(target, path), merged.replace('"timeout": 60', '"timeout": 90'));

  const edited = read(target, path).replace('"timeout": 90', '"timeout": 5');
  put(target, path, edited);
  const after = sync(REAL_STANDARDS, target, "--write");
  assert.equal(after.code, 3, after.stdout);
  assert.match(state(after, path)?.detail ?? "", /not the standard's/);
  assert.equal(read(target, path), edited);
});

test("a synced config the repository adds to is kept, also when the standard moves on", () => {
  const next = movedOn();
  const path = ".codex/hooks.json";
  const target = makeTarget("node");
  assert.equal(sync(REAL_STANDARDS, target, "--write").code, 0);
  const doc = JSON.parse(read(target, path));
  doc.hooks.PreToolUse.unshift(OWN);
  put(target, path, `${JSON.stringify(doc, null, 2)}\n`);
  rmSync(join(target, ".cursor/hooks.json"));
  assert.equal(sync(REAL_STANDARDS, target, "--write").code, 0);
  assert.ok(exists(target, ".cursor/hooks.json"));
  assert.equal(sync(next, target, "--write").code, 0);
  assert.match(read(target, path), /\.\/own\.sh[\s\S]*"timeout": 90/);
  assert.equal(sync(next, target, "--check").code, 0);
});

test("a config that cannot be merged is left, reported, and holds the bundle back", () => {
  const target = tmp("std-guard-");
  const own = '// mine\n{"theme": 1}\n';
  put(target, ".gemini/settings.json", own);
  const r = sync(REAL_STANDARDS, target, "--write");
  assert.equal(r.code, 3, r.stderr);
  assert.equal(read(target, ".gemini/settings.json"), own);
  assert.match(state(r, ".gemini/settings.json")?.detail ?? "", /not plain JSON/);
  assert.match(state(r, "standards/hooks/write-guard.ts")?.detail ?? "", /together or not at all/);
  assert.ok(!exists(target, ".codex/hooks.json"));
  assert.ok(exists(target, ".editorconfig"), "what is not in the bundle is still synced");
});
