// Reads enough of a shell command to say what it may write and where. It is not
// a shell: it splits the text into simple commands, keeps quoting, and follows
// `$(…)`, backticks and `<(…)` into the commands inside them.

/**
 * `name` is a variable to look up; `unknown` is a value only the shell can know.
 * `fallback` is the text `${x:-…}` and its relatives may put in its place.
 */
export type Part = { text: string; quoted: boolean } | { name: string } | { unknown: string; source?: string; fallback?: string };
export type Word = Part[];
export type Command = {
  words: Word[];
  /** Files opened for writing by `>` and its relatives. */
  writes: Word[];
  /** Here-documents and here-strings: standard input written into the command. */
  input: string[];
  /** The operator before this command: `&&`, `||`, `|`, `&`, `;`, a newline as `;`. */
  join: string;
};
/** `open` and `close` mark a subshell, whose folder and variables do not last. */
export type Item = Command | "open" | "close";

/** Words a command may follow, so a `case` or `esac` after them is the shell's own. */
const leading = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "{", "}", "time", "coproc", "function"]);
const escapes: Record<string, string> = {
  a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v",
  "\\": "\\", "'": "'", '"': '"', "?": "?",
};

/** The text a `${x:-word}` expansion may give, from what stands between its braces. */
function fallbackOf(inside: string): string | undefined {
  const word = /^(?:[A-Za-z_]\w*|\d+|[@*])(?:\[[^\]]*\])?:?[-=+]([\s\S]*)$/.exec(inside)?.[1];
  if (word === undefined) return undefined;
  const plain = word.replace(/["']/g, "");
  return /^\$\{[\s\S]*\}$/.test(plain) ? (fallbackOf(plain.slice(2, -1)) ?? plain) : plain.replace(/\$\{[^{}]*?:?[-=+]([^{}]*)\}/g, "$1");
}

/** The body of `$'…'` as the shell decodes it. A NUL ends it. */
function ansi(body: string): string {
  const token = /\\(?:x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{1,4})|U([0-9a-fA-F]{1,8})|([0-7]{1,3})|c([\s\S])|([\s\S]))|([\s\S])/g;
  let out = "";
  for (const [, x, u, big, octal, control, other, plain] of body.matchAll(token)) {
    const hex = x ?? u ?? big;
    let char = plain ?? "";
    if (hex !== undefined) char = String.fromCodePoint(Math.min(parseInt(hex, 16), 0x10ffff));
    else if (octal !== undefined) char = String.fromCharCode(parseInt(octal, 8) & 0xff);
    else if (control !== undefined) char = String.fromCharCode(control === "?" ? 0x7f : control.charCodeAt(0) & 0x1f);
    else if (other !== undefined) char = Object.hasOwn(escapes, other) ? escapes[other]! : `\\${other}`;
    if (char === "\0") break;
    out += char;
  }
  return out;
}

