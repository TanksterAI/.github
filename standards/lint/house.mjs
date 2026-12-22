// House ESLint rules: what no published plugin checks and an ast-grep pattern cannot say.
import { readFileSync } from 'node:fs';

/** A rule that reports `message` for every node its visitor picks. */
const rule = (message, visitor) => ({
  meta: { type: 'problem', schema: [], messages: { found: message } },
  create: (context) => visitor((node) => context.report({ node, messageId: 'found' }), context),
});

/** A rule about comments. */
const commentRule = (message, isWrong) =>
  rule(message, (report, context) => ({
    Program: () => {
      for (const comment of context.sourceCode.getAllComments()) {
        if (isWrong(comment.value)) report(comment);
      }
    },
  }));

// The standards and advisories that look like ticket ids are listed once, in the ast-grep rule.
const ticketRule = readFileSync(
  new URL('./ast-grep/typescript/rules/comment-ticket-id.yml', import.meta.url),
  'utf8',
);
// The first pattern is the shape of a ticket id; those under `not` are what it must let through.
const [ticketPattern, ...allowedPatterns] = [
  ...ticketRule.matchAll(/^\s*(?:- )?regex: '(.+)'$/gm),
].map((match) => match[1]);
const ticketId = new RegExp(ticketPattern);
const standardIds = new RegExp(allowedPatterns.join('|'), 'g');

/**
 * Every way to switch a check off: how to recognise it, and where its reason is. An ast-grep one
 * without a rule id switches off every rule, its own included, so it is judged here.
 */
const suppressions = [
  [/ast-grep-ignore/, /^\s*ast-grep-ignore:\s*[\w-]+(?:\s*,\s*[\w-]+)*\s+--\s+([\s\S]+)$/],
  [/^\s*eslint-disable/, /\s--\s+([\s\S]+)$/],
  [/^\s*biome-ignore(?!-end)/, /^[^:]*:\s*([\s\S]+)$/],
  [/^\s*@ts-expect-error/, /^\s*@ts-expect-error([\s\S]+)$/],
];
const LETTERS_IN_A_REASON = 10;

/** Two words and some length: enough to refuse a dot or a cross; review judges the rest. */
const isReason = (text = '') =>
  /\p{L}{2,}\P{L}+\p{L}{2,}/u.test(text) &&
  text.replace(/\P{L}/gu, '').length >= LETTERS_IN_A_REASON;

const WRAPPERS = new Set(['TSAsExpression', 'TSNonNullExpression', 'TSSatisfiesExpression']);
const bare = (node) => (WRAPPERS.has(node?.type) ? bare(node.expression) : node);
const keyOf = (node) => node.name ?? node.value;

/** The names of a plain member chain such as it.concurrent.each, or nothing for anything else. */
const namesOf = (node) => {
  if (node.type === 'Identifier') return [node.name];
  if (node.type !== 'MemberExpression') return [];
  const before = namesOf(node.object);
  return before.length > 0 ? [...before, keyOf(node.property)] : [];
};

const CONSTANT_NAMES = new Set(['undefined', 'NaN', 'Infinity']);
const constantParts = {
  Literal: () => [],
  TemplateLiteral: (node) => node.expressions,
  UnaryExpression: (node) => [node.argument],
  BinaryExpression: (node) => [node.left, node.right],
  ArrayExpression: (node) => node.elements.filter(Boolean),
  ObjectExpression: (node) => node.properties.map((property) => property.value ?? property),
};
/** Whether a value is written out in the test itself, so no code under test can change it. */
const isConstant = (wrapped) => {
  const node = bare(wrapped);
  if (node.type === 'Identifier') return CONSTANT_NAMES.has(node.name);
  return constantParts[node.type]?.(node).every(isConstant) ?? false;
};

const isExpect = (names) =>
  names.at(-1) === 'expect' ||
  (names.at(-2) === 'expect' && ['soft', 'poll'].includes(names.at(-1)));
// Chai's assertions that are read, not called.
const READ_MATCHERS = new Set(
  'ok true false null undefined NaN exist empty extensible sealed frozen finite'.split(' '),
);

