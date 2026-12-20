export const run = (task: Promise<void>): void => {
  task.catch(() => {});
  task.catch(() => undefined);
  task.catch(function () {});
};
