export const run = (task: Promise<void>, report: (error: unknown) => void): void => {
  task.catch((error) => report(error));
};
