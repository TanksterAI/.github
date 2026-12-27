// The shipped-UI step: no UI passes, and a UI whose build still shows the source fails where the check is enforced.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { makeRepo, run } from './helpers.mjs';

const WORDS = ['open the settings', 'your files were saved', 'could not reach server', 'choose a project', 'delete this entry', 'sign in to continue'];
const source = `const labels = [${WORDS.map((w) => `"${w}"`).join(', ')}];\nexport default labels;\n`;
const hidden = 'const a=["b3BlbiB0aGU=","eW91ciBmaWxl"];console.log(a.map(atob))';
const pkg = (build) => ({ private: true, scripts: { build }, dependencies: { 'react-dom': '1.0.0' } });
const quality = { version: 1, shipped_ui: ['dist'] };
const emit = (text) => `node -e 'const f=require("fs");f.mkdirSync("dist",{recursive:true});f.writeFileSync("dist/app.js",${JSON.stringify(text)})'`;
const copy = `node -e 'const f=require("fs");f.mkdirSync("dist",{recursive:true});f.copyFileSync("src/app.js","dist/app.js")'`;
const page = `node -e 'const f=require("fs");f.mkdirSync("dist",{recursive:true});f.writeFileSync("dist/index.html","<script>"+f.readFileSync("src/app.js","utf8")+"</script>")'`;

const ui = (build, files = {}) => makeRepo({ 'package.json': pkg(build), 'src/app.js': source, '.github/quality.json': quality, '.gitignore': 'dist/\n', ...files });
const bin = dirname(process.execPath);
const judge = (dir) => {
  const out = JSON.parse(run(dir, ['--only', 'obfuscation', '--enforce', '--json'], { bin }).out);
  return { row: out.steps.find((s) => s.step === 'obfuscation'), result: out.result };
};

test('a repository with no UI gets no row and passes', () => {
  const dir = makeRepo({ 'package.json': { private: true, scripts: { test: 'true' } }, 'src/app.js': source });
  const r = run(dir, ['--only', 'test,obfuscation', '--enforce'], { bin });
  assert.equal(r.code, 0, r.all);
  assert.doesNotMatch(r.all, /obfuscation/);
});

test('a build that hides the source passes', () => {
  const { row, result } = judge(ui(emit(hidden)));
  assert.equal(row.status, 'pass', row.detail);
  assert.equal(result, 'pass');
});

for (const [name, build] of [['copied', copy], ['inlined into a page', page], ['minified', emit(`var l=${JSON.stringify(WORDS)};`)]]) {
  test(`first-party code that is ${name} fails`, () => {
    const { row, result } = judge(ui(build));
    assert.equal(row.status, 'fail', row.detail);
    assert.match(row.detail, /src\/app\.js/);
    assert.equal(result, 'fail');
  });
}

test('a library in the build that is readable does not fail it', () => {
  assert.equal(judge(ui(emit('function thirdParty(){return "some vendor message here"}'))).row.status, 'pass');
});

test('a UI that names no shipped directory is MISSING, and fails under --enforce', () => {
  const { row, result } = judge(ui('true', { '.github/quality.json': { version: 1 } }));
  assert.equal(row.status, 'missing');
  assert.equal(result, 'fail');
});

test('source committed in a shipped directory fails: an extension loaded as written', () => {
  const dir = makeRepo({ 'extension/manifest.json': { manifest_version: 3 }, 'extension/bg.js': source, '.github/quality.json': { version: 1, shipped_ui: ['extension'] } });
  const { row } = judge(dir);
  assert.equal(row.status, 'fail');
  assert.match(row.detail, /shipped as it was written/);
});

test('a failed build fails, and an empty output directory is MISSING', () => {
  assert.equal(judge(ui('false')).row.status, 'fail');
  assert.equal(judge(ui('true')).row.status, 'missing');
});

test('shipped_ui cannot be removed, and must stay below the repository', async () => {
  const { ratchet, validateQuality } = await import('../check.mjs');
  assert.match(ratchet(quality, { version: 1 }).violations.join(), /shipped_ui was removed/);
  for (const bad of [[], ['../x'], ['/x'], ['.'], 'dist']) assert.notDeepEqual(validateQuality({ version: 1, shipped_ui: bad }), []);
});

test('a server that writes its page with a script is a UI; a JSON-LD block is not', async () => {
  const { findUi } = await import('../check.mjs');
  const found = (text) => findUi(makeRepo({ 'src/page.ts': text }), ['src/page.ts']);
  assert.ok(found('const page = `<body><script>${APP}</script>`;\n'));
  assert.ok(found('const page = `<html>\n<script>\ngo();\n</script>`;\n'));
  assert.equal(found('const ld = `<script type="application/ld+json">${data}</script>`;\n'), null);
  assert.equal(found('const banned = /<script|<style/;\n'), null);
});

