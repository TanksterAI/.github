# Fixtures for the @v1 guard in `workflows-lint.yml`

`self-check.yml` runs the guard's own script, taken from `workflows-lint.yml`,
in this directory. The line after every `# expect-flag-next` comment must be
reported, and no other line may be. These files are never run as workflows:
GitHub only runs the ones in the repository's top-level `.github/workflows`.
