export const render = (text: string, upper: boolean): string => (upper ? text.toUpperCase() : text);
export const maybe = (text: string, trim?: boolean): string => (trim ? text.trim() : text);
export const withDefault = (text: string, trim = false): string => (trim ? text.trim() : text);
