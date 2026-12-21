// Shared helpers for the house lint rule tests.
//
// They reuse the TypeScript baseline's helpers: the pinned tools are installed once into a
// private temporary directory (never into this repository) and every scratch project links to
// that install.
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fragment } from '../../typescript/package-fragment.mjs';
import {
  adoption,
  bin,
  makeProject,
  own,
  readJson,
  run,
  std,
  versions,
} from '../../typescript/test/helpers.mjs';

export { adoption, bin, own, readJson, run, std, versions };

export const here = dirname(fileURLToPath(import.meta.url));
export const lint = dirname(here);
export const fixtures = join(here, 'fixtures');
export const rulesDir = join(lint, 'ast-grep', 'typescript', 'rules');
export const sgConfig = join(lint, 'ast-grep', 'typescript', 'sgconfig.yml');

export const walk = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)],
  );

/** Like run(), but keeps stdout apart so JSON output can be parsed. */
// biome-ignore lint/complexity/useMaxParams: a command, its arguments and its options, as spawn takes them
export function exec(command, args, options = {}) {
  const { NODE_TEST_CONTEXT: _runnerMarker, ...inherited } = process.env;
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    ...options,
    env: { ...inherited, CI: '1', NO_COLOR: '1', FORCE_COLOR: '0', ...options.env },
  });
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    out: `${result.stdout ?? ''}${result.stderr ?? ''}`,
  };
}

/** The ids of every ast-grep rule in the rules directory, with the file each one is in. */
export function ruleIds() {
  const ids = [];
  for (const file of walk(rulesDir).filter((name) => name.endsWith('.yml'))) {
    for (const match of readFileSync(file, 'utf8').matchAll(/^id:\s*(\S+)\s*$/gm)) {
      ids.push({ id: match[1], file });
    }
  }
  return ids;
}

/** Runs ast-grep over `target` with the shipped rules and returns its findings. */
export function scan(target, { cwd = target, config = sgConfig, extra = [] } = {}) {
  const result = exec(bin('ast-grep'), ['scan', '-c', config, '--json=stream', ...extra, '.'], {
    cwd,
  });
  // Exit 1 with nothing printed is a rule file that does not parse, not a clean scan.
  if (![0, 1].includes(result.status) || (result.status === 1 && !result.stdout)) {
    throw new Error(`ast-grep did not run its rules:\n${result.stderr}`);
  }
  const findings = result.stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  return { ...result, findings };
}

/**
 * A Node repository adopted the way the TypeScript README says, with a small clean source tree.
 * `extra` adds or replaces files (path -> content).
 */
export function makeLintProject(extra = {}) {
  const body = { name: 'adopted', private: true, type: 'module', ...fragment('node') };
  const dir = makeProject('', {
    ...adoption('node'),
    'package.json': `${JSON.stringify(body, null, 2)}\n`,
  });
  cpSync(join(fixtures, 'repo'), dir, { recursive: true });
  write(dir, extra);
  return dir;
}

/** Writes `files` (path -> content) into `dir`. */
export function write(dir, files) {
  for (const [target, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, target)), { recursive: true });
    writeFileSync(join(dir, target), content);
  }
}

/** ESLint findings (rule ids) for a project, in the given tier. */
// biome-ignore lint/complexity/useMaxParams: a project, the files to lint and the options
export function eslint(dir, files, { typed = false, extra = [] } = {}) {
  const config = typed ? 'eslint.typed.config.mjs' : 'eslint.config.mjs';
  const result = exec(bin('eslint'), ['--config', config, '--format', 'json', ...extra, ...files], {
    cwd: dir,
  });
  let report = [];
  try {
    report = JSON.parse(result.stdout);
  } catch {
    throw new Error(`eslint produced no JSON:\n${result.out}`);
  }
  const messages = report.flatMap((entry) =>
    entry.messages.map((message) => ({ ...message, file: entry.filePath })),
  );
  return { ...result, messages, rules: new Set(messages.map((message) => message.ruleId)) };
}

export { fragment };
