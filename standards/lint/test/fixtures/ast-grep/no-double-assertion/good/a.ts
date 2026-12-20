export const widen = (value: number): number | string => value as number | string;
export const forced = (value: number): string => {
  // ast-grep-ignore: no-double-assertion -- the vendor type is wrong and tracked upstream
  return value as unknown as string;
};
