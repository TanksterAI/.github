import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeRepo, makeTools, run, git, write, installCheck, realRust } from './helpers.mjs';

const check = await import(join(dirname(fileURLToPath(import.meta.url)), '..', 'check.mjs'));
const CARGO = { 'Cargo.toml': '[package]\nname="x"\nversion="0.1.0"\n', 'src/lib.rs': '//a' };
const ALL = ['cargo'];
const calls = (t) => t.calls().join('\n');

function topicRepo() {
  const dir = makeRepo(CARGO);
  git(dir, 'checkout', '-q', '-b', 'topic');
  write(dir, 'src/lib.rs', '//b'); git(dir, 'commit', '-qam', 'c');
  return dir;
}

// ---- the minimal reader

test('the reader returns the string values of each table, unescaping \\" and \\\\ only', () => {
  const t = check.parseTomlStrings([
    '# a comment',
    '[commands]',
    'a = "plain"',
    'b = "say \\"hi\\" and a back\\\\slash"   # trailing comment',
    'c = "x=${VAR:-y} $(echo \\"z\\")"',
    '[toolchain]',
    'channel = "1.100.1"',
    'components = ["rustfmt", "clippy"]',
    'n = 4',
  ].join('\n'));
  assert.equal(t.commands.a, 'plain');
  assert.equal(t.commands.b, 'say "hi" and a back\\slash');
  assert.equal(t.commands.c, 'x=${VAR:-y} $(echo "z")');
  assert.equal(t.toolchain.channel, '1.100.1');
  assert.ok(!('components' in t.toolchain) && !('n' in t.toolchain), 'only strings are read');
});

test('the reader refuses what it does not understand instead of guessing', () => {
  for (const bad of ['[commands]\na = "x\\n"\n', '[commands]\na = "unterminated\n', '[commands]\na = "x" junk\n', '[commands]\na = \'literal\'\n', '[commands]\nno equals sign\n', '[commands]\na = "x"\na = "y"\n']) {
    assert.throws(() => check.parseTomlStrings(bad), undefined, bad);
  }
});

test('the real commands.toml parses and has every command the step mapping needs', () => {
  const t = check.parseTomlStrings(realRust().commands.text);
  for (const k of ['fmt', 'lint', 'test', 'test-doc', 'deps', 'mutation-diff']) assert.equal(typeof t.commands[k], 'string', k);
  const v = check.parseTomlStrings(realRust().versions.text);
  assert.match(v.toolchain.channel, /^\d+\.\d+\.\d+$/);
});

// ---- running them

test('RUSTUP_TOOLCHAIN comes from the channel in versions.toml (there is no rust-toolchain.toml)', () => {
  const dir = makeRepo(CARGO);
  const t = makeTools(['git']);
  const out = join(t.bin, 'toolchain.out');
  writeFileSync(join(t.bin, 'cargo'), `#!/bin/sh\necho "$RUSTUP_TOOLCHAIN" >> "${out}"\nexit 0\n`);
  chmodSync(join(t.bin, 'cargo'), 0o755);
  const channel = check.parseTomlStrings(realRust().versions.text).toolchain.channel;
  const r = run(dir, [], { bin: t.bin, script: installCheck() });
  assert.equal(r.code, 0, r.all);
  const seen = readFileSync(out, 'utf8').split('\n').filter(Boolean);
  assert.ok(seen.length > 0 && seen.every((s) => s === channel), seen.join(','));
});

test('CARGO_SCOPE reaches the shell, so a repo can narrow the scope the command file expands', () => {
  const dir = makeRepo(CARGO);
  const t = makeTools(ALL);
  const r = run(dir, [], { bin: t.bin, script: installCheck(), env: { CARGO_SCOPE: '-p mycrate' } });
  assert.equal(r.code, 0, r.all);
  assert.match(calls(t), /^cargo clippy -p mycrate --all-targets -- -D warnings$/m);
  assert.match(calls(t), /^cargo test -p mycrate --doc$/m);
});

