// Which files a `sed` script writes. It reads the script command by command, and
// says so when it cannot, so that the caller does not have to guess.

export type Outputs = { files: string[]; unread: boolean };

export function sedOutputs(args: string[]): Outputs {
  const scripts: string[] = [];
  const operands: string[] = [];
  let unread = false;
  for (let at = 0; at < args.length; at++) {
    const a = args[at]!;
    const expression = /^(?:-[nErsuz]*e(.*)|--e[a-z]*(?:=(.*))?)$/s.exec(a);
    if (expression) scripts.push(expression[1] || expression[2] || (args[++at] ?? ""));
    else if (/^(-[nErsuz]*f|--fi)/.test(a)) unread = true; // A script in a file.
    else if (/^(-[nErsuz]*l|--line-length)$/.test(a)) at++;
    else if (/^-[nErsuz]*[iI]$/.test(a) && args[at + 1] === "") at++; // BSD's empty backup suffix.
    else if (!a.startsWith("-")) operands.push(a);
  }
  if (scripts.length === 0 && !unread) scripts.push(operands[0] ?? "");
  const found = read(scripts.join("\n"));
  return { files: found.files, unread: unread || found.unread };
}

function read(script: string): Outputs {
  const files: string[] = [];
  let at = 0;
  /** Matches a sticky expression here, and moves past it. */
  const take = (expression: RegExp): string | null => {
    expression.lastIndex = at;
    const match = expression.exec(script);
    if (match) at = expression.lastIndex;
    return match?.[0] ?? null;
  };
  const line = () => take(/[^\n]*/y)!;
  /**
   * Moves past the next unescaped `end` on this line. In a regular expression,
   * `end` inside `[…]` is one of the characters matched.
   */
  const past = (end: string, expression = true): boolean => {
    while (at < script.length && script[at] !== "\n") {
      if (script[at] === "\\") at += 2;
      else if (expression && end !== "[" && take(/\[\^?\]?(\[[:.=].*?[:.=]\]|[^\]\n])*\]/y) !== null) continue;
      else if (script[at++] === end) return true;
    }
    return false;
  };
  const address = (): void => {
    if (take(/\d+(~\d+)?|\$|[+~]\d+/y) !== null) return;
    const custom = script[at] === "\\";
    if (!custom && script[at] !== "/") return;
    at += custom ? 1 : 0;
    past(script[at++] ?? "/");
    take(/[IM]*/y);
  };
  const unread = () => ({ files, unread: true });

  while (at < script.length) {
    take(/[\s;{}]*/y);
    if (at >= script.length) break;
    address();
    if (take(/[ \t]*,[ \t]*/y) !== null) address();
    take(/[ \t!]*/y);
    const command = script[at++] ?? "";
    if (command === "{" || command === "}") continue;
    if (command === "s" || command === "y") {
      const delimiter = script[at++] ?? "\n";
      if (delimiter === "\n" || delimiter === "\\" || !past(delimiter, command === "s") || !past(delimiter, false)) {
        return unread();
      }
      if (command === "s") take(/[gpimMI0-9]*/y);
      if (command === "s" && script[at] === "w") {
        at++;
        files.push(line().trim());
      } else if (take(/[ \t\r]*(?=$|[;\n}#])/y) === null) return unread(); // The `e` flag runs a program.
    } else if (command === "w" || command === "W") files.push(line().trim());
    else if (command === "r" || command === "R" || command === "#") line();
    else if (command === "a" || command === "i" || command === "c") {
      // Text runs on while its line ends in an odd number of backslashes.
      while (/(?<!\\)\\(\\\\)*$/.test(line()) && at < script.length) at++;
    } else if (/^[btTv:]$/.test(command)) take(/[^;\n}]*/y);
    else if (/^[qQlL]$/.test(command)) take(/[ \t]*\d*/y);
    else if (!/^[dDgGhHnNpPxzF=]$/.test(command)) return unread(); // `e` runs a program.
  }
  return { files, unread: false };
}
