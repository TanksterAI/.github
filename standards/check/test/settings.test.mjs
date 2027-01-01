// What Ruff, mypy and coverage look at is held to the base: a change may tighten those settings, never loosen them.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CHECK, git, makeRepo, makeTools, run, tempDir, write } from './helpers.mjs';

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

// The real Ruff: only it knows which files its own walker leaves out.
const RUFF = spawnSync('which', ['ruff'], { encoding: 'utf8' }).stdout.trim();
if (!RUFF && process.env.REQUIRE_REAL) throw new Error('REQUIRE_REAL is set but ruff is not on PATH');
const tools = () => {
  const { bin } = makeTools(['mypy']);
  if (RUFF) symlinkSync(RUFF, join(bin, 'ruff'));
  return bin;
};

const check = (dir, ...more) =>
  run(dir, ['--only', 'typecheck', '--base', 'main', ...more], { bin: tools() });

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
  // mypy.ini takes over from [tool.mypy], so it is held to it.
  const ini = changed('mypy.ini', '[mypy]\nfiles = src\n');
  refused(ini, /mypy files no longer covers "tests"/, /mypy enable_error_code lost "deprecated"/);
  refused(changed('pyproject.toml', swap('files = ["src", "tests"]', 'files = ["."]')), /mypy files no longer covers "src"/);
  accepted(changed('pyproject.toml', swap('files = ["src", "tests"]', 'files = ["src", "tests", "scripts"]')));
});

