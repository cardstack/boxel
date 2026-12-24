#!/bin/sh
# Shared environment computation for mise tasks.
# Sourced via .mise.toml [env] _.source — every mise task gets these variables automatically.
#
# `mise run` re-evaluates _.source with the current environment, so env-mode
# variables are correctly set when BOXEL_ENVIRONMENT is present. The standard-mode
# branch uses ${VAR:-default} to avoid clobbering production/staging env vars in CI.

# Resolve repo root from this file's location (works whether sourced or executed).
# When sourced via mise's _.source, $0 may be the parent shell, so we also
# try BASH_SOURCE and fall back to the path relative to .mise.toml (repo root).
if [ -n "${BASH_SOURCE:-}" ]; then
  _ENV_VARS_DIR="$(cd "$(dirname "$BASH_SOURCE")" && pwd)"
  _REPO_ROOT="$(cd "$_ENV_VARS_DIR/../.." && pwd)"
elif [ -f "./scripts/env-slug.sh" ]; then
  _REPO_ROOT="$(pwd)"
else
  _REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
fi
. "$_REPO_ROOT/scripts/env-slug.sh"
unset _ENV_VARS_DIR _REPO_ROOT

# Prints mkcert's CA root directory, or nothing. Call it inside `$(...)`: it
# changes IFS and PATH, which a command substitution's subshell keeps to itself.
#
# A mise shim for mkcert is mise itself, and mise builds its environment by
# sourcing this file, so asking a shim for the CA root would ask it again from
# inside, and again from inside that. Each level waits on the next, so the
# chain grows until the process table is full, and every shell on the machine
# then fails to fork. The call carries a marker that makes a nested lookup
# return at once, which cuts the chain at its second level. That is what makes
# a shim safe to ask, and the shim is still asked when it is the only mkcert
# there is (`mise use -g mkcert`). A real binary is preferred, though: mkcert is
# looked up first with mise's shim directories removed from PATH, which spares
# the extra mise process a shim costs on every prompt.
_boxel_mkcert_caroot() {
  [ -n "${_BOXEL_MKCERT_CAROOT_LOOKUP:-}" ] && return 0
  _boxel_orig_path="$PATH"
  _boxel_path=""
  IFS=:
  for _boxel_dir in $PATH; do
    case "$_boxel_dir" in
      */mise/shims | */mise/shims/ | "${MISE_DATA_DIR:-/nonexistent}/shims") ;;
      *) _boxel_path="${_boxel_path:+$_boxel_path:}$_boxel_dir" ;;
    esac
  done
  PATH="$_boxel_path"
  command -v mkcert >/dev/null 2>&1 || PATH="$_boxel_orig_path"
  command -v mkcert >/dev/null 2>&1 || return 0
  _BOXEL_MKCERT_CAROOT_LOOKUP=1 mkcert -CAROOT 2>/dev/null || true
}

export PGPORT="${PGPORT:-5435}"

# Turbo mode: boost parallelism for local development.
# All turbo defaults can be overridden individually.
if [ "${BOXEL_TURBO:-}" = "true" ]; then
  : "${PRERENDER_COUNT:=3}"
  : "${PRERENDER_PAGE_POOL_MIN:=4}"
  : "${PRERENDER_PAGE_POOL_MAX:=4}"
  : "${WORKER_HIGH_PRIORITY_COUNT:=4}"
  : "${WORKER_ALL_PRIORITY_COUNT:=4}"
fi

# Prerender scaling
export PRERENDER_COUNT="${PRERENDER_COUNT:-1}"
export PRERENDER_PAGE_POOL_MIN="${PRERENDER_PAGE_POOL_MIN:-4}"
export PRERENDER_PAGE_POOL_MAX="${PRERENDER_PAGE_POOL_MAX:-4}"
export PRERENDER_MULTIPLEX="${PRERENDER_MULTIPLEX:-1}"

