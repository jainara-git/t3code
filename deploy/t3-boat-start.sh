#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
export PATH="${HOME}/.local/bin:${HOME}/.vite-plus/bin:${HOME}/.local/share/vite-plus/bin:/usr/local/bin:${PATH}"

if ! command -v node >/dev/null; then
  echo "node is not on PATH. Install Vite+ and open a new shell, then restart t3-boat.service."
  exit 1
fi

exec node "${root}/apps/server/dist/bin.mjs" serve --lan
