// `GET /_download-realm`: the identify step, codec and adapter of the route
// served from the `downloadRealm` procedure (`realm-procedures/procedures/
// download-realm.ts`), which streams the realm's files as a zip.
//
// The route identifies its caller itself, since a browser downloads by
// navigating to the URL: the session comes from the `Authorization` header
// or from a `token` query parameter, which must carry the URL's signature so
// the token can't be replayed on another URL. Before any credential is read,
// the query must name one realm (400) that this server holds (404).

import type Koa from 'koa';
import {
  CLIENT_IP_HEADER,
  counterKey,
  DBRateLimitStore,
  ensureTrailingSlash,
  isRateLimitUnavailable,
  logger,
  param,
  query,
  SupportedMimeType,
  type DBAdapter,
  type RateLimitStore,
} from '@cardstack/runtime-common';
import type {
  AnonymousRequester,
  UserRequester,
} from '@cardstack/runtime-common/realm-procedures/requester';
import { AuthenticationError } from '@cardstack/runtime-common/router';
import { parseRealmsParam } from '@cardstack/runtime-common/search-utils';
import { verifyURLSignature } from '@cardstack/runtime-common/url-signature-node';
import archiver, { type Archiver } from 'archiver';
import { once } from 'node:events';
import type { FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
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
import { checksItself } from '../lib/route-guards.ts';
import { retrieveUserSessionClaim } from '../utils/jwt.ts';
import {
  fetchRequestFromContext,
  sendResponseForBadRequest,
  sendResponseForNotFound,
  sendResponseForSystemError,
  sendResponseForUnauthorizedRequest,
  setContextResponse,
  setRequester,
} from '../middleware/index.ts';
import {
  registeredRealmTarget,
  serve,
  type ServeCodec,
} from '../realm-procedures/http.ts';
import {
  anonymousRequester,
  requesterFromSessionClaim,
} from '../realm-procedures/requester.ts';
import {
  downloadRealm,
  type DownloadedRealm,
} from '../realm-procedures/procedures/download-realm.ts';
import type { RealmServerDeps } from '../realm-procedures/server.ts';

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

const DOWNLOAD_REALM = 'downloadRealm';

// The realm the query names, as the identify step read it.
function downloadedRealmOf(ctxt: Koa.Context): string {
  return (ctxt.state as Record<string, unknown>)[DOWNLOAD_REALM] as string;
}

// Identify for the route: the realm the query names, which this server must
// hold, then the session the request carries, if any.
export function identifyDownloadCaller({
  dbAdapter,
  realmSecretSeed,
  reconciler,
}: Pick<RealmServerDeps, 'dbAdapter' | 'realmSecretSeed' | 'reconciler'>): (
  ctxt: Koa.Context,
  next: Koa.Next,
) => Promise<void> {
  return checksItself(
    'session',
    async function (ctxt: Koa.Context, next: Koa.Next) {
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
      try {
        realmURL = ensureTrailingSlash(new URL(realmURL).href);
      } catch {
        await sendResponseForBadRequest(
          ctxt,
          `Invalid realm URL supplied: ${realmURL}`,
        );
        return;
      }
      // A realm this instance has mounted (including test realms a server is
      // constructed with), or one the registry lists.
      if (
        !reconciler.mounted.get(realmURL) &&
        !(await fetchRegistryRow(dbAdapter, realmURL))
      ) {
        await sendResponseForNotFound(ctxt, `Realm not found: ${realmURL}`);
        return;
      }

      let tokenFromQuery = url.searchParams.get('token');
      let authorization = ctxt.req.headers['authorization'] ?? tokenFromQuery;

      // A token in the query must carry the URL's signature, so it can't be
      // reused on another URL.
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

      let requester: UserRequester | AnonymousRequester;
      if (!authorization) {
        requester = anonymousRequester();
      } else {
        try {
          requester = requesterFromSessionClaim(
            await retrieveUserSessionClaim(
              authorization,
              realmSecretSeed,
              dbAdapter,
            ),
          );
        } catch (e) {
          if (e instanceof AuthenticationError) {
            await sendResponseForUnauthorizedRequest(ctxt, e.message);
            return;
          }
          throw e;
        }
      }
      setRequester(ctxt, requester);
      (ctxt.state as Record<string, unknown>)[DOWNLOAD_REALM] = realmURL;
      await next();
    },
  );
}

// Counts each download against its caller's limits (`limits`) once nothing
// else would refuse it, then streams the realm's directory as a zip.
export function downloadRealmCodec(
  limits: RateLimitStore,
  dbAdapter: DBAdapter,
): ServeCodec<
  Record<string, never>,
  DownloadedRealm,
  UserRequester | AnonymousRequester
> {
  return {
    // The realm the identify step found. One mounted on this instance that the
    // registry doesn't list (a realm the server was constructed with) is named
    // by its URL alone; Clear reads only its permission rows.
    async target(ctxt) {
      let realm = downloadedRealmOf(ctxt);
      return (
        (await registeredRealmTarget(dbAdapter, realm)) ?? {
          kind: 'realm',
          realm,
          registry: { id: realm, diskId: '', kind: 'mounted' },
        }
      );
    },
    async input() {
      return {};
    },
    async encode(ctxt, { realm, path }, { requester }) {
      let user = requester.kind === 'user' ? requester.bearer : undefined;
      let taken = await takeDownload(
        limits,
        user,
        ctxt,
        await downloadCost(dbAdapter, realm),
      );
      if (!taken.admitted) {
        log.info(
          `Refused a realm download by a caller who is ${user ? '' : 'not '}signed in: ${taken.reason}`,
        );
        await refuseDownload(ctxt, taken);
        return;
      }

      let filename = `${buildArchiveName(new URL(realm))}.zip`;
      let archive = archiver('zip', { zlib: { level: 9 } });
      archive.on('warning', (warning) => {
        log.warn(`Zip warning for ${realm}: ${warning}`);
      });
      archive.on('error', (error) => {
        log.error(`Zip error for ${realm}: ${error}`);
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
        await appendDirectory(archive, path, closed.signal);
        await archive.finalize();
      } catch (error) {
        if (closed.signal.aborted) {
          archive.abort();
          return;
        }
        log.error(`Failed to create archive for ${realm}: ${error}`);
        if (!ctxt.res.headersSent) {
          await sendResponseForSystemError(
            ctxt,
            `Failed to stream realm archive for ${realm}`,
          );
        } else {
          ctxt.res.destroy(error as Error);
        }
      }
    },
  };
}

export default function handleDownloadRealm(
  server: RealmServerDeps,
): (ctxt: Koa.Context, next: Koa.Next) => Promise<void> {
  return serve(
    downloadRealm,
    server,
    downloadRealmCodec(
      new DBRateLimitStore(server.dbAdapter),
      server.dbAdapter,
    ),
  );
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
