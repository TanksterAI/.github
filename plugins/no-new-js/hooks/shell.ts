// Reads enough of a shell command to say what it may write and where. It is not
// a shell: it splits the text into simple commands, keeps quoting, and follows
// `$(…)`, backticks and `<(…)` into the commands inside them.

/** `name` is a variable to look up; `unknown` is a value only the shell can know. */
export type Part = { text: string; quoted: boolean } | { name: string } | { unknown: string; source?: string };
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

/** Reads `source` into commands. Throws on a quote or bracket left open. */
export function read(text: string): Item[] {
  let source = text;
  const items: Item[] = [];
  let i = 0;

  function fail(what: string): never {
    throw new Error(`The command leaves ${what} open.`);
  }

  /** The text up to the unescaped `end`, leaving `i` after it. */
  function until(end: string, what: string): string {
    let out = "";
    while (i < source.length) {
      if (source[i] === "\\") out += source.slice(i, (i += 2));
      else if (source[i] === end) {
        i++;
        return out;
      } else out += source[i++];
    }
    return fail(what);
  }

  /** Skips a bracketed stretch whose opening bracket is already read. */
  function skip(open: string, close: string): void {
    for (let depth = 1; depth > 0; i++) {
      if (i >= source.length) fail(`a ${open}`);
      if (source[i] === open) depth++;
      else if (source[i] === close) depth--;
    }
  }

  /** After a `$`: a variable, a substitution, or a plain dollar sign. */
  function dollar(word: Word, quoted: boolean): void {
    const rest = source.slice(i);
    const variable = /^(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/.exec(rest);
    if (variable) {
      i += variable[0].length;
      word.push({ name: variable[1] ?? variable[2]! });
    } else if (rest.startsWith("((")) {
      i++;
      skip("(", ")");
      word.push({ unknown: "$((…))" });
    } else if (rest.startsWith("(")) {
      const start = ++i;
      items.push("open");
      list(")");
      items.push("close");
      word.push({ unknown: "$(…)", source: source.slice(start, i - 1) });
    } else if (rest.startsWith("{")) {
      i++;
      skip("{", "}");
      word.push({ unknown: "${…}" });
    } else if (/^[0-9@*#?$!-]/.test(rest)) {
      i++;
      word.push({ unknown: `$${rest[0]}` });
    } else if (!quoted && rest.startsWith("'")) {
      i++;
      word.push({ text: until("'", "a quote").replace(/\\(.)/g, "$1"), quoted: true });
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

    const endWord = () => {
      if (!started) return;
      const plain = word.map((p) => ("text" in p ? p.text : "")).join("");
      if (redirect === "write") command.writes.push(word);
      else if (redirect === "string") command.input.push(plain);
      else if (redirect === "heredoc" || redirect === "heredoc-tabs") {
        const quoted = word.some((p) => "text" in p && p.quoted);
        heredocs.push({ delimiter: plain, tabs: redirect === "heredoc-tabs", quoted, command });
      } else if (redirect !== "read") command.words.push(word);
      redirect = undefined;
      word = [];
      started = false;
    };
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
        add(until("'", "a quote"), true);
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
        items.push("open");
        list(")");
        items.push("close");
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
      } else if (/^(&&|\|\||\|&|;;|;|\||&)/.test(rest)) {
        const op = /^(&&|\|\||\|&|;;|;|\||&)/.exec(rest)![0];
        i += op.length;
        endCommand(op === "|&" ? "|" : op === ";;" ? ";" : op);
      } else if (c === "(") {
        i++;
        if (started && word.some((p) => "text" in p && p.text.endsWith("="))) {
          skip("(", ")"); // An array.
        } else if (!started && !command.words.length && source[i] === "(") {
          skip("(", ")"); // Arithmetic.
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
        endCommand(";");
        if (depth > 0) {
          depth--;
          items.push("close");
        } else if (end === ")") return;
        // Otherwise the `)` of a `case` pattern.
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
