// The shipped-UI step: no UI passes, and a UI whose build still shows the source fails where the check is enforced.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { makeRepo, makeTools, run, write } from './helpers.mjs';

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

test('many one-literal files with a quarter left readable are not a readable build', async () => {
  const { readableSources } = await import('../check.mjs');
  const sources = Array.from({ length: 32 }, (_, i) => ({ path: `src/${i}.js`, text: `export const label = "label number ${i} here";` }));
  const survivors = sources.slice(0, 8).map((_, i) => `"label number ${i} here"`).join();
  assert.deepEqual(readableSources(sources, [survivors]).readable, []);
  const all = sources.map((_, i) => `"label number ${i} here"`).join();
  assert.equal(readableSources(sources, [all]).readable.length, 32);
});

test('code between two short strings is not a literal, so a minified build still fails', async () => {
  const { readableSources } = await import('../check.mjs');
  const calls = Array.from({ length: 8 }, (_, i) => `t("ok", someLongArgumentName${i}, 'no', \`x\`, "a\\"b");`).join('\n');
  const text = `${source}${calls}`;
  const minified = `const l=[${WORDS.map((w) => `"${w}"`).join()}];t("ok",a,"no")`;
  const { readable, total } = readableSources([{ path: 'src/app.js', text }], [minified]);
  assert.deepEqual([readable, total], [['src/app.js'], WORDS.length]);
});

test('a built .htm page is inspected', () => {
  const dir = ui(page.replace('index.html', 'index.HTM'), { 'dist/app.js': hidden });
  const { row } = judge(dir);
  assert.equal(row.status, 'fail', row.detail);
});

test('removing shipped_ui fails the step alone, even where no UI is detected', () => {
  const dir = makeRepo({ 'package.json': { private: true }, '.github/quality.json': quality });
  write(dir, '.github/quality.json', JSON.stringify({ version: 1 }));
  const r = run(dir, ['--only', 'obfuscation', '--enforce', '--base', 'main'], { bin });
  assert.equal(r.code, 1, r.all);
  assert.match(r.all, /shipped_ui was removed/);
});

test('no shipped_ui directory may be dropped or replaced; a trailing slash or an addition is fine', async () => {
  const { ratchet } = await import('../check.mjs');
  const of = (...shipped_ui) => ({ version: 1, shipped_ui });
  for (const head of [of('dist/app'), of('dist/app', 'stub')])
    assert.match(ratchet(of('dist/app', 'dist/admin'), head).violations.join(), /shipped_ui lost "dist\/admin"/);
  assert.deepEqual(ratchet(of('dist/app/'), of('dist/app', 'dist/more')).violations, []);
});

test('only a script type marks data: json in a file name or another attribute does not', async () => {
  const { findUi } = await import('../check.mjs');
  const found = (name, text) => findUi(makeRepo({ [name]: text }), [name]);
  assert.ok(found('views/report.html', '<script src="/assets/json-editor.js"></script>'));
  assert.ok(found('src/page.ts', 'res.send(`<html><body><script data-format="json">go()</script></body></html>`);'));
  assert.equal(found('views/data.html', '<script type="application/ld+json">{}</script>'), null);
  assert.equal(found('src/meta.ts', 'const p = "<html><script type=\\"application/json\\">{}</script></html>";'), null);
});

test('a readable script in a nested shipped directory fails', () => {
  const dir = ui(copy.replaceAll('dist/app.js', 'dist/a/b/app.js').replace('mkdirSync("dist"', 'mkdirSync("dist/a/b"'));
  const { row } = judge(dir);
  assert.equal(row.status, 'fail', row.detail);
});

test('a source map that carries the source fails, beside the script or inside it', () => {
  const map = JSON.stringify({ version: 3, sources: ['app.js'], sourcesContent: [source], mappings: '' });
  const inline = `${hidden}\n//# sourceMappingURL=data:application/json;charset=utf-8;base64,${Buffer.from(map).toString('base64')}`;
  for (const files of [{ 'dist/app.js': hidden, 'dist/app.js.map': map }, { 'dist/app.js': inline }]) {
    const r = run(ui('true', files), ['--only', 'obfuscation', '--enforce', '--built'], { bin });
    assert.equal(r.code, 1, r.all);
    assert.match(r.all, /shipped readable/);
  }
});

test('the build is run by the package manager that installed', () => {
  for (const [lock, call] of [['yarn.lock', 'yarn run build'], ['pnpm-lock.yaml', 'pnpm run build'], ['package-lock.json', 'npm run --silent build']]) {
    const tools = makeTools(['npm', 'pnpm', 'yarn']);
    run(ui('true', { [lock]: '{}' }), ['--only', 'obfuscation', '--enforce'], { bin: tools.bin });
    assert.ok(tools.calls().includes(call), `${lock}: ${tools.calls()}`);
  }
});

