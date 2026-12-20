export type Range = { readonly min: number; readonly max: number };

/** Moves `value` into `range`. An inverted range is a caller bug, so it throws. */
export function clampToRange(value: number, range: Range): number {
  if (range.min > range.max) {
    throw new RangeError('min must not exceed max');
  }
  return Math.min(Math.max(value, range.min), range.max);
}
