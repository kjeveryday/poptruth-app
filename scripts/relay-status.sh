#!/usr/bin/env bash
#
# ── Is the delayed video relay healthy, and is the delay long enough? ─────────
#
#   ./scripts/relay-status.sh [relay-port] [overlay-port]      (defaults 7783, 7781)
#
# Prints the relay's counters (how much video it is holding, whether the source is still
# producing it, how many OBS clients are connected) and the overlay's air-timing counters.
#
# What to look for:
#   relay   buffered_s ≈ delay_s once the stream has been up that long; last_chunk_age_s
#           small (the source is alive); clients ≥ 1 once OBS is connected; dropped_bytes 0.
#   air     cards_late 0. A rising cards_late means analysis takes longer than --delay, so
#           those cards appeared late: raise --delay.

set -uo pipefail

relay_port="${1:-7783}"
overlay_port="${2:-7781}"

show() {
  local label="$1" url="$2"
  echo "── $label  ($url)"
  if ! curl -fsS --max-time 3 "$url"; then
    echo "   (not reachable — is main.ts running with that port?)" >&2
  fi
  echo
}

show "video relay" "http://127.0.0.1:${relay_port}/status"
show "air timing"  "http://127.0.0.1:${overlay_port}/air-timing"
