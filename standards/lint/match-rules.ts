// biome-ignore-all lint/suspicious/noExplicitAny: ESLint's syntax nodes have no types of their own here
// House ESLint rules for branching with ts-pattern. Node runs this TypeScript file as it is.
//
// What they cannot see: .exhaustive() trusts type guards and class shapes, so a lying guard or two
// classes of one shape pass it. A chain of early returns is not an else if chain.
import ts from 'typescript';

type Node = any;
type Imports = ReadonlyMap<string, string>;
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

/** The local names a file imports from ts-pattern, by the name the package exports. */
const patternImports = (program: Node): Imports =>
  new Map(
    program.body
      .filter(
        (node: Node) => node.type === 'ImportDeclaration' && node.source.value === 'ts-pattern',
      )
      .flatMap((node: Node) => node.specifiers)
      .filter((specifier: Node) => specifier.type === 'ImportSpecifier')
      .map((specifier: Node) => [specifier.local.name, keyOf(specifier.imported)]),
  );

/** The method calls chained on a call, in order: match(x).with(...).exhaustive(). */
const chained = (node: Node): readonly Link[] => {
  const outer = WRAPPERS.has(node.parent.type) ? node.parent : node;
  const { parent } = outer;
  const call = parent.parent;
  const isMethod = parent.type === 'MemberExpression' && parent.object === outer;
  if (!(isMethod && call.type === 'CallExpression' && call.callee === parent)) return [];
  return [{ name: memberName(parent), call }, ...chained(call)];
};

/** Calls `judge` for every chain that starts at ts-pattern's match(). */
interface Found {
  readonly node: Node;
  readonly chain: readonly Link[];
  readonly imports: Imports;
}

const onMatch = (judge: (found: Found) => void) => {
  const imports = new Map<string, string>();
  return {
    Program: (program: Node): void => {
      for (const [local, imported] of patternImports(program)) imports.set(local, imported);
    },
    CallExpression: (node: Node): void => {
      if (imports.get(node.callee.name) !== 'match') return;
      judge({ node, chain: chained(node), imports });
    },
  };
};

/** What a test compares with a written value: `kind` in `kind === 'a' || kind === 'b'`. */
const discriminant = (context: Node, test: Node): string | undefined => {
  if (test.type === 'LogicalExpression' && test.operator === '||') {
    const left = discriminant(context, test.left);
    return left === discriminant(context, test.right) ? left : undefined;
  }
  if (test.type !== 'BinaryExpression' || !['===', '=='].includes(test.operator)) return undefined;
  const sides = [test.left, test.right];
  const written = sides.findIndex((side: Node) => side.type === 'Literal');
  return written < 0 ? undefined : context.sourceCode.getText(sides[1 - written]);
};

/** The tests of an if and every else if after it. */
const chainTests = (node: Node): readonly Node[] =>
  node?.type === 'IfStatement' ? [node.test, ...chainTests(node.alternate)] : [];

const UNIT =
  ts.TypeFlags.Literal | ts.TypeFlags.UniqueESSymbol | ts.TypeFlags.Null | ts.TypeFlags.Undefined;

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

/**
 * Whether every value of a type can be written out as a pattern: written values, tuples of such,
 * and discriminated unions. Anything else is open input, where a catch-all is needed.
 */
const isClosed = (checker: ts.TypeChecker, given: ts.Type): boolean => {
  const type =
    given.flags & ts.TypeFlags.TypeParameter ? checker.getBaseConstraintOfType(given) : given;
  if (!type) return false;
  const parts = type.isUnion() ? type.types : [type];
  const rest = parts.filter((part) => !isUnit(part));
  const tuples = rest.filter((part) => checker.isTupleType(part));
  const objects = rest.filter((part) => !checker.isTupleType(part));
  return (
    tuples.every((tuple) =>
      checker.getTypeArguments(tuple as ts.TypeReference).every((item) => isClosed(checker, item)),
    ) &&
    (objects.length === 0 || isDiscriminated(checker, objects))
  );
};

/** P._ or P.any, alone or in every place of a tuple. */
const isCatchAll = (node: Node, imports: Imports): boolean => {
  if (node.type === 'ArrayExpression') {
    return (
      node.elements.length > 0 && node.elements.every((item: Node) => isCatchAll(item, imports))
    );
  }
  return (
    node.type === 'MemberExpression' &&
    imports.get(node.object.name) === 'P' &&
    ['_', 'any'].includes(memberName(node))
  );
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
    return onMatch(({ node, chain, imports }) => {
      const written = node.typeArguments?.params[0];
      const [input] = node.arguments;
      const closed = written
        ? isClosed(checker, services.getTypeAtLocation(written))
        : closedValue(input);
      if (!closed) return;
      for (const { name, call } of chain) {
        const isCaught =
          name === 'with' &&
          call.arguments.slice(0, -1).some((arg: Node) => isCatchAll(arg, imports));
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
    (report) =>
      onMatch(({ node, chain }) => {
        if (!['exhaustive', 'otherwise'].includes(chain.at(-1)?.name ?? '')) report(node);
      }),
  ),
  'no-catch-all-on-closed': catchAllOnClosed,
};
