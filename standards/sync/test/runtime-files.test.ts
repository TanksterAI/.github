// What a synced repository needs for check.mjs to run every step of its language: the command and version files
// next to it, and everything those commands name. A file the manifest leaves out is a step that cannot run.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { exists, put, read, REAL_STANDARDS, removeFixturesAfterEachTest, sync, tmp } from "./helpers.mjs";

removeFixturesAfterEachTest();

const std = (rel: string) => readFileSync(join(REAL_STANDARDS, rel), "utf8");
type Lang = "python" | "rust";
const MANIFESTS: Record<Lang, Record<string, string>> = {
  python: { "pyproject.toml": '[project]\nname = "x"\nversion = "0.0.0"\n' },
  rust: { "Cargo.toml": '[package]\nname = "x"\nversion = "0.0.0"\nedition = "2024"\n', "src/lib.rs": "" },
};

function synced(lang: Lang) {
  const target = tmp(`std-runtime-${lang}-`);
  for (const [rel, text] of Object.entries(MANIFESTS[lang])) put(target, rel, text);
  const result = sync(REAL_STANDARDS, target, "--write");
  assert.equal(result.code, 0, result.stderr);
  return target;
}

for (const lang of Object.keys(MANIFESTS) as Lang[]) {
  test(`${lang}: the command and version files check.mjs reads are shipped byte for byte`, () => {
    const target = synced(lang);
    for (const name of ["commands.toml", "versions.toml"]) {
      assert.ok(exists(target, `standards/${lang}/${name}`), `standards/${lang}/${name}`);
      assert.equal(read(target, `standards/${lang}/${name}`), std(`${lang}/${name}`), name);
    }
  });

  test(`${lang}: every script, config and rule set a command names is in the synced repository`, () => {
    const target = synced(lang);
    const commands = std(`${lang}/commands.toml`)
      .split("\n")
      .filter((line) => !line.startsWith("#"))
      .join("\n");
    const named = new Set([
      ...[...commands.matchAll(/(?<![\w./-])scripts\/[\w-]+\.py/g)].map((m) => m[0]),
      ...[...commands.matchAll(/\.ast-grep\/\w+\/sgconfig\.yml/g)].map((m) => m[0]),
      ...[...commands.matchAll(/--config ([\w.-]+\.toml)/g)].map((m) => m[1]),
    ]);
    assert.ok(named.size >= 3, [...named].join(", "));
    for (const path of named) assert.ok(exists(target, path), path);
  });

  test(`${lang}: every ast-grep rule is shipped byte for byte, so a new one cannot be left behind`, () => {
    const target = synced(lang);
    const rules = readdirSync(join(REAL_STANDARDS, "lint/ast-grep", lang, "rules"));
    assert.ok(rules.length > 0);
    for (const name of rules) {
      const path = `.ast-grep/${lang}/rules/${name}`;
      assert.ok(exists(target, path), path);
      assert.equal(read(target, path), std(`lint/ast-grep/${lang}/rules/${name}`), path);
    }
  });
}

test("python: the ratchet config differs from the shipped one only in the file it extends", () => {
  const lines = (text: string) => text.split("\n").filter((line) => line.trim() && !line.startsWith("#"));
  const shipped = lines(std("python/ruff-ratchet.pyproject.toml"));
  const standalone = lines(std("python/ruff-ratchet.toml"));
  assert.deepEqual(
    shipped,
    standalone.map((line) => line.replace('extend = "ruff.toml"', 'extend = "pyproject.toml"')),
  );
});

test("python: the tool that installs packages does not write its table inside the managed mutation block", () => {
  // It puts a new table before the comments that end the file, so the mutation table must not be the last one.
  const seed = std("python/pyproject.repo.toml").split("\n");
  const end = seed.findIndex((line) => line.startsWith("# <<< mutmut-diff"));
  assert.ok(seed.slice(end + 1).some((line) => line.startsWith("[")), "a table follows the managed block");
});
