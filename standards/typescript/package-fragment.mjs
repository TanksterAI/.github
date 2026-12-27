#!/usr/bin/env node
// Prints the package.json fragment (scripts and exact-pinned devDependencies) for a repo type:
//
//   node package-fragment.mjs node|workers|astro
//
// Scripts come from package-scripts.json and versions from versions.json, so each is written
// down once. Merge the output into package.json.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const read = (file) => JSON.parse(readFileSync(join(here, file), 'utf8'));

export function fragment(profile) {
  const { profiles } = read('package-scripts.json');
  const { tools } = read('versions.json');
  const chosen = Object.hasOwn(profiles, profile) ? profiles[profile] : undefined;
  if (!chosen)
    throw new Error(`unknown repo type ${profile}: use ${Object.keys(profiles).join(', ')}`);
  const aliases = chosen.aliases ?? {};
  const pinned = (name) => {
    const target = aliases[name];
    const version = tools[target ?? name];
    if (!version) throw new Error(`no pinned version for ${target ?? name}`);
    return [name, target ? `npm:${target}@${version}` : version];
  };
  return {
    scripts: chosen.scripts,
    dependencies: Object.fromEntries(chosen.dependencies.map(pinned)),
    devDependencies: Object.fromEntries(chosen.devDependencies.map(pinned)),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.stdout.write(`${JSON.stringify(fragment(process.argv[2] ?? ''), null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(2);
  }
}
