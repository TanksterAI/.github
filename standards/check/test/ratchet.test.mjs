import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeRepo, makeTools, run, git, write, TS_PKG, TS_FULL } from './helpers.mjs';

const check = await import(join(dirname(fileURLToPath(import.meta.url)), '..', 'check.mjs'));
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

// ---- a base without a quality.json: the first one is held to the built-in defaults

function adoption(head, pkg = TS_FULL) {
  const dir = makeRepo({ 'package.json': pkg });
  git(dir, 'checkout', '-q', '-b', 'topic');
  write(dir, '.github/quality.json', JSON.stringify(head)); commit(dir);
  return dir;
}

test('a first quality.json that loosens nothing is accepted, enforced or not', () => {
  for (const head of [q({}), q({ floors: { coverage_lines: 10 } }), q({ advisory: ['mutation'], skip: [], lint_scope: 'all' }), q({ strict_missing: true, advisory: [] }), q({ lint_profile: 'repo', lint_scope: 'all', trunk: true })]) {
    for (const args of [[], ['--enforce']]) {
      const r = run(adoption(head), ['--base', 'main', ...args], { bin: makeTools(ALL).bin });
      assert.equal(r.code, 0, JSON.stringify(head) + r.all);
      assert.match(r.out, /note: no \.github\/quality\.json at the base commit: this one is held to the built-in defaults/);
      assert.doesNotMatch(r.all, /NOT VERIFIED/);
    }
  }
});

test('a first quality.json cannot skip or soften a step, or (enforced) turn strict_missing off', () => {
  for (const [head, want] of [[q({ skip: [...check.STEPS] }), /ratchet: skip gained "test"/], [q({ advisory: ['test'] }), /ratchet: advisory gained "test"/]]) {
    for (const args of [[], ['--enforce']]) {
      const t = makeTools(ALL);
      const r = run(adoption(head), ['--base', 'main', ...args], { bin: t.bin });
      assert.equal(r.code, 1, JSON.stringify(head) + r.all);
      assert.match(r.out, want);
      assert.ok(t.calls().some((c) => c.includes('test:coverage')), 'the suite still runs');
    }
  }
  const off = adoption(q({ strict_missing: false }));
  assert.equal(run(off, ['--base', 'main'], { bin: makeTools(ALL).bin }).code, 0, 'false is the default outside --enforce');
  assert.match(run(off, ['--base', 'main', '--enforce'], { bin: makeTools(ALL).bin }).out, /strict_missing was turned off/);
});

