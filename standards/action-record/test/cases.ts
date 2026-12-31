import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import type { ErrorObject } from "ajv";

export type Expected = { path: string; keyword: string; property?: string };
export type Case = { name: string; record: unknown; error?: Expected };
// One field rule: a valid example with some fields set or removed.
type Change = { name: string; base: string; set?: Record<string, unknown>; remove?: string[]; error?: Expected };

const root = new URL("../", import.meta.url);
export const load = (path: string): unknown => JSON.parse(readFileSync(new URL(path, root), "utf8"));
export const names = (folder: string): string[] =>
  readdirSync(new URL(`test/fixtures/${folder}/`, root)).map((file) => file.replace(/\.json$/, ""));

export const schema = load("defensible-action-record.v1.schema.json") as object;
export const expected = load("test/fixtures/expected-errors.json") as Record<string, Expected>;

export const matches = (errors: ErrorObject[] | null | undefined, want: Expected): boolean =>
  (errors ?? []).some(
    (error) =>
      error.instancePath === want.path &&
      error.keyword === want.keyword &&
      (want.property === undefined || Object.values(error.params).includes(want.property)),
  );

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

export const cases = (): Case[] => {
  const rules = load("test/fixtures/field-rules.json") as { valid: Change[]; invalid: Change[] };
  const valid = names("valid").map((name) => ({ name, record: load(`test/fixtures/valid/${name}.json`) }));
  const invalid = Object.entries(expected).map(([name, error]) => ({ name, record: load(`test/fixtures/invalid/${name}.json`), error }));
  const ruled = [...rules.valid, ...rules.invalid].map((rule) => ({ name: rule.name, record: changed(rule), ...(rule.error ? { error: rule.error } : {}) }));
  return [...valid, ...invalid, ...ruled];
};
