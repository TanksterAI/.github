#!/usr/bin/env node
// Renders rules/comments/<language>.yml from comment-rules.json, so the comment rules are written
// once and exist for every language in that file.
//
//   node render-comment-rules.mjs          writes the files
//   node render-comment-rules.mjs --check  exits 1 if a committed file differs
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const source = JSON.parse(readFileSync(join(here, 'comment-rules.json'), 'utf8'));

const quote = (text) => `'${text.replaceAll("'", "''")}'`;

const renderRule = (rule, { language, suffix, kinds }) => {
  const match =
    kinds.length === 1
      ? [`  kind: ${kinds[0]}`]
      : ['  any:', ...kinds.map((kind) => `    - kind: ${kind}`)];
  return [
    `id: ${rule.id}${suffix}`,
    `language: ${language}`,
    'severity: error',
    `message: ${quote(rule.message)}`,
    `note: ${quote(rule.note)}`,
    'rule:',
    ...match,
    `  regex: ${quote(rule.regex)}`,
  ].join('\n');
};

export const rendered = () =>
  source.languages.map((language) => ({
    path: join(here, 'rules', 'comments', `${language.file}.yml`),
    text: `${source.rules.map((rule) => renderRule(rule, language)).join('\n---\n')}\n`,
  }));

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const check = process.argv.includes('--check');
  let stale = false;
  for (const { path, text } of rendered()) {
    if (check) {
      const current = readFileSync(path, 'utf8');
      if (current !== text) {
        process.stderr.write(`${path} is out of date: run render-comment-rules.mjs\n`);
        stale = true;
      }
    } else {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    }
  }
  process.exit(stale ? 1 : 0);
}