test('--json answers with a document where there is no UI', () => {
  const r = run(makeRepo({ 'README.md': 'docs' }), ['--only', 'obfuscation', '--enforce', '--json'], { bin });
  assert.equal(r.code, 0, r.all);
  assert.deepEqual(JSON.parse(r.out).steps, []);
});

test('string arrays alone leave literals readable; the README says to encode them', async () => {
  const { readableSources } = await import('../check.mjs');
  const names = ['application-settings', 'dataset.identifier', '/api/v1/sessions', 'keyboard-shortcut', 'notification-panel'];
  const sources = [{ path: 'a.js', text: `const l = [${names.map((n) => `"${n}"`)}];` }];
  assert.equal(readableSources(sources, [`var a=[${names.map((n) => `'${n}'`)}]`]).readable.length, 1);
  assert.match(readFileSync(new URL('../README.md', import.meta.url), 'utf8'), /stringArrayEncoding: \["base64"\]/);
});

test('a data-type attribute or a quoted value does not make a script data', async () => {
  const { findUi } = await import('../check.mjs');
  const found = (name, text) => findUi(makeRepo({ [name]: text }), [name]);
  for (const tag of ['<script data-type="json">', '<script title="type=json">', '<script <%= nonce %>>']) assert.ok(found('views/a.ejs', `${tag}go()</script>`), tag);
  assert.ok(found('src/p.ts', 'send(`<html><script data-src="x">go()</script></html>`);'));
  assert.ok(found('src/q.ts', '/* page */ send(`<html><script>go()</script></html>`);'));
  for (const tag of ['<script data-type="json">', '<script title="type=json">']) {
    const r = run(ui('true', { 'dist/index.html': `${tag}${source}</script >` }), ['--only', 'obfuscation', '--enforce', '--built'], { bin });
    assert.match(r.all, /shipped readable/, tag);
  }
});

test('a literal that says import or from is kept; module paths and comments are not literals', async () => {
  const { readableSources } = await import('../check.mjs');
  const of = (text) => readableSources([{ path: 'a.js', text }], ['']).total;
  assert.equal(of('export const l = ["import from disk", "copied from there"];'), 2);
  assert.equal(of('/* note */ const a = "a label after a comment";'), 1);
  assert.equal(of('const m = await load("x"); import("./a-lazily-loaded-part");'), 1);
  assert.equal(of('import("./a-lazily-loaded-part");'), 1);
  for (const gone of ['import x from "./a-long-module-path";', 'export * as ns from "./a-long-module-path";', 'export { a, b } from "./a-long-module-path";', '} from "./a-long-module-path";', '/* "a long quoted remark" */'])
    assert.equal(of(gone), 0, gone);
});

