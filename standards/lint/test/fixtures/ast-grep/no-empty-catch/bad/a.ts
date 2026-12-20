export const read = (load: () => string): string => {
  try {
    return load();
  } catch {}
  try {
    return load();
  } catch (error) {
    // ignored
  }
  try {
    return load();
  } catch (error) {
    return;
  }
  return '';
};
