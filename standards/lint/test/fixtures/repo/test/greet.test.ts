import { expect, it } from 'vitest';
import { greet, shout } from '../src/index.ts';

it('greets by name', () => {
  expect(greet('Ada')).toBe('Hello, Ada');
});

it('shouts', () => {
  expect(shout('hey')).toBe('HEY');
});
