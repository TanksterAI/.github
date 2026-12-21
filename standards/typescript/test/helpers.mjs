// Shared helpers for the TypeScript baseline tests.
//
// The tests need real tools (Biome, tsc, Vitest, Stryker, knip) at the exact pinned
// versions. They are installed once into a temporary directory, never into this
// repository, and every fixture gets a symlink to that install.
import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const here = dirname(fileURLToPath(import.meta.url));
export const std = dirname(here);
export const fixtures = join(here, "fixtures");

export function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

export const versions = readJson(join(std, "versions.json")).tools;

/** Tools every fixture needs, installed once. */
const INSTALLED = [
  "@biomejs/biome",
  "typescript",
  "@types/node",
  "vitest",
  "@vitest/coverage-v8",
  "fast-check",
  "@fast-check/vitest",
  "@stryker-mutator/core",
  "@stryker-mutator/vitest-runner",
  "knip",
  "@cloudflare/vitest-plugin",
  "wrangler",
];

export function run(command, args, options = {}) {
  // A `node --test` started below this process must not think it is a child of our own test
  // runner, so the runner's marker is dropped.
  const { NODE_TEST_CONTEXT: _runnerMarker, ...inherited } = process.env;
  const result = spawnSync(command, args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    ...options,
    env: {
      ...inherited,
      CI: "1",
      NO_COLOR: "1",
      FORCE_COLOR: "0",
      ...options.env,
    },
  });
  const out = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  return { status: result.status, out };
}

/** Directories this process created; removed when it exits. */
const owned = [];
process.on("exit", () => {
  for (const dir of owned) rmSync(dir, { recursive: true, force: true });
});

/** Registers a directory this process created, so it is removed when the process exits. */
export function own(dir) {
  owned.push(dir);
  return dir;
}

/**
 * Installs `dependencies` (exact versions) into a fresh private directory and returns it. The
 * directory comes from mkdtemp (mode 0700, unpredictable name), so another user of a shared
 * machine cannot plant a node_modules for the tests to run.
 */
function installTools(label, dependencies) {
  const dir = mkdtempSync(join(tmpdir(), `tankster-ts-standards-${label}-`));
  owned.push(dir);
  writeFileSync(
    join(dir, "package.json"),
    `${JSON.stringify({ name: "tools", private: true, type: "module", dependencies }, null, 2)}\n`,
  );
  const install = run("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund"], {
    cwd: dir,
  });
  if (install.status !== 0) throw new Error(`tool install failed:\n${install.out}`);
  return dir;
}

