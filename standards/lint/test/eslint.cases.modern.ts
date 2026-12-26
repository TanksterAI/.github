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
    rule: 'house/exhaustive-match',
    bad: "import * as tp from 'ts-pattern';\n\nexport const a = tp.match(mode).with('a', () => 1).run();\n",
    good: "import * as tp from 'ts-pattern';\n\nexport const a = tp.match(mode).with('a', () => 1).exhaustive();\n",
  },
  {
    rule: 'house/exhaustive-match',
    bad: "import { match } from 'ts-pattern';\n\nexport const a = match(mode).with('a', () => 1).run().toFixed(2);\n",
    good: "import { match } from 'ts-pattern';\n\nexport const a = match(mode).with('a', () => 1).exhaustive().toFixed(2);\nexport const b = (match: (text: string) => number): number => match('text');\n",
  },
  {
    rule: 'house/match-over-else-if',
    bad: 'if (k === Kind.A) run(1);\nelse if (k === Kind.B) run(2);\n',
    good: 'if (a.id === b.id) run(1);\nelse if (a.id === c.id) run(2);\n',
  },
  {
    rule: 'house/match-over-else-if',
    bad: 'if (sign === -1) run(1);\nelse if (sign === -2) run(2);\n',
    good: 'if (sign === -one) run(1);\nelse if (sign === -two) run(2);\n',
  },
  {
    rule: 'house/match-over-else-if',
    bad: 'if (mode === `a`) run(1);\nelse if (mode === `b`) run(2);\n',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the case is source text with a template in it
    good: 'if (mode === `a${x}`) run(1);\nelse if (mode === `b${x}`) run(2);\n',
  },
  {
    rule: 'house/match-over-else-if',
    bad: 'if (KIND_A === k) run(1);\nelse if (KIND_B === k) run(2);\n',
    good: 'if (k === first) run(1);\nelse if (k === second) run(2);\n',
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
  {
    rule: 'house/exhaustive-match',
    bad: "export { match, P } from 'ts-pattern';\n",
    good: "import { match, P } from 'ts-pattern';\n\nexport const a = match(mode).with(P.string, () => 1).exhaustive();\nexport type A = typeof match;\n",
  },
  {
    rule: 'house/exhaustive-match',
    bad: "export { P as Q } from 'ts-pattern';\n",
    good: "import { match, P } from 'ts-pattern';\n\nexport const a = match(mode).with(P.string, () => 1).exhaustive();\nexport type A = typeof match;\n",
  },
  {
    rule: 'house/exhaustive-match',
    bad: "export * from 'ts-pattern';\n",
    good: "import { match, P } from 'ts-pattern';\n\nexport const a = match(mode).with(P.string, () => 1).exhaustive();\nexport type A = typeof match;\n",
  },
  {
    rule: 'house/exhaustive-match',
    bad: "export * as tp from 'ts-pattern';\n",
    good: "import { match, P } from 'ts-pattern';\n\nexport const a = match(mode).with(P.string, () => 1).exhaustive();\nexport type A = typeof match;\n",
  },
  {
    rule: 'house/exhaustive-match',
    bad: "import { match, P } from 'ts-pattern';\n\nexport { match };\n",
    good: "import { match, P } from 'ts-pattern';\n\nexport const a = match(mode).with(P.string, () => 1).exhaustive();\nexport type A = typeof match;\n",
  },
  {
    rule: 'house/exhaustive-match',
    bad: "import { match, P } from 'ts-pattern';\n\nexport default match;\n",
    good: "import { match, P } from 'ts-pattern';\n\nexport const a = match(mode).with(P.string, () => 1).exhaustive();\nexport type A = typeof match;\n",
  },
  {
    rule: 'house/exhaustive-match',
    bad: "import { match, P } from 'ts-pattern';\n\nexport { P };\n",
    good: "import { match, P } from 'ts-pattern';\n\nexport const a = match(mode).with(P.string, () => 1).exhaustive();\nexport type A = typeof match;\n",
  },
  {
    rule: 'house/exhaustive-match',
    bad: "import { match, P } from 'ts-pattern';\n\nconst m = match;\nexport const a = m(mode).run();\n",
    good: "import { match, P } from 'ts-pattern';\n\nexport const a = match(mode).with(P.string, () => 1).exhaustive();\nexport type A = typeof match;\n",
  },
  {
    rule: 'house/exhaustive-match',
    bad: "import { match, P } from 'ts-pattern';\n\nexport const a = run(match);\n",
    good: "import { match, P } from 'ts-pattern';\n\nexport const a = match(mode).with(P.string, () => 1).exhaustive();\nexport type A = typeof match;\n",
  },
  {
    rule: 'house/exhaustive-match',
    bad: "import { match, P } from 'ts-pattern';\n\nexport const a = match.bind(undefined);\n",
    good: "import { match, P } from 'ts-pattern';\n\nexport const a = match(mode).with(P.string, () => 1).exhaustive();\nexport type A = typeof match;\n",
  },
  {
    rule: 'house/exhaustive-match',
    bad: "import * as tp from 'ts-pattern';\n\nconst m = tp.match;\nexport const a = m(mode).run();\n",
    good: "import { match, P } from 'ts-pattern';\n\nexport const a = match(mode).with(P.string, () => 1).exhaustive();\nexport type A = typeof match;\n",
  },
  {
    rule: 'house/exhaustive-match',
    bad: "import * as tp from 'ts-pattern';\n\nconst { match } = tp;\nexport const a = match(mode).run();\n",
    good: "import { match, P } from 'ts-pattern';\n\nexport const a = match(mode).with(P.string, () => 1).exhaustive();\nexport type A = typeof match;\n",
  },
  {
    rule: 'house/exhaustive-match',
    bad: "import { match, P } from 'ts-pattern';\n\nexport const a = (match as typeof match)(mode).run();\n",
    good: "import { match, P } from 'ts-pattern';\n\nexport const a = match(mode).with(P.string, () => 1).exhaustive();\nexport type A = typeof match;\n",
  },
  {
    rule: 'house/exhaustive-match',
    bad: "import { match, P } from 'ts-pattern';\n\nexport const a = match!(mode).run();\n",
    good: "import { match, P } from 'ts-pattern';\n\nexport const a = match(mode).with(P.string, () => 1).exhaustive();\nexport type A = typeof match;\n",
  },
  {
    rule: 'house/exhaustive-match',
    bad: "import { match, P } from 'ts-pattern';\n\nexport const a = (match(mode) as never satisfies never).with('a', () => 1).run();\n",
    good: "import * as tp from 'ts-pattern';\nimport { isMatching, type Pattern } from 'ts-pattern';\n\nexport const a = tp.match(mode).with(tp.P.string, () => 1).exhaustive();\nexport const b = isMatching('a');\nexport type B = tp.Pattern.Pattern<string> | Pattern<string> | typeof tp;\nexport type { match } from 'ts-pattern';\n",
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
  {
    rule: 'house/no-catch-all-on-closed',
    bad: "import { match, P, Pattern } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop'; why: string };\nexport const a = (s: State): number => match(s).with('idle', () => 1).with(Pattern._, () => 2).exhaustive();\n",
    good: "import { match, P, Pattern } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop'; why: string };\nexport const a = (s: State): number => match(s).with('idle', () => 1).with('busy', () => 2).exhaustive();\n",
  },
  {
    rule: 'house/no-catch-all-on-closed',
    bad: "import { match, P, Pattern } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop'; why: string };\nexport const a = (s: State): number => match(s).with('idle', () => 1).with(P.string, () => 2).exhaustive();\n",
    good: "import { match, P, Pattern } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop'; why: string };\nexport const a = (s: State): number => match(s).with('idle', () => 1).with(P.union('busy'), () => 2).exhaustive();\n",
  },
  {
    rule: 'house/no-catch-all-on-closed',
    bad: "import { match, P, Pattern } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop'; why: string };\nexport const a = (s: State): number => match(s).with('idle', () => 1).with(P.not('idle'), () => 2).exhaustive();\n",
    good: "import { match, P, Pattern } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop'; why: string };\nexport const a = (s: State): number => match(s).with('idle', () => 1).with('busy', () => 2).exhaustive();\n",
  },
  {
    rule: 'house/no-catch-all-on-closed',
    bad: "import { match, P, Pattern } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop'; why: string };\nexport const a = (s: State): number => match(s).with('idle', () => 1).with(P.select(), () => 2).exhaustive();\n",
    good: "import { match, P, Pattern } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop'; why: string };\nexport const a = (s: State): number => match(s).with('idle', () => 1).with('busy', () => 2).exhaustive();\n",
  },
  {
    rule: 'house/no-catch-all-on-closed',
    bad: "import { match, P, Pattern } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop'; why: string };\nexport const a = (e: Event): number => match(e).with({ type: 'go' }, () => 1).with({}, () => 2).exhaustive();\n",
    good: "import { match, P, Pattern } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop'; why: string };\nexport const a = (e: Event): number => match(e).with({ type: 'go' }, () => 1).with({ type: 'stop', why: P.string }, () => 2).exhaustive();\n",
  },
  {
    rule: 'house/no-catch-all-on-closed',
    bad: "import { match, P, Pattern } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop'; why: string };\nexport const a = (e: Event): number => match(e).with({ type: 'go' }, () => 1).with({ type: P._ }, () => 2).exhaustive();\n",
    good: "import { match, P, Pattern } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop'; why: string };\nexport const a = (e: Event): number => match(e).with({ type: 'go' }, () => 1).with({ type: 'stop' }, () => 2).exhaustive();\n",
  },
  {
    rule: 'house/no-catch-all-on-closed',
    bad: "import { match, P, Pattern } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop'; why: string };\nexport const a = (s: 'idle' | { type: 'error' }): number => match(s).with('idle', () => 1).otherwise(() => 2);\n",
    good: "import { match, P, Pattern } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop'; why: string };\nexport const a = (s: null | { id: 'x'; n: number }): number => match(s).with(null, () => 1).otherwise(() => 2);\n",
  },
  {
    rule: 'house/no-catch-all-on-closed',
    bad: "import * as tp from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\nexport const a = (s: State): number => tp.match(s).with('idle', () => 1).with(tp.P._, () => 2).exhaustive();\n",
    good: "import { match, P, Pattern } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop'; why: string };\nexport const a = (s: State, e: State): number => match([s, e]).with(['idle', P._], () => 1).with(['busy', 'idle'], () => 2).with(['busy', 'busy'], () => 3).exhaustive();\n",
  },
  {
    rule: 'house/no-catch-all-on-closed',
    bad: "import { match, P, Pattern } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop'; why: string };\nexport const a = (s: readonly ['head', State]): number => match(s).with(['head', 'idle'], () => 1).otherwise(() => 2);\n",
    good: "import { match, P, Pattern } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop'; why: string };\nexport const a = (s: readonly ['head', ...State[]]): number => match(s).with(['head'], () => 1).otherwise(() => 2);\n",
  },
  {
    rule: 'house/no-catch-all-on-closed',
    bad: "import { match, P, Pattern } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop'; why: string };\ntype Tree = 'leaf' | readonly [Tree, Tree];\nexport const a = (s: Tree): number => match(s).with('leaf', () => 1).otherwise(() => 2);\n",
    good: "import { match, P, Pattern } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop'; why: string };\ntype Tree = 'leaf' | readonly [Tree, Tree];\nexport const a = (s: Tree): number => match(s).with('leaf', () => 1).with([P._, 'leaf'], () => 2).exhaustive();\n",
  },
  {
    rule: 'house/no-catch-all-on-closed',
    bad: "import { match, P } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop' };\nexport const a = (s: State, t: State): number => match([s, t] as const).with(['idle', 'idle'], () => 1).with([P._, P._] as const, () => 2).exhaustive();\n",
    good: "import { match, P } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop' };\nexport const a = (s: State, t: State): number => match([s, t] as const).with(['idle', 'idle'], ['idle', 'busy'], () => 1).with(['busy', P._], () => 2).exhaustive();\n",
  },
  {
    rule: 'house/no-catch-all-on-closed',
    bad: "import { match, P } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop' };\nexport const a = (e: Event): number => match(e).with({ type: 'go' }, () => 1).with({ type: P._ } as const, () => 2).exhaustive();\n",
    good: "import { match, P } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop' };\nexport const a = (e: Event): number => match(e).with({ type: 'go' } as const, () => 1).with({ type: 'stop' as const } satisfies Event, () => 2).exhaustive();\n",
  },
  {
    rule: 'house/no-catch-all-on-closed',
    bad: "import { match, P } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop' };\nexport const a = (e: Event): number => match(e).with({ type: 'go' }, () => 1).with({ type: P._ } satisfies object, () => 2).exhaustive();\n",
    good: "import { match, P } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop' };\nexport const a = (e: Event): number => match(e).with({ type: 'go' } as const, () => 1).with({ type: 'stop' as const } satisfies Event, () => 2).exhaustive();\n",
  },
  {
    rule: 'house/no-catch-all-on-closed',
    bad: "import { match, P } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop' };\nexport const a = (e: Event): number => match(e).with({ type: 'go' }, () => 1).with({ type: P._ as unknown }, () => 2).exhaustive();\n",
    good: "import { match, P } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop' };\nexport const a = (e: Event): number => match(e).with({ type: 'go' } as const, () => 1).with({ type: 'stop' as const } satisfies Event, () => 2).exhaustive();\n",
  },
  {
    rule: 'house/no-catch-all-on-closed',
    bad: "import { match, P } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop' };\nexport const a = (e: Event): number => match(e).with({ type: 'go' }, () => 1).with(P._ as never, () => 2).exhaustive();\n",
    good: "import { match, P } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop' };\nexport const a = (e: Event): number => match(e).with({ type: 'go' } as const, () => 1).with({ type: 'stop' as const } satisfies Event, () => 2).exhaustive();\n",
  },
  {
    rule: 'house/no-catch-all-on-closed',
    bad: "import { match, P } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop' };\nexport const a = (e: Event): number => match(e).with({ type: 'go' }, () => 1).with(P._!, () => 2).exhaustive();\n",
    good: "import { match, P } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop' };\nexport const a = (e: Event): number => match(e).with({ type: 'go' } as const, () => 1).with({ type: 'stop' as const } satisfies Event, () => 2).exhaustive();\n",
  },
  {
    rule: 'house/no-catch-all-on-closed',
    bad: "import { match, P } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop' };\nexport const a = (e: Event): number => match(e).with({ type: 'go' }, () => 1).with((P as typeof P)._, () => 2).exhaustive();\n",
    good: "import { match, P } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop' };\nexport const a = (e: Event): number => match(e).with({ type: 'go' } as const, () => 1).with({ type: 'stop' as const } satisfies Event, () => 2).exhaustive();\n",
  },
  {
    rule: 'house/no-catch-all-on-closed',
    bad: "import { match, P } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop' };\nexport const a = (e: Event): number => match(e).with({ type: 'go' }, () => 1).with(P.select('rest' as const), () => 2).exhaustive();\n",
    good: "import { match, P } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop' };\nexport const a = (e: Event): number => match(e).with({ type: 'go' } as const, () => 1).with({ type: 'stop' as const } satisfies Event, () => 2).exhaustive();\n",
  },
  {
    rule: 'house/no-catch-all-on-closed',
    bad: "import { match, P } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop' };\nexport const a = (e: Event): number => match(e).with({ type: 'go' }, () => 1).with(P.select(`rest`), () => 2).exhaustive();\n",
    good: "import { match, P } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop' };\nexport const a = (e: Event): number => match(e).with({ type: 'go' } as const, () => 1).with({ type: 'stop' as const } satisfies Event, () => 2).exhaustive();\n",
  },
  {
    rule: 'house/no-catch-all-on-closed',
    bad: "import { match, P } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop' };\nexport const a = (s: State): number => match(s).with('idle', () => 1).with(P.shape(P._), () => 2).exhaustive();\n",
    good: "import { match, P } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop' };\nexport const a = (e: Event): number => match(e).with(P.shape({ type: 'go' }), () => 1).with(P.intersection({ type: 'stop' }, P.not(P.nullish)), () => 2).exhaustive();\n",
  },
  {
    rule: 'house/no-catch-all-on-closed',
    bad: "import { match, P } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop' };\nexport const a = (s: State): number => match(s).with('idle', () => 1).with(P.intersection(P.string, P._), () => 2).exhaustive();\n",
    good: "import { match, P } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop' };\nexport const a = (e: Event): number => match(e).with(P.shape({ type: 'go' }), () => 1).with(P.intersection({ type: 'stop' }, P.not(P.nullish)), () => 2).exhaustive();\n",
  },
  {
    rule: 'house/no-catch-all-on-closed',
    bad: "import { match, P } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop' };\nexport const a = (s: State): number => match(s).with('idle', () => 1).with(P.shape('idle').or(P._), () => 2).exhaustive();\n",
    good: "import { match, P } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop' };\nexport const a = (e: Event): number => match(e).with(P.shape({ type: 'go' }), () => 1).with(P.intersection({ type: 'stop' }, P.not(P.nullish)), () => 2).exhaustive();\n",
  },
  {
    rule: 'house/no-catch-all-on-closed',
    bad: "import { match, P } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop' };\nexport const a = (s: State): number => match(s).with('idle', () => 1).with(P.union('busy').or(P.string), () => 2).exhaustive();\n",
    good: "import { match, P } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop' };\nexport const a = (e: Event): number => match(e).with(P.shape({ type: 'go' }), () => 1).with(P.intersection({ type: 'stop' }, P.not(P.nullish)), () => 2).exhaustive();\n",
  },
  {
    rule: 'house/no-catch-all-on-closed',
    bad: "import { match, P } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop' };\nexport const a = (s: State): number => match(s).with('idle', () => 1).with(P.nullish.or(P._), () => 2).exhaustive();\n",
    good: "import { match, P } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop' };\nexport const a = (e: Event): number => match(e).with(P.shape({ type: 'go' }), () => 1).with(P.intersection({ type: 'stop' }, P.not(P.nullish)), () => 2).exhaustive();\n",
  },
  {
    rule: 'house/no-catch-all-on-closed',
    bad: "import { match, P } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop' };\nexport const a = (s: State): number => match(s).with('idle', () => 1).with(P.string.optional(), () => 2).exhaustive();\n",
    good: "import { match, P } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop' };\nexport const a = (e: Event): number => match(e).with(P.shape({ type: 'go' }), () => 1).with(P.intersection({ type: 'stop' }, P.not(P.nullish)), () => 2).exhaustive();\n",
  },
  {
    rule: 'house/no-catch-all-on-closed',
    bad: "import { match, P } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop' };\nexport const a = (s: State): number => match(s).with('idle', () => 1).with(P._, () => 2).exhaustive();\n",
    good: "import { match, P } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop' };\nexport const a = (s: State): number => match(s).with('idle', () => 1).with(P.shape('busy').optional(), () => 2).exhaustive();\n",
  },
  {
    rule: 'house/no-catch-all-on-closed',
    bad: "import { match, P } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop' };\nexport const a = (s: State): number => match(s).with('idle', () => 1).with(P._, () => 2).exhaustive();\n",
    good: "import { match, P } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop' };\nexport const a = (s: State): number => match(s).with('idle', () => 1).with(P.intersection(P.string, 'busy'), () => 2).exhaustive();\n",
  },
  {
    rule: 'house/no-catch-all-on-closed',
    bad: "import { match, P } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop' };\nexport const a = (s: State): number => match(s).with('idle', () => 1).with(P._, () => 2).exhaustive();\n",
    good: "import { match, P } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop' };\nexport const a = (s: State): number => match(s).with('idle', () => 1).with(P.string.and('busy'), () => 2).exhaustive();\n",
  },
  {
    rule: 'house/no-catch-all-on-closed',
    bad: "import { match, P } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop' };\nexport const a = (s: State): number => match(s).with('idle', () => 1).with(P._, () => 2).exhaustive();\n",
    good: "import { match, P } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop' };\nexport const a = (s: State): number => match(s).with('idle', () => 1).with(P.union('busy').or('idle').select(), () => 2).exhaustive();\n",
  },
  {
    rule: 'house/no-catch-all-on-closed',
    bad: "import { match, P } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop' };\nexport const a = (s: State): number => match(s).with('idle', () => 1).with(P._, () => 2).exhaustive();\n",
    good: "import { match, P } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop' };\nexport const a = (s: State): number => match(s).with('idle', () => 1).with(P.select(1), () => 2).exhaustive();\n",
  },
  {
    rule: 'house/no-catch-all-on-closed',
    bad: "import { match, P } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop' };\nexport const a = (pair: readonly [State, State]): number => match([...pair]).with(['idle', 'idle'], () => 1).otherwise(() => 2);\n",
    good: "import { match, P } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop' };\nexport const a = (list: readonly State[], s: State): number =>\n  match([...list]).with(['idle'], () => 1).otherwise(() => 2) + match([s, ...list]).with(['idle'], () => 1).otherwise(() => 2);\n",
  },
  {
    rule: 'house/no-catch-all-on-closed',
    bad: "import { match, P } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop' };\nexport const a = (s: State, t: State): number => match([s, t] satisfies State[]).with(['idle', 'idle'], () => 1).otherwise(() => 2);\n",
    good: "import { match, P } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\ntype Event = { type: 'go' } | { type: 'stop' };\nexport const a = (s: State, t: State): number => match([s, t] as const).with(['idle', 'idle'], ['idle', 'busy'], () => 1).with(['busy', P._], () => 2).exhaustive();\n",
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
