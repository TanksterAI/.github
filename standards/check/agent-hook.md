# Catching a rule break before the pull request

An agent can do a day of work and only learn at `gh pr create` that the branch
is stale, a tool is missing, or the diff is three times the size limit. These
two flags of `check.mjs` move that discovery to the start and the middle of the
session. This document is **documentation only**: this repository ships no
`.claude/settings.json`, and nothing here changes anyone's permission settings.
The repo template and sync ship the real file; the snippets below are what it
would contain, so a repo that wants the hooks sooner can add them by hand.

All commands assume `check.mjs` is copied to `scripts/check.mjs` (the sync does
that; the lefthook file uses the same path).

## The two flags

| Flag | Prints | Exit |
|---|---|---|
| `--preflight` | the branch, whether it is fresh (commits behind the base), whether the language tools are installed, whether `.github/quality.json` loaded, the floors and the PR size limit | always 0 |
| `--size-alarm` | exactly one line: `size-alarm: ok 120/400 (30%)`, `WARN` from 75%, `OVER` past the limit | always 0 |

`--size-alarm` counts the running diff against the merge base: committed,
staged, unstaged and untracked changes together, minus lockfiles, snapshots and
vendored or built directories. The limit comes from
`standards/pr-policy/limits.json` when that file exists (`max_changed_lines`,
plus an optional `exclude` list of globs), else 400. If the file is unreadable
the line says so and 400 applies. Neither flag prints the environment, reads a
secret or touches the network, and neither can block anything: a hook that
cannot fail cannot wedge a session.

## SessionStart: look before working

`SessionStart` hook stdout is added to the agent's context, so the preflight
report is read before the first edit.

```json
{
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          { "type": "command", "command": "node \"$CLAUDE_PROJECT_DIR/scripts/check.mjs\" --preflight" }
        ]
      }
    ]
  }
}
```

A `WARN default branch` or `stale:` line means: branch from fresh `main` or
rebase before writing code. A `MISSING` line names the install command.

## Stop: look before declaring done

`Stop` fires when the agent finishes a turn. The size line is short, so it can
be shown every time. Exit 0 means it never blocks the agent from stopping.

```json
{
  "hooks": {
    "Stop": [
      {
        "hooks": [
          { "type": "command", "command": "node \"$CLAUDE_PROJECT_DIR/scripts/check.mjs\" --size-alarm" }
        ]
      }
    ]
  }
}
```

The line is advice ("commit and open a pull request soon", "split the pull
request"), not a gate. The gates stay where they are: lefthook (`--fast` on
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
          { "type": "command", "command": "node \"$CLAUDE_PROJECT_DIR/scripts/check.mjs\" --fast --advisory" }
        ]
      }
    ]
  }
}
```

`--advisory` keeps the exit code 0 so it informs without blocking. Drop it only
if the repo wants a hard stop, and note that lefthook's pre-commit already
enforces the same check at `git commit`, whatever tool makes the commit.

## Notes

- Hook commands run with the agent's own permissions. Keep them to
  `check.mjs`, which only runs the repo's own uniform commands (see the file's
  header) with a short environment allow-list.
- Other agents (Cowork, Codex and so on) have different hook mechanisms but the
  same two commands: run `--preflight` when a session starts and `--size-alarm`
  when a turn ends. Where an agent has no hooks, put those two lines in the
  repo's `AGENTS.md`.
- The agent can also run `node scripts/check.mjs --fast` at any point to see
  exactly what the commit hook will say.
