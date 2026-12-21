// The size alarm is a second implementation of the pull request policy's counting. These tests run both on the same
// input, so a rule changed in one and not the other fails here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildCommentTable, classifyText, loadLimits, measureSize } from '../check.mjs';
import { git, makeRepo, realLimits, realPolicy, unreachable, write } from './helpers.mjs';

function policyDir() {
  const policy = realPolicy();
  const { real: limits } = realLimits();
  if (policy === null || limits === null) return null;
  const dir = mkdtempSync(join(tmpdir(), 'check-parity-'));
  writeFileSync(join(dir, 'pr_policy.py'), policy);
  writeFileSync(join(dir, 'limits.json'), limits);
  return dir;
}
const python = (args, opts) => {
  const r = spawnSync('python3', args, { encoding: 'utf8', ...opts });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};

const SAMPLES = {
  '.ts': [
    '// c\nconst a = 1; // t\n\n/* b\n still */\nconst r = /[/*]/;\nfoo();\nconst s = `x\n// data\n`;\nbar();\n',
    'x = a / b; /* open after code\nstill\n*/\ny();\n',
    'const r = /\\/*/;\nbaz();\n/* never closed\nqux();\n',
    "const q = 'http://x';\nif (x) return /re/.test(s); // c\n// only\n",
  ],
  '.py': ['#!/usr/bin/env python3\n# c\n"""doc\n# inside\n"""\nx = 1  # t\n', "s = '''\n\n# data\n'''\n# c\n"],
  '.rs': [
    '/* a /* nested */ still */\nlet s = "hello\n// world";\nlet r = r#"\n// x\n"#;\nlet b = br#"\n// y\n"#;\n',
    "let c = '\"'; // c\nfn f<'a>(x: &'a str) {}\n// only\nlet e = b\"z\";\n",
  ],
  '.sh': ['#!/bin/sh\n# c\ncat <<EOF\n# data\nEOF\ncat <<-X\n\t# data\n\tX\n# c\n'],
  '.go': ['// c\ns := `\n// data\n`\n/* b */\nx := \'"\' // t\n'],
  '.weird': ['// not a comment\n\n# nor this\n'],
};

test('both classify every line of the same text the same way', (t) => {
  const dir = policyDir();
  if (!dir) return unreachable(t, 'pr_policy.py and limits.json');
  const table = buildCommentTable(JSON.parse(realLimits().real));
  const cases = Object.entries(SAMPLES).flatMap(([ext, texts]) => texts.map((text) => ({ ext, text })));
  const script = 'import json,sys\nsys.path.insert(0, sys.argv[1])\nimport pr_policy as p\nt = p.build_comment_table(json.load(open(sys.argv[1] + "/limits.json")))\nprint(json.dumps([p.classify_text(c["text"], t.get(c["ext"])) for c in json.load(sys.stdin)]))';
  const theirs = JSON.parse(python(['-c', script, dir], { input: JSON.stringify(cases) }));
  assert.ok(theirs.flat().includes('comment') && theirs.flat().includes('source'), 'the samples exercise both');
  cases.forEach((c, i) => assert.deepEqual(classifyText(c.text, table.get(c.ext) ?? null), theirs[i], `${c.ext}: ${JSON.stringify(c.text)}`));
});

test('both count the same source and total lines on the same branch', (t) => {
  const dir = policyDir();
  if (!dir) return unreachable(t, 'pr_policy.py and limits.json');
  const repo = makeRepo({ 'README.md': 'x\n', 'src/old.ts': 'a\nb\nc\n', 'src/move.ts': 'm\nn\no\n' });
  git(repo, 'checkout', '-q', '-b', 'topic');
  const files = {
    'src/a.ts': '// c\nconst a = 1;\n\n/* b */\n', 'src/tests/prod.ts': 'x\ny\n', 'tests/t.ts': 'x\n', 'src/a.test.ts': 'x\n',
    'src/api.generated.ts': '// @generated\nx\n', 'src/hand.generated.ts': 'x\ny\n', 'docs/g.md': 'a\nb\n', 'docs/handler.ts': 'h\n',
    'fixtures/f.json': '{}\n', 'dist/out.js': 'o\n', 'package-lock.json': '{}\n', 'Makefile': 'all:\n\techo\n', 'nul.ts': 'x\0\ny\n',
    'blob.bin': Buffer.from([0xff, 0, 10]), 'text.dat': 'x\0\ny\n', 'src/old.ts': 'a\n  b\nchanged\n', '.gitattributes': 'hidden.ts -diff\n', 'hidden.ts': 'h\ni\n',
  };
  for (const [rel, content] of Object.entries(files)) {
    write(repo, rel, '');
    writeFileSync(join(repo, rel), content);
  }
  git(repo, 'mv', 'src/move.ts', 'src/moved.ts');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'work');
  const out = python([join(dir, 'pr_policy.py'), 'check', '--base', 'main', '--head', 'HEAD', '--lane', 'advisory', '--json'], { cwd: repo, env: { PATH: process.env.PATH, HOME: repo } });
  const theirs = JSON.parse(out.trim().split('\n').at(-1)).stats;
  const lim = loadLimits(repo, join(dir, 'none'), 'main');
  assert.equal(lim.source, 'default', 'no limits file: the built-in tables are what is compared');
  const table = buildCommentTable(JSON.parse(realLimits().real));
  const ours = measureSize(repo, 'main', { ...lim, table });
  assert.ok(theirs.source_lines > 0 && theirs.changed_lines > theirs.source_lines, JSON.stringify(theirs));
  assert.deepEqual(
    { source: ours.source, total: ours.total, comment: ours.comment, blank: ours.blank, files: ours.files },
    { source: theirs.source_lines, total: theirs.changed_lines, comment: theirs.comment_lines, blank: theirs.blank_lines, files: theirs.changed_files },
  );
});
