// `readCard` and `headCard`: a card's document, and the headers its read
// sends, as procedures (ADR 055 §1.1, §1.3). The work of the card+json read
// (`GET` with `application/vnd.card+json`) and of its `HEAD`. The routes serve
// them through `Realm.serve`, and `/mcp`'s in-process access runs `readCard`
// through `Realm.execute`, each under the clearance the realm's Clear granted
// the call, so both give one answer for one requester (ADR 057 §1.1).
//
// The read waits on the requester's own indexing, answers a run from what it
// staged, and reads the card through the `read` operation, whose policy gate
// decides what a caller the ACL declined may see. What stays HTTP-shaped
// belongs to the route's codec (ADR 055 §1.1): the redirect of a `.json`
// spelling, the validator a conditional request is answered from, the
// response cache, and every header. The codec reaches into the read at the
// one point those need, through the `CardReadShortcut` it puts in the input:
// once the index row is peeked, and before the document is assembled.
//
// What isn't there is a result, not a refusal: the realm's own answers for a
// missing card (not found, not indexed yet, a file's metadata) are told apart
// in the result, and each adapter words them.

import { ANONYMOUS_CARD_READ } from '../../anonymous-admission.ts';
import type {
  CardDocumentCacheOutcome,
  CardJsonAssembly,
} from '../../card-document-cache.ts';

export type { CardJsonAssembly };
import type { AnonymousRequest } from '../../card-operations/anonymous-request.ts';
import type { LocalPath } from '../../paths.ts';
import type { CrossRealmReader } from '../../realm-index-query-engine.ts';
import type { Query } from '../../query.ts';
import type { ArchivedRealmError } from '../../router.ts';
import { refusalOfWork, type Clearance } from '../clearance.ts';
import { defineProcedure } from '../contract.ts';
import {
  PERMISSIONS_PATH_HEAD,
  PERMISSIONS_PATH_READ,
} from '../permissions-path.ts';
import type { Refusal } from '../refusal.ts';
import type {
  RealmDescriptor,
  RealmProcedure,
  RealmProcedureHost,
} from '../procedure.ts';

// The card read consumes the ACL's outcome, so a caller the ACL declined is
// handed to the realm's policy, whose gate decides the read; it applies an
// archived realm's seal itself, once the gate admits the read; and a caller
// who isn't signed in is admitted where the policy opens `read` to one.
export const READ_CARD: RealmDescriptor = {
  name: 'card.read',
  level: 'read',
  posture: {
    consumesCoarseOutcome: true,
    appliesArchivedSeal: true,
    anonymous: ANONYMOUS_CARD_READ,
  },
};

// The card read's `HEAD`. The ACL lets every `HEAD` through, so Clear asks
// the read question for it (`RouteOptions.headAsksRead`), admitting the
// callers the card read admits and giving everyone else the discovery answer.
export const HEAD_CARD: RealmDescriptor = {
  name: 'card.head',
  level: 'read',
  posture: {
    consumesCoarseOutcome: true,
    headAsksRead: { anonymous: ANONYMOUS_CARD_READ },
  },
};

// How a read shapes the card's links (see `Realm.#cardJsonLinkShape`). Each
// value is folded into the validator, so the read and the validator are
// decided from the same three.
export interface CardLinkShape {
  skipQueryBackedExpansion: boolean;
  resolveLinksOnly: boolean;
  skipLinkAssemblyBudget: boolean;
}

export interface ReadCardInput {
  // The card's URL, in the realm the clearance is for. A `.json` spelling
  // names the card the file holds.
  url: string;
  // Decided when the read begins, past the requester's wait and a run's
  // staged read, so the realm's load at that point decides it.
  linkShape(): CardLinkShape;
  // The read is a prerender's, which never waits on indexing: its render may
  // be what the indexing waits for.
  duringPrerender: boolean;
  // The caller's own handle on the call, echoed on what the read reports.
  clientRequestId: string;
  // The HTTP route's way into the read, between the peek and the assembly.
  // `/mcp` passes none.
  shortcut?: CardReadShortcut;
}

