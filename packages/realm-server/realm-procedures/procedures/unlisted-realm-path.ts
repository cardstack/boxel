// `allocateUnlistedRealmPath`: the server-issued random path segment ("slug")
// of a source realm's unlisted link, as a procedure. The work of `POST
// /_unlisted-realm-path`, whose codec (`handlers/handle-unlisted-realm-path.ts`)
// reads the realm from the body.
//
// A slug is generated and stored on first request, and `regenerate` mints a
// fresh one. It is always generated here, on the server, never supplied by a
// client, so a hand-crafted request can't undermine the link's
// unguessability. Only the realm's administrators allocate one: Clear refuses
// anyone else.

import { generateObscureSlug } from '@cardstack/runtime-common';
import { defineProcedure } from '@cardstack/runtime-common/realm-procedures/contract';
import {
  allocateUnlistedSlug,
  regenerateUnlistedSlug,
} from '../../lib/unlisted-realm-path.ts';
import type { ServerDescriptor, ServerProcedure } from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';

export interface UnlistedRealmPathInput {
  // The source realm, with one trailing slash, as the caller spelled it.
  sourceRealmURL: string;
  regenerate: boolean;
}

export interface UnlistedRealmPath {
  sourceRealmURL: string;
  slug: string;
}

export function unlistedPathForbidden(caller: string): string {
  return `${caller} does not have enough permission to allocate an unlisted link for this realm`;
}

// The call names the source realm, whose administrators alone may allocate
// its link.
export const allocateUnlistedRealmPathDescriptor = {
  name: 'allocateUnlistedRealmPath',
  level: 'administer',
  target: 'realm',
  posture: {
    callers: 'user',
    messages: { forbidden: (caller) => unlistedPathForbidden(caller) },
  },
} as const satisfies ServerDescriptor<'user'>;

type Reads = Pick<RealmServerDeps, 'dbAdapter'>;

export const allocateUnlistedRealmPath: ServerProcedure<
  UnlistedRealmPathInput,
  UnlistedRealmPath,
  'user',
  Reads
> = defineProcedure(
  allocateUnlistedRealmPathDescriptor,
  async ({ sourceRealmURL, regenerate }, clearance, { dbAdapter }) => {
    let ownerUserId = clearance.requester.bearer;
    let slug: string;
    if (regenerate) {
      // An explicit "New link" overwrites any existing slug.
      slug = generateObscureSlug();
      await regenerateUnlistedSlug(dbAdapter, {
        sourceRealmURL,
        slug,
        ownerUserId,
      });
    } else {
      // First-time or repeated allocation inserts a fresh slug, or returns the
      // one already stored, so concurrent requests can't clobber each other.
      slug = await allocateUnlistedSlug(dbAdapter, {
        sourceRealmURL,
        candidateSlug: generateObscureSlug(),
        ownerUserId,
      });
    }
    return { sourceRealmURL, slug };
  },
);
