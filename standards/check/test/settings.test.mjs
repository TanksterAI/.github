// What Ruff, mypy and coverage look at is held to the base: a change may tighten those settings, never loosen them.
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { git, makeRepo, makeTools, run, write } from './helpers.mjs';

const PYTHON = new URL('../../python/', import.meta.url);
const shipped = (name) => readFileSync(new URL(name, PYTHON), 'utf8');
// What a synced repository carries: the shipped tables in pyproject.toml, and the shipped ratchet config.
const PYPROJECT = `[project]\nname = "x"\n\n${shipped('pyproject.repo.toml')}\n${shipped('pyproject.fragment.toml')}`;
const RATCHET = shipped('ruff-ratchet.pyproject.toml');
const BASE = { 'pyproject.toml': PYPROJECT, 'ruff-ratchet.toml': RATCHET, 'a.py': 'x = 1\n' };

const commit = (dir) => {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'change', '--allow-empty');
};

/** The base repository on a branch, with `edit` made to one file and committed. */
function changed(file, edit, base = BASE) {
  const dir = makeRepo(base);
  git(dir, 'checkout', '-q', '-b', 'feature');
  const before = base[file] ?? '';
  const after = typeof edit === 'function' ? edit(before) : edit;
  assert.notEqual(after, before, 'the edit changed nothing');
  write(dir, file, after);
  commit(dir);
  return dir;
}

/** `from` must be there, so an edit cannot quietly stop matching the shipped file. */
const swap = (from, to) => (text) => {
  assert.ok(text.includes(from), `not in the file: ${from}`);
  return text.replace(from, to);
};

const check = (dir, ...more) =>
  run(dir, ['--only', 'typecheck', '--base', 'main', ...more], { bin: makeTools(['mypy']).bin });

function refused(dir, ...patterns) {
  const r = check(dir);
  assert.equal(r.code, 1, r.all);
  for (const p of patterns) assert.match(r.out, p, r.all);
}

function accepted(dir) {
  const r = check(dir);
  assert.equal(r.code, 0, r.all);
  assert.doesNotMatch(r.out, /ratchet:|NOT VERIFIED/, r.all);
}

test('ruff-ratchet.toml: a rule may not leave `select`', () => {
  const dir = changed('ruff-ratchet.toml', swap('select = ["C901", ', 'select = ['));
  refused(dir, /ratchet: ruff-ratchet\.toml no longer selects C901/);
});

test('ruff-ratchet.toml: deleting it, or pointing it at another file, is refused', () => {
  const gone = changed('a.py', 'x = 2\n');
  rmSync(join(gone, 'ruff-ratchet.toml'));
  commit(gone);
  refused(gone, /ratchet: ruff-ratchet\.toml no longer selects PLR0915/);

  const elsewhere = changed('ruff-ratchet.toml', swap('extend = "pyproject.toml"', 'extend = "loose.toml"'));
  refused(elsewhere, /ratchet: ruff extend changed/);
});

test('max-complexity and max-branches may not rise', () => {
  const raised = swap('max-complexity = 10', 'max-complexity = 30');
  refused(changed('pyproject.toml', raised), /ratchet: ruff max-complexity rose from 10 to 30/);
  const branches = changed('pyproject.toml', swap('max-branches = 12', 'max-branches = 40'));
  refused(branches, /ratchet: ruff max-branches rose from 12 to 40/);
  // A limit set in the ratchet's own file wins over pyproject.toml, so it is held too.
  const own = changed('ruff-ratchet.toml', (t) => `${t}\n[lint.mccabe]\nmax-complexity = 30\n`);
  refused(own, /ratchet: ruff max-complexity rose from 10 to 30/);
  accepted(changed('pyproject.toml', swap('max-complexity = 10', 'max-complexity = 8')));
});

test('per-file-ignores may not gain an entry', () => {
  const header = '[tool.ruff.lint.per-file-ignores]\n';
  const added = changed('pyproject.toml', swap(header, `${header}"src/new.py" = ["C901"]\n`));
  refused(added, /ratchet: ruff per-file-ignores gained C901 for "src\/new\.py"/);
  const extended = changed('ruff-ratchet.toml', (t) => `${t}\n[lint.extend-per-file-ignores]\n"a.py" = ["C901"]\n`);
  refused(extended, /ratchet: ruff per-file-ignores gained C901 for "a\.py"/);
  accepted(changed('pyproject.toml', swap('"**/conftest.py" = ["S311", "ARG001"]', '"**/conftest.py" = ["S311"]')));
});

