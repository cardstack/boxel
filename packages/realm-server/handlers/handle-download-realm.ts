import type Koa from 'koa';
import type { DBAdapter, RateLimitStore } from '@cardstack/runtime-common';
import {
  CLIENT_IP_HEADER,
  counterKey,
  DBRateLimitStore,
  ensureTrailingSlash,
  fetchUserPermissions,
  isRateLimitUnavailable,
  logger,
  param,
  query,
  SupportedMimeType,
} from '@cardstack/runtime-common';
import { AuthenticationError } from '@cardstack/runtime-common/router';
import { parseRealmsParam } from '@cardstack/runtime-common/search-utils';
import { verifyURLSignature } from '@cardstack/runtime-common/url-signature-node';
import archiver, { type Archiver } from 'archiver';
import { once } from 'node:events';
import type { FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import fsExtra from 'fs-extra';
const { existsSync, statSync } = fsExtra;
import type { CreateRoutesArgs } from '../routes.ts';
import {
  createReadStream,
  limitFileOperation,
  listDirectory,
  open,
  stat,
} from '../lib/limited-fs.ts';
import {
  CallerLimitAlert,
  takeFromCallerLimit,
  tokenBucket,
  type CallerLimit,
  type CallerLimitOutcome,
  type CallerPlaceLimit,
} from '../lib/oauth-provider/caller-limit.ts';
import { realmDiskPath } from '../lib/realm-disk-path.ts';
import { retrieveUserSessionClaim } from '../utils/jwt.ts';
import {
  buildReadableRealms,
  getPublishedRealmURLs,
} from '../utils/realm-readability.ts';
import {
  fetchRequestFromContext,
  sendResponseForBadRequest,
  sendResponseForForbiddenRequest,
  sendResponseForNotFound,
  sendResponseForSystemError,
  sendResponseForUnauthorizedRequest,
  setContextResponse,
} from '../middleware/index.ts';

const log = logger('download-realm');

// A download reads every file in a realm from the filesystem all realms share,
// which is billed by the byte, so each caller gets a burst of them that
// refills evenly over the hour. A realm larger than this counts as one download
// for each such part of it.
const BYTES_PER_DOWNLOAD = 100_000_000;
const SIGNED_IN_DOWNLOADS = tokenBucket({ requests: 30, windowSeconds: 3600 });
// Accounts are free to make, so signed-in callers are also counted by where
// they call from, with room for an office or a school. No ceiling covers them
// all together, since reaching it would refuse every signed-in user.
const SIGNED_IN_DOWNLOADS_FROM_ONE_PLACE: CallerPlaceLimit = {
  perAddress: { requests: 100, windowSeconds: 3600 },
  perNetwork: { requests: 300, windowSeconds: 3600 },
};
// Callers who aren't signed in are counted by address, by network and all
// together, so callers at many addresses are bounded too. Reaching the last
// refuses none of the signed-in ones.
const ANONYMOUS_DOWNLOADS: CallerLimit = {
  perAddress: { requests: 10, windowSeconds: 3600 },
  perNetwork: { requests: 50, windowSeconds: 3600 },
  overall: { requests: 500, windowSeconds: 3600 },
  alertAfter: 250,
};
const anonymousDownloadsAlert = new CallerLimitAlert(
  ANONYMOUS_DOWNLOADS,
  'realm-downloads',
  (l) =>
    `realm downloads by callers who aren't signed in are running above ${l.alertAfter} of the overall limit of ${l.overall.requests} per ${l.overall.windowSeconds} seconds; once it is reached, nobody can download a realm without signing in`,
);

export default function handleDownloadRealm({
  dbAdapter,
  realmSecretSeed,
  reconciler,
  realmsRootPath,
}: CreateRoutesArgs): (ctxt: Koa.Context, next: Koa.Next) => Promise<void> {
  let limits = new DBRateLimitStore(dbAdapter);
  return async function (ctxt: Koa.Context, _next: Koa.Next) {
    let request = await fetchRequestFromContext(ctxt);
    let url = new URL(request.url);

    let realmList = parseRealmsParam(url);
    if (realmList.length === 0) {
      let realmParam =
        url.searchParams.get('realm') ?? url.searchParams.get('realmURL');
      if (realmParam) {
        realmList = [ensureTrailingSlash(realmParam)];
      }
    }

    if (realmList.length !== 1) {
      await sendResponseForBadRequest(
        ctxt,
        'A single realm must be specified via ?realm=<url> or ?realms=<url>',
      );
      return;
    }

    let realmURL = ensureTrailingSlash(realmList[0]);
    let parsedRealmURL: URL;
    try {
      parsedRealmURL = new URL(realmURL);
      realmURL = ensureTrailingSlash(parsedRealmURL.href);
    } catch {
      await sendResponseForBadRequest(
        ctxt,
        `Invalid realm URL supplied: ${realmURL}`,
      );
      return;
    }
    // Resolve the realm's disk path WITHOUT iterating `realms[]`. Phase 3
    // lazy mount (CS-10894) leaves non-pinned realms absent from
    // `realms[]` until something drives a request-path `lookupOrMount`;
    // iterating `realms[]` here would 404 a perfectly valid post-restart
    // download (CS-11270).
    //
    // We don't need a started Realm to stream the archive — the download
    // is `appendDirectory(archive, realmPath)` over on-disk files,
    // which exist whether or not the realm process is running. Two-tier
    // lookup mirrors how `identifyFederatedCaller` does presence checks:
    //   1. `reconciler.mounted` — already-mounted realms (including
    //      pinned bootstrap realms and any non-pinned realm that has
    //      been lazy-mounted earlier in this process's lifetime, as
    //      well as constructor-supplied test realms registered via
    //      `registerExistingMounts`). Use `realm.dir` directly.
    //   2. `realm_registry` — non-pinned realms that haven't been
    //      mounted yet on this instance. Resolve the disk path from
    //      the row's `kind` + `disk_id`. This is the post-restart path
    //      CS-11270 is about.
    let mounted = reconciler.mounted.get(realmURL);
    let registryRow = mounted
      ? null
      : await fetchRegistryRow(dbAdapter, realmURL);
    if (!mounted && !registryRow) {
      await sendResponseForNotFound(ctxt, `Realm not found: ${realmURL}`);
      return;
    }

    let publishedRealmURLs = await getPublishedRealmURLs(dbAdapter, [realmURL]);
    // Support token via query param for streaming downloads (browser navigates directly)
    let tokenFromQuery = url.searchParams.get('token');
    let authorization = ctxt.req.headers['authorization'] ?? tokenFromQuery;

    // When token is provided via query param, require a signature to prevent token reuse
    if (tokenFromQuery) {
      let signature = url.searchParams.get('sig');
      if (!signature) {
        await sendResponseForBadRequest(
          ctxt,
          'Signature required when token is provided via query parameter',
        );
        return;
      }
      if (!verifyURLSignature(tokenFromQuery, url, signature)) {
        await sendResponseForUnauthorizedRequest(
          ctxt,
          'Invalid signature for download URL',
        );
        return;
      }
    }

    let readableRealms: Set<string>;
    let user: string | undefined;
    if (!authorization) {
      let publicPermissions = await fetchUserPermissions(dbAdapter, {
        userId: '*',
        onlyOwnRealms: false,
      });
      readableRealms = buildReadableRealms(
        publicPermissions,
        publishedRealmURLs,
      );
      if (!readableRealms.has(realmURL)) {
        await sendResponseForUnauthorizedRequest(
          ctxt,
          `Authorization required for realm: ${realmURL}`,
        );
        return;
      }
    } else {
      try {
        let token = await retrieveUserSessionClaim(
          authorization,
          realmSecretSeed,
          dbAdapter,
        );
        user = token.user;
        let permissions = await fetchUserPermissions(dbAdapter, {
          userId: user,
          onlyOwnRealms: false,
          includePublicRealms: true,
        });
        readableRealms = buildReadableRealms(permissions, publishedRealmURLs);
        if (!readableRealms.has(realmURL)) {
          await sendResponseForForbiddenRequest(
            ctxt,
            `Insufficient permissions to read realm: ${realmURL}`,
          );
          return;
        }
      } catch (e) {
        if (e instanceof AuthenticationError) {
          await sendResponseForUnauthorizedRequest(ctxt, e.message);
          return;
        }
        throw e;
      }
    }

    let realmPath = mounted
      ? (mounted.dir ?? null)
      : realmDiskPath(registryRow!, realmsRootPath);
    if (!realmPath) {
      await sendResponseForNotFound(
        ctxt,
        `Realm is not stored in realmsRootPath: ${realmURL}`,
      );
      return;
    }

    if (!existsSync(realmPath) || !statSync(realmPath).isDirectory()) {
      await sendResponseForNotFound(
        ctxt,
        `Realm files not found on disk for ${realmURL}`,
      );
      return;
    }

    let taken = await takeDownload(
      limits,
      user,
      ctxt,
      await downloadCost(dbAdapter, realmURL),
    );
    if (!taken.admitted) {
      log.info(
        `Refused a realm download by a caller who is ${user ? '' : 'not '}signed in: ${taken.reason}`,
      );
      await refuseDownload(ctxt, taken);
      return;
    }

    let filename = `${buildArchiveName(parsedRealmURL)}.zip`;
    let archive = archiver('zip', { zlib: { level: 9 } });
    archive.on('warning', (warning) => {
      log.warn(`Zip warning for ${realmURL}: ${warning}`);
    });
    archive.on('error', (error) => {
      log.error(`Zip error for ${realmURL}: ${error}`);
      ctxt.res.destroy(error as Error);
    });

    ctxt.status = 200;
    ctxt.set('content-type', 'application/zip');
    ctxt.set('content-disposition', `attachment; filename="${filename}"`);
    ctxt.respond = false;

    archive.pipe(ctxt.res);

    // The archive stops taking entries once nobody reads the response.
    let closed = new AbortController();
    ctxt.res.on('close', () => closed.abort());

    try {
      await appendDirectory(archive, realmPath, closed.signal);
      await archive.finalize();
    } catch (error) {
      if (closed.signal.aborted) {
        archive.abort();
        return;
      }
      log.error(`Failed to create archive for ${realmURL}: ${error}`);
      if (!ctxt.res.headersSent) {
        await sendResponseForSystemError(
          ctxt,
          `Failed to stream realm archive for ${realmURL}`,
        );
      } else {
        ctxt.res.destroy(error as Error);
      }
    }
  };
}

// How many downloads a realm counts as, from the sizes recorded for its files.
// A file written before sizes were recorded adds nothing. Publishing copies
// files without recording sizes, so a published realm counts as its source does.
async function downloadCost(
  dbAdapter: DBAdapter,
  realmURL: string,
): Promise<number> {
  let [row] = (await query(dbAdapter, [
    'SELECT COALESCE(SUM(content_size), 0) AS bytes FROM realm_file_meta WHERE realm_url = COALESCE((SELECT source_url FROM realm_registry WHERE url =',
    param(realmURL),
    '),',
    param(realmURL),
    ')',
  ])) as { bytes: string | number }[];
  return Math.max(1, Math.ceil(Number(row.bytes) / BYTES_PER_DOWNLOAD));
}

// Counts a download against its caller, once nothing else would refuse it.
async function takeDownload(
  limits: RateLimitStore,
  user: string | undefined,
  ctxt: Koa.Context,
  cost: number,
): Promise<CallerLimitOutcome> {
  let header = ctxt.req.headers[CLIENT_IP_HEADER];
  let address = typeof header === 'string' ? header : undefined;
  if (!user) {
    let taken = await takeFromCallerLimit(
      limits,
      'realm-download',
      address,
      ANONYMOUS_DOWNLOADS,
      { cost },
    );
    anonymousDownloadsAlert.note(taken);
    return taken;
  }
  // The account comes first, so one that is out of downloads uses up none of
  // what others at its address have left.
  let taken = await limits.take(
    counterKey('realm-download', 'user', user),
    SIGNED_IN_DOWNLOADS,
    Math.min(cost, SIGNED_IN_DOWNLOADS.burst),
  );
  if (!taken.admitted) {
    return isRateLimitUnavailable(taken)
      ? { admitted: false, reason: 'unavailable' }
      : {
          admitted: false,
          reason: 'limited',
          retryAfterSeconds: taken.retryAfterSeconds,
        };
  }
  return await takeFromCallerLimit(
    limits,
    'realm-download-signed-in',
    address,
    SIGNED_IN_DOWNLOADS_FROM_ONE_PLACE,
    { cost },
  );
}

const REFUSALS = {
  limited: {
    status: 429,
    statusText: 'Too Many Requests',
    code: 'rate-limited',
    detail: 'Too many realm downloads; try again later',
  },
  'unknown-address': {
    status: 403,
    statusText: 'Forbidden',
    code: 'unknown-address',
    detail: 'Realms cannot be downloaded from this address',
  },
  unavailable: {
    status: 503,
    statusText: 'Service Unavailable',
    code: 'rate-limit-unavailable',
    detail: 'Realm downloads are unavailable right now; try again later',
  },
};

async function refuseDownload(
  ctxt: Koa.Context,
  refusal: Extract<CallerLimitOutcome, { admitted: false }>,
): Promise<void> {
  let { status, statusText, code, detail } = REFUSALS[refusal.reason];
  let headers = new Headers({ 'content-type': SupportedMimeType.JSONAPI });
  if (refusal.reason === 'limited') {
    headers.set('Retry-After', String(refusal.retryAfterSeconds));
  }
  await setContextResponse(
    ctxt,
    new Response(
      JSON.stringify({ errors: [{ status: String(status), code, detail }] }),
      { status, statusText, headers },
    ),
  );
}

// Adds everything in a realm's directory to the archive, one entry at a time:
// the archive holds an open file for each entry it has yet to write. Archiver's
// own `directory` asks the filesystem about every file in a directory at once.
async function appendDirectory(
  archive: Archiver,
  directory: string,
  signal: AbortSignal,
  prefix = '',
): Promise<void> {
  for (let { name, kind } of await listDirectory(directory)) {
    let path = join(directory, name);
    let entryName = `${prefix}${name}`;
    if (kind === 'directory') {
      let stats = await stat(path);
      let written = once(archive, 'entry', { signal });
      archive.append('', { name: `${entryName}/`, stats });
      await written;
      await appendDirectory(archive, path, signal, `${entryName}/`);
      continue;
    }
    let handle: FileHandle;
    try {
      handle = await open(path, 'r');
    } catch (error: any) {
      // Deleted since the directory was listed.
      if (error?.code === 'ENOENT') {
        continue;
      }
      throw error;
    }
    // Reads through `handle`, and closes it when it ends or is destroyed.
    let contents = createReadStream(path, { handle });
    try {
      let stats = await limitFileOperation(() => handle.stat());
      let written = once(archive, 'entry', { signal });
      archive.append(contents, { name: entryName, stats });
      await written;
    } finally {
      contents.destroy();
    }
  }
}

type RegistryRow = {
  kind: 'bootstrap' | 'source' | 'published';
  disk_id: string;
};

async function fetchRegistryRow(
  dbAdapter: DBAdapter,
  realmURL: string,
): Promise<RegistryRow | null> {
  let rows = (await query(dbAdapter, [
    'SELECT kind, disk_id FROM realm_registry WHERE url =',
    param(realmURL),
  ])) as RegistryRow[];
  return rows[0] ?? null;
}

function buildArchiveName(realmURL: URL): string {
  let segments = realmURL.pathname.split('/').filter(Boolean);
  let base =
    segments.length >= 2
      ? segments.slice(-2).join('-')
      : (segments[0] ?? realmURL.hostname);
  base = base.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return base.length > 0 ? base : 'realm';
}
