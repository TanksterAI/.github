# no-new-js

Refuses new JavaScript before it is written. The rule, its extensions and its
owners are in [rule.json](rule.json). Test with `node --test test/*.test.ts`.

## How a command is judged

The hook reads the command's text without running it. It follows quoting,
here-documents, `$(…)`, subshells, `cd`, `pushd`, plain variables, braces, Git
aliases and the usual wrappers (`sudo`, `env`, `xargs`, `bash -c`, `eval`).
It refuses:

- writing a new JavaScript file with a redirect, `tee`, `touch`, `curl` or `wget`;
- a `git commit`, `git push` or `gh pr create` while such a file is there;
- a JavaScript file name or a repository folder it cannot resolve.

A file counts as already there if it is on the remote's main, was on it where
the branch left it, or is coming in through a merge of something fetched. With
no remote, what is committed is there. In a shallow clone with no common commit,
what the clone started with is there.

A scratch `.js` file outside any repository is refused too: it is new code.

## When Node is missing or too old

So that Node can still be installed, `hooks/run.sh` then refuses only a call
that names a JavaScript file, or whose command commits or pushes. Everything
else passes. It reads text only, so it cannot follow variables, braces or
aliases. With no `grep`, or any other failure, every call is refused.

## On the owner's computer

The hook cannot read its files. It refuses commits and pushes there, and writes
to a JavaScript file unless the command first shows the file exists:
`[ -f old.mjs ] && echo x >> old.mjs`.

## What it does not stop

The CI gate and Git hooks remain the check for these.

- Files made by `cp`, `mv`, `sed`, `dd`, `ln`, archives, generators or any script.
  Inside a repository the after-command report names them, and a commit or push
  is refused.
- A file name the text does not give: a loop variable, `read`, a positional
  argument, an unset variable or a `$(…)` result used as the whole name.
- A script run from a file, `source`, `find -exec`, `python -c`, `node -e`.
- An alias defined earlier in the same command, or a shell alias.
- Pushing a branch other than the one checked out, `gh api` writes, PowerShell,
  and other connectors' tools not named in `hooks/hooks.json`.
- What a Monitor command leaves behind: it is checked before it starts only.
- A shallow clone cannot show what a branch added before the clone began.
- A disabled plugin, or an app that runs no hooks (`claude mcp serve`).
- A hook that times out blocks only where the app supports `onFailure`.