// What the index row says about a card before its document is assembled: no
// row, or the validator the document would carry (none where foreign-realm
// dependencies make one unsafe, or the row isn't an indexed instance), and
// whether the card's type specializes `read` with an `output`, which no
// validator describes.
export type CardPeek =
  | { kind: 'missing' }
  | {
      kind: 'row';
      validator: string | undefined;
      assembles: boolean;
      lastModified: number | null | undefined;
    };

// The HTTP route's part of the read (ADR 055 §1.1): whether the caller sent a
// validator and whether the realm keeps a response cache, and, once the row is
// peeked, the answer from the validator or the cache, or the read itself.
// `may` says which of the two this caller may be answered from: neither for a
// caller the ACL declined, whom only the gated read answers, and no validator
// for a run that has staged anything, whose document no validator describes.
// The card is the one the read assembles, in the shape it assembles it, so a
// cache entry is keyed on what it holds.
export interface CardReadShortcut {
  conditional: boolean;
  cached: boolean;
  answer(asked: {
    card: { url: URL; linkShape: CardLinkShape };
    peek: Extract<CardPeek, { kind: 'row' }>;
    read: () => Promise<CardJsonAssembly>;
    may: { conditional: boolean; cached: boolean };
    // Who the read reads other realms as (`CardReader.crossRealmReader`).
    crossRealmReader: CrossRealmReader | undefined;
  }): Promise<ShortcutAnswer>;
}

export type ShortcutAnswer =
  | {
      kind: 'not-modified';
      validator: string;
      lastModified: number | null | undefined;
    }
  | {
      kind: 'read';
      assembly: CardJsonAssembly;
      cacheOutcome?: CardDocumentCacheOutcome;
    };

// A run's read of a path it staged (ADR 027 §1.3): the staged card's document
// or the staged file's metadata document; a path it staged the removal of;
// or a `.json` it staged that isn't a card document.
export type StagedCardRead =
  | { kind: 'document'; body: string }
  | { kind: 'removed' }
  | { kind: 'not-a-card' };

// The realm's answer for a card the index has no row for (see
// `Realm.missingInstanceResponse`): the metadata document of a file that holds
// bytes, a card whose source is on disk ahead of the index, or nothing.
export type MissingCard =
  | { kind: 'file-meta'; body: string }
  | { kind: 'not-indexed' }
  | { kind: 'not-found' };

// Who a read is run for, as the `read` operation takes it.
export interface CardReader {
  actor: string;
  clientRequestId: string;
  coarseDeclined?: true;
  seal?: ArchivedRealmError;
  anonymousRequest?: AnonymousRequest;
  // Who a card the document reaches in another realm is read as (see
  // `CrossRealmReader`). Unset for the realm's own read, which reads as its
  // owner.
  crossRealmReader?: CrossRealmReader;
  // The query a query field of the card runs in this realm for this reader,
  // or undefined where it admits none of their rows. Unset, it runs as
  // declared, as the realm's owner.
  scopeQueryField?: (query: Query) => Promise<Query | undefined>;
}

// What the headers-only read answers: nothing a caller the ACL declined may
// be told is there, a refusal or a failure as the card+json read words it,
// a path that holds bytes, or the headers the card's `GET` would carry.
export type CardHeadersRead =
  | { kind: 'not-readable' }
  | {
      kind: 'failed';
      assembly: Exclude<CardJsonAssembly, { kind: 'document' }>;
    }
  | { kind: 'file-meta' }
  | {
      kind: 'headers';
      validator: string | undefined;
      validatorSuppressed: boolean;
      projected: boolean;
      lastModified: number | null | undefined;
    };

// What `readCard` answers: a run's staged read; the realm's answer for a card
// the peek found no row for; the validator the caller sent still describing
// the card; or the document's assembly, with how the response cache served it
// and, for a run that has staged anything, the run's own copy of the body
// with the linked cards it staged as it staged them.
export type CardRead =
  | { kind: 'staged'; staged: StagedCardRead }
  | { kind: 'missing'; missing: MissingCard }
  | {
      kind: 'not-modified';
      validator: string;
      lastModified: number | null | undefined;
    }
  | {
      kind: 'assembled';
      assembly: CardJsonAssembly;
      cacheOutcome?: CardDocumentCacheOutcome;
      runBody?: string;
    };

