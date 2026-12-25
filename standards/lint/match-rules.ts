// biome-ignore-all lint/suspicious/noExplicitAny: ESLint's syntax nodes have no types of their own here
// House ESLint rules for branching with ts-pattern. Node runs this TypeScript file as it is.
//
// .otherwise() and catch-alls are refused on closed input only: one object with a union property,
// as in { type: 'go' | 'stop' }, counts as open.
// What they cannot see: .exhaustive() trusts type guards and class shapes, so a lying guard or two
// classes of one shape pass it. A chain of early returns is not an else if chain, a pattern or a
// constant held in a variable is not looked into, only Upper-case names are read as constants, and
// ts-pattern reached through require() or import() is not followed.
import ts from 'typescript';

type Node = any;
type Link = { readonly name: string; readonly call: Node };

/** Syntax around an expression that leaves its value as it is: `x as const`, `x!`, `x satisfies T`. */
const WRAPPERS = new Set([
  'ChainExpression',
  'TSAsExpression',
  'TSInstantiationExpression',
  'TSNonNullExpression',
  'TSSatisfiesExpression',
  'TSTypeAssertion',
]);
const unwrap = (node: Node): Node => (WRAPPERS.has(node?.type) ? unwrap(node.expression) : node);
const outwards = (node: Node): Node =>
  WRAPPERS.has(node.parent.type) ? outwards(node.parent) : node;
const keyOf = (node: Node): string => node.name ?? node.value;
const memberName = ({ computed, property }: Node): string =>
  computed ? property.value : property.name;

type Message = 'found' | 'held';

const rule = (
  messages: { readonly found: string; readonly held?: string },
  visitor: (report: (node: Node, messageId?: Message) => void, context: Node) => object,
) => ({
  meta: { type: 'problem', schema: [], messages },
  create: (context: Node) =>
    visitor((node, messageId: Message = 'found') => context.report({ node, messageId }), context),
});

/** The import of ts-pattern a name is bound to, by the name the package exports; '*' for all of it. */
const importedName = (context: Node, node: Node): string | undefined => {
  for (let scope = context.sourceCode.getScope(node); scope; scope = scope.upper) {
    const variable = scope.set.get(node.name);
    if (!variable) continue;
    const [def] = variable.defs;
    if (def?.type !== 'ImportBinding' || def.parent.source?.value !== 'ts-pattern')
      return undefined;
    if (def.node.type === 'ImportNamespaceSpecifier') return '*';
    return def.node.type === 'ImportSpecifier' ? keyOf(def.node.imported) : undefined;
  }
  return undefined;
};

/** What of ts-pattern an expression names: `when` imported as match, or `tp.match`. */
const patternExport = (context: Node, given: Node): string | undefined => {
  const node = unwrap(given);
  if (node.type === 'Identifier') return importedName(context, node);
  return node.type === 'MemberExpression' && patternExport(context, node.object) === '*'
    ? memberName(node)
    : undefined;
};

/** The method calls chained on a call, in order: match(x).with(...).exhaustive(). */
const chained = (node: Node): readonly Link[] => {
  const outer = outwards(node);
  const { parent } = outer;
  const call = parent.parent;
  const isMethod = parent.type === 'MemberExpression' && parent.object === outer;
  if (!(isMethod && call.type === 'CallExpression' && call.callee === parent)) return [];
  return [{ name: memberName(parent), call }, ...chained(call)];
};

const TERMINALS = new Set(['exhaustive', 'otherwise', 'run']);

/** The builder's own calls: whatever follows the call that ends it is done to the result. */
const builder = (chain: readonly Link[]): readonly Link[] => {
  const end = chain.findIndex(({ name }) => TERMINALS.has(name));
  return end < 0 ? chain : chain.slice(0, end + 1);
};

/** Calls `judge` for every chain that starts at ts-pattern's match(). */
const onMatch = (context: Node, judge: (node: Node, chain: readonly Link[]) => void) => ({
  CallExpression: (node: Node): void => {
    if (patternExport(context, node.callee) !== 'match') return;
    judge(node, builder(chained(node)));
  },
});

/** Exports of ts-pattern that the rules know only by their import from it. */
const FOLLOWED = new Set(['match', 'P', 'Pattern']);

const isCalled = (node: Node): boolean => {
  const outer = outwards(node);
  return outer.parent.type === 'CallExpression' && outer.parent.callee === outer;
};

