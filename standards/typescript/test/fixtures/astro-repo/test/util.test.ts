import { expect, it } from 'vitest';
import { add } from '../src/util.ts';

it('adds', () => {
  expect(add(1, 2)).toBe(3);
});
