#!/usr/bin/env node
// Builds a new repository's initial tree for one language from the template parts:
//
//   node standards/template/assemble.mjs --lang node|python|rust [--profile <type>] --out <empty dir>
//
// It writes the template-only files (layout.json), for a Node repo the package.json the
// TypeScript baseline defines for the chosen repo type (node, workers or astro; node by
// default), then runs the standards sync into the same directory, so the result already
// carries .github/standards.lock and starts in sync. The owner turns the result into the GitHub template repository (see README).
// Zero dependencies; refuses a directory that already has files in it.
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { apply, loadStandards, plan, profileNames, standardsSource } from "../sync/sync.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const standards = resolve(here, "..");

function arg(name) {
  const i = process.argv.indexOf(name);
  return i === -1 ? null : process.argv[i + 1] ?? null;
}

// Once the output directory is being filled, any failure empties it again: it was empty (or absent) when
// we started, and a half-built tree would make the retry refuse with "is not empty".
let cleanup = null;
const fail = (msg) => {
  if (cleanup) {
    try {
      cleanup();
    } catch {
      // the message below still says what went wrong
    }
  }
  process.stderr.write(`assemble: ${msg}\n`);
  process.exit(2);
};

const lang = arg("--lang");
const out = arg("--out");
if (!["node", "python", "rust"].includes(lang)) fail("--lang must be one of node, python, rust");
if (!out) fail("--out <directory> is required");
const requested = arg("--profile");
let manifest;
try {
  ({ manifest } = loadStandards(standards));
} catch (e) {
  fail(e.message);
}
const known = profileNames(manifest, lang);
if (requested !== null && !known.includes(requested)) fail(`--profile ${JSON.stringify(requested)} is not a profile of ${lang}${known.length ? ` (${known.join(", ")})` : ""}`);
const profile = requested ?? known[0] ?? null;
const fragmentScript = join(standards, "typescript", "package-fragment.mjs");
if (lang === "node" && !existsSync(fragmentScript)) fail("standards/typescript/package-fragment.mjs is missing from the standards checkout; it ships with the TypeScript baseline. Nothing was written.");
const outDir = resolve(out);
// Everything from here on runs inside one try: any failure, not only the ones foreseen below, becomes a plain
// message and empties what was written.
let outReal;
let changed;
try {
  if (existsSync(outDir) && readdirSync(outDir).length > 0) fail(`${outDir} is not empty`);
  const outExisted = existsSync(outDir);
  mkdirSync(outDir, { recursive: true });
  outReal = realpathSync(outDir);
  cleanup = () => {
    if (outExisted) for (const name of readdirSync(outReal)) rmSync(join(outReal, name), { recursive: true, force: true });
    else rmSync(outReal, { recursive: true, force: true });
  };

  const layout = JSON.parse(readFileSync(join(here, "layout.json"), "utf8"));
  for (const f of layout.files) {
    if (f.languages !== "all" && !f.languages.includes(lang)) continue;
    if (f.profiles !== undefined) {
      const unknown = f.profiles.filter((name) => !known.includes(name));
      if (unknown.length) fail(`layout entry ${f.to}: unknown profile ${unknown.join(", ")}`);
      if (!f.profiles.includes(profile)) continue;
    }
    const to = resolve(outReal, f.to);
    let from;
    if (f.root === undefined) from = resolve(here, f.from);
    else {
      try {
        from = standardsSource(standards, f.root, f.from, `layout entry ${f.to}`);
      } catch (e) {
        fail(e.message);
      }
      if (lstatSync(from, { throwIfNoEntry: false })?.isFile() !== true) fail(`layout entry ${f.to}: ${f.from} is missing from the standards checkout or is not a regular file`);
    }
    if (!to.startsWith(outReal + sep) || !(f.root === undefined ? from.startsWith(here + sep) : true)) fail(`bad layout entry ${f.to}`);
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(from, to);
  }

  // A Node repo's package.json is the baseline's own fragment for the repo type: its scripts and exact-pinned
  // dev dependencies are written in the TypeScript standards and only read here.
  if (lang === "node") {
    try {
      const { fragment } = await import(pathToFileURL(fragmentScript).href);
      // What the repo type itself is built on (Astro, say) is not one of the baseline's tools, so the fragment leaves
      // it to the repository; the baseline still says which versions it was proven beside.
      const { verifiedWith } = JSON.parse(readFileSync(join(standards, "typescript", "versions.json"), "utf8"));
      const dependencies = Object.fromEntries((layout.dependencies?.[profile] ?? []).map((name) => {
        if (!verifiedWith?.[name]) throw new Error(`no version of ${name} in the verifiedWith list of versions.json`);
        return [name, verifiedWith[name]];
      }));
      // The profile's own runtime dependencies stay beside what the repo type is built on.
      const own = fragment(profile);
      const pkg = { private: true, type: "module", ...own, dependencies: { ...own.dependencies, ...dependencies } };
      writeFileSync(join(outReal, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);
    } catch (e) {
      fail(`standards/typescript/package-fragment.mjs could not build the package.json for profile ${JSON.stringify(profile)}: ${e.message}`);
    }
  }

  const p = plan({ standardsDir: standards, targetDir: outReal, langs: [lang], profile });
  const blocked = p.files.filter((f) => f.state === "blocked");
  if (blocked.length) fail(`the sync would refuse ${blocked.map((f) => `${f.path} (${f.detail})`).join("; ")}`);
  changed = apply(p);
  // The seeded tables name a placeholder package, which fails the import contracts until it is the real one.
  if (lang === "python") {
    const file = join(outReal, "pyproject.toml");
    writeFileSync(file, readFileSync(file, "utf8").replaceAll("your_package", "template_python"));
  }
} catch (e) {
  fail(e.message);
}
process.stdout.write(`assembled ${lang} template in ${outReal}\n  synced: ${changed.join(", ")}\n`);
