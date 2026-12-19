import assert from "node:assert/strict";
import { test } from "node:test";
import { bin, copy, makeAdoptedNodeProject, makeProject, run } from "./helpers.mjs";

const knip = (dir) => run(bin("knip"), ["--no-progress"], { cwd: dir });

test("knip finds unused files, exports and dependencies with the shared config", () => {
  const dir = makeProject("unused-code", { "knip.json": copy("knip.json") });
  const result = knip(dir);
  assert.notEqual(result.status, 0, result.out);
  assert.match(result.out, /orphan\.ts/);
  assert.match(result.out, /neverImported/);
  assert.match(result.out, /left-pad/);
});

test("an adopted repository with nothing unused passes knip", () => {
  const dir = makeAdoptedNodeProject();
  const result = knip(dir);
  assert.equal(result.status, 0, result.out);
});
