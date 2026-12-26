// Reads what a tool call would write, whichever agent sent it. Agents differ in the names of their
// fields, not in what they say, so one reader takes them all. A call it cannot read is refused.

export type Change = { from: string; to: string; after: (before: string) => string };

type Args = Record<string, unknown> | string;
export type Input = {
  hook_event_name?: string;
  hookEventName?: string;
  tool_name?: string;
  tool_input?: Args;
  toolName?: string;
  toolInput?: Args;
  toolCall?: { name?: string; args?: Args };
  cwd?: string;
  workspaceRoot?: string;
  workspacePaths?: string[];
};

const BEGIN = "*** Begin Patch";
const END = "*** End Patch";
const END_OF_FILE = "*** End of File";
/** The names agents give their tools that write. A call of one of these must be readable. */
const WRITE_TOOLS = new Set(
  (
    "write edit multiedit apply_patch write_file replace edit_file search_replace str_replace str_replace_editor " +
    "str_replace_based_edit_tool create create_file replace_string_in_file multi_replace_string_in_file " +
    "insert_edit_into_file write_to_file replace_file_content multi_replace_file_content"
  ).split(" "),
);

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

type Hunk = { anchor: string | null; old: string[]; next: string[]; eof: boolean };

const empty = (hunk: Hunk): boolean => hunk.old.length === 0 && hunk.next.length === 0;

/** The hunks of one updated file, refusing what Codex would read another way, such as an indented header. */
function hunks(body: string[]): Hunk[] {
  const out: Hunk[] = [];
  const open = (anchor: string | null): Hunk => {
    const added: Hunk = { anchor, old: [], next: [], eof: false };
    out.push(added);
    return added;
  };
  for (const line of body) {
    const marker = line.trimEnd();
    const last = out.at(-1);
    const header = /^@@(?: (.*))?$/.exec(marker);
    if (last?.eof && marker === "") continue;
    if (header) {
      if (last && empty(last)) throw new Error("a patch hunk with no lines");
      open(header[1] ?? null);
    } else if (last?.eof) {
      throw new Error(`patch line after ${END_OF_FILE}: ${line}`);
    } else if (marker === END_OF_FILE) {
      if (!last || empty(last)) throw new Error("a patch hunk with no lines");
      last.eof = true;
    } else {
      const mark = line[0] ?? " ";
      if (!" +-".includes(mark)) throw new Error(`patch line not understood: ${line}`);
      const hunk = last ?? open(null);
      if (mark !== "+") hunk.old.push(line.slice(1));
      if (mark !== "-") hunk.next.push(line.slice(1));
    }
  }
  const last = out.at(-1);
  if (last && empty(last)) throw new Error("a patch hunk with no lines");
  return out;
}

/** Where `want` sits exactly, at or after `from`; a hunk marked end of file only at the end. */
function seek(lines: string[], want: string[], { from, eof }: { from: number; eof: boolean }): number {
  const last = lines.length - want.length;
  for (let i = eof && want.length > 0 ? Math.max(from, last) : from; i <= last; i++) {
    if (want.every((line, j) => lines[i + j] === line)) return i;
  }
  return -1;
}

/** Applies an update as Codex's apply_patch does, but only where the text matches exactly. */
function patched(body: string[]): Change["after"] {
  const parsed = hunks(body);
  return (before) => {
    if (before.includes("\r")) throw new Error("a lone carriage return in the file: patch lines cannot be placed");
    const lines = before.split("\n");
    if (lines.at(-1) === "") lines.pop();
    // Every hunk is placed in the file as it was, then all are applied.
    const edits: { start: number; length: number; put: string[] }[] = [];
    let from = 0;
    for (const { anchor, old, next, eof } of parsed) {
      if (anchor !== null) {
        const found = lines.indexOf(anchor, from);
        if (found < 0) throw new Error(`the @@ line is not in the file after the last hunk: ${anchor}`);
        from = found + 1;
      }
      // A hunk that only adds goes to the end of the file.
      if (old.length === 0) {
        edits.push({ start: lines.length, length: 0, put: next });
        continue;
      }
      let [want, put] = [old, next];
      let start = seek(lines, want, { from, eof });
      if (start < 0 && want.at(-1) === "") {
        want = want.slice(0, -1);
        if (put.at(-1) === "") put = put.slice(0, -1);
        start = seek(lines, want, { from, eof });
      }
      if (start < 0) throw new Error("a patch hunk does not match the file exactly. Read the file and retry.");
      edits.push({ start, length: want.length, put });
      from = start + want.length;
    }
    for (const { start, length, put } of edits.sort((a, b) => a.start - b.start).reverse()) lines.splice(start, length, ...put);
    return lines.map((line) => `${line}\n`).join("");
  };
}

/** The files an `apply_patch` text adds or changes. Deleting a file writes nothing. */
function fromPatch(patch: string): Change[] {
  const lines = lf(patch).trim().split("\n");
  if (lines[0] !== BEGIN || lines.at(-1) !== END) throw new Error("patch without its first and last line");
  const sections: { kind: string; path: string; body: string[] }[] = [];
  for (const line of lines.slice(1, -1)) {
    const header = /^\*\*\* (?<kind>Add|Update|Delete) File: (?<path>.+)$/.exec(line.trimEnd())?.groups;
    const section = sections.at(-1);
    if (header) sections.push({ kind: header.kind ?? "", path: header.path ?? "", body: [] });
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
      const moved = /^\*\*\* Move to: (.+)$/.exec(body[0]?.trimEnd() ?? "")?.[1];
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
  const content = text(fields, "content", "Content", "file_text", "contents");
  const old = text(fields, "old_string", "old_str", "oldString", "Target");
  const next = text(fields, "new_string", "new_str", "newString", "Replacement");
  // Some agents run the hook on every tool. A read or a command is no write: another name, no text for a file.
  const name = input.tool_name ?? input.toolName ?? input.toolCall?.name;
  const carries = path !== undefined && (content !== undefined || next !== undefined);
  if (name && !WRITE_TOOLS.has(name.toLowerCase()) && !carries) return [];
  if (!path) throw new Error("no file path in a call that writes");
  const change = (after: Change["after"]): Change[] => [{ from: path, to: path, after }];
  if (content !== undefined) return change(fields.Append === true ? (before) => before + content : () => content);
  if (old === undefined || next === undefined) {
    // Thrown only if the file is one CI reads.
    return change(() => {
      throw new Error("no text to write that this hook can read");
    });
  }
  return change(replace({ old, next, all: fields.replace_all === true || fields.allow_multiple === true }));
}
