#!/usr/bin/env bash
#
# ── Run a session, and relaunch it when the operator hits Reset ───────────────
#
# main.ts exits with RESTART_EXIT_CODE (75) when the Reset button is pressed.
# Any other exit — a real error, Ctrl-C, media ending — stops the loop.
#
# Arguments are passed straight through to main.ts:
#
#   ./scripts/live.sh --asr deepgram --audio ../audio/debate.pcm
#
# Credentials come from --env-file, never from exported shell variables: an
# export lands in ~/.zsh_history (README, and scripts/scan-secrets.sh checks it).

set -uo pipefail

RESTART_EXIT_CODE=75

cd "$(dirname "$0")/../server" || exit 1

if [[ ! -f ../.env ]]; then
  echo "no .env at repo root — copy .env.example and fill it in" >&2
  exit 1
fi

while true; do
  node --env-file=../.env --experimental-strip-types src/main.ts "$@"
  code=$?

  if [[ $code -ne $RESTART_EXIT_CODE ]]; then
    echo "[live] session exited with code $code — stopping"
    exit $code
  fi

  echo "[live] restarting…"
  # The old listeners need a moment to release the overlay and control ports,
  # otherwise the relaunch races them and dies on EADDRINUSE.
  sleep 1
done
