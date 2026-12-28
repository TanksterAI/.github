import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { makeRepo, makeTools, tempDir, TS_PKG, TS_FULL } from './helpers.mjs';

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
  return spawnSync('bash', ['-c', step.run], { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, ACTION_PATH: join(ROOT, '.github/actions/quality'), ...env } });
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

test('action: nothing is interpolated into a run block: inputs and the action path reach the shell through env', () => {
  const runs = [...yml.matchAll(/run: \|\n((?:\s{8,}.*\n?)+)/g)].map((m) => m[1]).join('\n');
  assert.doesNotMatch(runs, /\$\{\{/);
  assert.match(yml, /ACTION_PATH:\s*\$\{\{\s*github\.action_path\s*\}\}/);
});

test('action: an unknown lane is not echoed raw into a workflow command', () => {
  const dir = makeRepo({ 'package.json': TS_PKG });
  const evil = 'x\n::error::injected\n::set-output name=a::b';
  const r = runAction(evil, dir, makeTools(['npm']));
  assert.equal(r.resolved, 'off');
  assert.doesNotMatch(r.first.stdout, /^::error::injected/m);
  assert.doesNotMatch(r.first.stdout, /::set-output/);
  const warn = r.first.stdout.split('\n').find((l) => l.startsWith('::warning'));
  assert.ok(warn && warn.length < 120, warn);
});

test('action: an unknown mode is not echoed raw either', () => {
  const dir = makeRepo({ 'package.json': TS_PKG });
  const r = runAction('enforce', dir, makeTools(['npm']), { INPUT_MODE: 'a\n::error::injected' });
  assert.equal(r.second.status, 2);
  assert.doesNotMatch(r.second.stdout, /^::error::injected/m);
});

test('action: enforce passes --enforce to the script, advisory passes --advisory, and a missing base fails only the enforce lane', () => {
  const mk = () => makeRepo({ 'package.json': TS_PKG });
  const t = makeTools(['npm']);
  const enforce = runAction('enforce', mk(), t, { GITHUB_BASE_REF: 'nope' });
  assert.equal(enforce.second.status, 2, enforce.second.stdout + enforce.second.stderr);
  const advisory = runAction('advisory', mk(), t, { GITHUB_BASE_REF: 'nope' });
  assert.equal(advisory.second.status, 0, advisory.second.stdout + advisory.second.stderr);
});

test('action: the usage rules are written where a caller reads them: pull_request only, remote and pinned, ruleset makes it mandatory', () => {
  assert.match(yml, /pull_request_target/);
  assert.match(yml, /remotely, pinned to a ref/);
  assert.match(yml, /required-workflow ruleset/);
});

// Emulates the runner for the two steps: the first writes GITHUB_OUTPUT, the
// second runs only when its `if:` (lane is advisory or enforce) holds.
function runAction(lane, dir, t, extra = {}) {
  const [s1, s2] = steps();
  const outFile = join(tempDir('gho-'), 'out');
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
  const dir = makeRepo({ 'package.json': TS_FULL });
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

test('action: `only` runs just that step, and a repository with no UI passes the enforce lane', (t) => {
  const dir = makeRepo({ 'package.json': TS_PKG });
  const tools = makeTools(['npm']);
  const r = runAction('enforce', dir, tools, { INPUT_ONLY: 'obfuscation' });
  assert.equal(r.second.status, 0, r.second.stdout + r.second.stderr);
  assert.deepEqual(npmRuns(tools), []);
});

// indexOf answers -1 for a missing marker, which sorts before everything.
const inOrder = (text, first, second) => {
  const [a, b] = [text.indexOf(first), text.indexOf(second)];
  assert.ok(a >= 0 && b >= 0 && a < b, `expected "${first}" and then "${second}"`);
};

test('node-ci and the shipped-ui workflow run the step enforced, with the history it compares with', () => {
  for (const file of ['node-ci.yml', 'shipped-ui.yml']) {
    const text = readFileSync(join(ROOT, '.github/workflows', file), 'utf8');
    assert.match(text, /fetch-depth: 0/, file);
    assert.match(text, /actions\/quality@v1\n\s+with:\n\s+lane: enforce\n\s+only: obfuscation/, file);
  }
  const ci = readFileSync(join(ROOT, '.github/workflows/node-ci.yml'), 'utf8');
  assert.match(ci, /built: \$\{\{ inputs\.build != '' \}\}/);
  inOrder(ci, 'Upload build artifact', 'Shipped UI is obfuscated');
});

test('shipped-ui forwards a pnpm version, and maps the registry token before it installs', () => {
  const yml = readFileSync(join(ROOT, '.github/workflows/shipped-ui.yml'), 'utf8');
  assert.match(yml, /pnpm-version:[\s\S]*version: \$\{\{ inputs\.pnpm-version \}\}/);
  assert.match(yml, /NPM_TOKEN: \$\{\{ secrets\.npm-token \}\}/);
  inOrder(yml, '//npm.pkg.github.com/:_authToken', 'pnpm install');
});

test("shipped-ui provides the project's own Yarn before it installs, and leaves pnpm alone", () => {
  const yml = readFileSync(join(ROOT, '.github/workflows/shipped-ui.yml'), 'utf8');
  assert.match(yml, /if: hashFiles\('yarn\.lock'\) != ''\n[\s\S]*?corepack@\d+\.\d+\.\d+\n\s*corepack enable yarn\n[\s\S]*name: Install dependencies/);
});

test('shipped-ui leaves no token mapping behind after the install, and the token is never written', () => {
  const yml = readFileSync(join(ROOT, '.github/workflows/shipped-ui.yml'), 'utf8');
  const block = /name: Install dependencies[\s\S]*?run: \|\n([\s\S]*?)\n\n {6}- uses:/.exec(yml)[1].replace(/^ {10}/gm, '');
  for (const before of [null, 'fund=false']) {
    const home = tempDir('home-');
    const seen = join(home, 'seen');
    if (before !== null) writeFileSync(join(home, '.npmrc'), before);
    const bin = tempDir('bin-');
    writeFileSync(join(bin, 'npm'), `#!/bin/sh\ncat "$HOME/.npmrc" > "${seen}"\n`, { mode: 0o755 });
    const r = spawnSync('bash', ['-c', block], { cwd: tempDir('repo-'), env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, NODE_AUTH_TOKEN: 'sentinel' }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(readFileSync(seen, 'utf8'), /^\/\/npm\.pkg\.github\.com\/:_authToken=\$\{NODE_AUTH_TOKEN\}$/m);
    const left = existsSync(join(home, '.npmrc')) ? readFileSync(join(home, '.npmrc'), 'utf8') : null;
    assert.equal(left, before);
  }
});

test('the action names the commit under review from the CI context, which no earlier step can set', () => {
  const yml = readFileSync(join(ROOT, '.github/actions/quality/action.yml'), 'utf8');
  assert.match(yml, /CHECK_COMMIT: \$\{\{ github\.sha \}\}/);
  assert.match(yml, /CHECK_BASE: \$\{\{ github\.event\.merge_group\.base_sha \}\}/);
});
