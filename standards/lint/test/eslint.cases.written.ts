// Cases for what the catch-all rule reads through (a spread written in place, a parenthesised type
// argument, an asserted array, P.optional, a member of P used without a call) and for P held whole.
const HEAD = "import { match, P } from 'ts-pattern';\n\ntype State = 'idle' | 'busy';\n";

/** A match on a closed union whose second arm has the given pattern. */
const arm = (pattern: string): string =>
  `export const a = (s: State): number => match(s).with('idle', () => 1).with(${pattern}, () => 2).exhaustive();\n`;

export const written = [
  [arm('P.union(...([P._] as const))'), arm("P.union(...(['busy'] as const))")],
  [arm("P.union('busy').or(...[P._])"), arm("P.union(...[...['busy']])")],
  [arm('...[P._]'), arm("...['busy']")],
  [
    "export const a = (text: string): number => (match<State>)(JSON.parse(text)).with('idle', () => 1).otherwise(() => 2);\n",
    "export const a = (s: State): number => (match<string>)(s).with('idle', () => 1).otherwise(() => 2);\n",
  ],
  [
    "export const a = (s: State, t: State): number => match(([s, t] satisfies State[])!).with(['idle', 'idle'], () => 1).otherwise(() => 2);\n",
    "export const a = (list?: State[]): number => match(list!).with(['idle'], () => 1).otherwise(() => 2);\n",
  ],
  [arm('P.optional(P._)'), arm("P.optional('busy')")],
  [arm('P._.and'), arm('P.union.or')],
].map(([bad, good]) => ({
  rule: 'house/no-catch-all-on-closed',
  bad: `${HEAD}${bad}`,
  good: `${HEAD}${good}`,
}));

const IMPORT = "import { P } from 'ts-pattern';\n\n";
const NAMESPACE = "import * as tp from 'ts-pattern';\n\n";

/** Members of P read where it is used, and types that name it: nothing of P is held. */
const READ_IN_PLACE = `import { match, P, Pattern } from 'ts-pattern';

export const a = useAll(P._, P.union('a'), Pattern.string, mode);
export const b = { p: (P as typeof P).number };
export type A = Pattern<string> | Pattern.Pattern<string> | typeof P;
export interface B extends Pattern<string> {}
export type { P };
`;

/** P handed on whole, where its wildcards would be read under a name the rules do not know. */
export const heldWhole = [
  `${IMPORT}export const a = useAll(P, mode);\n`,
  `${NAMESPACE}export const a = useAll(tp.P, mode);\n`,
  `${IMPORT}export const a = (Q = P) => Q;\n`,
  `${IMPORT}run(() => {\n  held.value = P;\n});\n`,
  `${IMPORT}export const a = { p: P };\n`,
  "import { Pattern } from 'ts-pattern';\n\nexport const a = { Pattern };\n",
  `${IMPORT}export const a = [P];\n`,
  `${IMPORT}export const a = { ...P };\n`,
  `${IMPORT}const { number, ...rest } = P;\nexport const a = [number, rest];\n`,
  `${IMPORT}export const a = () => P;\n`,
  `${IMPORT}export const a = flag ? P : undefined;\n`,
  `${NAMESPACE}export const a = { p: tp.P as unknown };\n`,
].map((bad) => ({ rule: 'house/exhaustive-match', bad, good: READ_IN_PLACE }));
