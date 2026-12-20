import { expect, it } from 'vitest';

it('waits', async () => {
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(1).toBe(1);
});
