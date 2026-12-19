import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { makeRepo, makeTools, TS_PKG } from './helpers.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const ACTION = join(ROOT, '.github/actions/quality/action.yml');
const yml = readFileSync(ACTION, 'utf8');

// Pull the shell bodies out of the composite action and run them, with the
// ${{ ... }} expressions swapped for the real values the runner would supply.
function steps() {
  const out = [];
  const re = /^\s+- name: (.+)\n(?:(?!\s+- name:)[\s\S])*?run: \|\n((?:\s{8,}.*\n?)+)/gm;
  let m;
  while ((m = re.exec(yml))) out.push({ name: m[1], run: m[2].replace(/^ {8}/gm, '') });
  return out;
}
function runStep(step, env, cwd) {
  const body = step.run.replaceAll('${{ github.action_path }}', join(ROOT, '.github/actions/quality'));
  return spawnSync('bash', ['-c', body], { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, ...env } });
}

test('action: composite, lane input defaults to off', () => {
  assert.match(yml, /using:\s*composite/);
  assert.match(yml, /\n  lane:\n(?:\s+.*\n)*?\s+default:\s*"?off"?/);
});

test('action: no step needs a network, a secret, or a new permission', () => {
  assert.doesNotMatch(yml, /secrets\./);
  assert.doesNotMatch(yml, /curl|wget|npm install|npm ci|pip install/);
  assert.doesNotMatch(yml, /uses:/, 'composite runs the script directly, no third-party action');
});

test('action: inputs reach the shell through env, never interpolated into the script', () => {
  const runs = [...yml.matchAll(/run: \|\n((?:\s{8,}.*\n?)+)/g)].map((m) => m[1]).join('\n');
  assert.doesNotMatch(runs, /\$\{\{\s*inputs\./);
});

// Emulates the runner for the two steps: the first writes GITHUB_OUTPUT, the
// second runs only when its `if:` (lane is advisory or enforce) holds.
function runAction(lane, dir, t, extra = {}) {
  const [s1, s2] = steps();
  const outFile = join(mkdtempSync(join(tmpdir(), 'gho-')), 'out');
  writeFileSync(outFile, '');
  const path = `${t.bin}:/usr/bin:/bin:${dirname(process.execPath)}`;
  const first = runStep(s1, { INPUT_LANE: lane, GITHUB_OUTPUT: outFile, PATH: path }, dir);
  const resolved = /^lane=(.*)$/m.exec(readFileSync(outFile, 'utf8'))?.[1];
  let second = null;
  if (resolved === 'advisory' || resolved === 'enforce') {
    second = runStep(s2, { INPUT_LANE: resolved, INPUT_MODE: 'all', INPUT_MUTATION: 'false', INPUT_BASE_REF: '', PATH: path, ...extra }, dir);
  }
  return { first, second, resolved };
}
const npmRuns = (t) => t.calls().filter((c) => c.startsWith('npm run'));

test('action: lane=off (and unknown or empty values) is a no-op that never starts node', () => {
  for (const lane of ['off', 'OFF', '', 'bogus', 'enforse']) {
    const dir = makeRepo({ 'package.json': TS_PKG });
    const t = makeTools(['npm']);
    const r = runAction(lane, dir, t);
    assert.equal(r.first.status, 0, `${lane}: ${r.first.stdout}${r.first.stderr}`);
    assert.equal(r.resolved, 'off');
    assert.equal(r.second, null, 'the check step must not run');
    assert.deepEqual(npmRuns(t), []);
  }
});

test('action: lane=enforce (any case) runs check.mjs and fails the step when a check fails', () => {
  const dir = makeRepo({ 'package.json': TS_PKG });
  const t = makeTools(['npm'], { failOn: { npm: ['run --silent lint'] } });
  const r = runAction('Enforce', dir, t);
  assert.equal(r.second.status, 1, r.second.stdout + r.second.stderr);
});

test('action: lane=enforce passes when everything passes', () => {
  const dir = makeRepo({ 'package.json': TS_PKG });
  const r = runAction('enforce', dir, makeTools(['npm']));
  assert.equal(r.second.status, 0, r.second.stdout + r.second.stderr);
});

test('action: lane=advisory runs everything but never fails', () => {
  const dir = makeRepo({ 'package.json': TS_PKG });
  const t = makeTools(['npm'], { failOn: { npm: ['run --silent lint'] } });
  const r = runAction('advisory', dir, t);
  assert.equal(r.second.status, 0, r.second.stdout + r.second.stderr);
  assert.ok(npmRuns(t).some((c) => c.includes('run --silent lint')));
});

test('action: the check step is gated on the lane, so off never reaches it', () => {
  assert.match(yml, /if:\s*\$\{\{\s*steps\.lane\.outputs\.lane == 'advisory' \|\| steps\.lane\.outputs\.lane == 'enforce'\s*\}\}/);
});

test('action: an unknown mode is a usage error, not a silent default', () => {
  const dir = makeRepo({ 'package.json': TS_PKG });
  const r = runAction('enforce', dir, makeTools(['npm']), { INPUT_MODE: 'everything' });
  assert.equal(r.second.status, 2);
});

test('action reads the script from github.action_path, and that file exists', () => {
  assert.match(yml, /github\.action_path/);
  assert.ok(existsSync(join(ROOT, 'standards/check/check.mjs')));
});
