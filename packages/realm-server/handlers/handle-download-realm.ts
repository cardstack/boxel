import type Koa from 'koa';
import type { DBAdapter } from '@cardstack/runtime-common';
import {
  ensureTrailingSlash,
  fetchUserPermissions,
  logger,
  param,
  query,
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
} from '../middleware/index.ts';

const log = logger('download-realm');

export default function handleDownloadRealm({
  dbAdapter,
  realmSecretSeed,
  reconciler,
  realmsRootPath,
}: CreateRoutesArgs): (ctxt: Koa.Context, next: Koa.Next) => Promise<void> {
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
        let permissions = await fetchUserPermissions(dbAdapter, {
          userId: token.user,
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