/** Reads `source` into commands. Throws on a quote or bracket left open. */
export function read(text: string): Item[] {
  let source = text;
  const items: Item[] = [];
  let i = 0;

  function fail(what: string): never {
    throw new Error(`The command leaves ${what} open.`);
  }

  /**
   * The text up to `end`, leaving `i` after it. Inside `'…'` a backslash is
   * itself; elsewhere it escapes the next character.
   */
  function until(end: string, what: string, escaped = true): string {
    let out = "";
    while (i < source.length) {
      if (escaped && source[i] === "\\") out += source.slice(i, (i += 2));
      else if (source[i] === end) {
        i++;
        return out;
      } else out += source[i++];
    }
    return fail(what);
  }

  /** Reads the commands of a `$(…)` or `<(…)` whose bracket is already read. */
  function substitution(): void {
    items.push("open");
    list(")");
    items.push("close");
  }

  /**
   * A bracketed stretch that is not itself commands (`${…}`, arithmetic, an
   * array), its opening bracket already read. The shell still runs the
   * substitutions inside it, so they are read. When `quoted`, `'` and `<(` mean
   * nothing.
   */
  function nested(open: string, close: string, { quoted = false, comments = false } = {}): void {
    for (let depth = 1; depth > 0; ) {
      const c = source[i] ?? fail(`a ${open}`);
      i++;
      if (c === "\\") i++;
      else if (c === "'" && !quoted) until("'", "a quote", false);
      else if (c === '"') double([]);
      else if (c === "`") backticks([]);
      else if (c === "$") dollar([], quoted);
      else if (!quoted && (c === "<" || c === ">") && source[i] === "(") {
        i++;
        substitution();
      } else if (comments && c === "#" && /[\s(]/.test(source[i - 2] ?? "")) {
        while (i < source.length && source[i] !== "\n") i++;
      } else if (c === open) depth++;
      else if (c === close) depth--;
    }
  }

  /** Whether the `((` ending before `from` closes with `))`, so is not two subshells. */
  function arithmetic(from: number): boolean {
    for (let at = from, depth = 1; at < source.length; at++) {
      const c = source[at]!;
      if (c === "\\") at++;
      else if (c === "'" || c === '"' || c === "`") {
        at = source.indexOf(c, at + 1);
        if (at < 0) return false;
      } else if (c === "(") depth++;
      else if (c === ")" && --depth === 0) return source[at + 1] === ")";
    }
    return false;
  }

  /** Arithmetic, from the second bracket of its `((` to the end of its `))`. */
  function sum(): void {
    nested("(", ")", { quoted: true });
    if (source[i++] !== ")") fail("a ((");
  }

  /** After a `$`: a variable, a substitution, or a plain dollar sign. */
  function dollar(word: Word, quoted: boolean): void {
    const rest = source.slice(i);
    const variable = /^(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/.exec(rest);
    if (variable) {
      i += variable[0].length;
      word.push({ name: variable[1] ?? variable[2]! });
    } else if (rest.startsWith("((") && arithmetic(i + 2)) {
      i += 2;
      sum();
      word.push({ unknown: "$((…))" });
    } else if (rest.startsWith("(")) {
      const start = ++i;
      substitution();
      word.push({ unknown: "$(…)", source: source.slice(start, i - 1) });
    } else if (rest.startsWith("{")) {
      // Bash 5.3 runs `${ …; }` and `${| …; }` as commands.
      if (/^\{[\s|]/.test(rest)) throw new Error("The command has a `${ …; }` substitution, which the hook does not read.");
      const start = ++i;
      nested("{", "}", { quoted });
      const fallback = fallbackOf(source.slice(start, i - 1));
      word.push(fallback === undefined ? { unknown: "${…}" } : { unknown: "${…}", fallback });
    } else if (/^[0-9@*#?$!-]/.test(rest)) {
      i++;
      word.push({ unknown: `$${rest[0]}` });
    } else if (!quoted && rest.startsWith("'")) {
      i++;
      word.push({ text: ansi(until("'", "a quote")), quoted: true });
    } else if (!quoted && rest.startsWith('"')) {
      i++;
      double(word);
    } else word.push({ text: "$", quoted });
  }

  function backticks(word: Word): void {
    const inner = until("`", "a backtick");
    items.push("open", ...read(inner.replace(/\\([`\\$])/g, "$1")), "close");
    word.push({ unknown: "`…`", source: inner });
  }

  /** A quoted stretch up to `end`; a here-document body has no `end`. */
  function double(word: Word, end: string | null = '"'): void {
    let text = "";
    const flush = () => {
      word.push({ text, quoted: true });
      text = "";
    };
    while (i < source.length) {
      const c = source[i++]!;
      if (c === end) return flush();
      if (c === "\\" && /[$`"\\\n]/.test(source[i] ?? "")) {
        const next = source[i++]!;
        if (next !== "\n") text += next;
      } else if (c === "$" || c === "`") {
        flush();
        if (c === "$") dollar(word, true);
        else backticks(word);
      } else text += c;
    }
    if (end === null) return flush();
    fail("a quote");
  }

  /** Runs `$(…)` and backticks in the body of an unquoted here-document. */
  function expandBody(body: string): void {
    const outer = [source, i] as const;
    [source, i] = [body, 0];
    double([], null);
    [source, i] = outer;
  }

  /** Commands up to `end` (the `)` of a substitution) or the end of the text. */
  function list(end?: string): void {
    let command: Command = { words: [], writes: [], input: [], join: ";" };
    let word: Word = [];
    let started = false;
    let redirect: "write" | "read" | "string" | "heredoc" | "heredoc-tabs" | undefined;
    const heredocs: { delimiter: string; tabs: boolean; quoted: boolean; command: Command }[] = [];
    let depth = 0;
    /**
     * Each open `case`: the bracket depth it began at, and what comes next: its
     * subject, `in`, a pattern (perhaps opened by `(`) or an arm's commands.
     */
    const cases: { depth: number; at: "subject" | "in" | "pattern" | "body"; paren: boolean }[] = [];
    const pattern = () => {
      const open = cases.at(-1);
      return open?.depth === depth && open.at === "pattern" ? open : undefined;
    };
    const bare = (w: Word) => (w.every((p) => "text" in p && !p.quoted) ? w.map((p) => ("text" in p ? p.text : "")).join("") : "");

    /** Drops the words of a pattern, which are matched and never run. */
    const discard = () => {
      command.words = [];
      command.join = ";";
    };
    const endWord = () => {
      if (!started) return;
      const plain = word.map((p) => ("text" in p ? p.text : "")).join("");
      if (redirect === "write") command.writes.push(word);
      else if (redirect === "string") command.input.push(plain);
      else if (redirect === "heredoc" || redirect === "heredoc-tabs") {
        const quoted = word.some((p) => "text" in p && p.quoted);
        heredocs.push({ delimiter: plain, tabs: redirect === "heredoc-tabs", quoted, command });
      } else if (redirect !== "read") {
        const keyword = bare(word);
        const open = cases.at(-1);
        const arm = pattern();
        const first = command.words.every((w) => leading.has(bare(w)));
        if (arm) {
          // In pattern position only a bare `esac`, with no `(` before it, ends the `case`.
          if (keyword === "esac" && !arm.paren && command.words.length === 0) cases.pop();
        } else if (keyword === "case" && first) cases.push({ depth, at: "subject", paren: false });
        else if (keyword === "esac" && first) cases.pop();
        else if (open?.at === "subject") open.at = "in";
        else if (open?.at === "in" && keyword === "in") {
          open.at = "pattern";
          ends = true;
        }
        command.words.push(word);
      }
      redirect = undefined;
      word = [];
      started = false;
      // `case x in` is complete: what follows are patterns.
      if (ends) {
        ends = false;
        if (command.words.length === 1) discard(); // An `in` on its own line runs nothing.
        endCommand(";");
      }
    };
    let ends = false;
    const endCommand = (join: string) => {
      endWord();
      if (command.words.length || command.writes.length || command.input.length) {
        items.push(command);
        command = { words: [], writes: [], input: [], join };
      } else if (join !== ";") command.join = join;
    };
    const add = (text: string, quoted = false) => {
      word.push({ text, quoted });
      started = true;
    };
    /** Inside `[[ … ]]`, `<`, `>` and brackets compare; they do not redirect. */
    const testing = () => {
      const texts = command.words.map((w) => w.map((p) => ("text" in p ? p.text : "")).join(""));
      return texts.includes("[[") && !texts.includes("]]");
    };

    while (i < source.length) {
      const c = source[i]!;
      const rest = source.slice(i);
      if (c === " " || c === "\t" || c === "\r") {
        endWord();
        i++;
      } else if (rest.startsWith("\\\n")) {
        i += 2;
      } else if (c === "\\") {
        add(source[i + 1] ?? "", true);
        i += 2;
      } else if (c === "'") {
        i++;
        add(until("'", "a quote", false), true);
      } else if (c === '"') {
        i++;
        started = true;
        double(word);
      } else if (c === "`") {
        i++;
        started = true;
        backticks(word);
      } else if (c === "$") {
        i++;
        started = true;
        dollar(word, false);
      } else if (c === "#" && !started) {
        while (i < source.length && source[i] !== "\n") i++;
      } else if (c === "\n") {
        i++;
        endWord();
        for (const doc of heredocs.splice(0)) {
          const body: string[] = [];
          while (i < source.length) {
            const stop = source.indexOf("\n", i);
            const line = source.slice(i, stop < 0 ? source.length : stop);
            i = stop < 0 ? source.length : stop + 1;
            if ((doc.tabs ? line.replace(/^\t+/, "") : line) === doc.delimiter) break;
            body.push(line);
          }
          doc.command.input.push(body.join("\n"));
          if (!doc.quoted) expandBody(body.join("\n"));
        }
        endCommand(command.words.length ? ";" : command.join);
      } else if (testing() && /^[<>()&|]/.test(c)) {
        add(c);
        i++;
      } else if (/^(<|>)\(/.test(rest)) {
        i += 2;
        substitution();
        word.push({ unknown: "<(…)" });
        started = true;
      } else if (/^(&>>?|>>|>\||>&|<<<|<<-|<<|<>|<&|>|<)/.test(rest)) {
        const op = /^(&>>?|>>|>\||>&|<<<|<<-|<<|<>|<&|>|<)/.exec(rest)![0];
        // A number stuck to the operator is a file descriptor, not a word.
        if (word.every((p) => "text" in p && !p.quoted && /^\d+$/.test(p.text))) {
          word = [];
          started = false;
        }
        endWord();
        i += op.length;
        const descriptor = op === ">&" && /^[ \t]*(\d+|-)(?![^\s;&|<>()])/.exec(source.slice(i));
        if (descriptor) i += descriptor[0].length;
        else if (op === "<<<") redirect = "string";
        else if (op === "<<") redirect = "heredoc";
        else if (op === "<<-") redirect = "heredoc-tabs";
        else redirect = op === "<" || op === "<&" ? "read" : "write";
      } else if (/^(;;&|;;|;&)/.test(rest) && cases.at(-1)?.depth === depth && (endWord(), cases.at(-1)?.at === "body")) {
        i += /^(;;&|;;|;&)/.exec(rest)![0].length;
        endCommand(";");
        Object.assign(cases.at(-1)!, { at: "pattern", paren: false });
      } else if (c === "|" && source[i + 1] !== "|" && pattern()) {
        i++;
        endWord();
        discard();
      } else if (/^(&&|\|\||\|&|;;|;|\||&)/.test(rest)) {
        const op = /^(&&|\|\||\|&|;;|;|\||&)/.exec(rest)![0];
        i += op.length;
        endCommand(op === "|&" ? "|" : op === ";;" ? ";" : op);
      } else if (c === "(" && !started && !command.words.length && pattern()?.paren === false) {
        i++;
        pattern()!.paren = true;
      } else if (c === "(") {
        i++;
        if (started && word.some((p) => "text" in p && p.text.endsWith("="))) {
          nested("(", ")", { comments: true }); // An array.
        } else if (!started && command.words.every((w) => leading.has(bare(w)) || bare(w) === "for") && source[i] === "(" && arithmetic(i + 1)) {
          i++;
          sum();
        } else if (/^\s*\)/.test(source.slice(i))) {
          i = source.indexOf(")", i) + 1; // A function's `()`.
          endWord();
          command.words.unshift([{ text: "function", quoted: false }]);
          endCommand(";");
        } else {
          endCommand(";");
          depth++;
          items.push("open");
        }
      } else if (c === ")") {
        i++;
        endWord();
        const arm = pattern();
        if (arm) {
          discard();
          arm.at = "body";
          continue;
        }
        endCommand(";");
        if (cases.at(-1)?.depth === depth) continue; // The `)` of an extended pattern.
        if (depth > 0) {
          depth--;
          items.push("close");
        } else if (end === ")") return;
      } else {
        add(c);
        i++;
      }
    }
    endCommand(";");
    if (end) fail("a bracket");
  }

  list();
  return items;
}
