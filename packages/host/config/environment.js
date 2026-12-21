'use strict';

const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const DEFAULT_CARD_RENDER_TIMEOUT_MS = 30_000;
const DEFAULT_CARD_SIZE_LIMIT_BYTES = 512 * 1024; // 512KB
const DEFAULT_FILE_SIZE_LIMIT_BYTES = 5 * 1024 * 1024; // 5MB
const DEFAULT_AUDIO_SIZE_LIMIT_BYTES = 20 * 1024 * 1024; // 20MB
const DEFAULT_VIDEO_SIZE_LIMIT_BYTES = 50 * 1024 * 1024; // 50MB

let sqlSchema = fs.readFileSync(getLatestSchemaFile(), 'utf8');

// Classic ember-cli injected APP.version automatically; the Vite/Embroider
// build does not, so we populate it here from package.json + the short git
// SHA (matching ember-cli's `0.0.0+abcdef12` shape) so the submode-switcher
// tooltip and any other consumer keeps working.
function computeAppVersion() {
  let pkgVersion = '0.0.0';
  try {
    pkgVersion = require('../package.json').version || pkgVersion;
  } catch (_) {
    // fall through with default
  }
  let sha = '';
  try {
    sha = execSync('git rev-parse --short=8 HEAD', {
      cwd: __dirname,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .toString()
      .trim();
  } catch (_) {
    // git unavailable (e.g. docker build without .git); fall back to pkg only
  }
  return sha ? `${pkgVersion}+${sha}` : pkgVersion;
}
const APP_VERSION = computeAppVersion();

// Environment-mode: when BOXEL_ENVIRONMENT is set, derive default URLs from Traefik hostnames.
// ENV_SLUG is set by mise's env-vars.sh; fall back to computing it for non-mise contexts.
function getEnvSlug() {
  if (process.env.ENV_SLUG) return process.env.ENV_SLUG;
  let raw = process.env.BOXEL_ENVIRONMENT || '';
  return raw
    .toLowerCase()
    .replace(/\//g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

function environmentDefaults() {
  if (!process.env.BOXEL_ENVIRONMENT) {
    // Local realm-server speaks HTTPS+HTTP/2 in every environment
    // (dev + Host Tests + Live Tests). The dev cert is mandatory (see
    // `infra:ensure-dev-cert`); there is no HTTP fallback. Test mode
    // still uses these defaults — the host's in-memory test-realm
    // registry intercepts `http://test-realm/...` fetches before they
    // hit the wire, while fetches to the realm-server's real wire URL
    // need to go to https to match the actual listener. See the
    // repo-root README "Local HTTPS dev access".
    return {
      realmServerURL: 'https://localhost:4201/',
      realmHost: 'localhost:4201',
      iconsURL: 'http://localhost:4206',
      secureOriginURL: 'https://localhost:4208/secure',
      matrixURL: 'http://localhost:8008',
      baseRealmURL: 'https://localhost:4201/base/',
      catalogRealmURL: 'https://localhost:4201/catalog/',
      skillsRealmURL: 'https://localhost:4201/skills/',
      openRouterRealmURL: 'https://localhost:4201/openrouter/',
      pretuiRealmURL: 'https://localhost:4201/pretui/',
      testRealmURL: 'https://localhost:4202/test/',
    };
  }
  let slug = getEnvSlug();
  let realmHost = `realm-server.${slug}.localhost`;
  // Env-mode services sit behind Traefik, which terminates TLS on :443
  // with the mkcert leaf and 308-redirects :80 to https. The host page
  // is loaded over https, so the realm URLs the host bundle fetches
  // must match — http URLs trigger mixed-content blocking, and the
  // CORS preflight refuses to follow Traefik's http→https redirect
  // ("Redirect is not allowed for a preflight request"). Mirrors the
  // standard-mode `https://localhost:4201` defaults above.
  return {
    realmServerURL: `https://${realmHost}/`,
    realmHost,
    iconsURL: `https://icons.${slug}.localhost`,
    secureOriginURL: `https://realm-server-secure.${slug}.localhost/secure`,
    matrixURL: `https://matrix.${slug}.localhost`,
    baseRealmURL: `https://${realmHost}/base/`,
    catalogRealmURL: `https://${realmHost}/catalog/`,
    skillsRealmURL: `https://${realmHost}/skills/`,
    openRouterRealmURL: `https://${realmHost}/openrouter/`,
    pretuiRealmURL: `https://${realmHost}/pretui/`,
    // mise-tasks/services/test-realms registers the live test realm at
    // `https://realm-test.${slug}.localhost/test/` in env mode (the
    // counterpart to standard mode's `https://localhost:4202/test/`).
    testRealmURL: `https://realm-test.${slug}.localhost/test/`,
  };
}

module.exports = function (environment) {
  let defaults = environmentDefaults();
  let skipCatalog = process.env.SKIP_CATALOG === 'true';
  // BOXEL_SINGLE_REALM_SERVER=true builds a host for a test stack that runs
  // its own realm server but shares a Matrix server with another stack (for
  // example, the Railway derived stack, which shares the Query V2 stack's
  // Synapse).
  // A user's realm lists live in their Matrix account data
  // (`app.boxel.realm-servers` and the legacy `app.boxel.realms`), so both
  // stacks' hosts read the same lists. In this mode the host assembles the
  // user's realms only from its own realm server (`_realm-auth`), ignores
  // every entry in both keys instead of asserting that each trusted server is
  // its own (which logs the user out), and never writes either key, so the
  // other stack's sessions are left as they were. Unset or false is the
  // normal host. The Railway host image requires it to be set explicitly
  // (deploy/railway/packages/host/railway-host.Dockerfile).
  let singleRealmServer = process.env.BOXEL_SINGLE_REALM_SERVER ?? 'false';
  if (!['true', 'false'].includes(singleRealmServer)) {
    throw new Error('BOXEL_SINGLE_REALM_SERVER must be true or false');
  }

  const ENV = {
    modulePrefix: '@cardstack/host',
    environment,
    // The deployed environment (staging / production / local), distinct from
    // `environment` above — that is the Ember build mode, which is 'production'
    // for any minified deploy regardless of where it runs. The realm-server
    // overwrites this at serve time from its REALM_SENTRY_ENVIRONMENT; the
    // default covers local dev where the host isn't served through it.
    hostedEnvironment: 'local',
    // See BOXEL_SINGLE_REALM_SERVER above.
    singleRealmServer: singleRealmServer === 'true',
    rootURL: '/',
    locationType: 'history',
    EmberENV: {
      EXTEND_PROTOTYPES: false,
      FEATURES: {
        // Here you can enable experimental features on an ember canary build
        // e.g. EMBER_NATIVE_DECORATOR_SUPPORT: true
      },
    },

    APP: {
      // Here you can pass flags/options to your application instance
      // when it is created
      version: APP_VERSION,
    },
    'ember-cli-mirage': {
      enabled: false,
    },
    logLevels:
      process.env.LOG_LEVELS || '*=info,matrix=info,realm:events=debug',
    // In environment mode, use computed Traefik hostname (not env var,
    // which may be stale from mise's shell-activation cache in standard
    // mode and would otherwise force an http:// matrix URL onto an
    // https:// host page).
    matrixURL: process.env.BOXEL_ENVIRONMENT
      ? defaults.matrixURL
      : process.env.MATRIX_URL || defaults.matrixURL,
    matrixServerName: process.env.MATRIX_SERVER_NAME || 'localhost',
    autoSaveDelayMs: 500,
    // A card edit is saved once typing pauses for this long, and at least this
    // often while typing goes on without a pause.
    autoSaveQuietPeriodMs: 1500,
    autoSaveMaxWaitMs: 10000,
    monacoDebounceMs: 500,
    monacoCursorDebounceMs: 200,
    loginMessageTimeoutMs: 1000,
    minSaveTaskDurationMs: 1000,
    cardRenderTimeout: Number(
      process.env.RENDER_TIMEOUT_MS ?? DEFAULT_CARD_RENDER_TIMEOUT_MS,
    ),
    cardSizeLimitBytes: Number(
      process.env.CARD_SIZE_LIMIT_BYTES ?? DEFAULT_CARD_SIZE_LIMIT_BYTES,
    ),
    fileSizeLimitBytes: Number(
      process.env.FILE_SIZE_LIMIT_BYTES ?? DEFAULT_FILE_SIZE_LIMIT_BYTES,
    ),
    audioSizeLimitBytes: Number(
      process.env.AUDIO_SIZE_LIMIT_BYTES ?? DEFAULT_AUDIO_SIZE_LIMIT_BYTES,
    ),
    videoSizeLimitBytes: Number(
      process.env.VIDEO_SIZE_LIMIT_BYTES ?? DEFAULT_VIDEO_SIZE_LIMIT_BYTES,
    ),
    // In environment mode, use computed Traefik hostname (not env var, which
    // may be stale from mise's shell-activation cache in standard mode).
    iconsURL: process.env.BOXEL_ENVIRONMENT
      ? defaults.iconsURL
      : process.env.ICONS_URL || defaults.iconsURL,
    // The secure origin's page shell, where credentials are typed (see
    // packages/realm-server/lib/secure-origin.ts). Same env-mode rule as
    // iconsURL above.
    secureOriginURL: process.env.BOXEL_ENVIRONMENT
      ? defaults.secureOriginURL
      : process.env.SECURE_ORIGIN_URL || defaults.secureOriginURL,
    publishedRealmBoxelSpaceDomain:
      process.env.PUBLISHED_REALM_BOXEL_SPACE_DOMAIN || defaults.realmHost,
    publishedRealmBoxelSiteDomain:
      process.env.PUBLISHED_REALM_BOXEL_SITE_DOMAIN || defaults.realmHost,
    // A realm server serving the host puts its own value here; a host served
    // on its own, as in development, reads the same variable.
    publishedRealmDomainOverrides:
      process.env.PUBLISHED_REALM_DOMAIN_OVERRIDES || '',

    // the fields below may be rewritten by the realm server
    hostsOwnAssets: true,
    // CS-10055: realm-server injects per-request when the request is for
    // a realm whose config card has hostRoutingRules; empty otherwise.
    hostRoutingMap: [],
    realmServerURL: process.env.REALM_SERVER_DOMAIN || defaults.realmServerURL,
    resolvedBaseRealmURL:
      process.env.RESOLVED_BASE_REALM_URL || defaults.baseRealmURL,
    resolvedCatalogRealmURL: skipCatalog
      ? undefined
      : process.env.RESOLVED_CATALOG_REALM_URL || defaults.catalogRealmURL,
    resolvedSkillsRealmURL:
      process.env.RESOLVED_SKILLS_REALM_URL || defaults.skillsRealmURL,
    resolvedOpenRouterRealmURL:
      process.env.RESOLVED_OPENROUTER_REALM_URL || defaults.openRouterRealmURL,
    resolvedPretuiRealmURL:
      process.env.RESOLVED_PRETUI_REALM_URL || defaults.pretuiRealmURL,
    // The live test realm-server's /test/ realm — used by host tests
    // that load source modules from it via
    // `tests/helpers#testModuleRealm`. Derived from BOXEL_ENVIRONMENT via
    // `defaults.testRealmURL` above (localhost:4202 in standard mode,
    // realm-test.<slug>.localhost in env mode). Explicit
    // `REALM_TEST_URL` overrides take precedence for non-CI consumers
    // that want a custom test realm endpoint. The override accepts
    // either a base host URL (which gets `/test/` appended) or a value
    // that already names the `/test` realm — without the latter case
    // a path like `https://my-host/test/` would become
    // `https://my-host/test/test/`.
    resolvedTestRealmURL: (() => {
      if (!process.env.REALM_TEST_URL) return defaults.testRealmURL;
      let normalized = process.env.REALM_TEST_URL.replace(/\/$/, '');
      return normalized.endsWith('/test')
        ? `${normalized}/`
        : `${normalized}/test/`;
    })(),
    featureFlags: {
      // On in the staging build only (`config/staging.env`). Set
      // HOST_MODE_V2=true to turn it on in a local build.
      hostModeV2: process.env.HOST_MODE_V2 === 'true',
      // Holds a tab's requests to one origin to a fixed number in flight, and
      // sends writes and auth ahead of reads (lib/request-limiter.ts).
      LIMIT_REQUESTS_IN_FLIGHT: process.env.LIMIT_REQUESTS_IN_FLIGHT === 'true',
      // Keeps other accounts in this browser and switches between them from
      // the avatar menu. Needs the realm server's ACCOUNT_SWITCHER_ENABLED.
      ACCOUNT_SWITCHER: process.env.ACCOUNT_SWITCHER === 'true',
      // Boxel Connect: a site's visitor connects their Boxel account to the
      // site's realm. On in the staging build only (`config/staging.env`).
      // Set BOXEL_CONNECT=true to turn it on in a local build.
      boxelConnect: process.env.BOXEL_CONNECT === 'true',
    },
  };

  // Where each `@cardstack/…` prefix realm is served. This answers a different
  // question from the `resolved*RealmURL` values it is built from: those say
  // which realms are part of this environment — a list the test environment
  // trims for isolation — while this says where a prefix resolves to, which
  // the realm-server registers for any realm it starts regardless. Keeping
  // them separate is what lets the host agree with the realm-server about the
  // prefix set without also joining the catalog realm to every test's realm
  // list. A realm absent from this build has no entry, and its prefix goes
  // unregistered.
  //
  // The prefixes are spelled here because this file is CommonJS evaluated at
  // build time and cannot import `PREFIX_REALMS`. A realm-server test asserts
  // that every key here is declared there, so the two cannot drift apart
  // silently.
  ENV.prefixRealmURLs = Object.fromEntries(
    [
      ['@cardstack/base/', ENV.resolvedBaseRealmURL],
      ['@cardstack/catalog/', ENV.resolvedCatalogRealmURL],
      ['@cardstack/skills/', ENV.resolvedSkillsRealmURL],
      ['@cardstack/openrouter/', ENV.resolvedOpenRouterRealmURL],
      ['@cardstack/pretui/', ENV.resolvedPretuiRealmURL],
    ].filter(([, url]) => typeof url === 'string' && url !== ''),
  );

  if (environment === 'test') {
    // Testem prefers this...
    ENV.locationType = 'none';

    // keep test console output quieter
    ENV.APP.LOG_ACTIVE_GENERATION = false;
    ENV.APP.LOG_VIEW_LOOKUPS = false;

    ENV.APP.rootElement = '#ember-testing';
    ENV.APP.autoboot = false;
    ENV.autoSaveDelayMs = 0;
    ENV.autoSaveQuietPeriodMs = 0;
    ENV.monacoDebounceMs = 0;
    ENV.monacoCursorDebounceMs = 0;
    ENV.realmServerURL = 'http://test-realm';
    ENV.loginMessageTimeoutMs = 0;
    ENV.minSaveTaskDurationMs = 0;
    ENV.sqlSchema = sqlSchema;
    ENV.featureFlags = {};
    // The index visit producer the test worker indexes with: `browser`, the
    // default, or another producer in `indexVisitProducers`. Read when the
    // test build is made, so the indexing tests run against another indexer
    // in a build made with `INDEX_VISIT_PRODUCER` set.
    ENV.indexVisitProducer = process.env.INDEX_VISIT_PRODUCER || 'browser';

    // Neither the catalog nor the OpenRouter realm belongs to a test's realm
    // list: a test's definitions and search results must come from its own
    // realm rather than from whatever a running catalog happens to hold, and
    // tests exercising the model cost-tier lookup point OpenRouter at their own
    // test realm. Their prefixes are unaffected — `prefixRealmURLs` above was
    // built before this, so a prefix still resolves to a realm the
    // realm-server started.
    ENV.resolvedCatalogRealmURL = undefined;
    ENV.resolvedOpenRouterRealmURL = undefined;
    ENV.defaultSystemCardId = 'http://test-realm/test/SystemCard/default';
    ENV.defaultFieldSpecId = 'http://test-realm/test/fields/field';
  }

  if (environment === 'production') {
    // here you can enable a production-specific feature
    ENV.logLevels = '*=warn';
  }

  // The catalog owns these defaults wherever it is part of the environment.
  // A test build is never such an environment — `resolvedCatalogRealmURL` is
  // cleared above — so the test-realm ids assigned there survive, and a test's
  // definitions never depend on what a running catalog holds.
  // They name the catalog by its prefix, so the ids are the same in every
  // environment and the realm-server serves them unchanged.
  if (ENV.resolvedCatalogRealmURL) {
    ENV.defaultSystemCardId = '@cardstack/catalog/SystemCard/default';
    ENV.defaultFieldSpecId = '@cardstack/catalog/Spec/fields/field';
  }

  return ENV;
};

function getLatestSchemaFile() {
  const migrationsDir = path.resolve(
    path.join(__dirname, '..', '..', 'postgres', 'migrations'),
  );
  const removalMigrationsDir = path.resolve(
    path.join(__dirname, '..', '..', 'postgres', 'migrations-removal'),
  );
  // Latest timestamped migration across both phases (additive in migrations/,
  // destructive in migrations-removal/). Only timestamped migration files count
  // — ignores non-migration entries such as `package.json` (pins the dir to
  // type:commonjs).
  let migrations = [
    ...fs.readdirSync(migrationsDir),
    ...fs.readdirSync(removalMigrationsDir),
  ];
  let lastMigration = migrations
    .filter((f) => /^\d+_/.test(f))
    .sort()
    .pop();
  const schemaDir = path.join(__dirname, 'schema');
  let files = fs.readdirSync(schemaDir);
  let latestSchemaFile = files
    .filter((f) => /^\d+_schema\.sql$/.test(f))
    .sort()
    .pop();
  if (
    lastMigration.replace(/_.*/, '') !== latestSchemaFile.replace(/_.*/, '') &&
    ['development', 'test'].includes(process.env.EMBER_ENV)
  ) {
    throw new Error(
      `The sqlite schema file is out of date--please regenerate the sqlite schema file using \`pnpm make-schema\` in the postgres package`,
    );
  }
  return path.join(schemaDir, latestSchemaFile);
}
