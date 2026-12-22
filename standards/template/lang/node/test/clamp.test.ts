import { fc, test } from '@fast-check/vitest';
import { expect } from 'vitest';
import { clamp } from '../src/index.ts';

test('a value outside the range moves to the nearest end', () => {
  expect(clamp(-3, { min: 0, max: 10 })).toBe(0);
  expect(clamp(42, { min: 0, max: 10 })).toBe(10);
});

test('an inverted range is rejected', () => {
  expect(() => clamp(1, { min: 10, max: 0 })).toThrow('min must not exceed max');
});

test.prop([fc.record({ min: fc.integer(), below: fc.nat(), above: fc.nat() })])(
  'a value inside the range is unchanged',
  ({ min, below, above }) => {
    expect(clamp(min + below, { min, max: min + below + above })).toBe(min + below);
  },
);
