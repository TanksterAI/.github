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

const SCRIPT = '"$(git rev-parse --show-toplevel)/standards/hooks/write-guard.ts"';
/** Any failure to run, a missing Node included, exits 2: the refusal every agent but one reads. */
const run = (name: string, script = SCRIPT) => `node ${script} ${name} || exit 2`;

const quiet: Verdict = { stdout: "", status: 0 };
const exit2 = (reason: string): Verdict => ({
  stdout: JSON.stringify({ decision: "deny", permission: "deny", reason, agent_message: reason }),
  status: 2,
});

const PLUGIN = '"${CLAUDE_PLUGIN_ROOT}/hooks/write-guard.ts"';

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
            hooks: [{ type: "command", command: run("claude", PLUGIN), timeout: 60, onFailure: "block" }],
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
        PreToolUse: [{ matcher: "^apply_patch$", hooks: [{ type: "command", command: run("codex"), timeout: 60 }] }],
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
      hooks: { preToolUse: [{ command: run("cursor"), matcher: "Write|Edit", failClosed: true, timeout: 60 }] },
    }),
    allow: { stdout: JSON.stringify({ permission: "allow", decision: "allow" }), status: 0 },
    deny: exit2,
    gap: "The write tool's input fields are not documented; a shape the reader does not know is refused.",
  },
  copilot: {
    file: "generated/.github/hooks/write-guard.json",
    config: () => ({
      version: 1,
      hooks: { PreToolUse: [{ type: "command", command: run("copilot"), matcher: "Write|Edit", timeoutSec: 60 }] },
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
            hooks: [{ name: "write-guard", type: "command", command: run("gemini"), timeout: 60_000 }],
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
                command: `node ${SCRIPT} antigravity || printf '%s' '{"decision":"deny","reason":"write-guard could not run"}'`,
                timeout: 60,
              },
            ],
          },
        ],
      },
    }),
    allow: { stdout: "{}", status: 0 },
    deny: (reason) => ({ stdout: JSON.stringify({ decision: "deny", reason }), status: 0 }),
    gap: "A timeout lets the write through.",
  },
};
