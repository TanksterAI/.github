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
const shipped = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const KIT = Object.fromEntries(
  [...FILES.map((f) => `python/${f}`), 'sync/sync.mjs'].map((f) => [`standards/${f}`, shipped(f)]),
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

test('an entry at the base is not renewed by rewriting it', () => {
  const dir = repo();
  raise(dir);
  const { asked } = ratchet(dir);
  const old = repo({ [RECORD]: because(asked) });
  raise(old);
  const [entry] = asked;
  write(old, RECORD, `${JSON.stringify([{ reason: 'said again', note: 'x', sha256: entry.sha256, loosening: entry.loosening }])}\n`);
  assert.equal(ratchet(old).code, 1);
  // Added beside the old one, it is a new entry.
  write(old, RECORD, because([entry, entry]));
  assert.equal(ratchet(old).code, 0);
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

const SEED = 'standards/python/pyproject.repo.toml';
const read = (dir, file) => readFileSync(join(dir, file), 'utf8');

test('a table moved from the block to the seed is lost to every synced repository', () => {
  const dir = repo();
  const fragment = read(dir, FRAGMENT);
  const from = fragment.indexOf('\n[tool.ruff.lint]\n');
  const to = fragment.indexOf('\n[tool.ruff.format]\n');
  assert.ok(from > 0 && to > from);
  write(dir, FRAGMENT, fragment.slice(0, from) + fragment.slice(to));
  // The seed already has `[tool.ruff.lint.isort]`, so the two together still read as before to a new repository.
  write(dir, SEED, `${read(dir, SEED)}\n${fragment.slice(from, to)}`);
  const r = ratchet(dir);
  assert.equal(r.code, 1, r.out);
  const lost = r.asked.map((e) => e.loosening);
  assert.ok(lost.includes('synced: ruff no longer selects T20'), r.out);
  assert.deepEqual(lost.filter((l) => !l.startsWith('synced: ')), []);
});

test('a table the sync carries over may move to the seed, and is still judged', () => {
  const report = '[tool.coverage.report]\nfail_under = 80\n';
  const own = KIT[SEED].slice(0, KIT[SEED].indexOf('[tool.coverage.report]'));
  const held = { [SEED]: own, [FRAGMENT]: `${KIT[FRAGMENT]}\n${report}` };
  for (const [floor, code] of [[80, 0], [10, 1]]) {
    const dir = repo(held);
    write(dir, FRAGMENT, KIT[FRAGMENT]);
    write(dir, SEED, `${own}${report.replace('80', String(floor))}`);
    const r = ratchet(dir);
    assert.equal(r.code, code, r.out);
    if (code) assert.match(r.out, /coverage fail_under fell from 80 to 10/);
  }
  // Without the sync's list, nothing is carried.
  const dir = repo(held);
  write(dir, FRAGMENT, KIT[FRAGMENT]);
  write(dir, SEED, `${own}${report}`);
  edit(dir, 'standards/sync/sync.mjs', 'const MOVED_TO_REPO = ["tool.coverage.report"];', 'const MOVED_TO_REPO = [];');
  assert.match(ratchet(dir).out, /synced: coverage fail_under fell from 80 to 0/);
});

// The step's own shell, as the workflow has it.
const step = () => {
  const workflow = shipped('../.github/workflows/standards-check.yml');
  const m = /- name: Refuse a looser Python kit[^\n]*\n\s+if: github\.event_name == 'pull_request'\n\s+run: \|\n((?: {10}.*\n)+)/.exec(workflow);
  assert.ok(m, 'the standards workflow has no kit step on pull requests');
  return m[1];
};

test('the workflow judges with the base\'s copy, which the change cannot switch off', () => {
  const judge = {
    'standards/check/check.mjs': shipped('check/check.mjs'),
    'standards/python/kit-ratchet.mjs': shipped('python/kit-ratchet.mjs'),
  };
  for (const atBase of [true, false]) {
    const dir = repo(atBase ? judge : {});
    for (const [file, text] of Object.entries(judge)) write(dir, file, text);
    if (atBase) write(dir, 'standards/python/kit-ratchet.mjs', 'process.exit(0);\n');
    raise(dir);
    commit(dir);
    const r = spawnSync('bash', ['-c', step()], { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /ruff max-complexity rose from 10 to 11/);
  }
});
