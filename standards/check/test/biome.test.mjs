// The pinned Biome itself says which files a run looks at. A fake npm shows only the arguments, and a file name
// added after the script's "." narrows nothing. Needs the npm registry: a skip without it, a failure in CI.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { makeRepo, run, git, write, tempDir, unreachable } from './helpers.mjs';

const TS = join(import.meta.dirname, '..', '..', 'typescript');
const read = (f) => JSON.parse(readFileSync(join(TS, f), 'utf8'));
const VERSION = read('versions.json').tools['@biomejs/biome'];
const SCRIPTS = read('package-scripts.json').profiles.node.scripts;
// The shipped lint scripts chain several tools. Narrowing concerns the Biome command they start with.
const BIOME_LINT = SCRIPTS['lint:fast'].split(' && ')[0];
// The real node and npm that run this test.
const NODE_BIN = dirname(process.execPath);

let installed = null;
before(() => {
  const dir = tempDir('check-biome-');
  write(dir, 'package.json', { name: 'b', private: true });
  const r = spawnSync(join(NODE_BIN, 'npm'), ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--save-exact', `@biomejs/biome@${VERSION}`], { cwd: dir, encoding: 'utf8', env: { ...process.env, PATH: `${NODE_BIN}:${process.env.PATH}` }, timeout: 180000 });
  if (r.status === 0) installed = join(dir, 'node_modules');
});

const BAD = 'var bad:any = 1\nexport {bad}\n';
const GOOD = 'export const good = 1;\n';
/** A repository with an old broken file, on a branch that has not touched it. */
function project(t, { quality = null, extra = {} } = {}) {
  if (!installed) { unreachable(t, `@biomejs/biome@${VERSION} from the npm registry`); return null; }
  const dir = makeRepo({
    'package.json': { name: 'x', private: true, scripts: { lint: BIOME_LINT, 'format:check': SCRIPTS['format:check'] } },
    'biome.json': read('biome.shared.json'),
    '.gitignore': 'node_modules\n.npm\n',
    'src/old.ts': BAD,
    ...(quality ? { '.github/quality.json': quality } : {}),
    ...extra,
  });
  symlinkSync(installed, join(dir, 'node_modules'));
  git(dir, 'checkout', '-q', '-b', 'topic');
  return dir;
}
const check = (dir, args) => run(dir, ['--only', 'format,lint', '--base', 'main', ...args], { bin: NODE_BIN });
const DIFF = { version: 1, lint_scope: 'diff' };

for (const [name, args, quality] of [['--fast', ['--fast'], null], ['lint_scope "diff"', [], DIFF]]) {
  test(`${name}: Biome looks at the changed files only`, (t) => {
    const dir = project(t, { quality });
    if (!dir) return;
    write(dir, 'src/new.ts', GOOD); git(dir, 'add', 'src/new.ts'); if (quality) git(dir, 'commit', '-qm', 'new');
    const r = check(dir, args);
    assert.equal(r.code, 0, r.all);
    assert.match(r.all, /Checked 1 file\b/);
    assert.doesNotMatch(r.all, /old\.ts/);
  });

  test(`${name}: a broken changed file still fails`, (t) => {
    const dir = project(t, { quality });
    if (!dir) return;
    write(dir, 'src/new.ts', BAD); git(dir, 'add', 'src/new.ts'); if (quality) git(dir, 'commit', '-qm', 'new');
    const r = check(dir, args);
    assert.equal(r.code, 1, r.all);
    assert.match(r.out, /FAIL\s+typescript\s+lint/);
    assert.match(r.out, /FAIL\s+typescript\s+format/);
    assert.doesNotMatch(r.all, /old\.ts/);
  });
}

test('a change holding only files Biome is configured to ignore passes', (t) => {
  const dir = project(t);
  if (!dir) return;
  write(dir, 'package-lock.json', '{}\n'); git(dir, 'add', 'package-lock.json');
  const r = check(dir, ['--fast']);
  assert.equal(r.code, 0, r.all);
});

test('a whole-repository run still looks at every file', (t) => {
  const dir = project(t);
  if (!dir) return;
  const r = check(dir, []);
  assert.equal(r.code, 1, r.all);
  assert.match(r.all, /old\.ts/);
});
