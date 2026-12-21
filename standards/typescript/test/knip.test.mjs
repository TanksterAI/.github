import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import {
  bin,
  copy,
  makeAdoptedNodeProject,
  makeProject,
  readJson,
  run,
  std,
  versions,
} from "./helpers.mjs";

const knip = (dir) => run(bin("knip"), ["--no-progress"], { cwd: dir });

test("knip finds unused files, exports and dependencies with the shared config", () => {
  const dir = makeProject("unused-code", { "knip.json": copy("knip.json") });
  const result = knip(dir);
  assert.notEqual(result.status, 0, result.out);
  assert.match(result.out, /orphan\.ts/);
  assert.match(result.out, /neverImported/);
  assert.match(result.out, /left-pad/);
});

test("knip checks .mts sources too, not only .ts", () => {
  const dir = makeProject("unused-code", {
    "knip.json": copy("knip.json"),
    "src/orphan.mts": "export const orphanMts = 1;\n",
  });
  const result = knip(dir);
  assert.notEqual(result.status, 0, result.out);
  assert.match(result.out, /orphan\.mts/);
});

test("the native compiler the astro profile installs is not reported as unused", () => {
  const pkg = readJson(join(std, "package-scripts.json"));
  assert.ok(
    pkg.profiles.astro.devDependencies.includes("@typescript/native"),
    "the astro profile installs @typescript/native",
  );
  const dir = makeAdoptedNodeProject({
    "package.json": `${JSON.stringify(
      {
        name: "adopted",
        private: true,
        type: "module",
        devDependencies: {
          "@typescript/native": `npm:typescript@${versions.typescript}`,
          "fast-check": versions["fast-check"],
        },
      },
      null,
      2,
    )}\n`,
  });
  const result = knip(dir);
  assert.doesNotMatch(result.out, /@typescript\/native/, result.out);
});

test("an adopted repository with nothing unused passes knip", () => {
  const dir = makeAdoptedNodeProject();
  const result = knip(dir);
  assert.equal(result.status, 0, result.out);
});
