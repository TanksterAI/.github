// Adds the standard's entry to a hook config the repository already has, by inserting text: everything of
// theirs stays byte for byte. A file that cannot be read, or has no safe place for the entry, is left alone.
// The one thing ever replaced is an entry the sync itself added, byte for byte as the lock remembers it.
import { createHash } from "node:crypto";

// What tells a hook that runs the guard from any other.
const GUARD_SCRIPT = "write-guard.ts";

class Unsafe extends Error {}

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const canonical = (v) => (Array.isArray(v) ? v.map(canonical) : isObj(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical(v[k])])) : v);
const same = (a, b) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));

/** The standard's one entry in a config (the only item of its only list) and the keys that lead to the list. */
export function entryOf(doc, path = []) {
  if (Array.isArray(doc)) return { path, value: doc[0] };
  return isObj(doc) ? Object.entries(doc).map(([k, v]) => entryOf(v, [...path, k])).find(Boolean) : undefined;
}

/** What the lock remembers of the entry, however a later edit of the file lays it out. */
export const entryHash = (value) => createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");

/** Where each value of a text that is already known to be JSON starts and ends. */
function spans(text) {
  let at = 0;
  const skip = (pattern) => {
    pattern.lastIndex = at;
    const [found] = pattern.exec(text);
    at += found.length;
    return found;
  };
  const space = () => skip(/\s*/y);
  const value = () => {
    space();
    const node = { start: at };
    if (text[at] === "{" || text[at] === "[") {
      const close = text[at] === "{" ? "}" : "]";
      node.kind = close === "}" ? "object" : "array";
      node.items = [];
      at++;
      for (space(); text[at] !== close; space()) {
        if (text[at] === ",") at++;
        let key;
        if (close === "}") {
          space();
          key = JSON.parse(skip(/"(?:[^"\\]|\\.)*"/y));
          // Which of two the agent reads is its own affair, so neither can be added to safely.
          if (node.items.some((i) => i.key === key)) throw new Unsafe(`it has the key ${JSON.stringify(key)} twice`);
          space();
          at++;
        }
        node.items.push({ ...value(), key });
      }
      at++;
    } else {
      node.kind = "scalar";
      skip(/"(?:[^"\\]|\\.)*"|[^\s,\]}]+/y);
    }
    node.end = at;
    node.value = JSON.parse(text.slice(node.start, at));
    return node;
  };
  return value();
}

const indentAt = (text, pos) => /^[ \t]*/.exec(text.slice(text.lastIndexOf("\n", pos - 1) + 1))[0];

/** `value` as the file would write it at `indent`: its own line ends and indent unit, or one line if it has none. */
function render(text, value, indent) {
  if (!text.trim().includes("\n")) return JSON.stringify(value);
  const unit = /\n([ \t]+)/.exec(text)?.[1] ?? "  ";
  return JSON.stringify(value, null, unit).replace(/\n/g, `${text.includes("\r\n") ? "\r\n" : "\n"}${indent}`);
}

/** The text with `value` added as the last member of an object (`key`) or the last item of a list. */
function append(text, node, key, value) {
  const lines = text.trim().includes("\n");
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const unit = /\n([ \t]+)/.exec(text)?.[1] ?? "  ";
  const outer = indentAt(text, node.start);
  const last = node.items.at(-1);
  const indent = last && text.slice(node.start, last.start).includes("\n") ? indentAt(text, last.start) : outer + unit;
  const body = `${key === undefined ? "" : `${JSON.stringify(key)}: `}${render(text, value, indent)}`;
  if (last) return `${text.slice(0, last.end)},${lines ? eol + indent : " "}${body}${text.slice(last.end)}`;
  const inside = lines ? `${eol}${indent}${body}${eol}${outer}` : body;
  return `${text.slice(0, node.start + 1)}${inside}${text.slice(node.end - 1)}`;
}

/** The first thing `want` has that the file lacks, added; null when nothing is left to add. */
function addMissing(text, node, want, where) {
  const name = where.length ? where.join(".") : "the top level";
  if (Array.isArray(want)) {
    if (node.kind !== "array") throw new Unsafe(`${name} is not a list`);
    return node.items.some((i) => same(i.value, want[0])) ? null : append(text, node, undefined, want[0]);
  }
  if (!isObj(want)) {
    if (node.value !== want) throw new Unsafe(`${name} is ${JSON.stringify(node.value)}, not ${JSON.stringify(want)}`);
    return null;
  }
  if (node.kind !== "object") throw new Unsafe(`${name} is not an object`);
  for (const [key, value] of Object.entries(want)) {
    const member = node.items.find((i) => i.key === key);
    const next = member ? addMissing(text, member, value, [...where, key]) : append(text, node, key, value);
    if (next !== null) return next;
  }
  return null;
}

const nodeAt = (node, path) => path.reduce((n, key) => n?.items?.find((i) => i.key === key), node);

/** The text with the entry an earlier sync added brought up to the standard's, or as it was. */
function replaceOurs(text, tree, ours, previous) {
  const list = nodeAt(tree, ours.path);
  if (list?.kind !== "array" || list.items.some((i) => same(i.value, ours.value))) return text;
  const old = list.items.filter((i) => entryHash(i.value) === previous);
  if (old.length === 1) return `${text.slice(0, old[0].start)}${render(text, ours.value, indentAt(text, old[0].start))}${text.slice(old[0].end)}`;
  return text;
}

/**
 * What to do with a repository's own config: { state: "ok" } when the standard's entry is in it,
 * "merge-pending" or "merge-outdated" with the bytes to write, or "blocked" with why. `previous` is the
 * entry hash the lock holds for this file.
 * @returns {{ state: string, detail?: string, data?: Buffer }}
 */
export function mergeConfig(cur, standard, previous) {
  const blocked = (why) => ({ state: "blocked", detail: `not written: ${why}; add the standard's hook by hand, or fix the file and run the sync again` });
  const want = JSON.parse(standard.toString("utf8"));
  const ours = entryOf(want);
  const bom = cur.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) ? "\uFEFF" : "";
  let text = cur.toString("utf8").slice(bom.length);
  try {
    if (!Buffer.from(bom + text).equals(cur)) throw new Unsafe("it is not UTF-8");
    let theirs;
    try {
      theirs = JSON.parse(text);
    } catch {
      throw new Unsafe("it is not plain JSON (a comment or a trailing comma is enough)");
    }
    const tree = spans(text);
    const updated = replaceOurs(text, tree, ours, previous);
    const replaced = updated !== text;
    const has = nodeAt(spans(updated), ours.path)?.items?.some((i) => same(i.value, ours.value));
    // An edited copy of the entry would run beside a second one, and an edit is never undone.
    if (!has && JSON.stringify(theirs).includes(GUARD_SCRIPT)) throw new Unsafe(`it already runs ${GUARD_SCRIPT} from a hook that is not the standard's`);
    text = updated;
    let added = false;
    for (let next = addMissing(text, spans(text), want, []); next !== null; next = addMissing(text, spans(text), want, [])) {
      text = next;
      added = true;
    }
    if (!replaced && !added) return { state: "ok" };
    const detail = replaced ? "the entry the sync added is brought up to the standard's; nothing else changes" : "the standard's entry is added beside what the file holds; nothing is removed";
    return { state: replaced ? "merge-outdated" : "merge-pending", detail, data: Buffer.from(bom + text, "utf8") };
  } catch (e) {
    if (e instanceof Unsafe) return blocked(e.message);
    if (e instanceof RangeError) return blocked("it is nested too deeply to read");
    throw e;
  }
}
