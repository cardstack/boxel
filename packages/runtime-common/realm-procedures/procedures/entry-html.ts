// One entry's prerendered HTML, as procedures (ADR 055 §1.1, §1.3): the work
// of the card+html read (`entryHtml`), which answers one card's selected
// rendering beside its `item` serialization, and of the file-meta+html read
// (`fileMetaHtml`), its counterpart for a file. They are the single-entry
// counterpart to `_search`, and the primitive the host's selective refresh
// uses to update one member's HTML without running a whole query. The routes
// serve them through `Realm.serve`, under the clearance the realm's Clear
// granted the call.
//
// The read serves what the index holds for a path without running an
// operation, so no policy grant's `read` is consulted: the realm ACL alone
// decides who may read it (`RouteOptions.aclOnly`). A caller who isn't signed
// in is served an entry's markup as a page on the realm's host URL is: where
// the realm has a host URL, a card's copy rendered as such a visitor, no
// markup where the card has no current copy, and none for a file (ADR 062
// §1.2). It waits first, scoped to
// the requester and bounded, on their own in-flight indexing. A query that
// selects no rendering it knows is refused as a malformed query
// (`invalid-query`); a run's read of a path it staged something for is
// answered as what it meets there (`StagedRendering`).

import type { EntrySingleDocument } from '../../document-types.ts';
import type { LocalPath } from '../../paths.ts';
import type { PrerenderedHtmlFormat } from '../../prerendered-html-format.ts';
import type { CrossRealmReader } from '../../realm-index-query-engine.ts';
import type { HtmlQuery } from '../../resource-types.ts';
import {
  htmlQueryFormats,
  type SearchEntryFieldset,
} from '../../search-entry.ts';
import type { Clearance } from '../clearance.ts';
import { defineProcedure } from '../contract.ts';
import { PERMISSIONS_PATH_READ } from '../permissions-path.ts';
import type { Refusal } from '../refusal-value.ts';
import type {
  RealmDescriptor,
  RealmProcedure,
  RealmProcedureHost,
} from '../procedure.ts';
import { workRefusal } from '../work-refusal.ts';
import type { StagedRendering } from './staged-rendering.ts';

export type EntryKind = 'instance' | 'file';

export interface EntryHtmlInput {
  // The entry's URL, in the realm the clearance is for.
  url: string;
  // The rendering and sparse fieldset the query string selects, or the
  // message of what is malformed in it.
  query:
    | { htmlQuery: HtmlQuery; fieldset: SearchEntryFieldset }
    | { malformed: string };
  // The read is a prerender's, which never waits on indexing.
  duringPrerender: boolean;
  // Whether the entry's links are resolved to their ids only. Decided when
  // the read begins, past the requester's wait and a run's staged read, so
  // the realm's load at that point decides it.
  resolveLinksOnly(): boolean;
}

// What the entry's validator is decided from, beside the document.
export interface EntryValidatorFacts {
  realmInfoHash: string | undefined;
  resolveLinksOnly: boolean;
  duringPrerender: boolean;
  // The formats the read withholds that this request selects.
  withheldFormats: PrerenderedHtmlFormat[];
  // Who the read reached other realms as, which an item-bearing document's
  // validator names.
  crossRealmReader: CrossRealmReader | undefined;
  // The publicly readable prerender epoch the markup was served under, where
  // it is the copy rendered as a visitor who isn't signed in. The copy stops
  // being served when the epoch moves, while the card's generations stand
  // still, so the validator names it.
  publiclyReadablePrerenderEpoch?: number;
}

export type EntryHtmlRead =
  | { kind: 'staged'; staged: StagedRendering }
  // The index holds no entry of the kind at the URL.
  | { kind: 'missing' }
  | { kind: 'entry'; doc: EntrySingleDocument; validator: EntryValidatorFacts };

export const ENTRY_HTML: RealmDescriptor = {
  name: 'card-html.read',
  level: 'read',
  posture: { aclOnly: true },
};

export const FILE_META_HTML: RealmDescriptor = {
  name: 'file-meta-html.read',
  level: 'read',
  posture: { aclOnly: true },
};

type Reads = Pick<
  RealmProcedureHost,
  | 'paths'
  | 'drainOwnIndexing'
  | 'stagedRendering'
  | 'unshareableFormatsOf'
  | 'crossRealmReader'
  | 'searchEntry'
  | 'realmInfoHash'
  | 'publiclyReadablePrerenderEpoch'
>;

function readOf(kind: EntryKind) {
  return (input: EntryHtmlInput, clearance: Clearance, host: Reads) =>
    read(kind, input, clearance, host);
}

