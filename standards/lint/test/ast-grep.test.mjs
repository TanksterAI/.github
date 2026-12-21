import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { cases } from './ast-grep.cases.mjs';
import { bin, lint, own, ruleIds, scan, sgConfig } from './helpers.mjs';

const rules = ruleIds();
const scratch = own(mkdtempSync(join(tmpdir(), 'ts-std-ast-grep-')));

/** Saves every snippet in a folder of its own and says where it went. */
const saved = Object.entries(cases).flatMap(([id, kinds]) =>
  Object.entries(kinds).flatMap(([kind, snippets]) =>
    snippets.map((snippet, index) => {
      const [name, text] = Array.isArray(snippet) ? snippet : ['case.ts', snippet];
      const file = join(id, `${kind}-${index}`, name);
      mkdirSync(dirname(join(scratch, file)), { recursive: true });
      writeFileSync(join(scratch, file), text);
      return { id, kind, file, text };
    }),
  ),
);
const { findings } = scan(scratch);
const firing = (id) =>
  new Set(findings.filter((finding) => finding.ruleId === id).map((finding) => finding.file));

test('every shipped rule has cases and every case names a shipped rule', () => {
  assert.deepEqual(rules.map((rule) => rule.id).sort(), Object.keys(cases).sort());
  for (const { id, file } of rules) assert.equal(basename(file), `${id}.yml`);
});

for (const id of Object.keys(cases)) {
  const mine = saved.filter((entry) => entry.id === id);

  test(`${id}: catches every bad snippet`, () => {
    const caught = firing(id);
    const missed = mine.filter((entry) => entry.kind === 'bad' && !caught.has(entry.file));
    assert.ok(mine.some((entry) => entry.kind === 'bad'));
    assert.deepEqual(
      missed.map((entry) => `${entry.file}: ${entry.text}`),
      [],
    );
  });

  test(`${id}: every good snippet passes every rule`, () => {
    const good = new Set(mine.filter((entry) => entry.kind === 'good').map((entry) => entry.file));
    assert.ok(good.size > 0);
    const wrong = findings.filter((finding) => good.has(finding.file));
    assert.deepEqual(
      wrong.map((finding) => `${finding.ruleId} ${finding.file}`),
      [],
    );
  });
}

// Every language states the ticket-id and banner definitions the same way, so one cannot drift into
// letting through what another refuses. Go's copy is the reference.
const quoted = (language, name) =>
  [
    ...readFileSync(join(lint, 'ast-grep', language, 'rules', `${name}.yml`), 'utf8').matchAll(
      /^\s*(?:- )?regex: '(.+)'$/gm,
    ),
  ].map((match) => match[1]);

const goPatterns = new Set(
  ['comment-ticket-id', 'comment-banner'].flatMap((name) => quoted('go', name)),
);

