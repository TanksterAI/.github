# Catching a rule break before the pull request

An agent can do a day of work and only learn at `gh pr create` that the branch
is stale, a tool is missing, or the diff is three times the size limit. These
two flags of `check.mjs` move that discovery to the start and the middle of the
session. This document is **documentation only**: this repository ships no
`.claude/settings.json`, and nothing here changes anyone's permission settings.
The repo template and sync ship the real file; the snippets below are what it
would contain, so a repo that wants the hooks sooner can add them by hand.

Every command assumes `check.mjs` is at `standards/check/check.mjs` in the
repository: the one canonical path, which the sync, the lefthook file and the
hook snippets below all use.

## The two flags

| Flag | Prints | Exit |
|---|---|---|
| `--preflight` | the branch, whether it is fresh (commits behind the base), the language tools that are missing, whether `.github/quality.json` loaded, its floors and the PR size limit. Optional tools (the mutation ones) are listed as optional, not as missing | always 0 |
| `--size-alarm` | exactly one line that starts `size-alarm:` and says `ok`, `WARN` or `OVER` against the limit | always 0 |

`--size-alarm` counts the running diff against the merge base: committed,
staged, unstaged and untracked changes together, minus the files the pull
request policy excludes. It reads the same configuration as that policy: the
org limits file `standards/pr-policy/limits.json` (the limit and the exclude
groups live there, not here), then the repository's `.github/pr-policy.json`
override, read from the base commit so a pull request cannot loosen it. If a
file is unreadable the line says so and the built-in default applies. Neither
flag prints the environment or reads a secret, and `check.mjs` makes no network
call of its own. `--preflight` does start each language's tools to ask for a
version, and their managers may go online: in a uv repository
`uv run --frozen` synchronises the environment first, so it can download
packages, and rustup and Go can download a toolchain. A probe that gives no
answer in time is reported as `UNKNOWN`, not as missing. Neither flag can block
anything: a hook that cannot fail cannot wedge a session. Both catch
every error and exit 0, and each tool probe has a short timeout.

## SessionStart: look before working

`SessionStart` hook stdout is added to the agent's context, so the preflight
report is read before the first edit.

```json
{
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          { "type": "command", "command": "node \"$CLAUDE_PROJECT_DIR/standards/check/check.mjs\" --preflight" }
        ]
      }
    ]
  }
}
```

A `WARN default branch` or `WARN stale` line means: branch from the fresh
default branch or rebase before writing code. A `MISSING` line names the
install command.

## Stop: look before declaring done

`Stop` fires when the agent finishes a turn. The size line is short, so it can
be shown every time. Exit 0 means it never blocks the agent from stopping.

```json
{
  "hooks": {
    "Stop": [
      {
        "hooks": [
          { "type": "command", "command": "node \"$CLAUDE_PROJECT_DIR/standards/check/check.mjs\" --size-alarm" }
        ]
      }
    ]
  }
}
```

The line is advice, not a gate. The gates stay where they are: lefthook (`--fast` on
commit, `--full` on push) and the `quality` action in CI.

## Optional: run the real check before a commit

If a repo also wants the agent itself, not just git, to run the fast check
before it commits, use `PreToolUse` on Bash. This is the only hook here that
can block, which is why it is optional and not part of the default:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash",
        "hooks": [
          { "type": "command", "command": "node \"$CLAUDE_PROJECT_DIR/standards/check/check.mjs\" --fast --advisory" }
        ]
      }
    ]
  }
}
```

`--advisory` keeps the exit code 0 so it informs without blocking. A repo that
wants a hard stop drops it and turns any failure into exit 2, which is what
blocks a `PreToolUse` hook (exit 1 does not):

```sh
node "$CLAUDE_PROJECT_DIR/standards/check/check.mjs" --fast >&2 || exit 2
```

The hook matches every Bash call, so while the check fails it also blocks the commands needed to repair the failure.

lefthook's pre-commit already enforces the same check at `git commit`, whatever
tool makes the commit.

## Notes

- Hook commands run with the agent's own permissions. Keep them to
  `check.mjs`, which only runs the repo's own uniform commands (see the file's
  header) with a short environment allow-list.
- Other agents (Cowork, Codex and so on) have different hook mechanisms but the
  same two commands: run `--preflight` when a session starts and `--size-alarm`
  when a turn ends. Where an agent has no hooks, put those two lines in the
  repo's `AGENTS.md`.
- The agent can also run `node standards/check/check.mjs --fast` at any point to see
  exactly what the commit hook will say.
