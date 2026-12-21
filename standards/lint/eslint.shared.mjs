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
import tseslint from 'typescript-eslint';

const beside = new URL('./lint.config.json', import.meta.url);
const settings = JSON.parse(
  readFileSync(
    existsSync(beside) ? beside : new URL('./standards/lint/lint.config.json', import.meta.url),
    'utf8',
  ),
);

// The standards and advisories that look like ticket ids are listed once, in the ast-grep rule.
const idRule = 'ast-grep/typescript/rules/comment-ticket-id.yml';
const nearby = new URL(`./${idRule}`, import.meta.url);
const ticketRule = readFileSync(
  existsSync(nearby) ? nearby : new URL(`./standards/lint/${idRule}`, import.meta.url),
  'utf8',
);
const [, ticketId] = /^\s*regex: '(.+)'$/m.exec(ticketRule);
const [, standardIds] = /not:\s*regex: '(.+)'/.exec(ticketRule);

/**
 * The ast-grep rule passes a whole comment that names a listed standard. This finds a ticket id in
 * such a comment, by testing what is left once the listed ids are taken out.
 */
const ticketIdBesideStandard = {
  meta: {
    type: 'problem',
    schema: [],
    messages: { ticket: 'A comment names a ticket id beside a standard. Remove the ticket id.' },
  },
  create: (context) => ({
    Program: () => {
      const listed = new RegExp(standardIds, 'g');
      const ticket = new RegExp(ticketId);
      // biome-ignore lint/complexity/noForEach: the functional rules forbid a loop statement here
      context.sourceCode
        .getAllComments()
        .filter(({ value }) => value.search(listed) >= 0 && ticket.test(value.replace(listed, '')))
        .forEach(({ loc }) => {
          context.report({ loc, messageId: 'ticket' });
        });
    },
  }),
};

const sourceFiles = ['**/*.{ts,tsx,mts,cts,js,mjs,cjs}'];
const typescriptFiles = ['**/*.{ts,tsx,mts,cts}'];
const testFiles = ['**/*.{test,spec}.*', '**/test/**', '**/tests/**'];

const plugins = {
  '@typescript-eslint': tseslint.plugin,
  'eslint-comments': eslintComments,
  functional,
  sonarjs,
  house: { rules: { 'ticket-id-beside-standard': ticketIdBesideStandard } },
};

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
  // Code that is commented out is deleted instead.
  'sonarjs/no-commented-code': 'error',
  // A string repeated this often is a constant that has not been named yet.
  'sonarjs/no-duplicate-string': ['error', { threshold: 3 }],
  // Functional style as far as a linter can see it.
  'functional/no-let': 'error',
  'functional/no-loop-statements': 'error',
  'house/ticket-id-beside-standard': 'error',
};

const typedRules = {
  '@typescript-eslint/switch-exhaustiveness-check': 'error',
  '@typescript-eslint/no-unnecessary-condition': 'error',
  '@typescript-eslint/no-unnecessary-type-assertion': 'error',
  '@typescript-eslint/no-unsafe-type-assertion': 'error',
  'functional/immutable-data': 'error',
  'functional/no-mixed-types': 'error',
};

const relaxedInTests = {
  'functional/no-let': 'off',
  'functional/no-loop-statements': 'off',
  'functional/immutable-data': 'off',
  'sonarjs/no-duplicate-string': 'off',
  '@typescript-eslint/no-unsafe-type-assertion': 'off',
};

const base = [
  { ignores: settings.ignore },
  {
    files: sourceFiles,
    languageOptions: { parser: tseslint.parser },
    plugins,
    rules: untypedRules,
  },
  { files: testFiles, rules: relaxedInTests },
];

/** The fast tier. Reports nothing about directives for rules only the typed tier runs. */
export const untyped = [...base, { linterOptions: { reportUnusedDisableDirectives: 'off' } }];

/**
 * The full tier. `project` is for repositories with several tsconfig files, where the project
 * service cannot find the one a file belongs to: pass the list instead.
 */
export const createTyped = ({ project } = {}) => [
  ...base,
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
