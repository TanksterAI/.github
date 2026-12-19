#!/usr/bin/env node
// Diff-scoped mutation testing: runs Stryker only on the files (or lines) a branch changed.
//
//   node .tankster/mutate-diff.mjs [--base origin/main] [--lines] [--print] [-- <stryker args>]
//
// The changed set is everything that differs from the merge base with --base: commits on the
// branch, uncommitted edits and new files. A file is mutated only if the `mutate` globs in
// stryker.config.json select it, so that file stays the one place that says what is mutated.
//
//   --base REF   the branch to compare with (default origin/main)
//   --lines      narrow each file to its changed line ranges (file.ts:3-9), for a smaller run
//   --print      print the Stryker --mutate list and stop (prints nothing if nothing changed)
//
// Nothing changed that Stryker mutates: the run is skipped and the script exits 0.
// Anything after `--` goes to `stryker run` unchanged. The run is always incremental.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { matchesGlob } from "node:path";

const argv = process.argv.slice(2);
const split = argv.indexOf("--");
const own = split === -1 ? argv : argv.slice(0, split);
const passthrough = split === -1 ? [] : argv.slice(split + 1);

let base = "origin/main";
let lines = false;
let printOnly = false;
for (let i = 0; i < own.length; i += 1) {
  const arg = own[i];
  if (arg === "--base") {
    const value = own[i + 1];
    if (!value) fail("--base needs a value");
    base = value;
    i += 1;
  } else if (arg === "--lines") {
    lines = true;
  } else if (arg === "--print") {
    printOnly = true;
  } else {
    fail(`unknown option ${arg}`);
  }
}

function fail(message) {
  process.stderr.write(`mutate-diff: ${message}\n`);
  process.exit(2);
}

function git(args) {
  const result = spawnSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) {
    fail(`git ${args.join(" ")} failed: ${(result.stderr || "").trim()}`);
  }
  return result.stdout;
}

const configFile = "stryker.config.json";
if (!existsSync(configFile)) fail(`${configFile} not found: run this from the repository root`);
const patterns = JSON.parse(readFileSync(configFile, "utf8")).mutate;
if (!Array.isArray(patterns) || patterns.length === 0) fail(`${configFile} has no mutate globs`);
const include = patterns.filter((p) => !p.startsWith("!"));
const exclude = patterns.filter((p) => p.startsWith("!")).map((p) => p.slice(1));
const selected = (file) =>
  include.some((p) => matchesGlob(file, p)) && !exclude.some((p) => matchesGlob(file, p));

const mergeBase = git(["merge-base", base, "HEAD"]).trim();

const changed = new Set(
  git(["diff", "--name-only", "--diff-filter=d", mergeBase, "--"])
    .split("\n")
    .concat(git(["ls-files", "--others", "--exclude-standard"]).split("\n"))
    .filter(Boolean)
    .filter(selected),
);

function changedRanges(file) {
  const tracked = git(["ls-files", "--", file]).trim() !== "";
  if (!tracked) return null; // a new file: the whole file
  const ranges = [];
  for (const line of git(["diff", "-U0", mergeBase, "--", file]).split("\n")) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!hunk) continue;
    const start = Number(hunk[1]);
    const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
    if (count > 0) ranges.push(`${file}:${start}-${start + count - 1}`);
  }
  return ranges;
}

const targets = [...changed].sort().flatMap((file) => {
  if (!lines) return [file];
  return changedRanges(file) ?? [file];
});

if (printOnly) {
  if (targets.length > 0) process.stdout.write(`${targets.join(",")}\n`);
  process.exit(0);
}

if (targets.length === 0) {
  process.stdout.write(`mutate-diff: no changed source files to mutate against ${base}\n`);
  process.exit(0);
}

process.stdout.write(`mutate-diff: mutating ${targets.join(", ")}\n`);
const stryker = spawnSync(
  "npx",
  ["stryker", "run", "--incremental", "--mutate", targets.join(","), ...passthrough],
  { stdio: "inherit" },
);
process.exit(stryker.status ?? 1);
