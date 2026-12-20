import assert from 'node:assert/strict';
import { lstatSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname } from 'node:path';
import { test } from 'node:test';
import { toolsDir } from './helpers.mjs';

test('the tools directory is private to this user and has an unpredictable name', () => {
  const dir = toolsDir();
  const stat = lstatSync(dir);
  assert.ok(stat.isDirectory() && !stat.isSymbolicLink(), 'a real directory, not a link');
  assert.equal(stat.mode & 0o777, 0o700, 'readable and writable by its owner only');
  assert.equal(stat.uid, process.getuid?.() ?? stat.uid, 'owned by the current user');
  assert.equal(
    realpathSync(dirname(dir)),
    realpathSync(tmpdir()),
    'created in the temporary directory',
  );
  assert.match(
    basename(dir),
    /^tankster-ts-standards-[a-z]+-[A-Za-z0-9]{6}$/,
    'the name ends in the random suffix mkdtemp adds',
  );
});
