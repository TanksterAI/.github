#!/usr/bin/env bash
# Give a Claude cloud session the tools Tankster repositories expect.
# Run it from the environment's setup script. What it installs stays in the
# environment snapshot; running processes and later clones do not, so git hooks
# come from a clone template and the `docker` command starts the daemon.
# Tools that use the Docker socket directly need `docker info` run first. Safe to run twice.
set -uo pipefail

NODE_MAJOR=26
LEFTHOOK_VERSION=2.3.3
ACTIONLINT_SHA=023070a287cd8cccd71515fedc843f1985bf96c436b7effaecce67290e7e0757
# The same gitleaks release security.yml runs in CI.
GITLEAKS_SHA=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb
failed=()
SUDO=""; [ "$(id -u)" -ne 0 ] && SUDO="sudo"

node_major() { node -p 'process.versions.node.split(".")[0]' 2>/dev/null; }

# Node replaces the preinstalled one in place, so PATH and global packages keep working.
install_node() {
  local d f rc prefix=/usr/local base="https://nodejs.org/dist/latest-v${NODE_MAJOR}.x"
  command -v node >/dev/null && prefix=$(dirname "$(dirname "$(command -v node)")")
  # The marker stays behind if a copy stops half way, so the next run repeats it.
  local marker="$prefix/.tankster-node-incomplete"
  [ "$(node_major)" = "$NODE_MAJOR" ] && [ ! -e "$marker" ] && return 0
  d=$(mktemp -d)
  (cd "$d" && curl -fsSL -O "$base/SHASUMS256.txt" &&
    f=$(grep -o "node-v[0-9.]*-linux-x64\.tar\.xz" SHASUMS256.txt | head -1) &&
    curl -fsSL -O "$base/$f" && grep " $f\$" SHASUMS256.txt | sha256sum -c - >/dev/null &&
    mkdir node && tar -xJf "$f" -C node --strip-components=1 --no-same-owner &&
    $SUDO touch "$marker" && $SUDO rm -rf "$prefix/lib/node_modules/npm" &&
    $SUDO cp -a --remove-destination node/bin node/include node/lib node/share "$prefix/" &&
    $SUDO rm -f "$marker")
  rc=$?; rm -rf "$d"; hash -r
  [ "$rc" -eq 0 ] && [ "$(node_major)" = "$NODE_MAJOR" ]
}

install_lefthook() {
  [ "$(lefthook version 2>/dev/null)" = "$LEFTHOOK_VERSION" ] && return 0
  local bin
  npm install -g "lefthook@$LEFTHOOK_VERSION" >/dev/null 2>&1 || return 1
  bin="$(npm prefix -g)/bin/lefthook"
  # With a /usr/local prefix this is already the destination.
  [ "$bin" = /usr/local/bin/lefthook ] || $SUDO ln -sfn "$bin" /usr/local/bin/lefthook || return 1
  hash -r
  [ "$(lefthook version 2>/dev/null)" = "$LEFTHOOK_VERSION" ]
}

release_tool() { # name version url sha256
  "$1" --version 2>/dev/null | grep -qF "$2" && return 0
  "$1" version 2>/dev/null | grep -qF "$2" && return 0
  local d; d=$(mktemp -d)
  (cd "$d" && curl -fsSL -o t.tgz "$3" && echo "$4  t.tgz" | sha256sum -c - >/dev/null &&
    tar -xzf t.tgz "$1" && $SUDO install -m 0755 "$1" /usr/local/bin/)
  local rc=$?; rm -rf "$d"; return $rc
}

