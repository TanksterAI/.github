// The shipped-UI step: no UI passes, and a UI whose build still shows the source fails where the check is enforced.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dirname } from 'node:path';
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
  assert.ok(found('const page = `<script>${APP}</script>`;\n'));
  assert.ok(found('const page = `\n<script>\ngo();\n</script>`;\n'));
  assert.equal(found('const ld = `<script type="application/ld+json">${data}</script>`;\n'), null);
  assert.equal(found('const banned = /<script|<style/;\n'), null);
});
