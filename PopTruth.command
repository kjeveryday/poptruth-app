#!/bin/sh
# Double-click to start PopTruth.
cd "$(dirname "$0")" || exit 1
# A double-click does not read the shell's settings, so look where Node is usually installed.
PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$HOME/.volta/bin"
for d in "$HOME"/.nvm/versions/node/*/bin; do [ -d "$d" ] && PATH="$d:$PATH"; done
export PATH
if ! command -v node >/dev/null 2>&1; then
  printf '\n  PopTruth needs Node.js. Get it at https://nodejs.org, then double-click this again.\n\n'
  exit 1
fi
exec node scripts/start.mjs
