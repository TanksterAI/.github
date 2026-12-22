export function clamp({ value, min, max }: { value: number; min: number; max: number }): number {
  if (min > max) {
    throw new RangeError('min must not exceed max');
  }
  return Math.min(Math.max(value, min), max);
}
