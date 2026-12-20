import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { test } from 'node:test';
import { astGrepCases } from './ast-grep-cases.mjs';
import { exec, lint, ruleIds, scan, walk } from './helpers.mjs';

const rules = ruleIds();
// The fixtures are data in ast-grep-cases.mjs: write them out so the scan sees real files.
const root = mkdtempSync(join(tmpdir(), 'ts-std-ast-grep-cases-'));
for (const { path, text } of astGrepCases) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

/** One scratch copy of every fixture, outside any test directory, scanned once. */
const scratch = mkdtempSync(join(tmpdir(), 'ts-std-ast-grep-'));
cpSync(root, scratch, { recursive: true });
const { findings, status, stderr } = scan(scratch);

const inside = (id, kind) =>
  findings.filter((finding) => finding.file.startsWith(`${join(id, kind)}/`));

test('there are rules to test, and ids are unique', () => {
  assert.ok(rules.length >= 26, `found ${rules.length} rules`);
  assert.equal(new Set(rules.map((rule) => rule.id)).size, rules.length);
});

test('ast-grep ran over the fixtures', () => {
  assert.ok(findings.length > 0, `no findings; status ${status}\n${stderr}`);
});

for (const { id } of rules) {
  test(`${id}: has a failing and a passing fixture`, () => {
    for (const kind of ['bad', 'good']) {
      const dir = join(root, id, kind);
      assert.ok(existsSync(dir), `${dir} exists`);
      assert.ok(walk(dir).length > 0, `${dir} holds files`);
    }
  });

  test(`${id}: fires on its bad fixture`, () => {
    const hits = inside(id, 'bad').filter((finding) => finding.ruleId === id);
    assert.ok(hits.length > 0, `${id} found nothing in its bad fixture`);
  });

  test(`${id}: every file of its bad fixture is caught`, () => {
    const caught = new Set(
      inside(id, 'bad')
        .filter((finding) => finding.ruleId === id)
        .map((finding) => finding.file),
    );
    for (const file of walk(join(root, id, 'bad'))) {
      const path = relative(root, file);
      assert.ok(caught.has(path), `${path} was not caught by ${id}`);
    }
  });

  test(`${id}: stays quiet on its good fixture, under every rule`, () => {
    const hits = inside(id, 'good');
    assert.deepEqual(
      hits.map((finding) => `${finding.ruleId} ${finding.file}:${finding.range.start.line + 1}`),
      [],
    );
  });
}

test('every rule says what is wrong and what to do', () => {
  for (const { id, file } of rules) {
    const text = readFileSync(file, 'utf8');
    const block = text.split(/^---$/m).find((part) => new RegExp(`^id: ${id}$`, 'm').test(part));
    assert.match(block ?? '', /^message:/m, `${id} has a message`);
    assert.match(block ?? '', /^note:/m, `${id} has a note`);
    assert.match(block ?? '', /^severity:/m, `${id} has a severity`);
  }
});

test('the comment rules are rendered from their one source', () => {
  const result = exec(process.execPath, [join(lint, 'ast-grep', 'render-comment-rules.mjs'), '--check']);
  assert.equal(result.status, 0, result.out);
});

test('the comment rules cover every language in the source file', () => {
  const source = JSON.parse(readFileSync(join(lint, 'ast-grep', 'comment-rules.json'), 'utf8'));
  for (const language of source.languages) {
    for (const rule of source.rules) {
      assert.ok(
        rules.some((entry) => entry.id === `${rule.id}${language.suffix}`),
        `${rule.id}${language.suffix} exists`,
      );
    }
  }
});

test('a file the config scopes to tests is not flagged outside tests', () => {
  const outside = findings.filter(
    (finding) =>
      finding.ruleId === 'no-sleep-in-tests' && finding.file.endsWith('wait.ts'),
  );
  assert.deepEqual(outside, []);
});

test('suppressing a rule needs a written reason', () => {
  const bad = findings.filter(
    (finding) =>
      finding.ruleId === 'no-unexplained-ast-grep-ignore' &&
      finding.file.startsWith('no-unexplained-ast-grep-ignore/bad/'),
  );
  assert.equal(bad.length, 1);
});
