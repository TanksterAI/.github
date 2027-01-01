#!/usr/bin/env node
// A looser Python kit is refused where it is written. Every other repository takes a kit sync as it comes (`withKit`
// in check.mjs), so this is the only place a loosening meets anyone. It runs in this repository alone and is not synced.
//
// Usage: node standards/python/kit-ratchet.mjs <base-ref>
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { loosened, parseSettings, toolSettings } from "../check/check.mjs";

const KIT = "standards/python";
const RECORD = `${KIT}/loosenings.json`;
// The two layouts the kit is used in: the name each file has in a repository, and the kit files that make it.
const LAYOUTS = {
  pyproject: {
    "pyproject.toml": ["pyproject.repo.toml", "pyproject.fragment.toml"],
    "ruff-ratchet.toml": ["ruff-ratchet.pyproject.toml"],
  },
  "ruff.toml": { "ruff.toml": ["ruff.toml"], "ruff-ratchet.toml": ["ruff-ratchet.toml"] },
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
  const old = before.map((e) => JSON.stringify(e));
  return after.filter((e) => {
    const at = old.indexOf(JSON.stringify(e));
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
  let reasons;
  for (const [layout, files] of Object.entries(LAYOUTS)) {
    const [before, after] = [texts(files, was), texts(files, now)];
    if (JSON.stringify(before) === JSON.stringify(after)) continue;
    // The hash ties a reason to this content: a further edit of the kit needs the reason looked at again.
    const sha256 = createHash("sha256").update(JSON.stringify(after)).digest("hex").slice(0, 16);
    reasons ??= added(record(was(RECORD)), record(now(RECORD)));
    for (const lost of new Set(loosened(settings(before), settings(after)))) {
      const loosening = `${layout}: ${lost}`;
      const said = reasons.some(
        (e) => e?.loosening === loosening && e.sha256 === sha256 && String(e.reason ?? "").trim(),
      );
      if (!said) found.push({ loosening, sha256, reason: "" });
    }
  }
  return found;
}

if (import.meta.main) {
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
