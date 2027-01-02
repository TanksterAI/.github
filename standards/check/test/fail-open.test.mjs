// Ways a run could pass, or report the wrong thing, without having checked what it says it checked.
import assert from 'node:assert/strict';
import { chmodSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { git, installCheck, makeRepo, makeTools, realRust, run, tempDir, TS_PKG, write } from './helpers.mjs';

const CARGO = { 'Cargo.toml': '[package]\nname="x"\nversion="0.1.0"\n', 'src/lib.rs': '//a' };
const PY = { 'pyproject.toml': '[project]\nname="x"\n', 'a.py': 'x = 1\n' };

/** A repository on a branch with one commit of `files` on top of main. */
function branch(base, files = {}) {
  const dir = makeRepo(base);
  git(dir, 'checkout', '-q', '-b', 'feature');
  for (const [rel, content] of Object.entries(files)) write(dir, rel, content);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'change', '--allow-empty');
  return dir;
}

/** A git that fails when its arguments match the shell pattern, and is the real one otherwise. */
function failingGit(t, pattern) {
  const p = write(t.bin, 'git', `#!/bin/sh\ncase "$*" in ${pattern}) exit 128;; esac\nexec /usr/bin/git "$@"\n`);
  chmodSync(p, 0o755);
}

test('--mutation: changed files git cannot list are not handed on as none', () => {
  const dir = branch({ 'package.json': TS_PKG }, { 'a.ts': 'export const a = 1;\n' });
  const t = makeTools(['npm']);
  failingGit(t, '*"--name-only --no-renames --diff-filter=ACMR"*');
  for (const args of [['--only', 'mutation', '--mutation'], ['--only', 'mutation']]) {
    const r = run(dir, [...args, '--enforce', '--base', 'main'], { bin: t.bin });
    assert.equal(r.code, 1, r.all);
    assert.match(r.out, /MISSING\s+typescript\s+mutation\s+git could not list the changed files/);
  }
  assert.deepEqual(t.calls(), []);
});

test('--mutation: a diff that fails after the merge base was found is not "no changes"', () => {
  const dir = branch(CARGO, { 'src/lib.rs': '//b' });
  const t = makeTools(['cargo']);
  failingGit(t, `"diff "${'?'.repeat(40)}" --"`);
  const r = run(dir, ['--only', 'mutation', '--mutation', '--enforce', '--base', 'main'], { bin: t.bin, script: installCheck() });
  assert.equal(r.code, 1, r.all);
  assert.match(r.out, /MISSING\s+rust\s+mutation\s+git could not compare/);
  assert.doesNotMatch(r.out, /no changes against base/);
});

test('size alarm: a type change counts the lines removed as well as the one added', () => {
  const dir = branch({ 'a.py': 'x = 1\n'.repeat(50) });
  rmSync(join(dir, 'a.py'));
  symlinkSync('elsewhere', join(dir, 'a.py'));
  const r = run(dir, ['--size-alarm', '--base', 'main']);
  assert.match(r.out, /\b51\/600 source lines/, r.all);
});

test('cargo components are asked of the pinned toolchain', () => {
  const dir = makeRepo(CARGO);
  const t = makeTools([]);
  const channel = /channel\s*=\s*"([^"]+)"/.exec(realRust().versions.text)[1];
  chmodSync(write(t.bin, 'cargo', `#!/bin/sh\n[ "$1" = "--version" ] || [ "$RUSTUP_TOOLCHAIN" = "${channel}" ]\n`), 0o755);
  const script = installCheck();
  const r = run(dir, ['--only', 'lint', '--enforce', '--base', 'main'], { bin: t.bin, script });
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /PASS\s+rust\s+lint/);
  assert.match(run(dir, ['--preflight'], { bin: t.bin, script }).out, /tools ok: rust: cargo, fmt, clippy/);
});

