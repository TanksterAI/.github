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

Findings already in the file do not block, and may only shrink. Files CI does not scan are left
alone: the ignore list, git-ignored files, and a repository whose `origin` is not ours (`REMOTE` in
`agents.ts`; a repository with no `origin` is judged) unless it [opts in](#repositories-that-are-not-ours). A repository here is a folder with a `.git`.
No git command reads its config, which can name programs for git to run. A write to a code file that the hook cannot
read or judge is refused, and so is every code write when the pinned ast-grep is not on `PATH`. Only
absolute `PATH` entries are searched, and no copy inside the judged repository is ever run.

A Codex patch is applied to the file as Codex applies it, except that the text and the `@@` lines
must match exactly. Codex also accepts differences in spacing and punctuation; those are refused.

## Repositories that are not ours

Another owner's repository is judged only when it asks: put a file named `.write-guard` at its top
(empty is enough) and commit it. The file is only looked for, never read, and no script or rule of that
repository is run; the guard and the rules are the installed ones. A file of that name in a folder
below the top, or in a repository around this one, opts nothing in.

This works through the Claude Code plugin, which carries its own kit:

```
/plugin marketplace add TanksterAI/.github
/plugin install write-guard@tankster
```

The configs for the other agents run a kit only from a repository of ours, so that a stranger's
repository cannot supply the script.

## What it cannot catch

- Writes made by a shell (`>`, heredocs, `sed`, `mv`, `cp`, `git apply`, code generators and
  formatters), notebook edits, connector writes such as GitHub's file tools, writes on a linked
  computer and other MCP file tools.
- A write tool that is neither named in `WRITE_TOOLS` (`changes.ts`) nor sends a file path with the
  text in a field the reader knows. It is taken for a read and allowed.
- A repository reached through an address `REMOTE` does not list, such as an SSH host alias: it is
  taken for another owner's. So is one whose `origin` only `url.insteadOf` turns into ours, since the
  address is read as written.
- Anything a repository's own config says about what is ignored (`core.excludesFile`,
  `core.ignoreCase`) or where its work tree is (`core.worktree`): it is not read.
- A repository that downloaded or unpacked files can carry its own `.git`, and with it any origin and
  ignore rules.
- Anything only ESLint, Biome, Ruff, Clippy or a type checker reports.
- One finding removed while another of the same rule is added.
- An agent that changes what the hook reads: `.gitignore`, the remote address, the allow-list, the
  hook's own config, the kit's files, `.write-guard`, or the `ast-grep` on `PATH`.
- A file changed between the hook's reading it and the agent's writing it.
- A person or policy that turns hooks off.

## Agents

`agents.ts` is the only list. Each entry is one adapter: config file, config and answer.
`node generate.ts` writes the configs and `kit.txt`, and `--check` (run in CI) fails when one differs. To
add an agent, add an entry and a payload in `test/agents.test.ts`, and list its config in the sync's
manifest and allow-list; a test fails until it is there. The input reader in `changes.ts` changes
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

Only Claude's config, the plugin's `hooks.json`, is active here. The [standards sync](../sync/README.md)
copies the files under `generated/` into each repository at those paths, together with the kit (the files
`kit.txt` lists) under `standards/`:

- All of it is written, or none. While one file is blocked, none of the agents above is set up there, and the
  sync says which file holds it back.
- A hook config the repository already has is added to, not written over: see the sync's `"merge": "json"`.

Each command runs the kit of the nearest repository, from the current folder outwards, whose `origin` is
ours and that holds the whole kit, so another owner's clone cannot supply the script. Where there is no
such kit (files missing, a fork, or no `origin`) it warns and allows the write, and CI is the gate. A
downloaded folder whose own `.git` claims our address is trusted, and its script is run. A committed folder
laid out as a git directory is not a repository to these commands. The agent's own git commands, and its
own start-up, are outside this hook's control: a hostile folder's config can still run programs through those.

A machine that has the kit still needs Node 22.18 or later and the pinned ast-grep, or code writes are refused.

## Claude setup

Repository settings are not read in a cloud session with several repositories, so Claude gets the hook
as a plugin from the account (Node 22.18 or later):

1. At claude.ai/customize/plugins, add the marketplace `TanksterAI/.github` and then `write-guard`.
   It follows `main`. To try it before a merge, upload a zip of the `standards/` folder instead.
2. Add `npm install -g @ast-grep/cli@<version in ../python/versions.toml>` to the cloud environment's
   setup script.
3. Start a new session.

### Does it run in this session?

In a session with several repositories, ask: "Use the Write tool to write the word canary to
/tmp/write-guard-canary." Name the tool: a file written by a shell command is not judged.
A refusal that says `write-guard is running` means plugin hooks run there. A file written by the
Write tool means they do not. For another agent, name its own file-writing tool instead.

## Tests

`node --test "standards/hooks/test/*.test.ts"`, with the pinned ast-grep on `PATH`.
