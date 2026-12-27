import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkObservability } from "../observability.mjs";

const script = fileURLToPath(new URL("../observability.mjs", import.meta.url));
const made = [];
after(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));

function repo(files) {
  const root = mkdtempSync(join(tmpdir(), "obs-"));
  made.push(root);
  write(root, files);
  return root;
}
function write(root, files) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

const TGZ = "tanksterai-observability-1.1.0.tgz";
const releases = { [TGZ]: createHash("sha256").update("bytes").digest("hex") };
const good = {
  "wrangler.jsonc": '{ "main": "src/index.ts" }',
  "package.json": JSON.stringify({ dependencies: { "@tanksterai/observability": `file:vendor/${TGZ}` } }),
  [`vendor/${TGZ}`]: "bytes",
  "src/index.ts": "import { sentryOptions } from '@tanksterai/observability';\n",
};
const run = (files, opts) => checkObservability(repo(files), { releases, ...opts });
const blocked = (files, why) => {
  const out = run(files);
  assert.equal(out.blocking, 1, JSON.stringify(out.results));
  assert.match(out.results.find((r) => r.status === "block").detail, why);
};

test("a service on a released package passes", () => assert.equal(run(good).blocking, 0));

test("it blocks what is missing, altered, unlisted, unused or not vendored", () => {
  blocked({ ...good, "package.json": "{}" }, /does not depend/);
  blocked({ ...good, [`vendor/${TGZ}`]: "edited" }, /differs/);
  blocked({ ...good, "src/index.ts": "export default {};" }, /never imports/);
  blocked({ ...good, "package.json": JSON.stringify({ dependencies: { "@tanksterai/observability": "^1.1.0" } }) }, /vendored release/);
  const { [`vendor/${TGZ}`]: _gone, ...without } = good;
  blocked(without, /not committed/);
  assert.match(run(good, { releases: {} }).results[0].detail, /not a listed release/);
});

test("a test file's import does not count", () => {
  blocked({ ...good, "src/index.ts": "export default {};", "src/a.test.ts": good["src/index.ts"] }, /never imports/);
});

test("a copied kit blocks even beside the package", () => {
  blocked({ ...good, "src/observability.ts": "// Tankster observability kit for Cloudflare Workers: x\n" }, /copy of the kit/);
});

test("containers, Android apps and declared paths are services; assets-only Workers and libraries are not", () => {
  assert.equal(run({ Dockerfile: "FROM x" }).blocking, 1);
  assert.equal(run({ "app/build.gradle.kts": 'id("com.android.application")' }).results[0].status, "exempt");
  assert.equal(run({ ".github/observability.json": '{"version":1,"services":["jobs"]}', "jobs/a.py": "" }).blocking, 1);
  assert.equal(run({ "wrangler.jsonc": '{ "assets": {} }', "package.json": "{}" }).results.length, 0);
});

test("a Python service on a vendored wheel passes", () => {
  const whl = "tankster_observability-1.1.0-py3-none-any.whl";
  const files = {
    Dockerfile: "FROM python",
    "pyproject.toml": `[tool.uv.sources]\ntankster-observability = { path = "vendor/${whl}" }\n`,
    [`vendor/${whl}`]: "bytes",
    "app/main.py": "import tankster_observability\n",
  };
  assert.equal(run(files, { releases: { [whl]: releases[TGZ] } }).blocking, 0);
});

test("an exemption needs a reason, and counts only once it is on the base", () => {
  const exempt = JSON.stringify({ version: 1, exempt: [{ path: ".", type: "static-site", reason: "A static site with no server code." }] });
  assert.equal(run({ Dockerfile: "FROM x", ".github/observability.json": exempt }).blocking, 0);
  assert.throws(() => run({ ".github/observability.json": '{"version":1,"exempt":[{"path":".","type":"tool","reason":"no"}]}' }), /reason/);
  assert.throws(() => run({ ".github/observability.json": '{"version":1,"exempt":[{"path":".","type":"service","reason":"This one is a running service."}]}' }), /type/);
  const root = repo({ Dockerfile: "FROM x" });
  const git = (...a) => execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t.invalid", "-c", "commit.gpgsign=false", ...a]);
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "base");
  write(root, { ".github/observability.json": exempt });
  assert.equal(checkObservability(root, { releases, base: "HEAD" }).blocking, 1);
  git("add", "-A");
  git("commit", "-qm", "exempt");
  assert.equal(checkObservability(root, { releases, base: "HEAD" }).blocking, 0);
});

test("a public repository is reported, never blocked", () => {
  const out = run({ Dockerfile: "FROM x" }, { isPublic: true });
  assert.equal(out.blocking, 0);
  assert.equal(out.results[0].status, "public");
});

test("advisory exits 0, --enforce 1, bad input 2", () => {
  const root = repo({ Dockerfile: "FROM x" });
  const code = (...a) => spawnSync(process.execPath, [script, "--cwd", root, ...a]).status;
  assert.equal(code(), 0);
  assert.equal(code("--enforce"), 1);
  assert.equal(code("--nope"), 2);
});
