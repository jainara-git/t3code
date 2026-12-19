#!/usr/bin/env bash
set -euo pipefail

root="${HOME}/t3code"
export PATH="${HOME}/.local/bin:${HOME}/.vite-plus/bin:/usr/local/bin:${PATH}"

cd "$root"
git fetch origin main
current="$(git rev-parse HEAD)"
target="$(git rev-parse origin/main)"
if [ "$current" = "$target" ]; then
  exit 0
fi
if ! git merge-base --is-ancestor "$current" "$target"; then
  echo "Local checkout is not a fast-forward of origin/main. Leaving the running server alone."
  exit 1
fi

git pull --ff-only origin main
vp i
vp run --filter @t3tools/web build
node apps/server/scripts/cli.ts build
systemctl --user restart t3-boat.service