/** Whether match() or P goes on from here under another name, or out of the file. */
const isPassedOn = (node: Node): boolean => {
  const { parent } = outwards(node);
  if (parent.type === 'VariableDeclarator') return parent.id.type === 'Identifier';
  if (parent.type !== 'ExportSpecifier') return parent.type === 'ExportDefaultDeclaration';
  return parent.exportKind !== 'type' && parent.parent.exportKind !== 'type';
};

/** Whether a use of a name from ts-pattern takes match(), or P, where the rules do not look. */
const isLost = (context: Node, id: Node): boolean => {
  const imported = importedName(context, id) ?? '';
  // In a type nothing is lost, except by `import m = tp.match`, which makes a value of it.
  if (['TSTypeQuery', 'TSQualifiedName'].includes(id.parent.type)) {
    return id.parent.parent.type === 'TSImportEqualsDeclaration';
  }
  if (imported === 'match') return !isCalled(id);
  if (imported !== '*') return FOLLOWED.has(imported) && isPassedOn(id);
  const outer = outwards(id);
  const { parent } = outer;
  if (parent.type !== 'MemberExpression' || parent.object !== outer) return true;
  const name = memberName(parent);
  return name === 'match' ? !isCalled(parent) : FOLLOWED.has(name) && isPassedOn(parent);
};

/** Reports every way match() or P leaves the file that imports it from ts-pattern, or its name. */
const onHeld = (context: Node, report: (node: Node) => void) => {
  const reExport = (node: Node): void => {
    if (node.source?.value === 'ts-pattern' && node.exportKind !== 'type') report(node);
  };
  return {
    ExportAllDeclaration: reExport,
    ExportNamedDeclaration: (node: Node): void => {
      const followed = (one: Node) => one.exportKind !== 'type' && FOLLOWED.has(keyOf(one.local));
      if (node.specifiers.some(followed)) reExport(node);
    },
    ImportDeclaration: (node: Node): void => {
      if (node.source.value !== 'ts-pattern') return;
      const variables = context.sourceCode.getDeclaredVariables(node);
      for (const { identifier } of variables.flatMap(({ references }: Node) => references)) {
        if (isLost(context, identifier)) report(identifier);
      }
    },
  };
};

const CONSTANT_NAME = /^[A-Z][A-Z0-9_]+$/;
const TYPE_NAME = /^[A-Z]/;

/** A value written in place, or named as a constant: 'a', -1, `a`, Kind.A, KIND_A. */
const isWritten = (node: Node): boolean => {
  if (node.type === 'Literal') return true;
  if (node.type === 'TemplateLiteral') return node.expressions.length === 0;
  if (node.type === 'UnaryExpression') return node.operator === '-' && isWritten(node.argument);
  if (node.type === 'Identifier') return CONSTANT_NAME.test(node.name);
  return (
    node.type === 'MemberExpression' &&
    !node.computed &&
    node.object.type === 'Identifier' &&
    TYPE_NAME.test(node.object.name)
  );
};

/** What a test compares with a written value: `kind` in `kind === 'a' || kind === 'b'`. */
const discriminant = (context: Node, test: Node): string | undefined => {
  if (test.type === 'LogicalExpression' && test.operator === '||') {
    const left = discriminant(context, test.left);
    return left === discriminant(context, test.right) ? left : undefined;
  }
  if (test.type !== 'BinaryExpression' || !['===', '=='].includes(test.operator)) return undefined;
  const sides = [test.left, test.right];
  // A literal wins over a name, so that `Settings.mode === 'a'` compares Settings.mode.
  const literal = sides.findIndex((side: Node) => side.type === 'Literal');
  const written = literal < 0 ? sides.findLastIndex(isWritten) : literal;
  return written < 0 ? undefined : context.sourceCode.getText(sides[1 - written]);
};

/** The tests of an if and every else if after it. */
const chainTests = (node: Node): readonly Node[] =>
  node?.type === 'IfStatement' ? [node.test, ...chainTests(node.alternate)] : [];

const UNIT =
  ts.TypeFlags.Literal | ts.TypeFlags.UniqueESSymbol | ts.TypeFlags.Null | ts.TypeFlags.Undefined;

const TAG = ts.TypeFlags.StringLiteral | ts.TypeFlags.NumberLiteral;

const isUnit = (type: ts.Type): boolean => (type.flags & UNIT) !== 0;