# Worker scaling
export WORKER_HIGH_PRIORITY_COUNT="${WORKER_HIGH_PRIORITY_COUNT:-0}"
export WORKER_AUTOMATION_PRIORITY_COUNT="${WORKER_AUTOMATION_PRIORITY_COUNT:-0}"
export WORKER_ALL_PRIORITY_COUNT="${WORKER_ALL_PRIORITY_COUNT:-1}"
# One worker that takes only index jobs and never HTML rendering. The
# all-priority worker claims jobs oldest-first, so without it any index job
# queued after a realm's HTML pass — a write, a transient-render retry —
# waits out the whole pass, and so does the realm's `_readiness-check`, which
# waits on the jobs that write the index. For the catalog that pass runs for
# half an hour.
export WORKER_SYSTEM_INDEX_COUNT="${WORKER_SYSTEM_INDEX_COUNT:-1}"

# Prices for local stacks (ADR 029). Deployed tasks get theirs from their own
# environment and never source this file. The rates are list prices for x86
# compute, network, file storage and database storage. The task shapes
# describe the local processes, so a tab's and a worker's share follow the
# scaling above: a local stack can run several prerender servers, so its tabs
# are the server count times the pool's ceiling. Every value can be
# overridden, for example to try a bad value against the startup check.
export PRICING_PRERENDER_USD_PER_VCPU_HOUR="${PRICING_PRERENDER_USD_PER_VCPU_HOUR:-0.04048}"
export PRICING_PRERENDER_USD_PER_MEMORY_GB_HOUR="${PRICING_PRERENDER_USD_PER_MEMORY_GB_HOUR:-0.004445}"
export PRICING_PRERENDER_TASK_VCPUS="${PRICING_PRERENDER_TASK_VCPUS:-4}"
export PRICING_PRERENDER_TASK_MEMORY_GB="${PRICING_PRERENDER_TASK_MEMORY_GB:-16}"
export PRICING_PRERENDER_TASK_TABS="${PRICING_PRERENDER_TASK_TABS:-$((PRERENDER_COUNT * PRERENDER_PAGE_POOL_MAX))}"
export PRICING_WORKER_USD_PER_VCPU_HOUR="${PRICING_WORKER_USD_PER_VCPU_HOUR:-0.04048}"
export PRICING_WORKER_USD_PER_MEMORY_GB_HOUR="${PRICING_WORKER_USD_PER_MEMORY_GB_HOUR:-0.004445}"
export PRICING_WORKER_TASK_VCPUS="${PRICING_WORKER_TASK_VCPUS:-2}"
export PRICING_WORKER_TASK_MEMORY_GB="${PRICING_WORKER_TASK_MEMORY_GB:-4}"
export PRICING_WORKER_TASK_PROCESSES="${PRICING_WORKER_TASK_PROCESSES:-$((WORKER_HIGH_PRIORITY_COUNT + WORKER_AUTOMATION_PRIORITY_COUNT + WORKER_SYSTEM_INDEX_COUNT + WORKER_ALL_PRIORITY_COUNT))}"
export PRICING_USD_PER_DOWNLOADED_GB="${PRICING_USD_PER_DOWNLOADED_GB:-0.045}"
export PRICING_USD_PER_FILE_STORAGE_GB_MONTH="${PRICING_USD_PER_FILE_STORAGE_GB_MONTH:-0.30}"
export PRICING_USD_PER_DATABASE_STORAGE_GB_MONTH="${PRICING_USD_PER_DATABASE_STORAGE_GB_MONTH:-0.115}"
export PRICING_USD_PER_FILE_READ_GB="${PRICING_USD_PER_FILE_READ_GB:-0.03}"
export PRICING_USD_PER_FILE_WRITTEN_GB="${PRICING_USD_PER_FILE_WRITTEN_GB:-0.06}"
export PRICING_MARGIN="${PRICING_MARGIN:-1.5}"
export PRICING_MINIMUM_BALANCE_FLOOR_CREDITS="${PRICING_MINIMUM_BALANCE_FLOOR_CREDITS:-1000}"