/** What is done with an expect() call: the last name in its chain and the arguments it gets. */
const matcherOf = (node, name) => {
  const { parent } = node;
  if (parent.type === 'MemberExpression' && parent.object === node) {
    return matcherOf(parent, keyOf(parent.property));
  }
  if (WRAPPERS.has(parent.type)) return matcherOf(parent, name);
  const isCalled = parent.type === 'CallExpression' && parent.callee === node;
  if (isCalled) return { name, args: parent.arguments };
  return { name, args: READ_MATCHERS.has(name) ? [] : undefined };
};

/** A constant that is written as false, so asserting it fails every time and means to. */
const isFalsyLiteral = (node) =>
  (node.type === 'Literal' && !node.value) || CONSTANT_NAMES.has(node.name);
// node:assert's comparisons: the actual and the expected value, then perhaps a message.
const EQUALS = new Set(['equal', 'deepEqual', 'partialDeepStrictEqual']);
const STRICT_EQUALS = new Set(['strictEqual', 'deepStrictEqual']);
const IDENTITY = new Set(['equal', 'strictEqual']);
const UNEQUALS = new Set('notEqual notStrictEqual notDeepEqual notDeepStrictEqual'.split(' '));

const TESTS = new Set(['it', 'test', 'describe', 'suite', 'bench']);
const HOOKS = new Set(['beforeAll', 'beforeEach', 'afterAll', 'afterEach']);
const NOT_RUN = new Set(['skipIf', 'runIf', 'todo', 'fails', 'failing']);
const NOT_RUN_OPTIONS = new Set(['skip', 'only', 'todo', 'fails']);
const NOT_RUN_CALLS = new Set(['skip', 'todo']);
const SWITCHES = new Set(['skip', 'only']);
// The roots whose plain it.skip(...) and it.only(...) Biome reports. It misses other spellings,
// among them tables, most modifier orders, it['skip'] and a test that is only referred to.
const BIOME_ROOTS = new Set(['it', 'test', 'describe']);
const DECLARING = new Set([...TESTS, 'concurrent', 'sequential', 'shuffle']);
const TABLES = new Set(['each', 'for', 'prop']);

/** The first name of what is called: it for it.each([1])('a', ...). */
const rootOf = (node) => {
  const inner = node.callee ?? node.object ?? node.tag;
  return inner ? rootOf(inner) : node.name;
};
const isSwitchedOff = (property) =>
  property.type === 'Property' &&
  NOT_RUN_OPTIONS.has(keyOf(property.key)) &&
  property.value.value !== false;

/** A member's name: skip for it.skip and it['skip'], nothing for it[name]. */
const memberName = ({ computed, property }) => (computed ? property.value : property.name);

/** Whether an expression is what a call or a tagged template calls. */
const isCalled = (node) =>
  (node.parent.type === 'CallExpression' && node.parent.callee === node) ||
  (node.parent.type === 'TaggedTemplateExpression' && node.parent.tag === node);

/** it.skip.each for the it.skip in it: the chain of test modifiers a member belongs to. */
const chainOf = (node) => {
  const { parent } = node;
  const name = parent.type === 'MemberExpression' ? memberName(parent) : undefined;
  const goesOn = [DECLARING, TABLES, NOT_RUN, SWITCHES].some((set) => set.has(name));
  return goesOn && parent.object === node ? chainOf(parent) : node;
};

/** A parameter or a loop's item named test is data, not the test function. */
const isData = (name, scope) => {
  const variable = scope.set.get(name);
  if (!variable) return Boolean(scope.upper) && isData(name, scope.upper);
  return variable.defs.some(
    ({ type, parent }) => type === 'Parameter' || /^For(?:In|Of)/.test(parent?.parent?.type),
  );
};

/** Whether a member switches a test off where no other check sees it. */
const isHiddenSwitch = (node) => {
  const name = memberName(node);
  if (SWITCHES.has(name)) {
    const isBiomes = !node.computed && BIOME_ROOTS.has(node.object.name) && isCalled(node);
    return !isBiomes;
  }
  // Calls of these are judged with the call; this is one kept or chosen to be called later.
  return NOT_RUN.has(name) && !isCalled(chainOf(node));
};

