# The standards sync GitHub App

The standards sync (`standards/sync/`) opens pull requests that bring thin config files in every
repository back in line with the organisation standards. It needs a credential that can push a branch
and open a pull request in any repository, and **nothing more**. This page is the exact manual setup.
Nothing here has been done: no App and no secret exists until the owner creates them.

It is deliberately a **new** App, separate from the settings reconciler described in
`github-app-migration.md`. The reconciler has Administration; this one must never have it.

## Permissions: the minimum

| Repository permission | Level | Why |
|---|---|---|
| Contents | Read and write | read the default branch, push the `standards/sync` branch |
| Pull requests | Read and write | open and update the sync pull request |
| Metadata | Read-only | mandatory; GitHub adds it automatically |

Everything else stays at **No access**, and above all:

- **Workflows: No access.** The sync never writes workflow files. With this permission off, GitHub itself rejects
  a push that touches `.github/workflows/`, a second guard behind the allow-list in `sync.mjs`.
- No Administration, Secrets, Actions, Environments, Pages, Issues or organisation permissions.
- **Webhook: not active.** The App only makes calls outward.
- **Where can this App be installed:** only on this account.

## Steps (about 15 minutes, once)

1. Organisation **Settings** -> Developer settings -> GitHub Apps -> **New GitHub App**.
2. **Name** `tankster-standards-sync` (add a suffix if taken). **Homepage URL**: the `TanksterAI/.github` repository URL.
3. Untick **Webhook -> Active**.
4. Set the repository permissions above, nothing else. Create the App.
5. Note the **App ID** (a number, not secret).
6. **Install App** -> the organisation -> **All repositories**. All, because the point is that a repository created next
   month is covered without anyone remembering to add it.
7. **Generate a private key.** A `.pem` downloads to your computer. This file is the credential.

## Where the private key goes

- **Never paste it into a chat**, an issue, a pull request or a commit, and do not ask an agent to read it.
- Put it in the **Keymaster** vault as a stored secret for the owner (suggested handle
  `secret://tankster/standards-sync-app-key`; the real handle is the owner's choice) so it has a
  recorded home, an audit trail and a rotation point. Use the Keymaster's own capture or add flow on your phone.
- Add it to the repository that runs the sync as an **Actions secret** through GitHub's own settings page
  (`TanksterAI/.github` -> Settings -> Secrets and variables -> Actions): `STANDARDS_APP_ID` (the number, may be a
  variable instead) and `STANDARDS_APP_PRIVATE_KEY` (the whole `.pem`). GitHub encrypts it on entry. The Keymaster's
  sink currently writes Worker secrets, not Actions secrets, so this one step is a manual paste into GitHub by the
  owner, from the downloaded file. Then delete the downloaded `.pem` from the computer.
- Rotate by generating a new key on the App page, replacing both copies, then deleting the old key there.

## How a scheduled run or workflow uses it

The App mints a one-hour installation token per run, so nothing expires on a calendar:

```yaml
      - uses: actions/create-github-app-token@v2
        id: app-token
        with:
          app-id: ${{ secrets.STANDARDS_APP_ID }}
          private-key: ${{ secrets.STANDARDS_APP_PRIVATE_KEY }}
          owner: ${{ github.repository_owner }}
      # then, per target repository:
      #   git clone "https://x-access-token:${TOKEN}@github.com/TanksterAI/<repo>.git" and run
      #   node standards/sync/sync.mjs --target <clone> --write
      #   commit to branch standards/sync, push, and open the pull request with
      #   gh api repos/TanksterAI/<repo>/pulls   (GH_TOKEN: ${{ steps.app-token.outputs.token }})
```

The workflow that does this (weekly, plus the repository-created trigger) is a separate change. Its pull requests
are ordinary pull requests: they go through the repository's review gate and CI like any other, and the bot never
enables auto-merge itself. That it never pushes to a default branch is not something the App's permissions
guarantee, because Contents write allows it: it relies on an organisation ruleset that requires pull requests
and blocks direct pushes to default branches, with no bypass for the App.

## Checks after setup

- App page -> **Permissions & events** lists only Contents, Pull requests and Metadata, and **Workflows** is absent.
- A dry run (`node standards/sync/sync.mjs --target <clone> --check`) lists files and writes nothing.
- A deliberate test: try to push a change to `.github/workflows/x.yml` with the installation token to a scratch
  branch; it must be refused.
