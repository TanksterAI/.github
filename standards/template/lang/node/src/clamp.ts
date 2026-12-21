/** Moves `value` into the range from `min` to `max`. An inverted range is a caller bug, so it throws. */
export function clamp(value: number, min: number, max: number): number {
  if (min > max) {
    throw new RangeError("min must not exceed max");
  }
  return Math.min(Math.max(value, min), max);
}
