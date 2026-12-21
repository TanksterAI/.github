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
const ticketId = new RegExp(/^\s*regex: '(.+)'$/m.exec(ticketRule)[1]);
const standardIds = new RegExp(/not:\s*regex: '(.+)'/.exec(ticketRule)[1], 'g');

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
  return isCalled ? { args: parent.arguments } : { args: READ_MATCHERS.has(name) ? [] : undefined };
};

const TESTS = new Set(['it', 'test', 'describe', 'suite', 'bench']);
const HOOKS = new Set(['beforeAll', 'beforeEach', 'afterAll', 'afterEach']);
const NOT_RUN = new Set(['skipIf', 'runIf', 'todo', 'fails', 'failing']);
const NOT_RUN_OPTIONS = new Set(['skip', 'only', 'todo', 'fails']);
const NOT_RUN_CALLS = new Set(['skip', 'todo']);

/** The first name of what is called: it for it.each([1])('a', ...). */
const rootOf = (node) => {
  const inner = node.callee ?? node.object ?? node.tag;
  return inner ? rootOf(inner) : node.name;
};
const isSwitchedOff = (property) =>
  property.type === 'Property' &&
  NOT_RUN_OPTIONS.has(keyOf(property.key)) &&
  property.value.value !== false;

/** Whether `name` is the context, or a part of it, that a test or a hook passes to its function. */
const isFromContext = (node, name) => {
  const { parent } = node;
  if (!parent) return false;
  const root = parent.type === 'CallExpression' && node.params ? rootOf(parent) : undefined;
  const [context] = node.params ?? [];
  const names =
    context?.type === 'ObjectPattern'
      ? context.properties.map((p) => p.value?.name)
      : [context?.name];
  if ((TESTS.has(root) || HOOKS.has(root)) && names.includes(name)) return true;
  return isFromContext(parent, name);
};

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
          if (!isExpect(namesOf(node.callee))) return;
          const { args } = matcherOf(node);
          const [subject] = node.arguments;
          const text = (part) => context.sourceCode.getText(part);
          const isItself =
            args?.length === 1 && text(args[0]) === text(subject) && !text(subject).includes('(');
          if (!args || isItself || [subject, ...args].filter(Boolean).every(isConstant))
            report(node);
        },
      }),
    ),
    'tests-run': rule(
      'A test that is skipped, focused or expected to fail proves nothing. If it depends on where it runs, suppress this line and say what is missing there.',
      (report) => ({
        CallExpression: (node) => {
          const names = namesOf(node.callee);
          const last = names.at(-1);
          const isTest = TESTS.has(rootOf(node));
          if (
            (isTest && names.some((name) => NOT_RUN.has(name))) ||
            (isTest && node.arguments.some((arg) => arg.properties?.some(isSwitchedOff))) ||
            (NOT_RUN_CALLS.has(last) && !isTest && isFromContext(node, names[0]))
          ) {
            report(node);
          }
        },
      }),
    ),
  },
};
