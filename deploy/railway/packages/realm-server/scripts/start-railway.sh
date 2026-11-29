#! /bin/sh
# Railway: pre-start (Matrix users, migrations, QV2_HOLD), then start-staging.sh
# with Railway URLs (start-railway-staging-body.sh, generated).
cd "$(cd "$(dirname "$0")" && pwd)/.." || exit 1
node scripts/railway-prestart.mjs realm || exit 1
exec sh scripts/start-railway-staging-body.sh