/** Whether objects are told apart by a property that holds a written value in each. */
const isDiscriminated = (checker: ts.TypeChecker, objects: readonly ts.Type[]): boolean =>
  objects.length > 1 &&
  checker.getPropertiesOfType(objects[0] as ts.Type).some(({ name }) =>
    objects.every((object) => {
      const property = object.getProperty(name);
      if (!property) return false;
      const type = checker.getTypeOfSymbol(property);
      return (type.isUnion() ? type.types : [type]).every(isUnit);
    }),
  );

/** A written string or number beside one object, as in 'idle' | { type: 'error' }, is a union too. */
const isTaggedObject = (
  checker: ts.TypeChecker,
  { units, objects }: { units: readonly ts.Type[]; objects: readonly ts.Type[] },
): boolean => {
  const [only] = objects;
  if (objects.length !== 1 || !only) return false;
  const named = units.some((unit) => (unit.flags & TAG) !== 0);
  return (
    named &&
    checker.getPropertiesOfType(only).some((property) => isUnit(checker.getTypeOfSymbol(property)))
  );
};

/** A tuple with no rest element, whose every place can be written out. */
interface Walk {
  readonly checker: ts.TypeChecker;
  /** The types already being judged: a recursive tuple would otherwise never end. */
  readonly seen: Set<ts.Type>;
}

const isClosedTuple = (walk: Walk, tuple: ts.Type): boolean => {
  const reference = tuple as ts.TypeReference;
  const { combinedFlags } = reference.target as ts.TupleType;
  return (
    (combinedFlags & ts.ElementFlags.Variable) === 0 &&
    walk.checker.getTypeArguments(reference).every((item) => isClosedIn(walk, item))
  );
};

/**
 * Whether every value of a type can be written out as a pattern: written values, tuples of such,
 * and discriminated unions. Anything else is open input, where a catch-all is needed.
 */
const isClosedIn = (walk: Walk, given: ts.Type): boolean => {
  const { checker, seen } = walk;
  if (seen.has(given)) return true;
  seen.add(given);
  const type =
    given.flags & ts.TypeFlags.TypeParameter ? checker.getBaseConstraintOfType(given) : given;
  if (!type) return false;
  const parts = type.isUnion() ? type.types : [type];
  const units = parts.filter(isUnit);
  const rest = parts.filter((part) => !isUnit(part));
  const tuples = rest.filter((part) => checker.isTupleType(part));
  const objects = rest.filter((part) => !checker.isTupleType(part));
  return (
    tuples.every((tuple) => isClosedTuple(walk, tuple)) &&
    (objects.length === 0 ||
      isDiscriminated(checker, objects) ||
      isTaggedObject(checker, { units, objects }))
  );
};

const isClosed = (checker: ts.TypeChecker, type: ts.Type): boolean =>
  isClosedIn({ checker, seen: new Set() }, type);

/** The P member a pattern is built from, and what it was given: P.string.minLength(2) is `string`. */
const patternUse = (
  context: Node,
  given: Node,
): { readonly name: string; readonly args: readonly Node[] } | undefined => {
  const node = unwrap(given);
  if (node.type === 'MemberExpression') {
    const root = patternExport(context, node.object);
    return root === 'P' || root === 'Pattern'
      ? { name: memberName(node), args: [] }
      : patternUse(context, node.object);
  }
  if (node.type !== 'CallExpression') return undefined;
  const called = patternUse(context, node.callee);
  return (
    called && {
      ...called,
      args: called.args.length > 0 ? called.args : node.arguments,
    }
  );
};

/** A string written in place: what P.select() reads as a name rather than a pattern. */
const isName = (given: Node): boolean => {
  const node = unwrap(given);
  if (node.type === 'TemplateLiteral') return node.expressions.length === 0;
  return node.type === 'Literal' && typeof node.value === 'string';
};

type Takes = (item: Node) => boolean;

/** How much a member of P takes, given what it was built from. One not listed takes anything. */
const MEMBERS: Record<string, (args: readonly Node[], is: Takes) => boolean> = {
  nullish: () => false,
  union: (args, is) => args.some(is),
  shape: (args, is) => args.every(is),
  intersection: (args, is) => args.every(is),
  select: (args, is) => (args[0] && isName(args[0]) ? args.slice(1) : args).every(is),
};