/** The alternatives of every group in a regular expression, as [start, end] pairs per group. */
const groupsOf = (source) => {
  const closed = [];
  const open = [{ start: 0, bars: [] }];
  let inClass = false;
  for (let at = 0; at < source.length; at += 1) {
    const char = source[at];
    if (char === '\\') at += 1;
    else if (inClass) inClass = char !== ']';
    else if (char === '[') inClass = true;
    else if (char === '|') open.at(-1).bars.push(at);
    else if (char === '(') {
      const prefix = /^\(\?[a-z]*:/.exec(source.slice(at))?.[0] ?? '(';
      open.push({ start: at + prefix.length, bars: [] });
    } else if (char === ')') closed.push({ ...open.pop(), end: at });
  }
  return [...closed, { ...open[0], end: source.length }]
    .filter((group) => group.bars.length > 0)
    .map(({ start, bars, end }) => {
      const edges = [start - 1, ...bars, end];
      return edges.slice(1).map((edge, index) => [edges[index] + 1, edge]);
    });
};

/** `source` without one alternative, for every alternative of every group. */
const regexMutants = (source) =>
  groupsOf(source).flatMap((group) =>
    group.map(([start, end], index) =>
      index === 0
        ? source.slice(0, start) + source.slice(end + 1)
        : source.slice(0, start - 1) + source.slice(end),
    ),
  );

/** A rule file without one of its list items, or without one alternative of one pattern. */
const mutantsOf = (text) => {
  const rows = text.split('\n');
  return rows.flatMap((row, at) => {
    const found = [];
    const item = /^(\s*)- /.exec(row);
    if (item) {
      const next = rows.findIndex((other, n) => n > at && !other.startsWith(`${item[1]} `));
      found.push([...rows.slice(0, at), ...rows.slice(next < 0 ? rows.length : next)].join('\n'));
    }
    const pattern = /^(\s*(?:- )?regex: ')(.+)'$/.exec(row);
    // A pattern taken from Go is compared with Go's copy below and proven there.
    if (pattern && !goPatterns.has(pattern[2])) {
      for (const changed of regexMutants(pattern[2])) {
        found.push(
          [...rows.slice(0, at), `${pattern[1]}${changed}'`, ...rows.slice(at + 1)].join('\n'),
        );
      }
    }
    return found.map((source) => ({ source, row: row.trim(), at: at + 1 }));
  });
};

/** The files of one rule's cases that a changed copy of the rule still catches. */
const scanMutant = (id, source) => {
  const dir = own(mkdtempSync(join(tmpdir(), 'ts-std-mutant-')));
  mkdirSync(join(dir, 'rules'));
  cpSync(sgConfig, join(dir, 'sgconfig.yml'));
  writeFileSync(join(dir, 'rules', `${id}.yml`), source);
  return new Promise((resolve, reject) => {
    execFile(
      bin('ast-grep'),
      ['scan', '-c', join(dir, 'sgconfig.yml'), '--json=stream', id],
      { cwd: scratch, maxBuffer: 2 ** 26 },
      // biome-ignore lint/complexity/useMaxParams: the shape Node calls it with
      (error, stdout, stderr) => {
        const rows = stdout.split('\n').filter(Boolean);
        if (error && rows.length === 0 && !/Scan succeeded/.test(stderr)) reject(new Error(stderr));
        else resolve(new Set(rows.map((row) => JSON.parse(row).file)));
      },
    );
  });
};

test('every list item and every alternative of every pattern is proven by a snippet', async () => {
  const queue = rules.flatMap(({ id, file }) =>
    mutantsOf(readFileSync(file, 'utf8')).map((mutant) => ({ id, ...mutant })),
  );
  assert.ok(queue.length > 100, `${queue.length} mutants`);
  const survivors = [];
  const worker = async () => {
    for (let next = queue.pop(); next; next = queue.pop()) {
      const { id, source, row, at } = next;
      const before = [...firing(id)].filter((file) => file.startsWith(`${id}/`)).sort();
      const after = [...(await scanMutant(id, source))].sort();
      if (before.join() === after.join()) {
        const kept = source.split('\n')[at - 1]?.trim();
        survivors.push(`${id}:${at} ${row}\n    -> ${kept}`);
      }
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
  assert.deepEqual(survivors, []);
});

test('every rule says what is wrong, what to do, and how serious it is', () => {
  for (const { id, file } of rules) {
    const text = readFileSync(file, 'utf8');
    for (const key of ['message', 'note', 'severity']) {
      assert.match(text, new RegExp(`^${key}:`, 'm'), `${id} has a ${key}`);
    }
  }
});

for (const name of ['comment-ticket-id', 'comment-banner']) {
  test(`${name}: every Go pattern is used unchanged`, () => {
    const go = quoted('go', name);
    assert.ok(go.length > 0, 'the Go rule states its patterns');
    const ours = quoted('typescript', name);
    for (const pattern of go) assert.ok(ours.includes(pattern), `missing ${pattern}`);
  });
}