test('Ruff in pyproject.toml: no new ignore, exclude or dropped rule', () => {
  const lint = '[tool.ruff.lint]\n';
  const ignored = changed('pyproject.toml', swap(lint, `${lint}ignore = ["T20"]\n`));
  refused(ignored, /ratchet: ruff now ignores T20/);
  refused(changed('pyproject.toml', swap('"T20", ', '')), /ratchet: ruff no longer selects T20/);
  const excluded = changed('pyproject.toml', swap('line-length = 100', 'line-length = 100\nextend-exclude = ["a.py"]'));
  refused(excluded, /ratchet: ruff exclude gained "a\.py"/);
  accepted(changed('pyproject.toml', swap('"T20", ', '"T20", "PERF", ')));
});

test('a ruff.toml that would replace the tables in pyproject.toml is held to them', () => {
  const dir = changed('ruff.toml', '[lint]\nselect = ["E"]\n');
  refused(dir, /ratchet: ruff no longer selects T20/);
});

test('mypy: `files` may not narrow, and nothing may be excluded', () => {
  const narrowed = changed('pyproject.toml', swap('files = ["src", "tests"]', 'files = ["src"]'));
  refused(narrowed, /ratchet: mypy files no longer covers "tests"/);
  const excluded = changed('pyproject.toml', swap('strict = true ', 'exclude = ["tests/"]\nstrict = true '));
  refused(excluded, /ratchet: mypy exclude gained "tests\/"/);
  refused(changed('mypy.ini', '[mypy]\nfiles = src\n'), /ratchet: mypy\.ini now replaces \[tool\.mypy\]/);
  accepted(changed('pyproject.toml', swap('files = ["src", "tests"]', 'files = ["."]')));
});

test('coverage: nothing new may be omitted, and `source` may not narrow', () => {
  const omitted = changed('pyproject.toml', swap('branch = true', 'branch = true\nomit = ["src/untested.py"]'));
  refused(omitted, /ratchet: coverage omit gained "src\/untested\.py"/);
  const narrowed = changed('pyproject.toml', swap('source = ["src"]\n', 'source = ["src/tested"]\n'));
  refused(narrowed, /ratchet: coverage source no longer covers "src"/);
  const rc = changed('.coveragerc', '[run]\nsource = src\nomit =\n    src/untested.py\n');
  refused(rc, /ratchet: coverage omit gained "src\/untested\.py"/);
});

test('a loosening committed at HEAD is judged although the working tree hides it', () => {
  const dir = changed('pyproject.toml', swap('max-complexity = 10', 'max-complexity = 30'));
  write(dir, 'pyproject.toml', PYPROJECT);
  refused(dir, /max-complexity rose from 10 to 30 \(as committed at HEAD\)/);
});

test('settings that cannot be parsed or compared do not pass an enforced run', () => {
  const broken = check(changed('pyproject.toml', (t) => `${t}\n[broken\n`), '--enforce');
  assert.match(broken.out, /ratchet: pyproject\.toml cannot be parsed/, broken.all);

  const dir = changed('pyproject.toml', swap('max-complexity = 10', 'max-complexity = 30'));
  const t = makeTools(['mypy', 'python3', 'python'], { broken: ['python3', 'python'] });
  const r = run(dir, ['--only', 'typecheck', '--base', 'main', '--enforce'], { bin: t.bin });
  assert.equal(r.code, 2, r.all);
  assert.match(r.out, /NOT VERIFIED: the Python tool settings changed and no Python 3\.11\+ answered/);
});

test('no settings at the base, or none changed: nothing to hold', () => {
  accepted(changed('pyproject.toml', PYPROJECT, { 'a.py': 'x = 1\n' }));
  const t = makeTools(['mypy', 'python3', 'python'], { broken: ['python3', 'python'] });
  const same = run(changed('a.py', 'x = 2\n'), ['--only', 'typecheck', '--base', 'main', '--enforce'], { bin: t.bin });
  assert.doesNotMatch(same.out, /settings changed/, same.all);
});
