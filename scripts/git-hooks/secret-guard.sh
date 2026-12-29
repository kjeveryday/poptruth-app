#!/bin/sh
#
# ── Secret guard ──────────────────────────────────────────────────────────────
#
# Refuses a commit or a push that would publish a credential. Installed as both
# pre-commit and pre-push by scripts/install-hooks.sh. Three independent checks:
#
#   1. File names: .env files and loose key/secret/token files are never committed.
#   2. Shapes: anything that looks like an Anthropic key.
#   3. Exact values: every value in the main checkout's .env and every loose key file
#      in its root, wherever in the diff it turns up and whatever it looks like.
#
# It never prints a secret: a match is reported by file name only.
# .gitignore is the first line of defence; this is the second.

set -u
mode="${1:-commit}"

common=$(git rev-parse --path-format=absolute --git-common-dir) || exit 0
main_root=$(dirname "$common")

patterns=$(mktemp) || exit 1
diff_out=$(mktemp) || exit 1
trap 'rm -f "$patterns" "$diff_out"' EXIT

# Exact values: .env assignments of 16+ characters, and whole loose key files.
if [ -f "$main_root/.env" ]; then
  sed -n 's/^[A-Z_][A-Z0-9_]*=//p' "$main_root/.env" | sed "s/^[\"']//; s/[\"']\$//" | awk 'length($0) >= 16' >> "$patterns"
fi
for f in "$main_root"/*[Kk]ey "$main_root"/*[Kk]ey.txt "$main_root"/*[Kk]eys "$main_root"/*[Ss]ecret* "$main_root"/*[Tt]oken*; do
  [ -f "$f" ] && tr -d '\r' < "$f" | awk 'length($0) >= 16' >> "$patterns"
done

if [ "$mode" = "commit" ]; then
  names=$(git diff --cached --name-only --diff-filter=ACMR)
  git diff --cached -U0 --no-color > "$diff_out"
else
  # pre-push: stdin lists "<local ref> <local sha> <remote ref> <remote sha>".
  names=""
  : > "$diff_out"
  zero=0000000000000000000000000000000000000000
  while read -r _ local_sha _ remote_sha; do
    [ "$local_sha" = "$zero" ] && continue
    if [ "$remote_sha" = "$zero" ]; then range="$local_sha"; else range="$remote_sha..$local_sha"; fi
    names="$names
$(git log --name-only --diff-filter=ACMR --format= "$range" 2>/dev/null)"
    git log -p -U0 --no-color --format= "$range" >> "$diff_out" 2>/dev/null
  done
fi

fail=0

bad_names=$(printf '%s\n' "$names" | grep -E '(^|/)\.env($|\.)|(^|/)[^/.]*([Kk]ey|[Ss]ecret|[Tt]oken)[^/.]*$' | grep -v -E '(^|/)\.env\.example$' | sort -u)
if [ -n "$bad_names" ]; then
  echo "secret-guard: refusing to $mode these files (credential file names):" >&2
  printf '%s\n' "$bad_names" | sed 's/^/  /' >&2
  fail=1
fi

if grep -E -q '^\+.*sk-ant-[A-Za-z0-9_-]{20,}' "$diff_out"; then
  echo "secret-guard: refusing to $mode: an added line contains an Anthropic-key-shaped string." >&2
  fail=1
fi

if [ -s "$patterns" ] && grep -F -q -f "$patterns" "$diff_out"; then
  echo "secret-guard: refusing to $mode: an added line contains a value from .env or a key file." >&2
  fail=1
fi

if [ "$fail" -ne 0 ]; then
  if [ "$mode" = "commit" ]; then done_word=committed; else done_word=pushed; fi
  echo "secret-guard: nothing was $done_word. Remove the secret (and rotate it if it was ever pushed)." >&2
  exit 1
fi
exit 0
