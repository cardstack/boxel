#!/usr/bin/env bash
# Makes a 1280px-wide copy of each default wallpaper and uploads it to the
# image host under background-images/1280w/, where smallBackgroundURL() in
# packages/runtime-common/realm-display-defaults.ts points. Also gives every
# copy and every 4K original a one-year Cache-Control (S3 sends none by
# default), invalidating the CloudFront cache so the header reaches the edge
# at once rather than after the cache policy's one-day default TTL. The copies
# are uploaded and checked through CloudFront before any original is touched.
#
# The wallpaper list is read from realm-display-defaults.ts, so a wallpaper
# added there gets its copy the next time this runs. Running it again
# overwrites the copies and rewrites the same header. Browsers keep what they
# fetched for up to a year, so changed bytes need a new file name, not a
# rerun.
#
# Without --apply it only downloads and resizes, and prints the AWS commands
# it would run. With --apply it runs them, which needs AWS credentials that
# can write to the bucket and create and read CloudFront invalidations. It
# finds the distribution with cloudfront:ListDistributions before writing
# anything; set DISTRIBUTION_ID to skip that lookup.
#
# Requires macOS (sips), the AWS CLI and curl.
#
#   scripts/upload-wallpaper-copies.sh            # dry run
#   scripts/upload-wallpaper-copies.sh --apply    # upload

set -euo pipefail

# The production host, which every BACKGROUND_URLS entry names.
BUCKET="cardstack-boxel-images-production"
DOMAIN="boxel-images.boxel.ai"
PREFIX="background-images"
WIDTH=1280
JPEG_QUALITY=80
CACHE_CONTROL="public, max-age=31536000"

apply=false
case "${1:-}" in
  --apply) apply=true ;;
  "") ;;
  *)
    echo "usage: $0 [--apply]" >&2
    exit 2
    ;;
esac

tools=(sips curl)
if $apply; then
  tools+=(aws)
fi
for tool in "${tools[@]}"; do
  if ! command -v "$tool" >/dev/null; then
    echo "error: $tool is required" >&2
    exit 1
  fi
done

run() {
  if $apply; then
    "$@"
  else
    printf '+'
    printf ' %q' "$@"
    printf '\n'
  fi
}

repo_root="$(cd "$(dirname "$0")/.." && pwd)"
defaults="$repo_root/packages/runtime-common/realm-display-defaults.ts"
# smallBackgroundURL() points every BACKGROUND_URLS entry at a copy, so an
# entry this script can't resize stops it rather than being skipped.
entry_re="^ *'https://boxel-images\.boxel\.ai/$PREFIX/([A-Za-z0-9._-]+\.jpg)',\$"
names=()
while IFS= read -r line; do
  if [[ "$line" =~ $entry_re ]]; then
    names+=("${BASH_REMATCH[1]}")
  else
    echo "error: can't make a copy for this BACKGROUND_URLS entry: $line" >&2
    exit 1
  fi
done < <(
  sed -n '/^const BACKGROUND_URLS/,/^]);/p' "$defaults" | grep -E "^ *'" || true
)
if [ "${#names[@]}" -eq 0 ]; then
  echo "error: no BACKGROUND_URLS entries found in $defaults" >&2
  exit 1
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/original" "$work/1280w"

# The account that owns the bucket. The bucket uses ObjectWriter ownership,
# so an object written from another account would be owned by that account,
# and CloudFront, which reads through the bucket policy, would get 403 for it.
ACCOUNT_ID="120317779495"

distribution="${DISTRIBUTION_ID:-}"
if $apply; then
  account="$(aws sts get-caller-identity --query Account --output text)"
  if [ "$account" != "$ACCOUNT_ID" ]; then
    echo "error: these credentials are for account $account, not $ACCOUNT_ID" >&2
    exit 1
  fi
  if [ -z "$distribution" ]; then
    distribution="$(
      aws cloudfront list-distributions \
        --query "DistributionList.Items[?Aliases.Items && contains(Aliases.Items, '$DOMAIN')].Id" \
        --output text
    )"
  fi
  if [ -z "$distribution" ] || [ "$distribution" = "None" ]; then
    echo "error: no CloudFront distribution serves $DOMAIN" >&2
    exit 1
  fi
else
  distribution="${distribution:-<distribution for $DOMAIN>}"
fi
echo "${#names[@]} wallpapers, bucket $BUCKET, distribution $distribution"

invalidate() {
  if ! $apply; then
    run aws cloudfront create-invalidation --distribution-id "$distribution" \
      --paths "$1"
    return
  fi
  local id
  id="$(
    aws cloudfront create-invalidation --distribution-id "$distribution" \
      --paths "$1" --query Invalidation.Id --output text
  )"
  echo "waiting for invalidation $id of $1"
  # The waiter gives up after about ten minutes; check the headers either way.
  if ! aws cloudfront wait invalidation-completed \
    --distribution-id "$distribution" --id "$id"; then
    echo "invalidation $id hasn't finished; checking headers anyway" >&2
  fi
}

# Exits unless every path is served with the header, which also proves
# CloudFront can read it.
check_served() {
  if ! $apply; then
    return
  fi
  local failed=0 path headers
  for path in "$@"; do
    headers="$(curl -sSI "https://$DOMAIN/$path" || true)"
    if ! grep -qi "^cache-control: $CACHE_CONTROL" <<<"$headers"; then
      echo "not served with the header: $path" >&2
      failed=1
    fi
  done
  if [ "$failed" -ne 0 ]; then
    echo "error: some files are not served with the header" >&2
    exit 1
  fi
  echo "$# files are served with Cache-Control: $CACHE_CONTROL"
}

copies=()
originals=()
for name in "${names[@]}"; do
  copies+=("$PREFIX/1280w/$name")
  originals+=("$PREFIX/$name")
done

# The copies go first, and are checked before any original is touched.
for name in "${names[@]}"; do
  original="$work/original/$name"
  small="$work/1280w/$name"
  curl -fsS -o "$original" "https://$DOMAIN/$PREFIX/$name"
  width="$(sips -g pixelWidth "$original" | awk '/pixelWidth/ { print $2 }')"
  if [ "$width" -le "$WIDTH" ]; then
    cp "$original" "$small"
  else
    sips -s format jpeg -s formatOptions "$JPEG_QUALITY" \
      --resampleWidth "$WIDTH" "$original" --out "$small" >/dev/null
  fi
  echo "$name: $(stat -f%z "$original") -> $(stat -f%z "$small") bytes"

  run aws s3 cp "$small" "s3://$BUCKET/$PREFIX/1280w/$name" \
    --content-type image/jpeg --cache-control "$CACHE_CONTROL" --only-show-errors
done
# A copy requested before it existed may have a cached 403 at the edge.
invalidate "/$PREFIX/1280w/*"
check_served "${copies[@]}"

# Copying an object onto itself is how S3 changes its headers.
for name in "${names[@]}"; do
  run aws s3 cp "s3://$BUCKET/$PREFIX/$name" "s3://$BUCKET/$PREFIX/$name" \
    --metadata-directive REPLACE \
    --content-type image/jpeg --cache-control "$CACHE_CONTROL" --only-show-errors
done
invalidate "/$PREFIX/*"
check_served "${originals[@]}"