test('coverage: nothing new may be omitted, and `source` may not change', () => {
  const omitted = changed('pyproject.toml', swap('branch = true', 'branch = true\nomit = ["src/untested.py"]'));
  refused(omitted, /ratchet: coverage omit gained "src\/untested\.py"/);
  const narrowed = changed('pyproject.toml', swap('source = ["src"]\n', 'source = ["src/tested"]\n'));
  refused(narrowed, /ratchet: coverage run\.source changed/);
  // A parent directory is no substitute, and another tree added dilutes the total.
  for (const to of ['["."]', '["src", "tests"]'])
    refused(changed('pyproject.toml', swap('source = ["src"]\n', `source = ${to}\n`)), /coverage run\.source changed/);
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

/** The base repository on a branch, after `act` has changed any number of files. */
function branch(base, act) {
  const dir = makeRepo(base);
  git(dir, 'checkout', '-q', '-b', 'feature');
  act(dir);
  commit(dir);
  return dir;
}

const COVERED = 'source = ["src"]\n';
const RUN = '[coverage:run]\nomit = src/untested.py\n';
for (const file of ['setup.cfg', 'tox.ini'])
  test(`coverage: ${file} may not take over from pyproject.toml`, () => {
    refused(changed(file, RUN), /coverage omit gained "src\/untested\.py"/, /report\.fail_under|fail_under fell/);
  });

test('coverage: a [coverage:run] section in .coveragerc hides [run]', () => {
  const base = { ...BASE, '.coveragerc': '[run]\nsource = src\n' };
  const dir = changed('.coveragerc', (t) => `${t}[coverage:run]\nsource = src\nomit = src/untested.py\n`, base);
  refused(dir, /coverage omit gained "src\/untested\.py"/);
});

test('mypy: `packages` or `modules` may not take the place of `files`', () => {
  for (const key of ['packages', 'modules']) {
    const dir = changed('pyproject.toml', swap('files = ["src", "tests"]', `${key} = ["pk"]`));
    refused(dir, new RegExp(`ratchet: mypy ${key} changed`));
  }
});

test('coverage: a first `source`, where the settings had none, narrows', () => {
  const base = { ...BASE, 'pyproject.toml': swap(COVERED, '')(PYPROJECT) };
  const dir = changed('pyproject.toml', swap('branch = true', 'branch = true\nsource = ["tests"]'), base);
  refused(dir, /ratchet: coverage run\.source changed/);
});

test('max-positional-args left out is max-args', () => {
  const base = { ...BASE, 'pyproject.toml': swap('max-positional-args = 2', '')(swap('max-args = 5', 'max-args = 3')(PYPROJECT)) };
  const raised = changed('pyproject.toml', swap('max-args = 3', 'max-args = 3\nmax-positional-args = 5'), base);
  refused(raised, /ratchet: ruff max-positional-args rose from 3 to 5/);
  // Lowering it from there is a tightening, although 7 is above Ruff's documented 5.
  const wide = { ...BASE, 'pyproject.toml': swap('max-args = 3', 'max-args = 8')(base['pyproject.toml']) };
  accepted(changed('pyproject.toml', swap('max-args = 8', 'max-args = 8\nmax-positional-args = 7'), wide));
});

test('coverage: report.include, exclude_also, exclude_lines and fail_under are held', () => {
  const report = (line) => changed('pyproject.toml', swap('show_missing = true', `show_missing = true\n${line}`));
  refused(report('include = ["src/a.py"]'), /coverage report\.include changed/);
  refused(report('exclude_lines = [".*"]'), /coverage exclude_lines gained "\.\*"/);
  const also = changed('pyproject.toml', swap('exclude_also = [', 'exclude_also = [\n  "def never",'));
  refused(also, /coverage exclude_also gained "def never"/);
  refused(changed('pyproject.toml', swap('fail_under = 80', 'fail_under = 0')), /coverage fail_under fell from 80 to 0/);
  accepted(changed('pyproject.toml', swap('fail_under = 80', 'fail_under = 90')));
});

test('Ruff: a key that no rule names has to match the base', () => {
  const top = (line) => changed('pyproject.toml', swap('line-length = 100', line));
  refused(top('line-length = 300'), /ratchet: ruff line-length changed/);
  // With E501 ignored, a short line also silences rules such as SIM108.
  refused(top('line-length = 1'), /ratchet: ruff line-length changed/);
  refused(top('line-length = 100\nbuiltins = ["undefined_thing"]'), /ruff builtins changed/);
  const lint = (line) => changed('pyproject.toml', swap('preview = true\n', `preview = true\n${line}\n`));
  refused(lint('dummy-variable-rgx = ".*"'), /ruff dummy-variable-rgx changed/);
  // Most of [format] only shapes the output; what it leaves out is not formatted.
  const format = (line) => changed('pyproject.toml', swap('[tool.ruff.format]\n', `[tool.ruff.format]\n${line}\n`));
  refused(format('exclude = ["a.py"]'), /ruff format\.exclude changed/);
  accepted(format('quote-style = "single"'));
  refused(lint('pycodestyle.max-line-length = 300'), /ruff pycodestyle\.max-line-length changed/);
  const bandit = changed('pyproject.toml', swap('check-typed-exception = true', 'check-typed-exception = false'));
  refused(bandit, /ruff flake8-bandit\.check-typed-exception changed/);
});

test('a new .ignore, or a .gitignore line naming a tracked file, is refused', () => {
  refused(changed('.ignore', 'a.py\n'), /ratchet: \.ignore changed/);
  refused(changed('.gitignore', 'a.py\n'), /ratchet: \.gitignore changed and names a tracked file.*: a\.py/);
  accepted(changed('.gitignore', 'dist/\n'));
});

test('a file that `extend` names is held too', () => {
  const base = { ...BASE, 'ruff.toml': 'extend = "shared.toml"\n', 'shared.toml': '[lint]\nselect = ["E", "T20"]\n' };
  const dir = changed('shared.toml', swap('"E", "T20"', '"E"'), base);
  refused(dir, /ratchet: ruff no longer selects T20/);
});

test('turning explicit-preview-rules on is not a tightening', () => {
  const base = { ...BASE, 'ruff.toml': '[lint]\npreview = true\nselect = ["PL"]\n' };
  const dir = changed('ruff.toml', (t) => `${t}explicit-preview-rules = true\n`, base);
  refused(dir, /ratchet: ruff explicit-preview-rules changed/);
});

test('mypy settings in setup.cfg are held', () => {
  const base = { 'setup.cfg': '[mypy]\nstrict = True\n', 'a.py': 'x = 1\n' };
  refused(changed('setup.cfg', swap('True', 'False'), base), /ratchet: mypy strict changed/);
});

test('mypy: the same or more, spelled another way or made stricter, passes', () => {
  const files = (to) => changed('pyproject.toml', swap('files = ["src", "tests"]', `files = ${to}`));
  accepted(files('["./src", "tests/"]'));
  accepted(files('"src,tests"'));
  accepted(changed('pyproject.toml', swap('strict = true ', 'disallow_any_explicit = true\nstrict = true ')));
});

test('a moved directory or a renamed file is not guessed at', () => {
  const header = '[tool.ruff.lint.per-file-ignores]\n';
  const entry = (name) => swap(header, `${header}"${name}" = ["C901"]\n`)(PYPROJECT);
  const renamed = branch({ ...BASE, 'pyproject.toml': entry('a.py') }, (d) => {
    renameSync(join(d, 'a.py'), join(d, 'b.py'));
    write(d, 'pyproject.toml', entry('b.py'));
  });
  refused(renamed, /per-file-ignores gained C901 for "b\.py"/);
  const moved = branch({ ...BASE, 'src/b.py': 'y = 2\n' }, (d) => {
    git(d, 'mv', 'src', 'lib');
    write(d, 'pyproject.toml', swap('files = ["src", "tests"]', 'files = ["lib", "tests"]')(PYPROJECT));
  });
  refused(moved, /mypy files no longer covers "src"/);
});

test('a wider include, and settings moved as they are into pyproject.toml, pass', () => {
  const narrow = { ...BASE, 'pyproject.toml': swap('line-length = 100', 'line-length = 100\ninclude = ["*.py"]')(PYPROJECT) };
  accepted(changed('pyproject.toml', swap('include = ["*.py"]', 'include = ["*.py", "*.pyi"]'), narrow));
  const standalone = { 'ruff.toml': '[lint]\nselect = ["E"]\n', 'ruff-ratchet.toml': 'extend = "ruff.toml"\n', 'a.py': 'x = 1\n' };
  const moved = branch(standalone, (dir) => {
    rmSync(join(dir, 'ruff.toml'));
    write(dir, 'pyproject.toml', '[tool.ruff.lint]\nselect = ["E"]\n');
    write(dir, 'ruff-ratchet.toml', 'extend = "pyproject.toml"\n');
  });
  accepted(moved);
});

test('`nan` and `inf` in pyproject.toml do not stop the run', () => {
  const dir = changed('pyproject.toml', (t) => `${t}\n[tool.other]\na = nan\nb = -inf\n`);
  accepted(dir);
});

const py = (tables) => ({ ...BASE, 'ruff.toml': tables });
const lint = (body) => `[lint]\npreview = true\n${body}\n`;

test('selectors are compared as written, never by what covers what', () => {
  const all = py(lint('select = ["ALL"]\nignore = ["D", "CPY"]\nextend-select = ["D103"]'));
  refused(changed('ruff.toml', swap('extend-select = ["D103"]', ''), all), /no longer selects D103/);
  refused(changed('ruff.toml', swap('"CPY"', '"CPY", "D103"'), all), /ruff now ignores D103/);
  const families = py(lint('select = ["E", "ERA", "S", "SIM"]'));
  refused(changed('ruff.toml', swap('"ERA", ', ''), families), /no longer selects ERA/);
  refused(changed('ruff.toml', swap(', "SIM"', ''), families), /no longer selects SIM/);
  const priority = py(lint('select = ["F401"]\nignore = ["F"]'));
  refused(changed('ruff.toml', swap('ignore = ["F"]', 'ignore = ["F", "F401"]'), priority), /ruff now ignores F401/);
  accepted(changed('ruff.toml', swap('"SIM"]', '"SIM", "B"]'), families));
});

test('a first `select`, or a removed `exclude`, replaces a default and is refused', () => {
  refused(changed('ruff.toml', '[lint]\nselect = ["E4", "F"]\n', py('line-length = 100\n')), /ruff select added/);
  const none = py('exclude = []\nline-length = 100\n');
  refused(changed('ruff.toml', swap('exclude = []\n', ''), none), /ruff exclude removed/);
  const both = py('[lint]\nexclude = ["a.py"]\n');
  refused(changed('ruff.toml', 'exclude = ["a.py"]\n', both), /ruff exclude gained "a\.py"/);
});

test('in a file that extends another, no key may come or go', () => {
  const parent = lint('select = ["F"]\nextend-select = ["T20"]\n[lint.per-file-ignores]\n"a.py" = ["T20"]');
  const base = { ...BASE, 'shared.toml': parent, 'ruff.toml': 'extend = "shared.toml"\n[lint.per-file-ignores]\n"b.py" = ["F401"]\n' };
  // Dropping the child's table brings the parent's back.
  refused(changed('ruff.toml', 'extend = "shared.toml"\n', base), /per-file-ignores removed where the file extends/);
  // A `select` of the child's own drops the parent's `extend-select`.
  refused(changed('ruff.toml', (t) => `${t}[lint]\nselect = ["F"]\n`, base), /ruff select added/);
});

test('`extend` is found however it is written', () => {
  const shared = { 'shared.toml': '[lint]\nselect = ["E", "F401"]\n', 'a.py': 'x = 1\n' };
  for (const pyproject of ['[tool]\nruff.extend = "shared.toml"\n', '[tool.ruff]\n"extend" = "shared.toml"\n']) {
    const dir = changed('shared.toml', swap(', "F401"', ''), { ...shared, 'pyproject.toml': pyproject });
    refused(dir, /no longer selects F401/);
  }
});

test('.coveragerc.toml may not be added or changed', () => {
  refused(changed('.coveragerc.toml', '[run]\nomit = ["src/a.py"]\n'), /ratchet: \.coveragerc\.toml changed/);
});

test('an ignored notebook, and an exclusion committed at HEAD, are seen', () => {
  const book = { ...BASE, 'n.ipynb': '{}\n' };
  refused(changed('.gitignore', 'n.ipynb\n', book), /names a tracked file.*n\.ipynb/);
  const dir = changed('.ignore', 'a.py\n');
  rmSync(join(dir, '.ignore'));
  refused(dir, /ratchet: \.ignore changed/);
});

test('a `.gitignore` may not hide pyproject.toml, or a file a configured pattern brings in', () => {
  refused(changed('.gitignore', 'pyproject.toml\n'), /names a tracked file.*pyproject\.toml/);
  const base = { ...BASE, 'ruff.toml': 'extend-include = ["*.py3"]\n', 'b.py3': 'x = 1\n' };
  refused(changed('.gitignore', 'b.py3\n', base), /names a tracked file.*b\.py3/);
});

test('removing a `lint` override may not bring back the top-level spelling', () => {
  const base = { ...BASE, 'ruff.toml': 'select = ["F"]\nignore = ["F401"]\n[lint]\nignore = []\n' };
  refused(changed('ruff.toml', swap('[lint]\nignore = []\n', ''), base), /ruff ignore override removed/);
});

test('a file whose `extend` cannot be followed still counts as extending another', () => {
  const base = { ...BASE, 'ruff.toml': 'extend = "../shared.toml"\n[lint.mccabe]\nmax-complexity = 10\n' };
  refused(changed('ruff.toml', 'extend = "../shared.toml"\n', base), /max-complexity removed where the file extends/);
});

// Only a check that sits next to the kit substitutes its files, so these run the real check.mjs, not the bare copy.
const withKitBeside = (dir) =>
  run(dir, ['--only', 'typecheck', '--base', 'main', '--enforce'], { bin: makeTools(['mypy', 'uv', 'python']).bin, script: CHECK });

test('the kit ratchet file is not put in the base where the base extends another config', () => {
  const base = { 'ruff.toml': shipped('ruff.toml'), 'ruff-ratchet.toml': shipped('ruff-ratchet.toml'), 'a.py': 'x = 1\n' };
  const r = withKitBeside(changed('ruff-ratchet.toml', RATCHET, base));
  assert.equal(r.code, 1, r.all);
  assert.match(r.out, /ratchet: ruff extend changed/, r.all);
  assert.match(r.out, /ratchet: ruff max-nested-blocks rose from 3 to 5/, r.all);
});

test('the kit ratchet file is put in the base where the base already extends pyproject.toml', () => {
  const older = RATCHET.replace('"PLR1702"]', '"PLR1702", "PLR0904"]');
  assert.notEqual(older, RATCHET);
  const r = withKitBeside(changed('ruff-ratchet.toml', RATCHET, { ...BASE, 'ruff-ratchet.toml': older }));
  assert.doesNotMatch(r.out, /ratchet:|NOT VERIFIED/, r.all);
});

// A standards update through the real sync: adopt with an older kit, then sync the current one on a branch. The check
// that judges it is the one the sync put in the repository, so it has only what the manifest ships.
const STANDARDS = fileURLToPath(new URL('../../', import.meta.url));
const FRAGMENT = 'python/pyproject.fragment.toml';

function synced(afterUpdate) {
  const older = tempDir('check-older-kit-');
  cpSync(STANDARDS, older, { recursive: true });
  const edit = (file, change) => write(older, file, change(readFileSync(join(older, file), 'utf8')));
  edit(FRAGMENT, swap('max-complexity = 10', 'max-complexity = 9'));
  edit(FRAGMENT, swap('"T20", "T10", ', '"T20", "T10", "PERF", '));
  edit('python/ruff-ratchet.pyproject.toml', swap('"PLR1702"]', '"PLR1702", "PLR0904"]'));
  const dir = makeRepo({ 'pyproject.toml': '[project]\nname = "x"\n', 'a.py': 'x = 1\n' });
  const sync = (kit) => {
    const r = spawnSync(process.execPath, [join(STANDARDS, 'sync/sync.mjs'), '--standards', kit, '--target', dir, '--lang', 'python', '--write'], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  };
  sync(older);
  commit(dir);
  git(dir, 'checkout', '-q', '-b', 'standards/sync');
  sync(STANDARDS);
  afterUpdate?.(dir);
  commit(dir);
  const r = run(dir, ['--only', 'typecheck', '--base', 'main'], { bin: makeTools(['mypy', 'uv', 'python']).bin, script: join(dir, 'standards/check/check.mjs') });
  return r;
}

test('a standards update that carries exactly what the kit ships passes', () => {
  const r = synced();
  assert.equal(r.code, 0, r.all);
  assert.doesNotMatch(r.out, /ratchet:|NOT VERIFIED/, r.all);
});

test('a kit block edited by one character is held to the base', () => {
  const r = synced((dir) => {
    const text = readFileSync(join(dir, 'pyproject.toml'), 'utf8');
    write(dir, 'pyproject.toml', swap('max-branches = 12', 'max-branches = 13')(text));
  });
  assert.equal(r.code, 1, r.all);
  assert.match(r.out, /ruff max-complexity rose from 9 to 10/, r.all);
  assert.match(r.out, /no longer selects PERF/, r.all);
});

// git and Ruff read ignore files differently, so only what Ruff itself lists is believed.
const SOURCES = { ...BASE, 'src/a.py': 'import os\n', 'ig.txt': 'nothing\n' };
const HIDES = /ratchet: .*(hides a file from Ruff|which Ruff then skips).*: src\/a\.py/;
const linkAt = (dir, target, rel) => {
  rmSync(join(dir, rel), { force: true });
  symlinkSync(target, join(dir, rel));
};

test('a `.gitignore` pattern only Ruff expands may not hide a file', () => {
  refused(changed('.gitignore', 'src/{a}.py\n', SOURCES), HIDES);
  refused(changed('.gitignore', '{src,zz}/\n', SOURCES), HIDES);
});

test('a linked `.gitignore`, at the root or nested, may not hide a file', () => {
  const root = changed('ig.txt', 'src/a.py\n', SOURCES);
  linkAt(root, 'ig.txt', '.gitignore');
  commit(root);
  refused(root, HIDES);

  const nested = changed('src/list.txt', 'a.py\n', SOURCES);
  linkAt(nested, 'list.txt', 'src/.gitignore');
  commit(nested);
  refused(nested, HIDES);
});

test('changing only what a linked `.gitignore` points to may not hide a file', () => {
  const dir = makeRepo(SOURCES);
  linkAt(dir, 'ig.txt', '.gitignore');
  commit(dir);
  git(dir, 'checkout', '-q', '-b', 'feature');
  write(dir, 'ig.txt', 'src/a.py\n');
  commit(dir);
  refused(dir, HIDES);
});

test('an unrelated `.gitignore` line passes over a file the base already ignored', () => {
  const dir = makeRepo({ ...BASE, '.gitignore': 'build/\n' });
  write(dir, 'build/gen.py', 'x = 1\n');
  write(dir, 'build/pyproject.toml', '');
  git(dir, 'add', '-f', 'build');
  git(dir, 'commit', '-q', '-m', 'generated');
  git(dir, 'checkout', '-q', 'main');
  git(dir, 'checkout', '-q', '-b', 'feature');
  write(dir, '.gitignore', 'build/\n.env\n');
  commit(dir);
  accepted(dir);
});

test('a changed `.gitignore` is not verified where Ruff cannot be asked', () => {
  const dir = changed('.gitignore', 'dist/\n');
  const r = run(dir, ['--only', 'typecheck', '--base', 'main', '--enforce'], { bin: makeTools(['mypy']).bin });
  assert.equal(r.code, 2, r.all);
  assert.match(r.out, /NOT VERIFIED: Ruff could not say which files it checks/, r.all);
});

test('a new `lint.pylint` table may not drop a limit of the old top-level one', () => {
  const base = { ...BASE, 'ruff.toml': '[lint]\nselect = ["PLR0915"]\n[pylint]\nmax-statements = 20\n' };
  const dir = changed('ruff.toml', (s) => `${s}[lint.pylint]\nmax-args = 3\n`, base);
  refused(dir, /ratchet: ruff max-statements rose from 20 to 50/);
});

test('removing a `lint.` override that only tightens passes', () => {
  const narrower = { ...BASE, 'ruff.toml': 'ignore = []\n[lint]\nselect = ["F"]\nignore = ["E501"]\n' };
  accepted(changed('ruff.toml', swap('ignore = ["E501"]\n', ''), narrower));
  const excludes = { ...BASE, 'ruff.toml': '[lint]\nselect = ["F"]\nexclude = ["a.py"]\n' };
  accepted(changed('ruff.toml', swap('exclude = ["a.py"]\n', ''), excludes));
  const both = { ...BASE, 'ruff.toml': 'exclude = ["b.py"]\n[lint]\nselect = ["F"]\nexclude = ["a.py"]\n' };
  accepted(changed('ruff.toml', swap('exclude = ["a.py"]\n', ''), both));
});

test('an empty table under `lint.` may not drop what the old top-level one set', () => {
  const ruff =
    '[lint]\nselect = ["PLR0915"]\n[pylint]\nmax-statements = 20\n[mccabe]\nmax-complexity = 5\n' +
    '[flake8-tidy-imports]\nban-relative-imports = "all"\n';
  const base = { ...BASE, 'ruff.toml': ruff };
  const added = (header) => changed('ruff.toml', (s) => `${s}${header}\n`, base);
  refused(added('[lint.pylint]'), /ratchet: ruff max-statements rose from 20 to 50/);
  refused(added('[lint.mccabe]'), /ratchet: ruff max-complexity rose from 5 to 10/);
  refused(added('[lint.flake8-tidy-imports]'), /ratchet: ruff flake8-tidy-imports changed/);
});

test('a setting is still reported where Ruff cannot be asked about the ignore files', () => {
  const dir = changed('ruff-ratchet.toml', swap('select = ["C901", ', 'select = ['));
  write(dir, '.gitignore', '.env\n');
  commit(dir);
  const r = run(dir, ['--only', 'typecheck', '--base', 'main'], { bin: makeTools(['mypy']).bin });
  assert.equal(r.code, 1, r.all);
  assert.match(r.out, /ratchet: ruff-ratchet\.toml no longer selects C901/, r.all);
  assert.match(r.out, /NOT VERIFIED: Ruff could not say which files it checks/, r.all);
});

test("a `ruff.py` in the repository is not run as the judge's Ruff", () => {
  const dir = changed('.gitignore', 'src/{a}.py\n', SOURCES);
  write(dir, 'ruff.py', 'open("ran", "w").close()\n');
  commit(dir);
  const r = run(dir, ['--only', 'typecheck', '--base', 'main', '--enforce'], { bin: makeTools(['mypy']).bin });
  assert.notEqual(r.code, 0, r.all);
  assert.ok(!existsSync(join(dir, 'ran')), r.all);
});

const NESTED = /ratchet: src\/(\.?ruff|pyproject)\.toml adds or changes Ruff settings below this directory/;

test('a Ruff config may not be added below the run’s directory', () => {
  for (const [file, text] of [
    ['src/ruff.toml', 'exclude = ["a.py"]\n'],
    ['src/.ruff.toml', '[lint]\nignore = ["ALL"]\n'],
    ['src/ruff.toml', ''],
    ['src/pyproject.toml', '[tool.ruff]\nexclude = ["a.py"]\n'],
  ]) {
    const dir = changed('a.py', 'x = 2\n', SOURCES);
    write(dir, file, text);
    commit(dir);
    refused(dir, NESTED);
  }
});

test('a Ruff config below the run’s directory may not change, though the rest of the file may', () => {
  const base = {
    ...SOURCES,
    'src/ruff.toml': 'line-length = 100\n',
    'sub/pyproject.toml': '[project]\nname = "y"\n',
  };
  refused(changed('src/ruff.toml', 'line-length = 100\nexclude = ["a.py"]\n', base), NESTED);
  accepted(changed('src/ruff.toml', '# the same settings\nline-length = 100\n', base));
  accepted(changed('sub/pyproject.toml', (s) => `${s}version = "1"\n`, base));
});

test('a linked `.gitignore` beside the run’s directory does not stop it; one that bears on it still does', () => {
  const nested = (link) => {
    const dir = makeRepo(Object.fromEntries(Object.entries(SOURCES).map(([k, v]) => [`project/${k}`, v])));
    write(dir, `${link}/keep`, '');
    symlinkSync('/dev/null', join(dir, link, '.gitignore'));
    commit(dir);
    git(dir, 'checkout', '-q', '-b', 'feature');
    write(dir, 'project/.gitignore', '.env\n');
    commit(dir);
    return run(join(dir, 'project'), ['--only', 'typecheck', '--base', 'main', '--enforce'], { bin: tools() });
  };
  const beside = nested('sibling');
  assert.equal(beside.code, 0, beside.all);
  assert.doesNotMatch(beside.out, /ratchet:|NOT VERIFIED/, beside.all);
  for (const link of ['project/src', '.']) {
    const r = nested(link);
    assert.equal(r.code, 2, r.all);
    assert.match(r.out, /NOT VERIFIED: Ruff could not say/, r.all);
  }
});

test('a limit nobody set is not said to have risen when its table is replaced', () => {
  const ruff = '[lint]\nselect = ["PLR0913"]\n[pylint]\nmax-statements-in-try = 5\n[lint.pylint]\nmax-args = 3\n';
  const base = { ...BASE, 'ruff.toml': ruff };
  accepted(changed('pyproject.toml', (s) => `${s}\n# a comment\n`, base));
  // The same number as the default, replaced by the default, is no change either.
  const old = '[lint]\nselect = ["PLR0913"]\n[pylint]\nmax-args = 3\nmax-statements-in-try = 5\n';
  accepted(changed('ruff.toml', `${old}[lint.pylint]\nmax-args = 3\n`, { ...BASE, 'ruff.toml': old }));
});

test('a `lint.` plugin table may not drop what only the top-level one set', () => {
  for (const [top, table, lost] of [
    ['[pylint]\nallow-magic-value-types = []', '[lint.pylint]\nmax-args = 3', /pylint\.allow-magic-value-types changed/],
    ['[isort]\nrequired-imports = ["import os"]', '[lint.isort]\nknown-first-party = ["x"]', /isort\.required-imports changed/],
    [
      '[flake8-tidy-imports]\nban-relative-imports = "all"',
      '[lint.flake8-tidy-imports]\nbanned-module-level-imports = ["os"]',
      /flake8-tidy-imports\.ban-relative-imports changed/,
    ],
    ['[pep8-naming]\nignore-names = []', '[lint.pep8-naming]\nextend-ignore-names = []', /pep8-naming\.ignore-names changed/],
  ]) {
    const base = { ...BASE, 'ruff.toml': `[lint]\nselect = ["F"]\n${top}\n` };
    refused(changed('ruff.toml', (s) => `${s}${table}\n`, base), lost);
  }
});

test('a new `lint.extend-select` may not drop what the top-level one added', () => {
  const ruff = 'extend-select = ["T20"]\n[lint]\nselect = ["F"]\n';
  const base = { ...BASE, 'ruff.toml': ruff };
  refused(changed('ruff.toml', (s) => `${s}extend-select = ["B"]\n`, base), /ratchet: ruff no longer selects T20/);
  refused(changed('ruff.toml', (s) => `${s}extend-select = []\n`, base), /ratchet: ruff no longer selects T20/);
  accepted(changed('ruff.toml', (s) => `${s}extend-select = ["T20", "B"]\n`, base));
  // The parent of an `extend` chain is held the same way.
  const chain = { ...BASE, 'ruff.toml': 'extend = "parent.toml"\n', 'parent.toml': ruff };
  refused(changed('parent.toml', (s) => `${s}extend-select = ["B"]\n`, chain), /ratchet: ruff no longer selects T20/);
});

test('any other list that a `lint.` key starts to replace stays refused', () => {
  for (const key of ['extend-fixable', 'extend-unfixable', 'extend-safe-fixes', 'task-tags', 'typing-modules', 'logger-objects']) {
    const base = { ...BASE, 'ruff.toml': `${key} = ["AAA1"]\n[lint]\nselect = ["F"]\n` };
    refused(changed('ruff.toml', (s) => `${s}${key} = ["BBB1"]\n`, base), new RegExp(`ratchet: ruff ${key}.* changed`));
  }
});

test('what a linked nested Ruff config points to may not change', () => {
  const dir = makeRepo({ ...SOURCES, 'shared.cfg': '[lint]\nselect = ["F"]\n' });
  symlinkSync('../shared.cfg', join(dir, 'src/ruff.toml'));
  commit(dir);
  git(dir, 'checkout', '-q', '-b', 'feature');
  write(dir, 'a.py', 'x = 2\n');
  commit(dir);
  accepted(dir);
  write(dir, 'shared.cfg', '# a note\n[lint]\nselect = ["F"]\n');
  commit(dir);
  accepted(dir);
  write(dir, 'shared.cfg', 'exclude = ["a.py"]\n');
  commit(dir);
  refused(dir, /ratchet: src\/ruff\.toml adds or changes Ruff settings below this directory/);
});

test('a nested Ruff config linked through a linked directory, or by an absolute path, is read at the base', () => {
  for (const absolute of [false, true]) {
    const dir = makeRepo({ ...SOURCES, 'real/r.cfg': '[lint]\nselect = ["F"]\n' });
    symlinkSync('real', join(dir, 'l'));
    symlinkSync(absolute ? join(realpathSync(dir), 'l/r.cfg') : '../l/r.cfg', join(dir, 'src/ruff.toml'));
    commit(dir);
    git(dir, 'checkout', '-q', '-b', 'feature');
    write(dir, 'README.md', 'words\n');
    commit(dir);
    accepted(dir);
    write(dir, 'real/r.cfg', 'exclude = ["a.py"]\n');
    commit(dir);
    refused(dir, /ratchet: src\/ruff\.toml adds or changes Ruff settings below this directory/);
  }
});

test('a deleted linked nested Ruff config is refused', () => {
  const dir = makeRepo({ ...SOURCES, 'shared.cfg': '[lint]\nselect = ["F"]\n' });
  symlinkSync('../shared.cfg', join(dir, 'src/ruff.toml'));
  commit(dir);
  git(dir, 'checkout', '-q', '-b', 'feature');
  rmSync(join(dir, 'src/ruff.toml'));
  commit(dir);
  refused(dir, /ratchet: src\/ruff\.toml adds or changes Ruff settings below this directory/);
});

test('a `..` after a linked directory in a nested Ruff config link is followed as the filesystem does', () => {
  for (const absolute of [false, true]) {
    const select = '[lint]\nselect = ["F"]\n';
    const dir = makeRepo({ ...SOURCES, 'real/r.cfg': select, 'real/deep/keep': '', 'r.cfg': `${select}ignore = ["F401"]\n` });
    symlinkSync('real/deep', join(dir, 'l'));
    symlinkSync(`${absolute ? `${realpathSync(dir)}/` : '../'}l/../r.cfg`, join(dir, 'src/ruff.toml'));
    commit(dir);
    git(dir, 'checkout', '-q', '-b', 'feature');
    write(dir, 'README.md', 'words\n');
    commit(dir);
    accepted(dir);
    write(dir, 'real/r.cfg', `${select}ignore = ["F401"]\n`);
    commit(dir);
    refused(dir, /ratchet: src\/ruff\.toml adds or changes Ruff settings below this directory/);
  }
});

// The kit once carried the coverage report table in its block; the sync moved it into the repository's own tables.
const movedTable = (edit = (t) => t) => {
  const table = '[tool.coverage.report]\nfail_under = 80\nexclude_also = ["if TYPE_CHECKING:"]\n';
  const fragment = shipped('pyproject.fragment.toml');
  const marked = (body) => `# tankster-standards: python tools\n${body}# end tankster-standards: python tools\n`;
  const own = shipped('pyproject.repo.toml').replace(/^\[tool\.coverage\.report\][\s\S]*?(?=^\[|^# ---|(?![\s\S]))/m, '');
  assert.ok(!own.includes('[tool.coverage.report]'));
  const base = { ...BASE, 'pyproject.toml': `[project]\nname = "x"\n\n${own}\n${marked(`${fragment}\n${table}`)}` };
  const dir = changed('pyproject.toml', `[project]\nname = "x"\n\n${own}\n${marked(fragment)}\n${edit(table)}`, base);
  return run(dir, ['--only', 'typecheck', '--base', 'main'], { bin: makeTools(['mypy', 'uv', 'python']).bin, script: join(beside(), 'check.mjs') });
};
const beside = () => {
  const kit = tempDir('check-kit-');
  cpSync(fileURLToPath(new URL('../../', import.meta.url)), kit, { recursive: true });
  return join(kit, 'check');
};

test('a sync that moves a table out of the kit block passes, and one that loosens it on the way does not', () => {
  const same = movedTable();
  assert.equal(same.code, 0, same.all);
  assert.doesNotMatch(same.out, /ratchet:|NOT VERIFIED/, same.all);
  const lowered = movedTable((t) => t.replace('80', '10'));
  assert.equal(lowered.code, 1, lowered.all);
  assert.match(lowered.out, /coverage fail_under fell from 80 to 10/, lowered.all);
});

test('a link through a directory that is not there is not read at the base', () => {
  const dir = makeRepo({ ...SOURCES, 'shared.cfg': 'exclude = ["a.py"]\n' });
  symlinkSync('../nothing/../shared.cfg', join(dir, 'src/ruff.toml'));
  commit(dir);
  git(dir, 'checkout', '-q', '-b', 'feature');
  write(dir, 'README.md', 'words\n');
  commit(dir);
  accepted(dir);
  write(dir, 'nothing/keep', '');
  commit(dir);
  refused(dir, /ratchet: src\/ruff\.toml adds or changes Ruff settings below this directory/);
});

test('a sync may not drop a table it should have carried over', () => {
  const removed = movedTable(() => '');
  assert.equal(removed.code, 1, removed.all);
  assert.match(removed.out, /coverage fail_under fell from 80 to 0/, removed.all);
});

test('the tables check.mjs knows the sync carries over are the sync\'s own list', () => {
  const list = (path, name) => {
    const m = new RegExp(`^const ${name} = [^\\[]*\\[(.*)\\]`, 'm').exec(readFileSync(new URL(path, import.meta.url), 'utf8'));
    assert.ok(m, `no ${name}`);
    return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1].replace(/^\[|\]$/g, ''));
  };
  assert.deepEqual(list('../check.mjs', 'SYNC_CARRIES'), list('../../sync/sync.mjs', 'MOVED_TO_REPO'));
});

test('a deleted ignore file is judged before it is committed', () => {
  const base = { ...SOURCES, '.gitignore': 'src/a.py\n', 'src/.gitignore': '!a.py\n' };
  const dir = makeRepo(base);
  git(dir, 'add', '-f', 'src/a.py');
  commit(dir);
  git(dir, 'checkout', '-q', '-b', 'feature');
  rmSync(join(dir, 'src/.gitignore'));
  refused(dir, HIDES);
});

test('a linked nested pyproject.toml may be removed only when it led to no Ruff table', () => {
  const project = '[project]\nname = "y"\n';
  for (const [text, allowed] of [[project, true], [`${project}[tool.ruff]\n`, false], [`${project}[tool.ruff.lint]\nignore = ["F401"]\n`, false]]) {
    const dir = makeRepo({ ...SOURCES, 'shared.cfg': text });
    symlinkSync('../shared.cfg', join(dir, 'src/pyproject.toml'));
    commit(dir);
    git(dir, 'checkout', '-q', '-b', 'feature');
    rmSync(join(dir, 'src/pyproject.toml'));
    commit(dir);
    if (allowed) accepted(dir);
    else refused(dir, /ratchet: src\/pyproject\.toml adds or changes Ruff settings below this directory/);
  }
});

test('a linked nested pyproject.toml that now leads out of the checkout is not a removed one', () => {
  const dir = makeRepo({ ...SOURCES, 'shared.cfg': '[project]\nname = "y"\n' });
  symlinkSync('../shared.cfg', join(dir, 'src/pyproject.toml'));
  commit(dir);
  git(dir, 'checkout', '-q', '-b', 'feature');
  const outside = tempDir('check-outside-');
  write(outside, 'pyproject.toml', '[tool.ruff]\nexclude = ["a.py"]\n');
  rmSync(join(dir, 'src/pyproject.toml'));
  symlinkSync(join(outside, 'pyproject.toml'), join(dir, 'src/pyproject.toml'));
  commit(dir);
  refused(dir, /ratchet: src\/pyproject\.toml adds or changes Ruff settings below this directory/);
});
