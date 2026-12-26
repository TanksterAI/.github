// The two agent hooks: a Stop hook that blocks once while the fast check fails, and an opt-in hook after each edit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHECK, git, makeRepo, makeTools, write } from './helpers.mjs';

const ALL = ['npm', 'python3', 'python', 'ruff', 'mypy', 'pytest', 'mutmut', 'cargo'];
const PKG = { scripts: { 'format:check': 'biome format .', lint: 'biome lint .', typecheck: 'tsc --noEmit', test: 'vitest run' } };
const FILES = { 'package.json': PKG, 'a.ts': 'a', '.gitignore': 'dist/\n' };
const ON = { version: 1, edit_hook: true };

function hook(dir: string, flag: string, input: unknown, tools = makeTools(ALL)) {
  const r = spawnSync(process.execPath, [CHECK, flag], {
    cwd: dir,
    input: typeof input === 'string' ? input : JSON.stringify(input),
    encoding: 'utf8',
    env: { PATH: `${tools.bin}:/usr/bin:/bin`, HOME: process.env.HOME },
  });
  return { code: r.status, out: r.stdout, err: r.stderr, calls: tools.calls() };
}
const failing = () => makeTools(ALL, { failOn: { npm: ['lint'] } });

test('stop hook: nothing changed means nothing runs and the agent may stop', () => {
  const r = hook(makeRepo(FILES), '--stop-hook', {}, failing());
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.calls.length, 0, r.calls.join('\n'));
});

test('stop hook: an edit that was never staged is checked, and a failure blocks with exit 2 on stderr', () => {
  const dir = makeRepo(FILES);
  write(dir, 'a.ts', 'a2');
  const r = hook(dir, '--stop-hook', { stop_hook_active: false }, failing());
  assert.equal(r.code, 2, r.out + r.err);
  assert.match(r.err, /FAIL +typescript +lint/);
  assert.doesNotMatch(r.err, /typecheck/);
});

test('stop hook: a new untracked file and a commit on the branch are both checked', () => {
  const untracked = makeRepo(FILES);
  write(untracked, 'b.ts', 'b');
  assert.equal(hook(untracked, '--stop-hook', {}, failing()).code, 2);
  const committed = makeRepo(FILES);
  git(committed, 'checkout', '-q', '-b', 'topic');
  write(committed, 'a.ts', 'a2');
  git(committed, 'commit', '-qam', 'edit');
  assert.equal(hook(committed, '--stop-hook', {}, failing()).code, 2);
});

test('stop hook: the second time round it says so and lets the agent stop, so it cannot loop', () => {
  const dir = makeRepo(FILES);
  write(dir, 'a.ts', 'a2');
  const r = hook(dir, '--stop-hook', { stop_hook_active: true }, failing());
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(JSON.parse(r.out).systemMessage, /still fails/);
});

test('stop hook: a passing check exits 0 and still gives the size line', () => {
  const dir = makeRepo(FILES);
  git(dir, 'checkout', '-q', '-b', 'topic');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'work');
  write(dir, 'a.ts', 'a2');
  const r = hook(dir, '--stop-hook', {});
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /^size-alarm: /);
});

test('stop hook: a step that could not run is said on stdout, where the person sees it, not passed over', () => {
  const dir = makeRepo({ ...FILES, 'package.json': { scripts: {} } });
  write(dir, 'a.ts', 'a2');
  const r = hook(dir, '--stop-hook', {});
  assert.equal(r.code, 0, r.out + r.err);
  const { systemMessage } = JSON.parse(r.out);
  assert.match(systemMessage, /not checked: typescript format, typescript lint/);
  assert.match(systemMessage, /size-alarm: /);
});

test('stop hook: deleting quality.json alone is still held to the ratchet', () => {
  const dir = makeRepo({ ...FILES, '.github/quality.json': { version: 1, floors: { coverage_lines: 90 } } });
  rmSync(join(dir, '.github/quality.json'));
  const r = hook(dir, '--stop-hook', {});
  assert.equal(r.code, 2, r.out + r.err);
  assert.match(r.err, /ratchet: floors\.coverage_lines was removed/);
});

test('stop hook: input that is not JSON is treated as a first stop', () => {
  const dir = makeRepo(FILES);
  write(dir, 'a.ts', 'a2');
  assert.equal(hook(dir, '--stop-hook', 'not json', failing()).code, 2);
});

const edit = (dir: string, file: string) => ({ tool_name: 'Edit', cwd: dir, tool_input: { file_path: `${dir}/${file}` } });

