// The standing exceptions: JavaScript a browser loads directly, or a package
// ships. A repository lists each file in `.github/javascript-exceptions.json`,
// which counts only once it is on the remote's main.
import { existsSync, readFileSync } from "node:fs";
import { basename, join, posix } from "node:path";

export type Exception = { path: string; kind: "browser" | "package"; loadedBy: string; reason: string };

const loaders = {
  browser: /(\.html?|\.tsx?|(^|\/)manifest\.json)$/i,
  package: /(^|\/)package\.json$/,
};

function invalid(why: string): never {
  throw new Error(`.github/javascript-exceptions.json ${why}.`);
}

/** The declared files by path. Throws on a list that cannot be checked. */
export function excepted(lists: string[]): Map<string, Exception> {
  const found = new Map<string, Exception>();
  for (const list of lists) {
    const { exceptions } = JSON.parse(list) as { exceptions?: Partial<Exception>[] };
    if (!Array.isArray(exceptions)) invalid("has no `exceptions` list");
    for (const { path, kind, loadedBy, reason } of exceptions) {
      if (!path || /[*?[{]|^\/|(^|\/)\.\.(\/|$)|\/$/.test(path)) invalid(`must name each file exactly, not ${path}`);
      if (kind !== "browser" && kind !== "package") invalid(`gives ${path} a kind that is not "browser" or "package"`);
      if (!reason?.trim()) invalid(`gives no reason for ${path}`);
      if (!loadedBy || !loaders[kind].test(loadedBy)) invalid(`names no ${kind} file that loads ${path} (\`loadedBy\`)`);
      found.set(path, { path, kind, loadedBy, reason });
    }
  }
  return found;
}

/** Why the file that should load or ship this one does not, or null if it does. */
export function unloaded(top: string, { path, kind, loadedBy }: Exception): string | null {
  const no = `.github/javascript-exceptions.json says ${loadedBy} loads or ships ${path}, but it does not.`;
  const file = join(top, loadedBy);
  if (!existsSync(file)) return no;
  const text = readFileSync(file, "utf8");
  const from = posix.relative(posix.dirname(loadedBy), path);
  const same = (value: string) => value.replace(/^(\.?\/)+/, "") === from;
  if (kind === "browser") {
    const quoted = [...text.matchAll(/["'`]([^"'`\n]+)["'`]/g)].map((m) => m[1]!);
    return quoted.some(same) ? null : no;
  }
  const manifest = JSON.parse(text) as Record<string, unknown>;
  if (manifest["private"] === true || basename(file) !== "package.json") return no;
  const strings = (value: unknown): string[] =>
    typeof value === "string" ? [value] : value && typeof value === "object" ? Object.values(value).flatMap(strings) : [];
  const shipped = strings([manifest["main"], manifest["bin"], manifest["exports"], manifest["files"]]);
  const folder = strings(manifest["files"]).some((f) => from.startsWith(`${f.replace(/^\.\/|\/$/g, "")}/`));
  return folder || shipped.some(same) ? null : no;
}
