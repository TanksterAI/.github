# Trunk-based development and XP, as enforceable practice

These are the working rules for every Tankster AI repository. Each rule says
which check enforces it and which part is a judgement that only a reviewer can
make. The mechanical checks are one script, `standards/pr-policy/pr_policy.py`,
run in CI by the reusable workflow `.github/workflows/pr-policy.yml` and by hand
on your own machine, so a pass locally is a pass in CI.

## The numbers

Every number, label name, exclude list and exempt author lives in
`standards/pr-policy/limits.json`, and nowhere else. This page deliberately
repeats none of them: read the file. A repository tunes them in
`.github/pr-policy.json` (below). The checks are size, branch age, tests with
change, a coverage ratchet and a weak test-first signal; the script's docstring
in `standards/pr-policy/pr_policy.py` defines each one.

The size rule counts **hand-written source lines**:

- Blank lines, whitespace-only changes (re-indenting, trailing spaces, a line
  ending conversion) and comment-only lines do not count. A line of code with a
  trailing comment does. Comment syntax per language is the `comment_syntax`
  table in `limits.json`; a language it does not list has no comments, so every
  non-blank line counts. A docstring is a string, so it counts. Anything the
  script cannot read, decode or fit under the size cap in `limits.json` counts
  as source: the rule fails conservative, never towards "comment".
- Each changed line is looked up in the file as it is at the head (added lines)
  or at the merge base (removed lines), so a changed line inside an unchanged
  block comment is a comment and a line that opens or closes a block with code
  on it is source.
- Snapshots, generated files and lockfiles never count toward the source
  limit, whatever they hold. Tests, docs and fixtures that are not code do not
  either. A source file in a directory called `fixtures`, `docs` or `tests`
  still counts. The groups are under `non_source` in `limits.json`, and which of
  them apply to code is `non_source_code_groups`.
- A test is a test-named file (`x.test.ts`, `test_x.py` and the like) or a file
  in a test directory at the repository root. A directory name deeper in the
  tree does not make code a test.
- A file whose name matches `generated_by_marker` in `limits.json` is treated as
  generated only when its first lines carry a generator's marker. Coverage and
  vendored directories are excluded only where `exclude` anchors them, and a
  minified file has no exemption: it has few lines, so it costs little.
- A pure rename moves no lines and costs nothing, which is deliberate; a
  rename with edits costs the edited lines. Deleting code costs the lines it
  removes, because a large deletion is as hard to review as a large addition.
- The classifier fails conservative. A block comment still open at the end of
  the file, or one opened after code on its line, makes the rest of that file
  source: the script cannot be sure what follows, so it does not guess
  "comment". So does the first JSX tag, and a PHP, Ruby or SQL string that runs
  past its line (or a heredoc). The same goes for a file it cannot read, decode
  or size-check. A file whose lines it cannot find counts git's own figure.
- Regex literals and nested templates (JavaScript and TypeScript), strings
  continued with a backslash, raw strings (`r#"..."#` in Rust),
  triple-quoted strings (Kotlin, Java text blocks, Python) and shell heredocs are
  tracked, so a line-comment marker or block-comment opener inside them is code.
- A separate ceiling bounds the total of everything else that is not excluded,
  comments, blanks and docs included, so a huge comment or docs change is still
  caught. A `-diff` or `binary` attribute in `.gitattributes` does not hide
  text. A file costs nothing as binary only when git calls it binary, it is not
  a source-extension file and it does not decode as UTF-8; a NUL byte alone does
  not make a text file binary.
- Deleting a whole file costs the lines it removes, as a large deletion is as
  hard to review as a large addition.

The plan's smaller target is recorded as `target_` keys in `limits.json` and is
never enforced.

## Lanes: advisory until CI minutes return

CI minutes are unavailable for now, so every check ships dark.

