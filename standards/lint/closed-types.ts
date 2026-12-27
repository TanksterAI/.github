// Which types are closed, so that every value of one can be written out as a pattern. The ts-pattern
// rules in match-rules.ts refuse a catch-all on those.
import ts from 'typescript';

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

interface Walk {
  readonly checker: ts.TypeChecker;
  /** The types already being judged: a recursive tuple would otherwise never end. */
  readonly seen: Set<ts.Type>;
}

/** A tuple with no rest element, whose every place can be written out. */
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

export const isClosed = (checker: ts.TypeChecker, type: ts.Type): boolean =>
  isClosedIn({ checker, seen: new Set() }, type);
