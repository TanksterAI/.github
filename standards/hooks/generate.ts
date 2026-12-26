// Writes every agent's config from agents.ts, and kit.txt: the files under standards/ that the guard needs
// in a repository. With --check, writes nothing and fails on any file that differs.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { AGENTS } from "./agents.ts";

/** Everything write-guard.ts imports or reads, from standards/. A rule file added to a rule set joins by itself. */
function kit(): string[] {
  const rules = ["typescript", "python", "rust", "go"].flatMap((language) => {
    const dir = `lint/ast-grep/${language}`;
    return [`${dir}/sgconfig.yml`, ...readdirSync(join(import.meta.dirname, "..", dir, "rules")).map((f) => `${dir}/rules/${f}`)];
  });
  return [
    "go/commands.toml",
    "hooks/agents.ts",
    "hooks/changes.ts",
    "hooks/package.json",
    "hooks/write-guard.ts",
    "lint/eslint.shared.mjs",
    "lint/house.mjs",
    "lint/lint.config.json",
    "python/commands.toml",
    "python/versions.toml",
    "rust/commands.toml",
    "rust/unsafe-allowlist.py",
    ...rules,
  ].sort();
}

const check = process.argv.includes("--check");
const outputs = [
  ...Object.values(AGENTS).map(({ file, config }) => ({ file, wanted: `${JSON.stringify(config(), null, 2)}\n` })),
  { file: "kit.txt", wanted: `${kit().join("\n")}\n` },
];
for (const { file, wanted } of outputs) {
  const path = join(import.meta.dirname, file);
  if (!check) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, wanted);
    continue;
  }
  // Missing is drift too.
  if (!existsSync(path) || readFileSync(path, "utf8") !== wanted) {
    process.stderr.write(`${file} differs from what generate.ts writes. Run: node standards/hooks/generate.ts\n`);
    process.exitCode = 1;
  }
}
