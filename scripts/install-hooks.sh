#!/bin/sh
# Installs the secret guard as this clone's pre-commit and pre-push hooks.
# Hooks live in .git/ and are not shared by a clone, so run this once per machine.
set -eu
root=$(git rev-parse --show-toplevel)
hooks=$(git rev-parse --path-format=absolute --git-common-dir)/hooks
mkdir -p "$hooks"
for hook in pre-commit pre-push; do
  mode=${hook#pre-}
  printf '#!/bin/sh\nexec "%s/scripts/git-hooks/secret-guard.sh" %s\n' "$root" "$mode" > "$hooks/$hook"
  chmod +x "$hooks/$hook"
done
chmod +x "$root/scripts/git-hooks/secret-guard.sh"
echo "secret guard installed: $hooks/pre-commit, $hooks/pre-push"
