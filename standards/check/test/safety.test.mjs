import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { makeRepo, makeTools, run, TS_PKG, CHECK } from './helpers.mjs';

const check = await import(CHECK);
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

test('enforced, a UV_ variable that CHECK_PASS_ENV names and --enforce drops is said so, without its value', () => {
  const dir = makeRepo({ 'package.json': TS_PKG });
  const env = { CHECK_PASS_ENV: 'UV_HTTP_RETRIES', UV_HTTP_RETRIES: 'retries-value' };
  const note = /CHECK_PASS_ENV names UV_HTTP_RETRIES, which --enforce does not pass/;
  const hard = run(dir, ['--enforce', '--base', 'main'], { bin: makeTools(['npm']).bin, env });
  assert.match(hard.all, note);
  assert.doesNotMatch(hard.all, /retries-value/);
  assert.doesNotMatch(run(dir, ['--base', 'main'], { bin: makeTools(['npm']).bin, env }).all, note);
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

// ---- the environment filter

const envOf = (extra, listed = '') => {
  const dir = makeRepo({ 'package.json': TS_PKG });
  const t = makeTools([]);
  const out = join(t.bin, 'env.out');
  writeFileSync(join(t.bin, 'npm'), `#!/bin/sh\nenv > "${out}"\nexit 0\n`);
  chmodSync(join(t.bin, 'npm'), 0o755);
  run(dir, [], { bin: t.bin, env: { ...(listed ? { CHECK_PASS_ENV: listed } : {}), ...extra } });
  return readFileSync(out, 'utf8');
};

test('KEY in a name keeps the variable out, even when it is listed in CHECK_PASS_ENV', () => {
  const seen = envOf({ CUSTOM_API_KEY: SECRET, AWS_SECRET_ACCESS_KEY: SECRET, SIGNING_KEY: SECRET }, 'CUSTOM_API_KEY,AWS_SECRET_ACCESS_KEY,SIGNING_KEY');
  assert.ok(!seen.includes(SECRET));
});

test('childEnv: a name that only matches on KEY is refused (unit)', () => {
  const e = check.childEnv({ PATH: '/bin', CUSTOM_API_KEY: 'v', CHECK_PASS_ENV: 'CUSTOM_API_KEY' });
  assert.ok(!('CUSTOM_API_KEY' in e));
  assert.equal(e.PATH, '/bin');
});

test('a value that is a URL with credentials is dropped, whatever the variable is called', () => {
  const seen = envOf({ NPM_CONFIG_REGISTRY: `https://user:${SECRET}@registry.example/`, CARGO_REGISTRY_INDEX: `https://${SECRET}@host/x`, MY_FLAG: 'plain' }, 'MY_FLAG');
  assert.ok(!seen.includes(SECRET));
  assert.doesNotMatch(seen, /^NPM_CONFIG_REGISTRY=/m);
  assert.match(seen, /^MY_FLAG=plain$/m);
});

test('a URL without credentials is still passed', () => {
  assert.match(envOf({ NPM_CONFIG_REGISTRY: 'https://registry.example/' }), /^NPM_CONFIG_REGISTRY=https:\/\/registry\.example\/$/m);
});

test('NODE_OPTIONS is never passed, even when listed; other unlisted NODE_* are not passed either; NODE_ENV is', () => {
  const seen = envOf({ NODE_OPTIONS: '--no-warnings', NODE_PATH: '/tmp/x', NODE_ENV: 'test' }, 'NODE_OPTIONS');
  assert.doesNotMatch(seen, /NODE_OPTIONS|NODE_PATH/);
  assert.match(seen, /^NODE_ENV=test$/m);
});

test('PYTHONSTARTUP is never passed', () => {
  assert.doesNotMatch(envOf({ PYTHONSTARTUP: '/tmp/s.py' }, 'PYTHONSTARTUP'), /PYTHONSTARTUP/);
});

test('HOME is the one personal path kept, and the source says why', () => {
  assert.match(readFileSync(CHECK, 'utf8'), /HOME stays:[^\n]*\n(?:\/\/[^\n]*\n)*const ENV_EXACT/);
});
