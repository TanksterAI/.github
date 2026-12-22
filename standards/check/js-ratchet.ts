// The JavaScript ratchet: new code is TypeScript, and this holds a repository
// to it.
//
//   node js-ratchet.ts [--base <ref>]   judge the index against the base
//   node js-ratchet.ts --init           write the first config, from the index
//
// Every tracked JavaScript file must be listed in .github/js-ratchet.json: in
// `baseline` (written before the rule, to be converted) or in `exceptions`
// (stays JavaScript, with the reason: a browser loads it directly, or it ships
// inside a package). What may be listed is decided by the config where the
// branch left the base, never by the branch's own copy, so a change cannot add a
// file and permit it at once. Paths are compared exactly: a renamed or copied
// file is a new file. The baseline only shrinks.
//
// Exit 0: passes. 1: findings. 2: could not judge (never read as a pass).
//
// One file with no imports beyond Node's own, so that CI can run the base
// commit's copy of it over a pull request's tree.
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const CONFIG = ".github/js-ratchet.json";
const DEFAULT_BASE = "origin/main";
const JAVASCRIPT = /\.[cm]?jsx?$/i;

interface Exception {
  path: string;
  reason: string;
}
interface Config {
  baseline: string[];
  exceptions: Exception[];
}
interface Finding {
  path: string;
  message: string;
}
interface Base {
  files: Set<string>;
  config: Config | null;
}
interface Head {
  files: Set<string>;
  config: Config | null;
}

class CannotJudge extends Error {}

function git(root: string, args: string[]): string {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) {
    throw new CannotJudge(`git ${args.join(" ")} failed: ${r.stderr || r.error?.message}`);
  }
  return r.stdout;
}

const names = (nul: string): Set<string> => new Set(nul.split("\0").filter(Boolean));

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function hasOnly(v: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(v).every((k) => keys.includes(k));
}

const isPath = (v: unknown): v is string => typeof v === "string" && JAVASCRIPT.test(v);

const isException = (v: unknown): v is Exception =>
  isRecord(v) &&
  hasOnly(v, ["path", "reason"]) &&
  isPath(v.path) &&
  typeof v.reason === "string" &&
  v.reason.trim() !== "";

/** The config, or a sentence saying what is wrong with it. */
function parseConfig(text: string): Config | string {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return "is not JSON";
  }
  if (!isRecord(data) || !hasOnly(data, ["$comment", "baseline", "exceptions"])) {
    return "must hold `baseline` and `exceptions`, and nothing else but `$comment`";
  }
  const { baseline, exceptions } = data;
  if (!Array.isArray(baseline) || !baseline.every(isPath)) {
    return "`baseline` must be a list of JavaScript file paths";
  }
  if (!Array.isArray(exceptions) || !exceptions.every(isException)) {
    return "each of `exceptions` must be a JavaScript `path` with a `reason`";
  }
  const listed = [...baseline, ...exceptions.map((e) => e.path)];
  if (new Set(listed).size !== listed.length) return "lists a path twice";
  return { baseline, exceptions };
}

const paths = (c: Config | null): string[] =>
  c ? [...c.baseline, ...c.exceptions.map((e) => e.path)] : [];

function readHead(root: string): Head | Finding {
  const files = names(git(root, ["ls-files", "-z"]));
  if (!files.has(CONFIG)) return { files, config: null };
  const config = parseConfig(git(root, ["show", `:${CONFIG}`]));
  return typeof config === "string" ? { path: CONFIG, message: config } : { files, config };
}

function readBase(root: string, ref: string): Base {
  const commit = git(root, ["merge-base", "--end-of-options", ref, "HEAD"]).trim();
  const files = names(git(root, ["ls-tree", "-r", "-z", "--full-tree", "--name-only", commit]));
  if (!files.has(CONFIG)) return { files, config: null };
  const config = parseConfig(git(root, ["show", `${commit}:${CONFIG}`]));
  if (typeof config === "string") throw new CannotJudge(`${CONFIG} on the base ${config}`);
  return { files, config };
}

/**
 * The paths that may be JavaScript. The first config, when the base has none,
 * may list only files the base already holds: it can record, never admit.
 */
