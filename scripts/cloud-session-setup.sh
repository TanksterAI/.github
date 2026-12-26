#!/usr/bin/env bash
# Give a Claude cloud session the tools Tankster repositories expect.
# Run it from the environment's setup script. What it installs stays in the
# environment snapshot; running processes and later clones do not, so git hooks
# and Docker are wired to start themselves on first use. Safe to run twice.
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
  [ "$(node_major)" = "$NODE_MAJOR" ] && return 0
  local d f prefix=/usr/local base="https://nodejs.org/dist/latest-v${NODE_MAJOR}.x"
  command -v node >/dev/null && prefix=$(dirname "$(dirname "$(command -v node)")")
  d=$(mktemp -d)
  (cd "$d" && curl -fsSL -O "$base/SHASUMS256.txt" &&
    f=$(grep -o "node-v[0-9.]*-linux-x64\.tar\.xz" SHASUMS256.txt | head -1) &&
    curl -fsSL -O "$base/$f" && grep " $f\$" SHASUMS256.txt | sha256sum -c - >/dev/null &&
    mkdir node && tar -xJf "$f" -C node --strip-components=1 --no-same-owner &&
    $SUDO rm -rf "$prefix/lib/node_modules/npm" && $SUDO cp -a node/bin node/include node/lib node/share "$prefix/")
  rm -rf "$d"; hash -r
  [ "$(node_major)" = "$NODE_MAJOR" ]
}

release_tool() { # name version url sha256
  "$1" --version 2>/dev/null | grep -qF "$2" && return 0
  "$1" version 2>/dev/null | grep -qF "$2" && return 0
  local d; d=$(mktemp -d)
  (cd "$d" && curl -fsSL -o t.tgz "$3" && echo "$4  t.tgz" | sha256sum -c - >/dev/null &&
    tar -xzf t.tgz "$1" && $SUDO install -m 0755 "$1" /usr/local/bin/)
  local rc=$?; rm -rf "$d"; return $rc
}

# Git hooks for every clone, made before or after this runs: a repository with a
# lefthook file runs it; any other hook a repository has still runs.
install_hooks() {
  local dir=/usr/local/share/tankster-hooks name
  $SUDO mkdir -p "$dir" || return 1
  $SUDO tee "$dir/dispatch" >/dev/null <<'HOOK'
#!/bin/sh
name=$(basename "$0")
top=$(git rev-parse --show-toplevel 2>/dev/null)
# Not `ls a b`: it fails when either pattern matches nothing.
for config in "$top"/lefthook.yml "$top"/lefthook.yaml "$top"/.lefthook.yml "$top"/.lefthook.yaml; do
  [ -n "$top" ] && [ -f "$config" ] && exec lefthook run "$name" --no-auto-install "$@"
done
own="$(git rev-parse --git-common-dir)/hooks/$name"
[ -x "$own" ] && exec "$own" "$@"
exit 0
HOOK
  $SUDO chmod 0755 "$dir/dispatch"
  for name in pre-commit prepare-commit-msg commit-msg post-commit pre-merge-commit pre-rebase post-checkout post-merge post-rewrite pre-push; do
    $SUDO ln -sfn dispatch "$dir/$name" || return 1
  done
  $SUDO git config --system core.hooksPath "$dir"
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

main() {
  local b
  install_node || failed+=(node)
  [ "$(lefthook version 2>/dev/null)" = "$LEFTHOOK_VERSION" ] ||
    { npm install -g "lefthook@$LEFTHOOK_VERSION" >/dev/null 2>&1 &&
      $SUDO ln -sfn "$(npm prefix -g)/bin/lefthook" /usr/local/bin/lefthook; } || failed+=(lefthook)
  command -v shellcheck >/dev/null || { $SUDO apt-get update -q >/dev/null 2>&1; $SUDO apt-get install -y -q shellcheck >/dev/null 2>&1; } || failed+=(shellcheck)
  release_tool actionlint 1.7.7 https://github.com/rhysd/actionlint/releases/download/v1.7.7/actionlint_1.7.7_linux_amd64.tar.gz "$ACTIONLINT_SHA" || failed+=(actionlint)
  release_tool gitleaks 8.30.1 https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_linux_x64.tar.gz "$GITLEAKS_SHA" || failed+=(gitleaks)
  for b in /usr/lib/postgresql/*/bin/pg_ctl; do
    [ -x "$b" ] && $SUDO ln -sf "$b" "${b%pg_ctl}initdb" /usr/local/bin/
  done
  install_hooks || failed+=(hooks)
  install_docker_starter || failed+=(docker)

  if [ ${#failed[@]} -eq 0 ]; then echo "session setup: ok"; else echo "session setup: FAILED: ${failed[*]}"; fi
}

main </dev/null
exit 0
