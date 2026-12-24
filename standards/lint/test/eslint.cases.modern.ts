// Cases for the ts-pattern, unicorn and strict type-aware rules: each fails when its rule is removed.
export const untyped = [
  {
    rule: 'house/no-switch',
    bad: "switch (mode) {\n  case 'a':\n    run(1);\n}\n",
    good: 'run(mode);\n',
  },
  {
    rule: 'house/match-over-else-if',
    bad: "if (kind === 'a') run(1);\nelse if (kind === 'b' || kind === 'c') run(2);\n",
    good: "if (kind === 'a') run(1);\nelse if (size === 2) run(2);\n",
  },
  {
    rule: 'house/exhaustive-match',
    bad: "import { match } from 'ts-pattern';\n\nexport const a = match(mode).with('a', () => 1).run();\n",
    good: "import { match } from 'ts-pattern';\n\nexport const a = match(mode).with('a', () => 1).exhaustive();\nexport const b = db.run();\n",
  },
  {
    rule: 'house/exhaustive-match',
    bad: "import { match as when } from 'ts-pattern';\n\nexport const a = when(mode).with('a', () => 1);\n",
    good: 'const match = (s) => s.match(/a/);\nexport const a = match(mode);\n',
  },
  {
    rule: 'unicorn/no-new-buffer',
    bad: 'export const a = new Buffer(4);\n',
    good: 'export const a = Buffer.alloc(4);\n',
  },
  {
    rule: 'unicorn/prefer-array-flat-map',
    bad: 'export const a = list.map((x) => [x]).flat();\n',
    good: 'export const a = list.flatMap((x) => [x]);\n',
  },
  {
    rule: 'unicorn/prefer-at',
    bad: 'export const a = list[list.length - 1];\n',
    good: 'export const a = list.at(-1);\n',
  },
  {
    rule: 'unicorn/prefer-module',
    bad: "const fs = require('node:fs');\nmodule.exports = fs;\n",
    good: "import fs from 'node:fs';\n\nexport default fs;\n",
  },
  {
    rule: 'unicorn/prefer-object-from-entries',
    bad: 'export const a = list.reduce((all, x) => ({ ...all, [x]: 1 }), {});\n',
    good: 'export const a = Object.fromEntries(list.map((x) => [x, 1]));\n',
  },
  {
    rule: 'unicorn/prefer-optional-catch-binding',
    bad: 'try {\n  run();\n} catch (error) {\n  run(1);\n}\n',
    good: 'try {\n  run();\n} catch {\n  run(1);\n}\n',
  },
  {
    rule: 'unicorn/prefer-spread',
    bad: 'export const a = Array.from(new Set(list));\n',
    good: 'export const a = [...new Set(list)];\n',
  },
  {
    rule: 'unicorn/prefer-string-replace-all',
    bad: "export const a = text.replace(/a/g, 'b');\n",
    good: "export const a = text.replaceAll('a', 'b');\n",
  },
  {
    rule: 'unicorn/prefer-string-slice',
    bad: 'export const a = text.substring(1);\n',
    good: 'export const a = text.slice(1);\n',
  },
  {
    rule: 'unicorn/prefer-structured-clone',
    bad: 'export const a = JSON.parse(JSON.stringify(value));\n',
    good: 'export const a = structuredClone(value);\n',
  },
  {
    rule: 'unicorn/prefer-top-level-await',
    bad: 'const main = async () => run();\nmain();\n',
    good: 'await run();\n',
  },
];

export const typed = [
  {
    rule: 'house/no-catch-all-on-closed',
    bad: "import { match, P } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop' };\nexport const a = (s: State): number => match(s).with('idle', () => 1).otherwise(() => 2);\n",
    good: "import { match, P } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop' };\nexport const a = (s: State): number => match(s).with('idle', () => 1).with('busy', () => 2).exhaustive();\n",
  },
  {
    rule: 'house/no-catch-all-on-closed',
    bad: "import { match, P } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop' };\nexport const a = (e: Event): number =>\n  match(e)\n    .with({ type: 'go' }, () => 1)\n    .with(P._, () => 2)\n    .exhaustive();\n",
    good: "import { match, P } from 'ts-pattern';\n\nexport const a = (s: string): number => match(s).with('a', () => 1).otherwise(() => 2);\n",
  },
  {
    rule: 'house/no-catch-all-on-closed',
    bad: "import { match, P } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop' };\nexport const a = (s: State, e: Event): number =>\n  match([s, e])\n    .with(['idle', { type: 'go' }], () => 1)\n    .with([P._, P._], () => 2)\n    .exhaustive();\n",
    good: "import { match, P } from 'ts-pattern';\n\nexport const a = (v: unknown): number => match(v).with(1, () => 1).with(P._, () => 2).exhaustive();\n",
  },
  {
    rule: 'house/no-catch-all-on-closed',
    bad: "import { match, P } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop' };\nexport const a = <T extends State>(s: T): number => match<State>(s).with('idle', () => 1).otherwise(() => 2);\n",
    good: "import { match, P } from 'ts-pattern';\n\nexport const a = (s: 'a' | (string & {})): number => match(s).with('a', () => 1).otherwise(() => 2);\n",
  },
];

// These pass the rules listed one by one and fail only under typescript-eslint's strict preset.
export const strict = [
  {
    rule: '@typescript-eslint/no-floating-promises',
    bad: 'declare const save: () => Promise<void>;\nexport const a = (): void => {\n  save();\n};\n',
    good: 'declare const save: () => Promise<void>;\nexport const a = async (): Promise<void> => {\n  await save();\n};\n',
  },
  {
    rule: '@typescript-eslint/await-thenable',
    bad: 'export const a = async (): Promise<number> => await 1;\n',
    good: 'export const a = async (): Promise<number> => await Promise.resolve(1);\n',
  },
  {
    rule: '@typescript-eslint/no-unsafe-return',
    bad: 'export const a = (text: string): number => JSON.parse(text);\n',
    good: 'export const a = (text: string): number => Number(JSON.parse(text));\n',
  },
  {
    rule: '@typescript-eslint/only-throw-error',
    bad: "export const a = (): never => {\n  throw 'no';\n};\n",
    good: "export const a = (): never => {\n  throw new Error('no');\n};\n",
  },
];