# Echo the first installed system Chrome/Chromium, or nothing. Lets tooling
# reuse an already-present browser instead of downloading its own. Explicit
# checks (not a for-loop) so the macOS path's embedded space doesn't get
# word-split — env-vars.sh runs under whatever shell mise invokes, and POSIX
# sh handles backslash-escapes in for-loop word lists inconsistently.
_boxel_resolve_chrome() {
  if [ -x /usr/bin/google-chrome ]; then echo /usr/bin/google-chrome
  elif [ -x /usr/bin/google-chrome-stable ]; then echo /usr/bin/google-chrome-stable
  elif [ -x /usr/bin/chromium ]; then echo /usr/bin/chromium
  elif [ -x /usr/bin/chromium-browser ]; then echo /usr/bin/chromium-browser
  elif [ -x "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" ]; then echo "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
  elif [ -x "/Applications/Chromium.app/Contents/MacOS/Chromium" ]; then echo "/Applications/Chromium.app/Contents/MacOS/Chromium"
  fi
}

if [ -n "${BOXEL_ENVIRONMENT:-}" ]; then
  ENV_SLUG=$(compute_env_slug "$BOXEL_ENVIRONMENT")
  export ENV_SLUG
  ENV_DB_SLUG=$(pg_db_slug "$ENV_SLUG")
  export ENV_DB_SLUG
  export ENV_MODE=true

  # Local HTTPS dev access in env mode: the realm-server terminates TLS
  # and serves HTTP/2 on its dynamic backend port using the same mkcert
  # leaf Traefik presents to the browser. Traefik re-originates an
  # HTTP/2-over-TLS connection to that backend (dev-service-registry
  # registers an https:// upstream and Traefik negotiates h2 via ALPN),
  # so the realm-server must hold the cert. HTTP/2 is a system invariant —
  # env mode never serves plain HTTP/1.1. The dev cert is mandatory here
  # (`mise run infra:ensure-dev-cert`); absent it the realm-server fails
  # startup loudly rather than silently downgrading. Clear any leaked
  # paths first, then point at the canonical dev cert if it exists. (vite
  # stays plain HTTP behind Traefik — it ignores these vars in env mode;
  # see packages/host/vite.config.mjs. NODE_EXTRA_CA_CERTS is set below so
  # Node clients trust the mkcert leaf in both modes.)
  unset REALM_SERVER_TLS_CERT_FILE REALM_SERVER_TLS_KEY_FILE
  _BOXEL_DEV_CERT_DIR="${BOXEL_DEV_CERT_DIR:-$HOME/.local/share/boxel/dev-certs}"
  if [ -f "$_BOXEL_DEV_CERT_DIR/localhost.pem" ] && [ -f "$_BOXEL_DEV_CERT_DIR/localhost-key.pem" ]; then
    export REALM_SERVER_TLS_CERT_FILE="$_BOXEL_DEV_CERT_DIR/localhost.pem"
    export REALM_SERVER_TLS_KEY_FILE="$_BOXEL_DEV_CERT_DIR/localhost-key.pem"
  fi
  unset _BOXEL_DEV_CERT_DIR

  # Service URLs (Traefik hostnames). Traefik terminates TLS on :443
  # with the mkcert leaf (`infra:ensure-dev-cert` provisioned;
  # traefik/dynamic/tls.yml references). Plain :80 routes 308-redirect
  # to https — see packages/host/scripts/traefik-helpers.js and
  # packages/realm-server/lib/dev-service-registry.ts. Everything is
  # https so the host app's same-origin / mixed-content rules don't
  # block fetches from the https host page to the realm services.
  export REALM_BASE_URL="https://realm-server.${ENV_SLUG}.localhost"
  export REALM_TEST_URL="https://realm-test.${ENV_SLUG}.localhost"
  export MATRIX_URL_VAL="https://matrix.${ENV_SLUG}.localhost"
  export WORKER_MGR_URL="https://worker.${ENV_SLUG}.localhost"
  export WORKER_TEST_MGR_URL="https://worker-test.${ENV_SLUG}.localhost"
  export PRERENDER_MGR_URL="https://prerender-mgr.${ENV_SLUG}.localhost"
  export ICONS_URL="https://icons.${ENV_SLUG}.localhost"
  export HOST_URL="https://host.${ENV_SLUG}.localhost"
  # The secure origin: a listener of the dev realm-server's own that serves
  # only the secure page shell (packages/realm-server/lib/secure-origin.ts),
  # registered with Traefik as `realm-server-secure`.
  export SECURE_ORIGIN_URL="https://realm-server-secure.${ENV_SLUG}.localhost/secure"

  # Database. Hyphens in slugs (e.g. `cs-12345-foo`) aren't valid in
  # unquoted Postgres identifiers, so use the underscored variant for
  # the DB name while keeping ENV_SLUG hyphenated for hostnames/paths.
  export PGDATABASE="${PGDATABASE:-boxel_${ENV_DB_SLUG}}"
  export PGDATABASE_TEST="boxel_test_${ENV_DB_SLUG}"

  # Ports (dynamic in env mode)
  export REALM_PORT=0
  export TEST_PORT=0
  export WORKER_PORT=0
  export WORKER_TEST_PORT=0
  export PRERENDER_PORT=0
  export PRERENDER_MGR_PORT=0
  export ICONS_PORT=0
  export SECURE_PORT=0
  export REALM_HISTORIAN_PORT=0

  # Paths. The history root holds realm-historian's repos (see
  # services/realm-historian), and it pairs with the database rather than the
  # checkout: realm_history_state holds each recorded realm's HEAD, a commit
  # in this root, so a stack that records into another root stalls the realm.
  # Each slug has its own database and so its own root. Standard-mode
  # checkouts all share the `boxel` database, so they share
  # `localhost_4201`, which no slug can name, since a slug has no underscores.
  export REALMS_ROOT="./realms/${ENV_SLUG}"
  export REALMS_TEST_ROOT="./realms/${ENV_SLUG}_test"
  export REALM_HISTORY_ROOT="$HOME/.local/share/boxel/realm-history/${ENV_SLUG}"
