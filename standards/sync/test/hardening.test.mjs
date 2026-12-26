// Hardening of the append-if-absent mode and its neighbours: a conservative TOML scanner with a
// post-compose safety check, versioned blocks, shadowing config files, the Rust opt-in finding,
// profile priority and orphans, and file modes. Everything runs against temp trees.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { LOCK_PATH, scanToml, tomlPaths } from "../sync.mjs";
import {
  CARGO, FRAGMENT, MARKER, REAL_STANDARDS, appendStd, assertHeadsWhenRequired, blockVersion, cargoRepo, cargoState, exists,
  headsTree, makeTarget, put, read, realStandards, rewriteManifest, run, snapshot, startMarker, sync, tmp, removeFixturesAfterEachTest,
} from "./helpers.mjs";

removeFixturesAfterEachTest();

const STD = realStandards();
const json = (root, rel) => JSON.parse(readFileSync(join(root, rel), "utf8"));
const cloneStd = () => {
  const copy = tmp("std-copy-");
  cpSync(STD, copy, { recursive: true });
  return copy;
};
const START = (body = FRAGMENT) => startMarker(MARKER, body);
const END = `# end ${MARKER}`;
const V2 = FRAGMENT.replace('unwrap_used = "deny"', 'unwrap_used = "warn"');
const haveCargo = spawnSync("cargo", ["--version"]).status === 0;

