export const read = (load: () => string, report: (error: unknown) => void): string => {
  try {
    return load();
  } catch (error) {
    report(error);
    return 'fallback';
  }
};
