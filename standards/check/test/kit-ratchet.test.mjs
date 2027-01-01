// The Python kit may not get looser in this repository without a reason added for exactly that loosening.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { git, makeRepo, write } from './helpers.mjs';

const SCRIPT = fileURLToPath(new URL('../../python/kit-ratchet.mjs', import.meta.url));
const FILES = ['pyproject.repo.toml', 'pyproject.fragment.toml', 'ruff-ratchet.pyproject.toml', 'ruff.toml', 'ruff-ratchet.toml'];
const FRAGMENT = 'standards/python/pyproject.fragment.toml';
const RECORD = 'standards/python/loosenings.json';
const KIT = Object.fromEntries(
  FILES.map((f) => [`standards/python/${f}`, readFileSync(new URL(`../../python/${f}`, import.meta.url), 'utf8')]),
);

const commit = (dir) => {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'change', '--allow-empty');
};
const repo = (more = {}) => {
  const dir = makeRepo({ ...KIT, [RECORD]: '[]\n', ...more });
  git(dir, 'checkout', '-q', '-b', 'feature');
  return dir;
};
const edit = (dir, file, from, to) => {
  const text = readFileSync(join(dir, file), 'utf8');
  assert.ok(text.includes(from), `not in the file: ${from}`);
  write(dir, file, text.replace(from, to));
};
const ratchet = (dir) => {
  commit(dir);
  const r = spawnSync(process.execPath, [SCRIPT, 'main'], { cwd: dir, encoding: 'utf8' });
  const at = r.stdout.indexOf('[\n');
  return { code: r.status, out: r.stdout + r.stderr, asked: at === -1 ? [] : JSON.parse(r.stdout.slice(at)) };
};
const because = (entries) => `${JSON.stringify(entries.map((e) => ({ ...e, reason: 'agreed' })))}\n`;
const raise = (dir, to = 11) => edit(dir, FRAGMENT, 'max-complexity = 10', `max-complexity = ${to}`);

test('an unchanged or tighter kit passes', () => {
  const dir = repo();
  write(dir, 'note.md', 'words\n');
  assert.equal(ratchet(dir).code, 0);
  edit(dir, FRAGMENT, 'max-complexity = 10', 'max-complexity = 9');
  const r = ratchet(dir);
  assert.equal(r.code, 0, r.out);
});

test('a looser kit is refused, in either layout, until the change records why', () => {
  const dir = repo();
  raise(dir);
  edit(dir, 'standards/python/ruff.toml', '"T20", ', '');
  const r = ratchet(dir);
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(
    r.asked.map((e) => e.loosening),
    [
      'pyproject: ruff max-complexity rose from 10 to 11',
      'ruff.toml: ruff no longer selects T20',
      'ruff.toml: ruff-ratchet.toml no longer selects T20',
    ],
  );
  write(dir, RECORD, `${JSON.stringify(r.asked)}\n`);
  assert.equal(ratchet(dir).code, 1, 'an empty reason says nothing');
  write(dir, RECORD, because(r.asked.slice(0, 1)));
  assert.deepEqual(ratchet(dir).asked, r.asked.slice(1));
  write(dir, RECORD, because(r.asked));
  const passed = ratchet(dir);
  assert.equal(passed.code, 0, passed.out);
});

test('a recorded reason covers only the content it was written for', () => {
  const dir = repo();
  edit(dir, FRAGMENT, 'preview = true', 'preview = false');
  const { asked } = ratchet(dir);
  write(dir, RECORD, because(asked));
  assert.equal(ratchet(dir).code, 0);
  // The same row, "preview changed", must not carry a later edit of the kit.
  edit(dir, FRAGMENT, 'preview = false', 'preview = "later"');
  assert.equal(ratchet(dir).code, 1);
});

test('a reason already at the base covers nothing, even for the same loosening of the same content', () => {
  const dir = repo();
  raise(dir);
  const { asked } = ratchet(dir);
  const old = repo({ [RECORD]: because(asked) });
  raise(old);
  const r = ratchet(old);
  assert.equal(r.code, 1, r.out);
});

test('removing a kit file is a loosening, and a kit or record that cannot be read fails', () => {
  const gone = repo();
  rmSync(join(gone, 'standards/python/ruff-ratchet.pyproject.toml'));
  assert.match(ratchet(gone).out, /pyproject: ruff-ratchet\.toml no longer selects C901/);
  const broken = repo();
  write(broken, FRAGMENT, 'not = [toml\n');
  assert.match(ratchet(broken).out, /not verified/);
  const record = repo();
  raise(record);
  write(record, RECORD, '{}\n');
  const r = ratchet(record);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /is not a list/);
});

test('the standards workflow runs it on every pull request that reaches it', () => {
  const workflow = readFileSync(new URL('../../../.github/workflows/standards-check.yml', import.meta.url), 'utf8');
  assert.match(workflow, /if: github\.event_name == 'pull_request'\n\s+run: node standards\/python\/kit-ratchet\.mjs HEAD\^1\n/);
});
