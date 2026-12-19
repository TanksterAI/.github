import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeRepo, makeTools, run, git, write, TS_PKG } from './helpers.mjs';

const ALL = ['npm', 'python3', 'python'];
const q = (o) => ({ version: 1, ...o });

function repoWithBase(baseQ) {
  const dir = makeRepo({ 'package.json': TS_PKG, '.github/quality.json': baseQ });
  git(dir, 'checkout', '-q', '-b', 'topic');
  return dir;
}
const commit = (dir) => { git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'edit'); };

test('raising a floor is fine', () => {
  const dir = repoWithBase(q({ floors: { coverage_lines: 70 } }));
  write(dir, '.github/quality.json', JSON.stringify(q({ floors: { coverage_lines: 80 } }))); commit(dir);
  const r = run(dir, ['--base', 'main'], { bin: makeTools(ALL).bin });
  assert.equal(r.code, 0, r.all);
});

test('lowering a floor below the base commit fails, even if the head file allows it', () => {
  const dir = repoWithBase(q({ floors: { coverage_lines: 80, mutation_score_min: 60 } }));
  write(dir, '.github/quality.json', JSON.stringify(q({ floors: { coverage_lines: 50, mutation_score_min: 60 } }))); commit(dir);
  const r = run(dir, ['--base', 'main'], { bin: makeTools(ALL).bin });
  assert.equal(r.code, 1);
  assert.match(r.all, /ratchet.*floors\.coverage_lines.*80.*50/);
});

test('removing a floor the base had counts as lowering it', () => {
  const dir = repoWithBase(q({ floors: { coverage_lines: 80 } }));
  write(dir, '.github/quality.json', JSON.stringify(q({}))); commit(dir);
  assert.equal(run(dir, ['--base', 'main'], { bin: makeTools(ALL).bin }).code, 1);
});

test('the base value is what is enforced: the effective floor is the higher of the two', () => {
  const dir = repoWithBase(q({ floors: { coverage_lines: 90 } }));
  write(dir, '.github/quality.json', JSON.stringify(q({ floors: { coverage_lines: 10 } }))); commit(dir);
  const r = run(dir, ['--base', 'main', '--json'], { bin: makeTools(ALL).bin });
  assert.equal(JSON.parse(r.out).effective.floors.coverage_lines, 90);
});

test('adding to skip, or to advisory, loosens and fails', () => {
  const dir = repoWithBase(q({ advisory: [], skip: [] }));
  write(dir, '.github/quality.json', JSON.stringify(q({ advisory: ['test'], skip: ['lint'] }))); commit(dir);
  const r = run(dir, ['--base', 'main'], { bin: makeTools(ALL).bin });
  assert.equal(r.code, 1);
  assert.match(r.all, /ratchet.*skip.*lint/);
  assert.match(r.all, /ratchet.*advisory.*test/);
});

test('strict_missing cannot go from true to false', () => {
  const dir = repoWithBase(q({ strict_missing: true }));
  write(dir, '.github/quality.json', JSON.stringify(q({ strict_missing: false }))); commit(dir);
  assert.equal(run(dir, ['--base', 'main'], { bin: makeTools(ALL).bin }).code, 1);
});

test('lint_scope may go from diff to all, never back', () => {
  const dir = repoWithBase(q({ lint_scope: 'all' }));
  write(dir, '.github/quality.json', JSON.stringify(q({ lint_scope: 'diff' }))); commit(dir);
  assert.equal(run(dir, ['--base', 'main'], { bin: makeTools(ALL).bin }).code, 1);
});

test('base without a quality.json: nothing to ratchet against', () => {
  const dir = makeRepo({ 'package.json': TS_PKG });
  git(dir, 'checkout', '-q', '-b', 'topic');
  write(dir, '.github/quality.json', JSON.stringify(q({ floors: { coverage_lines: 10 } }))); commit(dir);
  assert.equal(run(dir, ['--base', 'main'], { bin: makeTools(ALL).bin }).code, 0);
});

test('base taken from GITHUB_BASE_REF when --base is absent', () => {
  const dir = repoWithBase(q({ floors: { coverage_lines: 80 } }));
  write(dir, '.github/quality.json', JSON.stringify(q({ floors: { coverage_lines: 1 } }))); commit(dir);
  const r = run(dir, [], { bin: makeTools(ALL).bin, env: { GITHUB_BASE_REF: 'main' } });
  assert.equal(r.code, 1);
});

test('unstaged local edits to quality.json are judged against HEAD when no base exists', () => {
  const dir = makeRepo({ 'package.json': TS_PKG, '.github/quality.json': q({ floors: { coverage_lines: 80 } }) });
  write(dir, '.github/quality.json', JSON.stringify(q({ floors: { coverage_lines: 5 } })));
  assert.equal(run(dir, [], { bin: makeTools(ALL).bin }).code, 1);
});

test('an invalid quality.json is a config error (exit 2) naming the problem', () => {
  for (const bad of ['{ nope', JSON.stringify({ version: 1, floors: { coverage_lines: 'high' } }), JSON.stringify({ version: 1, surprise: 1 })]) {
    const dir = makeRepo({ 'package.json': TS_PKG, '.github/quality.json': bad });
    const r = run(dir, [], { bin: makeTools(ALL).bin });
    assert.equal(r.code, 2, bad);
    assert.match(r.all, /quality\.json/);
  }
});
