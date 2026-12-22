import { fc, test } from '@fast-check/vitest';
import { expect } from 'vitest';
import { pageTitle } from '../src/title.ts';

test('a blank title is rejected', () => {
  expect(() => pageTitle('  ')).toThrow('a page needs a title');
});

test.prop([fc.string().filter((s) => s.trim() !== '')])(
  'a title has no space around it and keeps its text',
  (name) => {
    expect(pageTitle(` ${name} `)).toBe(name.trim());
  },
);
