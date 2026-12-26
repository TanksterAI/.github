#!/usr/bin/env bash
# Give a Claude cloud session the tools Tankster repositories expect. Safe to run twice.
set -uo pipefail
failed=()
SUDO=""; [ "$(id -u)" -ne 0 ] && SUDO="sudo"

# Node: the newest release of the line the repositories pin.
NODE_MAJOR="${NODE_MAJOR:-26}"
NODE_HOME="/opt/node${NODE_MAJOR}-tankster"
if [ "$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null)" != "$NODE_MAJOR" ]; then
  d=$(mktemp -d); base="https://nodejs.org/dist/latest-v${NODE_MAJOR}.x"
  (cd "$d" && curl -fsSL -O "$base/SHASUMS256.txt" &&
    f=$(grep -o "node-v[0-9.]*-linux-x64\.tar\.xz" SHASUMS256.txt | head -1) &&
    curl -fsSL -O "$base/$f" && grep " $f\$" SHASUMS256.txt | sha256sum -c - &&
    $SUDO mkdir -p "$NODE_HOME" && $SUDO tar -xJf "$f" -C "$NODE_HOME" --strip-components=1 --no-same-owner) || failed+=(node)
  rm -rf "$d"
  # Put it ahead of the preinstalled Node, whatever PATH a later shell starts with.
  old=$(dirname "$(command -v node)")
  [ -x "$NODE_HOME/bin/node" ] && for t in node npm npx; do $SUDO ln -sfn "$NODE_HOME/bin/$t" "$old/$t"; done
fi
hash -r

command -v lefthook >/dev/null || { npm install -g lefthook >/dev/null 2>&1 && $SUDO ln -sfn "$(npm prefix -g)/bin/lefthook" /usr/local/bin/lefthook; } || failed+=(lefthook)
command -v shellcheck >/dev/null || { $SUDO apt-get install -y -q shellcheck >/dev/null 2>&1 || { $SUDO apt-get update -q >/dev/null 2>&1 && $SUDO apt-get install -y -q shellcheck >/dev/null 2>&1; }; } || failed+=(shellcheck)
for b in /usr/lib/postgresql/*/bin/pg_ctl; do [ -x "$b" ] && $SUDO ln -sf "$b" "${b%pg_ctl}initdb" /usr/local/bin/; done

# Scanners CI runs, from their releases, checked against the published checksums.
release_tool() { # name repo version asset checksums
  command -v "$1" >/dev/null && return 0
  local d base="https://github.com/$2/releases/download/v$3"; d=$(mktemp -d)
  (cd "$d" && curl -fsSL -O "$base/$4" && curl -fsSL -o sums "$base/$5" && grep " $4\$" sums | sha256sum -c - >/dev/null &&
    tar -xzf "$4" "$1" && $SUDO install -m 0755 "$1" /usr/local/bin/) || failed+=("$1")
  rm -rf "$d"
}
release_tool actionlint rhysd/actionlint 1.7.7 actionlint_1.7.7_linux_amd64.tar.gz actionlint_1.7.7_checksums.txt
release_tool gitleaks gitleaks/gitleaks 8.24.0 gitleaks_8.24.0_linux_x64.tar.gz gitleaks_8.24.0_checksums.txt

# Docker is installed but not running.
if command -v dockerd >/dev/null && ! docker info >/dev/null 2>&1; then
  $SUDO sh -c 'nohup dockerd >/var/log/dockerd.log 2>&1 &'
  for _ in $(seq 1 30); do docker info >/dev/null 2>&1 && break; sleep 1; done
  docker info >/dev/null 2>&1 || failed+=(docker)
fi

# Run a repository's own hooks in every clone that declares them.
for repo in "${1:-$HOME}"/*/ /home/claude/*/; do
  [ -d "$repo.git" ] || continue
  # Full history, so merges, bisects and hooks behave as in a normal clone.
  [ "$(git -C "$repo" rev-parse --is-shallow-repository)" = true ] && { git -C "$repo" fetch -q --unshallow origin || failed+=("history:$repo"); }
  ls "$repo"lefthook.y*ml >/dev/null 2>&1 && { (cd "$repo" && lefthook install >/dev/null) || failed+=("hooks:$repo"); }
done

[ ${#failed[@]} -eq 0 ] && echo "session setup: ok" || echo "session setup: failed: ${failed[*]}"
exit 0
