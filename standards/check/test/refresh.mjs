// Copies what check.mjs takes from the pull request policy's limits.json: the fixture beside the tests and the built-in
// defaults in check.mjs. Run it after limits.json changes, then the parity tests, which name anything it cannot copy.
//
//   node standards/check/test/refresh.mjs [git ref]
//
// It reads standards/pr-policy/limits.json from the tree, or from the ref when one is given.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(import.meta.dirname, '..', '..', '..');
const LIMITS = 'standards/pr-policy/limits.json';
const BEGIN = '// BEGIN copied from limits.json by test/refresh.mjs\n';
const END = '// END copied from limits.json\n';
const WIDTH = 100;

/** A value the way the shipped formatter prints it: on one line when it fits, else one item a line. */
function print(value, indent, used) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  const list = Array.isArray(value);
  const key = (k) => (/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k));
  if (list) {
    const line = `[${value.map((v) => JSON.stringify(v)).join(', ')}]`;
    if (indent.length + used + line.length + 1 <= WIDTH) return line;
  }
  const inner = `${indent}  `;
  const items = list ? value.map((v) => print(v, inner, 0)) : Object.entries(value).map(([k, v]) => `${key(k)}: ${print(v, inner, key(k).length + 2)}`);
  const [open, close] = list ? ['[', ']'] : ['{', '}'];
  return `${open}\n${items.map((x) => `${inner}${x},\n`).join('')}${indent}${close}`;
}

/** The generated block of check.mjs for a parsed limits file. */
export function defaultsBlock(limits) {
  const constants = {
    DEFAULT_SOURCE_LIMIT: limits.max_source_lines,
    DEFAULT_TOTAL_LIMIT: limits.max_changed_lines,
    DEFAULT_MAX_FILES: limits.max_changed_files,
    DEFAULT_MAX_AGE_DAYS: limits.max_branch_age_days,
    DEFAULT_MAX_CLASSIFY: limits.max_classify_bytes,
    DEFAULT_EXCLUDE: Object.values(limits.exclude).flat(),
    DEFAULT_NON_SOURCE: limits.non_source,
    DEFAULT_NON_SOURCE_CODE_GROUPS: limits.non_source_code_groups,
    DEFAULT_SOURCE_EXTENSIONS: limits.source_extensions,
    DEFAULT_GENERATED_BY_MARKER: limits.generated_by_marker,
  };
  return Object.entries(constants).map(([name, value]) => {
    const start = `export const ${name} = `;
    return `${start}${print(value, '', start.length)};\n`;
  }).join('');
}

export function withDefaultsFrom(source, limits) {
  const a = source.indexOf(BEGIN), b = source.indexOf(END);
  if (a === -1 || b < a) throw new Error('check.mjs has no block copied from limits.json');
  return source.slice(0, a + BEGIN.length) + defaultsBlock(limits) + source.slice(b);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const ref = process.argv[2];
  let text;
  if (ref) {
    const r = spawnSync('git', ['show', `${ref}:${LIMITS}`], { cwd: ROOT, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(r.stderr);
    text = r.stdout;
  } else text = readFileSync(join(ROOT, LIMITS), 'utf8');
  const check = join(ROOT, 'standards/check/check.mjs');
  writeFileSync(join(import.meta.dirname, 'fixtures/limits.json'), text);
  writeFileSync(check, withDefaultsFrom(readFileSync(check, 'utf8'), JSON.parse(text)));
}
