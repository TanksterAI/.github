# Agent instructions

These rules apply to every coding agent working in this repository (Claude Code,
Claude Cowork, and any other). They exist so that work that does not fit the
organisation's standards is caught before it is written, not at the pull request.

1. **Run the preflight first.** Before you change anything, run
   `node standards/check/check.mjs --preflight`. It says whether the working
   tree, branch and tooling meet the standards. If it fails, fix that before you start.
2. **Keep diffs small.** A pull request must stay under the organisation's
   pull request size limit (see the shared CONTRIBUTING). Split work into several
   small changes as you go. Do not build one large change and discover the limit when
   you open the pull request. `node standards/check/check.mjs --size-alarm` shows where you stand.
3. **Run `node standards/check/check.mjs --fast` before every commit.**
4. Tests come with the change. New behaviour needs a test that fails without it.
5. Do not edit `.github/standards.lock` or the files it tracks by hand; the
   standards sync owns them. Change the standard in the organisation's shared
   repository instead. The sync never writes workflow files: change a workflow
   through a pull request that the repository's owner reviews.
6. No secrets in the repository, ever.

If `standards/check/check.mjs` is not in this repository, fetch it from the
organisation's shared repository (`TanksterAI/.github`, `standards/check/`) and
ask the owner how it should be installed.

The organisation's rules: https://github.com/TanksterAI/.github