// What `headCard` answers: a run's staged read, or what the headers-only read
// answered, with the run's document marked where the run has staged
// anything (which carries no validator) and the card's creation time.
export type CardHead =
  | { kind: 'staged'; staged: StagedCardRead }
  | Exclude<CardHeadersRead, { kind: 'headers' }>
  | (Extract<CardHeadersRead, { kind: 'headers' }> & {
      runDocument: boolean;
      created: number | undefined;
    });

// What the procedures read of the realm.
type Reads = Pick<
  RealmProcedureHost,
  | 'paths'
  | 'drainOwnIndexing'
  | 'stagedCard'
  | 'stagedRemovalsUnder'
  | 'peekCard'
  | 'missingCard'
  | 'assembleCard'
  | 'readCardHeaders'
  | 'runHasStagedAnywhere'
  | 'withStagedCards'
  | 'createdAt'
  | 'crossRealmReader'
  | 'queryFieldScope'
>;

export const readCard: RealmProcedure<ReadCardInput, CardRead, Reads> =
  defineProcedure(READ_CARD, read);

export const headCard: RealmProcedure<ReadCardInput, CardHead, Reads> =
  defineProcedure(HEAD_CARD, head);

// The same read and its `HEAD`, at the level an HTTP request to the realm's
// permissions path asks for (ADR 055 §1.2: a level that depends on what the
// call names is a second procedure value). Route choice serves them for that
// path; `/mcp` names a card, never the endpoint's URL, and runs `readCard`.
export const readPermissionsPathCard: RealmProcedure<
  ReadCardInput,
  CardRead,
  Reads
> = defineProcedure(PERMISSIONS_PATH_READ, read);

export const headPermissionsPathCard: RealmProcedure<
  ReadCardInput,
  CardHead,
  Reads
> = defineProcedure(PERMISSIONS_PATH_HEAD, head);

async function read(
  input: ReadCardInput,
  clearance: Clearance,
  host: Reads,
): Promise<CardRead | Refusal> {
  let { localPath, url } = await prepare(input, clearance, host);
  let { run } = clearance;
  if (run) {
    let staged = await host.stagedCard(run, localPath);
    if (staged) {
      return { kind: 'staged', staged };
    }
  }
  let linkShape = input.linkShape();
  let crossRealmReader = await host.crossRealmReader(clearance);
  let scopeQueryField = host.queryFieldScope(clearance);
  let reader: CardReader = {
    ...readerOf(input, clearance, { sealed: true }),
    ...(crossRealmReader ? { crossRealmReader } : {}),
    ...(scopeQueryField ? { scopeQueryField } : {}),
  };
  // A run that has staged anything is sent its own document, which no
  // validator describes, so it is not answered from one: a validator it read
  // before it staged would otherwise answer with the document it has since
  // changed.
  let runHasStaged = run ? await host.runHasStagedAnywhere(run) : false;
  // A caller the ACL declined is answered only by the read itself, which runs
  // through the policy gate. The validator and the response cache both answer
  // without running it, so neither is offered for them.
  let { shortcut } = input;
  let may = {
    conditional:
      Boolean(shortcut?.conditional) && !reader.coarseDeclined && !runHasStaged,
    cached: Boolean(shortcut?.cached) && !reader.coarseDeclined,
  };
  let assemble = (keyEtag: string | undefined) =>
    host.assembleCard(url, localPath, linkShape, keyEtag, reader);
  let answer: ShortcutAnswer;
  try {
    // The peek runs only where its validator is compared or keyed on, since
    // the assembly looks the row up itself.
    if (shortcut && (may.conditional || may.cached)) {
      let peek = await host.peekCard(url, linkShape);
      if (peek.kind === 'missing') {
        return { kind: 'missing', missing: await host.missingCard(localPath) };
      }
      answer = await shortcut.answer({
        card: { url, linkShape },
        peek,
        read: () => assemble(peek.validator),
        may,
        crossRealmReader,
      });
      if (answer.kind === 'not-modified') {
        return answer;
      }
    } else {
      answer = { kind: 'read', assembly: await assemble(undefined) };
    }
  } catch (e) {
    // The gate throws the archived seal it was handed where it would run what
    // the policy admitted, which is returned as the refusal it is (ADR 055
    // §1.3). It is the one refusal the read throws.
    let refusal =
      reader.seal && e === reader.seal
        ? refusalOfWork(clearance, e)
        : undefined;
    if (!refusal) {
      throw e;
    }
    return refusal;
  }
  let { assembly, cacheOutcome } = answer;
  // A run reads its own writes: a linked card it staged is among the
  // document's `included` as it staged it, and one it removed isn't there, as
  // a search answers them.
  let runBody =
    run && runHasStaged && assembly.kind === 'document'
      ? JSON.stringify(
          await host.withStagedCards(run, JSON.parse(assembly.body)),
          null,
          2,
        )
      : undefined;
  return {
    kind: 'assembled',
    assembly,
    ...(cacheOutcome ? { cacheOutcome } : {}),
    ...(runBody !== undefined ? { runBody } : {}),
  };
}

