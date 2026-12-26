// The one list of agents. Each entry is that agent's whole adapter: where its config lives, what the
// config says, and how it is told yes or no. Run `node generate.ts` after changing an entry.

export type Verdict = { stdout: string; status: number };

export type Agent = {
  /** Where the config is written, from this folder. */
  file: string;
  config: () => object;
  allow: Verdict;
  deny: (reason: string) => Verdict;
  /** What this agent's own documentation says still gets through. */
  gap: string;
};

export const OWNERS = ["TanksterAI", "rishitank"];
/** An origin of ours: GitHub over https or ssh, or a session's local git proxy. Read by JavaScript and `grep -E`. */
export const REMOTE =
  "^((https?|ssh|git)://([^@/]*@)?(ssh\\.)?github\\.com(:[0-9]+)?/|([^@/]*@)?github\\.com:|" +
  `https?://([^@/]*@)?(127\\.0\\.0\\.1|localhost)(:[0-9]+)?/git/)(${OWNERS.join("|")})/[^/]+/?$`;

const quiet: Verdict = { stdout: "", status: 0 };
const exit2 = (reason: string): Verdict => ({
  stdout: JSON.stringify({ decision: "deny", permission: "deny", reason, agent_message: reason }),
  status: 2,
});

const PLUGIN = '"${CLAUDE_PLUGIN_ROOT}/hooks/write-guard.ts"';
const cursorAllow: Verdict = { stdout: JSON.stringify({ permission: "allow", decision: "allow" }), status: 0 };
const antigravityAllow: Verdict = { stdout: "{}", status: 0 };

export const MISSING = "write-guard: no complete kit in any repository of ours here, so this write is not judged. CI is the gate.";

/** A relative PATH entry would run `git` or `node` out of the folder being judged, so none is searched. */
const SAFE_PATH = 'set -f; IFS=:; p=; for e in $PATH; do case $e in /*) p="$p${p:+:}$e";; esac; done; PATH=$p; unset IFS; set +f';

/**
 * Sets $k to the guard of the nearest repository, from here outwards, whose origin is ours and that holds
 * every file kit.txt lists. The nearest repository alone may be someone else's clone inside ours, and its
 * "kit" would be run. No git command here reads a repository's config, which can name programs to run: a repository is a folder with a
 * `.git`, which no commit can carry, and `git config --file` reads its origin as plain text.
 */
const FIND = [
  SAFE_PATH,
  `k=; d=$(pwd -P); while [ -z "$k" ]; do g="$d/.git"`,
  // A linked worktree or submodule: `.git` is a file naming the folder, which may name a shared one.
  `if [ -f "$g" ]; then g=$(sed -n 's/^gitdir: //p' "$g"); case "$g" in /*) ;; *) g="$d/$g" ;; esac; fi`,
  `if [ -f "$g/commondir" ]; then c=$(cat "$g/commondir"); case "$c" in /*) g="$c" ;; *) g="$g/$c" ;; esac; fi`,
  `if GIT_DIR=/dev/null git config --file "$g/config" --get remote.origin.url 2>/dev/null | grep -qiE '${REMOTE}'; then if (while read -r f; do [ -f "$d/standards/$f" ] || exit 1; done < "$d/standards/hooks/kit.txt") 2>/dev/null; then k="$d/standards/hooks/write-guard.ts"; fi; fi`,
  '[ "$d" = / ] && break; d=$(dirname "$d"); done',
].join("; ");
/** zsh does not split `$PATH` and fish does not read this at all, so each is only asked to start sh. */
const underSh = (script: string) => `/bin/sh -c '${script.replaceAll("'", "'\\''")}'`;
/**
 * The command of a config held in a repository. A failure to run the guard, a missing Node included, takes
 * `failed`: exit 2, the refusal every agent but one reads. Where there is no complete kit of ours (files
 * missing, a fork, no origin) the command warns and answers yes: CI is the gate, and work goes on.
 * Some agents run a command with the person's own shell, so the script names the shell it is written for.
 */
