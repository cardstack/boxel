#! /bin/sh
# Makes the upload copies for the derived stack's Railway services from one
# commit, and prints the `railway up` command for each. It runs nothing on
# Railway.
#   <out-dir>/plain  the commit with deploy/railway/ laid over its root
#                    (host-derived, prerender-derived, prerender-manager-derived,
#                    edge-secure-derived, postgres-derived)
#   <out-dir>/k2     the same, with K2 applied (realm-derived, worker-derived)
# Usage: deploy/railway/prepare-build.sh <commit> <out-dir>
set -eu
commit="${1:?usage: prepare-build.sh <commit> <out-dir>}"
out="${2:?usage: prepare-build.sh <commit> <out-dir>}"
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(git -C "$here" rev-parse --show-toplevel)"
sha="$(git -C "$repo" rev-parse --verify "$commit^{commit}")"

if [ -e "$out" ] && [ -n "$(ls -A "$out" 2>/dev/null)" ]; then
  echo "prepare-build: $out exists and is not empty" >&2
  exit 1
fi
mkdir -p "$out"
out="$(cd "$out" && pwd)"

if ! git -C "$repo" cat-file -e "$sha:deploy/railway/packages"; then
  echo "prepare-build: $sha has no deploy/railway/ overlay" >&2
  exit 1
fi

echo "prepare-build: archiving $sha"
mkdir "$out/plain"
git -C "$repo" archive --format=tar "$sha" | tar -x -C "$out/plain"
# The overlay mirrors the repo root. Only its tree is laid over, not this
# script, apply-k2.sh or the README.
cp -R "$out/plain/deploy/railway/packages/." "$out/plain/packages/"
for d in edge-secure postgres; do
  mkdir -p "$out/plain/$d"
  cp -R "$out/plain/deploy/railway/$d/." "$out/plain/$d/"
done
cp "$out/plain/deploy/railway/.railwayignore" "$out/plain/.railwayignore"
chmod 755 "$out/plain/packages/realm-server/scripts/"*.sh
printf '%s\n' "$sha" > "$out/plain/BOXEL_COMMIT"

echo "prepare-build: copying for K2"
cp -R "$out/plain" "$out/k2"
sh "$here/apply-k2.sh" "$out/k2"

cat <<CMDS

Upload copies are ready in $out (commit $sha).
Railway builds each service from its RAILWAY_DOCKERFILE_PATH service variable.
Not run. To deploy, in this order (host first: each realm-server process reads
the host's index.html once, at startup):

  railway up "$out/plain" --path-as-root --service host-derived --detach
  railway up "$out/k2" --path-as-root --service realm-derived --detach
  railway up "$out/k2" --path-as-root --service worker-derived --detach
  railway up "$out/plain" --path-as-root --service prerender-manager-derived --detach
  railway up "$out/plain" --path-as-root --service prerender-derived --detach

Before those, once: the stack's own Postgres and secure-origin proxy.

  railway up "$out/plain" --path-as-root --service postgres-derived --detach
  railway up "$out/plain" --path-as-root --service edge-secure-derived --detach
CMDS
