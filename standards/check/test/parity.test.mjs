// The size alarm is a second implementation of the pull request policy's counting. These tests run both on the same
// input, so a rule changed in one and not the other fails here and says which. After a change to the policy:
//   node standards/check/test/refresh.mjs [git ref]   copies limits.json and the built-in defaults
// then port whatever these tests still name.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildCommentTable, classifyText, extensionOf, globToRe, isTest, loadLimits, measureSize, SPEC_FLAGS, SPEC_LISTS } from '../check.mjs';
import { git, makeRepo, realLimits, realPolicy, tempDir, unreachable, write, CHECK } from './helpers.mjs';
import { withDefaultsFrom } from './refresh.mjs';

const PORT = 'pr_policy.py or limits.json changed and check.mjs did not follow';
let shared;
/** The real policy script and limits in one directory, or null where they cannot be read. */
function policyDir() {
  if (shared !== undefined) return shared;
  const policy = realPolicy();
  const { real: limits } = realLimits();
  if (policy === null || limits === null) return (shared = null);
  shared = tempDir('check-parity-');
  writeFileSync(join(shared, 'pr_policy.py'), policy);
  writeFileSync(join(shared, 'limits.json'), limits);
  return shared;
}
const python = (args, opts) => {
  const r = spawnSync('python3', args, { encoding: 'utf8', maxBuffer: 1 << 28, ...opts });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};
/** Runs `body` (which prints JSON) with the policy as `p`, its limits as `limits` and the input as `given`. */
const ask = (dir, body, given = null) => JSON.parse(python(['-c', `import json,re,sys\nsys.dont_write_bytecode = True\nsys.path.insert(0, sys.argv[1])\nimport pr_policy as p\nlimits = json.load(open(sys.argv[1] + "/limits.json", encoding="utf-8"))\ngiven = json.load(sys.stdin)\n${body}`, dir], { input: JSON.stringify(given) }));
const limitsOf = () => JSON.parse(realLimits().real);

// ---- what the policy knows that check.mjs does not

test('the built-in defaults are the ones refresh.mjs copies from limits.json', (t) => {
  if (!policyDir()) return unreachable(t, 'limits.json');
  const source = readFileSync(CHECK, 'utf8');
  assert.ok(withDefaultsFrom(source, limitsOf()) === source, 'limits.json changed: run node standards/check/test/refresh.mjs');
});

// Every top-level key of limits.json is either read by check.mjs or listed here as the policy's alone.
const READ = ['max_source_lines', 'max_changed_lines', 'max_changed_files', 'max_branch_age_days', 'exclude', 'non_source', 'non_source_code_groups', 'generated_by_marker', 'source_extensions', 'max_classify_bytes', 'comment_syntax'];
const POLICY_ONLY = ['_comment', 'target_source_lines', 'target_merge', 'require_test_change', 'tdd_evidence', 'trunk', 'coverage_floor', 'waive_labels', 'release_routes', 'waive_body_prefix', 'waiver_reason_prefix', 'min_waiver_reason_chars', 'min_waiver_reason_distinct_chars', 'placeholder_reasons', 'exempt_authors', 'tests_exempt', 'enforced_rules'];

test('limits.json has no key that nobody decided about', (t) => {
  if (!policyDir()) return unreachable(t, 'limits.json');
  const j = limitsOf();
  assert.deepEqual(Object.keys(j).filter((k) => ![...READ, ...POLICY_ONLY].includes(k)), [], 'new keys in limits.json: does check.mjs have to read them? Then add them to READ or POLICY_ONLY here');
  assert.deepEqual(READ.filter((k) => !(k in j)), [], 'keys check.mjs reads are gone from limits.json');
});

