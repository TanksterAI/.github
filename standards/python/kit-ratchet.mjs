#!/usr/bin/env node
// A looser Python kit is refused where it is written. Every other repository takes a kit sync as it comes (`withKit`
// in check.mjs), so this is the only place a loosening meets anyone. It runs in this repository alone and is not synced.
//
// Usage: node standards/python/kit-ratchet.mjs <base-ref>
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loosened, parseSettings, toolSettings } from "../check/check.mjs";

const KIT = "standards/python";
const RECORD = `${KIT}/loosenings.json`;
// What reaches a repository: the name each file has there, and the kit files that make it. `pyproject` and `ruff.toml`
// are the two layouts a new one starts from. `synced` is what a sync brings to one that has the kit already: it never
// sees the seed again, but for the tables the sync carries over.
const LAYOUTS = {
  pyproject: {
    "pyproject.toml": ["pyproject.repo.toml", "pyproject.fragment.toml"],
    "ruff-ratchet.toml": ["ruff-ratchet.pyproject.toml"],
  },
  "ruff.toml": { "ruff.toml": ["ruff.toml"], "ruff-ratchet.toml": ["ruff-ratchet.toml"] },
  synced: {
    "pyproject.toml": ["pyproject.fragment.toml"],
    "ruff-ratchet.toml": ["ruff-ratchet.pyproject.toml"],
  },
};

const git = (...args) => spawnSync("git", args, { encoding: "utf8" });

/** A layout's files as text; a kit file that is not there adds nothing. */
function texts(layout, read) {
  const out = {};
  for (const [name, parts] of Object.entries(layout)) {
    const found = parts.map((p) => read(`${KIT}/${p}`)).filter((t) => t !== null);
    if (found.length) out[name] = found.join("\n");
  }
  return out;
}

/**
 * `after`, what a sync brings, with the tables it carries over: one the old block held, the new one does not, and the
 * sync copies from the seed into a repository that lacks it. The sync's own list is read, not run; without it, none.
 */
function carried(before, after, read) {
  const list = /^const MOVED_TO_REPO = \[([^\]]*)\];/m.exec(read("standards/sync/sync.mjs") ?? "");
  const seed = (read(`${KIT}/pyproject.repo.toml`) ?? "")
    .replaceAll("\r\n", "\n")
    .split(/^(?=\[)/m);
  const has = (files, name) =>
    files["pyproject.toml"]?.split("\n").some((l) => l.startsWith(`[${name}]`));
  const tables = [...(list?.[1] ?? "").matchAll(/"([^"]+)"/g)]
    .filter(([, name]) => has(before, name) && !has(after, name))
    .map(([, name]) => seed.find((part) => part.startsWith(`[${name}]`)) ?? "");
  if (!tables.length) return after;
  return { ...after, "pyproject.toml": [after["pyproject.toml"] ?? "", ...tables].join("\n") };
}

function settings(files) {
  const docs = Object.fromEntries(Object.entries(files).map(([name, t]) => [name, [name, t]]));
  const parsed = parseSettings(docs);
  if (!parsed) throw new Error("no Python 3.11+ answered to read the kit");
  const broken = Object.keys(files).find((name) => parsed[name] === null);
  if (broken) throw new Error(`the kit's ${broken} cannot be parsed`);
  return toolSettings((name) => parsed[name] ?? undefined);
}

function record(text) {
  const entries = text === null ? [] : JSON.parse(text);
  if (!Array.isArray(entries)) throw new Error(`${RECORD} is not a list`);
  return entries;
}

/** The entries this change adds. One that was there before has had its say, so it covers nothing now. */
function added(before, after) {
  // What the entry covers, not how it is written: new wording or field order does not renew it.
  const covers = (e) => JSON.stringify([e?.loosening, e?.sha256]);
  const old = before.map(covers);
  return after.filter((e) => {
    const at = old.indexOf(covers(e));
    if (at === -1) return true;
    old.splice(at, 1);
    return false;
  });
}

/** The loosenings of the working tree's kit against `ref`'s that no reason added here names. */
export function unrecorded(ref) {
  const merged = git("merge-base", ref, "HEAD");
  if (merged.status !== 0)
    throw new Error(`${ref} is not a commit with a history shared with HEAD`);
  const base = merged.stdout.trim();
  const was = (path) => {
    const r = git("show", `${base}:${path}`);
    return r.status === 0 ? r.stdout : null;
  };
  const now = (path) => (existsSync(path) ? readFileSync(path, "utf8") : null);
  const found = [];
  const seen = new Set();
  let reasons;
  for (const [layout, files] of Object.entries(LAYOUTS)) {
    const before = texts(files, was);
    let after = texts(files, now);
    if (layout === "synced") after = carried(before, after, now);
    if (JSON.stringify(before) === JSON.stringify(after)) continue;
    // The hash ties a reason to this content: a further edit of the kit needs the reason looked at again.
    const sha256 = createHash("sha256").update(JSON.stringify(after)).digest("hex").slice(0, 16);
    reasons ??= added(record(was(RECORD)), record(now(RECORD)));
    for (const lost of new Set(loosened(settings(before), settings(after)))) {
      // One that new repositories get too is named once, under `pyproject`.
      if (layout === "synced" && seen.has(lost)) continue;
      if (layout === "pyproject") seen.add(lost);
      const loosening = `${layout}: ${lost}`;
      const said = reasons.some(
        (e) => e?.loosening === loosening && e.sha256 === sha256 && String(e.reason ?? "").trim(),
      );
      if (!said) found.push({ loosening, sha256, reason: "" });
    }
  }
  return found;
}

// Not `import.meta.main`: an older Node has no such thing, and would pass without judging.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const found = unrecorded(process.argv[2] ?? "origin/main");
    if (found.length) {
      process.exitCode = 1;
      console.log(
        `The Python kit is looser than at the base. Tighten it, or add to ${RECORD}, each with its reason:`,
      );
      console.log(JSON.stringify(found, null, 2));
    } else console.log("kit ratchet: nothing loosened without a recorded reason");
  } catch (error) {
    process.exitCode = 1;
    console.log(`kit ratchet: not verified: ${error.message}`);
  }
}