/** A usable tools directory is one that holds an installed node_modules. */
function isToolsDir(dir) {
  try {
    return statSync(join(dir, "node_modules")).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The shared tools directory for Node and Workers fixtures. TS_STANDARDS_TOOLS is honoured only
 * when it names a directory with node_modules in it; otherwise the pinned tools are installed.
 */
export function toolsDir() {
  const given = process.env.TS_STANDARDS_TOOLS;
  if (given && isToolsDir(given)) return given;
  const dependencies = Object.fromEntries(INSTALLED.map((name) => [name, versions[name]]));
  process.env.TS_STANDARDS_TOOLS = installTools("main", dependencies);
  return process.env.TS_STANDARDS_TOOLS;
}

/** Tools for Astro fixtures: the TypeScript 6 alias beside the native compiler, as the profile says. */
export function astroToolsDir() {
  const verified = readJson(join(std, "versions.json")).verifiedWith;
  return installTools("astro", {
    "@biomejs/biome": versions["@biomejs/biome"],
    "@types/node": versions["@types/node"],
    "@typescript/native": `npm:typescript@${versions.typescript}`,
    "@vitest/coverage-v8": versions["@vitest/coverage-v8"],
    "@astrojs/check": verified["@astrojs/check"],
    astro: verified.astro,
    typescript: `npm:@typescript/typescript6@${versions["@typescript/typescript6"]}`,
    vitest: versions.vitest,
  });
}

/**
 * A scratch project: the named fixture directory, then `extra` files (path -> content or a
 * path to copy from), with node_modules linked to the shared tools and a git repository so
 * Biome's ignore-file handling is exercised.
 */
export function makeProject(name, extra = {}, tools = toolsDir()) {
  const dir = mkdtempSync(join(tmpdir(), `ts-std-${name}-`));
  owned.push(dir);
  if (name) cpSync(join(fixtures, name), dir, { recursive: true });
  for (const [target, source] of Object.entries(extra)) {
    const destination = join(dir, target);
    mkdirSync(dirname(destination), { recursive: true });
    if (typeof source === "string") writeFileSync(destination, source);
    else cpSync(source.copy, destination);
  }
  symlinkSync(join(tools, "node_modules"), join(dir, "node_modules"), "dir");
  writeFileSync(join(dir, ".gitignore"), "node_modules\ncoverage\nreports\n.stryker-tmp\n");
  run("git", ["init", "-q", "-b", "main"], { cwd: dir });
  return dir;
}

export const copy = (file) => ({ copy: join(std, file) });

export function bin(name) {
  return join(toolsDir(), "node_modules", ".bin", name);
}

import { fragment } from "../package-fragment.mjs";

export const profileFragment = fragment;

export const REQUIRED_SCRIPTS = readJson(join(std, "package-scripts.json")).required;

const stub = (name) => readFileSync(join(std, "stubs", name), "utf8");
export const BIOME_STUB = stub("biome.json");
export const TSCONFIG_STUB = stub("tsconfig.node.json");
export const WORKERS_TSCONFIG_STUB = stub("tsconfig.workers.json");
export const ASTRO_TSCONFIG_STUB = stub("tsconfig.astro.json");

/**
 * A Node repository adopted the way README.md says: the managed `*.shared.*` files at the root,
 * thin stubs that extend them, and the scripts from package-scripts.md.
 */
export function makeAdoptedNodeProject(extra = {}) {
  const fragment = profileFragment("node");
  return makeProject("node-repo", {
    "biome.shared.json": copy("biome.shared.json"),
    "tsconfig.shared.json": copy("tsconfig.shared.json"),
    "biome.json": BIOME_STUB,
    "tsconfig.json": TSCONFIG_STUB,
    "vitest.config.ts": copy("vitest.config.example.ts"),
    "stryker.config.json": copy("stryker.config.example.json"),
    "knip.json": copy("knip.json"),
    "package.json": `${JSON.stringify({ name: "adopted", private: true, type: "module", ...fragment }, null, 2)}\n`,
    ...extra,
  });
}

/** A Cloudflare Workers repository adopted the same way: bundler tsconfig and the Workers config. */
export function makeAdoptedWorkerProject(extra = {}) {
  return makeProject("worker-repo", {
    "biome.shared.json": copy("biome.shared.json"),
    "tsconfig.shared.json": copy("tsconfig.shared.json"),
    "tsconfig.bundler.shared.json": copy("tsconfig.bundler.shared.json"),
    "biome.json": BIOME_STUB,
    "tsconfig.json": WORKERS_TSCONFIG_STUB,
    "vitest.config.ts": copy("vitest.config.workers.example.ts"),
    "stryker.config.json": copy("stryker.config.example.json"),
    "knip.json": copy("knip.json"),
    "package.json": packageJson("adopted-worker", "workers"),
    ...extra,
  });
}

/** An Astro repository adopted the same way, on the TypeScript 6 alias. */
export function makeAdoptedAstroProject(extra = {}) {
  return makeProject(
    "astro-repo",
    {
      "biome.shared.json": copy("biome.shared.json"),
      "tsconfig.shared.json": copy("tsconfig.shared.json"),
      "tsconfig.bundler.shared.json": copy("tsconfig.bundler.shared.json"),
      "biome.json": BIOME_STUB,
      "tsconfig.json": ASTRO_TSCONFIG_STUB,
      "vitest.config.ts": copy("vitest.config.example.ts"),
      "package.json": packageJson("adopted-astro", "astro"),
      ...extra,
    },
    astroToolsDir(),
  );
}

function packageJson(name, profile) {
  const body = {
    name,
    private: true,
    type: "module",
    ...profileFragment(profile),
  };
  return `${JSON.stringify(body, null, 2)}\n`;
}
