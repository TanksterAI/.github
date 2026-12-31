import assert from "node:assert/strict";
import { test } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import { cases, load, matches, schema } from "./cases.ts";

// Removes one constraint at a time and requires some example to notice, so that none can be dropped
// from the schema while the tests still pass.

type Node = Record<string, unknown>;
type Mutation = { at: string; apply: (copy: Node) => void };

const KEYWORDS = ["$ref", "additionalProperties", "const", "enum", "items", "maxItems", "maxLength", "minItems", "minimum", "not", "pattern", "type", "uniqueItems"];

const isNode = (value: unknown): value is Node => typeof value === "object" && value !== null && !Array.isArray(value);

const nodeAt = (root: Node, path: string[]): Node => path.reduce((node, key) => node[key] as Node, root);

const mutations = (node: unknown, path: string[]): Mutation[] => {
  if (Array.isArray(node)) return node.flatMap((child, index) => mutations(child, [...path, String(index)]));
  if (!isNode(node)) return [];
  const at = `#/${path.join("/")}`;
  const own: Mutation[] = KEYWORDS.filter((keyword) => keyword in node).map((keyword) => ({
    at: `${at} ${keyword}`,
    apply: (copy) => delete nodeAt(copy, path)[keyword],
  }));
  for (const entry of (node["required"] as string[] | undefined) ?? []) {
    own.push({
      at: `${at} required ${entry}`,
      apply: (copy) => {
        const target = nodeAt(copy, path);
        target["required"] = (target["required"] as string[]).filter((name) => name !== entry);
      },
    });
  }
  for (const key of Object.keys((node["dependentRequired"] as Node | undefined) ?? {})) {
    own.push({ at: `${at} dependentRequired ${key}`, apply: (copy) => delete (nodeAt(copy, path)["dependentRequired"] as Node)[key] });
  }
  for (const [key, child] of Object.entries((node["properties"] as Node | undefined) ?? {})) {
    if (child === false) own.push({ at: `${at} forbidden ${key}`, apply: (copy) => ((nodeAt(copy, path)["properties"] as Node)[key] = true) });
  }
  if (Array.isArray(node["anyOf"])) {
    for (const index of node["anyOf"].keys()) {
      own.push({ at: `${at} anyOf ${index}`, apply: (copy) => (nodeAt(copy, path)["anyOf"] as unknown[]).splice(index, 1) });
    }
  }
  // What is under "if" only selects when a rule applies; the rule itself is under "then" and "else".
  const children = Object.entries(node).filter(([key]) => key !== "if");
  return [...own, ...children.flatMap(([key, child]) => mutations(child, [...path, key]))];
};

test("no constraint can be removed without an example noticing", () => {
  const all = cases();
  const unnoticed = mutations(schema, []).filter(({ apply }) => {
    const copy = load("defensible-action-record.v1.schema.json") as Node;
    apply(copy);
    const validate = new Ajv2020({ allErrors: true, strict: false }).compile(copy);
    return all.every(({ record, error }) => {
      const accepted = validate(record);
      return error === undefined ? accepted : !accepted && matches(validate.errors, error);
    });
  });
  assert.deepEqual(unnoticed.map(({ at }) => at), []);
});