/** Proves cargo parses a repo's manifests (no dependencies, so no network). */
function assertCargoParses(dir, members = []) {
  if (!haveCargo) {
    if (process.env.REQUIRE_HEADS) assert.fail("cargo is required to check that the composed manifests parse");
    return;
  }
  for (const d of [".", ...members]) put(dir, join(d, "src/lib.rs"), "");
  const r = spawnSync("cargo", ["metadata", "--offline", "--no-deps", "--format-version", "1"], { cwd: dir, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
}

// ---- 1. the scanner is conservative, and the composed file is checked before the write -------------
const MISSED = {
  "a top-level inline table holding the table": 'workspace = { lints = { rust = { unsafe_code = "warn" } } }\n',
  "an inline table in [workspace]": '[workspace]\nlints = { clippy = { pedantic = "warn" } }\n',
  "a unicode escape in a table name": '[workspace."l\\u0069nts".rust]\nunsafe_code = "warn"\n',
  "spaces around every dot of a header": '[ workspace . lints ]\nrust = { unsafe_code = "warn" }\n',
  "a quoted header": '[ "workspace" . \'lints\' . "rust" ]\nunsafe_code = "warn"\n',
  "a quoted dotted key": '"workspace" . "lints" . rust.unsafe_code = "warn"\n',
  "a multi-line array whose last line looks like a header": 'x = [\n  "a",\n  [1, 2]\n]\nworkspace.lints.rust.unsafe_code = "warn"\n',
  "a header after a multi-line inline table": 'x = {\n a = 1,\n}\n[workspace.lints.rust]\nunsafe_code = "warn"\n',
};
for (const [what, text] of Object.entries(MISSED)) {
  test(`scanner: ${what} is seen, so the append is blocked and the file is untouched`, () => {
    const s = appendStd();
    const original = `${text}\n${CARGO}`;
    const t = cargoRepo(original);
    const r = cargoState(t, s, "--write");
    assert.equal(r.state.state, "blocked", JSON.stringify(r.state));
    assert.match(r.state.detail, /workspace/);
    assert.equal(read(t, "Cargo.toml"), original);
  });
}

test("scanner: a unicode escape in a pyproject table name is the same table (tool.ruff)", () => {
  const t = tmp("std-tgt-");
  const original = '[project]\nname = "x"\n\n[tool."r\\u0075ff"]\nline-length = 3\n';
  put(t, "pyproject.toml", original);
  const r = sync(STD, t, "--write");
  assert.equal(r.json.files.find((f) => f.path === "pyproject.toml").state, "blocked");
  assert.equal(read(t, "pyproject.toml"), original);
});

test("scanner: a top-level inline table named tool is the table the fragment would extend", () => {
  const t = tmp("std-tgt-");
  const original = 'tool = { ruff = { line-length = 3 } }\n\n[project]\nname = "x"\n';
  put(t, "pyproject.toml", original);
  assert.equal(sync(STD, t, "--write").json.files.find((f) => f.path === "pyproject.toml").state, "blocked");
  assert.equal(read(t, "pyproject.toml"), original);
});

test("scanner: the paths of tricky TOML are found, and text inside strings and comments is not", () => {
  const paths = tomlPaths([
    "# [no.header]", 'a = """', "[in.string]", 'b.c = 1', '"""', "[[arr]]", "d = 1", "[ x . 'y' . \"z\" ]", "e.f = { g = 1, h.i = [1, { j = 2 }] }",
    "k = [", "  [1, 2],", "  # [in.comment]", "]", "[after]", 'l = "[no.header.either]"',
  ].join("\n"));
  for (const p of ["arr", "arr.d", "x.y.z", "x.y.z.e.f", "x.y.z.e.f.g", "x.y.z.e.f.h.i", "x.y.z.k", "after", "after.l", "a"]) assert.ok(paths.has(p), p);
  for (const p of ["no.header", "in.string", "b.c", "in.comment", "no.header.either"]) assert.ok(!paths.has(p), p);
});

test("scanner: valid TOML it has to read is not refused (dates with spaces, nested arrays, escapes, empty keys), and hostile input ends fast", () => {
  const valid = [
    'when = 1979-05-27 07:32:00Z\nn = [ [1, 2], [3, [4]] ]\n"" = 1\n\'\' = 2\ns = "a\\"b\\u00e9"\nm = """\n a \\\n   b\n"""\n',
    "[a]\nb = { c = [ { d = 1 }, { d = 2 } ], e.f = \"x\" }\n[[a.g]]\nh = 1\n[[a.g]]\nh = 2\n",
    "# only a comment\n",
    "",
  ];
  for (const text of valid) assert.equal(scanToml(text).uncertain, false, text);
  for (const text of ["a = [1,\n", "[a\nb = 1", 'a = "unterminated\n', "a = 1 2 = 3\n=\n", "a = '''x\n"]) assert.equal(scanToml(text).uncertain, true, text);
  const started = Date.now();
  assert.equal(scanToml(`a = ${"[".repeat(100000)}${"]".repeat(100000)}\n`).uncertain, true, "nesting is bounded");
  assert.equal(scanToml(Array.from({ length: 40000 }, () => '[[a]]\nk = """x\ny"""\nb.c = [1, { d = 3 }]\n').join("")).uncertain, false);
  assert.ok(Date.now() - started < 5000, "linear time");
});

test("safety check: a file the manifest's conflict list misses is still refused when the composed file would repeat a table", () => {
  const s = appendStd({ conflict_tables: [] });
  const original = `${CARGO}\n[workspace.lints.rust]\nunsafe_code = "warn"\n`;
  const t = cargoRepo(original);
  const r = cargoState(t, s, "--write");
  assert.equal(r.state.state, "blocked");
  assert.match(r.state.detail, /workspace\.lints\.rust/);
  assert.match(r.state.detail, /duplicate|twice|again|more than once/i);
  assert.equal(read(t, "Cargo.toml"), original);
  assert.equal(cargoState(t, s, "--check").code, 1, "a refused write is not clean");
});

test("safety check: a dotted key or an inline value that the fragment's header would clash with is refused too", () => {
  for (const text of [
    'workspace.lints.rust.unsafe_code = "warn"\n',
    'workspace = { lints = { rust = { unsafe_code = "warn" } } }\n',
    '[workspace]\nlints.clippy.panic = "warn"\n',
  ]) {
    const s = appendStd({ conflict_tables: [] });
    const t = cargoRepo(`${text}\n${CARGO}`);
    const r = cargoState(t, s, "--write");
    assert.equal(r.state.state, "blocked", text);
    assert.equal(read(t, "Cargo.toml"), `${text}\n${CARGO}`);
  }
});

test("safety check: it only looks at the lints area, so an unrelated repeat in the file does not block the append", () => {
  const s = appendStd({ conflict_tables: [] });
  const t = cargoRepo(`${CARGO}\n[profile.release]\nlto = true\n[profile.release]\nlto = false\n`);
  assert.equal(cargoState(t, s).state.state, "append-pending");
});

test("safety check: the real Rust and Python entries still append cleanly, and cargo parses the result", () => {
  const t = cargoRepo(CARGO + "\n[lints]\nworkspace = true\n");
  assert.equal(sync(STD, t, "--write").code, 0);
  assert.match(read(t, "Cargo.toml"), /\[workspace\.lints\.clippy\]/);
  assertCargoParses(t);
  const clean = cargoRepo();
  assert.equal(sync(STD, clean, "--write").code, 0);
  assertCargoParses(clean);
});

test("safety check: a file the old scanner would have corrupted is left parsing as it did", () => {
  const original = 'workspace = { lints = { rust = { unsafe_code = "warn" } } }\n\n[package]\nname = "x"\nversion = "0.1.0"\n';
  const t = cargoRepo(original);
  assert.equal(cargoState(t, STD, "--write").state.state, "blocked");
  assert.equal(read(t, "Cargo.toml"), original);
  assertCargoParses(t);
});

// ---- 2. versioned markers ------------------------------------------------------------------------------
const written = (fragment = FRAGMENT, text = CARGO) => {
  const s = appendStd({}, fragment);
  const t = cargoRepo(text);
  assert.equal(sync(s, t, "--write").code, 0);
  return { s, t };
};
const withNewFragment = (s, fragment) => put(s, "rust/lints.fragment.toml", fragment);
const blockOf = (text) => {
  const a = text.indexOf(`# ${MARKER} v`);
  const endAt = text.indexOf(END);
  return { before: text.slice(0, a), block: text.slice(a, endAt + END.length), after: text.slice(endAt + END.length) };
};

test("version: the start marker carries a version derived from the block's content, the end marker names the block", () => {
  const { t } = written();
  const text = read(t, "Cargo.toml");
  const lines = text.split("\n");
  assert.ok(lines.includes(START()), "start line: marker plus the hash of the normalised body");
  assert.ok(lines.includes(END));
  assert.match(START(), /^# tankster-standards: rust lints v[0-9a-f]{12}$/);
  assert.notEqual(blockVersion(FRAGMENT), blockVersion(V2));
});

test("version: a block that is intact and current is ok; --check is clean", () => {
  const { s, t } = written();
  assert.equal(cargoState(t, s, "--check").state.state, "ok");
  assert.equal(cargoState(t, s, "--check").code, 0);
});

test("version: a changed fragment makes the block append-outdated (drift); a dry run writes nothing", () => {
  const { s, t } = written();
  const before = snapshot(t);
  withNewFragment(s, V2);
  const r = cargoState(t, s, "--check");
  assert.equal(r.state.state, "append-outdated");
  assert.equal(r.code, 1);
  assert.deepEqual(snapshot(t), before);
  assert.equal(cargoState(t, s).state.state, "append-outdated");
  assert.deepEqual(snapshot(t), before);
});

test("version: --write replaces only the text between the markers; every byte outside them is identical", () => {
  const { s, t } = written(FRAGMENT, CARGO.replace("[package]", "# my header\n[package]"));
  put(t, "Cargo.toml", `${read(t, "Cargo.toml")}\n[profile.release]\nlto = true\n# trailing note`);
  const was = blockOf(read(t, "Cargo.toml"));
  withNewFragment(s, V2);
  const w = cargoState(t, s, "--write");
  assert.equal(w.code, 0, w.stderr);
  assert.ok(w.json.changed.includes("Cargo.toml"));
  const now = blockOf(read(t, "Cargo.toml"));
  assert.equal(now.before, was.before);
  assert.equal(now.after, was.after);
  assert.ok(now.block.startsWith(START(V2)));
  assert.ok(now.block.includes('unwrap_used = "warn"') && !now.block.includes('unwrap_used = "deny"'));
  assert.equal(cargoState(t, s, "--check").state.state, "ok");
  assert.equal([...read(t, "Cargo.toml").matchAll(/^# tankster-standards: rust lints v/gm)].length, 1);
});

test("version: an update that would repeat a table the repo defined outside the block is blocked, not applied", () => {
  const { s, t } = written();
  put(t, "Cargo.toml", `${read(t, "Cargo.toml")}\n[workspace.lints.cargo]\nall = "warn"\n`);
  const before = read(t, "Cargo.toml");
  withNewFragment(s, `${FRAGMENT}\n[workspace.lints.cargo]\nall = "deny"\n`);
  const r = cargoState(t, s, "--write");
  assert.equal(r.state.state, "blocked");
  assert.match(r.state.detail, /workspace\.lints\.cargo/);
  assert.equal(read(t, "Cargo.toml"), before);
});

test("version: an edited body is blocked with a reason, never ok, and never rewritten", () => {
  const { s, t } = written();
  const edited = read(t, "Cargo.toml").replace('unsafe_code = "deny"', 'unsafe_code = "warn"');
  assert.notEqual(edited, read(t, "Cargo.toml"), "the edit touches the block");
  put(t, "Cargo.toml", edited);
  for (const flags of [[], ["--check"], ["--write"]]) {
    const r = cargoState(t, s, ...flags);
    assert.equal(r.state.state, "blocked", flags.join());
    assert.match(r.state.detail, /edited|changed|differs/i);
    assert.equal(read(t, "Cargo.toml"), edited);
  }
  assert.equal(cargoState(t, s, "--check").code, 1);
});

test("version: an edited body is still blocked, not outdated, when the fragment has moved on as well", () => {
  const { s, t } = written();
  const edited = read(t, "Cargo.toml").replace('unsafe_code = "deny"', 'unsafe_code = "warn"');
  assert.notEqual(edited, read(t, "Cargo.toml"), "the edit touches the block");
  put(t, "Cargo.toml", edited);
  withNewFragment(s, V2);
  assert.equal(cargoState(t, s, "--write").state.state, "blocked");
  assert.equal(read(t, "Cargo.toml"), edited);
});

test("version: a deleted body, a lost end marker or an emptied block is blocked (a marker alone is never ok)", () => {
  const { s, t } = written();
  const text = read(t, "Cargo.toml");
  const { before, after } = blockOf(text);
  const cases = {
    "start and end only": `${before}${START()}\n${END}${after}`,
    "end marker removed": `${before}${START()}\n[workspace.lints.rust]\nunsafe_code = "forbid"\n${after}`,
    "lines deleted inside": text.replace(/^unwrap_used.*\n/m, ""),
    "start marker alone": `${CARGO}\n${START()}\n`,
  };
  for (const [what, content] of Object.entries(cases)) {
    put(t, "Cargo.toml", content);
    const r = cargoState(t, s, "--write");
    assert.equal(r.state.state, "blocked", what);
    assert.ok(r.state.detail, what);
    assert.equal(read(t, "Cargo.toml"), content, what);
  }
});

test("version: a marker without a version is blocked with a reason", () => {
  const t = cargoRepo(`${CARGO}\n# ${MARKER}\n[workspace.lints.rust]\nunsafe_code = "forbid"\n# end ${MARKER}\n`);
  const r = cargoState(t, appendStd());
  assert.equal(r.state.state, "blocked");
  assert.match(r.state.detail, /version/i);
});

test("version: a duplicated block (two start markers) is blocked, and nothing is changed", () => {
  const { s, t } = written();
  const text = read(t, "Cargo.toml");
  const { block } = blockOf(text);
  const doubled = `${text}\n${block}\n`;
  put(t, "Cargo.toml", doubled);
  const r = cargoState(t, s, "--write");
  assert.equal(r.state.state, "blocked");
  assert.match(r.state.detail, /twice|duplicate|more than one|two/i);
  assert.equal(read(t, "Cargo.toml"), doubled);
});

test("version: a marker line copied into a multi-line string is not a block, and a real block beside it still counts", () => {
  const inString = `${CARGO}\n[package.metadata.docs]\nnote = """\n${START()}\n${END}\n"""\n`;
  const s = appendStd();
  const t = cargoRepo(inString);
  assert.equal(cargoState(t, s).state.state, "append-pending", "no real block yet");
  assert.equal(sync(s, t, "--write").code, 0);
  const after = read(t, "Cargo.toml");
  assert.ok(after.startsWith(inString), "the string is untouched");
  assert.equal(cargoState(t, s, "--check").state.state, "ok");
  withNewFragment(s, V2);
  assert.equal(cargoState(t, s, "--write").state.state, "append-outdated");
  const updated = read(t, "Cargo.toml");
  assert.ok(updated.startsWith(inString), "an update leaves the copy inside the string alone");
  assert.ok(updated.includes(START(V2)));
});

test("version: CRLF files keep CRLF on append and on update, and an intact CRLF block is ok", () => {
  const crlf = CARGO.replace(/\n/g, "\r\n");
  const { s, t } = written(FRAGMENT, crlf);
  const text = read(t, "Cargo.toml");
  assert.ok(text.startsWith(crlf));
  assert.ok(!/[^\r]\n/.test(text), "no bare LF anywhere");
  assert.equal(cargoState(t, s, "--check").state.state, "ok");
  withNewFragment(s, V2);
  assert.equal(cargoState(t, s, "--write").state.state, "append-outdated");
  const updated = read(t, "Cargo.toml");
  assert.ok(!/[^\r]\n/.test(updated), "still no bare LF");
  assert.ok(updated.includes('unwrap_used = "warn"'));
  assert.equal(cargoState(t, s, "--check").state.state, "ok");
});

test("version: the lock does not track the block, and the real entries write versioned markers", () => {
  const t = cargoRepo();
  assert.equal(sync(STD, t, "--write").code, 0);
  assert.ok(!("Cargo.toml" in json(t, LOCK_PATH).files));
  assert.match(read(t, "Cargo.toml"), /^# tankster-standards: rust lints v[0-9a-f]{12}$/m);
  const py = tmp("std-tgt-");
  put(py, "pyproject.toml", '[project]\nname = "x"\n');
  assert.equal(sync(STD, py, "--write").code, 0);
  assert.match(read(py, "pyproject.toml"), /^# tankster-standards: python tools v[0-9a-f]{12}$/m);
  assert.match(read(py, "pyproject.toml"), /^# end tankster-standards: python tools$/m);
});

// ---- 3. Python configs in other files shadow the fragment ---------------------------------------------------
const PYPROJECT = '[project]\nname = "x"\nversion = "0.1.0"\n';
const pyWith = (rel, text) => {
  const t = tmp("std-tgt-");
  put(t, "pyproject.toml", PYPROJECT);
  put(t, rel, text);
  return t;
};
const pyState = (t, ...flags) => sync(STD, t, ...flags).json.files.find((f) => f.path === "pyproject.toml");
const SHADOW = [
  ["setup.cfg", "[tool:pytest]\naddopts = -q\n"],
  ["setup.cfg", "[mypy]\nstrict = True\n"],
  ["setup.cfg", "[coverage:run]\nbranch = True\n"],
  ["setup.cfg", "[coverage:report]\nfail_under = 10\n"],
  ["setup.cfg", "[metadata]\nname = x\n\n[tool:pytest]\ntestpaths = tests\n"],
  ["tox.ini", "[pytest]\naddopts = -q\n"],
  ["tox.ini", "[mypy]\nstrict = True\n"],
  ["tox.ini", "[coverage:run]\nbranch = True\n"],
];
for (const [file, text] of SHADOW) {
  test(`python: ${file} with ${text.match(/\[(?:tool:pytest|mypy|pytest|coverage:\w+)\]/)[0]} shadows the fragment, so the append is blocked`, () => {
    const t = pyWith(file, text);
    const r = pyState(t, "--write");
    assert.equal(r.state, "blocked");
    assert.ok(r.detail.includes(file), r.detail);
    assert.equal(read(t, "pyproject.toml"), PYPROJECT);
  });
}
const FINE = [
  ["setup.cfg", "[metadata]\nname = x\n\n[options]\npackages = find:\n\n[flake8]\nmax-line-length = 100\n\n[isort]\nprofile = black\n"],
  ["setup.cfg", "[mypy-foo.*]\nignore_errors = True\n"],
  ["setup.cfg", "# [tool:pytest]\n; [mypy]\n[metadata]\nname = x\ndescription = a\n  [tool:pytest]\n"],
  ["tox.ini", "[tox]\nenvlist = py311\n\n[testenv]\ncommands = pytest\n\n[flake8]\nmax-line-length = 100\n"],
];
for (const [file, text] of FINE) {
  test(`python: ${file} without a section of ours is not a conflict`, () => {
    const t = pyWith(file, text);
    assert.equal(pyState(t).state, "append-pending");
  });
}

test("python: the section lists are in the manifest, and a bad one is refused", () => {
  const e = json(REAL_STANDARDS, "sync/manifest.json").files.find((f) => f.path === "pyproject.toml");
  assert.ok(e.conflict_sections["setup.cfg"].includes("tool:pytest"));
  assert.ok(e.conflict_sections["tox.ini"].includes("pytest"));
  for (const sec of [...e.conflict_sections["setup.cfg"], ...e.conflict_sections["tox.ini"]]) assert.ok(!/flake8|isort/.test(sec), sec);
  for (const bad of [{ "../x.cfg": ["a"] }, { "setup.cfg": "mypy" }, { "setup.cfg": ["a b"] }, { "setup.cfg": [""] }, ["setup.cfg"]]) {
    const copy = cloneStd();
    rewriteManifest(copy, (m) => (m.files.find((f) => f.path === "pyproject.toml").conflict_sections = bad));
    const r = run(["--standards", copy, "--target", makeTarget("python")]);
    assert.equal(r.code, 2, JSON.stringify(bad));
    assert.match(r.stderr, /conflict/, JSON.stringify(bad));
  }
});

// ---- 4. the property-test seed is for new repositories only --------------------------------------------------
test("the sync never writes a test file into an existing repository, and the allow-list has none", async () => {
  const { ALLOWED_PATHS } = await import("../sync.mjs");
  assert.ok(!ALLOWED_PATHS.some((p) => /(^|\/)tests?\//.test(p)), "no test path is writable");
  const manifest = json(REAL_STANDARDS, "sync/manifest.json");
  assert.ok(!manifest.files.some((f) => /(^|\/)tests?\//.test(f.path)));
  const py = tmp("std-tgt-");
  put(py, "pyproject.toml", PYPROJECT);
  put(py, "tests/test_mine.py", "def test_mine():\n    pass\n");
  const w = sync(STD, py, "--write");
  assert.equal(w.code, 0, w.stderr);
  assert.ok(!exists(py, "tests/test_properties.py"));
  assert.deepEqual(w.json.changed.filter((p) => p.startsWith("tests/")), []);
  assert.ok(!w.json.files.some((f) => f.path.startsWith("tests/")));
});

test("a new Python repository still gets the property test, from the template layout", () => {
  const out = join(tmp("std-asm-"), "repo");
  const r = spawnSync(process.execPath, [join(STD, "template", "assemble.mjs"), "--lang", "python", "--out", out], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(read(out, "tests/test_properties.py"), readFileSync(join(STD, "python/hypothesis_example_test.py"), "utf8"));
  assert.equal(run(["--standards", STD, "--target", out, "--check"]).code, 0, "and the sync has nothing to say about it");
  const layout = json(REAL_STANDARDS, "template/layout.json");
  assert.ok(layout.files.some((f) => f.to === "tests/test_properties.py" && f.root === "standards" && f.languages.join() === "python"));
});

test("a layout entry may read only the standards directories a sync entry may", () => {
  for (const bad of [{ root: "nope" }, { from: "../sync/sync.mjs" }, { from: "sync/sync.mjs" }, { from: "python/../sync/sync.mjs" }]) {
    const copy = cloneStd();
    const layoutPath = join(copy, "template/layout.json");
    const layout = json(copy, "template/layout.json");
    Object.assign(layout.files.find((f) => f.to === "tests/test_properties.py"), bad);
    put(copy, "template/layout.json", JSON.stringify(layout, null, 2));
    const out = join(tmp("std-asm-"), "repo");
    const r = spawnSync(process.execPath, [join(copy, "template", "assemble.mjs"), "--lang", "python", "--out", out], { encoding: "utf8" });
    assert.equal(r.status, 2, JSON.stringify(bad) + layoutPath);
    assert.ok(!exists(out, "tests/test_properties.py"));
  }
});

// ---- 5. Rust: members must opt in to the workspace lints --------------------------------------------------------
// A top-level dotted key must come before the first header, or it belongs to that header's table.
const member = (name, lints = "") => `${lints.startsWith("[") || lints === "" ? "" : lints}[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n${lints.startsWith("[") ? lints : ""}`;
function workspace({ a = "[lints]\nworkspace = true\n", b = "", members = '["crates/a", "crates/b"]', extra = "" } = {}) {
  const t = tmp("std-tgt-");
  put(t, "Cargo.toml", `[workspace]\nresolver = "2"\nmembers = ${members}\n${extra}`);
  put(t, "crates/a/Cargo.toml", member("a", a));
  put(t, "crates/b/Cargo.toml", member("b", b));
  return t;
}
const findings = (r) => r.json.findings.filter((f) => f.code === "lints-not-opted-in");

test("rust: after the append a note says members must opt in, and --check warns (exit code unchanged) for the ones that have not", () => {
  const t = workspace();
  const w = sync(STD, t, "--write");
  assert.equal(w.code, 0, w.stderr);
  assert.ok(w.json.notes.some((n) => n.path === "Cargo.toml" && n.code === "members-must-opt-in" && /workspace = true/.test(n.message)));
  assert.equal(w.json.files.find((f) => f.path === "Cargo.toml").state, "append-pending", "the report says what the run found, the note says what is left");
  const f = findings(w);
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, "warning");
  assert.deepEqual(f[0].members, ["crates/b"]);
  const c = sync(STD, t, "--check");
  assert.equal(c.code, 0, "a warning does not change the exit code");
  assert.deepEqual(findings(c)[0].members, ["crates/b"]);
  assert.deepEqual(c.json.notes, [], "the note is for the run that appended");
  assertCargoParses(t, ["crates/a", "crates/b"]);
  const text = run(["--standards", STD, "--target", t, "--check"]);
  assert.match(text.stdout, /warning: lints-not-opted-in/);
  assert.match(text.stdout, /crates\/b/);
  assert.doesNotMatch(text.stdout, /crates\/a\b/);
});

test("rust: the finding goes away once every member opts in, in any form cargo accepts", () => {
  for (const lints of ["[lints]\nworkspace = true\n", "lints.workspace = true\n", "lints = { workspace = true }\n", "[lints]\n  workspace   =   true  # yes\n"]) {
    const t = workspace({ b: lints });
    assert.equal(sync(STD, t, "--write").code, 0);
    assert.deepEqual(findings(sync(STD, t, "--check")), [], lints);
  }
  const off = workspace({ b: "[lints]\nworkspace = false\n" });
  sync(STD, off, "--write");
  assert.deepEqual(findings(sync(STD, off, "--check"))[0].members, ["crates/b"], "false is not opting in");
});

test("rust: glob members, excluded members, a root package and missing member files are handled", () => {
  const t = workspace({ members: '["crates/*"]', extra: 'exclude = ["crates/b"]\n' });
  sync(STD, t, "--write");
  assert.deepEqual(findings(sync(STD, t, "--check")), [], "b is excluded");
  const globbed = workspace({ members: '["crates/*"]' });
  put(globbed, "crates/notes/README.md", "no manifest here\n");
  sync(STD, globbed, "--write");
  assert.deepEqual(findings(sync(STD, globbed, "--check"))[0].members, ["crates/b"], "a directory with no manifest is not a member");
  const rooted = tmp("std-tgt-");
  put(rooted, "Cargo.toml", `${member("root")}\n[workspace]\nmembers = ["crates/a"]\n`);
  put(rooted, "crates/a/Cargo.toml", member("a", "[lints]\nworkspace = true\n"));
  sync(STD, rooted, "--write");
  assert.deepEqual(findings(sync(STD, rooted, "--check"))[0].members, ["."], "the root package is a member too");
  const single = cargoRepo();
  sync(STD, single, "--write");
  assert.deepEqual(findings(sync(STD, single, "--check"))[0].members, ["."]);
  const unchecked = workspace({ members: '["crates/**"]' });
  sync(STD, unchecked, "--write");
  const warn = sync(STD, unchecked, "--check").json.findings.find((f) => f.code === "lints-opt-in-unchecked");
  assert.ok(warn && warn.severity === "warning", "a pattern it cannot expand is said, not guessed");
});

test("rust: no finding before the block is there, and none when the append was refused", () => {
  const t = workspace();
  const dry = sync(STD, t);
  assert.deepEqual(dry.json.findings, []);
  const blocked = workspace({ extra: '[workspace.lints.rust]\nunsafe_code = "warn"\n' });
  const r = sync(STD, blocked, "--write");
  assert.equal(r.json.files.find((f) => f.path === "Cargo.toml").state, "blocked");
  assert.deepEqual(r.json.findings, []);
  assert.deepEqual(r.json.notes, []);
});

test("rust: the opt-in check is named in the manifest, and an unknown name or a misplaced one is refused", () => {
  const e = json(REAL_STANDARDS, "sync/manifest.json").files.find((f) => f.path === "Cargo.toml");
  assert.equal(typeof e.opt_in, "string");
  for (const edit of [(m) => (m.files.find((f) => f.path === "Cargo.toml").opt_in = "nope"), (m) => (m.files.find((f) => f.path === "deny.toml").opt_in = "cargo-lints")]) {
    const copy = cloneStd();
    rewriteManifest(copy, edit);
    const r = run(["--standards", copy, "--target", cargoRepo()]);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /opt_in/);
  }
});

// ---- 6. profile priority and orphans -------------------------------------------------------------------------------
const nodeRepo = (extra = {}) => {
  const t = tmp("std-tgt-");
  put(t, "package.json", JSON.stringify({ private: true, dependencies: {} }));
  for (const [rel, c] of Object.entries(extra)) put(t, rel, c);
  return t;
};
const profileOf = (std, t, ...flags) => sync(std, t, ...flags).json.profiles.node;
const astroOnWorkers = () => {
  const t = tmp("std-tgt-");
  put(t, "package.json", JSON.stringify({ dependencies: { astro: "7.0.0" } }));
  put(t, "wrangler.jsonc", "{}\n");
  return t;
};

test("profile priority: the manifest says which profile wins, and the detect list's order does not matter", () => {
  const priority = json(REAL_STANDARDS, "sync/manifest.json").profiles.node.profile_priority;
  assert.ok(Array.isArray(priority) && priority.length >= 2);
  assert.ok(priority.indexOf("astro") < priority.indexOf("workers"), "an Astro site on Workers is an Astro site");
  assert.equal(profileOf(STD, astroOnWorkers()), "astro");
  const reversed = cloneStd();
  rewriteManifest(reversed, (m) => m.profiles.node.detect.reverse());
  assert.equal(profileOf(reversed, astroOnWorkers()), "astro", "reordering detect changes nothing");
  const flipped = cloneStd();
  rewriteManifest(flipped, (m) => (m.profiles.node.profile_priority = ["workers", "astro"]));
  assert.equal(profileOf(flipped, astroOnWorkers()), "workers", "the priority key decides");
  assert.equal(profileOf(STD, astroOnWorkers(), "--profile", "workers"), "workers", "--profile still overrides");
});

test("profile priority: it must list every detect profile once, and nothing else", () => {
  for (const bad of [["astro"], ["astro", "workers", "workers"], ["astro", "nope"], "astro", [], undefined]) {
    const copy = cloneStd();
    rewriteManifest(copy, (m) => (bad === undefined ? delete m.profiles.node.profile_priority : (m.profiles.node.profile_priority = bad)));
    const r = run(["--standards", copy, "--target", nodeRepo()]);
    assert.equal(r.code, 2, JSON.stringify(bad));
    assert.match(r.stderr, /profile_priority/, JSON.stringify(bad));
  }
});

test("a profile flip reports the managed file the old profile left behind as orphaned, and never deletes it", () => {
  const t = nodeRepo({ "wrangler.jsonc": "{}\n" });
  assert.equal(sync(STD, t, "--write").code, 0);
  const shared = read(t, "tsconfig.bundler.shared.json");
  assert.ok("tsconfig.bundler.shared.json" in json(t, LOCK_PATH).files);
  rmSync(join(t, "wrangler.jsonc"));
  const flip = ["--profile", "node"];
  const before = sync(STD, t, "--check", ...flip);
  const row = before.json.files.find((f) => f.path === "tsconfig.bundler.shared.json");
  assert.equal(row.state, "orphaned");
  assert.match(row.detail, /profile/);
  assert.equal(before.code, 1, "the lock still lists it, so there is something to write");
  const w = sync(STD, t, "--write", ...flip);
  assert.equal(w.code, 0, w.stderr);
  assert.equal(read(t, "tsconfig.bundler.shared.json"), shared, "kept, byte for byte");
  assert.ok(!("tsconfig.bundler.shared.json" in json(t, LOCK_PATH).files), "no longer tracked");
  const after = sync(STD, t, "--check");
  assert.equal(after.json.profiles.node, "node", "the lock remembers the flip");
  assert.equal(after.json.files.find((f) => f.path === "tsconfig.bundler.shared.json").state, "orphaned", "still said, run after run");
  assert.equal(after.code, 0, "an orphan is a report, not drift");
});

test("orphaned is only said for a file we shipped: a repo's own file of that name, or a repo on the profile that ships it, is not", () => {
  const own = nodeRepo({ "tsconfig.bundler.shared.json": '{"mine":true}\n' });
  const r = sync(STD, own, "--check");
  assert.ok(!r.json.files.some((f) => f.state === "orphaned"));
  const on = nodeRepo({ "wrangler.jsonc": "{}\n" });
  sync(STD, on, "--write");
  assert.ok(!sync(STD, on, "--check").json.files.some((f) => f.state === "orphaned"));
});

// ---- 7. file modes ---------------------------------------------------------------------------------------------------------
const mode = (root, rel) => statSync(join(root, rel)).mode & 0o7777;

test("an existing file keeps its mode when it is rewritten, and a new file gets 0644", () => {
  const t = nodeRepo();
  assert.equal(sync(STD, t, "--write").code, 0);
  assert.equal(mode(t, ".editorconfig"), 0o644);
  chmodSync(join(t, "standards/check/check.mjs"), 0o755);
  chmodSync(join(t, ".editorconfig"), 0o640);
  put(t, ".editorconfig", "# stale\n");
  chmodSync(join(t, ".editorconfig"), 0o640);
  put(t, "standards/check/check.mjs", "// stale\n");
  chmodSync(join(t, "standards/check/check.mjs"), 0o755);
  const w = sync(STD, t, "--write");
  assert.ok(w.json.changed.includes(".editorconfig") && w.json.changed.includes("standards/check/check.mjs"));
  assert.equal(mode(t, ".editorconfig"), 0o640);
  assert.equal(mode(t, "standards/check/check.mjs"), 0o755);
  assert.notEqual(read(t, "standards/check/check.mjs"), "// stale\n");
});

test("an appended file keeps its mode too", () => {
  const t = cargoRepo();
  chmodSync(join(t, "Cargo.toml"), 0o600);
  assert.equal(sync(STD, t, "--write").code, 0);
  assert.equal(mode(t, "Cargo.toml"), 0o600);
  const { s, t: u } = written();
  chmodSync(join(u, "Cargo.toml"), 0o664);
  withNewFragment(s, V2);
  cargoState(u, s, "--write");
  assert.equal(mode(u, "Cargo.toml"), 0o664, "an in-place block update as well");
});

test("no manifest entry asks for an executable bit: hooks run the scripts through node and python3", () => {
  const manifest = json(REAL_STANDARDS, "sync/manifest.json");
  assert.ok(!manifest.files.some((f) => "executable" in f), "decided: the exec bit is not shipped; an existing one is kept");
  const hooks = readFileSync(join(STD, "check/lefthook.yml"), "utf8");
  assert.match(hooks, /run: node standards\/check\/check\.mjs/);
});

// ---- 8. CI must run the heads tests against the real heads ----------------------------------------------------------------------
test("REQUIRE_HEADS turns a fallback to the pinned fixtures into a failure", () => {
  assert.throws(() => assertHeadsWhenRequired({ from: "fixtures" }, { REQUIRE_HEADS: "1" }), /REQUIRE_HEADS/);
  assert.doesNotThrow(() => assertHeadsWhenRequired({ from: "heads" }, { REQUIRE_HEADS: "1" }));
  assert.doesNotThrow(() => assertHeadsWhenRequired({ from: "fixtures" }, {}));
  assert.doesNotThrow(() => assertHeadsWhenRequired({ from: "fixtures" }, { REQUIRE_HEADS: "" }));
});

// ---- round 5: repo-owned lines live outside the block ------------------------------------------------------------------------
const SEED = '[package.metadata.tankster]\npaths = ["src"]  # repo-specific\n';
const SEED_START = `# ${MARKER} repo-owned`;
const SEED_END = `# end ${MARKER} repo-owned`;
const seedStd = (over = {}, fragment = FRAGMENT) => {
  const s = appendStd({ seed_source: "rust/repo-owned.toml", ...over }, fragment);
  put(s, "rust/repo-owned.toml", SEED);
  return s;
};
const seedWritten = (over = {}) => {
  const s = seedStd(over);
  const t = cargoRepo();
  assert.equal(sync(s, t, "--write").code, 0);
  return { s, t };
};

test("repo-owned part: the first append writes the block, then a repo-owned region once; cargo parses it", () => {
  const { s, t } = seedWritten();
  const text = read(t, "Cargo.toml");
  assert.ok(text.startsWith(CARGO));
  const lines = text.split("\n");
  assert.ok(lines.includes(START()) && lines.includes(END) && lines.includes(SEED_START) && lines.includes(SEED_END));
  assert.ok(text.indexOf(END) < text.indexOf(SEED_START), "the block first, the repo-owned region after it");
  assert.ok(text.includes(SEED.trim()));
  assert.equal(cargoState(t, s, "--check").state.state, "ok");
  assert.ok(!(START() + SEED).includes(SEED_START), "the repo-owned marker is not the block's marker");
  assertCargoParses(t);
});

test("repo-owned part: editing it is not an edit of the block: --check stays clean, an update leaves it alone", () => {
  const { s, t } = seedWritten();
  const edited = read(t, "Cargo.toml").replace('paths = ["src"]', 'paths = ["mypkg", "tests"]\nextra = true');
  put(t, "Cargo.toml", edited);
  for (const flag of ["--check", "--write"]) {
    const r = cargoState(t, s, flag);
    assert.equal(r.state.state, "ok", flag);
    assert.equal(r.code, 0);
  }
  assert.equal(read(t, "Cargo.toml"), edited);
  put(s, "rust/lints.fragment.toml", V2);
  assert.equal(cargoState(t, s, "--write").state.state, "append-outdated");
  const now = read(t, "Cargo.toml");
  assert.ok(now.includes('paths = ["mypkg", "tests"]\nextra = true'), "the repo's edit survives a standard bump");
  assert.ok(now.includes('unwrap_used = "warn"'));
  assert.equal(cargoState(t, s, "--check").code, 0);
});

test("repo-owned part: it is written once. Restoring a damaged block (delete it, run again) appends the block only", () => {
  const { s, t } = seedWritten({ conflict_tables: ["workspace.lints", "package.metadata.tankster"] });
  const text = read(t, "Cargo.toml");
  const { before, after } = blockOf(text);
  put(t, "Cargo.toml", `${before}${after}`.replace(/\n\n+# tankster/, "\n\n# tankster"));
  const r = cargoState(t, s, "--write");
  assert.equal(r.state.state, "append-pending", JSON.stringify(r.state));
  const now = read(t, "Cargo.toml");
  assert.equal([...now.matchAll(new RegExp(`^${SEED_START}$`, "gm"))].length, 1, "no second repo-owned region");
  assert.equal(cargoState(t, s, "--check").state.state, "ok");
});

test("repo-owned part: a table in both parts is refused as a duplicate, and nothing is written", () => {
  const s = seedStd();
  put(s, "rust/repo-owned.toml", '[workspace.lints.rust]\nunsafe_code = "warn"\n');
  const t = cargoRepo();
  const r = cargoState(t, s, "--write");
  assert.equal(r.state.state, "blocked");
  assert.match(r.state.detail, /workspace\.lints\.rust/);
  assert.equal(read(t, "Cargo.toml"), CARGO);
});

test("repo-owned part: the manifest names it only on append entries, inside a standards directory", () => {
  for (const edit of [
    (m) => (m.files.find((f) => f.path === "deny.toml").seed_source = "rust/clippy.toml"),
    (m) => (m.files.find((f) => f.path === "Cargo.toml").seed_source = "../README.md"),
    (m) => (m.files.find((f) => f.path === "Cargo.toml").seed_source = "sync/sync.mjs"),
    (m) => (m.files.find((f) => f.path === "Cargo.toml").seed_source = "rust/not-there.toml"),
  ]) {
    const copy = cloneStd();
    rewriteManifest(copy, edit);
    const r = run(["--standards", copy, "--target", cargoRepo()]);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /seed_source|source|missing/);
  }
});

test("an edited block says how to get back: restore the text, or delete the block and run again; repo settings go outside it", () => {
  const { s, t } = written();
  put(t, "Cargo.toml", read(t, "Cargo.toml").replace('unsafe_code = "deny"', 'unsafe_code = "warn"'));
  const detail = cargoState(t, s, "--check").state.detail;
  assert.match(detail, /restore/i);
  assert.match(detail, /delete/i);
  assert.match(detail, /outside/i);
});

// ---- round 5 minors -----------------------------------------------------------------------------------------------------------------
test("bytes outside an outdated block are replaced byte for byte, invalid UTF-8 included", () => {
  const { s, t } = written();
  const text = Buffer.from(read(t, "Cargo.toml"), "utf8");
  const at = text.indexOf("[package]");
  const withBad = Buffer.concat([text.subarray(0, at), Buffer.from("# caf\xe9 \xff\n", "latin1"), text.subarray(at), Buffer.from("\n# na\xefve tail \xfe\n", "latin1")]);
  writeFileSync(join(t, "Cargo.toml"), withBad);
  put(s, "rust/lints.fragment.toml", V2);
  const r = cargoState(t, s, "--write");
  assert.equal(r.state.state, "append-outdated");
  const now = readFileSync(join(t, "Cargo.toml"));
  const a = withBad.indexOf(`# ${MARKER} v`);
  const b = withBad.indexOf(END) + END.length;
  assert.ok(now.subarray(0, a).equals(withBad.subarray(0, a)), "the bytes before are identical");
  assert.ok(now.subarray(now.length - (withBad.length - b)).equals(withBad.subarray(b)), "the bytes after are identical");
  assert.ok(now.includes(START(V2)));
  assert.ok(!now.includes(Buffer.from([0xef, 0xbf, 0xbd])), "no replacement character was introduced");
});

test("a byte-order mark before a block on the first line is skipped, not mistaken for text", () => {
  const { s } = written();
  const t = cargoRepo("");
  const block = `${START()}\n${FRAGMENT.replace(/\n*$/, "\n")}${END}\n`;
  writeFileSync(join(t, "Cargo.toml"), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(block)]));
  assert.equal(cargoState(t, s, "--check").state.state, "ok");
  put(s, "rust/lints.fragment.toml", V2);
  assert.equal(cargoState(t, s, "--write").state.state, "append-outdated");
  const now = readFileSync(join(t, "Cargo.toml"));
  assert.deepEqual([...now.subarray(0, 3)], [0xef, 0xbb, 0xbf], "the BOM is kept");
  assert.ok(now.toString("utf8").includes(START(V2)));
});

test("a block that gained blank lines is an edited block: the version covers every byte of the body", () => {
  const { s, t } = written();
  const text = read(t, "Cargo.toml");
  put(t, "Cargo.toml", text.replace(END, `\n\n${END}`));
  const r = cargoState(t, s, "--check");
  assert.equal(r.state.state, "blocked");
  put(t, "Cargo.toml", text.replace(START(), `${START()}\n`));
  assert.equal(cargoState(t, s, "--check").state.state, "blocked");
});

test("the Python template is green on a fresh repo: it declares a project and its dev packages, and the caller installs them", () => {
  const out = join(tmp("std-asm-"), "repo");
  const r = spawnSync(process.execPath, [join(STD, "template", "assemble.mjs"), "--lang", "python", "--out", out], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const toml = read(out, "pyproject.toml");
  assert.match(toml, /^\[project\]$/m);
  assert.match(toml, /^\[dependency-groups\]$/m);
  const dev = /^dev = \[([^\]]*)\]/m.exec(toml)?.[1] ?? "";
  for (const pkg of ["hypothesis", "pytest"]) assert.ok(dev.includes(pkg), `${pkg} is in the dev group`);
  const ci = read(STD, "template/lang/python/.github/workflows/ci.yml");
  assert.match(ci, /extra-install:.*--group dev/, "the shared pipeline installs the dev group, not a second list");
  assert.equal(scanToml(toml).uncertain, false);
  assert.equal(run(["--standards", STD, "--target", out, "--check"]).code, 0);
});

test("the sync README tells consumers to put the pull-request limits file under CODEOWNERS", () => {
  const text = readFileSync(join(REAL_STANDARDS, "sync", "README.md"), "utf8");
  assert.match(text, /CODEOWNERS/);
});

// ---- round 6: the real Python entry uses the repo-owned part -----------------------------------------------------------------
const HEADS = headsTree();
const assemblePython = (std) => {
  const out = join(tmp("std-asm-"), "repo");
  const r = spawnSync(process.execPath, [join(std, "template", "assemble.mjs"), "--lang", "python", "--out", out], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return out;
};
const pyStates = (std, t, ...flags) => Object.fromEntries(sync(std, t, ...flags).json.files.map((f) => [f.path, f.state]));

test("the real Python entry names the standard part and the repo-owned part", () => {
  const e = json(REAL_STANDARDS, "sync/manifest.json").files.find((f) => f.path === "pyproject.toml");
  assert.equal(e.source, "python/pyproject.fragment.toml");
  assert.equal(e.seed_source, "python/pyproject.repo.toml");
});

for (const [what, std] of [["the fixtures", () => STD], ["the branch heads (or the fixtures that mirror the split until it lands)", () => HEADS.dir]]) {
  test(`a Python repo that edits its own settings stays in sync (${what})`, () => {
    const t = assemblePython(std());
    assert.equal(sync(std(), t, "--check").code, 0);
    const text = read(t, "pyproject.toml");
    assert.ok(text.includes('src = ["src", "tests"]'), "the repo-specific line is in the file");
    const { block } = blockOf(text);
    assert.doesNotMatch(block, /repo-specific/, "no repo-specific line is left inside the versioned block");
    assert.ok(text.indexOf("# end tankster-standards: python tools\n") < text.indexOf("# tankster-standards: python tools repo-owned"), "the repo-owned region follows the block");
    put(t, "pyproject.toml", text.replace('src = ["src", "tests"]', 'src = ["mypkg", "tests"]').replace("only_mutate = []", 'only_mutate = ["mypkg/a.py"]'));
    const c = sync(std(), t, "--check");
    assert.equal(c.code, 0, JSON.stringify(c.json.files.filter((f) => f.state !== "ok" && f.state !== "seed-present")));
    assert.equal(c.json.files.find((f) => f.path === "pyproject.toml").state, "ok");
    const w = sync(std(), t, "--write");
    assert.deepEqual(w.json.changed, []);
    assert.ok(read(t, "pyproject.toml").includes('src = ["mypkg", "tests"]'));
  });
}

test("the branch-heads tree reads the repo-owned file from the head as soon as the head has it", () => {
  const onHead = headsTree().pending.length === 0;
  if (onHead) assert.ok(exists(HEADS.dir, "python/pyproject.repo.toml"));
  else assert.deepEqual(HEADS.pending, ["python/pyproject.fragment.toml", "python/pyproject.repo.toml"]);
});

test("a block deleted next to a repo-owned region is restored before the region, in one piece", () => {
  const { s, t } = seedWritten();
  const text = read(t, "Cargo.toml");
  const { before, after } = blockOf(text);
  put(t, "Cargo.toml", before + after.replace(/^\n+/, "\n"));
  assert.equal(cargoState(t, s, "--write").code, 0);
  const now = read(t, "Cargo.toml");
  assert.ok(now.indexOf(START()) < now.indexOf(SEED_START), "the block comes first");
  assert.match(now, new RegExp(`${END.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\n\\n${SEED_START}\\n`), "and sits right before the region");
  assert.equal(cargoState(t, s, "--check").state.state, "ok");
  assertCargoParses(t);
});

test("a repo-owned source that starts with a bare key is refused: it would join the block's last table", () => {
  for (const bad of ['paths = ["src"]\n', '# comment\nname = "x"\n[package.metadata.a]\nb = 1\n']) {
    const s = seedStd();
    put(s, "rust/repo-owned.toml", bad);
    const r = run(["--standards", s, "--target", cargoRepo()]);
    assert.equal(r.code, 2, bad);
    assert.match(r.stderr, /seed_source.*table header|table header.*seed_source/, bad);
  }
});

test("a repo-owned or standard source that is not TOML is named as such, and a byte-order mark in the seed is dropped", () => {
  const broken = seedStd();
  put(broken, "rust/repo-owned.toml", '[a]\nb = "unterminated\n');
  const r = run(["--standards", broken, "--target", cargoRepo()]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /seed_source/);
  const bad = appendStd({}, '[workspace.lints.rust]\nx = "unterminated\n');
  const r2 = run(["--standards", bad, "--target", cargoRepo()]);
  assert.equal(r2.code, 2);
  assert.match(r2.stderr, /source/);
  const bom = seedStd();
  writeFileSync(join(bom, "rust/repo-owned.toml"), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(SEED)]));
  const t = cargoRepo();
  assert.equal(sync(bom, t, "--write").code, 0);
  assert.ok(!readFileSync(join(t, "Cargo.toml")).includes(Buffer.from([0xef, 0xbb, 0xbf])), "no BOM in the middle of the file");
  assert.equal(cargoState(t, bom, "--check").state.state, "ok");
  assertCargoParses(t);
});

test("a repo-owned region whose end marker is gone is reported as that, not as a conflict", () => {
  const { s, t } = seedWritten({ conflict_tables: ["workspace.lints", "package.metadata.tankster"] });
  const text = read(t, "Cargo.toml");
  const { before } = blockOf(text);
  put(t, "Cargo.toml", `${before}\n${SEED_START}\n${SEED}`);
  const r = cargoState(t, s, "--write");
  assert.equal(r.state.state, "blocked");
  assert.match(r.state.detail, /repo-owned/);
  assert.match(r.state.detail, /end marker/);
  assert.doesNotMatch(r.state.detail, /already defines/);
});

test("the README says the repo-owned region is read for the whole-file check, and what that blocks", () => {
  const text = readFileSync(join(REAL_STANDARDS, "sync", "README.md"), "utf8");
  assert.doesNotMatch(text, /never read/i);
  assert.match(text, /whole-file/i);
  assert.match(text, /whole-file CRLF/, "line endings are not part of the version, in one line");
  assert.doesNotMatch(readFileSync(join(REAL_STANDARDS, "sync", "sync.mjs"), "utf8"), /never read or changed/);
});

test("a block converted wholesale between LF and CRLF is not an edit (deliberate)", () => {
  const { s, t } = written();
  put(t, "Cargo.toml", read(t, "Cargo.toml").replace(/\n/g, "\r\n"));
  assert.equal(cargoState(t, s, "--check").state.state, "ok");
});

test("the Python template has one list of its test packages, in pyproject, and the caller installs from it", () => {
  const ci = read(STD, "template/lang/python/.github/workflows/ci.yml");
  assert.match(ci, /extra-install:.*--group dev/);
  assert.doesNotMatch(ci, /hypothesis|pytest hypothesis/, "the package names are not repeated in the caller");
  const toml = read(STD, "template/lang/python/pyproject.toml");
  assert.match(toml, /^\[build-system\]$/m);
  assert.match(toml, /^where = \["src"\]$/m, "the package is found where the baseline's typecheck and coverage look");
  assert.match(toml, /^dev = \[.*hypothesis.*\]/m);
});

test("the assembled Python template's own test passes (the packages are installed for the run, or the test says why it cannot)", (t) => {
  const out = assemblePython(STD);
  const have = () => spawnSync("python3", ["-c", "import hypothesis, pytest"], { env: { ...process.env, PYTHONPATH: deps } }).status === 0;
  const deps = join(tmp("std-deps-"), "site");
  let ok = spawnSync("python3", ["-c", "import hypothesis, pytest"]).status === 0;
  const env = { ...process.env };
  if (!ok) {
    const i = spawnSync("python3", ["-m", "pip", "install", "--quiet", "--target", deps, "hypothesis", "pytest"], { encoding: "utf8", timeout: 180000 });
    env.PYTHONPATH = deps;
    ok = i.status === 0 && have();
  }
  if (!ok) {
    if (process.env.REQUIRE_HEADS) assert.fail("hypothesis and pytest could not be installed, so the template's own test did not run");
    t.skip("hypothesis and pytest are not installed and could not be (no network); the template test did not run");
    return;
  }
  const r = spawnSync("python3", ["-m", "pytest", "-q", "-p", "no:cacheprovider"], { cwd: out, encoding: "utf8", env });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

// ---- round 6: the assembler's failures are plain messages and leave nothing behind ------------------------------------
test("assemble: a node fragment that throws is a plain error, and the output directory is left empty so a retry works", () => {
  const std = cloneStd();
  const fragment = join(std, "typescript", "package-fragment.mjs");
  mkdirSync(dirname(fragment), { recursive: true });
  writeFileSync(fragment, 'export const fragment = () => { throw new Error("boom: bad profile"); };\n');
  const assemble = (out) => spawnSync(process.execPath, [join(std, "template", "assemble.mjs"), "--lang", "node", "--out", out], { encoding: "utf8" });
  const fresh = join(tmp("std-asm-"), "out");
  const r = assemble(fresh);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /^assemble: .*boom: bad profile/m);
  assert.doesNotMatch(r.stderr, /\n\s+at /, "no raw stack trace");
  assert.ok(!existsSync(fresh), "a directory the assembler made is removed");
  const empty = tmp("std-asm-empty-");
  assert.equal(assemble(empty).status, 2);
  assert.deepEqual(readdirSync(empty), [], "a directory that was empty is empty again");
  writeFileSync(fragment, 'export const fragment = () => ({ scripts: {} });\n');
  assert.equal(assemble(empty).status, 0, "the retry is not refused as non-empty");
});

test("assemble: a failure nobody foresaw (broken layout, a copy that cannot be made) still empties the output directory", () => {
  const assemble = (std, out) => spawnSync(process.execPath, [join(std, "template", "assemble.mjs"), "--lang", "rust", "--out", out], { encoding: "utf8" });
  const breakLayout = (std) => writeFileSync(join(std, "template", "layout.json"), "{ not json");
  // The second entry needs a directory where the first one wrote a file.
  const breakCopy = (std) => put(std, "template/layout.json", JSON.stringify({ files: [
    { to: "a", from: "common/CONTRIBUTING.md", languages: "all" },
    { to: "a/b", from: "common/CONTRIBUTING.md", languages: "all" },
  ] }));
  for (const breakIt of [breakLayout, breakCopy]) {
    const std = cloneStd();
    breakIt(std);
    const fresh = join(tmp("std-asm-"), "out");
    const r = assemble(std, fresh);
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /^assemble: /);
    assert.doesNotMatch(r.stderr, /\n\s+at /, "no raw stack trace");
    assert.ok(!existsSync(fresh), "a directory the assembler made is removed");
    const empty = tmp("std-asm-empty-");
    assert.equal(assemble(std, empty).status, 2);
    assert.deepEqual(readdirSync(empty), [], "a directory that was empty is empty again");
  }
});

test("assemble: an --out that is a file is a plain error and the file is left alone", () => {
  const file = put(tmp("std-asm-"), "taken", "mine\n");
  const r = spawnSync(process.execPath, [join(REAL_STANDARDS, "template", "assemble.mjs"), "--lang", "rust", "--out", file], { encoding: "utf8" });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /^assemble: /);
  assert.equal(readFileSync(file, "utf8"), "mine\n");
});

test("an unexpected failure exits 2, never the 1 that means drift", () => {
  const t = makeTarget("node");
  mkdirSync(join(t, ".editorconfig"));
  const r = run(["--target", t, "--standards", cloneStd(), "--check"]);
  assert.equal(r.code, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /^sync: /);
});

test("test helpers: the standards copy leaves out only this checkout's own sync/test, not any path that contains it", () => {
  const base = join(tmp("std-path-"), "work", "sync", "test-repo");
  mkdirSync(base, { recursive: true });
  cpSync(REAL_STANDARDS, join(base, "standards"), { recursive: true });
  const out = spawnSync(process.execPath, ["--input-type=module", "-e",
    `import { headsTree } from ${JSON.stringify(pathToFileURL(join(base, "standards", "sync", "test", "helpers.mjs")).href)};
     import { existsSync } from "node:fs"; import { join } from "node:path";
     const h = headsTree().dir;
     console.log(existsSync(join(h, "sync", "manifest.json")), existsSync(join(h, "sync", "sync.mjs")), existsSync(join(h, "sync", "test")));`],
  { encoding: "utf8", env: { ...process.env, REQUIRE_HEADS: "" } });
  assert.equal(out.stdout.trim(), "true true false", out.stderr);
});

// ---- a table that moved out of the block is put where it takes none of the repository's keys with it ------------------------
const REPORT = "[tool.coverage.report]\nfail_under = 80\n";
const LINTS = '[workspace.lints.rust]\nunsafe_code = "forbid"\n';
const LINTS_NEXT = '[workspace.lints.rust]\nunsafe_code = "deny"\n';

/** A repository synced while the block held `was`, then edited, and synced again once the report table has moved. */
function movedOut({ was, edit, next = LINTS_NEXT, seed = `${SEED}\n${REPORT}` }) {
  const s = seedStd({}, was);
  const t = cargoRepo();
  assert.equal(sync(s, t, "--write").code, 0);
  put(t, "Cargo.toml", edit(read(t, "Cargo.toml")));
  const before = read(t, "Cargo.toml");
  put(s, "rust/lints.fragment.toml", next);
  put(s, "rust/repo-owned.toml", seed);
  const r = cargoState(t, s, "--write");
  return { r, before, now: read(t, "Cargo.toml") };
}
const keysOf = (text) => scanToml(text).keys.map((k) => k.parts.join(".")).sort();
const under = (text, table) => keysOf(text).filter((k) => k.startsWith(`${table}.`));
const withoutRegion = (text) => text.slice(0, text.indexOf(SEED_START)).replace(/\n+$/, "\n");

for (const [what, edit] of [
  ["keys after the block", (text) => `${withoutRegion(text)}mine = "deny"\n`],
  ["keys after the block with no final newline", (text) => `${withoutRegion(text)}\nmine = "deny"`],
  ["a multi-line value and another table after the block", (text) => `${withoutRegion(text)}mine = [\n  "a",\n]\n\n[profile.dev]\ndebug = true\n`],
]) {
  test(`moved table: ${what} stay in their table`, () => {
    const { r, now } = movedOut({ was: `${REPORT}\n${LINTS}`, edit });
    assert.equal(r.state.state, "append-outdated", JSON.stringify(r.state));
    assert.ok(keysOf(now).includes("workspace.lints.rust.mine"), now);
    assert.deepEqual(under(now, "tool.coverage.report"), ["tool.coverage.report.fail_under"]);
  });
}

test("moved table: keys after the repo-owned region stay in the region's last table", () => {
  const { r, now } = movedOut({ was: `${REPORT}\n${LINTS}`, edit: (text) => `${text}extra = true\n` });
  assert.equal(r.state.state, "append-outdated", JSON.stringify(r.state));
  assert.ok(keysOf(now).includes("package.metadata.tankster.extra"), now);
  assert.deepEqual(under(now, "tool.coverage.report"), ["tool.coverage.report.fail_under"]);
});

test("moved table: keys that were added to it after the block stay in it", () => {
  const { r, now } = movedOut({ was: `${LINTS}\n${REPORT}`, edit: (text) => `${withoutRegion(text)}precision = 2\n` });
  assert.equal(r.state.state, "append-outdated", JSON.stringify(r.state));
  assert.deepEqual(under(now, "tool.coverage.report"), ["tool.coverage.report.fail_under", "tool.coverage.report.precision"]);
});

test("moved table: keys that would change table whatever is done block the update, and nothing is written", () => {
  const was = `${LINTS}\n${REPORT}\n[tool.gone]\na = 1\n`;
  const { r, before, now } = movedOut({ was, edit: (text) => `${withoutRegion(text)}mine = 2\n` });
  assert.equal(r.state.state, "blocked", JSON.stringify(r.state));
  assert.match(r.state.detail, /table header above them/);
  assert.equal(now, before);
});

const MYPY = "[tool.mypy]\nstrict = true\n";

test("moved table: a key of the repository's that the new block also sets is not hidden under the table: blocked", () => {
  const { r, before, now } = movedOut({
    was: `${REPORT}\n${MYPY}`, next: `${MYPY}warn_unreachable = true\n`,
    edit: (text) => `${withoutRegion(text)}warn_unreachable = false\n`,
  });
  assert.equal(r.state.state, "blocked", now);
  assert.match(r.state.detail, /tool\.mypy\.warn_unreachable/);
  assert.equal(now, before);
});

test("a new block that ends in another table is not written over keys that would follow it there", () => {
  const { r, before, now } = movedOut({
    was: MYPY, next: `${MYPY}\n[tool.vulture]\nmin_confidence = 60\n`, seed: SEED,
    edit: (text) => `${withoutRegion(text)}mine = 2\n`,
  });
  assert.equal(r.state.state, "blocked", now);
  assert.match(r.state.detail, /table header above them/);
  assert.equal(now, before);
});