test('stop hook: a change under a manifest in a subdirectory only is not passed in silence', () => {
  const dir = makeRepo({ 'apps/web/package.json': PKG, 'apps/web/a.ts': 'a' });
  write(dir, 'apps/web/a.ts', 'a2');
  const r = hook(dir, '--stop-hook', {});
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(JSON.parse(r.out).systemMessage, /not checked: every file \(no supported language manifest/);
});

test('stop hook: outside a Git repository the whole directory is checked, not nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hook-nogit-'));
  write(dir, 'package.json', PKG);
  const r = hook(dir, '--stop-hook', {}, failing());
  rmSync(dir, { recursive: true });
  assert.equal(r.code, 2, r.out + r.err);
  assert.match(r.err, /FAIL +typescript +lint/);
});

for (const [manifest, file, lang] of [
  ['package.json', 'apps/api/x.py', 'python'],
  ['pyproject.toml', 'web/a.ts', 'typescript'],
] as const) {
  test(`stop hook: a changed ${lang} file beside another language's manifest is named as unchecked`, () => {
    const inner = lang === 'python' ? 'apps/api/pyproject.toml' : 'web/package.json';
    const dir = makeRepo({ [manifest]: manifest === 'package.json' ? PKG : '[project]\nname = "x"\n', [inner]: '{}', [file]: 'a' });
    write(dir, file, 'a2');
    const r = hook(dir, '--stop-hook', {});
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(JSON.parse(r.out).systemMessage, new RegExp(`${lang} files \\(no manifest`));
  });
}

test('stop hook: strict_missing outside Git does not block on the missing repository, and says so', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hook-nogit-'));
  write(dir, 'package.json', PKG);
  write(dir, '.github/quality.json', { version: 1, strict_missing: true });
  const r = hook(dir, '--stop-hook', {});
  rmSync(dir, { recursive: true });
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(JSON.parse(r.out.slice(r.out.indexOf('{'))).systemMessage, /the ratchet \(not a Git repository\)/);
});

test('edit hook: a file whose manifest is only in a subdirectory is named as unchecked', () => {
  const dir = makeRepo({ '.github/quality.json': ON, 'apps/web/package.json': PKG, 'apps/web/a.ts': 'a' });
  const r = hook(dir, '--edit-hook', { tool_input: { file_path: join(dir, 'apps/web/a.ts') } });
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(JSON.parse(r.out).systemMessage, /not checked: typescript \(no manifest/);
});

test('the kit says where the hooks do not run, wherever it offers them', () => {
  for (const doc of ['../agent-hook.md', '../README.md', '../../template/README.md', '../../sync/README.md']) {
    const text = readFileSync(new URL(doc, import.meta.url), 'utf8').replace(/\s+/g, ' ');
    assert.match(text, /do not run in (claude\.ai )?Project threads or (in )?multi-repository sessions/, doc);
  }
});

test('edit hook: off unless quality.json turns it on', () => {
  const dir = makeRepo(FILES);
  const r = hook(dir, '--edit-hook', edit(dir, 'a.ts'), failing());
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.calls.length, 0, r.calls.join('\n'));
});

test('edit hook: when on, lints and type-checks the edited file and exits 2 on failure', () => {
  const dir = makeRepo({ ...FILES, '.github/quality.json': ON });
  const passed = hook(dir, '--edit-hook', edit(dir, 'a.ts'));
  assert.equal(passed.code, 0, passed.out + passed.err);
  assert.ok(passed.calls.some((c) => c.includes('typecheck')), passed.calls.join('\n'));
  assert.ok(!passed.calls.some((c) => c.includes('run format') || c.includes('vitest')), passed.calls.join('\n'));
  const r = hook(dir, '--edit-hook', edit(dir, 'a.ts'), failing());
  assert.equal(r.code, 2, r.out + r.err);
  assert.match(r.err, /FAIL +typescript/);
});

test('edit hook: switching it off in the working tree does not switch it off, and it says why', () => {
  for (const change of [(dir: string) => write(dir, '.github/quality.json', { version: 1 }), (dir: string) => rmSync(join(dir, '.github/quality.json'))]) {
    const dir = makeRepo({ ...FILES, '.github/quality.json': ON });
    change(dir);
    const r = hook(dir, '--edit-hook', edit(dir, 'a.ts'));
    assert.equal(r.code, 2, r.out + r.err);
    assert.match(r.err, /ratchet: edit_hook was turned off/);
  }
});

