import { fc, test } from "@fast-check/vitest";
import { expect } from "vitest";
import { clampToRange } from "./fast-check.example-subject.ts";

// Copy next to the code under test and rename. Properties state what must hold for every input;
// fast-check searches for a counterexample and shrinks it. Run 100 inputs locally and more on a
// schedule: FAST_CHECK_NUM_RUNS=2000 npm test.
//
// A failure prints a seed and a path. Re-run with them to reproduce it, then add the shrunk input
// as an ordinary example test so the case stays covered whatever the seed.
fc.configureGlobal({ numRuns: Number(process.env.FAST_CHECK_NUM_RUNS ?? 100) });

const orderedRange = fc
  .tuple(fc.integer(), fc.integer())
  .map(([a, b]) => ({ min: Math.min(a, b), max: Math.max(a, b) }));

test.prop([fc.integer(), orderedRange])("the result is always inside the range", (value, range) => {
  const result = clampToRange(value, range);
  expect(result).toBeGreaterThanOrEqual(range.min);
  expect(result).toBeLessThanOrEqual(range.max);
});

test.prop([fc.integer(), orderedRange])(
  "a value already inside the range is unchanged",
  (value, range) => {
    fc.pre(value >= range.min && value <= range.max);
    expect(clampToRange(value, range)).toBe(value);
  },
);

test.prop([fc.integer(), orderedRange])(
  "clamping twice gives the same result as once",
  (value, range) => {
    const once = clampToRange(value, range);
    expect(clampToRange(once, range)).toBe(once);
  },
);

test.prop([fc.integer(), fc.integer()])("an inverted range is rejected", (a, b) => {
  fc.pre(a > b);
  expect(() => clampToRange(0, { min: a, max: b })).toThrow(RangeError);
});
