import { expect, it } from 'vitest';

it('uses the real clock', () => {
  expect(Date.now()).toBeGreaterThan(0);
  expect(new Date()).toBeDefined();
  expect(Math.random()).toBeLessThan(2);
});
