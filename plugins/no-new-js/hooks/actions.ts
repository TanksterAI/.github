// Walks a command as the shell would, following folders and plain variables, and
// lists what matters here: files it writes, and commits or pushes it makes.
import { existsSync, globSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { read, type Command, type Item, type Word } from "./shell.ts";

/** `name` is the text the command gave; `path` is null when its folder cannot be known. */
export type Write = { name: string; path: string | null; dynamic: boolean; checkedFirst: boolean };
/**
 * A commit or push. `dir` is null when the folder or repository cannot be known.
 * `after` is the first step before it, in the same command, that could create files.
 */
export type Publish = { named: string; dir: string | null; env: Record<string, string>; after: string | null };
/** A folder the command itself makes. `source` and `ref` say what a new worktree checks out. */
export type Made = { path: string; kind: "folder" | "init" | "clone" | "worktree"; url?: string; source?: string; ref?: string };
export type Actions = { writes: Write[]; publishes: Publish[]; patches: string[]; dirs: string[]; made: Made[] };
/** What only Git can answer: `git config alias.<name>`, and the top of a folder's repository. */
export type Ask = {
  alias: (dir: string, env: Record<string, string>, name: string) => string | null;
  top: (dir: string) => string | null;
};

type Value = { text: string; dynamic: boolean; glob: boolean };
/**
 * `also` holds the other folders the shell may be in, after a `cd` that may not
 * have happened. `block` counts the `if`, loop, `case` and `{` blocks open.
 */
type State = {
  cwd: string | null;
  also: Set<string | null>;
  block: number;
  previous: string | null;
  stack: (string | null)[];
  vars: Map<string, Value>;
};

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
Object.assign(wrappers, { coproc: [], flock: ["-w", "-E", "--timeout", "--wait", "--conflict-exit-code"] });
const keywords = new Set(["if", "then", "else", "elif", "fi", "do", "done", "while", "until", "esac", "!", "{", "}"]);
const opens = new Set(["if", "while", "until", "{"]);
const closes = new Set(["fi", "done", "esac", "}"]);
/**
 * Programs that cannot make a file under a new name, or whose targets are read
 * here as writes. Anything else before a commit or push could have made one.
 */
const harmless = new Set(
  (
    "cd pushd popd export declare local readonly set unset shift test [ [[ true false : pwd ls cat head tail wc grep " +
    "rg egrep echo printf date sleep exit return wait read which type dirname basename realpath readlink stat du df " +
    "cut tr uniq diff cmp jq rm rmdir mkdir chmod tee touch truncate sort install apply_patch for case select break continue"
  ).split(" "),
);
const harmlessGit = new Set(
  (
    "status diff log show rev-parse rev-list fetch remote branch commit push config ls-files ls-tree ls-remote tag " +
    "describe symbolic-ref merge-base for-each-ref blame grep reflog version init clone rm"
  ).split(" "),
);
const assignment = /^([A-Za-z_]\w*)\+?=/;

const plain = (word: Word) => word.map((p) => ("text" in p ? p.text : "$")).join("");

/** `for x in a b` with the values written out is walked once for each value. */
function unroll(items: Item[]): Item[] {
  const out: Item[] = [];
  const leading = (item: Item) => (typeof item === "string" ? [] : item.words.map(plain));
  for (let at = 0; at < items.length; at++) {
    const item = items[at]!;
    out.push(item);
    const words = leading(item);
    const start = words.indexOf("for");
    const [name, key, ...values] = words.slice(start + 1);
    const literal = values.every((v) => !/[$*?[{]/.test(v));
    const home = process.env["HOME"] ?? "~";
    if (start < 0 || !words.slice(0, start).every((w) => keywords.has(w)) || key !== "in") continue;
    if (!literal || values.length === 0 || values.length > 20) continue;
    let end = at + 1;
    for (let depth = 1; end < items.length; end++) {
      const inner = leading(items[end]!);
      const head = inner.find((w) => !/^(do|then|else|!|\{)$/.test(w));
      if (head === "for" || head === "while" || head === "until" || head === "select") depth++;
      if (inner[0] === "done" && --depth === 0) break;
    }
    const body = unroll(items.slice(at + 1, end));
    for (const value of values) {
      out.push({ words: [[{ text: `${name}=${value.replace(/^~(?=\/|$)/, home)}`, quoted: true }]], writes: [], input: [], join: ";" }, ...body);
    }
    at = end - 1;
  }
  return out;
}

export function actions(command: string, cwd: string, ask: Ask): Actions {
  const found: Actions = { writes: [], publishes: [], patches: [], dirs: [cwd], made: [] };
  let unsafe: string | null = null;
  const creates = (what: string) => void (unsafe ??= what);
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
      if ("unknown" in part) {
        // Two substitutions have answers the hook can give itself.
        const inside = part.source?.trim();
        const sure = state.cwd !== null && state.also.size === 0 ? state.cwd : null;
        const answer =
          sure === null ? null : inside === "pwd" ? sure : inside === "git rev-parse --show-toplevel" ? ask.top(sure) : null;
        append([{ text: answer ?? part.unknown, dynamic: answer === null, glob: false }]);
      }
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

  /** Every folder the shell may be in. */
  const folders = (state: State) => [...new Set([state.cwd, ...state.also])];
  const copy = (state: State): State => ({
    ...state,
    also: new Set(state.also),
    stack: [...state.stack],
    vars: new Map(state.vars),
  });

  function walk(all: Item[], state: State, depth: number): void {
    if (depth > 6) throw new Error("The command nests shells too deeply to follow.");
    const items = unroll(all);
    // Files a `[ -f x ] &&` has shown to exist, for the rest of that `&&` chain.
    let checked = new Set<string>();
    let either = false;
    let tested: string | undefined;
    let piped: string[] = [];
    // Where the `&&` chain started, and whether a later step of it changed folder.
    let chain = { from: state.cwd, moved: false };
    const outer: { state: State; checked: Set<string>; either: boolean; tested?: string | undefined; chain: typeof chain }[] = [];
    for (const [index, item] of items.entries()) {
      if (item === "open") {
        outer.push({ state, checked, either, tested, chain });
        state = copy(state);
        chain = { from: state.cwd, moved: false };
      } else if (item === "close") {
        const back = outer.pop();
        if (back) ({ state, checked, either, tested, chain } = back);
      } else {
        if (item.join === ";" || item.join === "&") either = false;
        if (item.join === "||") either = true;
        if (item.join !== "&&" && item.join !== "|") {
          // The chain is over: its later `cd`s may not have run, and after `&` none moved this shell.
          if (item.join === "&") {
            state.also.add(state.cwd);
            state.cwd = chain.from;
          } else if (chain.moved) state.also.add(chain.from);
          chain = { from: state.cwd, moved: false };
        }
        // A test counts only when `&&` follows it; a pipe stays inside the chain.
        if ((item.join !== "&&" && item.join !== "|") || either) checked = new Set();
        else if (item.join === "&&" && tested !== undefined) checked.add(tested);
        const next = items.slice(index + 1).find((i) => i !== "open" && i !== "close") as Command | undefined;
        const before = state.cwd;
        const inPipe = item.join === "|" || next?.join === "|";
        tested = simple(item, state, depth, checked, item.join === "|" ? piped : [], inPipe);
        if (state.cwd !== before && item.join === "&&") chain.moved = true;
        piped = item.input;
      }
    }
  }

  /** One command. Returns the file a `test -f` in it asks about. */
  function simple(
    item: Command,
    state: State,
    depth: number,
    checked: Set<string>,
    piped: string[],
    inPipe: boolean,
  ): string | undefined {
    const write = (value: Value, from?: string | null) => {
      for (const base of from === undefined ? folders(state) : [from]) {
        // A pattern that matches names files already there; one that matches nothing is taken as written.
        if (value.glob && !value.dynamic && base !== null && globSync(value.text, { cwd: base }).length > 0) continue;
        const absolute = value.text.startsWith("/");
        const path = absolute ? resolve(value.text) : base === null ? null : resolve(base, value.text);
        found.writes.push({ name: value.text, path, dynamic: value.dynamic, checkedFirst: checked.has(value.text) });
      }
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
      if (opens.has(first(words[0]))) state.block++;
      if (closes.has(first(words[0]))) state.block = Math.max(0, state.block - 1);
      words = words.slice(first(words[0]) === "function" ? 2 : 1);
    }
    const loop = words[0] ? first(words[0]) : "";
    if (loop === "for" || loop === "case" || loop === "select") {
      state.block++;
      // A loop variable whose values are not written out is one only the shell knows.
      const name = words[1] ? plain(words[1]) : "";
      if (loop !== "case") state.vars.set(name, { text: `$${name}`, dynamic: true, glob: false });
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
      if (program === "flock") {
        at++; // The lock file.
        if (/^(-c|--command)$/.test(args[at]?.text ?? "")) {
          walk(read(args[at + 1]?.text ?? ""), copy(state), depth + 1);
          return undefined;
        }
      }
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
    const operands = args.filter((a) => !a.text.startsWith("-"));
    const each = (value: Value | undefined, then: (path: string, base: string) => void) => {
      for (const base of folders(state)) {
        const path = folder({ ...state, cwd: base }, value);
        if (path !== null) then(path, base ?? path);
      }
    };
    // A program run from a path outside the system's folders is not the one its name says.
    const local = name.text.includes("/") && !/^\/(usr\/)?(local\/)?s?bin\//.test(name.text);
    const known =
      program === "git" ||
      (!local &&
      (harmless.has(program) ||
        program === "eval" ||
        (program === "sed" && !flags.some((f) => /^(--in-place|-[a-zA-Z]*i)/.test(f))) ||
        (program === "find" && !flags.some((f) => /^-(exec|execdir|ok|okdir)$/.test(f))) ||
        (program === "gh" && !flags.some((f) => f === "checkout" || f === "clone" || f === "download")) ||
        // A shell given its commands as text is judged by those commands.
        (shells.has(program) &&
          (flags.some((f) => /^-[a-z]*c[a-z]*$/.test(f)) || (input.length > 0 && flags.every((f) => f.startsWith("-")))))));
    if (!known && !(name.dynamic && args.some((a) => a.text === "commit" || a.text === "push"))) creates(name.text);

    if (name.dynamic) {
      // `"$GIT" commit`: the program is unknown, so treat it as Git.
      if (args.some((a) => a.text === "commit" || a.text === "push")) {
        for (const dir of folders(state)) publish(dir, env, `${name.text} …`);
      }
    } else if (program === "cd" || program === "pushd") {
      const target = args.find((a) => !/^-[LPe@]+$|^--$/.test(a.text));
      const next =
        target?.text === "-" ? state.previous : target ? folder(state, target) : program === "cd" ? home : null;
      if (next && existsSync(next) && statSync(next).isDirectory()) found.dirs.push(next);
      if (inPipe) return undefined; // Each side of a pipe is its own shell.
      if (program === "pushd") state.stack.push(state.cwd);
      if (state.block > 0 || item.join === "||") state.also.add(state.cwd);
      state.previous = state.cwd;
      state.cwd = next;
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
    } else if (program === "mkdir") {
      for (const a of operands) each(a, (path) => found.made.push({ path, kind: "folder" }));
    } else if (program === "truncate") {
      if (flags.some((f) => f === "--no-create" || /^-[a-z]*c/.test(f))) return undefined;
      for (let at = 0; at < args.length; at++) {
        if (/^(-[sr]|--size|--reference)$/.test(flags[at]!)) at++;
        else if (!flags[at]!.startsWith("-")) write(args[at]!);
      }
    } else if (program === "sort") {
      for (let at = 0; at < args.length; at++) {
        const out = /^(?:--output(?:=(.*))?|-[a-zA-Z]*?o(.*))$/s.exec(flags[at]!);
        if (!out) continue;
        const attached = out[1] ?? out[2];
        const target = attached ? { ...args[at]!, text: attached } : args[++at];
        if (target) write(target);
      }
    } else if (program === "install") {
      install(args, state, write);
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
      const next = copy(state);
      if (c >= 0) inner(flags[c + 1] ?? "", next);
      else if (flags.every((f) => f.startsWith("-"))) for (const source of input) inner(source, next);
    } else if (program === "apply_patch") {
      found.patches.push(...input, ...flags);
    } else if (program === "gh") {
      if (flags[0] === "pr" && flags[1] === "create") {
        for (const dir of folders(state)) publish(dir, env, "gh pr create");
      }
    } else if (program === "git") {
      git(args, state, env, new Map(), depth);
    }
    return undefined;
  }

  function publish(dir: string | null, env: Record<string, string>, named: string): void {
    const unknown = Object.values(env).includes("");
    found.publishes.push({ named, dir: unknown ? null : dir, env, after: unsafe });
  }

  /** `install` copies, so its destination is a file it may create. */
  function install(args: Value[], state: State, write: (v: Value) => void): void {
    const files: Value[] = [];
    let into: Value | undefined;
    for (let at = 0; at < args.length; at++) {
      const text = args[at]!.text;
      const target = /^(?:--target-directory=|-t)(.*)$/s.exec(text);
      if (target) into = target[1] ? { ...args[at]!, text: target[1] } : args[++at];
      else if (/^-[a-zA-Z]*d/.test(text) || text === "--directory") return;
      else if (/^(-[mogS]|--mode|--owner|--group|--suffix)$/.test(text)) at++;
      else if (!text.startsWith("-")) files.push(args[at]!);
    }
    const last = into ? undefined : files.pop();
    const isFolder = (value: Value) =>
      folders(state).some((base) => {
        const path = folder({ ...state, cwd: base }, value);
        return path !== null && existsSync(path) && statSync(path).isDirectory();
      });
    const directory = into ?? (last && isFolder(last) ? last : undefined);
    if (!directory) return last && write(last);
    for (const file of files) write({ ...file, text: join(directory.text, basename(file.text)), glob: false });
  }

  function git(
    args: Value[],
    state: State,
    env: Record<string, string>,
    aliases: Map<string, string>,
    depth: number,
  ): void {
    for (const base of folders(state)) gitIn(base, args, state, env, aliases, depth);
  }

  function gitIn(
    start: string | null,
    args: Value[],
    state: State,
    env: Record<string, string>,
    aliases: Map<string, string>,
    depth: number,
  ): void {
    let dir = start;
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
    const rest = args.slice(at + 1);
    const pushes = sub.text === "commit" || sub.text === "push" || (sub.text === "subtree" && rest.some((a) => a.text === "push"));
    if (pushes) return publish(dir, env, named === "the folder" ? `git ${sub.text}` : named);
    if (gitMakes(sub.text, rest, { ...state, cwd: dir })) return;
    if (!/^[\w.-]+$/.test(sub.text) || depth > 5) return creates(`git ${sub.text}`);
    const known = aliases.get(sub.text) ?? (dir && existsSync(dir) ? ask.alias(dir, env, sub.text) : null);
    if (!known) return creates(`git ${sub.text}`);
    const next = { ...copy(state), cwd: dir, also: new Set<string | null>(), stack: [] };
    if (known.startsWith("!")) walk(read(`${known.slice(1)} ${rest.map((a) => a.text).join(" ")}`), next, depth + 1);
    else {
      const words = read(known).flatMap((c) => (typeof c === "string" ? [] : c.words.flatMap((w) => expand(w, next))));
      git([...words, ...rest], next, env, aliases, depth + 1);
    }
  }

  /**
   * Git's own subcommands: notes the folders they make and whether they could
   * create a file. False for a name that is not one of them, so may be an alias.
   */
  function gitMakes(sub: string, args: Value[], state: State): boolean {
    const flags = args.map((a) => a.text);
    const values = /^(-[bBocju]|--(branch|depth|origin|reference|jobs|config|filter|template|reason|separate-git-dir))$/;
    const creating = sub === "switch" || sub === "checkout" ? /^(-[bBcC]|--orphan)$/ : values;
    const operands = args.filter((a, at) => !a.text.startsWith("-") && !creating.test(flags[at - 1] ?? ""));
    const has = (...wanted: string[]) => flags.some((f) => wanted.includes(f));
    const at = (value: Value | undefined) => folder(state, value);
    const literal = (text: string) => ({ text, dynamic: false, glob: false });

    if (sub === "init") {
      const path = at(operands[0] ?? literal("."));
      if (path) found.made.push({ path, kind: "init" });
    } else if (sub === "clone" && operands[0]) {
      const url = operands[0].text;
      const path = at(operands[1] ?? literal(basename(url.replace(/\/+$/, "")).replace(/\.git$/, "")));
      if (path) found.made.push({ path, kind: "clone", url });
    } else if (sub === "worktree") {
      const [verb, target, ref] = operands;
      if (verb?.text === "add") {
        const path = at(target);
        const branch = flags.findIndex((f) => f === "-b" || f === "-B");
        if (path && state.cwd) {
          found.made.push({ path, kind: "worktree", source: state.cwd, ref: ref?.text ?? (branch < 0 ? basename(path) : "HEAD") });
        }
        if (has("-f", "--force")) creates("git worktree add --force");
      } else if (verb?.text === "move") creates("git worktree move");
      return true;
    }
    if (harmlessGit.has(sub)) return true;
    // Each of these is harmless only in the form that brings nothing unpublished into the folder.
    const published = operands.every((a) => a.text.startsWith("origin/") || a.text === "origin");
    const safe: Record<string, boolean> = {
      add: !flags.some((f) => f === "--force" || /^-[a-zA-Z]*f/.test(f)),
      pull: !operands.some((a) => /^[./]/.test(a.text)),
      merge: published,
      rebase: published,
      checkout: has("-b", "-B") && published,
      switch: has("-c", "-C") && published,
      reset: !has("--hard", "--merge", "--keep"),
      restore: has("--staged", "-S") && !has("--worktree", "-W"),
      stash: !has("pop", "apply", "branch"),
    };
    if (!Object.hasOwn(safe, sub)) return false;
    if (!safe[sub]) creates(`git ${sub}`);
    return true;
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

  walk(read(command), { cwd, also: new Set(), block: 0, previous: null, stack: [], vars: new Map() }, 0);
  found.dirs = [...new Set(found.dirs.map((d) => join(d)))];
  return found;
}