| Lane | Behaviour |
| --- | --- |
| `off` (default) | Nothing runs. The job is skipped before it takes a runner, so it costs no minutes |
| `advisory` | Reports every finding as a warning and always exits 0 |
| `enforce` | Exits non-zero on a violation of a rule switched on in `enforced_rules` (`limits.json`) or on a broken repository file (other rules are reported as notes), with a different code if the checks could not run (the script's docstring lists them). Test-first findings never fail, in any lane |

The lane is the stricter of the workflow's `lane` input and the org variable
`CI_QUALITY_LANE`. An empty or unset value means `off`. Any other value that is
not `off`, `advisory` or `enforce` (a typo such as `enforec`) is an error: the
job runs, stops with the error code, says why and turns the check red, so a
misspelt lane cannot quietly switch a check off. To switch the whole org on when minutes return, set the variable; no
repository changes. To enforce one repository, pass `lane: enforce` from its
caller. Until minutes return, run the same script locally:

```sh
python3 standards/pr-policy/pr_policy.py check --base origin/main --head HEAD --lane advisory
```

A repository tunes the numbers in `.github/pr-policy.json`. That file is read
from the **base** commit, so a pull request cannot loosen the bar it is judged
by. If the base's file is itself broken, every pull request stops with the error
code except one that only repairs it: it changes nothing else, the new file is
valid, and every limit the old one set is still there and no looser. A repository may **only tighten**: a numeric limit above the org's is
ignored with a note, and a limit must be a finite number greater than 0 (an
error in the enforce lane, ignored with a note in advisory). A huge integer
that does not fit a float counts as not finite. `max_changed_files` is null in
the org (no limit), so a repository may set a positive whole number, but it may
not set `null`: null is rejected as malformed, and omitting the key keeps the
org value. A repository's `coverage_floor` can only raise the org's; if the base
repository file sets a floor, lowering or removing it is a violation. An org
floor applies without any repository file.

A key that could exclude files, switch a check off or exempt an author
(`trunk`, `require_test_change`, `tdd_evidence`, `exempt_authors`,
`extra_exclude`) is read and ignored with a note; it never changes what is
checked. `extra_exclude` was removed on the owner's decision of 19 December: a
repository may not hide code from the size rule.

The accepted keys are the `CONFIG_TYPES` table in
`standards/pr-policy/pr_policy.py` (the script rejects unknown ones), not the
keys of `limits.json`.

The pull request's own copy of the file is held to the same rules: lowering
`coverage_floor`, a floor that is not a number from 0 to 100, a floor above the
measured coverage, an unknown key or a limit that is not finite and positive are
violations. A malformed file (`config`) always blocks in enforce, so a pull
request cannot merge a file the checker would reject afterwards. The coverage
floor violations block only while `coverage` is switched on in `enforced_rules`;
otherwise they are reported as notes.

`.github/pr-policy.json` belongs under CODEOWNERS, so a change to the bar needs
the owner. That is an owner step in each repository, not something this script
can do.

## The rules, and what enforces each

| Practice | Rule | Enforced by |
| --- | --- | --- |
| **Short-lived branches** | Branches are short-lived (limit in `limits.json`). Merge small and often | `branch-age`: oldest commit on the branch against the base. Waivable with a label and a reason (see Waivers) |
| **No long-lived branches** | The only long-lived branches are `main` and, where a repo documents it, `develop`. Anything else is merged or deleted | `branch-age` on every branch. Only a release is exempt, and only from this rule: a pull request between the two long-lived branches named in `release_routes`, both in this repository, not a fork. No other branch is exempt by name, because whoever opens the pull request chooses the name. The nightly branch prune and "Automatically delete head branches" clean up after merge |
| **Small pull requests** | Keep pull requests small: hand-written source lines, with a ceiling on the total (both in `limits.json`). One thing per pull request | `size`. Waivable with a label and a reason (see Waivers); some bot authors are exempt (list in `limits.json`), but only while every commit is the bot's own |
| **Tests with change** | If source changes, a test changes in the same pull request | `tests-with-change`. Rust inline `#[cfg(test)]` or `#[test]` additions count. Waivable with a label and a reason (see Waivers); the body-line waiver counts in the advisory lane only |
| **Red, green, refactor** | Write the failing test first, make it pass, then clean up | `tdd-evidence`, a note only: it flags a branch whose tests all arrive after the source. The real practice is a reviewer's judgement |
| **Coverage ratchet** | Coverage never goes down. Raise the floor whenever you are above it | `coverage`: measured against the floor and the base. A figure that is given but unusable is a violation. `pr_policy.py ratchet --coverage N` raises the floor and refuses to lower it |
| **Continuous integration** | `main` is always releasable. A pull request merges only on a green gate | The required `ci-gate` status (already in use) |
| **Integrate to the repo's trunk** | Pull requests target `main`, or `develop` where the repo's convention says so. A release is a `develop` to `main` pull request | A ruleset on the default branch (below). Not a script |
| **Pair with the reviewer agent** | Every pull request is read by Tankster Cerberus Review and an independent Claude review, and its findings are fixed before merge | The required Cerberus status check, which is how the org enforces review today. Fixing findings is a reviewer's judgement |
| **Feature flags, not long branches** | Unfinished work ships behind a flag (Cloudflare Flagship), not on a branch | Nothing checks it. `branch-age` is the pressure that makes it necessary |
| **Refactor safely** | Property tests and diff-scoped mutation testing guard a refactor | Separate checks in the standards, not this one |

## What GitHub rulesets can and cannot enforce on this plan

From the standards research (19 Dec 2026). The org is on **Team**, so org
rulesets work for public and private repos in the org. Personal repos are on
Free: **private** ones get no rulesets and no branch protection at all, and a
public repo gets both rulesets and protected branches. Check the plan once with
`gh api orgs/TanksterAI --jq .plan.name`.

**Can enforce, natively:**

- Pull request required before merging, with approvals, code owner review,
  last-pusher approval, resolved conversations and allowed merge types. The org
  ruleset allows squash and merge commits; a repository's own ruleset may narrow
  that, and they differ: most allow only squash, while `main` of
  tankster-ai-public allows only merge commits. Read the rules that apply with
  `gh api repos/OWNER/REPO/rules/branches/main`.
- Required status checks, strict or loose. This is the gate every check above
  hangs on.
- Linear history, blocked force pushes, restricted deletions, restricted
  creates and updates, signed commits.
- A coverage rule ("Restrict code coverage", in public preview), a candidate to
  back the coverage ratchet once it is generally available.

**Cannot enforce, so a check does:**

- Pull request size, branch age, tests changed with source, test-first order,
  and pull request title format. GitHub has no native rule for any of them.
  This is why `pr_policy.py` exists.
- Anything on a private repo on Free.

**Unresolved, to verify per org before relying on them:** push rulesets
(file path, extension and size limits) and the commit-metadata and branch-name
rules. The docs disagree about which plan includes them. Test with
`gh api orgs/TanksterAI/rulesets` and a scratch repo.

**A required check that is skipped counts as passing.** While the lane is off
the job is skipped, so listing it as required changes nothing until the lane is
on.

## Waivers

The waiver labels, the reason line's prefix, its minimum length and the
placeholder words it rejects are all in `standards/pr-policy/limits.json`. In
the enforce lane a waiver label counts only if the pull request body also has a
usable reason line in that format. The reason is printed in the run output and
the step summary in full, stripped of control characters. A label without a usable
reason does not waive: the violation stands as if the label were absent, and
fails the run if that rule is switched on in `enforced_rules`. The older
body-line waiver (its prefix is `waive_body_prefix` in the same file) is ignored
in enforce; in the advisory lane it still waives, with its reason printed, and a
label without a reason waives with a note saying enforce would not.

What counts as a reason is measured on the text as written: invisible characters
(zero-width, control, spaces) do not count toward the length, and a reason made of one
repeated character or word is refused. The thresholds are in `limits.json`. A reason
line inside a code fence, an HTML comment or an indented block is ignored, since a
reviewer does not read those as prose.

Known gaps, tracked as follow-ups:

- A repository can loosen its own config in two steps (the first change is judged
  by the old base, the second by the new one).
- The coverage figures are supplied by the calling workflow, not measured here.
- A bot's commits are recognised by their git author and committer, which anyone
  with push access can forge. The script has no network, so it cannot ask GitHub.
- A comment-like line inside a multi-line YAML scalar counts as a comment, and a
  hand-written file under a snapshot or `node_modules` directory is excluded.
- Characters outside ASCII in a printed reason appear as question marks.

The caller must subscribe to `labeled`, `unlabeled` and `edited` as well as the
defaults, so a waiver added (or removed) after the first run re-evaluates:

```yaml
on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review, labeled, unlabeled, edited]
```

**Without a second person the waiver is an audit trail, not a control.** The
organisation has one human, so a "someone other than the author" rule cannot
apply: whoever opens the pull request, an agent or the owner, can add the label
and the reason. What the reason line buys is a recorded, visible justification
in every run. What makes the check itself mandatory is a required-workflow
ruleset that lists `pr-policy`; without one, the check can simply be skipped or
ignored.

## What the checks do not do

- They do not run your tests or measure coverage. A caller passes the measured
  figure in (`coverage`, `coverage-base`); with none, the coverage check is
  skipped and says so.
- They do not read the changes' meaning. Test-first and "one thing per pull
  request" stay with the reviewer.
- A pull request's labels and body can waive `size`, `branch-age` and
  `tests-with-change`.
  That is deliberate and visible: every waiver is printed in the run. See Waivers.
- They never execute repository code. The workflow reads git data only, passes
  every pull request field through the environment, and prints nothing from
  that text without stripping control characters.
