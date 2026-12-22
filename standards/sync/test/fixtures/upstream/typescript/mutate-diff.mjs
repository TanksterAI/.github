#!/usr/bin/env node
// Diff-scoped mutation testing: runs Stryker only on the files (or lines) a branch changed.
//
//   node standards/typescript/mutate-diff.mjs [--base origin/main] [--lines] [--print] [-- <stryker args>]
//
// The changed set is everything that differs from the merge base with --base: commits on the
// branch, uncommitted edits and new files. A file is mutated only if the `mutate` globs in
// stryker.config.json select it, so that file stays the one place that says what is mutated.
//
//   --base REF   the branch to compare with (default origin/main)
//   --lines      narrow each file to its changed line ranges (file.ts:3-9), for a smaller run
//   --print      print the Stryker --mutate list and stop (prints nothing if nothing changed)
//
// Nothing changed that Stryker mutates: the run is skipped and the script exits 0. With --lines,
// a file whose only change is deleted lines has nothing left to mutate: it is skipped, and the
// script says so. Anything after `--` goes to `stryker run` unchanged. The run is always
// incremental, and runs the Stryker installed in the repository with this Node: it never lets npx
// fetch one. It works from any directory inside the repository.
//
// Stryker reads --mutate as a comma-separated glob list, so each changed file is written as a glob
// that matches only itself: a glob character becomes a one-character class ([slug].ts is written
// [[]slug[]].ts). A name that cannot be written that way is refused (exit 2), never dropped: one
// with a comma, a colon (which starts a line range) or a backslash.
//
// It needs Node's path.matchesGlob, which the latest stable Node has, and stops with a clear
// message where that is missing. The `mutate` globs are matched with that function, not with
// Stryker's own matcher, so keep them to plain `*`, `**` and a leading `!` for exclusions;
// anything fancier may select different files here than in Stryker.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import * as nodePath from 'node:path';
import { join } from 'node:path';

const argv = process.argv.slice(2);
const split = argv.indexOf('--');
const own = split === -1 ? argv : argv.slice(0, split);
const passthrough = split === -1 ? [] : argv.slice(split + 1);

function fail(message) {
  process.stderr.write(`mutate-diff: ${message}\n`);
  process.exit(2);
}

if (typeof nodePath.matchesGlob !== 'function') {
  fail(`this Node (${process.version}) has no path.matchesGlob: use the latest stable Node`);
}
const { matchesGlob } = nodePath;

let base = 'origin/main';
let lines = false;
let printOnly = false;
for (let i = 0; i < own.length; i += 1) {
  const arg = own[i];
  if (arg === '--base') {
    const value = own[i + 1];
    if (!value) fail('--base needs a value');
    if (value.startsWith('-')) fail(`the base ref must not start with "-": ${value}`);
    base = value;
    i += 1;
  } else if (arg === '--lines') {
    lines = true;
  } else if (arg === '--print') {
    printOnly = true;
  } else {
    fail(`unknown option ${arg}`);
  }
}

// Paths are read with -z and matched literally: no quoting of odd names, no pathspec magic.
// biome-ignore lint/style/noMagicNumbers: the size cap for git output, named here so it is read once
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

function git(args) {
  const result = spawnSync('git', ['--literal-pathspecs', ...args], {
    encoding: 'utf8',
    maxBuffer: MAX_OUTPUT_BYTES,
  });
  if (result.error || result.status !== 0) {
    fail(`git ${args.join(' ')} failed: ${(result.stderr || result.error?.message || '').trim()}`);
  }
  return result.stdout;
}
const names = (output) => output.split('\0').filter(Boolean);

const top = spawnSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' });
if (top.status !== 0) fail('not inside a git repository');
process.chdir(top.stdout.trim());

