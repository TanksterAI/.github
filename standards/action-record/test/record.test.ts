import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";

type Expected = { path: string; keyword: string; property?: string };

const root = new URL("../", import.meta.url);
const load = (path: string): unknown => JSON.parse(readFileSync(new URL(path, root), "utf8"));
const names = (folder: string): string[] =>
  readdirSync(new URL(`test/fixtures/${folder}/`, root)).map((file) => file.replace(/\.json$/, ""));

const schema = load("defensible-action-record.v1.schema.json") as object;
// The conditional rules name properties that the outer schema declares, which strictRequired
// and strictTypes would report.
const validate = new Ajv2020({ allErrors: true, strict: true, strictRequired: false, strictTypes: false }).compile(schema);

for (const name of names("valid")) {
  test(`accepts ${name}`, () => {
    validate(load(`test/fixtures/valid/${name}.json`));
    assert.deepEqual(validate.errors, null);
  });
}

const expected = load("test/fixtures/expected-errors.json") as Record<string, Expected>;

test("every invalid example states why it is invalid", () => {
  assert.deepEqual(names("invalid").sort(), Object.keys(expected).sort());
});

for (const [name, want] of Object.entries(expected)) {
  test(`rejects ${name}`, () => {
    assert.equal(validate(load(`test/fixtures/invalid/${name}.json`)), false);
    assert.ok(matches(want), JSON.stringify(validate.errors, null, 2));
  });
}

const matches = (want: Expected): boolean =>
  (validate.errors ?? []).some(
    (error) =>
      error.instancePath === want.path &&
      error.keyword === want.keyword &&
      (want.property === undefined || Object.values(error.params).includes(want.property)),
  );

// One field rule each: a valid example with some fields set or removed.
type Change = { name: string; base: string; set?: Record<string, unknown>; remove?: string[] };

const changed = ({ base, set = {}, remove = [] }: Change): unknown => {
  const record = load(`test/fixtures/valid/${base}.json`) as Record<string, unknown>;
  const locate = (pointer: string): [Record<string, unknown>, string] => {
    const path = pointer.slice(1).split("/");
    const last = path.pop() as string;
    return [path.reduce((node, key) => node[key] as Record<string, unknown>, record), last];
  };
  for (const [pointer, value] of Object.entries(set)) {
    const [node, key] = locate(pointer);
    node[key] = value;
  }
  for (const pointer of remove) {
    const [node, key] = locate(pointer);
    assert.ok(key in node, `${pointer} is not in ${base}`);
    delete node[key];
  }
  return record;
};

const rules = load("test/fixtures/field-rules.json") as { valid: Change[]; invalid: (Change & { error: Expected })[] };

for (const rule of rules.valid) {
  test(`accepts ${rule.name}`, () => {
    validate(changed(rule));
    assert.deepEqual(validate.errors, null);
  });
}

for (const rule of rules.invalid) {
  test(`rejects ${rule.name}`, () => {
    assert.equal(validate(changed(rule)), false);
    assert.ok(matches(rule.error), JSON.stringify(validate.errors, null, 2));
  });
}

test("every object in the schema refuses unknown properties", () => {
  const open: string[] = [];
  const walk = (node: unknown, path: string): void => {
    if (typeof node !== "object" || node === null) return;
    const entry = node as Record<string, unknown>;
    if (entry["type"] === "object" && entry["additionalProperties"] !== false) open.push(path);
    for (const [key, child] of Object.entries(entry)) walk(child, `${path}/${key}`);
  };
  walk(schema, "#");
  assert.deepEqual(open, []);
});
