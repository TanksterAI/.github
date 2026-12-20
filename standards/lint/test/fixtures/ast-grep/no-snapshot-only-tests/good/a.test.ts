import { expect, it } from 'vitest';
import { render } from './render.ts';

it('renders the title', () => {
  const output = render();
  expect(output).toMatchSnapshot();
  expect(output.title).toBe('Hello');
});

it('renders without an error', () => {
  expect(render()).not.toBeNull();
});