test('edit hook: a branch cut before the base turned it on stays off', () => {
  const dir = makeRepo(FILES);
  git(dir, 'checkout', '-q', '-b', 'topic');
  git(dir, 'checkout', '-q', 'main');
  write(dir, '.github/quality.json', ON);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'on');
  git(dir, 'checkout', '-q', 'topic');
  const r = hook(dir, '--edit-hook', edit(dir, 'a.ts'), failing());
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.calls.length, 0, r.calls.join('\n'));
});

test('edit hook: a step that could not run is said on stdout', () => {
  const dir = makeRepo({ ...FILES, '.github/quality.json': ON, 'package.json': { scripts: {} } });
  const r = hook(dir, '--edit-hook', edit(dir, 'a.ts'));
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(JSON.parse(r.out).systemMessage, /not checked: typescript lint, typescript typecheck/);
});

test('edit hook: a file of no checked language, or outside the repository, is left alone', () => {
  const dir = makeRepo({ ...FILES, '.github/quality.json': ON, 'README.md': 'x' });
  for (const input of [edit(dir, 'README.md'), { tool_input: { file_path: '/etc/hosts.ts' } }, {}]) {
    const r = hook(dir, '--edit-hook', input, failing());
    assert.equal(r.code, 0, r.out + r.err);
    assert.equal(r.calls.length, 0, r.calls.join('\n'));
  }
});

test('edit hook: turning it off again loosens the bar, and the ratchet says so', () => {
  const dir = makeRepo({ ...FILES, '.github/quality.json': ON });
  git(dir, 'checkout', '-q', '-b', 'topic');
  write(dir, '.github/quality.json', { version: 1 });
  git(dir, 'commit', '-qam', 'off');
  const r = spawnSync(process.execPath, [CHECK, '--only', 'lint', '--base', 'main'], {
    cwd: dir, encoding: 'utf8', env: { PATH: `${makeTools(ALL).bin}:/usr/bin:/bin`, HOME: process.env.HOME },
  });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /ratchet: edit_hook was turned off/);
});

test('edit hook: a quality.json that is null is reported as invalid, with exit 2', () => {
  const dir = makeRepo({ ...FILES, '.github/quality.json': ON });
  write(dir, '.github/quality.json', 'null');
  const r = hook(dir, '--edit-hook', edit(dir, 'a.ts'));
  assert.equal(r.code, 2, r.out + r.err);
  assert.match(r.err, /quality\.json is invalid/);
});

test('stop hook: an advisory failure is said on stdout and does not block', () => {
  const dir = makeRepo({ ...FILES, '.github/quality.json': { version: 1, advisory: ['mutation', 'lint'] } });
  git(dir, 'checkout', '-q', '-b', 'topic');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'work');
  write(dir, 'a.ts', 'a2');
  const r = hook(dir, '--stop-hook', {}, failing());
  assert.equal(r.code, 0, r.out + r.err);
  const { systemMessage } = JSON.parse(r.out);
  assert.match(systemMessage, /advisory checks failed: typescript lint/);
  assert.doesNotMatch(systemMessage, /not checked/);
});

