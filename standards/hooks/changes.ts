// Reads what a tool call would write, whichever agent sent it. Agents differ in the names of their
// fields, not in what they say, so one reader takes them all. A call it cannot read is refused.

export type Change = { from: string; to: string; after: (before: string) => string };

type Args = Record<string, unknown> | string;
export type Input = {
  hook_event_name?: string;
  hookEventName?: string;
  tool_name?: string;
  tool_input?: Args;
  toolInput?: Args;
  toolCall?: { args?: Args };
  cwd?: string;
  workspaceRoot?: string;
  workspacePaths?: string[];
};

const BEGIN = "*** Begin Patch";
const END = "*** End Patch";

const lf = (text: string): string => text.replaceAll("\r\n", "\n");

function text(args: Record<string, unknown>, ...names: string[]): string | undefined {
  const found = names.map((name) => args[name]).find((value) => typeof value === "string");
  return found === undefined ? undefined : lf(found as string);
}

/** An exact replacement, as an edit tool makes it. */
function replace({ old, next, all }: { old: string; next: string; all: boolean }): Change["after"] {
  return (before) => {
    if (old === "" && before === "") return next;
    const parts = before.split(old);
    if (old === "" || parts.length < 2 || (parts.length > 2 && !all)) {
      throw new Error("the old text must be in the file exactly as written, once unless all are replaced. Read the file and retry.");
    }
    return parts.join(next);
  };
}

type Hunk = { anchor: string; old: string[]; next: string[] };

function hunks(body: string[]): Hunk[] {
  const out: Hunk[] = [];
  let hunk: Hunk | undefined;
  const open = (anchor: string): Hunk => {
    const added = { anchor, old: [], next: [] };
    out.push(added);
    return added;
  };
  for (const line of body) {
    if (line.startsWith("@@")) hunk = open(line.slice(3));
    else if (line !== "*** End of File") {
      hunk ??= open("");
      const mark = line[0] ?? " ";
      if (!" +-".includes(mark)) throw new Error(`patch line not understood: ${line}`);
      if (mark !== "+") hunk.old.push(line.slice(1));
      if (mark !== "-") hunk.next.push(line.slice(1));
    }
  }
  return out;
}

function patched(body: string[]): Change["after"] {
  return (before) => {
    const lines = before.split("\n");
    let at = 0;
    for (const { anchor, old, next } of hunks(body)) {
      const anchored = anchor ? lines.indexOf(anchor, at) : -1;
      if (anchored >= 0) at = anchored + 1;
      // A hunk that only adds goes to the end of the file.
      const found =
        old.length === 0
          ? lines.length - (lines.at(-1) === "" ? 1 : 0)
          : lines.findIndex((_, i) => i >= at && old.every((line, j) => lines[i + j] === line));
      if (found < 0) throw new Error("a patch hunk does not match the file exactly. Read the file and retry.");
      lines.splice(found, old.length, ...next);
      at = found + next.length;
    }
    return lines.join("\n");
  };
}

/** The files an `apply_patch` text adds or changes. Deleting a file writes nothing. */
function fromPatch(patch: string): Change[] {
  const lines = lf(patch).trim().split("\n");
  if (lines[0] !== BEGIN || lines.at(-1) !== END) throw new Error("patch without its first and last line");
  const sections: { kind: string; path: string; body: string[] }[] = [];
  for (const line of lines.slice(1, -1)) {
    const header = /^\*\*\* (?<kind>Add|Update|Delete) File: (?<path>.+)$/.exec(line)?.groups;
    const section = sections.at(-1);
    if (header) sections.push({ kind: header.kind ?? "", path: (header.path ?? "").trim(), body: [] });
    else if (section) section.body.push(line);
    else throw new Error(`patch line not understood: ${line}`);
  }
  // Lines under a delete would be a section this reader missed.
  if (sections.some((section) => section.kind === "Delete" && section.body.length > 0)) throw new Error("a delete with lines");
  return sections
    .filter((section) => section.kind !== "Delete")
    .map(({ kind, path, body }) => {
      if (kind === "Add") {
        if (body.some((line) => !line.startsWith("+"))) throw new Error(`added file ${path} has a line without +`);
        return { from: path, to: path, after: () => body.map((line) => `${line.slice(1)}\n`).join("") };
      }
      const moved = /^\*\*\* Move to: (.+)$/.exec(body[0] ?? "")?.[1]?.trim();
      return { from: path, to: moved ?? path, after: patched(moved ? body.slice(1) : body) };
    });
}

export function changes(input: Input): Change[] {
  const args = input.tool_input ?? input.toolInput ?? input.toolCall?.args ?? {};
  const fields = typeof args === "string" ? {} : args;
  const patch = typeof args === "string" ? args : text(fields, "command", "patch", "input");
  if (patch?.trimStart().startsWith(BEGIN)) return fromPatch(patch);
  // Copilot's editor tool also reads files.
  if (fields.command === "view") return [];
  const path = text(fields, "file_path", "filePath", "path", "Path", "target_file");
  if (!path) throw new Error("no file path in a call that writes");
  const change = (after: Change["after"]): Change[] => [{ from: path, to: path, after }];
  const content = text(fields, "content", "Content", "file_text", "contents");
  if (content !== undefined) return change(fields.Append === true ? (before) => before + content : () => content);
  const old = text(fields, "old_string", "old_str", "Target");
  const next = text(fields, "new_string", "new_str", "Replacement");
  if (old === undefined || next === undefined) throw new Error("no text to write that this hook can read");
  return change(replace({ old, next, all: fields.replace_all === true || fields.allow_multiple === true }));
}