test('both know the same comment_syntax keys, and check.mjs can read the whole table', (t) => {
  const dir = policyDir();
  if (!dir) return unreachable(t, 'pr_policy.py and limits.json');
  const ours = [...SPEC_LISTS, ...SPEC_FLAGS, 'block', 'nested_block'].sort();
  const used = [...new Set(Object.entries(limitsOf().comment_syntax).filter(([k]) => !k.startsWith('_')).flatMap(([, v]) => Object.keys(v)))];
  assert.deepEqual(used.filter((k) => !ours.includes(k)), [], `${PORT}: comment_syntax keys classifyText does not know`);
  assert.deepEqual(ask(dir, 'print(json.dumps(sorted([*p.SPEC_LISTS, *p.SPEC_FLAGS, "block", "nested_block"])))'), ours, `${PORT}: SPEC_LISTS or SPEC_FLAGS`);
  const theirs = ask(dir, 'print(json.dumps(sorted(p.build_comment_table(limits))))');
  assert.deepEqual([...buildCommentTable(limitsOf()).keys()].sort(), theirs, `${PORT}: the extensions of the table`);
});

// ---- the rules about paths and markers

test('both put every path in the same place: globs, tests, extensions', (t) => {
  const dir = policyDir();
  if (!dir) return unreachable(t, 'pr_policy.py and limits.json');
  const j = limitsOf();
  const globs = [...new Set([...Object.values(j.exclude).flat(), ...Object.values(j.non_source).flat(), ...j.generated_by_marker, 'src/**/x.ts', 'a/**', '?.ts', '*.ts'])];
  const fill = (g) => g.replace(/^\//, '').replaceAll('**', 'p/q').replaceAll('*', 'x').replaceAll('?', 'y');
  const names = [...new Set(globs.map(fill))].flatMap((n) => (n.endsWith('/') ? [`${n}f.js`, n.slice(0, -1)] : [n]));
  const paths = [...names, ...names.map((n) => `src/${n}`), ...names.map((n) => `${n}.bak`), 'tests.py', 'src/tests.py', 'E2E/a.ts', 'src/spec/a.ts', 'test/readme.MD', 'a_test.go', 'a.test.TS', '.ts', 'src/.sh', '..a.ts', 'a.b/c', 'Makefile', 'x.D.TS', 'dir\n/vendor/x.js', 'a.ts\n'];
  const theirs = ask(dir, 'import os\nres = [p.glob_re(g) for g in given["globs"]]\nprint(json.dumps([{"path": x, "test": p.is_test(x), "ext": os.path.splitext(x)[1].lower(), "globs": [g for g, r in zip(given["globs"], res) if r.search(x)]} for x in given["paths"]]))', { globs, paths });
  const res = globs.map((g) => [g, globToRe(g)]);
  for (const want of theirs) {
    const got = { path: want.path, test: isTest(want.path), ext: extensionOf(want.path), globs: res.filter(([, re]) => re.test(want.path)).map(([g]) => g) };
    assert.deepEqual(got, want, `${PORT}: ${JSON.stringify(want.path)}`);
  }
});

// ---- the classifier

const SAMPLES = {
  '.ts': [
    '// c\nconst a = 1; // t\n\n/* b\n still */\nconst r = /[/*]/;\nfoo();\nconst s = `x\n// data\n`;\nbar();\n',
    'x = a / b; /* open after code\nstill\n*/\ny();\n',
    'const r = /\\/*/;\nbaz();\n/* never closed\nqux();\n',
    "const q = 'http://x';\nif (x) return /re/.test(s); // c\n// only\n",
    'a = `x ${b ? `y\n// in the inner one\n` : { c: "}" }}\n// in the outer one\n`;\n// c\n',
    'a = `${\n// a comment inside\nb}`;\n// c\n',
    'a = `${b;\n// never closed\n',
    "a = 'one \\\n// still the string';\n// c\n",
    'const f = <T>(x: T) => x;\n// c: not a .tsx file, so no tag\n',
  ],
  '.tsx': ['const a = b < c;\n// c\nconst d = <p>\n// shown text\n</p>;\n', 'f(<>\n// shown\n</>);\n'],
  '.js': ['x = y && <div>\n// shown\n</div>;\n'],
  '.py': ['#!/usr/bin/env python3\n# c\n"""doc\n# inside\n"""\nx = 1  # t\n', "s = '''\n\n# data\n'''\n# c\n", "s = 'a \\\n# data'\n# c\n"],
  '.rs': [
    '/* a /* nested */ still */\nlet s = "hello\n// world";\nlet r = r#"\n// x\n"#;\nlet b = br#"\n// y\n"#;\n',
    "let c = '\"'; // c\nfn f<'a>(x: &'a str) {}\n// only\nlet e = b\"z\";\n",
  ],
  '.sh': ['#!/bin/sh\n# c\ncat <<EOF\n# data\nEOF\ncat <<-X\n\t# data\n\tX\n# c\n'],
  '.go': ['// c\ns := `\n// data\n`\n/* b */\nx := \'"\' // t\n'],
  '.php': ['// c\n$a = "one\n// two";\n', '// c\n$a = <<<X\n// data\nX;\n', '// c\n?>\n// shown\n'],
  '.rb': ['# c\na = "one\n# two"\n', '# c\na = <<~X\n# data\nX\n', '# c\na = %w[\n# x\n]\n', '# c\na = b % c\n# c\na = 5 %é\n# c\n'],
  '.sql': ["-- c\nselect 'one\n-- two';\n", '-- c\ndo $x$\n-- data\n$x$;\n'],
  '.weird': ['// not a comment\n\n# nor this\n'],
};

// Pieces that mean something to one language or another, put together at random but always the same way.
const PIECES = ['//', '/*', '*/', '#', '--', '"', "'", '`', '${', '{', '}', '\\', '\\\n', '\n', '\n', '\n', ' ', '\t', '/', '<', '<p>', '</p>', '<>', '>', '<<EOF', '<<-EOF', "<<'EOF'", 'EOF', '\nEOF\n', '<<<', '<<~X', '?>', '$$', '$x$', '%w[', '%(', '%', ']', '[', '(', ')', ';', '=', ',', 'return', 'a', 'b', 'r"', 'br#"', '"#', '"""', "'''", '#!', '<!--', '-->', '\r', '\u00e9', '\u{1f600}', '\u0085', '\ufeff', '\x1c', '0'];
function random(seed) {
  let x = seed;
  return () => { x = (Math.imul(x, 1664525) + 1013904223) >>> 0; return x / 2 ** 32; };
}
const madeUp = (seed) => {
  const next = random(seed);
  return Array.from({ length: 4 + Math.floor(next() * 36) }, () => PIECES[Math.floor(next() * PIECES.length)]).join('');
};
const show = (text, ours, theirs) => text.split('\n').slice(0, theirs.length).map((l, i) => `${ours[i] === theirs[i] ? ' ' : '>'} policy ${theirs[i]}, check ${ours[i]}: ${JSON.stringify(l)}`).join('\n');

function compare(dir, cases) {
  const table = buildCommentTable(limitsOf());
  const theirs = ask(dir, 't = p.build_comment_table(limits)\nprint(json.dumps([p.classify_text(c["text"], t.get(c["ext"])) for c in given]))', cases);
  const differs = cases.flatMap((c, i) => {
    const ours = classifyText(c.text, table.get(c.ext) ?? null);
    return JSON.stringify(ours) === JSON.stringify(theirs[i]) ? [] : [{ ...c, ours, theirs: theirs[i] }];
  }).sort((a, b) => a.text.length - b.text.length);
  if (differs.length) assert.fail(`${PORT}: classify_text and classifyText disagree on ${differs.length} of ${cases.length} texts. The shortest (${differs[0].ext}):\n${show(differs[0].text, differs[0].ours, differs[0].theirs)}`);
  return theirs;
}

test('both classify every line of the same text the same way', (t) => {
  const dir = policyDir();
  if (!dir) return unreachable(t, 'pr_policy.py and limits.json');
  const cases = Object.entries(SAMPLES).flatMap(([ext, texts]) => texts.map((text) => ({ ext, text })));
  const theirs = compare(dir, cases);
  assert.ok(theirs.flat().includes('comment') && theirs.flat().includes('source'), 'the samples exercise both');
});

test('both classify made-up text the same way, in every language of the table', (t) => {
  const dir = policyDir();
  if (!dir) return unreachable(t, 'pr_policy.py and limits.json');
  const cases = [...buildCommentTable(limitsOf()).keys()].flatMap((ext, e) => Array.from({ length: 400 }, (_, i) => ({ ext, text: madeUp(e * 1000 + i + 1) })));
  const theirs = compare(dir, cases);
  const kinds = theirs.flat();
  for (const k of ['source', 'comment', 'blank']) assert.ok(kinds.filter((x) => x === k).length > 500, `the made-up text holds enough ${k} lines`);
});

// ---- the whole count

test('both count the same source and total lines on the same branch', (t) => {
  const dir = policyDir();
  if (!dir) return unreachable(t, 'pr_policy.py and limits.json');
  const old = 'a\nb\nc\n';
  const repo = makeRepo({ 'README.md': 'x\n', 'src/old.ts': old, 'src/move.ts': 'm\nn\no\n', 'src/space.ts': old, 'src/dropped.gen.ts': '// @generated\nx\n' });
  git(repo, 'checkout', '-q', '-b', 'topic');
  const deep = (n) => `${'x\n'.repeat(n)}// @generated\n`;
  const files = {
    'src/a.ts': '// c\nconst a = 1;\n\n/* b */\n', 'src/tests/prod.ts': 'x\ny\n', 'tests/t.ts': 'x\n', 'src/a.test.ts': 'x\n',
    'src/api.generated.ts': '// @generated\nx\n', 'src/hand.generated.ts': 'x\ny\n', 'docs/g.md': 'a\nb\n', 'docs/handler.ts': 'h\n',
    'src/line20.gen.ts': deep(19), 'src/line21.gen.ts': deep(20),
    'fixtures/f.json': '{}\n', 'dist/out.js': 'o\n', 'package-lock.json': '{}\n', 'Makefile': 'all:\n\techo\n', 'nul.ts': 'x\0\ny\n',
    'coverage/c.js': 'c\n', 'src/coverage/c.ts': 'c\n', 'vendor/v.go': 'v\n', 'pkg/vendor/v.go': 'v\n', 'e2e/vendor/v.js': 'v\n', 'app.min.js': 'm\n', 'my.lock': 'l\n', 'flake.lock': 'l\n',
    'src/ui.tsx': 'const a = <p>\n// shown\n</p>;\n', 'src/t.mts': '// c\nx\n', 'src/.sh': '# c\n', 'src/bom.py': '\ufeff# c\n',
    'blob.bin': Buffer.from([0xff, 0, 10]), 'text.dat': 'x\0\ny\n', 'src/old.ts': 'a\n  b\nchanged\n', 'src/space.ts': 'a\n  b\nc\n', '.gitattributes': 'hidden.ts -diff\n', 'hidden.ts': 'h\ni\n',
  };
  for (const [rel, content] of Object.entries(files)) {
    write(repo, rel, '');
    writeFileSync(join(repo, rel), content);
  }
  git(repo, 'mv', 'src/move.ts', 'src/moved.ts');
  git(repo, 'rm', '-q', 'src/dropped.gen.ts');
  git(repo, 'add', '-A', '-f');
  git(repo, 'commit', '-qm', 'work');
  const out = python([join(dir, 'pr_policy.py'), 'check', '--base', 'main', '--head', 'HEAD', '--lane', 'advisory', '--json'], { cwd: repo, env: { PATH: process.env.PATH, HOME: repo } });
  const theirs = JSON.parse(out.trim().split('\n').at(-1)).stats;
  const lim = loadLimits(repo, join(dir, 'none'), 'main');
  assert.equal(lim.source, 'default', 'no limits file: the built-in tables are what is compared');
  const table = buildCommentTable(limitsOf());
  const ours = measureSize(repo, 'main', { ...lim, table });
  assert.ok(theirs.source_lines > 0 && theirs.changed_lines > theirs.source_lines, JSON.stringify(theirs));
  assert.deepEqual(
    { source: ours.source, total: ours.total, comment: ours.comment, blank: ours.blank, files: ours.files },
    { source: theirs.source_lines, total: theirs.changed_lines, comment: theirs.comment_lines, blank: theirs.blank_lines, files: theirs.changed_files },
    PORT,
  );
});
