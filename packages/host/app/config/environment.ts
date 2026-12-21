import { assert } from '@ember/debug';
import loadConfigFromMeta from '@embroider/config-meta-loader';

const config = loadConfigFromMeta('@cardstack/host') as unknown;

assert(
  'config is not an object',
  typeof config === 'object' && config !== null,
);
assert(
  'modulePrefix was not detected on your config',
  'modulePrefix' in config && typeof config.modulePrefix === 'string',
);
assert(
  'locationType was not detected on your config',
  'locationType' in config && typeof config.locationType === 'string',
);
assert(
  'rootURL was not detected on your config',
  'rootURL' in config && typeof config.rootURL === 'string',
);
assert(
  'APP was not detected on your config',
  'APP' in config && typeof config.APP === 'object',
);

export default config as {
  environment: string;
  modulePrefix: string;
  podModulePrefix: string;
  locationType: 'history' | 'hash' | 'none' | 'auto';
  rootURL: string;
  APP: Record<string, unknown>;
  matrixURL: string;
  matrixServerName: string;
  // BOXEL_SINGLE_REALM_SERVER (config/environment.js): realm lists come only
  // from this host's own realm server, and the realm-list account data is
  // neither trusted nor written.
  singleRealmServer: boolean;

  realmServerURL: string;
  resolvedBaseRealmURL: string;
  resolvedCatalogRealmURL: string | undefined;
  resolvedSkillsRealmURL: string;
  resolvedOpenRouterRealmURL: string | undefined;
  resolvedPretuiRealmURL: string;
  resolvedTestRealmURL: string;
  hostsOwnAssets: boolean;
  realmsServed?: string[];
  logLevels: string;
  iconsURL: string;
  secureOriginURL: string;
  autoSaveDelayMs: number;
  autoSaveQuietPeriodMs: number;
  autoSaveMaxWaitMs: number;
  monacoDebounceMs: number;
  monacoCursorDebounceMs: number;
  loginMessageTimeoutMs: number;
  minSaveTaskDurationMs: number;
  cardRenderTimeout: number;
  sqlSchema: string;
  // Test builds only: see `indexVisitProducer` in config/environment.js.
  indexVisitProducer?: string;
  assetsURL: string;
  stripePaymentLink: string;
  featureFlags?: {
    // Host Mode v2: the publish dialog manages the realm's host URLs, in
    // place of v1 publishing.
    hostModeV2?: boolean;
    LIMIT_REQUESTS_IN_FLIGHT?: boolean;
    ACCOUNT_SWITCHER?: boolean;
    // Boxel Connect: a site's visitor connects their Boxel account to the
    // site's realm (`services/boxel-connect.ts`).
    boxelConnect?: boolean;
  };
  publishedRealmDomainOverrides: string;
  publishedRealmBoxelSpaceDomain: string;
  publishedRealmBoxelSiteDomain: string;
  defaultSystemCardId?: string;
  defaultFieldSpecId?: string;
  cardSizeLimitBytes: number;
  fileSizeLimitBytes: number;
  audioSizeLimitBytes: number;
  videoSizeLimitBytes: number;
} & Record<string, unknown>;
