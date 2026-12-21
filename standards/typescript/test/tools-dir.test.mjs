import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { own, toolsDir } from "./helpers.mjs";

test("the tools directory is private to this user and has an unpredictable name", () => {
  // A fresh directory is the point of this test, so an override the runner exported is set aside.
  const saved = process.env.TS_STANDARDS_TOOLS;
  delete process.env.TS_STANDARDS_TOOLS;
  let dir;
  try {
    dir = toolsDir();
  } finally {
    if (saved === undefined) delete process.env.TS_STANDARDS_TOOLS;
    else process.env.TS_STANDARDS_TOOLS = saved;
  }
  const stat = lstatSync(dir);
  assert.ok(stat.isDirectory() && !stat.isSymbolicLink(), "a real directory, not a link");
  assert.equal(stat.mode & 0o777, 0o700, "readable and writable by its owner only");
  assert.equal(stat.uid, process.getuid?.() ?? stat.uid, "owned by the current user");
  assert.equal(
    realpathSync(dirname(dir)),
    realpathSync(tmpdir()),
    "created in the temporary directory",
  );
  assert.match(
    basename(dir),
    /^tankster-ts-standards-[a-z]+-[A-Za-z0-9]{6}$/,
    "the name ends in the random suffix mkdtemp adds",
  );
});

test("TS_STANDARDS_TOOLS is honoured only for a directory that holds node_modules", () => {
  const saved = process.env.TS_STANDARDS_TOOLS;
  const valid = own(mkdtempSync(join(tmpdir(), "tankster-ts-standards-given-")));
  mkdirSync(join(valid, "node_modules"));
  const bogus = own(mkdtempSync(join(tmpdir(), "tankster-ts-standards-bogus-")));
  try {
    process.env.TS_STANDARDS_TOOLS = valid;
    assert.equal(toolsDir(), valid, "a directory with node_modules is honoured");

    process.env.TS_STANDARDS_TOOLS = bogus;
    const fallback = toolsDir();
    assert.notEqual(fallback, bogus, "a directory without node_modules is rejected");
    assert.ok(statSync(join(fallback, "node_modules")).isDirectory(), "the pinned install is used");
  } finally {
    if (saved === undefined) delete process.env.TS_STANDARDS_TOOLS;
    else process.env.TS_STANDARDS_TOOLS = saved;
  }
});
