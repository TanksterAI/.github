# Catching a rule break before the pull request

An agent can do a day of work and only learn at `gh pr create` that the branch
is stale, a tool is missing, a check fails, or the diff is three times the size
limit. These flags of `check.mjs` move that discovery into the session. This document is **documentation only**: this repository ships no
`.claude/settings.json`, and nothing here changes anyone's permission settings.
The repo template and sync ship the real file; the snippets below are what it
would contain, so a repo that wants the hooks sooner can add them by hand.

Every command assumes `check.mjs` is at `standards/check/check.mjs` in the
repository: the one canonical path, which the sync, the lefthook file and the
hook snippets below all use.

**Where they run.** A repository's agent hooks are read by a session that starts
in that repository. They do not run in claude.ai Project threads or
multi-repository sessions, and nothing reports that they did not. Never count on
them: the Git hooks (once `lefthook install` has been run in the clone) and the
`quality` action in CI (once its lane is on) are what check a change there.

## The two report flags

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
answer in time is reported as `UNKNOWN`, not as missing. Neither report flag can block
anything. Both catch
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

## Stop: check before declaring done

`Stop` fires when the agent finishes a turn. `--stop-hook` runs the fast check
(format and lint) over what the session changed: committed since the merge base,
staged, unstaged and untracked. Outside a Git repository nothing says what
changed, so the whole directory is checked, findings older than the session
included. While it fails the hook exits 2, and the output
on stderr goes back to the agent. Claude Code says on the next stop that it is
already continuing because of a hook (`stop_hook_active`); the check runs again,
and if it still fails the hook reports that and lets the agent stop. A step that
could not run (a missing script or tool) does not block, but is named in the same
kind of message, as are an advisory check that failed and a ratchet that could
not be verified, so a pass is never silent about what it left out. Committed work
is named too when there is nothing to compare it with: no base ref, or `HEAD`
still inside a local `main` or `master` that has no `origin` copy. The size line
is printed too. A check that
itself fails to run exits 2 like a failed one, and is let through on the retry. Outside Git, the
search for languages with no manifest here skips hidden directories,
`node_modules`, `vendor`, `target`, `dist`, `build`, `venv`, `__pycache__` and
links, without naming them, and stops after 20,000 entries, which it does say.

```json
{
  "hooks": {
    "Stop": [
      {
        "hooks": [
          { "type": "command", "command": "cd \"${CLAUDE_PROJECT_DIR:-.}\" && if [ -f standards/check/check.mjs ]; then node standards/check/check.mjs --stop-hook; fi" }
        ]
      }
    ]
  }
}
```

## PostToolUse: check each edit, where the repository already passes

`--edit-hook` reads the edited file's path from the hook input and runs lint and
type-check for its language; a failure exits 2 and is shown to the agent. The
edit has already happened: this cannot undo it. It does nothing unless
`.github/quality.json` sets `"edit_hook": true`, here or where the branch left the base, so editing
the file does not switch it off unnoticed. Set it only once lint and
type-check pass on the whole repository, or every edit reports old findings.

```json
{
  "hooks": {
    "PostToolUse": [
      {
        "matcher": "Edit|Write",
        "hooks": [
          { "type": "command", "command": "cd \"${CLAUDE_PROJECT_DIR:-.}\" && if [ -f standards/check/check.mjs ]; then node standards/check/check.mjs --edit-hook; fi" }
        ]
      }
    ]
  }
}
```

The hooks help an agent; they are not the gate. The gates stay where they are:
lefthook (`--fast` on commit, `--full` on push) and the `quality` action in CI.

## Optional: run the real check before a commit

If a repo also wants the agent itself, not just git, to run the fast check
before it commits, use `PreToolUse` on Bash. It blocks the command, not just
the end of a turn, which is why it is optional and not part of the default:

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
  same commands: run `--preflight` when a session starts and `--fast` and
  `--size-alarm` when a turn ends. Where an agent has no hooks, put those lines
  in the repo's `AGENTS.md`.
- The agent can also run `node standards/check/check.mjs --fast` at any point to see
  exactly what the commit hook will say.