async function head(
  input: ReadCardInput,
  clearance: Clearance,
  host: Reads,
): Promise<CardHead> {
  // Read-your-writes, as on the `GET`: a validator computed off an index the
  // requester's own write has not reached yet would answer their next `GET`
  // from state they just superseded.
  let { localPath, url } = await prepare(input, clearance, host);
  let { run } = clearance;
  if (run) {
    let staged = await host.stagedCard(run, localPath);
    if (staged) {
      return { kind: 'staged', staged };
    }
  }
  // No seal: Clear answers a `HEAD` of a sealed realm before it is routed.
  let reader = readerOf(input, clearance, { sealed: false });
  let headers = await host.readCardHeaders(url, input.linkShape(), reader);
  if (headers.kind !== 'headers') {
    return headers;
  }
  // A run that has staged anything is sent its own document by its `GET`,
  // with no validator and no cache, so its `HEAD` states the same, and no
  // validator it reads here can answer its next `GET`.
  let runDocument = run ? await host.runHasStagedAnywhere(run) : false;
  return {
    ...headers,
    ...(runDocument ? { validator: undefined } : {}),
    runDocument,
    created: await host.createdAt(`${host.paths.local(url)}.json`),
  };
}

// Waits on the requester's own indexing, and names the card the input does:
// its path in the realm (the realm's root names its `index` card) and its URL.
async function prepare(
  input: ReadCardInput,
  clearance: Clearance,
  host: Pick<Reads, 'paths' | 'drainOwnIndexing'>,
): Promise<{ localPath: LocalPath; url: URL }> {
  // Read-your-writes: wait, scoped to the requester and bounded, on their own
  // in-flight indexing before reading the card from the index.
  await host.drainOwnIndexing({
    url: input.url,
    user: clearance.effectiveUser,
    anonymous: clearance.anonymous === true,
    duringPrerender: input.duringPrerender,
  });
  let localPath =
    host.paths.local(new URL(input.url)).replace(/\.json$/, '') || 'index';
  return { localPath, url: host.paths.fileURL(localPath) };
}

// Who the read runs for: the user the call acts as, what the ACL declined, an
// archived realm's seal where the gate applies it (`sealed`), and a caller the
// realm's policy admitted without a session.
function readerOf(
  input: ReadCardInput,
  clearance: Clearance,
  { sealed }: { sealed: boolean },
): CardReader {
  let declined = clearance.gateInputs.coarseDeclined === 'all';
  let anonymousRequest = clearance.gateInputs.anonymousRequest;
  return {
    actor: clearance.effectiveUser ?? '',
    clientRequestId: input.clientRequestId,
    ...(declined ? { coarseDeclined: true as const } : {}),
    ...(sealed && declined && clearance.seal ? { seal: clearance.seal } : {}),
    ...(anonymousRequest ? { anonymousRequest } : {}),
  };
}
