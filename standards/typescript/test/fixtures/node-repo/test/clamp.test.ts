import { describe, expect, it } from 'vitest';
import { clamp } from '../src/clamp.ts';

describe('clamp', () => {
  it('returns the value when it is inside the range', () => {
    expect(clamp({ value: 5, min: 0, max: 10 })).toBe(5);
  });

  it('raises a too-small value to the minimum', () => {
    expect(clamp({ value: -3, min: 0, max: 10 })).toBe(0);
  });

  it('lowers a too-large value to the maximum', () => {
    expect(clamp({ value: 42, min: 0, max: 10 })).toBe(10);
  });

  it('accepts a range of a single point', () => {
    expect(clamp({ value: 7, min: 3, max: 3 })).toBe(3);
  });

  it('rejects an inverted range', () => {
    expect(() => clamp({ value: 1, min: 10, max: 0 })).toThrow('min must not exceed max');
  });
});
