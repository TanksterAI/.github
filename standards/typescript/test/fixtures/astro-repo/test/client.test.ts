import { expect, it, vi } from 'vitest';
import { pageTitle } from '../src/client.ts';

it('reads the title from the document', () => {
  vi.stubGlobal('document', { title: 'Home' });
  expect(pageTitle()).toBe('Home');
  vi.unstubAllGlobals();
});