test('mypy: `files` after another array in [tool.mypy] is honoured', () => {
  const typecheck = (toml) => {
    const t = makeTools(['mypy']);
    const r = run(makeRepo({ ...PY, 'pyproject.toml': toml }), ['--only', 'typecheck'], { bin: t.bin });
    assert.equal(r.code, 0, r.all);
    return t.calls().map((c) => c.trim());
  };
  assert.deepEqual(typecheck('[tool.mypy]\nplugins = ["p"]\nfiles = ["a.py"]\n'), ['mypy']);
  assert.deepEqual(typecheck('[tool.mypy]\nplugins = ["p"]\n\n[tool.other]\nfiles = ["a.py"]\n'), ['mypy .']);
});

test('the unscoped mutmut note does not blame a wrapper that is there', () => {
  const dir = branch(PY, { 'a.py': 'x = 2\n' });
  const t = makeTools(['mutmut', 'python3', 'python'], { broken: ['python3', 'python'] });
  const script = installCheck({ python: { wrapper: '' } });
  const r = run(dir, ['--only', 'mutation', '--mutation', '--base', 'main'], { bin: t.bin, script });
  assert.match(r.out, /unscoped: no Python answered/, r.all);
});

test('the summary file labels only ratchet violations "ratchet"', () => {
  const dir = makeRepo({});
  const out = join(tempDir('check-summary-'), 's.md');
  run(dir, ['--enforce', '--base', 'main', '--summary-file', out]);
  const summary = readFileSync(out, 'utf8');
  assert.match(summary, /\| FAIL \| \| check \| --enforce: no step ran/);
  assert.doesNotMatch(summary, /\| ratchet \| --enforce/);
});

// ------------------------------------------------- type changes and untracked files

/** a.py is a link on main and a regular file afterwards. */
function typeChanged() {
  const dir = makeRepo(PY);
  rmSync(join(dir, 'a.py'));
  symlinkSync('elsewhere', join(dir, 'a.py'));
  git(dir, 'commit', '-q', '-am', 'link');
  git(dir, 'checkout', '-q', '-b', 'feature');
  rmSync(join(dir, 'a.py'));
  write(dir, 'a.py', 'x = 2\n');
  git(dir, 'add', '-A');
  return dir;
}

test('a link that became a file is linted: staged and against the base', () => {
  const dir = typeChanged();
  const linted = (...args) => {
    const t = makeTools(['ruff']);
    const r = run(dir, ['--only', 'lint', '--base', 'main', ...args], { bin: t.bin });
    assert.equal(r.code, 0, r.all);
    assert.match(t.calls().join('\n'), /check .*a\.py/, r.all);
  };
  linted('--fast');
  git(dir, 'commit', '-q', '-m', 'file');
  write(dir, '.github/quality.json', { version: 1, lint_scope: 'diff' });
  linted();
});

test('--mutation: a module never added is a change, and the wrapper is asked for it', () => {
  const dir = branch(PY);
  write(dir, 'fresh.py', 'y = 1\n');
  const t = makeTools(['mutmut', 'python3']);
  const script = installCheck({ python: { wrapper: '' } });
  const r = run(dir, ['--only', 'mutation', '--mutation', '--base', 'main'], { bin: t.bin, script });
  assert.match(t.calls().join('\n'), /mutmut-diff\.py --base main --worktree --run/, r.all);
});

test('--mutation: a Rust file never added is not "no changes"', () => {
  const dir = branch(CARGO);
  write(dir, 'src/fresh.rs', '// new');
  const t = makeTools(['cargo']);
  const r = run(dir, ['--only', 'mutation', '--mutation', '--base', 'main'], { bin: t.bin, script: installCheck() });
  assert.doesNotMatch(r.out, /no changes against base/, r.all);
  assert.doesNotMatch(r.out, /MISSING\s+rust\s+mutation/, r.all);
  assert.match(t.calls().join('\n'), /^cargo mutants .*--no-shuffle/m, r.all);
});

// ------------------------------------------------------------- the Rust toolchain

/** A rustup that lacks the pinned toolchain (and, with `none`, any other), logging each call. */
function withoutToolchain(t, log, { none = false } = {}) {
  const channel = /channel\s*=\s*"([^"]+)"/.exec(realRust().versions.text)[1];
  const lacks = none ? '"$1" != none' : `"$RUSTUP_TOOLCHAIN" = "${channel}"`;
  const body = `#!/bin/sh
echo "auto=$RUSTUP_AUTO_INSTALL tc=$RUSTUP_TOOLCHAIN $*" >> "${log}"
case "$*" in *--version) if [ ${lacks} ]; then echo "error: toolchain '${channel}-x' is not installed" >&2; exit 1; fi;; esac
`;
  chmodSync(write(t.bin, 'cargo', body), 0o755);
  return channel;
}

