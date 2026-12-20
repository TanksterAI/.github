type Options = { upper: boolean };
export const render = (text: string, options: Options): string =>
  options.upper ? text.toUpperCase() : text;
export const flagged: { on: boolean } = { on: true };