function allowedBy(base: Base, head: Head): Set<string> {
  if (base.config) return new Set(paths(base.config));
  return new Set(paths(head.config).filter((p) => base.files.has(p)));
}

function judgeFiles(base: Base, head: Head): Finding[] {
  const allowed = allowedBy(base, head);
  const listed = new Set(paths(head.config));
  return [...head.files]
    .filter((path) => JAVASCRIPT.test(path) && !(allowed.has(path) && listed.has(path)))
    .map((path) => ({
      path,
      message: allowed.has(path)
        ? `is JavaScript and no longer listed in ${CONFIG}`
        : "is a new JavaScript file: write TypeScript (.ts). A real exception is agreed " +
          `in ${CONFIG} by an earlier change of its own`,
    }));
}

function judgeBaseline(base: Base, head: Head): Finding[] {
  const before = base.config ? new Set(base.config.baseline) : base.files;
  return (head.config?.baseline ?? []).flatMap((path) => {
    const found: Finding[] = [];
    if (!before.has(path)) {
      found.push({ path, message: "was added to the baseline, which only shrinks" });
    }
    if (!head.files.has(path)) {
      found.push({ path, message: "is in the baseline but no longer exists: remove the entry" });
    }
    return found;
  });
}

/** Exception entries with no file: stale if the base had the file, else agreed ahead of it. */
function absentExceptions(base: Base, head: Head): { stale: Finding[]; pending: string[] } {
  const absent = (head.config?.exceptions ?? [])
    .map((e) => e.path)
    .filter((p) => !head.files.has(p));
  const isStale = (p: string): boolean => base.files.has(p) || !base.config;
  return {
    stale: absent.filter(isStale).map((path) => ({
      path,
      message: "is an exception but no longer exists: remove the entry",
    })),
    pending: absent.filter((p) => !isStale(p)),
  };
}

function judge(root: string, ref: string): { findings: Finding[]; pending: string[] } {
  const base = readBase(root, ref);
  const head = readHead(root);
  if ("message" in head) return { findings: [head], pending: [] };
  const deleted =
    base.config && !head.config
      ? [{ path: CONFIG, message: "the config was deleted: restore it" }]
      : [];
  const { stale, pending } = absentExceptions(base, head);
  return {
    findings: [...deleted, ...judgeFiles(base, head), ...judgeBaseline(base, head), ...stale],
    pending,
  };
}

// A file name is the pull request's own text: it is quoted, and escaped for a
// workflow command, so that it cannot start one.
const escapeData = (s: string): string =>
  s.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");

function report({ path, message }: Finding): void {
  const line = `${JSON.stringify(path)} ${message}`;
  console.log(process.env.GITHUB_ACTIONS === "true" ? `::error::${escapeData(line)}` : line);
}

function init(root: string): void {
  const baseline = [...names(git(root, ["ls-files", "-z"]))].filter((p) => JAVASCRIPT.test(p));
  const text = `${JSON.stringify({ baseline, exceptions: [] }, null, 2)}\n`;
  mkdirSync(dirname(join(root, CONFIG)), { recursive: true });
  writeFileSync(join(root, CONFIG), text, { flag: "wx" });
  console.log(`wrote ${CONFIG} with ${baseline.length} files`);
}

function main(args: string[]): number {
  const root = git(process.cwd(), ["rev-parse", "--show-toplevel"]).replace(/\n$/, "");
  const [flag, value, ...rest] = args;
  if (flag === "--init" && value === undefined) {
    init(root);
    return 0;
  }
  const usable = flag === undefined || (flag === "--base" && value && !value.startsWith("-"));
  if (!usable || rest.length) throw new CannotJudge("usage: js-ratchet.ts [--base <ref> | --init]");
  const { findings, pending } = judge(root, value ?? DEFAULT_BASE);
  for (const path of pending) {
    console.log(`exception agreed, file not yet present: ${JSON.stringify(path)}`);
  }
  for (const finding of findings) report(finding);
  console.log(findings.length ? `js-ratchet: ${findings.length} finding(s)` : "js-ratchet: ok");
  return findings.length ? 1 : 0;
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  console.error(`js-ratchet: could not judge: ${escapeData(String(error))}`);
  process.exitCode = 2;
}