test('a probe never installs a toolchain: preflight says it is missing, a check run lets its step install it', () => {
  const dir = makeRepo(CARGO);
  const t = makeTools([]);
  const log = join(t.bin, 'cargo.log');
  const channel = withoutToolchain(t, log);
  const script = installCheck();
  const pre = run(dir, ['--preflight'], { bin: t.bin, script });
  assert.ok(pre.out.includes(`MISSING rust toolchain ${channel}: not installed`), pre.all);
  const probes = readFileSync(log, 'utf8').trim().split('\n');
  assert.ok(probes.every((l) => l.startsWith('auto=0 ')), probes.join('\n'));
  const r = run(dir, ['--only', 'lint', '--enforce', '--base', 'main'], { bin: t.bin, script });
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /PASS\s+rust\s+lint\s+Rust toolchain \S+ was not installed/);
  assert.match(readFileSync(log, 'utf8'), new RegExp(`^auto= tc=${channel} clippy `, 'm'));
});

test('with no toolchain at all the row names the pinned one', () => {
  const t = makeTools([]);
  const channel = withoutToolchain(t, join(t.bin, 'cargo.log'), { none: true });
  const r = run(makeRepo(CARGO), ['--only', 'lint', '--enforce', '--base', 'main'], { bin: t.bin, script: installCheck() });
  assert.equal(r.code, 1, r.all);
  assert.ok(r.out.includes(`Rust toolchain ${channel} is not installed`), r.all);
});

// ---------------------------------------------------- quality.json as committed

const BAR = { version: 1, floors: { coverage_lines: 80 } };
/** quality.json committed as `head` on the branch, then the working tree's copy put back to the base's. */
function committed(head, base = BAR) {
  const dir = branch({ ...PY, '.github/quality.json': base }, { '.github/quality.json': head });
  write(dir, '.github/quality.json', base);
  return dir;
}
const lint = (dir, ...args) => run(dir, ['--only', 'lint', '--base', 'main', ...args], { bin: makeTools(['ruff']).bin });

test('a loosened quality.json committed at HEAD fails however the working tree reads', () => {
  const dir = committed({ version: 1, floors: { coverage_lines: 10 } });
  for (const args of [[], ['--enforce'], ['--full']]) {
    const r = lint(dir, ...args);
    assert.equal(r.code, 1, r.all);
    assert.match(r.out, /floors\.coverage_lines fell from 80 to 10 \(as committed at HEAD\)/);
  }
  // At commit time HEAD is the commit before: the one that repairs it must get through.
  assert.equal(lint(dir, '--fast').code, 0);
});

test('a quality.json deleted, linked or broken at HEAD is not a bar', () => {
  const gone = branch({ ...PY, '.github/quality.json': BAR });
  git(gone, 'rm', '-q', '.github/quality.json');
  git(gone, 'commit', '-q', '-m', 'drop');
  write(gone, '.github/quality.json', BAR);
  assert.match(lint(gone).out, /floors\.coverage_lines was removed \(base 80\) \(as committed at HEAD\)/);

  assert.match(lint(committed({ version: 9 })).out, /quality\.json is invalid \(as committed at HEAD\)/);

  const linked = branch({ ...PY, '.github/quality.json': BAR, 'q.json': BAR });
  rmSync(join(linked, '.github/quality.json'));
  symlinkSync('../q.json', join(linked, '.github/quality.json'));
  git(linked, 'add', '-A');
  git(linked, 'commit', '-q', '-m', 'link');
  const r = lint(linked);
  assert.equal(r.code, 1, r.all);
  assert.match(r.out, /must be a regular file, not a link \(as committed at HEAD\)/);
});

