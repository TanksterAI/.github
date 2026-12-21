import { readFileSync } from "fs";
import { unusedHelper } from "./helper.ts";

enum Mode { Fast, Slow }

var counter = 0;

export function load(path: string, options: any) {
  const contents = readFileSync(path, 'utf8')
  let result = contents!.length;
  return result + counter;
}

async function work(): Promise<number> {
  return 1;
}

export function fireAndForget(): void {
  work();
}
