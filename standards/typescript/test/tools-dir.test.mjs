import assert from "node:assert/strict";
import { statSync } from "node:fs";
import { basename } from "node:path";
import { test } from "node:test";
import { toolsDir } from "./helpers.mjs";

test("the tools directory is private to this user and has an unpredictable name", () => {
  const dir = toolsDir();
  const stat = statSync(dir);
  assert.equal(stat.mode & 0o077, 0, "not readable or writable by group or others");
  assert.equal(stat.uid, process.getuid?.() ?? stat.uid, "owned by the current user");
  assert.doesNotMatch(
    basename(dir),
    /^tankster-ts-standards-\w+-[0-9a-f]{12}$/,
    "the name is not derived from public data",
  );
});
