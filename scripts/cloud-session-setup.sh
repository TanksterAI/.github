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
      # Never replace a hook the repository already has.
      [ -e "$repo.git/hooks/${name##*/}" ] || cp "$name" "$repo.git/hooks/" || return 1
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

  local status="session setup: ok"
  [ ${#failed[@]} -eq 0 ] || status="session setup: FAILED: ${failed[*]}"
  echo "$status" | $SUDO tee /var/log/tankster-setup.log
}

main </dev/null
exit 0
