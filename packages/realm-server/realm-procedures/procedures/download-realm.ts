// `downloadRealm`: where a realm's files are on disk, for a caller who may
// read it, as a procedure. The work of `GET /_download-realm`, whose adapter
// (`handlers/handle-download-realm.ts`) identifies the caller from the
// session it carries, in the header or in a signed download URL, and streams
// the directory as a zip.
//
// A realm is downloaded by whoever may read it: Clear judges the caller, or a
// caller who presented no credential, against the realm's ACL. A published
// realm is world-readable, since publishing grants `*` read. An archived
// realm is downloaded by nobody.
//
// The disk path is resolved without iterating the mounted realms: a realm
// that isn't pinned stays unmounted until a request mounts it, so its path
// comes from its `realm_registry` row (its kind and disk id) when this
// instance hasn't mounted it. The archive is of the files on disk, which
// exist whether or not the realm is running.

import { param, query, type DBAdapter } from '@cardstack/runtime-common';
import { defineProcedure } from '@cardstack/runtime-common/realm-procedures/contract';
import type { Refusal } from '@cardstack/runtime-common/realm-procedures/refusal';
import fsExtra from 'fs-extra';
const { existsSync, statSync } = fsExtra;
import { realmDiskPath } from '../../lib/realm-disk-path.ts';
import type { ServerDescriptor, ServerProcedure } from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';
import { forbidden, notFound } from '../work-refusals.ts';

export interface DownloadedRealm {
  realm: string;
  // The directory the archive is made of.
  path: string;
}

// The call names the realm, which its readers may download. The connector
// reads a realm's files one at a time, and never downloads a whole realm.
export const downloadRealmDescriptor = {
  name: 'downloadRealm',
  level: 'read',
  target: 'realm',
  posture: {
    callers: 'user-or-anonymous',
    refusesConnector: true,
    messages: {
      forbidden: (_caller, realm) =>
        `Insufficient permissions to read realm: ${realm}`,
      unauthenticated: (realm) => `Authorization required for realm: ${realm}`,
    },
  },
} as const satisfies ServerDescriptor<'user-or-anonymous'>;

type Reads = Pick<
  RealmServerDeps,
  'dbAdapter' | 'reconciler' | 'realmsRootPath'
>;

export const downloadRealm: ServerProcedure<
  Record<string, never>,
  DownloadedRealm,
  'user-or-anonymous',
  Reads
> = defineProcedure(
  downloadRealmDescriptor,
  async (_input, clearance, { dbAdapter, reconciler, realmsRootPath }) => {
    let { subject, requester } = clearance;
    if (subject.kind !== 'realm') {
      throw new Error(
        'downloadRealm was cleared for something other than a realm',
      );
    }
    let realm = subject.realm;
    // An anonymous caller is refused as one with no user.
    let refusedAnonymous = (
      reason: { code: 'authentication-required' } | { code: 'not-found' },
      message: string,
    ): Refusal => ({
      refusal: true as const,
      kind: 'final' as const,
      reason,
      requester,
      message,
    });
    // An archived realm is downloaded by nobody: it is refused as a realm the
    // caller may not read.
    if (subject.archived) {
      return requester.kind === 'user'
        ? forbidden(
            requester,
            `Insufficient permissions to read realm: ${realm}`,
          )
        : refusedAnonymous(
            { code: 'authentication-required' },
            `Authorization required for realm: ${realm}`,
          );
    }
    let mounted = reconciler.mounted.get(realm);
    let path: string | null;
    if (mounted) {
      path = mounted.dir ?? null;
    } else {
      let row = await realmRegistryRow(dbAdapter, realm);
      path = row ? realmDiskPath(row, realmsRootPath) : null;
    }
    let refused = (message: string) =>
      requester.kind === 'user'
        ? notFound(requester, message)
        : refusedAnonymous({ code: 'not-found' }, message);
    if (!path) {
      return refused(`Realm is not stored in realmsRootPath: ${realm}`);
    }
    if (!existsSync(path) || !statSync(path).isDirectory()) {
      return refused(`Realm files not found on disk for ${realm}`);
    }
    return { realm, path };
  },
);

export type RegistryRow = {
  kind: 'bootstrap' | 'source' | 'published';
  disk_id: string;
};

// The registry row of `realmURL`, or null where the registry lists no such
// realm.
export async function realmRegistryRow(
  dbAdapter: DBAdapter,
  realmURL: string,
): Promise<RegistryRow | null> {
  let rows = (await query(dbAdapter, [
    'SELECT kind, disk_id FROM realm_registry WHERE url =',
    param(realmURL),
  ])) as RegistryRow[];
  return rows[0] ?? null;
}
