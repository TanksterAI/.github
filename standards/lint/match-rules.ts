// biome-ignore-all lint/suspicious/noExplicitAny: ESLint's syntax nodes have no types of their own here
// House ESLint rules for branching with ts-pattern. Node runs this TypeScript file as it is.
//
// What they cannot see: .exhaustive() trusts type guards and class shapes, so a lying guard or two
// classes of one shape pass it. A chain of early returns is not an else if chain, a pattern or a
// constant held in a variable is not looked into, and only Upper-case names are read as constants.
import ts from 'typescript';

type Node = any;
interface Link {
  readonly name: string;
  readonly call: Node;
}

const WRAPPERS = new Set(['TSAsExpression', 'TSNonNullExpression', 'TSSatisfiesExpression']);
const keyOf = (node: Node): string => node.name ?? node.value;
const memberName = ({ computed, property }: Node): string =>
  computed ? property.value : property.name;

const rule = (
  message: string,
  visitor: (report: (node: Node) => void, context: Node) => object,
) => ({
  meta: { type: 'problem', schema: [], messages: { found: message } },
  create: (context: Node) =>
    visitor((node) => context.report({ node, messageId: 'found' }), context),
});

/** The import of ts-pattern a name is bound to, by the name the package exports; '*' for all of it. */
const importedName = (context: Node, node: Node): string | undefined => {
  for (let scope = context.sourceCode.getScope(node); scope; scope = scope.upper) {
    const variable = scope.set.get(node.name);
    if (!variable) continue;
    const [def] = variable.defs;
    if (def?.type !== 'ImportBinding' || def.parent.source.value !== 'ts-pattern') return undefined;
    if (def.node.type === 'ImportNamespaceSpecifier') return '*';
    return def.node.type === 'ImportSpecifier' ? keyOf(def.node.imported) : undefined;
  }
  return undefined;
};

/** What of ts-pattern an expression names: `when` imported as match, or `tp.match`. */
const patternExport = (context: Node, node: Node): string | undefined => {
  if (node.type === 'Identifier') return importedName(context, node);
  return node.type === 'MemberExpression' && patternExport(context, node.object) === '*'
    ? memberName(node)
    : undefined;
};

/** The method calls chained on a call, in order: match(x).with(...).exhaustive(). */
const chained = (node: Node): readonly Link[] => {
  const outer = WRAPPERS.has(node.parent.type) ? node.parent : node;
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
interface Found {
  readonly node: Node;
  readonly chain: readonly Link[];
}

const onMatch = (context: Node, judge: (found: Found) => void) => ({
  CallExpression: (node: Node): void => {
    if (patternExport(context, node.callee) !== 'match') return;
    judge({ node, chain: builder(chained(node)) });
  },
});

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
  node: Node,
): { readonly name: string; readonly args: readonly Node[] } | undefined => {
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

/**
 * Whether a pattern takes values nobody wrote down: a wildcard, a guard or a type test, alone or in
 * every place of a tuple or an object. P.union of written values and P.nullish name theirs.
 */
const isCatchAll = (context: Node, node: Node): boolean => {
  const every = (items: readonly Node[]) => items.every((item) => isCatchAll(context, item));
  if (node.type === 'ArrayExpression') return node.elements.length > 0 && every(node.elements);
  if (node.type === 'ObjectExpression') {
    return node.properties.every(
      (property: Node) => property.type === 'Property' && isCatchAll(context, property.value),
    );
  }
  const use = patternUse(context, node);
  if (!use) return false;
  if (use.name === 'nullish') return false;
  if (use.name === 'union') return use.args.some((arg) => isCatchAll(context, arg));
  if (use.name !== 'select') return true;
  const inner = use.args.filter((arg) => arg.type !== 'Literal');
  return inner.length === 0 || every(inner);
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
    const closedValue = (node: Node): boolean =>
      node.type === 'ArrayExpression'
        ? node.elements.every(closedValue)
        : isClosed(checker, services.getTypeAtLocation(node));
    return onMatch(context, ({ node, chain }) => {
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
    'Use match() from ts-pattern, ending in .exhaustive(), instead of switch.',
    (report) => ({ SwitchStatement: report }),
  ),
  'match-over-else-if': rule(
    'An if / else if chain over one value: use match() from ts-pattern, ending in .exhaustive().',
    (report, context) => ({
      IfStatement: (node: Node) => {
        if (node.parent.type === 'IfStatement' && node.parent.alternate === node) return;
        const [first, ...others] = chainTests(node).map((test) => discriminant(context, test));
        if (first && others.length > 0 && others.every((other) => other === first)) report(node);
      },
    }),
  ),
  'exhaustive-match': rule(
    'End match() with .exhaustive(), or .otherwise() on open input. .run() checks nothing.',
    (report, context) =>
      onMatch(context, ({ node, chain }) => {
        if (!['exhaustive', 'otherwise'].includes(chain.at(-1)?.name ?? '')) report(node);
      }),
  ),
  'no-catch-all-on-closed': catchAllOnClosed,
};