/** it.prop(arbitraries): its first argument names generated values, not test options. */
const isProperty = (node) =>
  node.type === 'CallExpression' && namesOf(node.callee).at(-1) === 'prop';

/** A test named and given no function is only a note to write one. */
const isWithoutBody = ({ callee, arguments: [title, ...rest] }) => {
  const isName =
    title?.type === 'TemplateLiteral' ||
    (title?.type === 'Literal' && typeof title.value === 'string');
  if (!isName || rest.length > 0) return false;
  const table = callee.callee ?? callee.tag;
  if (table) return TABLES.has(namesOf(table).at(-1));
  const names = namesOf(callee);
  return names.length > 0 && names.every((name) => DECLARING.has(name));
};

/** Where a function given to a test or a hook receives the context. */
const contextAt = (call) => {
  // it.for(table)('a', (row, context) => ...), the table given by a call or a tagged template.
  const table = call.callee.callee ?? call.callee.tag;
  if (table && namesOf(table).at(-1) === 'for') return 1;
  if (!isProperty(call.callee)) return 0;
  const [arbitraries] = call.callee.arguments;
  return arbitraries?.type === 'ArrayExpression' ? arbitraries.elements.length : 1;
};

/** Whether `name` is the context, or a part of it, that a test or a hook passes to its function. */
const isFromContext = (node, name) => {
  const { parent } = node;
  if (!parent) return false;
  const isCallback = parent.type === 'CallExpression' && node.params;
  const root = isCallback ? rootOf(parent) : undefined;
  const context = isCallback ? node.params[contextAt(parent)] : undefined;
  const names =
    context?.type === 'ObjectPattern'
      ? context.properties.map((p) => p.value?.name)
      : [context?.name];
  if ((TESTS.has(root) || HOOKS.has(root)) && names.includes(name)) return true;
  return isFromContext(parent, name);
};

/** Whether two parts of a test are the same text, with no call that could answer twice. */
const isSameText = (context, [one, other]) => {
  const text = context.sourceCode.getText(one);
  return text === context.sourceCode.getText(other) && !text.includes('(');
};

// A getter read twice may give two objects, so the identity of a property is a real check.
const isMember = (node) => node?.type === 'MemberExpression';

/** assert(true) and assert.ok(1): they can never fail. A written false is meant to. */
const isHollowAssert = (names, [subject]) =>
  ['assert', 'assert.ok'].includes(names.join('.')) &&
  Boolean(subject) &&
  isConstant(subject) &&
  !isFalsyLiteral(bare(subject));

/** assert.equal(1, 1) and the like: the answer is written in the test itself. */
const isHollowComparison = (context, { names, args }) => {
  const [root, method, ...rest] = names;
  const [actual, expected] = args;
  const isEquals = EQUALS.has(method) || STRICT_EQUALS.has(method);
  const isCompare = root === 'assert' && rest.length === 0 && (isEquals || UNEQUALS.has(method));
  if (!isCompare || !expected) return false;
  // assert.equal is strictEqual in node:assert/strict, so it too compares identity.
  const isIdentity = IDENTITY.has(method) && isMember(actual);
  const isItself = isEquals && !isIdentity && isSameText(context, [actual, expected]);
  return isItself || [actual, expected].every(isConstant);
};

/** An expect() that calls no matcher, or whose answer no code under test can change. */
const isHollowExpect = (context, node) => {
  const [subject] = node.arguments;
  const { name, args } = matcherOf(node);
  if (!args) return true;
  const isItself =
    args.length === 1 &&
    isSameText(context, [args[0], subject]) &&
    !(name === 'toBe' && isMember(subject));
  return isItself || [subject, ...args].filter(Boolean).every(isConstant);
};

/** An ESLint comment that reconfigures rules, or switches off a check on switching checks off. */
const unswitchable = ({ type, value }) => {
  const [directive, ...rest] = value
    .split(/\s-{2,}\s/)[0]
    .trim()
    .split(/\s+/);
  return (
    (type === 'Block' && directive === 'eslint') ||
    (/^eslint-disable(?:-next-line|-line)?$/.test(directive) &&
      /house\/suppression-reason|eslint-comments\/no-unlimited-disable/.test(rest.join(' ')))
  );
};

