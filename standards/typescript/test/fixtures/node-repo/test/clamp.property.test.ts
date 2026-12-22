import { fc, test } from '@fast-check/vitest';
import { expect } from 'vitest';
import { clamp } from '../src/clamp.ts';

test.prop({ a: fc.integer(), b: fc.integer(), value: fc.integer() })(
  'the result stays in range',
  ({ a, b, value }) => {
    const min = Math.min(a, b);
    const max = Math.max(a, b);
    const result = clamp({ value, min, max });
    expect(result).toBeGreaterThanOrEqual(min);
    expect(result).toBeLessThanOrEqual(max);
  },
);
