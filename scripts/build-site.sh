#!/bin/sh
# Puts the landing page together: site/ plus the real overlay (its demo) and the art.
#   sh scripts/build-site.sh OUT_DIR
set -eu
out="${1:?usage: build-site.sh OUT_DIR}"
root="$(cd "$(dirname "$0")/.." && pwd)"
mkdir -p "$out/demo" "$out/brand"
cp -R "$root/site/." "$out/"
cp -R "$root/public/overlay/." "$out/demo/"
rm -f "$out/demo/README.md"
cp "$root"/brand/*.svg "$root"/brand/*.png "$out/brand/"
touch "$out/.nojekyll"