const configFile = 'stryker.config.json';
if (!existsSync(configFile)) fail(`${configFile} not found in the repository root`);
const patterns = JSON.parse(readFileSync(configFile, 'utf8')).mutate;
if (!Array.isArray(patterns) || patterns.length === 0) fail(`${configFile} has no mutate globs`);
const include = patterns.filter((p) => !p.startsWith('!'));
const exclude = patterns.filter((p) => p.startsWith('!')).map((p) => p.slice(1));
const selected = (file) =>
  include.some((p) => matchesGlob(file, p)) && !exclude.some((p) => matchesGlob(file, p));

const mergeBase = git(['merge-base', '--', base, 'HEAD']).trim();

const changed = new Set(
  [
    ...names(
      git(['diff', '--name-only', '--no-renames', '--diff-filter=ACMR', '-z', mergeBase, '--']),
    ),
    ...names(git(['ls-files', '--others', '--exclude-standard', '-z'])),
  ].filter(selected),
);

const commaNames = [...changed].filter((file) => file.includes(','));
if (commaNames.length > 0) {
  fail(`a comma in a file name cannot go in Stryker's --mutate list: ${commaNames.join(', ')}`);
}

// The name as one Stryker --mutate entry that matches exactly that file, or undefined when no such
// entry exists. Stryker turns every backslash into a slash before it matches, so an escape would
// not survive; a one-character class works everywhere. Braces are safe because a comma is refused.
const GLOB_CHARACTERS = /[*?[\]{}()]/g;
function strykerEntry(file) {
  if (file.includes(':') || file.includes('\\')) return undefined;
  return file.replace(GLOB_CHARACTERS, (character) => `[${character}]`);
}
const unrepresentable = [...changed].filter((file) => strykerEntry(file) === undefined);
if (unrepresentable.length > 0) {
  fail(
    `these file names cannot be passed to Stryker's --mutate list (a colon or a backslash): ${unrepresentable.join(', ')}`,
  );
}

function changedRanges(file) {
  const tracked = git(['ls-files', '-z', '--', file]) !== '';
  if (!tracked) return null; // a new file: the whole file
  const ranges = [];
  let deletedOnly = false;
  for (const line of git(['diff', '-U0', '--no-renames', mergeBase, '--', file]).split('\n')) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!hunk) continue;
    const start = Number(hunk[1]);
    const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
    if (count > 0) ranges.push(`${strykerEntry(file)}:${start}-${start + count - 1}`);
    else deletedOnly = true;
  }
  if (ranges.length === 0) {
    // Nothing left to mutate (deleted lines only, or a mode-only change with no hunk): say so,
    // so the file is accounted for rather than silently dropped.
    const reason = deletedOnly
      ? 'only deletions, no changed line to mutate'
      : 'no changed line to mutate (a mode-only change)';
    process.stderr.write(`mutate-diff: skipping ${file}: ${reason}\n`);
  }
  return ranges;
}

const targets = [...changed].sort().flatMap((file) => {
  if (!lines) return [strykerEntry(file)];
  return changedRanges(file) ?? [strykerEntry(file)];
});

if (printOnly) {
  if (targets.length > 0) process.stdout.write(`${targets.join(',')}\n`);
  process.exit(0);
}

if (targets.length === 0) {
  process.stdout.write(`mutate-diff: no changed source files to mutate against ${base}\n`);
  process.exit(0);
}

// Stryker's own Node entry point, run by this Node with no shell: file names and pass-through
// arguments reach Stryker unchanged on every platform, spaces included.
const stryker = join('node_modules', '@stryker-mutator', 'core', 'bin', 'stryker.js');
if (!existsSync(stryker)) {
  fail('Stryker is not installed here: add @stryker-mutator/core and run npm ci');
}

process.stdout.write(`mutate-diff: mutating ${targets.join(', ')}\n`);
const result = spawnSync(
  process.execPath,
  [stryker, 'run', '--incremental', '--mutate', targets.join(','), ...passthrough],
  { stdio: 'inherit' },
);
process.exit(result.status ?? 1);