/** What `.or()`, `.and()`, `.optional()` or `.select()` called on a pattern makes of it. */
const chainedUse = (context: Node, node: Node): boolean | undefined => {
  const callee = node.type === 'CallExpression' ? unwrap(node.callee) : node;
  if (callee.type !== 'MemberExpression' || !patternUse(context, callee.object)) return undefined;
  const method = memberName(callee);
  const is: Takes = (item) => isCatchAll(context, item);
  if (method === 'or') return is(callee.object) || node.arguments.some(is);
  if (method === 'and') return is(callee.object) && node.arguments.every(is);
  return ['optional', 'select'].includes(method) ? is(callee.object) : undefined;
};

/**
 * Whether a pattern takes values nobody wrote down: a wildcard, a guard or a type test, alone or in
 * every place of a tuple or an object. P.union of written values and P.nullish name theirs, and
 * P.shape and P.intersection take no more than what they are given.
 */
const isCatchAll = (context: Node, given: Node): boolean => {
  if (!given) return false;
  const node = unwrap(given);
  const is: Takes = (item) => isCatchAll(context, item);
  if (node.type === 'ArrayExpression') return node.elements.length > 0 && node.elements.every(is);
  if (node.type === 'ObjectExpression') {
    return node.properties.every(
      (property: Node) => property.type === 'Property' && is(property.value),
    );
  }
  const onPattern = chainedUse(context, node);
  if (onPattern !== undefined) return onPattern;
  const use = patternUse(context, node);
  if (!use) return false;
  return Object.hasOwn(MEMBERS, use.name) ? MEMBERS[use.name]?.(use.args, is) === true : true;
};

const catchAllOnClosed = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      found:
        'This input is a closed union: a catch-all hides the next case added to it. Name each case and end with .exhaustive().',
    },
  },
  create: (context: Node) => {
    const services = context.sourceCode.parserServices;
    const checker = services.program.getTypeChecker();
    // match([state, event]) is read as a tuple by ts-pattern, though the checker says array.
    const closedValue = (node: Node): boolean => {
      if (node.type === 'TSSatisfiesExpression') return closedValue(node.expression);
      return node.type === 'ArrayExpression'
        ? node.elements.every(closedItem)
        : isClosed(checker, services.getTypeAtLocation(node));
    };
    // A spread adds places only when what it spreads is a tuple; a list is of any length.
    const closedItem = (node: Node): boolean => {
      if (!node) return true;
      if (node.type !== 'SpreadElement') return closedValue(node);
      const spread = unwrap(node.argument);
      if (spread.type === 'ArrayExpression') return closedValue(spread);
      const type = services.getTypeAtLocation(spread);
      return checker.isTupleType(type) && isClosed(checker, type);
    };
    return onMatch(context, (node, chain) => {
      const written = node.typeArguments?.params[0];
      const [input] = node.arguments;
      const closed = written
        ? isClosed(checker, services.getTypeAtLocation(written))
        : closedValue(input);
      if (!closed) return;
      for (const { name, call } of chain) {
        const isCaught =
          name === 'with' &&
          call.arguments.slice(0, -1).some((arg: Node) => isCatchAll(context, arg));
        if (name === 'otherwise' || isCaught) {
          context.report({ node: call.callee.property, messageId: 'found' });
        }
      }
    });
  },
};

export const matchRules = {
  'no-switch': rule(
    { found: 'Use match() from ts-pattern, ending in .exhaustive(), instead of switch.' },
    (report) => ({ SwitchStatement: report }),
  ),
  'match-over-else-if': rule(
    {
      found:
        'An if / else if chain over one value: use match() from ts-pattern, ending in .exhaustive().',
    },
    (report, context) => ({
      IfStatement: (node: Node) => {
        if (node.parent.type === 'IfStatement' && node.parent.alternate === node) return;
        const [first, ...others] = chainTests(node).map((test) => discriminant(context, test));
        if (first && others.length > 0 && others.every((other) => other === first)) report(node);
      },
    }),
  ),
  'exhaustive-match': rule(
    {
      found:
        'End match() with .exhaustive(), or .otherwise() on open input. .run() checks nothing.',
      held: 'Use match() and P by their import from ts-pattern: held in another name or re-exported, they go unchecked.',
    },
    (report, context) => ({
      ...onHeld(context, (node) => report(node, 'held')),
      ...onMatch(context, (node, chain) => {
        if (!['exhaustive', 'otherwise'].includes(chain.at(-1)?.name ?? '')) report(node);
      }),
    }),
  ),
  'no-catch-all-on-closed': catchAllOnClosed,
};
