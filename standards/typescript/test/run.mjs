// Runs every test in this directory. Installs the pinned tools into a temporary directory
// once (never into the repository), then runs the test files one after another.
//
//   node standards/typescript/test/run.mjs [file.test.mjs ...]

import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { toolsDir } from './helpers.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const requested = process.argv.slice(2);
const files = (
  requested.length ? requested : readdirSync(here).filter((n) => n.endsWith('.test.mjs'))
)
  .sort()
  .map((name) => join(here, name.endsWith('.mjs') ? name : `${name}.test.mjs`));

process.env.TS_STANDARDS_TOOLS = toolsDir();
const result = spawnSync(
  process.execPath,
  ['--test', '--test-concurrency=1', '--test-timeout=900000', ...files],
  { stdio: 'inherit', env: process.env },
);
process.exit(result.status ?? 1);
