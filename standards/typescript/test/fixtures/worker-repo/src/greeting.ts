export function greeting(name: string | null): string {
  return name === null || name === "" ? "Hello, world" : `Hello, ${name}`;
}
