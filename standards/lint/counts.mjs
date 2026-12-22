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

/** Room for a full report from a large repository. */
const MAX_REPORT_BYTES = 268_435_456;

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
  Object.fromEntries(
    Object.entries(Object.groupBy(keys, (key) => key)).map(([key, same]) => [key, same.length]),
  );

// biome-ignore lint/complexity/useMaxParams: a tool, its arguments and where it runs, as spawn takes them
const tool = (name, args, cwd) => {
  const result = spawnSync(join(cwd, 'node_modules', '.bin', name), args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: MAX_REPORT_BYTES,
  });
  if (result.error || result.status === null) {
    throw new UsageError(`could not run ${name}: ${result.error?.message ?? 'killed'}`);
  }
  return result;
};

const lines = (text) => text.split('\n').filter(Boolean);

/** A tool that printed no readable report did not run; that is never a count of zero. */
const report = (name, result) => {
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new UsageError(
      `${name} printed no report (exit ${result.status}): ${result.stderr.trim()}`,
    );
  }
};

const astGrep = (cwd) => {
  // The list names a root file without a slash; ast-grep would leave that name alone in every folder.
  const globs = settings.ignore.flatMap((glob) => [
    '--globs',
    `!${glob.includes('/') ? glob : `/${glob}`}`,
  ]);
  const result = tool(
    'ast-grep',
    [
      'scan',
      '-c',
      join(here, 'ast-grep', 'typescript', 'sgconfig.yml'),
      '--json=stream',
      ...globs,
      '.',
    ],
    cwd,
  );
  // Exit 0 is a clean run and 1 is a run with findings. Anything else, or 1 with no output, means
  // the rules did not run: counting that as zero would let a broken rule file pass the ratchet.
  if (![0, 1].includes(result.status) || (result.status === 1 && !result.stdout)) {
    throw new UsageError(
      `ast-grep did not run its rules (exit ${result.status}): ${result.stderr.trim()}`,
    );
  }
  return tally(lines(result.stdout).map((line) => `ast-grep/${JSON.parse(line).ruleId}`));
};

const biome = (cwd) => {
  const result = tool('biome', ['lint', '--reporter=json', '--max-diagnostics=none', '.'], cwd);
  const { diagnostics } = report('biome', result);
  // A file with a syntax error has no findings of its own, so counting on would lower the baseline.
  const unread = diagnostics.find(
    ({ severity, category }) => severity === 'error' && !/^(?:lint|suppressions)\//.test(category),
  );
  if (unread) {
    throw new UsageError(`biome could not read ${unread.location?.path} (${unread.category})`);
  }
  return tally(
    diagnostics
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
  return tally(
    report('depcruise', result).summary.violations.map(
      (violation) => `depcruise/${violation.rule.name}`,
    ),
  );
};

const measure = (cwd) => {
  // Each collector prefixes its own keys, so none can overwrite another's.
  const merged = Object.fromEntries(
    [astGrep, biome, depcruise].flatMap((run) => Object.entries(run(cwd))),
  );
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
