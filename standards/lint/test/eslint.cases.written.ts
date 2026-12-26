// Cases for what the catch-all rule reads through: a spread written in place, a parenthesised type
// argument, an asserted array, P.optional and a member of P used without a call.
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
