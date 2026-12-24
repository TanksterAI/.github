// Walks a command as the shell would, following folders and plain variables, and
// lists what matters here: files it writes, and commits or pushes it makes.
import { existsSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { read, type Command, type Item, type Word } from "./shell.ts";

/** `name` is the text the command gave; `path` is null when its folder cannot be known. */
export type Write = { name: string; path: string | null; dynamic: boolean; checkedFirst: boolean };
/** A commit or push. `dir` is null when the folder or repository cannot be known. */
export type Publish = { named: string; dir: string | null; env: Record<string, string> };
export type Actions = { writes: Write[]; publishes: Publish[]; patches: string[]; dirs: string[] };
/** Answers `git config alias.<name>` for a folder. */
export type Alias = (dir: string, env: Record<string, string>, name: string) => string | null;

type Value = { text: string; dynamic: boolean; glob: boolean };
type State = { cwd: string | null; previous: string | null; stack: (string | null)[]; vars: Map<string, Value> };

const shells = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
/** Commands that run the command after them. Each lists its flags that take a value. */
const wrappers: Record<string, string[]> = {
  sudo: ["-u", "-g", "-C", "-h", "-p"],
  env: ["-u", "-C", "--unset", "--chdir"],
  command: [],
  builtin: [],
  exec: ["-a"],
  nohup: [],
  setsid: [],
  nice: ["-n"],
  time: [],
  timeout: ["-s", "-k", "--signal", "--kill-after"],
  stdbuf: ["-i", "-o", "-e"],
  xargs: ["-I", "-n", "-P", "-d", "-a", "-L", "-E", "-s"],
};
const keywords = new Set(["if", "then", "else", "elif", "fi", "do", "done", "while", "until", "!", "{", "}"]);
const assignment = /^([A-Za-z_]\w*)\+?=/;

export function actions(command: string, cwd: string, alias: Alias): Actions {
  const found: Actions = { writes: [], publishes: [], patches: [], dirs: [cwd] };
  const home = process.env["HOME"] ?? "~";

  function expand(word: Word, state: State): Value[] {
    let values: Value[] = [{ text: "", dynamic: false, glob: false }];
    const append = (more: Value[]) => {
      values = values.flatMap((v) =>
        more.map((m) => ({ text: v.text + m.text, dynamic: v.dynamic || m.dynamic, glob: v.glob || m.glob })),
      );
    };
    const literal = (text: string) => [{ text, dynamic: false, glob: false }];
    for (const [index, part] of word.entries()) {
      if ("unknown" in part) append([{ text: part.unknown, dynamic: true, glob: false }]);
      else if ("name" in part) {
        const known = state.vars.get(part.name) ?? (part.name === "HOME" ? literal(home)[0] : undefined);
        const here = part.name === "PWD" && state.cwd ? literal(state.cwd)[0] : undefined;
        append([known ?? here ?? { text: `$${part.name}`, dynamic: true, glob: false }]);
      } else if (part.quoted) append(literal(part.text));
      else {
        let text = part.text;
        if (index === 0) text = text.replace(/^~(?=\/|$)/, home);
        // Bare characters arrive one at a time, so braces are expanded at the end.
        append([{ text, dynamic: false, glob: /[*?[]/.test(text) }]);
      }
    }
    const bare = word.some((p) => "text" in p && !p.quoted && p.text === "{");
    return bare ? values.flatMap((v) => braces(v.text).map((text) => ({ ...v, text }))) : values;
  }

  /** `a.{js,txt}` is two words. */
  function braces(text: string, depth = 0): string[] {
    const found = /\{([^{}]*,[^{}]*)\}/.exec(text);
    if (!found || depth > 4) return [text];
    return found[1]!.split(",").flatMap((choice) =>
      braces(text.slice(0, found.index) + choice + text.slice(found.index + found[0].length), depth + 1),
    );
  }

  const folder = (state: State, value: Value | undefined): string | null => {
    if (!value || value.dynamic) return null;
    if (value.text.startsWith("/")) return resolve(value.text);
    return state.cwd === null ? null : resolve(state.cwd, value.text);
  };

  function walk(items: Item[], state: State, depth: number): void {
    if (depth > 6) throw new Error("The command nests shells too deeply to follow.");
    const outer: State[] = [];
    // Files a `[ -f x ] &&` has shown to exist, for the rest of that `&&` chain.
    let checked = new Set<string>();
    let either = false;
    let tested: string | undefined;
    let piped: string[] = [];
    for (const item of items) {
      if (item === "open") {
        outer.push(state);
        state = { ...state, stack: [...state.stack], vars: new Map(state.vars) };
      } else if (item === "close") {
        state = outer.pop() ?? state;
      } else {
        if (item.join === ";") either = false;
        if (item.join === "||") either = true;
        // A test counts only when `&&` follows it; a pipe stays inside the chain.
        if ((item.join !== "&&" && item.join !== "|") || either) checked = new Set();
        else if (item.join === "&&" && tested !== undefined) checked.add(tested);
        tested = simple(item, state, depth, checked, item.join === "|" ? piped : []);
        piped = item.input;
      }
    }
  }

  /** One command. Returns the file a `test -f` in it asks about. */
  function simple(item: Command, state: State, depth: number, checked: Set<string>, piped: string[]): string | undefined {
    const write = (value: Value, from = state.cwd) => {
      if (value.glob && !value.dynamic) return; // A pattern names files already there.
      const absolute = value.text.startsWith("/");
      const path = absolute ? resolve(value.text) : from === null ? null : resolve(from, value.text);
      found.writes.push({ name: value.text, path, dynamic: value.dynamic, checkedFirst: checked.has(value.text) });
    };
    for (const word of item.writes) {
      for (const value of expand(word, state)) if (!value.text.startsWith("/dev/")) write(value);
    }

    let words = item.words;
    const env: Record<string, string> = {};
    const assigned = new Map<string, Value>();
    const first = (word: Word) => (word[0] && "text" in word[0] ? word.map((p) => ("text" in p ? p.text : "$")).join("") : "");
    const takeAssignments = () => {
      let name: RegExpExecArray | null;
      while (words[0] && (name = assignment.exec(first(words[0])))) {
        const [value] = expand(words[0], state);
        assigned.set(name[1]!, { ...value!, text: value!.text.slice(name[0].length) });
        words = words.slice(1);
      }
    };
    // `function name {` is followed by the body on the same line.
    while (words[0] && (keywords.has(first(words[0])) || first(words[0]) === "function")) {
      words = words.slice(first(words[0]) === "function" ? 2 : 1);
    }
    takeAssignments();
    if (words.length === 0) {
      for (const [name, value] of assigned) state.vars.set(name, value);
      return undefined;
    }
    let args = words.flatMap((w) => expand(w, state));
    let name = args[0]!;
    args = args.slice(1);
    let program = basename(name.text);
    while (!name.dynamic && Object.hasOwn(wrappers, program)) {
      const takesValue = wrappers[program]!;
      let at = 0;
      while (at < args.length && (args[at]!.text.startsWith("-") || assignment.test(args[at]!.text))) {
        const flag = args[at]!.text;
        const set = assignment.exec(flag);
        if (set) assigned.set(set[1]!, { ...args[at]!, text: flag.slice(set[0].length) });
        at += takesValue.includes(flag) ? 2 : 1;
      }
      if (program === "timeout") at++;
      if (!args[at]) return undefined;
      name = args[at]!;
      args = args.slice(at + 1);
      program = basename(name.text);
    }
    for (const [key, value] of [...state.vars, ...assigned]) {
      if (key === "GIT_DIR" || key === "GIT_WORK_TREE") env[key] = value.dynamic ? "" : value.text;
    }
    const input = [...item.input, ...piped];
    const inner = (source: string, next: State) => walk(read(source), next, depth + 1);
    const flags = args.map((a) => a.text);

    if (name.dynamic) {
      // `"$GIT" commit`: the program is unknown, so treat it as Git.
      if (args.some((a) => a.text === "commit" || a.text === "push")) publish(state.cwd, env, `${name.text} …`);
    } else if (program === "cd" || program === "pushd") {
      const target = args.find((a) => !/^-[LPe@]*$|^--$/.test(a.text));
      const next =
        target?.text === "-" ? state.previous : target ? folder(state, target) : program === "cd" ? home : null;
      if (program === "pushd") state.stack.push(state.cwd);
      state.previous = state.cwd;
      state.cwd = next;
      if (next && existsSync(next) && statSync(next).isDirectory()) found.dirs.push(next);
    } else if (program === "popd") {
      state.cwd = state.stack.pop() ?? null;
    } else if (program === "export" || program === "declare" || program === "local" || program === "readonly") {
      for (const a of args) {
        const set = assignment.exec(a.text);
        if (set) state.vars.set(set[1]!, { ...a, text: a.text.slice(set[0].length) });
      }
    } else if (program === "test" || program === "[") {
      const [flag, file, end] = args;
      if ((flag?.text === "-f" || flag?.text === "-e") && file && !file.dynamic) {
        if (program === "test" ? !end : end?.text === "]") return file.text;
      }
    } else if (program === "tee") {
      for (const a of args) if (!a.text.startsWith("-")) write(a);
    } else if (program === "touch") {
      if (flags.some((f) => f === "--no-create" || /^-[a-z]*c/.test(f))) return undefined;
      for (let at = 0; at < args.length; at++) {
        if (/^(-[a-z]*[drt]|--date|--reference)$/.test(flags[at]!)) at++;
        else if (!flags[at]!.startsWith("-")) write(args[at]!);
      }
    } else if (program === "curl" || program === "wget") {
      download(program, args, write, state);
    } else if (program === "eval") {
      inner(args.map((a) => a.text).join(" "), state);
    } else if (shells.has(program)) {
      const c = flags.findIndex((f) => /^-[a-z]*c[a-z]*$/.test(f));
      const next = { ...state, stack: [...state.stack], vars: new Map(state.vars) };
      if (c >= 0) inner(flags[c + 1] ?? "", next);
      else if (flags.every((f) => f.startsWith("-"))) for (const source of input) inner(source, next);
    } else if (program === "apply_patch") {
      found.patches.push(...input, ...flags);
    } else if (program === "gh") {
      if (flags[0] === "pr" && flags[1] === "create") publish(state.cwd, env, "gh pr create");
    } else if (program === "git") {
      git(args, state, env, new Map(), depth);
    }
    return undefined;
  }

  function publish(dir: string | null, env: Record<string, string>, named: string): void {
    const unknown = Object.values(env).includes("");
    found.publishes.push({ named, dir: unknown ? null : dir, env });
  }

  function git(
    args: Value[],
    state: State,
    env: Record<string, string>,
    aliases: Map<string, string>,
    depth: number,
  ): void {
    let dir = state.cwd;
    let named = "the folder";
    env = { ...env };
    let at = 0;
    for (; at < args.length && args[at]!.text.startsWith("-"); at++) {
      const [flag, attached] = args[at]!.text.split(/=(.*)/s) as [string, string?];
      const value = () => (attached === undefined ? args[++at] : { ...args[at]!, text: attached });
      if (flag === "-C") {
        const next = value();
        named = next?.text ?? named;
        dir = folder({ ...state, cwd: dir }, next);
        if (dir && existsSync(dir)) found.dirs.push(dir);
      } else if (flag === "-c") {
        const set = /^alias\.([^=]+)=(.*)$/s.exec(args[++at]?.text ?? "");
        if (set) aliases.set(set[1]!, set[2]!);
      } else if (flag === "--git-dir" || flag === "--work-tree") {
        const next = value();
        const path = folder({ ...state, cwd: dir }, next);
        named = next?.text ?? named;
        env[flag === "--git-dir" ? "GIT_DIR" : "GIT_WORK_TREE"] = path ?? "";
        if (path && flag === "--work-tree") found.dirs.push(path);
      } else if (flag === "--namespace" || flag === "--config-env" || flag === "--super-prefix") {
        if (attached === undefined) at++;
      }
    }
    const sub = args[at];
    if (!sub) return;
    if (sub.dynamic) return publish(dir, env, `git ${sub.text}`);
    if (sub.text === "commit" || sub.text === "push") return publish(dir, env, named === "the folder" ? `git ${sub.text}` : named);
    if (!/^[\w.-]+$/.test(sub.text) || depth > 5) return;
    const known = aliases.get(sub.text) ?? (dir && existsSync(dir) ? alias(dir, env, sub.text) : null);
    if (!known) return;
    const rest = args.slice(at + 1);
    const next = { ...state, cwd: dir, stack: [], vars: new Map(state.vars) };
    if (known.startsWith("!")) walk(read(`${known.slice(1)} ${rest.map((a) => a.text).join(" ")}`), next, depth + 1);
    else {
      const words = read(known).flatMap((c) => (typeof c === "string" ? [] : c.words.flatMap((w) => expand(w, next))));
      git([...words, ...rest], next, env, aliases, depth + 1);
    }
  }

  /** The files `curl` and `wget` save. */
  function download(program: string, args: Value[], write: (v: Value, from?: string | null) => void, state: State): void {
    let into = state.cwd;
    let byName = program === "wget";
    const saved: Value[] = [];
    const urls: Value[] = [];
    for (let at = 0; at < args.length; at++) {
      const a = args[at]!;
      const long = /^--(output|output-document|output-dir|directory-prefix)(?:=(.*))?$/s.exec(a.text);
      const short = (program === "curl" ? /^-[A-Za-z]*?o(.*)$/s : /^-[A-Za-z]*?O(.*)$/s).exec(a.text);
      if (long) {
        const value = long[2] === undefined ? args[++at] : { ...a, text: long[2] };
        if (long[1] === "output-dir" || long[1] === "directory-prefix") into = folder(state, value);
        else if (value) saved.push(value);
      } else if (short) {
        const value = short[1] ? { ...a, text: short[1] } : args[++at];
        if (value) saved.push(value);
      } else if (program === "curl" && (/^-[A-Za-z]*O[A-Za-z]*$/.test(a.text) || /^--remote-name(-all)?$/.test(a.text))) {
        byName = true;
      } else if (program === "wget" && a.text === "--spider") return;
      else if (/^https?:\/\//i.test(a.text)) urls.push(a);
    }
    if (saved.length === 0 && byName) {
      for (const url of urls) {
        const path = url.text.replace(/^https?:\/\/[^/]*/i, "").split(/[?#]/)[0]!;
        if (path) saved.push({ ...url, text: basename(path) });
      }
    }
    for (const value of saved) if (value.text !== "-") write({ ...value, glob: false }, into);
  }

  walk(read(command), { cwd, previous: null, stack: [], vars: new Map() }, 0);
  found.dirs = [...new Set(found.dirs.map((d) => join(d)))];
  return found;
}
