#!/usr/bin/env node
// Builds a new repository's initial tree for one language from the template parts:
//
//   node standards/template/assemble.mjs --lang node|python|rust --out <empty dir>
//
// It writes the template-only files (layout.json), then runs the standards sync into
// the same directory, so the result already carries .github/standards.lock and starts
// in sync. The owner turns the result into the GitHub template repository (see README).
// Zero dependencies; refuses a directory that already has files in it.
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { apply, plan } from "../sync/sync.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const standards = resolve(here, "..");

function arg(name) {
  const i = process.argv.indexOf(name);
  return i === -1 ? null : process.argv[i + 1] ?? null;
}

const fail = (msg) => {
  process.stderr.write(`assemble: ${msg}\n`);
  process.exit(2);
};

const lang = arg("--lang");
const out = arg("--out");
if (!["node", "python", "rust"].includes(lang)) fail("--lang must be one of node, python, rust");
if (!out) fail("--out <directory> is required");
const outDir = resolve(out);
if (existsSync(outDir) && readdirSync(outDir).length > 0) fail(`${outDir} is not empty`);
mkdirSync(outDir, { recursive: true });
const outReal = realpathSync(outDir);

const layout = JSON.parse(readFileSync(join(here, "layout.json"), "utf8"));
for (const f of layout.files) {
  if (f.languages !== "all" && !f.languages.includes(lang)) continue;
  const to = resolve(outReal, f.to);
  const from = resolve(here, f.from);
  if (!to.startsWith(outReal + sep) || !from.startsWith(here + sep)) fail(`bad layout entry ${f.to}`);
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to);
}

const p = plan({ standardsDir: standards, targetDir: outReal, langs: [lang] });
const changed = apply(p);
process.stdout.write(`assembled ${lang} template in ${outReal}\n  synced: ${changed.join(", ")}\n`);
