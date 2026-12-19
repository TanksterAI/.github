import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { makeRepo, makeTools, run, TS_PKG, CHECK } from './helpers.mjs';

const SECRET = 'sk-live-DO-NOT-PRINT-9f8e7d';

test('never echoes environment variables, in any mode, on pass or fail', () => {
  for (const args of [[], ['--fast'], ['--full'], ['--json'], ['--preflight'], ['--size-alarm'], ['--mutation']]) {
    const dir = makeRepo({ 'package.json': TS_PKG });
    const t = makeTools(['npm'], { failOn: { npm: ['lint'] } });
    const r = run(dir, args, { bin: t.bin, env: { MY_API_TOKEN: SECRET, GITHUB_TOKEN: SECRET, DATABASE_URL: `postgres://u:${SECRET}@h/db`, HOME: dir } });
    assert.ok(!r.all.includes(SECRET), `leaked with ${args.join(' ')}`);
    assert.ok(!r.all.includes(dir + '/.ssh'), 'no env dump');
  }
});

test('secrets are not handed to the commands it runs', () => {
  const dir = makeRepo({ 'package.json': TS_PKG });
  const t = makeTools([]);
  const out = join(t.bin, 'env.out');
  writeFileSync(join(t.bin, 'npm'), `#!/bin/sh\nenv > "${out}"\nexit 0\n`);
  chmodSync(join(t.bin, 'npm'), 0o755);
  run(dir, [], { bin: t.bin, env: { MY_API_TOKEN: SECRET, NODE_AUTH_TOKEN: SECRET, OTHER: 'visible-only-if-passed', 'npm_config_//registry.npmjs.org/:_authToken': SECRET } });
  const seen = readFileSync(out, 'utf8');
  assert.ok(!seen.includes(SECRET), 'secret reached the child');
  assert.ok(!seen.includes('visible-only-if-passed'), 'unlisted variable reached the child');
  assert.match(seen, /^PATH=/m);
});

test('CHECK_PASS_ENV passes named, non-secret-looking variables through', () => {
  const dir = makeRepo({ 'package.json': TS_PKG });
  const t = makeTools([]);
  const out = join(t.bin, 'env.out');
  writeFileSync(join(t.bin, 'npm'), `#!/bin/sh\nenv > "${out}"\nexit 0\n`);
  chmodSync(join(t.bin, 'npm'), 0o755);
  run(dir, [], { bin: t.bin, env: { CHECK_PASS_ENV: 'MY_FLAG,MY_API_TOKEN', MY_FLAG: 'on', MY_API_TOKEN: SECRET } });
  const seen = readFileSync(out, 'utf8');
  assert.match(seen, /^MY_FLAG=on$/m);
  assert.ok(!seen.includes(SECRET), 'secret-looking names are refused even when listed');
});

test('works with no network: the script has no network imports and no fetch', () => {
  const src = readFileSync(CHECK, 'utf8');
  assert.doesNotMatch(src, /node:https?['"]|node:net['"]|node:dns['"]|\bfetch\(|XMLHttpRequest|WebSocket/);
  assert.doesNotMatch(src, /import\s+[^;]*from\s+['"](?!node:)/, 'zero dependencies: only node: imports');
});

test('the script never prints process.env wholesale', () => {
  const src = readFileSync(CHECK, 'utf8');
  assert.doesNotMatch(src, /console\.\w+\([^)]*process\.env\b(?!\.)/);
  assert.doesNotMatch(src, /JSON\.stringify\(process\.env/);
});

test('--help works and exits 0', () => {
  const r = run(makeRepo({}), ['--help']);
  assert.equal(r.code, 0);
  assert.match(r.out, /--fast/);
});
