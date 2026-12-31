// The ESLint rules Biome cannot express, in two tiers.
//
//   untyped: needs no type information, so it is fast enough for a pre-commit hook.
//   typed:   the untyped rules plus the type-aware ones; it builds a program, so it runs before
//            a push and in CI.
//
// Managed file: copied unchanged to the repository root. A repository's own choices go in its
// eslint.config.mjs and eslint.typed.config.mjs stubs.
import { existsSync, readFileSync } from 'node:fs';
import eslintComments from '@eslint-community/eslint-plugin-eslint-comments';
import functional from 'eslint-plugin-functional';
import sonarjs from 'eslint-plugin-sonarjs';
import unicorn from 'eslint-plugin-unicorn';
import tseslint from 'typescript-eslint';

/** A file of the lint slice: under standards/lint in a repository, beside this one here. */
const shipped = (name) => {
  const inRepository = new URL(`./standards/lint/${name}`, import.meta.url);
  return existsSync(inRepository) ? inRepository : new URL(`./${name}`, import.meta.url);
};
const settings = JSON.parse(readFileSync(shipped('lint.config.json'), 'utf8'));
const { guarded, house } = await import(shipped('house.mjs').href);
const { matchRules } = await import(shipped('match-rules.ts').href);

const sourceFiles = ['**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}'];
const typescriptFiles = ['**/*.{ts,tsx,mts,cts}'];
const testFiles = ['**/*.{test,spec}.*', '**/{test,tests,__tests__}/**'];

const plugins = {
  '@typescript-eslint': tseslint.plugin,
  'eslint-comments': eslintComments,
  functional,
  sonarjs,
  unicorn,
  house: { rules: { ...house.rules, ...matchRules } },
};

// Named so that unicorn/prefer-module can see them: ESLint knows no CommonJS names by itself here.
const commonJs = Object.fromEntries(
  ['require', 'module', 'exports', '__dirname', '__filename'].map((name) => [name, 'readonly']),
);

const untypedRules = {
  // Type escapes need a reason, and the reason is enforced.
  '@typescript-eslint/ban-ts-comment': [
    'error',
    {
      'ts-expect-error': 'allow-with-description',
      'ts-ignore': true,
      'ts-nocheck': true,
      'ts-check': false,
      minimumDescriptionLength: 10,
    },
  ],
  'eslint-comments/require-description': 'error',
  'eslint-comments/no-unlimited-disable': 'error',
  // One cast syntax. The <Type>value one also reads as JSX to the parser ast-grep uses, which then
  // misses findings later in the file.
  '@typescript-eslint/consistent-type-assertions': ['error', { assertionStyle: 'as' }],
  // Code that is commented out is deleted instead.
  'sonarjs/no-commented-code': 'error',
  // A string repeated this often is a constant that has not been named yet.
  'sonarjs/no-duplicate-string': ['error', { threshold: 3 }],
  // Functional style as far as a linter can see it.
  'functional/no-let': 'error',
  // Side effects over a list have one form, for...of: Biome bans forEach, and this bans the loops
  // that need a counter or a condition.
  'house/for-of-only': 'error',
  'house/ticket-id-beside-standard': 'error',
  'house/suppression-reason': 'error',
  // Branching on a value is match() from ts-pattern, checked for every case.
  'house/no-switch': 'error',
  'house/match-over-else-if': 'error',
  'house/exhaustive-match': 'error',
  // Modern forms over the ones they replaced. Named one by one: the recommended set also holds
  // style choices that Biome and the functional rules decide differently.
  'unicorn/no-new-buffer': 'error',
  'unicorn/prefer-array-flat-map': 'error',
  'unicorn/prefer-at': 'error',
  'unicorn/prefer-module': 'error',
  'unicorn/prefer-object-from-entries': 'error',
  'unicorn/prefer-optional-catch-binding': 'error',
  'unicorn/prefer-spread': 'error',
  'unicorn/prefer-string-replace-all': 'error',
  'unicorn/prefer-string-slice': 'error',
  'unicorn/prefer-structured-clone': 'error',
  'unicorn/prefer-top-level-await': 'error',
};

const typedRules = {
  '@typescript-eslint/switch-exhaustiveness-check': 'error',
  'house/no-catch-all-on-closed': 'error',
  '@typescript-eslint/no-unnecessary-condition': 'error',
  '@typescript-eslint/no-unnecessary-type-assertion': 'error',
  '@typescript-eslint/no-unsafe-type-assertion': 'error',
  'functional/immutable-data': 'error',
  'functional/no-mixed-types': 'error',
};

// typescript-eslint's own strict type-aware set: floating promises, awaiting a plain value, any
// leaking out of a library, throwing something that is not an error, and the rest.
const strictTypeChecked = {
  name: 'house/strict-type-checked',
  files: typescriptFiles,
  rules: Object.assign({}, ...tseslint.configs.strictTypeChecked.map((config) => config.rules)),
};

const relaxedInTests = {
  'functional/no-let': 'off',
  'house/for-of-only': 'off',
  'functional/immutable-data': 'off',
  'sonarjs/no-duplicate-string': 'off',
  '@typescript-eslint/no-unsafe-type-assertion': 'off',
};

/** A test must run and must be able to fail. */
const testRules = {
  'house/real-assertion': 'error',
  'house/tests-run': 'error',
};

const base = [
  { ignores: settings.ignore },
  {
    files: sourceFiles,
    languageOptions: { parser: guarded(tseslint.parser), globals: commonJs },
    plugins,
    rules: untypedRules,
  },
  { files: testFiles, rules: { ...relaxedInTests, ...testRules } },
];

/** The fast tier. Reports nothing about directives for rules only the typed tier runs. */
export const untyped = [...base, { linterOptions: { reportUnusedDisableDirectives: 'off' } }];

/**
 * The full tier. `project` is for repositories with several tsconfig files, where the project
 * service cannot find the one a file belongs to: pass the list instead.
 */
export const createTyped = ({ project } = {}) => [
  ...base,
  strictTypeChecked,
  {
    files: typescriptFiles,
    languageOptions: {
      parserOptions: project
        ? { project, tsconfigRootDir: import.meta.dirname }
        : { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: typedRules,
  },
  { files: testFiles, rules: relaxedInTests },
  { linterOptions: { reportUnusedDisableDirectives: 'error' } },
];

export const typed = createTyped();
