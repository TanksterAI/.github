// Walks a command as the shell would, following folders and plain variables, and
// lists what matters here: files it writes, and commits or pushes it makes.
import { existsSync, globSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { sedOutputs } from "./sed.ts";
import { read, type Command, type Item, type Word } from "./shell.ts";

/** `name` is the text the command gave; `path` is null when its folder cannot be known. */
export type Write = { name: string; path: string | null; dynamic: boolean; checkedFirst: boolean };
/** The refs a push sends. null stands for any the hook cannot name. */
export type Sent = (string | null)[];
/**
 * A commit or push. `dir` is null when the folder or repository cannot be known.
 * `after` is the first step before it, in the same command, that could create files.
 */
export type Publish = { named: string; dir: string | null; env: Record<string, string>; after: string | null; sent: Sent };
/** A folder the command itself makes. `source` and `ref` say what a new worktree checks out. */
export type Made = { path: string; kind: "folder" | "init" | "clone" | "worktree"; url?: string; source?: string; ref?: string };
export type Actions = { writes: Write[]; publishes: Publish[]; patches: string[]; dirs: string[]; made: Made[] };
/** What only Git can answer: `git config alias.<name>`, and the top of a folder's repository. */
export type Ask = {
  alias: (dir: string, env: Record<string, string>, name: string) => string | null;
  top: (dir: string) => string | null;
};

type Value = { text: string; dynamic: boolean; glob: boolean };
type Writer = (value: Value, from?: string | null) => void;
/** `fed` is set under `xargs`, which adds arguments the hook cannot see; `token` is what it replaces. */
type Call = { write: Writer; fed: boolean; token?: string | undefined };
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
  sudo: ["-u", "-g", "-C", "-h", "-p", "-D"],
  env: ["-u", "-C", "-a", "--unset", "--chdir", "--argv0"],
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
/** The flags that run the wrapped command in another folder, with any folder stuck to them. */
const chdirs: Record<string, RegExp> = {
  env: /^(?:-[iv0]*C(.*)|--c(?:h(?:d(?:ir?)?)?)?(?:=(.*))?)$/s,
  sudo: /^(?:-[AbEHiknPSs]*D(.*)|--chdir(?:=(.*))?)$/s,
};
/** What stays harmless under `xargs`, whatever arguments it is handed. Git is judged by its subcommand. */
const readers = new Set(
  "git rm rmdir mkdir chmod ls cat head tail wc grep rg egrep echo printf stat du basename dirname realpath readlink cut tr diff cmp jq test true".split(" "),
);
const fedGit = new Set(["add", "rm", "commit", "push", "blame", "grep"]);
/** Git commands that take `--output`, or any abbreviation of it. */
const writingGit = new Set(["diff", "log", "show", "diff-tree", "diff-index", "diff-files", "whatchanged", "range-diff", "stash"]);
const output = /^--ou(?:t(?:p(?:ut?)?)?)?(?:=(.*))?$/s;

/** The refs `git push` would send, from its arguments. */
function refsSent(args: Value[], fed: boolean): Sent {
  const sent: Sent = [];
  const operands: Value[] = [];
  for (let at = 0; at < args.length; at++) {
    const text = args[at]!.text;
    if (/^(--delete|-[qvfnu46]*d[qvfnu46d]*)$/.test(text) && !fed) return [];
    if (/^--(al|b|m|ta)/.test(text)) sent.push(null); // Git takes them shortened.
    else if (/^(-o|--push-option|--receive-pack|--exec|--repo)$/.test(text)) at++;
    else if (!text.startsWith("-")) operands.push(args[at]!);
  }
  if (fed || args.some((a) => a.dynamic)) sent.push(null);
  // The first operand is the remote; the rest are what goes to it.
  for (const spec of operands.slice(1)) {
    const text = spec.text.replace(/^\+/, "");
    const source = text.split(":")[0]!;
    if (text === "tag") continue;
    if (spec.glob || text === ":" || source.includes("*")) sent.push(null);
    else if (source && !spec.dynamic) sent.push(source);
  }
  return operands.length > 1 || sent.length > 0 ? sent : ["HEAD"];
}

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
        append([{ text: answer ?? part.fallback ?? part.unknown, dynamic: answer === null, glob: false }]);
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
    const write: Writer = (value, from) => {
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
    let fed = false;
    let token: string | undefined;
    while (!name.dynamic && Object.hasOwn(wrappers, program)) {
      const takesValue = wrappers[program]!;
      let at = 0;
      fed ||= program === "xargs";
      while (at < args.length && (args[at]!.text.startsWith("-") || assignment.test(args[at]!.text))) {
        const flag = args[at]!.text;
        if (program === "env" && /^(-[iv0]*S|--s)/.test(flag)) {
          throw new Error("`env -S` splits a string into a command, which the hook does not read.");
        }
        if (program === "xargs") {
          const replace = /^(?:-I|-i|--replace=?)(.*)$/s.exec(flag);
          if (replace) token = replace[1] || (flag === "-I" ? args[at + 1]?.text : "{}");
        }
        const chdir = chdirs[program]?.exec(flag);
        if (chdir) {
          const stuck = chdir[1] || chdir[2];
          state = moved(state, stuck ? { ...args[at]!, text: stuck } : args[at + 1]);
          at += stuck ? 1 : 2;
          continue;
        }
        const set = assignment.exec(flag);
        if (set) assigned.set(set[1]!, { ...args[at]!, text: flag.slice(set[0].length) });
        at += takesValue.includes(flag) ? 2 : 1;
      }
      if (program === "timeout") at++;
      if (program === "flock") {
        const lock = args[at++];
        if (lock) write(lock); // Made if it is not there.
        if (/^(-c|--command)$/.test(args[at]?.text ?? "")) {
          walk(read(args[at + 1]?.text ?? ""), copy(state), depth + 1);
          return undefined;
        }
      }
      if (!args[at]) {
        if (fed && program !== "xargs") creates(`xargs ${program}`);
        return undefined;
      }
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
      (!local && !name.dynamic &&
      (harmless.has(program) ||
        program === "eval" ||
        (program === "sed" && !flags.some((f) => /^(--in-place|-[a-zA-Z]*[iI])/.test(f))) ||
        (program === "find" && !flags.some((f) => /^-(exec|execdir|ok|okdir)$/.test(f))) ||
        (program === "gh" && !flags.some((f) => f === "checkout" || f === "clone" || f === "download")) ||
        // A shell given its commands as text is judged by those commands.
        (shells.has(program) &&
          (flags.some((f) => /^-[a-z]*c[a-z]*$/.test(f)) || (input.length > 0 && flags.every((f) => f.startsWith("-")))))));
    if (!known && !(name.dynamic && args.some((a) => a.text === "commit" || a.text === "push"))) creates(name.text);
    if (fed && !readers.has(program)) creates(`xargs ${name.text}`);

    if (token && name.text.includes(token)) {
      // The program itself comes from the input.
      for (const dir of folders(state)) publish(dir, env, "xargs …", [null]);
    } else if (name.dynamic) {
      // `"$GIT" commit`: the program is unknown, so treat it as Git.
      const push = args.findIndex((a) => a.text === "push");
      if (push >= 0 || args.some((a) => a.text === "commit")) {
        const sent = push < 0 ? [] : refsSent(args.slice(push + 1), fed);
        for (const dir of folders(state)) publish(dir, env, `${name.text} …`, sent);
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
        const out = /^(?:--o(?:u(?:t(?:p(?:ut?)?)?)?)?(?:=(.*))?|-[a-zA-Z]*?o(.*))$/s.exec(flags[at]!);
        if (!out) continue;
        const attached = out[1] ?? out[2];
        const target = attached ? { ...args[at]!, text: attached } : args[++at];
        if (target) write(target);
      }
    } else if (program === "uniq") {
      const files: Value[] = [];
      for (let at = 0; at < args.length; at++) {
        if (/^(-[cdDiuz]*[fsw]|--(skip-fields|skip-chars|check-chars))$/.test(flags[at]!)) at++;
        else if (flags[at] === "-" || !flags[at]!.startsWith("-")) files.push(args[at]!);
      }
      if (files[1] && files[1].text !== "-") write(files[1]);
    } else if (program === "find") {
      for (let at = 0; at < args.length; at++) {
        if (!/^-(fprint0?|fprintf|fls)$/.test(flags[at]!)) continue;
        const target = args[++at];
        if (target && !target.text.startsWith("/dev/")) write(target);
      }
    } else if (program === "sed") {
      const { files, unread } = sedOutputs(flags);
      if (unread) creates("sed");
      const unknown = args.some((a) => a.dynamic);
      for (const file of files) {
        if (!file.startsWith("/dev/")) write({ text: file, dynamic: unknown && file.includes("$"), glob: false });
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
    } else if (program === "apply_patch" || program === "applypatch") {
      found.patches.push(...input, ...flags);
    } else if (program === "gh") {
      // `-R owner/repo` may stand before or between the words.
      const said = flags.filter((f, at) => !f.startsWith("-") && !/^(-R|--repo)$/.test(flags[at - 1] ?? ""));
      if (said[0] === "pr" && (said[1] === "create" || said[1] === "new")) {
        for (const dir of folders(state)) publish(dir, env, "gh pr create", ["HEAD"]);
      }
    } else if (program === "git") {
      git(args, state, env, new Map(), depth, { write, fed, token });
    }
    return undefined;
  }

  function publish(dir: string | null, env: Record<string, string>, named: string, sent: Sent): void {
    const unknown = Object.values(env).includes("");
    found.publishes.push({ named, dir: unknown ? null : dir, env, after: unsafe, sent });
  }

  /** The state of a command run in another folder, which the shell itself does not move to. */
  function moved(state: State, to: Value | undefined): State {
    const from = (base: string | null) => folder({ ...state, cwd: base }, to);
    const next = { ...copy(state), cwd: from(state.cwd), also: new Set([...state.also].map(from)) };
    for (const dir of folders(next)) if (dir && existsSync(dir)) found.dirs.push(dir);
    return next;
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
    call: Call,
  ): void {
    for (const base of folders(state)) gitIn(base, args, state, env, aliases, depth, call);
  }

  function gitIn(
    start: string | null,
    args: Value[],
    state: State,
    env: Record<string, string>,
    aliases: Map<string, string>,
    depth: number,
    call: Call,
  ): void {
    const { write, fed, token } = call;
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
      } else if (flag === "--namespace" || flag === "--config-env" || flag === "--super-prefix" || flag === "--attr-source") {
        if (attached === undefined) at++;
      }
    }
    const sub = args[at];
    // Under `xargs` a subcommand that is missing, or replaced, comes from the input.
    if (fed && (!sub || (token !== undefined && sub.text.includes(token)))) return publish(dir, env, "xargs git", [null]);
    if (!sub) return;
    if (sub.dynamic) return publish(dir, env, `git ${sub.text}`, [null]);
    const rest = args.slice(at + 1);
    if (fed && !fedGit.has(sub.text)) creates(`xargs git ${sub.text}`);
    for (let k = 0; k < rest.length && rest[k]!.text !== "--"; k++) {
      const flag = rest[k]!.text;
      const out = writingGit.has(sub.text) ? output.exec(flag) : null;
      const file = sub.text === "config" ? /^(?:-f|--file(?:=(.*))?)$/s.exec(flag) : null;
      const match = out ?? file;
      if (!match) continue;
      const target = match[1] ? { ...rest[k]!, text: match[1] } : rest[++k];
      if (target) write(target, dir);
    }
    const subtree = sub.text === "subtree" && rest.some((a) => a.text === "push");
    if (sub.text === "commit" || sub.text === "push" || subtree) {
      const sent = subtree ? ["HEAD"] : sub.text === "push" ? refsSent(rest, fed) : [];
      return publish(dir, env, named === "the folder" ? `git ${sub.text}` : named, sent);
    }
    if (gitMakes(sub.text, rest, { ...state, cwd: dir })) return;
    if (!/^[\w.-]+$/.test(sub.text) || depth > 5) return creates(`git ${sub.text}`);
    const known = aliases.get(sub.text) ?? (dir && existsSync(dir) ? ask.alias(dir, env, sub.text) : null);
    if (!known) return creates(`git ${sub.text}`);
    const next = { ...copy(state), cwd: dir, also: new Set<string | null>(), stack: [] };
    if (known.startsWith("!")) walk(read(`${known.slice(1)} ${rest.map((a) => a.text).join(" ")}`), next, depth + 1);
    else {
      const words = read(known).flatMap((c) => (typeof c === "string" ? [] : c.words.flatMap((w) => expand(w, next))));
      git([...words, ...rest], next, env, aliases, depth + 1, call);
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
  function download(program: string, args: Value[], write: Writer, state: State): void {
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