export const entryHtml: RealmProcedure<EntryHtmlInput, EntryHtmlRead, Reads> =
  defineProcedure(ENTRY_HTML, readOf('instance'));

export const fileMetaHtml: RealmProcedure<
  EntryHtmlInput,
  EntryHtmlRead,
  Reads
> = defineProcedure(FILE_META_HTML, readOf('file'));

// The same reads, at the level an HTTP read of the realm's permissions path
// asks for (ADR 055 §1.2), which route choice serves for that path.
export const entryHtmlPermissionsPath: RealmProcedure<
  EntryHtmlInput,
  EntryHtmlRead,
  Reads
> = defineProcedure(PERMISSIONS_PATH_READ, readOf('instance'));

export const fileMetaHtmlPermissionsPath: RealmProcedure<
  EntryHtmlInput,
  EntryHtmlRead,
  Reads
> = defineProcedure(PERMISSIONS_PATH_READ, readOf('file'));

async function read(
  kind: EntryKind,
  input: EntryHtmlInput,
  clearance: Clearance,
  host: Reads,
): Promise<EntryHtmlRead | Refusal> {
  // Read-your-writes: wait, scoped to the requester and bounded, on their own
  // in-flight indexing first, as the card+json read does.
  await host.drainOwnIndexing({
    url: input.url,
    user: clearance.effectiveUser,
    anonymous: clearance.anonymous === true,
    duringPrerender: input.duringPrerender,
  });
  if ('malformed' in input.query) {
    return workRefusal(
      clearance,
      { code: 'invalid-query' },
      input.query.malformed,
    );
  }
  let { htmlQuery, fieldset } = input.query;
  let localPath: LocalPath =
    host.paths.local(new URL(input.url)) || ('index' as LocalPath);
  // Instance rows key on their `.json` file URL; file rows on the bare path.
  let cardPath = (localPath.replace(/\.json$/, '') || 'index') as LocalPath;
  let dbURL =
    kind === 'file'
      ? host.paths.fileURL(localPath)
      : host.paths.fileURL(`${cardPath}.json`);
  if (clearance.run) {
    let staged = await host.stagedRendering(clearance.run, [
      host.paths.local(dbURL),
    ]);
    if (staged) {
      return { kind: 'staged', staged };
    }
  }
  // One entry's worth of card, so it classifies with the card read rather
  // than with a search: the same row class, and therefore the same answer
  // from the link-shape policy at every level.
  let resolveLinksOnly = input.resolveLinksOnly();
  // A read rooted at this card, so the formats its type's `read` declares
  // unshareable are served data-only here, as everywhere a read of the card
  // serves its markup. The route answers without running the read, which is
  // why the declaration is asked for on its own rather than learned from an
  // assembly.
  let unshareableFormats = await host.unshareableFormatsOf(
    kind === 'file' ? dbURL : host.paths.fileURL(cardPath),
  );
  let crossRealmReader = await host.crossRealmReader(clearance);
  // A file has only the realm's own rendering, which such a caller is served
  // no markup of (see `publiclyReadablePrerenderColumn`).
  let publiclyReadablePrerenderEpoch = !clearance.effectiveUser
    ? await host.publiclyReadablePrerenderEpoch()
    : undefined;
  let doc = await host.searchEntry(
    dbURL,
    { htmlQuery, fieldset, kind },
    {
      crossRealmReader,
      duringPrerender: input.duringPrerender,
      resolveLinksOnly,
      unshareableFormats,
      ...(publiclyReadablePrerenderEpoch !== undefined
        ? { publiclyReadablePrerenderEpoch }
        : {}),
    },
  );
  if (!doc) {
    return { kind: 'missing' };
  }
  return {
    kind: 'entry',
    doc,
    validator: {
      // `searchEntry` (re)populated the realm-info cache, so the hash folded
      // into an item-bearing validator reflects the realm info the item was
      // just serialized with.
      realmInfoHash: host.realmInfoHash(),
      resolveLinksOnly,
      duringPrerender: input.duringPrerender,
      // Only the withheld formats this request selects decide its body; an
      // htmlQuery naming no format selects among every one.
      withheldFormats: fieldset.html
        ? unshareableFormats.filter((format) => {
            let asked = htmlQueryFormats(htmlQuery);
            return asked.length === 0 || asked.includes(format);
          })
        : [],
      crossRealmReader,
      ...(publiclyReadablePrerenderEpoch !== undefined
        ? { publiclyReadablePrerenderEpoch }
        : {}),
    },
  };
}