test('a RUSTUP_TOOLCHAIN the caller exports does not reach the probes of the default toolchain', () => {
  const dir = makeRepo(CARGO);
  const t = makeTools([]);
  const channel = withoutToolchain(t, join(t.bin, 'cargo.log'));
  const script = installCheck();
  const env = { RUSTUP_TOOLCHAIN: channel };
  const pre = run(dir, ['--preflight'], { bin: t.bin, script, env });
  assert.match(pre.out, /tools ok: rust: cargo, fmt, clippy/, pre.all);
  const r = run(dir, ['--only', 'lint', '--enforce', '--base', 'main'], { bin: t.bin, script, env });
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /PASS\s+rust\s+lint\s+Rust toolchain \S+ was not installed/);
});

test('mypy: an indented table header is a header', () => {
  const typecheck = (toml) => {
    const t = makeTools(['mypy']);
    run(makeRepo({ ...PY, 'pyproject.toml': toml }), ['--only', 'typecheck'], { bin: t.bin });
    return t.calls().map((c) => c.trim());
  };
  assert.deepEqual(typecheck('  [tool.mypy]\n  files = ["a.py"]\n'), ['mypy']);
  assert.deepEqual(typecheck('[tool.mypy]\nstrict = true\n  [tool.other]\n  files = ["a.py"]\n'), ['mypy .']);
});

/** The mypy commands a typecheck run makes for a repository with this pyproject.toml. */
function mypyCalls(toml) {
  const t = makeTools(['mypy']);
  const r = run(makeRepo({ ...PY, 'pyproject.toml': toml }), ['--only', 'typecheck'], { bin: t.bin });
  assert.equal(r.code, 0, r.all);
  return t.calls().map((c) => c.trim());
}

for (const q of ["'''", '\"\"\"']) {
  test(`mypy: a bracketed line inside a ${q} string is not a table header`, () => {
    assert.deepEqual(mypyCalls(`[tool.mypy]\nexclude = ${q}(?x)\n    [.] # literal dot\n    venv/\n${q}\nfiles = ["a.py"]\n`), ['mypy']);
    // `files` and a header written inside the string are its text too.
    assert.deepEqual(mypyCalls(`[tool.mypy]\nnote = ${q}\nfiles = ["a.py"]\n${q}\n`), ['mypy .']);
    assert.deepEqual(mypyCalls(`[tool.other]\nnote = ${q}\n[tool.mypy]\n${q}\nfiles = ["a.py"]\n`), ['mypy .']);
  });

  test(`mypy: a ${q} string that closes on its own line hides nothing after it`, () => {
    assert.deepEqual(mypyCalls(`[tool.mypy]\nexclude = ${q}[.]${q}\n[tool.other]\nfiles = ["a.py"]\n`), ['mypy .']);
    assert.deepEqual(mypyCalls(`[tool.other]\nnote = ${q}x${q}\n[tool.mypy]\nfiles = ["a.py"]\n`), ['mypy']);
  });
}

test('mypy: a line inside an open array is not a table header', () => {
  // The last element of a nested array, alone on its line with no trailing comma, looks like a header.
  assert.deepEqual(mypyCalls('[tool.mypy]\nplugins = [\n  ["p"]\n]\nfiles = ["a.py"]\n'), ['mypy']);
  assert.deepEqual(mypyCalls('[tool.mypy]\nplugins = [ # ]\n  "]",\n  ["p"]\n]\nfiles = ["a.py"]\n'), ['mypy']);
  // A bracket in a comment or a string opens nothing, so the header after it still ends the table.
  for (const line of ['# [', 'a = "["', "a = '['", 'a = """["""', 'a = [\n  "x",\n]'])
    assert.deepEqual(mypyCalls(`[tool.mypy]\n${line}\n[tool.other]\nfiles = ["a.py"]\n`), ['mypy .'], line);
});

test('mypy: triple quotes in a comment or a one-line string open nothing', () => {
  for (const line of [`# ''' and \"\"\"`, `a = "'''"`, `a = '\"\"\"'`, `a = "\\"\"\""`])
    assert.deepEqual(mypyCalls(`[tool.other]\n${line}\n[tool.mypy]\nfiles = ["a.py"]\n`), ['mypy'], line);
});
