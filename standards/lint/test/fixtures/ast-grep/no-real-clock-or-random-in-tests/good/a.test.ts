import { expect, it } from 'vitest';

it('uses a fixed date', () => {
  expect(new Date(2026, 0, 1).getFullYear()).toBe(2026);
});