else
  # Capture previous ENV_MODE before resetting it, so we can detect transitions
  _PREV_ENV_MODE="${ENV_MODE:-}"
  export ENV_SLUG=""
  export ENV_DB_SLUG=""
  export ENV_MODE=""

  if [ "$_PREV_ENV_MODE" = true ]; then
    # Transitioning from env mode to standard mode in the same shell:
    # reset derived variables to standard defaults to avoid stale env-mode values.

    # Service URLs. Realm-server speaks HTTPS+HTTP/2 in local dev — the
    # dev cert is mandatory (see `infra:ensure-dev-cert` and the
    # repo-root README "Local HTTPS dev access" section).
    export REALM_BASE_URL="https://localhost:4201"
    export REALM_TEST_URL="https://localhost:4202"
    export MATRIX_URL_VAL="http://localhost:8008"
    export WORKER_MGR_URL="http://localhost:4210"
    export WORKER_TEST_MGR_URL="http://localhost:4211"
    export PRERENDER_MGR_URL="http://localhost:4222"
    export ICONS_URL="http://localhost:4206"
    export HOST_URL="https://localhost:4200"
    export SECURE_ORIGIN_URL="https://localhost:4208/secure"

    # Database
    export PGDATABASE="boxel"
    export PGDATABASE_TEST="boxel_test"

    # Ports (fixed in standard mode)
    export REALM_PORT=4201
    export TEST_PORT=4202
    export WORKER_PORT=4210
    export WORKER_TEST_PORT=4211
    export PRERENDER_PORT=4221
    export PRERENDER_MGR_PORT=4222
    export ICONS_PORT=4206
    export SECURE_PORT=4208
    export REALM_HISTORIAN_PORT=4214

    # Paths
    export REALMS_ROOT="./realms/localhost_4201"
    export REALMS_TEST_ROOT="./realms/localhost_4202"
    export REALM_HISTORY_ROOT="$HOME/.local/share/boxel/realm-history/localhost_4201"
  else
    # Fresh standard mode or non-env-mode shell:
    # use :- so production/staging env vars are not clobbered.

    # Service URLs — use :- so production/staging env vars are not
    # clobbered. Realm-server speaks HTTPS+HTTP/2 in local dev; the dev
    # cert is mandatory (see `infra:ensure-dev-cert` and the repo-root
    # README "Local HTTPS dev access").
    export REALM_BASE_URL="${REALM_BASE_URL:-https://localhost:4201}"
    export REALM_TEST_URL="${REALM_TEST_URL:-https://localhost:4202}"
    export MATRIX_URL_VAL="${MATRIX_URL_VAL:-http://localhost:8008}"
    export WORKER_MGR_URL="${WORKER_MGR_URL:-http://localhost:4210}"
    export WORKER_TEST_MGR_URL="${WORKER_TEST_MGR_URL:-http://localhost:4211}"
    export PRERENDER_MGR_URL="${PRERENDER_MGR_URL:-http://localhost:4222}"
    export ICONS_URL="${ICONS_URL:-http://localhost:4206}"
    export HOST_URL="${HOST_URL:-https://localhost:4200}"
    export SECURE_ORIGIN_URL="${SECURE_ORIGIN_URL:-https://localhost:4208/secure}"

    # Database
    export PGDATABASE="${PGDATABASE:-boxel}"
    export PGDATABASE_TEST="${PGDATABASE_TEST:-boxel_test}"

    # Ports (fixed in standard mode)
    export REALM_PORT="${REALM_PORT:-4201}"
    export TEST_PORT="${TEST_PORT:-4202}"
    export WORKER_PORT="${WORKER_PORT:-4210}"
    export WORKER_TEST_PORT="${WORKER_TEST_PORT:-4211}"
    export PRERENDER_PORT="${PRERENDER_PORT:-4221}"
    export PRERENDER_MGR_PORT="${PRERENDER_MGR_PORT:-4222}"
    export ICONS_PORT="${ICONS_PORT:-4206}"
    export SECURE_PORT="${SECURE_PORT:-4208}"
    export REALM_HISTORIAN_PORT="${REALM_HISTORIAN_PORT:-4214}"

    # Paths
    export REALMS_ROOT="${REALMS_ROOT:-./realms/localhost_4201}"
    export REALMS_TEST_ROOT="${REALMS_TEST_ROOT:-./realms/localhost_4202}"
    export REALM_HISTORY_ROOT="${REALM_HISTORY_ROOT:-$HOME/.local/share/boxel/realm-history/localhost_4201}"
  fi

  unset _PREV_ENV_MODE

  # Local HTTPS dev access: when the cert provisioned by
  # `mise run infra:ensure-dev-cert` is present, expose its paths to
  # the realm-server so it terminates HTTPS+HTTP/2 on the canonical
  # port, and point Node clients at mkcert's local CA via
  # NODE_EXTRA_CA_CERTS so they trust the cert without requiring
  # `mkcert -install` to have written it into the system trust store.
  # If the cert is missing, the realm-server falls back to plain HTTP
  # (tests/CI path). See the repo-root README "Local HTTPS dev access".
  _BOXEL_DEV_CERT_DIR="${BOXEL_DEV_CERT_DIR:-$HOME/.local/share/boxel/dev-certs}"
  _BOXEL_DEV_CERT_FILE="$_BOXEL_DEV_CERT_DIR/localhost.pem"
  _BOXEL_DEV_KEY_FILE="$_BOXEL_DEV_CERT_DIR/localhost-key.pem"
  if [ -f "$_BOXEL_DEV_CERT_FILE" ] && [ -f "$_BOXEL_DEV_KEY_FILE" ]; then
    export REALM_SERVER_TLS_CERT_FILE="$_BOXEL_DEV_CERT_FILE"
    export REALM_SERVER_TLS_KEY_FILE="$_BOXEL_DEV_KEY_FILE"
    # Vite's dev server terminates TLS using the same cert (see
    # packages/host/vite.config.mjs). Flip HOST_URL to https so every
    # consumer (browser, realm-server distURL rewriter, prerender
    # standby probe) hits the same scheme — mixing http + https
    # between vite and realm-server triggers CORS preflight failures
    # ("Redirect is not allowed for a preflight request").
    export HOST_URL="https://localhost:4200"
    # `NODE_EXTRA_CA_CERTS` is tested first, and deliberately. It accepts a
    # single PEM path rather than a list, so a value the developer set already
    # is one to leave alone — they have mkcert's CA in it or know what they are
    # doing. Testing that before running mkcert, rather than after, keeps the
    # common case from running mkcert at all. This file is re-sourced on every
    # shell prompt, because mise reads the environment back through it and
    # `.mise.toml` pre-exports it, and mkcert is a costly call from here: when
    # it is a mise shim, it starts a whole mise process, which sources this
    # file again. _boxel_mkcert_caroot, above, cuts that chain at its second
    # level, so the one lookup that does happen cannot loop back through this
    # file. The other short-lived commands this file runs exit at once and do
    # not accumulate.
    if [ -z "${NODE_EXTRA_CA_CERTS:-}" ]; then
      _BOXEL_MKCERT_CAROOT="$(_boxel_mkcert_caroot)"
      if [ -n "$_BOXEL_MKCERT_CAROOT" ] && [ -f "$_BOXEL_MKCERT_CAROOT/rootCA.pem" ]; then
        export NODE_EXTRA_CA_CERTS="$_BOXEL_MKCERT_CAROOT/rootCA.pem"
      fi
      unset _BOXEL_MKCERT_CAROOT
    fi
  fi
  unset _BOXEL_DEV_CERT_DIR _BOXEL_DEV_CERT_FILE _BOXEL_DEV_KEY_FILE

