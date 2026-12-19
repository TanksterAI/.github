# The standards sync GitHub App

The standards sync (`standards/sync/`) opens pull requests that bring thin config files in every
repository back in line with the organisation standards. It needs a credential that can push a branch
and open a pull request in any repository, and **nothing more**. This page is the exact manual setup.
Nothing here has been done: no App and no secret exists until the owner creates them.

It is deliberately a **new** App, separate from the settings reconciler described in
`github-app-migration.md`. It must never have what the reconciler has; the file lists what it withholds.

## Permissions: the minimum

The permissions are stated once, in [`standards/sync/app-permissions.json`](../standards/sync/app-permissions.json):
what is granted and at which level, what is withheld and why, the webhook setting, where the App may be installed and
the token action the workflow pins. Set exactly that, nothing else. A test fails if any page under `docs/` or
`standards/` repeats a value from that file, the manifest or the layout, so change the file and this page follows.

Two rules behind the file, which are the reasons rather than values: the App is deliberately a **new** one, separate
from the settings reconciler described in `github-app-migration.md`, and everything the file withholds stays withheld,
above all the permission that would let it write workflow files.

## Steps (about 15 minutes, once)

1. Organisation **Settings** -> Developer settings -> GitHub Apps -> **New GitHub App**.
2. **Name** `tankster-standards-sync` (add a suffix if taken). **Homepage URL**: the `TanksterAI/.github` repository URL.
3. Set the webhook as the file says (inactive).
4. Set the repository permissions from the file, nothing else. Create the App.
5. Note the **App ID** (a number, not secret).
6. **Install App** -> the organisation, on the repositories the file names. All of them, because the point is that a
   repository created next month is covered without anyone remembering to add it.
7. **Generate a private key.** A `.pem` downloads to your computer. This file is the credential.

## Where the private key goes

- **Never paste it into a chat**, an issue, a pull request or a commit, and do not ask an agent to read it.
- Put it in the **Keymaster** vault as a stored secret for the owner (suggested handle
  `secret://tankster/standards-sync-app-key`; the real handle is the owner's choice) so it has a
  recorded home, an audit trail and a rotation point. Use the Keymaster's own capture or add flow on your phone.
- Add it to the repository that runs the sync as an **Actions secret** through GitHub's own settings page
  (`TanksterAI/.github` -> Settings -> Secrets and variables -> Actions): the two names in the file's
  `actions_secrets` (the App ID, which may be a variable instead, and the whole `.pem`). GitHub encrypts it on entry. The Keymaster's
  sink currently writes Worker secrets, not Actions secrets, so this one step is a manual paste into GitHub by the
  owner, from the downloaded file. Then delete the downloaded `.pem` from the computer.
- Rotate by generating a new key on the App page, replacing both copies, then deleting the old key there.

## How a scheduled run or workflow uses it

The App mints a one-hour installation token per run, so nothing expires on a calendar:

The token action and its pinned ref are in the file (`token_action`); the workflow passes it the App ID and the
private key from the two secrets named there, with the repository owner, and uses the token it outputs for the clones,
the push and `gh api repos/<owner>/<repo>/pulls`.

The workflow that does this (weekly, plus the repository-created trigger) is a separate change. Its pull requests
are ordinary pull requests: they go through the repository's review gate and CI like any other, and the bot never
enables auto-merge itself. That it never pushes to a default branch is not something the App's permissions
guarantee, because pushing to branches is within what it is granted: it relies on an organisation ruleset that requires pull requests
and blocks direct pushes to default branches, with no bypass for the App.

## Checks after setup

- App page -> **Permissions & events** lists exactly the granted set in the file, and none of the withheld ones.
- A dry run (`node standards/sync/sync.mjs --target <clone> --check`) lists files and writes nothing.
- A deliberate test: try to push a change to `.github/workflows/x.yml` with the installation token to a scratch
  branch; it must be refused.
