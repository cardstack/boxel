#! /bin/sh
# Railway: pre-start (Matrix users, migrations, QV2_HOLD), then the derived stack's
# start-staging.sh equivalent (start-railway-staging-body.sh).
cd "$(cd "$(dirname "$0")" && pwd)/.." || exit 1
node scripts/railway-prestart.mjs realm || exit 1
exec sh scripts/start-railway-staging-body.sh