fi

# Where the host test runner (testem) serves the test page. Host tests render
# the secure origin's credential fields, so the dev realm-server lets this
# origin frame them, alongside HOST_URL.
export HOST_TEST_RUNNER_URL="${HOST_TEST_RUNNER_URL:-http://localhost:7357}"

# Media cache (declared captures: poster/thumb/rendition).
# Without a store the capture pipeline is disabled and every
# `_capture/...?name=` URL 404s forever, so local dev defaults to a disk
# store under the same ~/.local/share/boxel home the dev certs use.
#
# An object directory must pair one-to-one with a media_cache_ledger: the
# reclaim and GC paths count references only in their own ledger before
# deleting from the store, and object keys are content hashes the disk
# adapter dedupes on, so two ledgers over one directory let either delete
# bytes the other still serves. Hence the per-slug scoping (each slug's dir
# pairs with its dev database's ledger; standard-mode checkouts all share
# the `boxel` database, so they correctly share the `local` directory), and
# hence the test stack — PGDATABASE_TEST is a second ledger under the same
# slug — runs storeless: services/test-realms and services/worker-test
# blank this variable. Deployed environments use S3 (MEDIA_CACHE_BUCKET)
# instead. CI is left unset on purpose: captures would add prerender work
# at service boot and land thumbnails in Percy snapshots on a
# race-dependent schedule.
if [ -z "${CI:-}" ]; then
  export MEDIA_CACHE_DIR="${MEDIA_CACHE_DIR:-$HOME/.local/share/boxel/media-cache/${ENV_SLUG:-local}}"
