#! /bin/sh
cd "$(cd "$(dirname "$0")" && pwd)/.." || exit 1
node scripts/railway-prestart.mjs worker || exit 1
exec sh scripts/start-worker-railway-body.sh