test('every way a server writes an inline script counts; a source-only tag, a regex and a quoted tag name do not', async () => {
  const { findUi } = await import('../check.mjs');
  const found = (text, file = 'src/page.ts') => findUi(makeRepo({ [file]: text }), [file]);
  for (const text of ['`<script>(()=>{go()})()</script>`', "'<script>' + APP + '</script>'", '`<script type="module">import x from "y";x()</script>`', '`<script nonce="${n}">go()</script>`'])
    assert.ok(found(`const page = '<body>' + ${text};\n`), text);
  for (const text of ['`<script src="/a.js"></script>`', '/<script\\b[^>]*>/g', 'has(s, "<script>")', '1;\n// a <script> in a comment'])
    assert.equal(found(`const x = ${text};\n`), null, text);
  assert.ok(found('<p></p><script>go()</script>\n', 'viewer/template.html'));
  assert.ok(found('<script src="/a.js"></script>\n', 'views/page.njk'));
  assert.ok(found('const spark = `<body><script>go()</script>`;\n', 'src/scripts/spark.ts'));
});

test('a hand-written inline script fails in its shipped directory, beside other source, and when copied by a build', () => {
  const html = `<html><script>\n${source.replace('export default labels;\n', '')}</script></html>\n`;
  const committed = makeRepo({ 'static/index.html': html, 'server/x.js': source, '.github/quality.json': { version: 1, shipped_ui: ['static'] } });
  assert.match(judge(committed).row.detail, /static\/index\.html is shipped as it was written/);
  const copyPage = `node -e 'const f=require("fs");f.mkdirSync("dist",{recursive:true});f.copyFileSync("viewer/template.html","dist/view.html")'`;
  const built = makeRepo({ 'package.json': { private: true, scripts: { build: copyPage } }, 'viewer/template.html': html, '.github/quality.json': quality, '.gitignore': 'dist/\n' });
  assert.match(judge(built).row.detail, /shipped readable: viewer\/template\.html/);
});

test('a copied script with no literals fails', () => {
  const plain = 'function add(first, second) {\n  return first + second;\n}\n';
  assert.equal(judge(ui(copy, { 'src/app.js': plain })).row.status, 'fail');
});

test('published packages and vendored code are exempt', async () => {
  const { findUi } = await import('../check.mjs');
  const lib = makeRepo({
    'package.json': { private: true, workspaces: ['packages/ui'] },
    'packages/ui/package.json': { publishConfig: { registry: 'https://npm.pkg.github.com' }, devDependencies: { 'react-dom': '1' } },
    'packages/ui/src/recipe.html': '<script>go()</script>',
    'vendor/kit/index.html': '<script>go()</script>',
  });
  assert.equal(findUi(lib, ['package.json', 'packages/ui/package.json', 'packages/ui/src/recipe.html', 'vendor/kit/index.html']), null);
  const vendored = `node -e 'const f=require("fs");f.mkdirSync("dist",{recursive:true});f.copyFileSync("vendor/lib.js","dist/lib.js");f.writeFileSync("dist/app.js",${JSON.stringify(hidden)})'`;
  assert.equal(judge(ui(vendored, { 'vendor/lib.js': source, 'src/app.js': 'export default 1;\n', 'src/b.js': `use(${JSON.stringify(WORDS.map((w) => `${w}, again`))});\n` })).row.status, 'pass');
});

test('a skipped step builds nothing', () => {
  const dir = ui(`node -e 'require("fs").writeFileSync("built","")'`, { '.github/quality.json': { version: 1, skip: ['obfuscation'] } });
  run(dir, ['--only', 'obfuscation'], { bin });
  assert.equal(existsSync(join(dir, 'built')), false);
});

test('asked for alone under --enforce, a repository with no UI and no language passes', () => {
  const r = run(makeRepo({ 'README.md': 'x' }), ['--only', 'obfuscation', '--enforce'], { bin });
  assert.equal(r.code, 0, r.all);
});

test('a sanitiser, a parser, a language test file and a harness page are not a UI', async () => {
  const { findUi } = await import('../check.mjs');
  const files = {
    'src/clean.ts': 'export const clean = (s) => s.replace(/<script>[\\s\\S]*?<\\/script>/g, "").replace("<script>x</script>", "");\n',
    'app/test_xss.py': 'PAGE = "<html><script>alert(1)</script>"\n',
    'pkg/clean_test.go': 'const page = "<html><script>alert(1)</script>"\n',
    'apps-harness/host/index.html': '<script>go()</script>\n',
  };
  assert.equal(findUi(makeRepo(files), Object.keys(files)), null);
});

test('a library that names its framework as a peer is exempt without publishConfig', async () => {
  const { findUi } = await import('../check.mjs');
  const lib = makeRepo({ 'package.json': { peerDependencies: { 'react-dom': '1' }, devDependencies: { 'react-dom': '1' } } });
  assert.equal(findUi(lib, ['package.json']), null);
});

test('--built judges the earlier output and leaves it as it was', () => {
  const dir = ui(copy, { 'dist/app.js': hidden });
  const r = run(dir, ['--only', 'obfuscation', '--enforce', '--built'], { bin });
  assert.equal(r.code, 0, r.all);
  assert.equal(readFileSync(join(dir, 'dist/app.js'), 'utf8'), hidden);
});

test('with no UI, the step alone ignores a bad quality.json and a missing base', () => {
  const dir = makeRepo({ 'package.json': { private: true }, '.github/quality.json': '{ nope' });
  const r = run(dir, ['--only', 'obfuscation', '--enforce', '--base', 'absent'], { bin });
  assert.equal(r.code, 0, r.all);
});