fi

# Puppeteer bundles a Chrome and downloads it at install time, and the
# lockfile's tree pins a build with a known h2 stream-window bug: it hangs the
# dev prerender forever on the first cold-start fetch of vite's large
# pre-optimized `indexeddb-crypto-store` chunk (matrix-js-sdk). Newer Chrome
# does not hit it. Both prerender's BrowserManager and the standby-warmup probe
# (`scripts/wait-for-host-standby.ts`) honor `PUPPETEER_EXECUTABLE_PATH`, so
# point them at the system chrome when one is installed. Devs without
# google-chrome keep the bundled puppeteer chromium.
#
# Setting it also stops the install-time download, because puppeteer reads the
# variable as "a browser was supplied". That download is otherwise repeated by
# every job in CI — two archives from Google's storage, on each of twenty-odd
# shards — and a 403 there fails dependency installation, and the job with it.
#
# Like the Percy block below, this sits outside the env/standard branches
# above. The host-test job runs in env mode (BOXEL_ENVIRONMENT set), whose
# branch resolved no Chrome path, so CI was downloading a browser while Percy
# beside it used the image's copy.
if [ -z "${PUPPETEER_EXECUTABLE_PATH:-}" ]; then
  _boxel_chrome="$(_boxel_resolve_chrome)"
  [ -n "$_boxel_chrome" ] && export PUPPETEER_EXECUTABLE_PATH="$_boxel_chrome"
  unset _boxel_chrome
