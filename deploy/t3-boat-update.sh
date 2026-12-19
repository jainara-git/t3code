#!/usr/bin/env bash
set -euo pipefail

root="${HOME}/t3code"
# systemd user services do not read the shell profile. Fresh Vite+ installs put
# vp in ~/.local/share/vite-plus/bin; older installs use ~/.vite-plus/bin.
export PATH="${HOME}/.local/bin:${HOME}/.vite-plus/bin:${HOME}/.local/share/vite-plus/bin:/usr/local/bin:${PATH}"

stamp="${HOME}/.t3/boat-built-commit"

need() {
  if ! command -v "$1" >/dev/null; then
    echo "$1 is not on PATH. Install Vite+ and open a new shell, then rerun the update."
    exit 1
  fi
}

cd "$root"
git fetch origin main
current="$(git rev-parse HEAD)"
target="$(git rev-parse origin/main)"
if [ "$current" = "$target" ] && [ -f "$stamp" ] && [ "$(cat "$stamp")" = "$current" ]; then
  exit 0
fi
if [ "$current" != "$target" ]; then
  if ! git merge-base --is-ancestor "$current" "$target"; then
    echo "Local checkout is not a fast-forward of origin/main. Leaving the running server alone."
    exit 1
  fi
  git pull --ff-only origin main
fi

need vp
need node
vp i
vp run --filter @t3tools/web build
node apps/server/scripts/cli.ts build
systemctl --user restart t3-boat.service
mkdir -p "${HOME}/.t3"
git rev-parse HEAD > "$stamp"