test('a first quality.json may choose lint_scope diff, which lints only what changed', () => {
  const dir = makeRepo({ 'package.json': TS_FULL, 'old.ts': 'o', 'a.ts': 'a' });
  git(dir, 'checkout', '-q', '-b', 'topic');
  write(dir, '.github/quality.json', JSON.stringify(q({ lint_scope: 'diff' }))); write(dir, 'a.ts', 'a2'); commit(dir);
  const t = makeTools(ALL);
  const r = run(dir, ['--enforce', '--base', 'main'], { bin: t.bin });
  assert.equal(r.code, 0, r.all);
  const lint = t.calls().find((c) => c.includes('biome lint'));
  assert.match(lint, /a\.ts/);
  assert.doesNotMatch(lint, /old\.ts/);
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

// ---- the ratchet must not fail open silently

test('an unresolvable base is said loudly: WARN by default, exit 0', () => {
  const dir = makeRepo({ 'package.json': TS_PKG, '.github/quality.json': q({ floors: { coverage_lines: 80 } }) });
  const r = run(dir, [], { bin: makeTools(ALL).bin, env: { GITHUB_BASE_REF: 'nope' } });
  assert.equal(r.code, 0, r.all);
  assert.match(r.all, /ratchet NOT VERIFIED.*"nope".*cannot be resolved/);
});

test('an unresolvable base fails the enforce lane with exit 2', () => {
  const dir = makeRepo({ 'package.json': TS_PKG, '.github/quality.json': q({ floors: { coverage_lines: 80 } }) });
  const r = run(dir, ['--enforce'], { bin: makeTools(ALL).bin, env: { GITHUB_BASE_REF: 'nope' } });
  assert.equal(r.code, 2, r.all);
  assert.match(r.all, /ratchet NOT VERIFIED/);
  assert.match(r.all, /result: FAIL/);
});

test('an unresolvable base is advisory-safe: --enforce --advisory warns and exits 0', () => {
  const dir = makeRepo({ 'package.json': TS_PKG });
  const r = run(dir, ['--enforce', '--advisory', '--base', 'nope'], { bin: makeTools(ALL).bin });
  assert.equal(r.code, 0, r.all);
  assert.match(r.all, /ratchet NOT VERIFIED/);
});

test('the json output records that the ratchet was not verified', () => {
  const dir = makeRepo({ 'package.json': TS_PKG });
  const j = JSON.parse(run(dir, ['--json', '--base', 'nope'], { bin: makeTools(ALL).bin }).out);
  assert.equal(j.ratchet.verified, false);
  assert.match(j.ratchet.reason, /cannot be resolved/);
});

test('a base quality.json that fails validation is not trusted silently: WARN, and exit 2 when enforced', () => {
  const dir = repoWithBase({ version: 1, surprise: true });
  write(dir, '.github/quality.json', JSON.stringify(q({ floors: { coverage_lines: 1 } }))); commit(dir);
  const warn = run(dir, ['--base', 'main'], { bin: makeTools(ALL).bin });
  assert.equal(warn.code, 0, warn.all);
  assert.match(warn.all, /ratchet NOT VERIFIED.*invalid/);
  assert.equal(run(dir, ['--enforce', '--base', 'main'], { bin: makeTools(ALL).bin }).code, 2);
});

test('a base quality.json that is not JSON is the same: loud, exit 2 when enforced', () => {
  const dir = repoWithBase('{ nope');
  write(dir, '.github/quality.json', JSON.stringify(q({}))); commit(dir);
  const r = run(dir, ['--enforce', '--base', 'main'], { bin: makeTools(ALL).bin });
  assert.equal(r.code, 2);
  assert.match(r.all, /not valid JSON/);
});

test('a verifiable ratchet under --enforce does not exit 2', () => {
  const dir = repoWithBase(q({ floors: { coverage_lines: 70 } }));
  write(dir, 'package.json', TS_FULL);
  write(dir, '.github/quality.json', JSON.stringify(q({ floors: { coverage_lines: 80 } }))); commit(dir);
  const r = run(dir, ['--enforce', '--base', 'main'], { bin: makeTools(ALL).bin });
  assert.equal(r.code, 0, r.all);
  assert.doesNotMatch(r.all, /NOT VERIFIED/);
});

// ---- false positive: base says advisory [] and head omits the key

test('base with an explicit empty advisory list and a head that omits the key is not a loosening', () => {
  const dir = repoWithBase(q({ advisory: [] }));
  write(dir, '.github/quality.json', JSON.stringify(q({}))); commit(dir);
  const r = run(dir, ['--base', 'main', '--json'], { bin: makeTools(ALL).bin });
  assert.equal(r.code, 0, r.all);
  assert.deepEqual(JSON.parse(r.out).effective.advisory, []);
});

test('the unit: ratchet() does not report advisory gained when the head omits it', () => {
  assert.deepEqual(check.ratchet({ version: 1, advisory: [] }, { version: 1 }).violations, []);
  assert.ok(check.ratchet({ version: 1, advisory: [] }, { version: 1, advisory: ['mutation'] }).violations.length, 'an explicit gain is still caught');
});

// ---- the commit under review: its id comes from the CI context, so an earlier step cannot change what is judged

const floor = (n) => q({ floors: { coverage_lines: n } });
/** A pull request's merge commit that lowers the floor from 80 to 50, checked out as CI has it. */
function reviewed() {
  const dir = repoWithBase(floor(80));
  write(dir, '.github/quality.json', JSON.stringify(floor(50))); commit(dir);
  git(dir, 'checkout', '-q', '-b', 'merge', 'main');
  git(dir, 'merge', '-q', '--no-ff', '-m', 'merge', 'topic');
  return { dir, sha: git(dir, 'rev-parse', 'HEAD') };
}
const inCi = ({ dir, sha }) =>
  run(dir, ['--enforce'], { bin: makeTools(ALL).bin, env: { CHECK_COMMIT: sha, GITHUB_EVENT_NAME: 'pull_request', GITHUB_BASE_REF: 'main' } });
const LOWERED = /ratchet.*floors\.coverage_lines fell from 80 to 50/;

for (const [name, tamper] of [
  ['rewrites quality.json', (dir) => write(dir, '.github/quality.json', JSON.stringify(floor(80)))],
  ['deletes quality.json', (dir) => git(dir, 'rm', '-q', '.github/quality.json')],
  ['commits over the checkout', (dir) => { write(dir, '.github/quality.json', JSON.stringify(floor(80))); commit(dir); }],
  ['moves the base branch onto the change', (dir) => git(dir, 'update-ref', 'refs/heads/main', 'HEAD')],
  ['replaces the commit under review', (dir) => git(dir, 'replace', 'HEAD', 'main')],
]) {
  test(`in CI, a step that ${name} does not move the bar`, () => {
    const pr = reviewed();
    tamper(pr.dir);
    const r = inCi(pr);
    assert.equal(r.code, 1, r.all);
    assert.match(r.all, LOWERED);
  });
}

test('in CI, a commit under review that is not in the clone fails closed', () => {
  const { dir } = reviewed();
  const r = inCi({ dir, sha: 'a'.repeat(40) });
  assert.equal(r.code, 2, r.all);
});

// A rebase merge queue replays a pull request commit by commit: the last one's parent is its own, not the base.
function queued(base) {
  const dir = repoWithBase(floor(80));
  const main = git(dir, 'rev-parse', 'main');
  write(dir, '.github/quality.json', JSON.stringify(floor(50))); commit(dir);
  write(dir, 'note.txt', 'x'); commit(dir);
  return run(dir, ['--enforce'], { bin: makeTools(ALL).bin, env: { CHECK_COMMIT: git(dir, 'rev-parse', 'HEAD'), CHECK_BASE: base ?? main, GITHUB_EVENT_NAME: 'merge_group' } });
}

test('in a merge queue, every commit since the base the queue names is judged', () => {
  const r = queued();
  assert.equal(r.code, 1, r.all);
  assert.match(r.all, LOWERED);
});

test('in a merge queue, a named base that is not in the clone fails closed', () => {
  const r = queued('a'.repeat(40));
  assert.equal(r.code, 2, r.all);
});

test('in a merge queue with no base named, the first parent is not taken for it', () => {
  const r = queued('');
  assert.equal(r.code, 1, r.all);
  assert.match(r.all, LOWERED);
});
