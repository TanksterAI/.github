import { SELF } from 'cloudflare:test';
import { fc, test } from '@fast-check/vitest';
import { expect } from 'vitest';
import { greeting } from '../src/greeting.ts';

test('the Worker greets the visitor the query names, and the world otherwise', async () => {
  const named = await SELF.fetch('https://example.com/?name=Ada');
  expect(await named.text()).toBe('Hello, Ada');
  const unnamed = await SELF.fetch('https://example.com/?name=');
  expect(await unnamed.text()).toBe('Hello, world');
});

test.prop([fc.string({ minLength: 1 })])('a name is greeted as it is', (name) => {
  expect(greeting(name)).toBe(`Hello, ${name}`);
});
