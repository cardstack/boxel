// `listArchivedRealms`: the archived realms the caller administers, with
// what the workspace chooser's Archived section shows of each, as a
// procedure. The work of `GET /_archived-realms`, whose adapter is
// `handlers/handle-archived-realms.ts`.
//
// Which realms are listed (archived, administered by the caller, not
// published copies) is `fetchArchivedRealmsForAdministrator`'s to decide.
// Each realm's name and icon are read from its indexed RealmConfig card
// rather than by mounting it: an archived realm stays dormant, and its index
// rows persist while it is archived.

import {
  any,
  every,
  fetchArchivedRealmsForAdministrator,
  logger,
  param,
  query,
  separatedByCommas,
  type CardResource,
  type Expression,
} from '@cardstack/runtime-common';
import { iconURLFor } from '@cardstack/runtime-common/realm-display-defaults';
import {
  defineProcedure,
  ProcedureFailure,
} from '@cardstack/runtime-common/realm-procedures/contract';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import * as Sentry from '@sentry/node';
import type { ServerClearance } from '../clearance.ts';
import type { ServerDescriptor, ServerProcedure } from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';

const log = logger('handle-archived-realms');

export interface ArchivedRealm {
  url: string;
  archivedAt: string;
  name: string;
  iconURL: string | null;
  backgroundURL: string | null;
}

// The call names nothing but its caller, who must be a user.
export const listArchivedRealmsDescriptor = {
  name: 'listArchivedRealms',
  level: 'read',
  target: 'caller',
  posture: { callers: 'user' },
} as const satisfies ServerDescriptor<'user'>;

type Reads = Pick<RealmServerDeps, 'dbAdapter'>;

export const listArchivedRealms: ServerProcedure<
  Record<string, never>,
  ArchivedRealm[],
  'user',
  Reads
> = defineProcedure(listArchivedRealmsDescriptor, listArchivedRealmsRun);

// The RealmConfig card lives at `<realmURL>realm.json`; the indexer stores
// it under the `.json`-stripped URL `<realmURL>realm` (matching
// Realm#parseRealmInfo's index read).
function realmConfigCardURL(realmURL: string): string {
  return `${realmURL}realm`;
}

// Best-effort name for a realm that has no indexed RealmConfig card yet
// (e.g. never finished its first index). Falls back to the last path
// segment of the URL so the chooser still has something to show.
function fallbackName(realmURL: string): string {
  try {
    let segments = new URL(realmURL).pathname.split('/').filter(Boolean);
    let last = segments[segments.length - 1];
    return last ?? 'Unnamed Workspace';
  } catch {
    return 'Unnamed Workspace';
  }
}

async function listArchivedRealmsRun(
  _input: Record<string, never>,
  clearance: ServerClearance<UserRequester>,
  { dbAdapter }: Reads,
): Promise<ArchivedRealm[]> {
  try {
    let archivedRealms = await fetchArchivedRealmsForAdministrator(
      dbAdapter,
      clearance.requester.bearer,
    );

    let configByRealmURL = new Map<string, CardResource>();
    if (archivedRealms.length > 0) {
      let configURLToRealmURL = new Map<string, string>();
      for (let { url } of archivedRealms) {
        configURLToRealmURL.set(realmConfigCardURL(url), url);
      }
      let configURLs = [...configURLToRealmURL.keys()];
      let rows = (await query(dbAdapter, [
        `SELECT url, pristine_doc FROM boxel_index WHERE`,
        ...every([
          [
            `url IN (`,
            ...separatedByCommas(configURLs.map((u) => [param(u)])),
            `)`,
          ],
          [`type =`, param('instance')],
          any([[`is_deleted = FALSE`], [`is_deleted IS NULL`]]),
        ]),
      ] as Expression)) as {
        url: string;
        pristine_doc: CardResource | null;
      }[];
      for (let { url, pristine_doc } of rows) {
        let realmURL = configURLToRealmURL.get(url);
        if (realmURL && pristine_doc) {
          configByRealmURL.set(realmURL, pristine_doc);
        }
      }
    }

    return archivedRealms.map(({ url, archivedAt }) => {
      let config = configByRealmURL.get(url);
      let attrs = (config?.attributes ?? {}) as Record<string, unknown>;
      let cardInfo = (attrs.cardInfo ?? {}) as Record<string, unknown>;
      let name =
        typeof cardInfo.name === 'string' && cardInfo.name.length > 0
          ? cardInfo.name
          : fallbackName(url);
      let iconURL: string | null;
      if (typeof attrs.iconURL === 'string') {
        iconURL = attrs.iconURL;
      } else if (config && 'iconURL' in attrs) {
        // The icon was explicitly cleared on an indexed realm. Preserve the
        // null rather than synthesizing one, matching how RealmConfig
        // parsing treats an explicit null (see Realm#parseRealmInfo).
        iconURL = null;
      } else {
        // No indexed config (or no iconURL field) — fall back to a letter
        // icon so the chooser still has something to show.
        iconURL = iconURLFor(name) ?? null;
      }
      let backgroundURL =
        typeof attrs.backgroundURL === 'string' ? attrs.backgroundURL : null;
      return { url, archivedAt, name, iconURL, backgroundURL };
    });
  } catch (error: any) {
    log.error(`Error listing archived realms:`, error);
    Sentry.captureException(error);
    throw new ProcedureFailure(500, error.message);
  }
}