test('a failing test-doc fails the test step and the run', () => {
  const dir = makeRepo(CARGO);
  const t = makeTools(ALL, { failOn: { cargo: ['--doc'] } });
  const r = run(dir, [], { bin: t.bin, script: installCheck() });
  assert.equal(r.code, 1);
  assert.match(r.out, /FAIL\s+rust\s+test/);
});

test('mutation runs the mutation-diff command with BASE_REF set to the base ref', () => {
  const dir = topicRepo();
  const t = makeTools(ALL);
  const seen = join(t.bin, 'baseref.out');
  writeFileSync(join(t.bin, 'cargo'), `#!/bin/sh\necho "cargo $*" >> "${join(t.bin, 'calls.log')}"\ncase "$1" in mutants) case "$*" in *--version*) ;; *) echo "$BASE_REF" >> "${seen}";; esac;; esac\nexit 0\n`);
  chmodSync(join(t.bin, 'cargo'), 0o755);
  const r = run(dir, ['--mutation', '--base', 'main'], { bin: t.bin, script: installCheck() });
  assert.equal(r.code, 0, r.all);
  // The real command calls cargo mutants more than once (it lists the mutants first): every call sees the base.
  assert.deepEqual([...new Set(readFileSync(seen, 'utf8').trim().split('\n'))], ['main']);
  assert.match(calls(t), /cargo mutants --workspace --all-features --in-diff \S+mutants\.diff --no-shuffle -j 2/);
});

test('mutation with no change against the base is skipped, not run on everything', () => {
  const dir = makeRepo(CARGO);
  git(dir, 'checkout', '-q', '-b', 'topic');
  const t = makeTools(ALL);
  const r = run(dir, ['--mutation', '--base', 'main'], { bin: t.bin, script: installCheck() });
  assert.doesNotMatch(calls(t), /--in-diff/);
  assert.match(r.out, /SKIP\s+rust\s+mutation/);
});

// ---- the shell is used only for the repo-owned command strings

test('a base ref that is option-like or has shell characters is refused before any shell runs', () => {
  const dir = topicRepo();
  const evil = 'x$(touch${IFS}PWNED)';
  git(dir, 'branch', evil);    // a legal ref name, so only the safety check can refuse it
  for (const base of ['-x', '--output=PWNED', evil, 'a;touch PWNED', 'main;touch${IFS}PWNED']) {
    const t = makeTools(ALL);
    const r = run(dir, ['--mutation', '--base', base], { bin: t.bin, script: installCheck() });
    assert.ok(!/--in-diff|mutants/.test(calls(t).replace(/cargo mutants --version/g, '')), `${base}: nothing reached the shell`);
    assert.match(r.out, /MISSING\s+rust\s+mutation/, base);
    assert.ok(!existsSync(join(dir, 'PWNED')), base);
  }
  // the same through the PR base variable the CI action sets
  const t = makeTools(ALL);
  const r = run(dir, ['--mutation'], { bin: t.bin, script: installCheck(), env: { GITHUB_BASE_REF: evil } });
  assert.match(r.out, /MISSING\s+rust\s+mutation/);
  assert.ok(!existsSync(join(dir, 'PWNED')));
});

test('file names from the pull request never reach the shell', () => {
  const dir = makeRepo(CARGO);
  git(dir, 'checkout', '-q', '-b', 'topic');
  write(dir, 'src/a$(touch${IFS}PWNED).rs', '//x'); write(dir, 'src/b;touch PWNED.rs', '//y'); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'odd names');
  const t = makeTools(ALL);
  const r = run(dir, ['--mutation', '--base', 'main'], { bin: t.bin, script: installCheck() });
  assert.equal(r.code, 0, r.all);
  assert.ok(!existsSync(join(dir, 'PWNED')));
  assert.ok(!/PWNED/.test(calls(t)), 'no file name appears in any command');
});

