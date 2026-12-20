#!/usr/bin/env node
// Prints the current per-rule finding counts as JSON: the warn-level Biome rules, every ast-grep
// rule and every dependency-cruiser rule. The shared ratchet script (ratchet.py, one copy for
// every language) compares them with the committed baseline:
//
//   node standards/lint/counts.mjs | python3 standards/lint/ratchet.py --format counts --baseline <file>
//
// Run from the repository root. Exit status: 0 counted, 2 a tool could not run.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const settings = JSON.parse(readFileSync(join(here, 'lint.config.json'), 'utf8'));
class UsageError extends Error {}

const sortedEntries = (counts) => Object.entries(counts).sort(([a], [b]) => a.localeCompare(b));

/** Compares counts with a baseline: what rose (new rules count from zero) and what fell. */
export const compare = (baseline, counts) => {
  const keys = [...new Set([...Object.keys(baseline), ...Object.keys(counts)])].sort();
  const rows = keys.map((key) => ({ key, was: baseline[key] ?? 0, now: counts[key] ?? 0 }));
  return {
    raised: rows.filter((row) => row.now > row.was),
    lowered: rows.filter((row) => row.now < row.was),
  };
};

const tally = (keys) =>
  keys.reduce((counts, key) => ({ ...counts, [key]: (counts[key] ?? 0) + 1 }), {});

const tool = (name, args, cwd) => {
  const result = spawnSync(join(cwd, 'node_modules', '.bin', name), args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
  if (result.error || result.status === null) {
    throw new UsageError(`could not run ${name}: ${result.error?.message ?? 'killed'}`);
  }
  return result;
};

const lines = (text) => text.split('\n').filter(Boolean);

const astGrep = (cwd) => {
  const globs = settings.ignore.flatMap((glob) => ['--globs', `!${glob}`]);
  const result = tool(
    'ast-grep',
    ['scan', '-c', join(here, 'ast-grep', 'sgconfig.yml'), '--json=stream', ...globs, '.'],
    cwd,
  );
  // Exit 0 is a clean run and 1 is a run with findings. Anything else, or 1 with no output, means
  // the rules did not run: counting that as zero would let a broken rule file pass the ratchet.
  if (![0, 1].includes(result.status) || (result.status === 1 && !result.stdout)) {
    throw new UsageError(`ast-grep did not run its rules (exit ${result.status}): ${result.stderr.trim()}`);
  }
  return tally(lines(result.stdout).map((line) => `ast-grep/${JSON.parse(line).ruleId}`));
};

const biome = (cwd) => {
  const result = tool('biome', ['lint', '--reporter=json', '--max-diagnostics=none', '.'], cwd);
  const report = JSON.parse(result.stdout);
  return tally(
    report.diagnostics
      .filter((diagnostic) => diagnostic.severity === 'warning')
      .map((diagnostic) => `biome/${diagnostic.category}`),
  );
};

const depcruise = (cwd) => {
  const result = tool(
    'depcruise',
    ['.', '--config', '.dependency-cruiser.mjs', '--output-type', 'json'],
    cwd,
  );
  const report = JSON.parse(result.stdout);
  return tally(report.summary.violations.map((violation) => `depcruise/${violation.rule.name}`));
};

const measure = (cwd) => {
  const merged = [astGrep, biome, depcruise].reduce((all, run) => ({ ...all, ...run(cwd) }), {});
  return Object.fromEntries(sortedEntries(merged));
};

export const main = (cwd = process.cwd()) => {
  process.stdout.write(`${JSON.stringify(measure(cwd), null, 2)}\n`);
  return 0;
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.exit(main());
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    // A shell pipe reports only its last command, so also hand the ratchet something it rejects.
    process.stdout.write('counting failed\n');
    process.stderr.write(`${error.message}\n`);
    process.exit(2);
  }
}