test('stop hook: a ratchet that could not be verified in Git is said on stdout, and strict_missing still fails', () => {
  for (const [head, code] of [[{ version: 1 }, 0], [{ version: 1, strict_missing: true }, 2]] as const) {
    const dir = makeRepo({ ...FILES, '.github/quality.json': { version: 1, unknown: true } });
    write(dir, '.github/quality.json', head);
    const r = hook(dir, '--stop-hook', {});
    assert.equal(r.code, code, r.out + r.err);
    if (code === 0) assert.match(JSON.parse(r.out).systemMessage, /not checked: the ratchet \(.*is invalid/);
    else assert.match(r.err, /the ratchet could not be verified/);
  }
});

/** A repository whose work, breaking lint, is all committed, on `branch` with no remote to compare it with. */
function committed(branch: 'topic' | 'main', files: Record<string, unknown> = FILES) {
  const dir = makeRepo(files);
  if (branch === 'topic') {
    git(dir, 'branch', '-m', 'main', 'trunk');
    git(dir, 'checkout', '-q', '-b', 'topic');
  }
  write(dir, 'a.ts', 'a2');
  git(dir, 'commit', '-qam', 'edit');
  return dir;
}

test('stop hook: committed work with no base ref passes, and says it was not checked', () => {
  const r = hook(committed('topic'), '--stop-hook', {}, failing());
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(JSON.parse(r.out).systemMessage, /not checked: committed work \(no base to compare with\)/);
});

test('stop hook: commits on a local main with no remote pass, and it says they were not checked', () => {
  const r = hook(committed('main'), '--stop-hook', {}, failing());
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(JSON.parse(r.out).systemMessage, /not checked: any commits already on main \(.*no origin copy/);
});

test('stop hook: strict_missing with no base ref blocks on a clean tree, as it does on a changed one', () => {
  const dir = committed('topic', { ...FILES, '.github/quality.json': { version: 1, strict_missing: true } });
  const r = hook(dir, '--stop-hook', {});
  assert.equal(r.code, 2, r.out + r.err);
  assert.match(r.err, /the ratchet could not be verified/);
});

test('stop hook: strict_missing with a base that shares no history blocks once on a clean tree', () => {
  const dir = makeRepo({ ...FILES, '.github/quality.json': { version: 1, strict_missing: true } });
  git(dir, 'checkout', '-q', '--orphan', 'topic');
  git(dir, 'commit', '-qm', 'unrelated');
  const r = hook(dir, '--stop-hook', {});
  assert.equal(r.code, 2, r.out + r.err);
  assert.match(r.err, /the ratchet could not be verified \(no merge base/);
  const again = hook(dir, '--stop-hook', { stop_hook_active: true });
  assert.equal(again.code, 0, again.out + again.err);
});

test('hooks: a checker that throws exits 2, never 1, and lets a second stop through', () => {
  for (const [flag, input] of [['--stop-hook', {}], ['--edit-hook', 'edit']] as const) {
    const dir = makeRepo({ ...FILES, '.github/quality.json': ON });
    write(dir, 'package.json', 'null');
    const r = hook(dir, flag, input === 'edit' ? edit(dir, 'a.ts') : input);
    assert.equal(r.code, 2, r.out + r.err);
    assert.match(r.err, /the check could not run/);
  }
  const dir = makeRepo(FILES);
  write(dir, 'package.json', 'null');
  const again = hook(dir, '--stop-hook', { stop_hook_active: true });
  assert.equal(again.code, 0, again.out + again.err);
  assert.match(JSON.parse(again.out).systemMessage, /let stop.*the check could not run/);
});

test('stop hook: outside Git a language with no manifest at the root is named, dependencies aside', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hook-nogit-'));
  write(dir, 'package.json', PKG);
  write(dir, 'apps/api/pyproject.toml', '[project]\nname = "x"\n');
  write(dir, 'apps/api/x.py', 'a');
  write(dir, 'node_modules/dep/lib.rs', 'a');
  const r = hook(dir, '--stop-hook', {});
  rmSync(dir, { recursive: true });
  assert.equal(r.code, 0, r.out + r.err);
  const { systemMessage } = JSON.parse(r.out);
  assert.match(systemMessage, /python files \(no manifest for them in this directory\)/);
  assert.doesNotMatch(systemMessage, /rust/);
});

test('stop hook: commits at local main\'s tip, detached or on a new branch, are said to be unchecked', () => {
  for (const move of [['checkout', '-q', '--detach'], ['checkout', '-q', '-b', 'topic']]) {
    const dir = committed('main');
    git(dir, ...move);
    const r = hook(dir, '--stop-hook', {}, failing());
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(JSON.parse(r.out).systemMessage, /not checked: any commits already on main \(.*no origin copy/);
  }
});

test('stop hook: with no merge base, a committed removal of strict_missing still blocks', () => {
  const dir = makeRepo({ ...FILES, '.github/quality.json': { version: 1, strict_missing: true } });
  git(dir, 'checkout', '-q', '--orphan', 'topic');
  write(dir, '.github/quality.json', { version: 1 });
  git(dir, 'commit', '-qam', 'unrelated');
  const r = hook(dir, '--stop-hook', {});
  assert.equal(r.code, 2, r.out + r.err);
  assert.match(r.err, /strict_missing was turned off/);
  assert.match(r.err, /nothing is uncommitted/);
  assert.doesNotMatch(r.err, /files changed here/);
});

test('stop hook: the command it gives for committed work does check that work', () => {
  for (const branch of ['main', 'topic'] as const) {
    const dir = committed(branch);
    const { systemMessage } = JSON.parse(hook(dir, '--stop-hook', {}).out);
    const [, args] = /Run: node standards\/check\/check\.mjs (.*?) \(/.exec(systemMessage) ?? [];
    assert.equal(args, '--full --base <a commit from before this work>', systemMessage);
    const r = spawnSync(process.execPath, [CHECK, '--full', '--base', 'HEAD~1'], {
      cwd: dir, encoding: 'utf8', env: { PATH: `${failing().bin}:/usr/bin:/bin`, HOME: process.env.HOME },
    });
    assert.match(r.stdout, /FAIL +typescript +lint/, r.stdout + r.stderr);
  }
});