# Git hooks without a per-clone step. Later clones get them from a template,
# existing clones are filled in here. They are ordinary .git/hooks files, so
# `lefthook install` replaces them safely. Only our own repositories' hook
# configuration is run: cloning someone else's must not execute it.
install_hooks() {
  local dir=/usr/local/share/tankster-git-template name repo
  $SUDO mkdir -p "$dir/hooks" || return 1
  for name in pre-commit prepare-commit-msg commit-msg pre-push; do
    $SUDO tee "$dir/hooks/$name" >/dev/null <<'HOOK' && $SUDO chmod 0755 "$dir/hooks/$name" || return 1
#!/bin/sh
# tankster-hook
case "$(git config --get remote.origin.url)" in
  https://github.com/TanksterAI/* | https://github.com/rishitank/* | git@github.com:TanksterAI/* | git@github.com:rishitank/* | \
  ssh://git@github.com/TanksterAI/* | ssh://git@github.com/rishitank/* | \
  ssh://git@github.com:22/TanksterAI/* | ssh://git@github.com:22/rishitank/*) ;;
  *) exit 0 ;;
esac
top=$(git rev-parse --show-toplevel) || exit 0
for config in "$top"/lefthook.* "$top"/.lefthook.* "$top"/.config/lefthook.*; do
  case "$config" in *.yml | *.yaml | *.toml | *.json | *.jsonc) ;; *) continue ;; esac
  [ -f "$config" ] || continue
  command -v lefthook >/dev/null || { echo "tankster-hook: lefthook is missing, checks skipped" >&2; exit 0; }
  exec lefthook run "$(basename "$0")" --no-auto-install "$@"
done
exit 0
HOOK
  done
  $SUDO git config --system init.templateDir "$dir" || return 1
  for repo in /home/claude/*/ "$HOME"/*/; do
    [ -d "$repo.git/hooks" ] || continue
    for name in "$dir"/hooks/*; do
      # Never replace a hook the repository has; refresh only ones put here before.
      if [ ! -e "$repo.git/hooks/${name##*/}" ] || grep -qx '# tankster-hook' "$repo.git/hooks/${name##*/}"; then
        cp "$name" "$repo.git/hooks/" || return 1
      fi
    done
  done
}

# The daemon does not survive the snapshot, so `docker` starts it when needed.
install_docker_starter() {
  command -v dockerd >/dev/null && [ -x /usr/bin/docker ] || return 0
  $SUDO tee /usr/local/bin/docker >/dev/null <<'WRAP' && $SUDO chmod 0755 /usr/local/bin/docker
#!/bin/sh
if [ -z "${DOCKER_HOST:-}" ] && ! /usr/bin/docker info >/dev/null 2>&1; then
  sudo=""; [ "$(id -u)" -ne 0 ] && sudo=sudo
  $sudo setsid sh -c 'exec dockerd >/var/log/dockerd.log 2>&1' </dev/null >/dev/null 2>&1 &
  for _ in $(seq 1 30); do /usr/bin/docker info >/dev/null 2>&1 && break; sleep 1; done
fi
exec /usr/bin/docker "$@"
WRAP
}