test('check.mjs takes the commands from next to itself, never from the repository under check', () => {
  const dir = makeRepo({ ...CARGO, 'standards/rust/commands.toml': '[commands]\nfmt = "touch PWNED"\nlint = "touch PWNED"\ntest = "touch PWNED"\ntest-doc = "touch PWNED"\ndeps = "touch PWNED"\n' });
  const t = makeTools(ALL);
  const r = run(dir, [], { bin: t.bin, script: installCheck() });
  assert.equal(r.code, 0, r.all);
  assert.ok(!existsSync(join(dir, 'PWNED')));
  assert.match(calls(t), /cargo fmt --all -- --check/);
});

// ---- fail closed on the command file

test('no commands.toml next to check.mjs: MISSING with the path, nothing runs', () => {
  const dir = makeRepo(CARGO);
  const t = makeTools(ALL);
  const r = run(dir, [], { bin: t.bin, script: installCheck({ commands: null }) });
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /MISSING\s+rust\s+format\s+.*standards\/rust\/commands\.toml/);
  assert.ok(!t.calls().some((c) => /^cargo (fmt|clippy|nextest|test|deny)/.test(c)));
  const strict = makeRepo({ ...CARGO, '.github/quality.json': { version: 1, strict_missing: true } });
  assert.equal(run(strict, [], { bin: makeTools(ALL).bin, script: installCheck({ commands: null }) }).code, 1);
});

test('a malformed commands.toml is MISSING with a reason, not a crash', () => {
  const dir = makeRepo(CARGO);
  const r = run(dir, [], { bin: makeTools(ALL).bin, script: installCheck({ commands: '[commands]\nfmt = "bad \\q"\n' }) });
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /MISSING\s+rust\s+format\s+.*commands\.toml.*unreadable/);
  assert.doesNotMatch(r.all, /TypeError|at .*check\.mjs/);
});

test('a command the file lacks is MISSING for that step only', () => {
  const dir = makeRepo(CARGO);
  const text = realRust().commands.text.split('\n').filter((l) => !l.startsWith('deps =')).join('\n');
  const t = makeTools(ALL);
  const r = run(dir, [], { bin: t.bin, script: installCheck({ commands: text }) });
  assert.match(r.out, /MISSING\s+rust\s+deps\s+.*no "deps" command/);
  assert.match(calls(t), /cargo fmt/);
});

test('a channel that is not a plain toolchain name is never exported', () => {
  for (const channel of ['1.100.1; touch PWNED', '$(touch PWNED)', 'a b', '1.100/x']) {
    const dir = makeRepo(CARGO);
    const t = makeTools(['git']);
    const out = join(t.bin, 'toolchain.out');
    writeFileSync(join(t.bin, 'cargo'), `#!/bin/sh\necho "[$RUSTUP_TOOLCHAIN]" >> "${out}"\nexit 0\n`);
    chmodSync(join(t.bin, 'cargo'), 0o755);
    const versions = realRust().versions.text.replace(/channel = ".*"/, `channel = "${channel}"`);
    const r = run(dir, [], { bin: t.bin, script: installCheck({ versions }) });
    assert.ok(readFileSync(out, 'utf8').split('\n').filter(Boolean).every((l) => l === '[]'), channel);
    assert.match(r.out, /no usable toolchain channel/, channel);
    assert.ok(!existsSync(join(dir, 'PWNED')));
  }
});

test('no versions.toml: the toolchain is left to the environment and the run says so', () => {
  const dir = makeRepo(CARGO);
  const r = run(dir, [], { bin: makeTools(ALL).bin, script: installCheck({ versions: null }) });
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /versions\.toml.*toolchain/i);
});

test('MUTANTS_SCOPE, which the command file tells a repository to set, reaches the mutation command', () => {
  assert.equal(check.childEnv({ MUTANTS_SCOPE: '-p mycrate' }).MUTANTS_SCOPE, '-p mycrate');
});
