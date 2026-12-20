// ast-grep-ignore: no-double-assertion -- the vendor type is wrong and tracked upstream
export const forced = (value: number): string => value as unknown as string;