test('a source map written into a page, or percent-encoded in a script, fails', () => {
  const map = JSON.stringify({ version: 3, sources: ['app.js'], sourcesContent: [source], mappings: '' });
  const url = `//# sourceMappingURL=data:application/json;base64,${Buffer.from(map).toString('base64')}`;
  const cases = [
    { 'dist/index.html': `<script>${hidden}\n${url}\n</script>` },
    { 'dist/app.js': `${hidden}\n//# sourceMappingURL=data:application/json,${encodeURIComponent(map)}` },
    { 'dist/app.js': `eval(${JSON.stringify(`${hidden}\n${url}\n//# sourceURL=x`)})` },
  ];
  for (const files of cases) {
    const r = run(ui('true', files), ['--only', 'obfuscation', '--enforce', '--built'], { bin });
    assert.match(r.all, /shipped readable/, Object.values(files)[0].slice(0, 40));
  }
});

test('a source map in a block comment with code right after it fails', () => {
  const json = JSON.stringify({ version: 3, sources: ['app.js'], sourcesContent: [source], mappings: '' });
  // Padded with spaces, which JSON allows, so that the base64 needs no "=" to mark its end.
  const map = json.padEnd(Math.ceil(json.length / 3) * 3);
  const base64 = Buffer.from(map).toString('base64');
  const open = '/*# sourceMappingURL=data:application/json';
  const encoded = encodeURIComponent(map);
  const starred = encodeURIComponent(JSON.stringify({ version: 3, sourcesContent: [`/* note */\n${source}`] })).replaceAll('%2F', '/');
  const cases = [
    { 'dist/app.js': `${hidden}\n${open};base64,${base64}*/console.log(0);` },
    { 'dist/app.js': `${hidden}\n${open},${encoded}*/console.log(0);` },
    { 'dist/app.js': `${hidden}\n//# sourceMappingURL=data:application/json,${starred}` },
    { 'dist/index.html': `<script>${hidden}\n${open};base64,${base64}*/go()</script>` },
    { 'dist/app.js': `eval(${JSON.stringify(`${hidden}\n${open};base64,${base64}*/go()`)})` },
  ];
  for (const files of cases) {
    const r = run(ui('true', files), ['--only', 'obfuscation', '--enforce', '--built'], { bin });
    assert.match(r.all, /shipped readable/, Object.values(files)[0].slice(0, 80));
  }
});

test('a closing mark quoted or commented inside a template block does not end it', async () => {
  const { findUi } = await import('../check.mjs');
  const blocks = [
    '<?php $x = "?>"; ?>', "<?php $x = '?>'; ?>", '<?= "a\\"?>" ?>', '<?php $x = `?>`; ?>', '<?php /* ?> */ ?>',
    "<?php /* isn't */ ?>", "<?php // isn't ?>", "<?php # isn't\n$x = 1; ?>", '<?php #[A("?>")] ?>', '<?= $a / 2 ?>',
    "<%# isn't %>", '<%= "a" %>',
    "<?php $x = <<<'END'\nit's a value\nEND;\n?>", '<?php $x = <<<END\nit\'s "quoted\n  END; ?>', '<?php $x = <<<"END"\n?>\n\'\nEND\n?>',
  ];
  for (const block of blocks) {
    const page = `<body><script ${block} nonce="n">go()</script></body>`;
    assert.ok(findUi(makeRepo({ 'views/a.ejs': page }), ['views/a.ejs']), block);
  }
});

test('a script tag full of template blocks that never closes is read at once', async () => {
  const { findUi } = await import('../check.mjs');
  for (const block of ['<%=nonce%>', '<?=$nonce?>', '<?="?>"?>', '<?/*?>*/?>', "<?//'?>", '<?=<<<A\nA?>']) {
    const dir = makeRepo({ 'views/a.ejs': `<script ${block.repeat(30)}`, 'views/b.ejs': `<script ${block.repeat(30)}>go()</script>` });
    const started = performance.now();
    assert.equal(findUi(dir, ['views/a.ejs']), null, block);
    assert.ok(performance.now() - started < 1000, block);
    assert.ok(findUi(dir, ['views/b.ejs']), block);
  }
});

test('an .npmrc naming an unset variable does not stop the build', () => {
  const dir = ui(`node -e 'if(process.env.NPM_TOKEN!=="")process.exit(1);const f=require("fs");f.mkdirSync("dist",{recursive:true});f.writeFileSync("dist/app.js",${JSON.stringify(hidden)})'`, { '.npmrc': '//npm.pkg.github.com/:_authToken=${NPM_TOKEN}\n' });
  const r = run(dir, ['--only', 'obfuscation', '--enforce'], { bin, env: { NPM_TOKEN: 'sentinel' } });
  assert.equal(r.code, 0, r.all);
});

test('a percent-encoded source map with apostrophes in its source fails, however it is wrapped', () => {
  const single = `// it's the app\n${source.replaceAll('"', "'")}`;
  const encoded = encodeURIComponent(JSON.stringify({ version: 3, sources: ['app.js'], sourcesContent: [single], mappings: '' }));
  const url = `//# sourceMappingURL=data:application/json,${encoded}`;
  const open = '/*# sourceMappingURL=data:application/json';
  // As a single-quoted string has to write it.
  const escaped = url.replaceAll("'", "\\'");
  assert.doesNotThrow(() => new Function(`eval('${escaped}')`));
  const cases = [
    { 'dist/app.js': `${hidden}\n${url}` },
    { 'dist/app.js': `${hidden}\n${url}%0A` },
    { 'dist/app.js': `${hidden}\n${open},${encoded}*/console.log('a');` },
    { 'dist/app.js': `eval('${escaped}');go('%')` },
    { 'dist/app.js': `eval('//# sourceMappingURL=data:application/json,x'),eval('${escaped}')` },
    { 'dist/index.html': `<script>${hidden}\n${url}\n</script>` },
  ];
  for (const files of cases) {
    const r = run(ui('true', files), ['--only', 'obfuscation', '--enforce', '--built'], { bin });
    assert.match(r.all, /shipped readable/, Object.values(files)[0].slice(0, 80));
  }
});

test('the first of a repeated attribute counts, as a browser reads it', async () => {
  const { findUi } = await import('../check.mjs');
  const found = (tag) => findUi(makeRepo({ 'views/a.ejs': `${tag}go()</script>` }), ['views/a.ejs']);
  assert.ok(found('<script type="module" type="application/json">'));
  assert.equal(found('<script type="application/json" type="module">'), null);
});

test('a module declaration hides only itself, and a block comment only what it holds', async () => {
  const { readableSources } = await import('../check.mjs');
  const of = (text) => readableSources([{ path: 'a.js', text }], ['']).total;
  const labels = WORDS.map((w) => `"${w}"`).join();
  for (const head of ['import x from "./a-long-module-path";', 'import "./a-long-module-path"; import y from "./another-long-path";', 'export * from "./a-long-module-path";', '} from "./a-long-module-path";'])
    assert.equal(of(`${head} const l = [${labels}];`), WORDS.length, head);
  const comment = `/*\n  Such as "a quoted example one"\n  and 'a quoted example two'\n*/`;
  assert.equal(of(comment), 0);
  assert.equal(of(`x(); ${comment} const l = [${labels}];`), WORDS.length);
  for (const not of ['const g = "src/**/*.ts";', 'const r = /^\\/*/;', 'const r = /[/*]/;', '// see /* below'])
    assert.equal(of(`${not}\nconst l = [${labels}];\nconst end = "*/";`), WORDS.length + (not.includes('src/') ? 1 : 0), not);
  assert.equal(of(`x(); /* never closed\nconst l = [${labels}];`), WORDS.length);
});

test('a published root package does not exempt a private workspace under it, and a marker package.json changes nothing', async () => {
  const { findUi } = await import('../check.mjs');
  const root = { name: 'lib', publishConfig: {}, files: ['lib'] };
  const app = { 'package.json': root, 'apps/dashboard/package.json': { private: true }, 'apps/dashboard/index.html': '<p></p>' };
  assert.equal(findUi(makeRepo(app), Object.keys(app)), 'apps/dashboard/index.html');
  const marker = { 'package.json': root, 'lib/esm/package.json': { type: 'module' }, 'lib/esm/index.html': '<p></p>' };
  assert.equal(findUi(makeRepo(marker), Object.keys(marker)), null);
});

test('a server page that loads a script file is a UI', async () => {
  const { findUi } = await import('../check.mjs');
  const found = (text) => findUi(makeRepo({ 'server.py': text }), ['server.py']);
  assert.ok(found('PAGE = \'<html><body><script src="/assets/app.js"></script></body></html>\'\n'));
  assert.equal(found('TAG = \'<script src="/assets/app.js"></script>\'\n'), null);
});

test("a script in a server's page fails when the build leaves it readable", () => {
  const server = `PAGE = """<html><body><script>\n${source.replace('export default labels;\n', '')}</script></body></html>"""\n`;
  const other = `use(${JSON.stringify(WORDS.map((w) => `${w}, again`))});\n`;
  const leak = `node -e 'const f=require("fs");f.mkdirSync("dist",{recursive:true});f.writeFileSync("dist/index.html",f.readFileSync("app/server.py","utf8").split(String.fromCharCode(34,34,34))[1])'`;
  const { row } = judge(ui(leak, { 'app/server.py': server, 'src/app.js': other }));
  assert.equal(row.status, 'fail', row.detail);
  assert.match(row.detail, /app\/server\.py/);
});

test('a large percent-encoded source map full of closing marks is read once', () => {
  const content = `// ${'}*/'.repeat(100_000)}\n${source}`;
  const map = encodeURIComponent(JSON.stringify({ version: 3, sourcesContent: [content] })).replaceAll('%2F', '/');
  const dir = ui('true', { 'dist/app.js': `${hidden}\n//# sourceMappingURL=data:application/json,${map}` });
  const started = performance.now();
  const r = run(dir, ['--only', 'obfuscation', '--enforce', '--built'], { bin });
  assert.match(r.all, /shipped readable/);
  assert.ok(performance.now() - started < 10_000);
});

test('a .yarnrc.yml naming an unset variable does not stop the build', () => {
  const dir = ui(`node -e 'if(process.env.NPM_TOKEN!=="")process.exit(1);const f=require("fs");f.mkdirSync("dist",{recursive:true});f.writeFileSync("dist/app.js",${JSON.stringify(hidden)})'`, { '.yarnrc.yml': 'npmAuthToken: ${NPM_TOKEN}\n' });
  const r = run(dir, ['--only', 'obfuscation', '--enforce'], { bin, env: { NPM_TOKEN: 'sentinel' } });
  assert.equal(r.code, 0, r.all);
});