fi

# Percy bundles its own Chromium and downloads + unzips it on first use
# (@percy/core install.js) via extract-zip, whose extraction step hangs
# indefinitely on Node 24.x — `percy exec` then never reaches the test
# command it wraps, so the host suite never runs and no junit report is
# written. @percy/core honors PERCY_BROWSER_EXECUTABLE and skips the download
# when it points at an existing binary. This sits outside the env/standard
# branches above because the host-test job runs in env mode (BOXEL_ENVIRONMENT
# set), whose branch resolves no Chrome path. Reuse PUPPETEER_EXECUTABLE_PATH
# when standard mode already set it, otherwise detect the system Chrome.
if [ -z "${PERCY_BROWSER_EXECUTABLE:-}" ]; then
  _boxel_percy_chrome="${PUPPETEER_EXECUTABLE_PATH:-$(_boxel_resolve_chrome)}"
  if [ -n "$_boxel_percy_chrome" ] && [ -x "$_boxel_percy_chrome" ]; then
    export PERCY_BROWSER_EXECUTABLE="$_boxel_percy_chrome"
  fi
  unset _boxel_percy_chrome
fi

# Trust the mkcert root CA in Node clients regardless of env-mode vs
# standard mode. Both modes present the same mkcert leaf to clients —
# standard mode via the realm-server's own h2 dispatcher, env mode via
# Traefik terminating TLS on the public `*.<slug>.localhost` hostnames —
# so any Node-side fetch to one of those https URLs needs the CA
# trusted to pass `tls.checkServerIdentity`. Without this, env-mode
# realm-server's startup `getIndexHTML()` smoke-test fetch fails with
# `TypeError: fetch failed` and `process.exit(-2)` — the visible
# symptom is realm-server crash-looping and every public URL 502-ing.
# Tested before mkcert runs, for the reasons given at the other call site
# above: a developer's own value is left alone, and this file is re-sourced per
# prompt, so an unguarded mkcert, which through a mise shim is a whole mise
# process, would run on every prompt in every shell.
if [ -z "${NODE_EXTRA_CA_CERTS:-}" ]; then
  _BOXEL_MKCERT_CAROOT="$(_boxel_mkcert_caroot)"
  if [ -n "$_BOXEL_MKCERT_CAROOT" ] && [ -f "$_BOXEL_MKCERT_CAROOT/rootCA.pem" ]; then
    export NODE_EXTRA_CA_CERTS="$_BOXEL_MKCERT_CAROOT/rootCA.pem"
  fi
  unset _BOXEL_MKCERT_CAROOT
fi
unset -f _boxel_mkcert_caroot