/**
 * The parser, refusing those comments. A rule could be switched off by the very comment it is there
 * to judge; a file that does not parse cannot be, and no baseline records it.
 */
export const guarded = (parser) => ({
  meta: { name: 'house/guarded-parser' },
  parseForESLint: (code, options) => {
    const parsed = parser.parseForESLint(code, options);
    const found = parsed.ast.comments.find(unswitchable);
    if (!found) return parsed;
    throw Object.assign(
      new Error(
        'This comment reconfigures ESLint or switches off a check on switching checks off. Remove it.',
      ),
      { lineNumber: found.loc.start.line, column: found.loc.start.column + 1 },
    );
  },
});

export const house = {
  rules: {
    'ticket-id-beside-standard': commentRule(
      // The ast-grep rule passes a whole comment that names a listed standard.
      'A comment names a ticket id beside a standard. Remove the ticket id.',
      (text) => text.search(standardIds) >= 0 && ticketId.test(text.replace(standardIds, '')),
    ),
    'suppression-reason': commentRule(
      'Switching a check off needs the rule it is for and a reason in words: say why this code is right.',
      (text) =>
        suppressions.some(([is, reason]) => is.test(text) && !isReason(reason.exec(text)?.[1])),
    ),
    'for-of-only': rule(
      'Use an array method, or for...of when the point is a side effect.',
      (report) => ({
        ForStatement: report,
        ForInStatement: report,
        WhileStatement: report,
        DoWhileStatement: report,
      }),
    ),
    'real-assertion': rule(
      'This can never fail: call a matcher, on a value the code under test produced.',
      (report, context) => ({
        CallExpression: (node) => {
          const names = namesOf(node.callee);
          // node:assert/strict may also be reached as assert.strict.
          const plain = names.filter((name) => name !== 'strict');
          if (
            isHollowAssert(plain, node.arguments) ||
            isHollowComparison(context, { names: plain, args: node.arguments }) ||
            (isExpect(names) && isHollowExpect(context, node))
          ) {
            report(node);
          }
        },
      }),
    ),
    'tests-run': rule(
      'A test that is skipped, focused or expected to fail proves nothing. If it depends on where it runs, suppress this line and say what is missing there.',
      (report, context) => ({
        // it.skip.each, x ? it : it.skip and const later = it.todo alike.
        MemberExpression: (node) => {
          const root = rootOf(node);
          if (!TESTS.has(root) || !isHiddenSwitch(node)) return;
          if (!isData(root, context.sourceCode.getScope(node))) report(node);
        },
        // const { skip } = it;
        VariableDeclarator: ({ id, init }) => {
          if (id.type !== 'ObjectPattern' || !TESTS.has(init?.name)) return;
          const isOff = ({ key }) => SWITCHES.has(key?.name) || NOT_RUN.has(key?.name);
          if (!id.properties.some(isOff)) return;
          if (!isData(init.name, context.sourceCode.getScope(id))) report(id);
        },
        // A tagged table, it.fails.each`...`, holds no call of its own to judge.
        TaggedTemplateExpression: (node) => {
          if (TESTS.has(rootOf(node)) && namesOf(node.tag).some((name) => NOT_RUN.has(name))) {
            report(node);
          }
        },
        CallExpression: (node) => {
          const names = namesOf(node.callee);
          const last = names.at(-1);
          const isTest = TESTS.has(rootOf(node));
          const options = isProperty(node) ? node.arguments.slice(1) : node.arguments;
          if (
            (isTest && names.some((name) => NOT_RUN.has(name))) ||
            (isTest && options.some((arg) => arg.properties?.some(isSwitchedOff))) ||
            (isTest && isWithoutBody(node)) ||
            (NOT_RUN_CALLS.has(last) && !isTest && isFromContext(node, names[0]))
          ) {
            report(node);
          }
        },
      }),
    ),
  },
};