# The private design packages, with no token: rebuild the locked version from its
# tag (the session can already read the repository), and put it in npm's cache
# only when it is byte for byte what the lockfile names. `npm ci` is unchanged.
install_packages_tool() {
  $SUDO tee /usr/local/bin/tankster-packages >/dev/null <<'TOOL' && $SUDO chmod 0755 /usr/local/bin/tankster-packages
#!/usr/bin/env bash
# Usage: tankster-packages [package-lock.json ...]   (default: every clone's)
set -uo pipefail
# Inside a git hook these point at the repository being committed.
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE
repo_url=https://github.com/TanksterAI/design-system
src="${TANKSTER_DESIGN_SYSTEM:-$HOME/.cache/tankster/design-system}"
locks=("$@")
[ ${#locks[@]} -gt 0 ] ||
  mapfile -t locks < <(find /home/claude -maxdepth 4 -name package-lock.json -not -path '*/node_modules/*' 2>/dev/null)
[ ${#locks[@]} -gt 0 ] || exit 0
# npm refuses some commands inside a workspace project, so leave it first.
mapfile -t locks < <(realpath -e -- "${locks[@]}")
cd "$HOME" || exit 1

# One line for each private package any lockfile names: name version integrity
wanted=$(node -e '
  const fs = require("fs"), seen = new Set();
  for (const file of process.argv.slice(1)) {
    let lock;
    try { lock = JSON.parse(fs.readFileSync(file, "utf8")); } catch { console.error(`tankster-packages: cannot read ${file}, skipped`); continue; }
    for (const [path, p] of Object.entries(lock.packages ?? {})) {
      const name = path.split("node_modules/").pop();
      if (/^@tanksterai\/[a-z0-9-]+$/.test(name) && /^https:\/\/npm\.pkg\.github\.com\//.test(p.resolved ?? "") &&
          /^\d+\.\d+\.\d+$/.test(p.version) && /^sha512-[A-Za-z0-9+\/=]+$/.test(p.integrity ?? "")) seen.add(`${name} ${p.version} ${p.integrity}`);
    }
  }
  console.log([...seen].sort().join("\n"));
' "${locks[@]}") || exit 1
[ -n "$wanted" ] || exit 0

cached() { node -e '
  const path = require("path"), fs = require("fs");
  const [cache, integrity] = process.argv.slice(1);
  const hex = Buffer.from(integrity.slice(7), "base64").toString("hex");
  process.exit(fs.existsSync(path.join(cache, "_cacache/content-v2/sha512", hex.slice(0, 2), hex.slice(2, 4), hex.slice(4))) ? 0 : 1);
' "$(npm config get cache)" "$1"; }

# One preparation at a time: they share the clone.
mkdir -p "$(dirname "$src")" && exec 9>"$src.lock" && flock -w 600 9 || exit 1
failed=0
for version in $(echo "$wanted" | awk '{print $2}' | sort -uV); do
  need=$(while read -r name v integrity; do [ "$v" = "$version" ] && ! cached "$integrity" && echo "$name $integrity"; done <<<"$wanted")
  [ -n "$need" ] || continue
  [ -d "$src/.git" ] || git clone -q "$repo_url" "$src" || { echo "tankster-packages: cannot read $repo_url; attach it to the session" >&2; exit 1; }
  work=$(mktemp -d)
  if git -C "$src" fetch -q --force "$repo_url" "refs/tags/@tanksterai/css@$version:refs/tags/@tanksterai/css@$version" &&
    git -C "$src" -c core.hooksPath=/dev/null worktree add -q --detach "$work/src" "refs/tags/@tanksterai/css@$version" &&
    (cd "$work/src" && npm ci >/dev/null 2>&1 && npm run build >/dev/null 2>&1 &&
      mkdir ../out && npm pack --workspaces --pack-destination ../out --ignore-scripts >/dev/null 2>&1); then
    while read -r name integrity; do
      tarball="$work/out/$(echo "${name#@}" | tr / -)-$version.tgz"
      if [ "sha512-$(openssl dgst -sha512 -binary "$tarball" | base64 -w0)" = "$integrity" ] && npm cache add "$tarball" >/dev/null 2>&1; then
        echo "tankster-packages: $name@$version ready"
      else
        echo "tankster-packages: $name@$version did not match the lockfile" >&2; failed=1
      fi
    done <<<"$need"
  else
    echo "tankster-packages: could not build $version" >&2; failed=1
  fi
  git -C "$src" worktree remove --force "$work/src" 2>/dev/null; rm -rf "$work"
done
exit "$failed"
TOOL
}

# Makes plain `npm ci` and `npm install` work in any session: fetch what this
# project's lockfile needs first, then hand over to the real npm.
install_npm_shim() {
  local bin cli
  bin=$(dirname "$(command -v node)")
  cli="$(dirname "$bin")/lib/node_modules/npm/bin/npm-cli.js"
  [ -f "$cli" ] || return 1
  # Written beside it and renamed, so npm is never missing or half written.
  local new="$bin/.npm.tankster"
  printf '#!/bin/bash\n# tankster-npm\ncli=%q\n' "$cli" | $SUDO tee "$new" >/dev/null &&
    $SUDO tee -a "$new" >/dev/null <<'SHIM' && $SUDO chmod 0755 "$new" && $SUDO mv -f "$new" "$bin/npm"
# Read the arguments with npm's own option rules, so an option's value is never
# mistaken for the command. One line each: command, prefix, cache, userconfig,
# globalconfig. If npm's parser ever moves, nothing is prepared and npm runs.
# shellcheck disable=SC2016
mapfile -d '' -t parsed < <(node -e '
  const [npm, ...args] = process.argv.slice(1);
  const lib = (name) => require(`${npm}/node_modules/${name}`);
  const { definitions, shorthands } = lib("@npmcli/config/lib/definitions");
  const types = {}, short = { ...shorthands };
  for (const [key, def] of Object.entries(definitions)) {
    types[key] = def.type;
    if (def.short) short[def.short] = [`--${key}`];
  }
  const got = require(`${npm}/node_modules/nopt`)(types, short, args, 0);
  for (const value of [got.argv.remain[0], got.prefix, got.cache, got.userconfig, got.globalconfig]) process.stdout.write(`${value ?? ""}\0`);
' -- "${cli%/bin/npm-cli.js}" "$@" 2>/dev/null)
command=${parsed[0]:-} dir=${parsed[1]:-$PWD} config=()
[ -n "${parsed[1]:-}" ] && config+=("--prefix=${parsed[1]}")
[ -n "${parsed[2]:-}" ] && config+=("--cache=${parsed[2]}")
[ -n "${parsed[3]:-}" ] && config+=("--userconfig=${parsed[3]}")
[ -n "${parsed[4]:-}" ] && config+=("--globalconfig=${parsed[4]}")
case "$command" in
  ci | clean-install | install-clean | ic | isntall-clean | install | i | in | ins | add | install-ci-test | cit | install-test | it)
    if [ -z "${TANKSTER_PACKAGES_RUNNING:-}" ] && dir=$(cd "$dir" 2>/dev/null && pwd); then
      while [ "$dir" != / ] && [ ! -f "$dir/package-lock.json" ]; do dir=$(dirname "$dir"); done
      if grep -qs '"node_modules/@tanksterai/' "$dir/package-lock.json"; then
        # These options can move the cache: seed the one this command will read.
        cache=$(node "$cli" config get cache "${config[@]}" --workspaces=false 2>/dev/null)
        TANKSTER_PACKAGES_RUNNING=1 npm_config_cache=$cache tankster-packages "$dir/package-lock.json" >&2 || true
      fi
    fi
    ;;
esac
exec node "$cli" "$@"
SHIM
}

main() {
  local b
  install_node || failed+=(node)
  install_lefthook || failed+=(lefthook)
  command -v shellcheck >/dev/null || { $SUDO apt-get update -q >/dev/null 2>&1; $SUDO apt-get install -y -q shellcheck >/dev/null 2>&1; } || failed+=(shellcheck)
  release_tool actionlint 1.7.7 https://github.com/rhysd/actionlint/releases/download/v1.7.7/actionlint_1.7.7_linux_amd64.tar.gz "$ACTIONLINT_SHA" || failed+=(actionlint)
  release_tool gitleaks 8.30.1 https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_linux_x64.tar.gz "$GITLEAKS_SHA" || failed+=(gitleaks)
  b=$(printf '%s\n' /usr/lib/postgresql/*/bin/pg_ctl | sort -V | tail -1)
  if [ -x "$b" ]; then
    $SUDO ln -sf "$b" "${b%pg_ctl}initdb" /usr/local/bin/ || failed+=(postgresql)
  fi
  install_hooks || failed+=(hooks)
  install_docker_starter || failed+=(docker)

  { install_packages_tool && install_npm_shim && /usr/local/bin/tankster-packages; } || failed+=(packages)
  local status="session setup: ok"
  [ ${#failed[@]} -eq 0 ] || status="session setup: FAILED: ${failed[*]}"
  echo "$status" | $SUDO tee /var/log/tankster-setup.log
}

main </dev/null
exit 0
