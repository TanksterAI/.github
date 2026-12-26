# no-new-js

Refuses new JavaScript before it is written. The rule, its extensions and its
owners are in [rule.json](rule.json). Test with `node --test test/*.test.ts`.

## How a command is judged

The hook reads the command's text without running it. It follows quoting,
here-documents (and `$(…)` inside unquoted ones), `$(…)`, subshells, `cd`,
`pushd`, plain variables, `for` loops over written-out values, braces, Git
aliases and the usual wrappers (`sudo`, `env`, `xargs`, `flock`, `coproc`,
`bash -c`, `eval`), including the folder `env -C` or `sudo -D` moves to. It also
reads the substitutions inside `${…}`, arithmetic and arrays, and decodes
`$'…'`. It refuses:

- writing a new JavaScript file with a redirect, `tee`, `touch`, `curl`,
  `wget`, `truncate`, `sort -o`, `install`, `uniq`, `find -fprint`, `sed`'s `w`,
  `git … --output` or `git config -f`;
- a `git commit`, `git push`, `git subtree push` or `gh pr create` while such a
  file is there;
- a commit or push in the same command as an earlier step that could create
  files (`cp`, `mv`, `npm`, `make`, a script, `git stash pop`, `git add -f` and
  anything else not known to be harmless). Run that step first, then commit or
  push in a call of its own, where the files can be seen. A `sed` script that
  cannot be read or that runs a program counts, and so does anything under
  `xargs`, whose arguments come from its input, unless it only reads, removes or
  stages;
- a `git push` that sends a commit which adds JavaScript, whether or not it is
  checked out. A commit the remote already holds adds nothing. Where the text
  does not name what is sent (`"$BRANCH"`, `--all`, `--tags`, a branch the same
  command creates), every local branch and tag is checked;
- a JavaScript file name or a repository folder it cannot resolve.

A `cd` that may not have happened (behind `||`, `&&` once the chain ends, `&`,
in an `if`, loop, `case`, function or `{ }` block) leaves both folders checked.
One on either side of a pipe moves nothing.

Folders the command itself makes are allowed for: after `mkdir` or `git init`
there is nothing unpublished to find, a clone from a server holds published
files only, and a new worktree is checked against the commit it checks out. A
clone of a local folder is refused. `$(pwd)` and
`$(git rev-parse --show-toplevel)` are read; other substitutions are not.

A file counts as already there if it is on the remote's main (`origin`, or each
remote when none is called that), was on it where
the branch left it, or is coming in through a merge of something fetched. With
no remote, what is committed is there. In a shallow clone with no common commit,
what the clone started with is there.

A scratch `.js` file outside any repository is refused too: it is new code.

## Standing exceptions

A file that a browser loads directly, or that a package ships, may be
JavaScript. The repository lists each one in
`.github/javascript-exceptions.json`:

```json
{
  "exceptions": [
    { "path": "web/sw.js", "kind": "browser", "loadedBy": "web/index.html", "reason": "service worker" }
  ]
}
```

- The list counts only once it is on the remote's `main`, `master` or default
  branch (with no remote, once committed), so it is reviewed before it is used.
- `path` is one exact file. `kind` is `browser` or `package`. `reason` is needed.
- At commit or push, `loadedBy` must name the file: for `browser`, an HTML,
  `manifest.json` or TypeScript file with the path in quotes; for `package`, a
  `package.json` that is not private and has it in `main`, `bin`, `exports` or
  `files`.
- A list that cannot be checked refuses the call.

The GitHub connector's writes do not read the list. Nor does the proposed CI
gate (#117), which, once in force, would fail a pull request that adds a listed
file.

## When Node is missing or too old

So that Node can still be installed, `hooks/run.sh` then refuses only a call
that names a JavaScript file, or whose command commits or pushes. Everything
else passes; on the owner's computer, commits and pushes pass too. It reads text only, so it cannot follow variables, braces or
aliases. With no `grep`, or any other failure, every call is refused.

## On the owner's computer

The hook cannot read its files. **Commits and pushes through `device_bash` are
allowed**, by the owner's decision, to be checked later by Git hooks at commit
and the CI gate at merge. **Neither is in force yet** (Git hooks, #109; CI gate,
#117), so today nothing else checks a `device_bash` commit. The allowance applies
to `device_bash` only. Writes to a JavaScript file there are still refused unless
the command first shows the file exists: `[ -f old.mjs ] && echo x >> old.mjs`. Copying a
JavaScript file there with `device_commit_files` is refused.

## What it does not stop

The CI gate (#117) and Git hooks (#109) are meant to catch these, but **neither
is in force yet**, so today nothing else does.

- An agent can move the local `origin/main` ref (`git update-ref`, or
  `git fetch . +HEAD:refs/remotes/origin/main`) and so grant itself an exception,
  or make committed JavaScript count as already there.
- Files made by `cp`, `mv`, `sed`, `dd`, `ln`, archives, generators or any
  script. The command that makes them runs, but cannot also commit or push.
  Inside a repository the after-command report names them, and a commit or push
  in a later call is refused.
- A file name the text does not give: a loop variable over a pattern or a
  command's output, `read`, a positional argument, an unset variable or a `$(…)`
  result used as the whole name.
- A script run from a file, `source`, `find -exec`, `python -c`, `node -e`.
- A name that `xargs` reads from its input, when nothing is committed or pushed
  in the same call. The after-command report names the file.
- In a call that also commits, a change to the ignore rules that reveals ignored
  JavaScript.
- A variable set only if a condition holds, then used to name the folder.
- An alias defined earlier in the same command, or a shell alias.
- `gh api` writes, PowerShell, and tools not named in `hooks/hooks.json`, shells under other names among them
  (a notebook's bash kernel, for one).
- What a Monitor command leaves behind: it is checked before it starts only.
- A shallow clone cannot show what a branch added before the clone began.
- A disabled plugin, or an app that runs no hooks (`claude mcp serve`).
- A hook that times out blocks only where the app supports `onFailure`.
