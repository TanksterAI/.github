import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { makeAdoptedAstroProject, run } from "./helpers.mjs";

const script = (dir, name) =>
  run("npm", ["run", "--silent", name], { cwd: dir, timeout: 5 * 60_000 });

test("an Astro repository passes the whole check on the TypeScript 6 alias", () => {
  const dir = makeAdoptedAstroProject();
  for (const name of ["lint", "format:check", "typecheck", "test", "test:coverage"]) {
    const result = script(dir, name);
    assert.equal(result.status, 0, `${name}\n${result.out}`);
  }
});

test("astro check still catches a type error in a component's frontmatter", () => {
  const dir = makeAdoptedAstroProject({
    "src/pages/broken.astro": '---\nconst count: number = "three";\n---\n\n<p>{count}</p>\n',
  });
  const result = script(dir, "typecheck");
  assert.notEqual(result.status, 0, result.out);
  assert.match(result.out, /not assignable|Type 'string'/i);
});

test("Biome does not flag variables and imports that a template uses", () => {
  const dir = makeAdoptedAstroProject();
  const result = script(dir, "lint");
  assert.equal(result.status, 0, result.out);
});

test("browser code in an Astro repository can use the DOM", () => {
  // The stub's lib adds DOM; without it `document` would not exist.
  const dir = makeAdoptedAstroProject();
  assert.ok(readFileSync(join(dir, "src", "client.ts"), "utf8").includes("document.title"));
  const result = script(dir, "typecheck");
  assert.equal(result.status, 0, result.out);
});
