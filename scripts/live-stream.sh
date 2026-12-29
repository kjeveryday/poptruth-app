#!/usr/bin/env bash
#
# ── Analyse a livestream and relay its video, delayed, for OBS ────────────────
#
# One ffmpeg process pulls the stream. Its audio goes to the pipeline immediately; its
# video goes to a local relay that serves it N seconds late (default 45) for an OBS
# Media Source. Cards, the transcript and the research feed are held to the same delay.
# See docs/OBS-SETUP.md for the OBS side and server/src/feed/ingest/delay-relay.ts for
# why it is built this way.
#
#   ./scripts/live-stream.sh <stream URL | YouTube/Twitch page | file> [main.ts args…]
#
#   ./scripts/live-stream.sh https://www.twitch.tv/somechannel
#   ./scripts/live-stream.sh https://example.com/live/index.m3u8 --delay 60 --lead-in 0.5
#   ./scripts/live-stream.sh ./debate.mp4          # rehearse the whole chain on a file
#
# Everything after the first argument is passed straight to main.ts, so --delay,
# --lead-in, --roster, --title, --relay-port, --no-relay, --retriever, … all work.
#
# Credentials come from ../.env via live.sh (never exported in the shell).

set -uo pipefail

if [[ $# -lt 1 || "$1" == -* ]]; then
  sed -n '3,18p' "$0" | sed 's/^# \{0,1\}//' >&2
  exit 2
fi

input="$1"
shift

# live.sh changes into server/, so a relative path to a local file must be made absolute first.
if [[ -e "$input" ]]; then
  input="$(cd "$(dirname "$input")" && pwd)/$(basename "$input")"
fi

missing=0
need() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "missing: $1 — $2" >&2
    missing=1
  fi
}

need ffmpeg "install with: brew install ffmpeg"

# A watch page cannot be played by ffmpeg directly; it needs one of these to find the
# real media URL. A direct URL or a local file needs neither.
if [[ "$input" =~ ^https?://([^/]*\.)?(youtube\.com|youtu\.be|twitch\.tv)(/|$) ]]; then
  if ! command -v yt-dlp >/dev/null 2>&1 && ! command -v streamlink >/dev/null 2>&1; then
    echo "missing: yt-dlp or streamlink — a YouTube/Twitch page must be resolved to a media URL." >&2
    echo "         brew install yt-dlp   (YouTube)   or   brew install streamlink   (Twitch)" >&2
    missing=1
  fi
fi

[[ $missing -eq 0 ]] || exit 1

exec "$(dirname "$0")/live.sh" --source url --url "$input" --asr deepgram "$@"
