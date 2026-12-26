// Writes every agent's config from agents.ts. With --check, writes nothing and fails on any file
// that differs from what agents.ts says.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { AGENTS } from "./agents.ts";

const check = process.argv.includes("--check");
for (const { file, config } of Object.values(AGENTS)) {
  const path = join(import.meta.dirname, file);
  const wanted = `${JSON.stringify(config(), null, 2)}\n`;
  if (!check) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, wanted);
    continue;
  }
  // Missing is drift too.
  if (!existsSync(path) || readFileSync(path, "utf8") !== wanted) {
    process.stderr.write(`${file} differs from agents.ts. Run: node standards/hooks/generate.ts\n`);
    process.exitCode = 1;
  }
}
