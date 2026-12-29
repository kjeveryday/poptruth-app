#!/usr/bin/env bash
# ── Pre-flight secret scan ────────────────────────────────────────────────────
#
# Run before EVERY commit, push, publish, screen-share, or bug report.
#
# Exits 0 = clean, 1 = something credential-shaped is on disk in a tracked file.
#
# This is deliberately noisy. A false positive costs you ten seconds. A false
# negative costs a key that is billed per call, or in Twitch's case, one that can
# post to a live channel as you.
#
#   ./scripts/scan-secrets.sh

set -uo pipefail
cd "$(dirname "$0")/.."

FAIL=0
say() { printf '%s\n' "$*"; }

# ── 1. Is .env actually ignored? ──────────────────────────────────────────────
say "── checking .gitignore coverage"
if [ -d .git ]; then
  for f in .env server/.env .env.local; do
    if [ -f "$f" ] && ! git check-ignore -q "$f" 2>/dev/null; then
      say "  FAIL: $f exists and is NOT gitignored"
      FAIL=1
    fi
  done
  # Anything already tracked that should never have been.
  if git ls-files 2>/dev/null | grep -qE '(^|/)\.env$|\.key$|\.pem$|credentials\.json$'; then
    say "  FAIL: a credential file is already TRACKED by git:"
    git ls-files | grep -E '(^|/)\.env$|\.key$|\.pem$|credentials\.json$' | sed 's/^/    /'
    say "  -> git rm --cached <file>, then rotate that credential. It is in history."
    FAIL=1
  fi
  [ "$FAIL" -eq 0 ] && say "  ok"
else
  say "  (not a git repo yet — .gitignore is in place for when you run git init)"
fi

# ── 2. Credential-shaped strings in files that could be shared ────────────────
say "── scanning for credential-shaped strings"
PATTERN='sk-ant-[A-Za-z0-9_-]{8,}|\bsk-[A-Za-z0-9]{16,}|oauth:[A-Za-z0-9]{10,}|\b(Bearer|Token)[[:space:]]+[A-Za-z0-9._~+/=-]{16,}|\b[A-Z_]*(API_KEY|TOKEN|SECRET)[[:space:]]*=[[:space:]]*["'"'"']?[^[:space:]"'"'"']{8,}'

HITS=$(grep -rInE "$PATTERN" \
  --include='*.ts' --include='*.js' --include='*.json' --include='*.md' \
  --include='*.html' --include='*.css' --include='*.sh' --include='*.yml' \
  . 2>/dev/null \
  | grep -v node_modules \
  | grep -v '\.env\.example' \
  | grep -v 'scripts/scan-secrets\.sh' \
  | grep -v 'src/core/redact\.' \
  | grep -vE '\.\.\.|<[A-Za-z_-]+>|your[-_]?key|YOUR[-_]?KEY|xxx+|XXX+|example|placeholder|REDACTED' \
  || true)

# A scanner that cries wolf gets ignored, so obvious placeholders are filtered
# above: values containing "...", "<something>", "your-key", "xxx", "example",
# "placeholder", or "REDACTED". A real key never looks like any of those. If you
# find yourself wanting to add a filter for a specific FILE rather than a
# placeholder shape, stop — that is how a real key gets allowlisted by accident.

if [ -n "$HITS" ]; then
  say "  FAIL: possible credentials found —"
  printf '%s\n' "$HITS" | sed 's/^/    /'
  say "  -> if any is real: remove it, then ROTATE it. Assume it is compromised."
  FAIL=1
else
  say "  ok"
fi

# ── 3. Session data that should never be shared ───────────────────────────────
say "── checking for session databases"
DBS=$(find . -name '*.db' -o -name '*.sqlite' -o -name '*.sqlite3' 2>/dev/null | grep -v node_modules || true)
if [ -n "$DBS" ]; then
  say "  note: session databases present (gitignored, but do not attach to a bug report):"
  printf '%s\n' "$DBS" | sed 's/^/    /'
  say "  they contain full transcripts and verdicts about named people."
else
  say "  ok"
fi

# ── 4. .env permissions ───────────────────────────────────────────────────────
say "── checking .env permissions"
for f in .env server/.env; do
  if [ -f "$f" ]; then
    PERM=$(stat -f '%Lp' "$f" 2>/dev/null || stat -c '%a' "$f" 2>/dev/null)
    if [ "$PERM" != "600" ]; then
      say "  WARN: $f is mode $PERM — should be 600 (chmod 600 $f)"
    else
      say "  ok ($f is 600)"
    fi
  fi
done

say ""
if [ "$FAIL" -eq 0 ]; then
  say "CLEAN — safe to commit/share."
else
  say "NOT CLEAN — do not commit, push, or share until the above is resolved."
fi
exit "$FAIL"
