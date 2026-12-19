# Trunk-based development and XP, as enforceable practice

These are the working rules for every Tankster AI repository. Each rule says
which check enforces it and which part is a judgement that only a reviewer can
make. The mechanical checks are one script, `standards/pr-policy/pr_policy.py`,
run in CI by the reusable workflow `.github/workflows/pr-policy.yml` and by hand
on your own machine, so a pass locally is a pass in CI.

## The numbers

Owner decisions, in `standards/pr-policy/limits.json`:

| Rule | Default |
| --- | --- |
| Pull request size | at most 400 changed lines (added plus removed). Lockfiles, generated files and vendored files do not count (`dist/` and `build/` only at the repository root, so source under `src/build/` is counted) |
| Branch age | at most 2 days since the first commit on the branch (author date, so a rebase does not reset it) |
| Tests with change | a change to source code changes a test file |
| Coverage | never below the repo's floor, and never below the base. The floor only ever goes up |
| Test first | a weak signal only: tests committed before or with the source |

## Lanes: advisory until CI minutes return

CI minutes are unavailable until 1 January, so every check ships dark.

| Lane | Behaviour |
| --- | --- |
| `off` (default) | Nothing runs. The job is skipped before it takes a runner, so it costs no minutes |
| `advisory` | Reports every finding as a warning and always exits 0 |
| `enforce` | Exits 1 on a violation, 2 if the checks could not run. Test-first findings never fail, in any lane |

The lane is the stricter of the workflow's `lane` input and the org variable
`CI_QUALITY_LANE`. Anything else, including an empty or unreadable value, means
`off`. To switch the whole org to advisory on 1 January, set the variable; no
repository changes. To enforce one repository, pass `lane: enforce` from its
caller. Until minutes return, run the same script locally:

```sh
python3 standards/pr-policy/pr_policy.py check --base origin/main --head HEAD --lane advisory
```

A repository tunes the numbers in `.github/pr-policy.json`. That file is read
from the **base** commit, so a pull request cannot loosen the bar it is judged
by, and lowering `coverage_floor` is itself a violation.

```json
{ "max_changed_lines": 400, "coverage_floor": 82.5, "extra_exclude": ["src/schema/*.sql"] }
```

## The rules, and what enforces each

| Practice | Rule | Enforced by |
| --- | --- | --- |
| **Short-lived branches** | A branch lives at most 2 days. Merge small and often | `branch-age`: oldest commit on the branch against the base |
| **No long-lived branches** | The only long-lived branches are `main` and, where a repo documents it, `develop`. Anything else is merged or deleted | `branch-age` on every branch. No branch is exempt by name, because the branch name is chosen by whoever opens the pull request. The nightly branch prune and "Automatically delete head branches" clean up after merge |
| **Small pull requests** | At most 400 changed lines. One thing per pull request | `size`. Waived by the `size/override` label, and exempt for Renovate and the standards sync bot |
| **Tests with change** | If source changes, a test changes in the same pull request | `tests-with-change`. Rust inline `#[cfg(test)]` or `#[test]` additions count. Waived by the `no-test-needed` label or a body line `no-test-needed: <reason>` |
| **Red, green, refactor** | Write the failing test first, make it pass, then clean up | `tdd-evidence`, a note only: it flags a branch whose tests all arrive after the source. The real practice is a reviewer's judgement |
| **Coverage ratchet** | Coverage never goes down. Raise the floor whenever you are above it | `coverage`: measured against the floor and the base. `pr_policy.py ratchet --coverage N` raises the floor and refuses to lower it |
| **Continuous integration** | `main` is always releasable. A pull request merges only on a green gate | The required `ci-gate` status (already in use) |
| **Integrate to the repo's trunk** | Pull requests target `main`, or `develop` where the repo's convention says so. A release is a `develop` to `main` pull request | A ruleset on the default branch (below). Not a script |
| **Pair with the reviewer agent** | Every pull request is read by Tankster Cerberus Review and an independent Claude review, and its findings are fixed before merge | The required Cerberus status check, which is how the org enforces review today. Fixing findings is a reviewer's judgement |
| **Feature flags, not long branches** | Unfinished work ships behind a flag (Cloudflare Flagship), not on a branch | Nothing checks it. `branch-age` is the pressure that makes it necessary |
| **Refactor safely** | Property tests and diff-scoped mutation testing guard a refactor | Separate checks in the standards, not this one |

## What GitHub rulesets can and cannot enforce on this plan

From the standards research (19 Dec 2026). The org is on **Team**, so org
rulesets work for public and private repos in the org. Personal repos are on
Free: **private** ones get no rulesets and no branch protection at all, and a
public repo gets rulesets only. Check the plan once with
`gh api orgs/TanksterAI --jq .plan.name`.

**Can enforce, natively:**

- Pull request required before merging, with approvals, code owner review,
  last-pusher approval, resolved conversations and allowed merge types
  (the org is squash-only).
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

## What the checks do not do

- They do not run your tests or measure coverage. A caller passes the measured
  figure in (`coverage`, `coverage-base`); with none, the coverage check is
  skipped and says so.
- They do not read the changes' meaning. Test-first and "one thing per pull
  request" stay with the reviewer.
- A pull request's labels and body can waive `size` and `tests-with-change`.
  That is deliberate and visible: every waiver is printed in the run.
- They never execute repository code. The workflow reads git data only, passes
  every pull request field through the environment, and prints nothing from
  that text without stripping control characters.
