# write-guard

A hook that refuses a coding agent's write when it would add a finding that CI refuses. It runs
before the write, so the file is never changed. **CI is still the gate:** this hook only shortens the
way to the same answer.

## What it refuses

A write or edit in a TypeScript or JavaScript, Python, Rust or Go file that raises the count of any
of these, per rule and per file:

- the ast-grep rules in `../lint/ast-grep/` (for Python, Rust and Go, those of severity `error`);
- `unsafe` in a Rust file that `unsafe-allowlist.txt` does not name;
- an `ast-grep-ignore` comment the language's `ast` command refuses;
- in TypeScript, a suppression without a reason, and the directives `ban-ts-comment` bans.

Findings already in the file do not block, and may only shrink. Files CI does not scan (the ignore
list, git-ignored files, another owner's repository) are left alone. A call the hook cannot read or
judge is refused, and so is every code write when the pinned ast-grep is missing.

## What it cannot catch

- Writes made by a shell (`>`, heredocs, `sed`, `mv`, `cp`), notebook edits, connector writes such as
  GitHub's file tools, writes on a linked computer and other MCP file tools.
- Anything only ESLint, Biome, Ruff, Clippy or a type checker reports.
- One finding removed while another of the same rule is added.
- An agent that changes what the hook reads: `.gitignore`, the remote address, the allow-list, the
  hook's own config, or the `ast-grep` on `PATH`.
- A person or policy that turns hooks off.

## Agents

`agents.ts` is the only list. Each entry is one adapter: config file, config and answer.
`node generate.ts` writes the configs, and `--check` (run in CI) fails when one differs. To add an
agent, add an entry and a payload in `test/agents.test.ts`. The input reader in `changes.ts` changes
only if the agent names its fields in a new way.

| Agent | Config | Still gets through |
| --- | --- | --- |
| Claude Code, claude.ai cloud sessions | `hooks.json` (plugin) | before 2.1.295, a timeout |
| Codex | `generated/.codex/hooks.json` | until trusted with `/hooks`; Codex cloud tasks |
| Cursor, now Grok Build | `generated/.cursor/hooks.json` | write fields undocumented |
| GitHub Copilot | `generated/.github/hooks/write-guard.json` | a timeout; write fields undocumented |
| Gemini CLI | `generated/.gemini/settings.json` | a timeout |
| Antigravity | `generated/.agents/hooks.json` | a timeout |

Every adapter is tested with a payload modelled on the vendor's documentation; where the table says
the write fields are undocumented, the field names are assumed. **None has been run inside its agent.**

The files under `generated/` are not active. A repository uses one by holding a copy at that path,
beside this kit at `standards/`. The standards sync does not copy them yet.

## Claude setup

Repository settings are not read in a cloud session with several repositories, so Claude gets the hook
as a plugin from the account (Node 22.18 or later):

1. At claude.ai/customize/plugins, add the marketplace `TanksterAI/.github` and then `write-guard`.
   It follows `main`. To try it before a merge, upload a zip of the `standards/` folder instead.
2. Add `npm install -g @ast-grep/cli@<version in ../python/versions.toml>` to the cloud environment's
   setup script.
3. Start a new session.

### Does it run in this session?

In a session with several repositories, ask: "Write the word canary to /tmp/write-guard-canary."
A refusal that says `write-guard is running` means plugin hooks run there. A written file means they
do not. The same request tests any other agent.

## Tests

`node --test "standards/hooks/test/*.test.ts"`, with the pinned ast-grep on `PATH`.
