#! /bin/sh
# K2 (deploy/railway/README.md): relax the deployed-server data-key check in a
# BUILD COPY of the realm server, so a deployed server may use the local
# secrets provider when SECRETS_LOCAL_DATA_KEY is provisioned. Never run this
# on a checkout whose change could be committed.
# Usage: apply-k2.sh <build-copy-root>
set -eu
root="${1:?usage: apply-k2.sh <build-copy-root>}"
file="$root/packages/realm-server/lib/secrets-at-rest/index.ts"
if [ -d "$root/.git" ] || [ -f "$root/.git" ]; then
  echo "apply-k2: $root is a git checkout; K2 is for an archived build copy only" >&2
  exit 1
fi
before="  if (deployed && provider.name === 'local') {"
after="  if (deployed && provider.name === 'local' && env.SECRETS_LOCAL_DATA_KEY === undefined) {"
if [ "$(grep -cxF "$after" "$file" || true)" = 1 ]; then
  echo "apply-k2: already applied to $file"
  exit 0
fi
if [ "$(grep -cxF "$before" "$file" || true)" != 1 ]; then
  echo "apply-k2: expected exactly one guard line in $file; the source changed, re-read unwrapDataKeys" >&2
  exit 1
fi
tmp="$file.k2.tmp"
awk -v b="$before" -v a="$after" '$0 == b { print a; next } { print }' "$file" > "$tmp"
mv "$tmp" "$file"
[ "$(grep -cxF "$after" "$file")" = 1 ]
echo "apply-k2: applied to $file"
