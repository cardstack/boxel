#! /bin/sh
# Appends a `scan` event to the change journal for a realm a deploy's
# `setup:*-in-deployment` step has just rsynced into place, so realm-historian
# records what the rsync changed as one revision attributed to the deploy: by
# the realm's Matrix bot, naming the repository and the commit deployed. The
# start scripts run it directly after each such step, with their environment's
# Matrix server name and the realm's --path and --username:
#
#   sh scan-deployed-realms.sh <matrix-server-name> <directory>:<bot username>
#
# Each scan follows its own realm's copy rather than every copy, so a sweep
# that walked the realm after the copy finds the scan in the journal before it
# commits, and doesn't record the deploy's files as unattributed changes.
# tests/deploy-scan-realms-test.ts holds the start scripts' scans to their
# rsyncs and mounts. The deployed commit is $BOXEL_COMMIT, which the image is
# built with, or else the checkout's HEAD.
#
# History must never hold up the realm server. A failure is logged and the
# script exits with scan.ts's code: 1 when the append failed for this realm,
# and 3 when the database couldn't be read at all, which the start scripts take
# as a sign to skip the scans after it rather than wait out the database again
# for each. They carry on starting the realm server either way.

SCRIPTS_DIR="$(cd "$(dirname "$0")" && pwd)"
MATRIX_SERVER_NAME="$1"
REALM="$2"

if [ -z "$MATRIX_SERVER_NAME" ] || [ -z "$REALM" ]; then
  echo "Usage: $0 <matrix-server-name> <directory>:<bot username>" >&2
  exit 1
fi

# The realm server's kill switch for history stops every journal write,
# these included.
if [ "$REALM_HISTORY_JOURNAL" = off ]; then
  echo "[scan-deployed-realms] REALM_HISTORY_JOURNAL=off, so no scan event is appended for $REALM" >&2
  exit 0
fi

COMMIT="${BOXEL_COMMIT:-$(git -C "$SCRIPTS_DIR" rev-parse HEAD 2>/dev/null)}"
if [ -z "$COMMIT" ]; then
  echo "[scan-deployed-realms] the deployed commit is unknown, so the scan event for $REALM names none" >&2
fi

NODE_NO_WARNINGS=1 node "$SCRIPTS_DIR/../../realm-historian/scripts/scan.ts" \
  --matrixServerName="$MATRIX_SERVER_NAME" \
  --source='cardstack/boxel' \
  --commit="$COMMIT" \
  --realm="$REALM"
STATUS=$?
case "$STATUS" in
  0) ;;
  2) CAUSE="scan.ts refused its arguments" ;;
  3) CAUSE="the database couldn't be read" ;;
  *) CAUSE="appending the scan event failed" ;;
esac
if [ "$STATUS" -ne 0 ]; then
  echo "[scan-deployed-realms] no scan event for $REALM: $CAUSE (exit $STATUS), so realm history may record this deploy's changes as unattributed" >&2
  exit "$STATUS"
fi
