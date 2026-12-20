import { expect, it } from 'vitest';
import { render } from './render.ts';

it('renders', () => {
  expect(render()).toMatchSnapshot();
});
