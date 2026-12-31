import assert from "node:assert/strict";
import { test } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import { cases, expected, matches, names, schema } from "./cases.ts";

// The conditional rules name properties that the outer schema declares, which strictRequired
// and strictTypes would report.
const validate = new Ajv2020({ allErrors: true, strict: true, strictRequired: false, strictTypes: false }).compile(schema);

test("every invalid example states why it is invalid", () => {
  assert.deepEqual(names("invalid").sort(), Object.keys(expected).sort());
});

for (const { name, record, error } of cases()) {
  test(`${error ? "rejects" : "accepts"} ${name}`, () => {
    const accepted = validate(record);
    if (error === undefined) {
      assert.deepEqual(validate.errors, null);
      return;
    }
    assert.equal(accepted, false);
    assert.ok(matches(validate.errors, error), JSON.stringify(validate.errors, null, 2));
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
