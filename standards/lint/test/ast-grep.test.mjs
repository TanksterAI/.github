import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fixtures, lint, ruleIds, scan, walk } from './helpers.mjs';

const rules = ruleIds();
const root = join(fixtures, 'ast-grep');

/** One scratch copy of every fixture, outside any test directory, scanned once. */
const scratch = mkdtempSync(join(tmpdir(), 'ts-std-ast-grep-'));
cpSync(root, scratch, { recursive: true });
const { findings, status, stderr } = scan(scratch);

const inside = (id, kind) =>
  findings.filter((finding) => finding.file.startsWith(`${join(id, kind)}/`));

test('there are rules to test, and ids are unique', () => {
  assert.ok(rules.length >= 17, `found ${rules.length} rules`);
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

// Every language states the ticket-id and banner definitions the same way, so one cannot drift into
// letting through what another refuses. Go's copy is the reference.
const quoted = (language, name) =>
  [
    ...readFileSync(join(lint, 'ast-grep', language, 'rules', `${name}.yml`), 'utf8').matchAll(
      /^\s*(?:- )?regex: '(.+)'$/gm,
    ),
  ].map((match) => match[1]);

for (const name of ['comment-ticket-id', 'comment-banner']) {
  test(`${name}: every Go pattern is used unchanged`, () => {
    const go = quoted('go', name);
    assert.ok(go.length > 0, 'the Go rule states its patterns');
    const own = quoted('typescript', name);
    for (const pattern of go) assert.ok(own.includes(pattern), `missing ${pattern}`);
  });
}

test('a file the config scopes to tests is not flagged outside tests', () => {
  const outside = findings.filter(
    (finding) => finding.ruleId === 'no-sleep-in-tests' && finding.file.endsWith('wait.ts'),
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