const inRepository = (name: string, allow: Verdict = quiet, failed = "exit 2") =>
  underSh(
    [
      FIND,
      `if [ -n "$k" ]; then node "$k" ${name} || ${failed}`,
      `else echo '${MISSING}' >&2; printf '%s' '${allow.stdout}'; fi`,
    ].join("; "),
  );

export const AGENTS: Record<string, Agent> = {
  claude: {
    // A plugin, because repository settings are not read in a cloud session with several repositories.
    file: "hooks.json",
    config: () => ({
      description: "Judge each write by the rules CI runs, before it lands",
      hooks: {
        SessionStart: [
          {
            hooks: [
              {
                type: "command",
                command: `node ${PLUGIN} claude || echo "write-guard cannot run here, so every Write and Edit is refused. It needs Node 22.18 or later; tell the user."`,
              },
            ],
          },
        ],
        PreToolUse: [
          {
            matcher: "^(Write|Edit)$",
            hooks: [{ type: "command", command: `node ${PLUGIN} claude || exit 2`, timeout: 60, onFailure: "block" }],
          },
        ],
      },
    }),
    allow: quiet,
    deny: exit2,
    gap: "Before version 2.1.295, `onFailure` is ignored, so a timeout lets the write through.",
  },
  codex: {
    file: "generated/.codex/hooks.json",
    config: () => ({
      hooks: {
        PreToolUse: [{ matcher: "^apply_patch$", hooks: [{ type: "command", command: inRepository("codex"), timeout: 60 }] }],
      },
    }),
    allow: quiet,
    deny: exit2,
    gap: "Skipped until a person trusts it with /hooks. Codex cloud tasks do not run command hooks.",
  },
  cursor: {
    // Cursor's documentation now redirects to Grok Build, which reads this file in both its surfaces.
    file: "generated/.cursor/hooks.json",
    config: () => ({
      version: 1,
      hooks: { preToolUse: [{ command: inRepository("cursor", cursorAllow), matcher: "Write|Edit", failClosed: true, timeout: 60 }] },
    }),
    allow: cursorAllow,
    deny: exit2,
    gap: "The write tool's input fields are not documented; a shape the reader does not know is refused.",
  },
  copilot: {
    file: "generated/.github/hooks/write-guard.json",
    config: () => ({
      version: 1,
      hooks: { PreToolUse: [{ type: "command", command: inRepository("copilot"), matcher: "Write|Edit", timeoutSec: 60 }] },
    }),
    allow: quiet,
    deny: exit2,
    gap: "A timeout lets the write through. The write tools' input fields are not documented.",
  },
  gemini: {
    file: "generated/.gemini/settings.json",
    config: () => ({
      hooks: {
        BeforeTool: [
          {
            matcher: "write_file|replace",
            hooks: [{ name: "write-guard", type: "command", command: inRepository("gemini"), timeout: 60_000 }],
          },
        ],
      },
    }),
    allow: quiet,
    deny: exit2,
    gap: "A timeout lets the write through. Google serves Gemini CLI only to enterprise and paid API key users now.",
  },
  antigravity: {
    file: "generated/.agents/hooks.json",
    config: () => ({
      "write-guard": {
        PreToolUse: [
          {
            matcher: "write_file|edit_file",
            hooks: [
              {
                type: "command",
                // Only a printed decision blocks here; a non-zero exit lets the write through.
                command: inRepository(
                  "antigravity",
                  antigravityAllow,
                  `printf '%s' '{"decision":"deny","reason":"write-guard could not run"}'`,
                ),
                timeout: 60,
              },
            ],
          },
        ],
      },
    }),
    allow: antigravityAllow,
    deny: (reason) => ({ stdout: JSON.stringify({ decision: "deny", reason }), status: 0 }),
    gap: "A timeout lets the write through.",
  },
};
