import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { profileFragment, REQUIRED_SCRIPTS, readJson, std, versions } from "./helpers.mjs";

const read = (file) => readFileSync(join(std, file), "utf8");
const walk = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)],
  );
const spawnFragment = (profile) =>
  spawnSync("node", [join(std, "package-fragment.mjs"), profile], { encoding: "utf8" });
const markdown = () => walk(std).filter((file) => file.endsWith(".md"));

test("every shipped JSON config parses", () => {
  for (const file of walk(std).filter((name) => name.endsWith(".json"))) {
    assert.doesNotThrow(() => readJson(file), file);
  }
});

test("every tool version is an exact version, never a range", () => {
  for (const [name, version] of Object.entries(versions)) {
    assert.match(version, /^\d+\.\d+\.\d+$/, `${name} is pinned exactly`);
  }
});

test("config files carry the pinned tool versions", () => {
  assert.ok(
    readJson(join(std, "biome.json")).$schema.includes(`/${versions["@biomejs/biome"]}/`),
    "biome.json schema URL",
  );
  assert.ok(
    readJson(join(std, "knip.json")).$schema.includes(`@${versions.knip}/`),
    "knip.json schema URL",
  );
});

test("every repo type gets all required scripts", () => {
  assert.equal(REQUIRED_SCRIPTS.length, 8);
  for (const profile of ["node", "workers", "astro"]) {
    const { scripts } = profileFragment(profile);
    for (const name of REQUIRED_SCRIPTS) {
      assert.equal(typeof scripts[name], "string", `${profile} has script ${name}`);
    }
  }
});

test("dev dependencies are resolved from versions.json, exact, with the Astro alias", () => {
  for (const profile of ["node", "workers", "astro"]) {
    const { devDependencies } = profileFragment(profile);
    for (const [name, version] of Object.entries(devDependencies)) {
      assert.match(version, /^(\d+\.\d+\.\d+|npm:@?[\w/-]+@\d+\.\d+\.\d+)$/, `${profile}: ${name}`);
    }
  }
  assert.equal(
    profileFragment("workers").devDependencies["@cloudflare/vitest-plugin"],
    versions["@cloudflare/vitest-plugin"],
  );
  const astro = profileFragment("astro").devDependencies;
  assert.equal(
    astro.typescript,
    `npm:@typescript/typescript6@${versions["@typescript/typescript6"]}`,
  );
  assert.equal(astro["@typescript/native"], `npm:typescript@${versions.typescript}`);
  assert.equal(profileFragment("node").devDependencies.typescript, versions.typescript);
});

test("package-fragment.mjs prints the fragment and rejects an unknown repo type", () => {
  const ok = spawnFragment("node");
  assert.deepEqual(JSON.parse(ok.stdout), profileFragment("node"));
  assert.notEqual(spawnFragment("nope").status, 0);
});

test("markdown never repeats a pinned version or a value read from the config files", () => {
  const values = new Map();
  const verified = readJson(join(std, "versions.json")).verifiedWith;
  for (const [name, version] of [...Object.entries(versions), ...Object.entries(verified)]) {
    values.set(version, `${name} version`);
  }

  const stryker = readJson(join(std, "stryker.config.example.json")).thresholds;
  for (const [key, value] of Object.entries(stryker)) values.set(String(value), `stryker ${key}`);

  const vitest = read("vitest.config.example.ts");
  const coverage = /thresholds:\s*\{([^}]*)\}/.exec(vitest)?.[1] ?? "";
  for (const [, key, value] of coverage.matchAll(/(\w+):\s*(\d+)/g)) {
    values.set(value, `vitest coverage ${key}`);
  }

  const biome = readJson(join(std, "biome.json"));
  values.set(String(biome.formatter.lineWidth), "biome lineWidth");

  assert.ok(values.size >= 14, "the test reads real values");
  for (const file of markdown()) {
    const text = readFileSync(file, "utf8");
    for (const [value, source] of values) {
      const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      assert.doesNotMatch(
        text,
        new RegExp(`(?<![\\w.@/-])${escaped}(?![\\w-]|\\.\\d)`),
        `${file} repeats ${value} (${source}); link to the file instead`,
      );
    }
  }
});

test("markdown never repeats a lint rule, compiler option, or script command", () => {
  const biome = readJson(join(std, "biome.json"));
  const names = new Set();
  for (const group of Object.values(biome.linter.rules)) {
    if (typeof group === "object") for (const rule of Object.keys(group)) names.add(rule);
  }
  for (const option of Object.keys(readJson(join(std, "tsconfig.base.json")).compilerOptions)) {
    if (option.length >= 8) names.add(option);
  }
  const commands = new Set();
  const { profiles } = readJson(join(std, "package-scripts.json"));
  for (const profile of Object.values(profiles)) {
    for (const command of Object.values(profile.scripts)) {
      if (command.includes(" ")) commands.add(command);
    }
  }
  assert.ok(names.size > 20 && commands.size > 5);
  for (const file of markdown()) {
    const text = readFileSync(file, "utf8");
    for (const name of names) {
      assert.ok(!text.includes(name), `${file} lists ${name}; link to the config instead`);
    }
    for (const command of commands) {
      assert.ok(!text.includes(command), `${file} repeats the command "${command}"`);
    }
  }
});

test("shipped files hold no ticket IDs, secrets or private names", () => {
  const ticket = /\b(?:TAN|TANK|ENG|LIN|PROJ)-\d+\b/;
  const secret = /(ghp_|github_pat_|sk-[A-Za-z0-9]{20}|AKIA[0-9A-Z]{16}|-----BEGIN)/;
  for (const file of walk(std).filter((name) => !name.endsWith("config-files.test.mjs"))) {
    const text = readFileSync(file, "utf8");
    assert.doesNotMatch(text, ticket, `${file}: ticket ID`);
    assert.doesNotMatch(text, secret, `${file}: secret-looking text`);
  }
});

test("every stub extends the managed files", () => {
  for (const name of readdirSync(join(std, "stubs"))) {
    const stub = readJson(join(std, "stubs", name));
    const extended = [stub.extends].flat().join(" ");
    assert.match(extended, /\.tankster\/|astro\//, name);
  }
});
