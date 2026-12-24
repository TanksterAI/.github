export interface Range {
  readonly min: number;
  readonly max: number;
}

/** Moves `value` into the range. An inverted range is a caller bug, so it throws. */
export function clamp(value: number, { min, max }: Range): number {
  if (min > max) {
    throw new RangeError('min must not exceed max');
  }
  return Math.min(Math.max(value, min), max);
}
