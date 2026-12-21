// The dependency-graph rules: no cycles, no orphans, a folder is entered only through its index
// file, an internal folder belongs to its parent, and an optional layering by folder.
//
// Managed file: copied unchanged to the repository root. The repository's .dependency-cruiser.mjs
// stub calls config() and may pass options.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, sep } from 'node:path';

const inRepository = new URL('./standards/lint/lint.config.json', import.meta.url);
const settings = JSON.parse(
  readFileSync(
    existsSync(inRepository) ? inRepository : new URL('./lint.config.json', import.meta.url),
    'utf8',
  ),
);

const escapeRegex = (text) => text.replace(/[.+^${}()|[\]\\]/g, '\\$&');

/** Turns the glob forms lint.config.json uses into a regular expression source (kept simple: depcruise refuses patterns it thinks slow). */
const globToRegex = (glob) => {
  const leading = glob.startsWith('**/');
  const trailing = glob.endsWith('/**');
  const core = glob.slice(leading ? '**/'.length : 0, trailing ? -'/**'.length : undefined);
  const body = escapeRegex(core).replaceAll('*', '[^/]*');
  return `${leading ? '(^|/)' : '^'}${body}${trailing ? '(/|$)' : '$'}`;
};

const TEST_FILES = ['(^|/)(test|tests|__tests__)/', '\\.(test|spec)\\.'];
const SCRIPT = '[cm]?[jt]sx?';

/** Every folder called internal under `root`, as a path from the repository root. */
const internalFolders = (root) =>
  existsSync(root)
    ? readdirSync(root, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isDirectory() && entry.name === 'internal')
        .map((entry) => join(entry.parentPath, entry.name).split(sep).join('/'))
        .filter((path) => !path.includes('node_modules'))
    : [];

// biome-ignore lint/complexity/noExcessiveLinesPerFunction: one declarative rule table, read top to bottom
export const config = ({
  srcRoot = 'src',
  layers = [],
  entryPoints = [],
  tsConfig = 'tsconfig.json',
} = {}) => {
  const src = escapeRegex(srcRoot);
  const entryPaths = [
    `^${src}/index\\.${SCRIPT}$`,
    '\\.d\\.ts$',
    '\\.(test|spec)\\.',
    ...entryPoints,
  ];
  const internal = internalFolders(srcRoot).map((folder) => ({
    name: 'internal-only',
    severity: 'error',
    comment: 'A folder called internal belongs to the folder that contains it.',
    from: { pathNot: `^${escapeRegex(folder.replace(/\/internal$/, ''))}/` },
    to: { path: `^${escapeRegex(folder)}/` },
  }));
  const layering = layers.flatMap((lower, index) =>
    layers.slice(index + 1).map((higher) => ({
      name: 'layering',
      severity: 'error',
      comment: `${lower} is a lower layer than ${higher} and may not import it.`,
      from: { path: `^${src}/${escapeRegex(lower)}/` },
      to: { path: `^${src}/${escapeRegex(higher)}/` },
    })),
  );
  return {
    forbidden: [
      {
        name: 'no-circular',
        severity: 'error',
        comment: 'A cycle makes the modules in it impossible to understand or change apart.',
        from: {},
        to: { circular: true },
      },
      {
        name: 'no-orphans',
        severity: 'error',
        comment: 'A source file nothing uses and that uses nothing is dead.',
        from: { orphan: true, path: `^${src}/`, pathNot: entryPaths },
        to: {},
      },
      {
        name: 'barrel-only',
        severity: 'error',
        comment: 'Another folder is entered through its index file, never past it.',
        from: { path: `^${src}/([^/]+)/` },
        to: {
          path: `^${src}/[^/]+/`,
          pathNot: [`^${src}/$1/`, `^${src}/[^/]+/index\\.${SCRIPT}$`],
        },
      },
      {
        name: 'barrel-only',
        severity: 'error',
        comment: 'Files outside any folder, and tests, enter a folder through its index file too.',
        from: { pathNot: `^${src}/[^/]+/` },
        to: { path: `^${src}/[^/]+/`, pathNot: `^${src}/[^/]+/index\\.${SCRIPT}$` },
      },
      ...internal,
      ...layering,
      {
        name: 'src-not-to-test',
        severity: 'error',
        comment: 'Production code does not depend on tests.',
        from: { path: `^${src}/`, pathNot: TEST_FILES },
        to: { path: TEST_FILES },
      },
    ],
    options: {
      doNotFollow: { path: 'node_modules' },
      exclude: { path: settings.ignore.map(globToRegex).join('|') },
      tsPreCompilationDeps: true,
      tsConfig: { fileName: tsConfig },
      enhancedResolveOptions: {
        exportsFields: ['exports'],
        conditionNames: ['import', 'require', 'node', 'default', 'types'],
      },
    },
  };
};
