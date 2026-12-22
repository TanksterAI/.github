import { expect, it } from 'vitest';
import { clamp } from '../src/clamp.ts';

it('returns the value when it is inside the range', () => {
  expect(clamp({ value: 5, min: 0, max: 10 })).toBe(5);
});
