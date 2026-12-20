import { expect, it, vi } from 'vitest';

it('uses fake timers', () => {
  vi.useFakeTimers();
  vi.advanceTimersByTime(10);
  expect(1).toBe(1);
});
