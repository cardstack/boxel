import { isStagedFile } from '@cardstack/runtime-common/staged-file';
import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';

import {
  batchEntryFor,
  commitBatch,
  isOperationFailure,
  OperationFailure,
  type BatchCore,
  type BatchDocument,
  type BatchEntry,
  type EnvelopeEntry,
  type OperationDefinition,
} from '@cardstack/runtime-common/card-operations';
import {
  computeContentHash,
  isSplicedSource,
  maybeRelativeReference,
  RequestTimings,
  streamSpliced,
  type SplicedSource,
} from '@cardstack/runtime-common';
import { CardError } from '@cardstack/runtime-common/error';
import { MAX_DRAIN_BEFORE_LOCK_ATTEMPTS } from '@cardstack/runtime-common/drain-before-locks';
import type { CodeRef } from '@cardstack/runtime-common/code-ref';
import type { RealmIdentifier } from '@cardstack/runtime-common/realm-identifiers';
import type { Definition } from '@cardstack/runtime-common/definitions';
import type { JsonValue } from '@cardstack/runtime-common';

// ============================================================================
// What the coordinator stages, and what it refuses.
//
// The realm's collaborators are stubbed here, which is the point: what is
// under test is the decision the coordinator makes about a batch — which files
// it would write, which local ids resolve where, and whether it reaches the
// commit at all — not the realm's ability to carry the commit out. The stub
// records what it was handed and never writes anything, so a batch that must
// abandon before committing is checked by the commit simply never having been
// called, which is the property itself rather than a proxy for it.
//
// The commit's own behavior — one index job, one index event, bytes on disk —
// only exists against a real realm, and is covered by the realm-server suite.
// ============================================================================

const REALM = 'http://example.com/test/';
const PERSON = { module: `${REALM}person`, name: 'Person' } as CodeRef;
const PET = { module: `${REALM}pet`, name: 'Pet' } as CodeRef;
const STRING = { module: `${REALM}string`, name: 'default' } as CodeRef;
const EVENT_LOG = { module: `${REALM}event-log`, name: 'EventLog' } as CodeRef;
const LOG_EVENT = { module: `${REALM}event-log`, name: 'LogEvent' } as CodeRef;
const HOTFIX_EVENT = {
  module: `${REALM}event-log`,
  name: 'HotfixEvent',
} as CodeRef;
const CONTACT = { module: `${REALM}contact`, name: 'Contact' } as CodeRef;
// Person extends Contact, as the definition cache records Person's chain.
const PERSON_CHAIN = [`${REALM}person/Person`, `${REALM}contact/Contact`];

interface Commit {
  writes: Record<string, string>;
  deletes: string[];
  clientRequestId: string | null | undefined;
  clientAuthored: string[] | undefined;
  waitForIndex: boolean | undefined;
}

interface Stub {
  core: BatchCore;
  commits: Commit[];
  lockDepth: () => number;
  drainCount: () => number;
  // The lock depth each wait on the drain began at.
  drainLockDepths: () => number[];
  // How many times the batch took its write locks.
  locksTaken: () => number;
  readsOutsideLock: () => number;
  // What the batch asked the realm for, in order. Two entries a batch's
  // correctness depends on the order of: the pre-staging drain, and the read
  // of the realm's settings that must describe the state the drain left.
  calls: () => string[];
  // Every read of a stored file, in or out of the lock. `readsOutsideLock`
  // answers where a read happened; this answers whether one has happened at
  // all, which is what distinguishes "before anything was staged" from
  // "before the commit" — staging reads the pre-state, and a hook that had
  // slipped past it would still see no commits.
  sourceReads: () => number;
  // The files the batch asked to be serialized over, sorted. What the lock
  // covers is not visible in any response, so a test that cares which writers
  // a batch excludes has to read it here.
  lockedPaths: () => string[];
  // Whether the files are shut to other writers right now, as opposed to
  // `lockDepth`, which is the high-water mark over the whole batch.
  heldNow: () => number;
  // Where the critical section ended relative to the commit, in order. What
  // the lock covers in TIME is as invisible from a response as which files it
  // covers, and it is the more expensive of the two to get wrong: a section
  // that outlives the durable write charges every other writer of these files
  // for this one's indexing.
  lockSpan: () => string[];
}

interface StubOptions {
  // The stored source files the realm holds, by local path.
  stored?: Record<string, string>;
  // The realm's size ceiling, for the paths a batch stages.
  sizeLimit?: number;
  // Local paths the realm's ignore rules exclude. Such a file is never
  // visited by indexing, so it never has an index row to remove.
  ignored?: string[];
  // The definition-cache entry a code ref resolves to, keyed by its name.
  definitions?: Record<string, Definition>;
  // The adoption chain the definition cache records beside a type, keyed by
  // its name, each type spelled as the stub's `codeRefKey` spells it.
  chains?: Record<string, string[]>;
  // What `serializeCard` does to a resource on its way to storage. The default
  // is the identity, which keeps a test's expected bytes readable; a test that
  // cares about a serializer refusal supplies its own.
  serialize?: (doc: any) => any;
  // The realm's own settings, as `realmConfig()` resolves them. Absent is a
  // realm that configures none.
  settings?: Record<string, unknown>;
  // Whether a pass the drain covers is in flight when the batch arrives. The
  // default is one, so a batch that drains is seen to.
  indexingInFlight?: boolean;
  // How many of the batch's lock acquisitions see a new pass register just
  // before the locks are granted — the window between a drain settling and
  // the locks being taken.
  passesRegisteringAtLock?: number;
}

// The bytes a described content stands for. A realm streams these to disk;
// a test reads them so it can compare them to what a load-modify-write of the
// same file would have produced.
async function materialize(
  content: SplicedSource,
  stored: Record<string, string>,
): Promise<string> {
  let source = new TextEncoder().encode(stored[content.path] ?? '');
  let chunks: Uint8Array[] = [];
  for await (let chunk of streamSpliced(content, async function* (start, end) {
    yield source.subarray(start, end);
  })) {
    chunks.push(chunk);
  }
  let bytes = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (let chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.length;
  }
  return new TextDecoder().decode(bytes);
}

function cardFile(attributes: Record<string, unknown>, adoptsFrom: unknown) {
  return JSON.stringify(
    { data: { type: 'card', attributes, meta: { adoptsFrom } } },
    null,
    2,
  );
}

function stub(opts: StubOptions = {}): Stub {
  let {
    stored = {},
    definitions = {},
    chains = {},
    serialize = (doc: any) => doc,
    settings = {},
  } = opts;
  let commits: Commit[] = [];
  let held = 0;
  let maxHeld = 0;
  let drains = 0;
  let inFlight = opts.indexingInFlight ?? true;
  let registeringAtLock = opts.passesRegisteringAtLock ?? 0;
  let locksTaken = 0;
  // The lock depth each wait on the drain began at.
  let drainLockDepths: number[] = [];
  let readsOutsideLock = 0;
  let calls: string[] = [];
  let sourceReads = 0;
  let lockedPaths: string[] = [];
  let lockSpan: string[] = [];

  let core: BatchCore = {
    realmURL: REALM,
    async withWriteLocks(localPaths, fn) {
      locksTaken++;
      if (registeringAtLock > 0) {
        registeringAtLock--;
        inFlight = true;
      }
      held++;
      maxHeld = Math.max(maxHeld, held);
      lockedPaths = [...localPaths].sort();
      // The real lock ends at whichever comes first: the section saying it is
      // done with the files, or the section returning. Modelled the same way
      // here, so `held` means what it means in postgres — the files are shut
      // to other writers right now — rather than "a batch is still running".
      let released = false;
      let release = () => {
        if (released) {
          return;
        }
        released = true;
        held--;
        lockSpan.push('release');
      };
      try {
        return await fn(release);
      } finally {
        release();
      }
    },
    async fileExists(localPath) {
      readsOutsideLock += held > 0 ? 0 : 1;
      sourceReads++;
      return stored[localPath] !== undefined;
    },
    async readSourceFile(localPath) {
      readsOutsideLock += held > 0 ? 0 : 1;
      sourceReads++;
      let content = stored[localPath];
      return content === undefined
        ? undefined
        : { content, lastModified: 1000 };
    },
    async openSourceBytes(localPath) {
      readsOutsideLock += held > 0 ? 0 : 1;
      sourceReads++;
      let content = stored[localPath];
      if (content === undefined) {
        return undefined;
      }
      let bytes = new TextEncoder().encode(content);
      return {
        size: bytes.length,
        // Yielded one byte at a time, so a scan that assumed a chunk was a
        // whole document — or a whole token — would be found out here rather
        // than only against a real file.
        async *read(start: number, end: number) {
          for (let at = start; at < end; at++) {
            yield bytes.subarray(at, at + 1);
          }
        },
      };
    },
    assertWriteSize(localPath, content) {
      let limit = opts.sizeLimit;
      let size =
        isSplicedSource(content) || isStagedFile(content)
          ? content.size
          : content.length;
      if (limit !== undefined && size > limit) {
        // The shape `Realm.assertWriteSize` throws, down to the status: a
        // stub that threw a bare `Error` here could not tell whether the
        // coordinator carries the realm's 413 through or flattens it.
        throw new CardError(`${localPath} is over the realm's size limit`, {
          status: 413,
          title: 'Payload Too Large',
        });
      }
    },
    // The realm gate's contract: undefined when nothing it covers is in
    // flight, otherwise a promise that settles once it has. The pending pass
    // settles while someone waits on it, so a wait is counted — and the pass
    // settled — when the promise is awaited, not when the gate is asked: a
    // synchronous re-check reads the answer without waiting on it.
    drainIndexing() {
      if (!inFlight) {
        return undefined;
      }
      let lockDepthWhenAsked = held;
      let settled: Promise<void> | undefined;
      return {
        then(
          onFulfilled?: ((value: void) => unknown) | null,
          onRejected?: ((reason: unknown) => unknown) | null,
        ) {
          if (!settled) {
            drains++;
            calls.push('drain');
            drainLockDepths.push(lockDepthWhenAsked);
            settled = Promise.resolve().then(() => {
              inFlight = false;
            });
          }
          return settled.then(onFulfilled, onRejected);
        },
      } as unknown as Promise<void>;
    },
    async isIgnored(url) {
      return (opts.ignored ?? []).some((p) => url.href === `${REALM}${p}`);
    },
    async commitUnlocked(batch, options) {
      readsOutsideLock += held > 0 ? 0 : 1;
      let writes: Record<string, string> = {};
      for (let [path, content] of batch.writes ?? []) {
        writes[path] = isSplicedSource(content)
          ? await materialize(content, stored)
          : String(content);
      }
      commits.push({
        writes,
        deletes: [...(batch.deletes ?? [])],
        clientRequestId: options?.clientRequestId,
        clientAuthored: options?.clientAuthored,
        waitForIndex: options?.waitForIndex,
      });
      lockSpan.push('commit');
      // Where the realm's commit announces the same thing: the bytes are
      // durable and what follows is indexing. A stub that swallowed it would
      // hold the locks for the whole of every batch and no test could tell.
      options?.onDurable?.();
      return {
        // A real commit fingerprints the bytes it wrote; the stub stands in
        // with the byte length, which is enough for a test to tell one
        // version from another.
        writes: Object.entries(writes).map(([path, content]) => ({
          path,
          lastModified: 2000,
          created: 1000,
          contentHash: `hash-${content.length}`,
        })),
        generation: 9,
      };
    },
    async serializeCard(doc) {
      return serialize(doc);
    },
    codeRefKey(codeRef) {
      return 'module' in codeRef
        ? `${codeRef.module}/${codeRef.name}`
        : JSON.stringify(codeRef);
    },
    resolveModuleId(moduleId) {
      return moduleId;
    },
    // The realm's own normalization, reached through the same pure path math
    // it uses, so what a test pins is the form a link is actually stored in.
    storedLink(selfLink: string, relativeTo: URL) {
      return maybeRelativeReference(
        new URL(selfLink),
        relativeTo,
        new URL(REALM),
      );
    },
    resolvedLink(selfLink: string, relativeTo: URL) {
      return new URL(selfLink, relativeTo).href;
    },
    // No index behind this stub. Nothing here stages an entry that reads one,
    // and a row invented for a card the stub never indexed would describe
    // values no test put there.
    async indexedCardValues() {
      return undefined;
    },
    async lookupDefinition(codeRef) {
      return 'name' in codeRef ? definitions[codeRef.name] : undefined;
    },
    async lookupAdoptionChain(codeRef) {
      return 'name' in codeRef ? chains[codeRef.name] : undefined;
    },
    async realmConfig() {
      calls.push('settings');
      return settings as Record<string, JsonValue>;
    },
  };
  return {
    core,
    commits,
    lockDepth: () => maxHeld,
    drainCount: () => drains,
    drainLockDepths: () => [...drainLockDepths],
    locksTaken: () => locksTaken,
    readsOutsideLock: () => readsOutsideLock,
    calls: () => [...calls],
    sourceReads: () => sourceReads,
    lockedPaths: () => lockedPaths,
    heldNow: () => held,
    lockSpan: () => [...lockSpan],
  };
}

function createOne(): BatchEntry {
  return {
    op: 'create',
    lid: 'one',
    document: {
      data: {
        type: 'card',
        attributes: { firstName: 'One' },
        meta: { adoptsFrom: PERSON },
      },
    },
  };
}

function personDefinition(): Definition {
  return {
    type: 'card-def',
    codeRef: PERSON,
    displayName: 'Person',
    fields: { friend: 'f0', firstName: 'f1' },
    fieldDefs: {
      f0: {
        type: 'linksTo',
        isPrimitive: false,
        isComputed: false,
        fieldOrCard: PERSON,
      },
      f1: {
        type: 'contains',
        isPrimitive: true,
        isComputed: false,
        fieldOrCard: STRING,
      },
    },
  } as Definition;
}

// A card whose `containsMany` holds composite items — the shape an append is
// for. Built by serializing the whole document, so a test's expected bytes are
// the bytes a load-modify-write of the same card produces rather than a
// separately-maintained idea of them.
function eventLog(
  events: Record<string, unknown>[],
  relationships?: Record<string, unknown>,
  metaFields?: Record<string, unknown>,
  notes?: string[],
): string {
  return JSON.stringify(
    {
      data: {
        type: 'card',
        attributes: {
          title: 'Deploys',
          events,
          ...(notes ? { notes } : {}),
        },
        ...(relationships ? { relationships } : {}),
        meta: {
          ...(metaFields ? { fields: metaFields } : {}),
          adoptsFrom: EVENT_LOG,
        },
      },
    },
    null,
    2,
  );
}

// What loading the stored file, making the same change in memory and writing
// it back would produce — the oracle every append case is compared to. The
// description an append stages is what makes a large card affordable; it earns
// that only if the bytes are the ones the ordinary path would have written,
// down to where a container the file did not carry ends up.
function loadModifyWrite(
  stored: string,
  change: (resource: any) => void,
): string {
  let doc = JSON.parse(stored);
  change(doc.data);
  return JSON.stringify(doc, null, 2);
}

function eventLogDefinition(): Definition {
  return {
    type: 'card-def',
    codeRef: EVENT_LOG,
    displayName: 'Event Log',
    fields: { title: 'f0', events: 'f1', notes: 'f2', count: 'f3' },
    fieldDefs: {
      f0: {
        type: 'contains',
        isPrimitive: true,
        isComputed: false,
        fieldOrCard: STRING,
      },
      f1: {
        type: 'containsMany',
        isPrimitive: false,
        isComputed: false,
        fieldOrCard: LOG_EVENT,
      },
      f2: {
        type: 'containsMany',
        isPrimitive: true,
        isComputed: false,
        fieldOrCard: STRING,
      },
      f3: {
        type: 'containsMany',
        isPrimitive: true,
        isComputed: true,
        fieldOrCard: STRING,
      },
    },
  } as Definition;
}

// A subtype of the declared item type, with a field of its own. An item that
// names it is split against this rather than against the declared type.
function hotfixEventDefinition(): Definition {
  return {
    ...logEventDefinition(),
    codeRef: HOTFIX_EVENT,
    fields: { label: 'f0', author: 'f1', witnesses: 'f2', severity: 'f3' },
    fieldDefs: {
      ...logEventDefinition().fieldDefs,
      f3: {
        type: 'contains',
        isPrimitive: true,
        isComputed: false,
        fieldOrCard: STRING,
      },
    },
  } as Definition;
}

function logEventDefinition(): Definition {
  return {
    type: 'field-def',
    codeRef: LOG_EVENT,
    displayName: null,
    fields: { label: 'f0', author: 'f1', witnesses: 'f2' },
    fieldDefs: {
      f0: {
        type: 'contains',
        isPrimitive: true,
        isComputed: false,
        fieldOrCard: STRING,
      },
      f1: {
        type: 'linksTo',
        isPrimitive: false,
        isComputed: false,
        fieldOrCard: PERSON,
      },
      f2: {
        type: 'linksToMany',
        isPrimitive: false,
        isComputed: false,
        fieldOrCard: PERSON,
      },
    },
  } as Definition;
}

async function refusal(
  core: BatchCore,
  entries: BatchEntry[],
  options: Parameters<typeof commitBatch>[2] = {},
): Promise<{ status: number; code: string; entry: unknown } | undefined> {
  try {
    await commitBatch(core, entries, options);
  } catch (err: unknown) {
    if (!isOperationFailure(err)) {
      throw err;
    }
    return {
      status: err.error.status,
      code: err.error.code,
      entry: err.error.meta?.entry,
    };
  }
  return undefined;
}

module(basename(import.meta.filename), function () {
  // Which cards a commit says it wrote from content its caller supplied.
  //
  // The distinction reaches the client as a member of the invalidation event,
  // and it is the whole of what lets a client tell the cards it is already
  // holding the state of from the ones the realm computed for it. A card
  // reported here that the realm in fact computed would have its client
  // decline to read state only the realm has; one not reported that the client
  // did supply would have a client re-read a card over an edit made while the
  // write was in flight.
  module('what a commit says its caller wrote', function () {
    test("a card minted under a name its caller chose is the caller's content", async function (assert) {
      let { core, commits } = stub();
      await commitBatch(
        core,
        [
          {
            op: 'create',
            lid: 'mango',
            document: {
              data: {
                type: 'card',
                attributes: { firstName: 'Mango' },
                meta: { adoptsFrom: PERSON },
              },
            },
          },
        ],
        { clientRequestId: 'req-1', reportAuthorship: true },
      );

      assert.deepEqual(
        commits[0].clientAuthored,
        [`${REALM}Person/mango`],
        'named as the invalidation event names it, so the two can be matched',
      );
    });

    test("a card the realm named is nobody else's to hold", async function (assert) {
      let { core, commits } = stub();
      await commitBatch(
        core,
        [
          {
            op: 'create',
            document: {
              data: {
                type: 'card',
                attributes: { firstName: 'Mango' },
                meta: { adoptsFrom: PERSON },
              },
            },
          },
        ],
        { clientRequestId: 'req-1', reportAuthorship: true },
      );

      assert.deepEqual(
        commits[0].clientAuthored,
        [],
        'a create that named no card of its own left the realm to name it, so no caller is holding it',
      );
    });

    test('a card the batch only changed is state the realm computed', async function (assert) {
      let { core, commits } = stub({
        stored: {
          'Person/existing.json': JSON.stringify({
            data: {
              type: 'card',
              attributes: { firstName: 'Mango' },
              meta: { adoptsFrom: PERSON },
            },
          }),
        },
      });
      await commitBatch(
        core,
        [
          {
            op: 'update',
            href: `${REALM}Person/existing`,
            document: {
              data: {
                type: 'card',
                attributes: { firstName: 'Van Gogh' },
                meta: { adoptsFrom: PERSON },
              },
            },
          },
        ],
        { clientRequestId: 'req-1', reportAuthorship: true },
      );

      assert.deepEqual(
        commits[0].clientAuthored,
        [],
        "the commit claims only the cards it minted under a caller's name",
      );
    });

    // The distinction the store reads: a batch that authored nothing is a
    // batch every card of which wants re-reading, and it has to be able to say
    // so. Reported as an empty list rather than by omission, because omission
    // is what a writer that does not answer the question looks like — and a
    // client reading "I authored none of this" as "no information" skips the
    // very cards only the realm can tell it about.
    test('a front door that does not ask is told nothing about authorship', async function (assert) {
      // The card and source routes write one card each, and their events have
      // always been read as being about that card. Answering a question they
      // never asked would change what every one of their events carries.
      let { core, commits } = stub();
      await commitBatch(
        core,
        [
          {
            op: 'create',
            lid: 'mango',
            document: {
              data: {
                type: 'card',
                attributes: { firstName: 'Mango' },
                meta: { adoptsFrom: PERSON },
              },
            },
          },
        ],
        { clientRequestId: 'req-1' },
      );

      assert.strictEqual(
        commits[0].clientAuthored,
        undefined,
        'the commit says nothing about which of its cards the caller wrote',
      );
    });

    test('a batch that authored nothing says so, rather than saying nothing', async function (assert) {
      let { core, commits } = stub({
        stored: {
          'Person/existing.json': JSON.stringify({
            data: {
              type: 'card',
              attributes: { firstName: 'Mango' },
              meta: { adoptsFrom: PERSON },
            },
          }),
        },
      });
      await commitBatch(
        core,
        [
          {
            op: 'update',
            href: `${REALM}Person/existing`,
            document: {
              data: {
                type: 'card',
                attributes: { firstName: 'Van Gogh' },
                meta: { adoptsFrom: PERSON },
              },
            },
          },
        ],
        { clientRequestId: 'req-1', reportAuthorship: true },
      );

      let answered = Array.isArray(commits[0].clientAuthored);
      assert.true(
        answered,
        'the commit answered the question rather than leaving it open',
      );
      assert.strictEqual(
        commits[0].clientAuthored?.length,
        0,
        'and its answer is that it authored none of what it wrote',
      );
    });
  });

  module('card operations batch', function () {
    test('a create is staged at the path its local id names', async function (assert) {
      let { core, commits } = stub();
      let results = await commitBatch(
        core,
        [
          {
            op: 'create',
            lid: 'mango',
            document: {
              data: {
                type: 'card',
                attributes: { firstName: 'Mango' },
                meta: { adoptsFrom: PERSON },
              },
            },
          },
        ],
        { clientRequestId: 'req-1' },
      );

      assert.strictEqual(commits.length, 1, 'the batch commits once');
      assert.deepEqual(
        Object.keys(commits[0].writes),
        ['Person/mango.json'],
        'the file is named after the local id, under the type directory',
      );
      assert.deepEqual(commits[0].deletes, [], 'nothing is removed');
      assert.strictEqual(
        commits[0].clientRequestId,
        'req-1',
        "the commit carries the caller's own request id",
      );
      assert.true(
        commits[0].waitForIndex,
        'the batch waits for indexing by default',
      );
      assert.strictEqual(results[0]?.id, `${REALM}Person/mango`);
      assert.strictEqual(
        results[0] && 'lid' in results[0] ? results[0].lid : undefined,
        'mango',
        'the result echoes the local id',
      );
      assert.strictEqual(
        results[0]?.meta.generation,
        9,
        "the result carries the commit's index generation",
      );
    });
    test('a later entry links to a card an earlier one mints', async function (assert) {
      let { core, commits } = stub();
      await commitBatch(
        core,
        [
          {
            op: 'create',
            lid: 'owner',
            document: {
              data: {
                type: 'card',
                attributes: { firstName: 'Hassan' },
                meta: { adoptsFrom: PERSON },
              },
            },
          },
          {
            op: 'create',
            lid: 'pet',
            document: {
              data: {
                type: 'card',
                attributes: { firstName: 'Mango' },
                relationships: {
                  friend: { data: { type: 'card', lid: 'owner' } },
                },
                meta: { adoptsFrom: PET },
              },
            },
          },
        ],
        {},
      );

      let staged = JSON.parse(commits[0].writes['Pet/pet.json']);
      assert.strictEqual(
        staged.data.relationships.friend.links.self,
        `${REALM}Person/owner`,
        'the link resolves to the URL the other entry will be written at',
      );
      assert.deepEqual(
        Object.keys(commits[0].writes).sort(),
        ['Person/owner.json', 'Pet/pet.json'],
        'both cards are staged in one commit',
      );
    });
    test('a side-loaded resource is created alongside its primary', async function (assert) {
      let { core, commits } = stub();
      await commitBatch(
        core,
        [
          {
            op: 'create',
            lid: 'primary',
            document: {
              data: {
                type: 'card',
                attributes: { firstName: 'Primary' },
                relationships: {
                  friend: { data: { type: 'card', lid: 'sidecar' } },
                },
                meta: { adoptsFrom: PERSON },
              },
              included: [
                {
                  type: 'card',
                  lid: 'sidecar',
                  attributes: { firstName: 'Sidecar' },
                  meta: { adoptsFrom: PET },
                },
                // No local id, so nothing can name it and it is not staged.
                {
                  type: 'card',
                  attributes: { firstName: 'Anonymous' },
                  meta: { adoptsFrom: PET },
                },
              ],
            },
          },
        ],
        {},
      );

      assert.deepEqual(
        Object.keys(commits[0].writes).sort(),
        ['Person/primary.json', 'Pet/sidecar.json'],
        'the side-loaded resource with a local id is staged, the other is not',
      );
      let primary = JSON.parse(commits[0].writes['Person/primary.json']);
      assert.strictEqual(
        primary.data.relationships.friend.links.self,
        `${REALM}Pet/sidecar`,
        'the primary links to the side-loaded card',
      );
    });
    test('an entry that cannot be staged abandons the batch before it commits', async function (assert) {
      let { core, commits } = stub();
      let failed = await refusal(core, [
        {
          op: 'create',
          lid: 'never-written',
          document: {
            data: {
              type: 'card',
              attributes: { firstName: 'Ghost' },
              meta: { adoptsFrom: PERSON },
            },
          },
        },
        {
          op: 'update',
          href: `${REALM}absent`,
          document: {
            data: {
              type: 'card',
              attributes: {},
              meta: { adoptsFrom: PERSON },
            },
          },
        },
      ]);

      assert.deepEqual(
        failed,
        { status: 404, code: 'target-not-found', entry: 1 },
        "the refusal is the entry's own, labelled with its position",
      );
      assert.strictEqual(
        commits.length,
        0,
        'nothing is committed, so the entry ahead of the failure never lands',
      );
    });
    test('a patch merges over the stored file, replacing arrays', async function (assert) {
      let { core, commits } = stub({
        stored: {
          'person-1.json': cardFile(
            { firstName: 'Original', nicknames: ['a', 'b'], age: 7 },
            PERSON,
          ),
        },
      });
      await commitBatch(
        core,
        [
          {
            op: 'update',
            href: `${REALM}person-1`,
            document: {
              data: {
                type: 'card',
                attributes: { firstName: 'Patched', nicknames: ['c'] },
                meta: { adoptsFrom: PERSON },
              },
            },
          },
        ],
        {},
      );

      let { data } = JSON.parse(commits[0].writes['person-1.json']);
      assert.strictEqual(
        data.attributes.firstName,
        'Patched',
        'the patch wins',
      );
      assert.strictEqual(
        data.attributes.age,
        7,
        'a field the patch does not name is kept',
      );
      assert.deepEqual(
        data.attributes.nicknames,
        ['c'],
        'a patched array replaces the stored one rather than merging into it',
      );
    });
    test('a patch that changes nothing stages the bytes already on disk', async function (assert) {
      let content = cardFile({ firstName: 'Original' }, PERSON);
      let { core, commits } = stub({ stored: { 'person-1.json': content } });
      let results = await commitBatch(
        core,
        [
          {
            op: 'update',
            href: `${REALM}person-1`,
            document: {
              data: {
                type: 'card',
                attributes: { firstName: 'Original' },
                meta: { adoptsFrom: PERSON },
              },
            },
          },
        ],
        {},
      );

      assert.strictEqual(
        commits[0].writes['person-1.json'],
        content,
        'the staged bytes are the stored bytes, so the commit finds nothing to write',
      );
      assert.ok(
        results[0],
        'the entry still reports the version the file holds',
      );
    });
    test('a patch cannot change the type a card adopts', async function (assert) {
      let { core, commits } = stub({
        stored: {
          'person-1.json': cardFile({ firstName: 'Original' }, PERSON),
        },
        chains: { Person: PERSON_CHAIN },
      });
      let failed = await refusal(core, [
        {
          op: 'update',
          href: `${REALM}person-1`,
          document: {
            data: {
              type: 'card',
              attributes: { firstName: 'Shapeshifter' },
              meta: { adoptsFrom: PET },
            },
          },
        },
      ]);

      assert.strictEqual(failed?.status, 400, 'the type change is refused');
      assert.strictEqual(commits.length, 0, 'nothing is committed');
    });
    test("an operation's patch may name a type the card extends, and the card keeps its own", async function (assert) {
      let { core, commits } = stub({
        stored: {
          'person-1.json': cardFile({ firstName: 'Original' }, PERSON),
        },
        chains: { Person: PERSON_CHAIN },
      });
      await commitBatch(
        core,
        [
          {
            op: 'update',
            href: `${REALM}person-1`,
            acceptsExtendedType: true,
            document: {
              data: {
                type: 'card',
                attributes: { firstName: 'Patched' },
                meta: { adoptsFrom: CONTACT },
              },
            },
          },
        ],
        {},
      );

      assert.strictEqual(commits.length, 1, 'the patch is committed');
      let { data } = JSON.parse(commits[0].writes['person-1.json']);
      assert.strictEqual(data.attributes.firstName, 'Patched');
      assert.deepEqual(
        data.meta.adoptsFrom,
        PERSON,
        'the card is still a Person',
      );
    });
    test("an operation's patch may name no type, and merges into the card as it is, with no definition to look up", async function (assert) {
      // No chains: the realm has no definition of Person, as for a card whose
      // module is broken.
      let { core, commits } = stub({
        stored: {
          'person-1.json': cardFile({ firstName: 'Original' }, PERSON),
        },
      });
      let patch = {
        data: { attributes: { firstName: 'Patched' }, meta: {} },
      } as unknown as BatchDocument;
      let failed = await refusal(core, [
        { op: 'update', href: `${REALM}person-1`, document: patch },
      ]);
      assert.strictEqual(
        failed?.status,
        400,
        'a plain patch naming no type is still not a card document',
      );

      await commitBatch(
        core,
        [
          {
            op: 'update',
            href: `${REALM}person-1`,
            acceptsExtendedType: true,
            document: patch,
          },
        ],
        {},
      );
      assert.strictEqual(commits.length, 1, 'the patch is committed');
      let { data } = JSON.parse(commits[0].writes['person-1.json']);
      assert.strictEqual(data.attributes.firstName, 'Patched');
      assert.deepEqual(data.meta.adoptsFrom, PERSON, 'the card keeps its type');
    });
    test('a plain patch naming a type the card extends is still refused as a type change', async function (assert) {
      let { core, commits } = stub({
        stored: {
          'person-1.json': cardFile({ firstName: 'Original' }, PERSON),
        },
        chains: { Person: PERSON_CHAIN },
      });
      let failed = await refusal(core, [
        {
          op: 'update',
          href: `${REALM}person-1`,
          document: {
            data: {
              type: 'card',
              attributes: { firstName: 'Patched' },
              meta: { adoptsFrom: CONTACT },
            },
          },
        },
      ]);

      assert.strictEqual(failed?.status, 400, 'the type change is refused');
      assert.strictEqual(commits.length, 0, 'nothing is committed');
    });
    test('realm-managed keys in a patch never reach the file', async function (assert) {
      let { core, commits } = stub({
        stored: {
          'person-1.json': cardFile({ firstName: 'Original' }, PERSON),
        },
      });
      await commitBatch(
        core,
        [
          {
            op: 'update',
            href: `${REALM}person-1`,
            document: {
              data: {
                type: 'card',
                attributes: { firstName: 'Patched' },
                meta: {
                  adoptsFrom: PERSON,
                  realmInfo: { name: 'Spoofed' },
                  realmURL: 'http://elsewhere.example/',
                  captures: { poster: 'http://elsewhere.example/shot.png' },
                },
              } as any,
            },
          },
        ],
        {},
      );

      let { data } = JSON.parse(commits[0].writes['person-1.json']);
      assert.strictEqual(
        data.meta.realmInfo,
        undefined,
        'a client cannot persist realm info',
      );
      assert.strictEqual(
        data.meta.captures,
        undefined,
        'a client cannot persist a capture manifest',
      );
      // What keeps a client's `realmURL` out of the file is the realm stamping
      // its own over it on the way to storage, not the strip in the merge —
      // the strip is defensive, and removing it would change nothing about the
      // bytes. So this pins the stamp, which is the property a reader of the
      // file depends on, and would fail if the realm stopped applying it.
      assert.strictEqual(
        data.meta.realmURL,
        REALM,
        "the realm's own URL is stored, whatever the client sent",
      );
    });
    test('a write and a removal reach the commit together', async function (assert) {
      let { core, commits } = stub({
        stored: {
          'person-1.json': cardFile({ firstName: 'Kept' }, PERSON),
          'person-2.json': cardFile({ firstName: 'Doomed' }, PERSON),
        },
      });
      let results = await commitBatch(
        core,
        [
          {
            op: 'update',
            href: `${REALM}person-1`,
            document: {
              data: {
                type: 'card',
                attributes: { firstName: 'Renamed' },
                meta: { adoptsFrom: PERSON },
              },
            },
          },
          { op: 'delete', href: `${REALM}person-2` },
        ],
        {},
      );

      assert.strictEqual(commits.length, 1, 'one commit covers both');
      assert.deepEqual(Object.keys(commits[0].writes), ['person-1.json']);
      assert.deepEqual(commits[0].deletes, ['person-2.json']);
      assert.ok(results[0], 'the write reports its identity');
      assert.strictEqual(
        results[1],
        null,
        'a removal has no state left to describe',
      );
    });
    test('a removal needs something to remove', async function (assert) {
      let { core, commits } = stub();
      let failed = await refusal(core, [
        { op: 'delete', href: `${REALM}absent` },
      ]);
      assert.deepEqual(failed, {
        status: 404,
        code: 'target-not-found',
        entry: 0,
      });
      assert.strictEqual(commits.length, 0, 'nothing is committed');
    });
    test('a removal takes a card, not any stored json', async function (assert) {
      let { core, commits } = stub({
        stored: {
          'notes.json': JSON.stringify({ note: 'not a card' }, null, 2),
          'empty.json': JSON.stringify({ data: null }, null, 2),
        },
      });
      for (let href of [`${REALM}notes`, `${REALM}empty`]) {
        let failed = await refusal(core, [{ op: 'delete', href }]);
        assert.deepEqual(
          failed,
          { status: 404, code: 'target-not-found', entry: 0 },
          `${href} holds no card, which is what DELETE answers for it too`,
        );
      }
      assert.strictEqual(commits.length, 0, 'neither file is removed');
    });
    test('a realm config is a card, and a removal treats it as one', async function (assert) {
      // Stored the way a realm actually stores it, rather than as a bare
      // settings object: a realm's config IS a card document. So the guard
      // above does not exempt it, and this batch removes it — which is what
      // `DELETE` does with the same URL. Pinned so that reading the guard as
      // protection for the realm's own configuration fails here rather than in
      // a realm.
      let { core, commits } = stub({
        stored: {
          'realm.json': cardFile(
            { cardInfo: { name: 'Test Realm' } },
            { module: `${REALM}realm-config`, name: 'RealmConfig' },
          ),
        },
      });
      let results = await commitBatch(
        core,
        [{ op: 'delete', href: `${REALM}realm` }],
        {},
      );
      assert.deepEqual(results, [null], 'the removal reports as any does');
      assert.deepEqual(
        commits[0].deletes,
        ['realm.json'],
        'the config is removed, at parity with the endpoint',
      );
    });
    test('a write into the capture subtree is refused', async function (assert) {
      let { core, commits } = stub({
        definitions: { Person: personDefinition() },
      });
      let failed = await refusal(core, [
        {
          op: 'create',
          lid: 'shot',
          directory: '_capture',
          document: {
            data: {
              type: 'card',
              attributes: { firstName: 'Captured' },
              meta: { adoptsFrom: PERSON },
            },
          },
        },
      ]);
      assert.strictEqual(failed?.status, 422, 'the answer /_atomic gives');
      assert.strictEqual(failed?.entry, 0);
      assert.strictEqual(
        commits.length,
        0,
        'a file the realm would never serve back is not written',
      );
    });
    test('a base version is compared to the bytes the merge is computed over', async function (assert) {
      let content = cardFile({ firstName: 'Original' }, PERSON);
      let onDisk = computeContentHash(content);
      let patch = (firstName: string, baseVersion: string): BatchEntry[] => [
        {
          op: 'update',
          href: `${REALM}person-1`,
          baseVersion,
          document: {
            data: {
              type: 'card',
              attributes: { firstName },
              meta: { adoptsFrom: PERSON },
            },
          },
        },
      ];

      let { core } = stub({ stored: { 'person-1.json': content } });
      let [matched] = await commitBatch(core, patch('Matched', onDisk), {});
      assert.true(
        matched?.meta.baseMatched,
        'the base the caller named fingerprints the bytes on disk',
      );

      let { core: moved } = stub({ stored: { 'person-1.json': content } });
      let [result] = await commitBatch(moved, patch('Moved', 'stale'), {});
      assert.false(
        result?.meta.baseMatched,
        'the bytes have moved past the base the caller named',
      );
    });
    test('an unconditional write reports no base match', async function (assert) {
      let { core } = stub({
        stored: {
          'person-1.json': cardFile({ firstName: 'Original' }, PERSON),
        },
      });
      let [result] = await commitBatch(
        core,
        [
          {
            op: 'update',
            href: `${REALM}person-1`,
            document: {
              data: {
                type: 'card',
                attributes: { firstName: 'Whatever' },
                meta: { adoptsFrom: PERSON },
              },
            },
          },
        ],
        {},
      );
      assert.strictEqual(result?.meta.baseMatched, undefined);
    });
    test('a base version belongs only to an update', async function (assert) {
      let { core, commits } = stub({
        stored: {
          'person-1.json': cardFile({ firstName: 'Original' }, PERSON),
        },
      });
      let failed = await refusal(core, [
        { op: 'delete', href: `${REALM}person-1`, baseVersion: 'v1' },
      ]);
      assert.strictEqual(failed?.status, 400);
      assert.strictEqual(commits.length, 0, 'nothing is committed');
    });
    test('a local id names one card', async function (assert) {
      let { core, commits } = stub();
      let entry = (firstName: string): BatchEntry => ({
        op: 'create',
        lid: 'twice',
        document: {
          data: {
            type: 'card',
            attributes: { firstName },
            meta: { adoptsFrom: PERSON },
          },
        },
      });
      let failed = await refusal(core, [entry('One'), entry('Two')]);
      assert.strictEqual(
        failed?.status,
        400,
        'a duplicate local id is refused',
      );
      assert.strictEqual(commits.length, 0, 'nothing is committed');
    });
    test('a link to a local id nothing creates is refused', async function (assert) {
      let { core, commits } = stub();
      let failed = await refusal(core, [
        {
          op: 'create',
          lid: 'lonely',
          document: {
            data: {
              type: 'card',
              attributes: { firstName: 'Lonely' },
              relationships: {
                friend: { data: { type: 'card', lid: 'nobody' } },
              },
              meta: { adoptsFrom: PERSON },
            },
          },
        },
      ]);
      assert.deepEqual(failed, {
        status: 400,
        code: 'invalid-params',
        entry: 0,
      });
      assert.strictEqual(commits.length, 0, 'nothing is committed');
    });
    test('a link to a side-load in another realm says which realm holds it', async function (assert) {
      // The caller did send this resource, so the refusal a link to an id
      // nobody sent gets would describe a batch it did not compose — and the
      // remedy is a different one.
      let { core, commits } = stub();
      let failure:
        | { status: number; code: string; entry: unknown; detail?: string }
        | undefined;
      try {
        await commitBatch(
          core,
          [
            {
              op: 'create',
              lid: 'local',
              document: {
                data: {
                  type: 'card',
                  attributes: { firstName: 'Local' },
                  relationships: {
                    friend: { data: { type: 'card', lid: 'abroad' } },
                  },
                  meta: { adoptsFrom: PERSON },
                },
                included: [
                  {
                    type: 'card',
                    lid: 'abroad',
                    attributes: { firstName: 'Abroad' },
                    meta: {
                      adoptsFrom: PERSON,
                      realmURL: 'http://elsewhere.example/other/',
                    },
                  } as any,
                ],
              },
            },
          ],
          {},
        );
      } catch (err: unknown) {
        if (!isOperationFailure(err)) {
          throw err;
        }
        failure = {
          status: err.error.status,
          code: err.error.code,
          entry: err.error.meta?.entry,
          detail: err.error.detail,
        };
      }
      assert.strictEqual(failure?.status, 400);
      assert.strictEqual(failure?.entry, 0);
      let namesTheRealm = Boolean(failure?.detail?.includes('another realm'));
      assert.true(
        namesTheRealm,
        'the refusal names the realm holding the card, not a missing entry',
      );
      assert.strictEqual(commits.length, 0, 'nothing is committed');
    });
    test('two entries changing one card compose, and the file is written once', async function (assert) {
      let { core, commits } = stub({
        stored: {
          'person-1.json': cardFile({ firstName: 'Original' }, PERSON),
        },
      });
      let entry = (attributes: Record<string, unknown>): BatchEntry => ({
        op: 'update',
        href: `${REALM}person-1`,
        document: {
          data: { type: 'card', attributes, meta: { adoptsFrom: PERSON } },
        },
      });
      let results = await commitBatch(
        core,
        [entry({ firstName: 'Left' }), entry({ nickname: 'Lefty' })],
        {},
      );

      assert.strictEqual(commits.length, 1, 'one commit');
      assert.deepEqual(
        Object.keys(commits[0].writes),
        ['person-1.json'],
        'the card is written once, not twice',
      );
      let { data } = JSON.parse(commits[0].writes['person-1.json']);
      assert.deepEqual(
        data.attributes,
        { firstName: 'Left', nickname: 'Lefty' },
        'the second entry merged over what the first staged, so neither ' +
          'change is discarded',
      );
      assert.strictEqual(
        results[0]!.meta.version,
        results[1]!.meta.version,
        'both entries report the version the file was committed at',
      );
    });
    test('a base version names what the entry merged over, not the batch pre-state', async function (assert) {
      let stored = cardFile({ firstName: 'Original' }, PERSON);
      let { core } = stub({ stored: { 'person-1.json': stored } });
      let entry = (
        attributes: Record<string, unknown>,
        baseVersion: string,
      ): BatchEntry => ({
        op: 'update',
        href: `${REALM}person-1`,
        baseVersion,
        document: {
          data: { type: 'card', attributes, meta: { adoptsFrom: PERSON } },
        },
      });
      let preBatch = computeContentHash(stored);
      let results = await commitBatch(
        core,
        [
          entry({ firstName: 'Left' }, preBatch),
          entry({ nickname: 'Lefty' }, preBatch),
        ],
        {},
      );

      assert.true(
        results[0]!.meta.baseMatched,
        'the first entry did merge over the bytes the batch started from',
      );
      assert.false(
        results[1]!.meta.baseMatched,
        'the second merged over what the first staged, so the pre-batch ' +
          'version is not the base it was computed against',
      );
    });
    test('a removal after a change takes the card, and the write with it', async function (assert) {
      let { core, commits } = stub({
        stored: {
          'person-1.json': cardFile({ firstName: 'Original' }, PERSON),
        },
      });
      let results = await commitBatch(
        core,
        [
          {
            op: 'update',
            href: `${REALM}person-1`,
            document: {
              data: {
                type: 'card',
                attributes: { firstName: 'Doomed' },
                meta: { adoptsFrom: PERSON },
              },
            },
          },
          { op: 'delete', href: `${REALM}person-1` },
        ],
        {},
      );

      assert.deepEqual(
        Object.keys(commits[0].writes),
        [],
        'the superseded write never reaches the commit — writing bytes the ' +
          'same commit then unlinks is work with no observable result',
      );
      assert.deepEqual(commits[0].deletes, ['person-1.json']);
      assert.deepEqual(
        results,
        [null, null],
        'neither entry has state left to report',
      );
    });
    test('a change after a removal has nothing to change', async function (assert) {
      let { core, commits } = stub({
        stored: {
          'person-1.json': cardFile({ firstName: 'Original' }, PERSON),
        },
      });
      let failed = await refusal(core, [
        { op: 'delete', href: `${REALM}person-1` },
        {
          op: 'update',
          href: `${REALM}person-1`,
          document: {
            data: {
              type: 'card',
              attributes: { firstName: 'Too late' },
              meta: { adoptsFrom: PERSON },
            },
          },
        },
      ]);
      assert.deepEqual(
        failed,
        { status: 404, code: 'target-not-found', entry: 1 },
        'the batch already removed it, which is the answer it would get for a ' +
          'card that was never there',
      );
      assert.strictEqual(commits.length, 0, 'the removal is abandoned too');
    });
    test('a card the realm ignores has no removal to make', async function (assert) {
      // An ignored file is never visited, so it never gets an index row, and
      // `DELETE` — which needs one — refuses it forever. Reading the bytes off
      // disk is not the same permission: removing it here would destroy a file
      // no other caller can, and the realm would go on ignoring its absence.
      let { core, commits } = stub({
        stored: {
          'hidden/Person/secret.json': cardFile(
            { firstName: 'Secret' },
            PERSON,
          ),
        },
        ignored: ['hidden/Person/secret.json'],
      });
      let failed = await refusal(core, [
        { op: 'delete', href: `${REALM}hidden/Person/secret` },
      ]);
      assert.deepEqual(failed, {
        status: 404,
        code: 'target-not-found',
        entry: 0,
      });
      assert.strictEqual(commits.length, 0, 'the file stays on disk');
    });
    test('a side-load cannot land on a card another entry is changing', async function (assert) {
      // A side-loaded resource is serialized whole rather than merged, so it
      // cannot compose over an earlier entry's change the way a second patch
      // does — landing it last would drop that change silently while its entry
      // still reported success.
      let { core, commits } = stub({
        stored: {
          'Person/a.json': cardFile(
            { firstName: 'Original', keepMe: 'yes' },
            PERSON,
          ),
          'b.json': cardFile({ firstName: 'B' }, PERSON),
        },
      });
      let failed = await refusal(core, [
        {
          op: 'update',
          href: `${REALM}Person/a`,
          document: {
            data: {
              type: 'card',
              attributes: { firstName: 'Patched' },
              meta: { adoptsFrom: PERSON },
            },
          },
        },
        {
          op: 'update',
          href: `${REALM}b`,
          document: {
            data: {
              type: 'card',
              attributes: { firstName: 'B' },
              meta: { adoptsFrom: PERSON },
            },
            included: [
              {
                type: 'card',
                lid: 'a',
                attributes: { firstName: 'Clobbered' },
                meta: { adoptsFrom: PERSON },
              } as any,
            ],
          },
        },
      ]);
      assert.strictEqual(failed?.code, 'invalid-params');
      assert.strictEqual(failed?.entry, 1, 'the side-load is the refusal');
      assert.strictEqual(commits.length, 0, 'nothing is committed');
    });
    test('a batch cannot both remove a card and write it', async function (assert) {
      // Un-queueing the removal so the write can land would report the removal
      // entry as a completed one, which a caller cannot tell from a real
      // removal — the two entries are asking for opposite things.
      let { core, commits } = stub({
        stored: {
          'Person/a.json': cardFile({ firstName: 'Original' }, PERSON),
          'b.json': cardFile({ firstName: 'B' }, PERSON),
        },
      });
      let failed = await refusal(core, [
        { op: 'delete', href: `${REALM}Person/a` },
        {
          op: 'update',
          href: `${REALM}b`,
          document: {
            data: {
              type: 'card',
              attributes: { firstName: 'B' },
              meta: { adoptsFrom: PERSON },
            },
            included: [
              {
                type: 'card',
                lid: 'a',
                attributes: { firstName: 'Resurrected' },
                meta: { adoptsFrom: PERSON },
              } as any,
            ],
          },
        },
      ]);
      assert.strictEqual(failed?.code, 'invalid-params');
      assert.strictEqual(failed?.entry, 1);
      assert.strictEqual(
        commits.length,
        0,
        'the removal is not quietly cancelled',
      );
    });
    test('a card removed in the batch cannot be minted again at its path', async function (assert) {
      // Removing a card and minting one at the same path is the same pair of
      // opposite asks as any other write over a removal, so it is answered as
      // that pair rather than as an occupied destination: the stored card is on
      // its way out, and telling the caller to patch it instead would describe
      // a batch it did not send.
      let { core, commits } = stub({
        stored: {
          'Person/reuse.json': cardFile({ firstName: 'Stored' }, PERSON),
        },
      });
      let failure:
        | { status: number; code: string; entry: unknown; detail?: string }
        | undefined;
      try {
        await commitBatch(
          core,
          [
            { op: 'delete', href: `${REALM}Person/reuse` },
            {
              op: 'create',
              lid: 'reuse',
              document: {
                data: {
                  type: 'card',
                  attributes: { firstName: 'Reminted' },
                  meta: { adoptsFrom: PERSON },
                },
              },
            },
          ],
          {},
        );
      } catch (err: unknown) {
        if (!isOperationFailure(err)) {
          throw err;
        }
        failure = {
          status: err.error.status,
          code: err.error.code,
          entry: err.error.meta?.entry,
          detail: err.error.detail,
        };
      }
      assert.strictEqual(failure?.status, 400);
      assert.strictEqual(failure?.code, 'invalid-params');
      assert.strictEqual(failure?.entry, 1);
      let namesTheEntries = Boolean(
        failure?.detail?.includes('which an earlier entry removes'),
      );
      assert.true(
        namesTheEntries,
        'the refusal names the entries that conflict, not the stored card',
      );
      assert.strictEqual(commits.length, 0, 'nothing is committed');
    });
    test('a card the batch creates is not a target for a later entry', async function (assert) {
      let { core, commits } = stub();
      let failed = await refusal(core, [
        {
          op: 'create',
          lid: 'fresh',
          document: {
            data: {
              type: 'card',
              attributes: { firstName: 'Fresh' },
              meta: { adoptsFrom: PERSON },
            },
          },
        },
        {
          op: 'update',
          href: `${REALM}Person/fresh`,
          document: {
            data: {
              type: 'card',
              attributes: { firstName: 'Amended' },
              meta: { adoptsFrom: PERSON },
            },
          },
        },
      ]);
      assert.deepEqual(
        failed,
        { status: 404, code: 'target-not-found', entry: 1 },
        'a minted card is reached by the local id other entries link to, not ' +
          'by a URL they target',
      );
      assert.strictEqual(commits.length, 0, 'nothing is committed');
    });
    test('a target outside the realm is not the batch to commit it', async function (assert) {
      let { core, commits } = stub();
      let failed = await refusal(core, [
        {
          op: 'update',
          href: 'http://elsewhere.example/other/person-1',
          document: {
            data: {
              type: 'card',
              attributes: {},
              meta: { adoptsFrom: PERSON },
            },
          },
        },
      ]);
      assert.deepEqual(failed, {
        status: 404,
        code: 'target-not-found',
        entry: 0,
      });
      assert.strictEqual(commits.length, 0, 'nothing is committed');
    });
    test('a create naming another realm is refused', async function (assert) {
      let { core, commits } = stub();
      let failed = await refusal(core, [
        {
          op: 'create',
          lid: 'foreign',
          document: {
            data: {
              type: 'card',
              attributes: { firstName: 'Foreign' },
              meta: {
                adoptsFrom: PERSON,
                realmURL: 'http://elsewhere.example/' as RealmIdentifier,
              },
            },
          },
        },
      ]);
      assert.strictEqual(failed?.status, 400);
      assert.strictEqual(commits.length, 0, 'nothing is committed');
    });
    test('a field the type refuses is the payload to fix, not the realm', async function (assert) {
      let { core, commits } = stub({
        serialize: () => {
          throw new Error('field validation error: firstName must be a string');
        },
      });
      let failed = await refusal(core, [
        {
          op: 'create',
          lid: 'invalid',
          document: {
            data: {
              type: 'card',
              attributes: { firstName: 7 },
              meta: { adoptsFrom: PERSON },
            },
          },
        },
      ]);
      assert.deepEqual(failed, {
        status: 400,
        code: 'invalid-params',
        entry: 0,
      });
      assert.strictEqual(commits.length, 0, 'nothing is committed');
    });
    test('a stored file that is not a card document is the realm to answer for', async function (assert) {
      let { core } = stub({ stored: { 'person-1.json': 'not json {' } });
      let failed = await refusal(core, [
        {
          op: 'update',
          href: `${REALM}person-1`,
          document: {
            data: {
              type: 'card',
              attributes: {},
              meta: { adoptsFrom: PERSON },
            },
          },
        },
      ]);
      assert.deepEqual(failed, {
        status: 500,
        code: 'internal-error',
        entry: 0,
      });
    });
    test('every read and the commit happen inside one holding of the write lock', async function (assert) {
      let { core, lockDepth, readsOutsideLock } = stub({
        stored: {
          'person-1.json': cardFile({ firstName: 'Original' }, PERSON),
        },
      });
      await commitBatch(
        core,
        [
          {
            op: 'create',
            lid: 'one',
            document: {
              data: {
                type: 'card',
                attributes: { firstName: 'One' },
                meta: { adoptsFrom: PERSON },
              },
            },
          },
          {
            op: 'update',
            href: `${REALM}person-1`,
            document: {
              data: {
                type: 'card',
                attributes: { firstName: 'Two' },
                meta: { adoptsFrom: PERSON },
              },
            },
          },
        ],
        {},
      );
      assert.strictEqual(
        lockDepth(),
        1,
        'the lock is never re-entered, whatever the batch contains',
      );
      assert.strictEqual(
        readsOutsideLock(),
        0,
        'nothing the batch acts on is read before the lock is held, and the ' +
          'commit runs while it still is',
      );
    });
    test('the lock covers the files the batch touches and nothing else', async function (assert) {
      let { core, lockedPaths } = stub({
        stored: {
          'person-1.json': cardFile({ firstName: 'Original' }, PERSON),
          'Person/bystander.json': cardFile({ firstName: 'Bystander' }, PERSON),
        },
      });
      await commitBatch(
        core,
        [
          {
            op: 'create',
            lid: 'one',
            document: {
              data: {
                type: 'card',
                attributes: { firstName: 'One' },
                meta: { adoptsFrom: PERSON },
              },
            },
          },
          {
            op: 'update',
            href: `${REALM}person-1`,
            document: {
              data: {
                type: 'card',
                attributes: { firstName: 'Two' },
                meta: { adoptsFrom: PERSON },
              },
            },
          },
        ],
        {},
      );
      assert.deepEqual(
        lockedPaths(),
        ['Person/one.json', 'person-1', 'person-1.json'],
        'the card being minted and the card being patched are locked; an ' +
          'href is locked in both spellings because only the stored bytes ' +
          'say whether it named a card or a file',
      );
      assert.notOk(
        lockedPaths().includes('Person/bystander.json'),
        'a card the batch never names is not locked, so its writers are ' +
          'not excluded by this one',
      );
    });
    test('a create the client did not name locks nothing for itself', async function (assert) {
      // Its file is named after an id minted while staging, so no other
      // writer can be aimed at that path and there is nothing to exclude.
      let { core, lockedPaths } = stub();
      await commitBatch(
        core,
        [
          {
            op: 'create',
            document: {
              data: {
                type: 'card',
                attributes: { firstName: 'Anonymous' },
                meta: { adoptsFrom: PERSON },
              },
            },
          },
        ],
        {},
      );
      assert.deepEqual(
        lockedPaths(),
        [],
        'nothing is locked for a card whose path no other writer can know',
      );
    });
    test('a batch whose commit announces no durable boundary keeps its locks to the end', async function (assert) {
      // Where the locks end is the commit's to announce. This pins the
      // coordinator carrying whatever the commit decides rather than
      // announcing a boundary of its own: a commit that never says its bytes
      // are durable runs the section to its end holding the files.
      let s = stub({
        stored: {
          'person-1.json': cardFile({ firstName: 'Original' }, PERSON),
        },
      });
      let observed: string[] = [];
      let core: BatchCore = {
        ...s.core,
        async commitUnlocked(batch, options) {
          let committed = await s.core.commitUnlocked(batch, {
            ...options,
            // A commit that announces no boundary, so the section runs to its
            // end still holding the files.
            onDurable: undefined,
          });
          observed.push(`indexWait:held=${s.heldNow()}`);
          return committed;
        },
      };

      await commitBatch(core, [{ op: 'delete', href: `${REALM}person-1` }], {});

      assert.deepEqual(
        observed,
        ['indexWait:held=1'],
        'the files stay shut while the commit indexes',
      );
      assert.strictEqual(
        s.heldNow(),
        0,
        'and are open again once the batch returns',
      );
    });
    test('the lock ends where the write becomes durable, not where the batch does', async function (assert) {
      // The locks order writers of one file against each other, and by the
      // time the bytes are durable this batch's place in that order is
      // settled. What a commit does next is queue an index job and wait for a
      // worker to run it — seconds of it under load, and none of it needing
      // the files held. A section that spans it makes the Nth concurrent
      // writer of one card wait N index passes instead of one.
      let s = stub({
        stored: {
          'person-1.json': cardFile({ firstName: 'Original' }, PERSON),
        },
      });
      let observed: string[] = [];
      let core: BatchCore = {
        ...s.core,
        async commitUnlocked(batch, options) {
          observed.push(`staged:held=${s.heldNow()}`);
          let committed = await s.core.commitUnlocked(batch, options);
          // Stands in for the index wait, which is where a real commit is
          // when it has written the bytes and is waiting on a worker.
          observed.push(`indexWait:held=${s.heldNow()}`);
          return committed;
        },
      };

      await commitBatch(
        core,
        [
          {
            op: 'update',
            href: `${REALM}person-1`,
            document: {
              data: {
                type: 'card',
                attributes: { firstName: 'Changed' },
                meta: { adoptsFrom: PERSON },
              },
            },
          },
        ],
        {},
      );

      assert.deepEqual(
        observed,
        ['staged:held=1', 'indexWait:held=0'],
        'the files are held across the read-merge-write and open again ' +
          'while the write is indexed',
      );
      assert.deepEqual(
        s.lockSpan(),
        ['commit', 'release'],
        'and the section ends at the commit rather than being let go of ' +
          'early on its way in',
      );
      assert.strictEqual(
        s.readsOutsideLock(),
        0,
        'nothing the batch acts on is read with the files open to others',
      );
    });
    test('a named create stages the type and attributes its declaration names', async function (assert) {
      let definition: OperationDefinition = {
        base: 'create',
        deterministic: true,
        of: PERSON,
        params: {
          title: { kind: 'field', codeRef: STRING },
          buddy: { kind: 'link', codeRef: PERSON },
        },
        fill: {
          firstName: { $ref: 'params', key: 'title' } as any,
          friend: { $ref: 'params', key: 'buddy' } as any,
        },
      };
      let { core, commits } = stub({
        definitions: { Person: personDefinition() },
      });
      await commitBatch(
        core,
        [
          {
            op: 'create',
            lid: 'minted',
            definition,
            params: { title: 'Declared', buddy: `${REALM}person-1` },
          },
        ],
        {},
      );

      let { data } = JSON.parse(commits[0].writes['Person/minted.json']);
      assert.deepEqual(
        data.meta.adoptsFrom,
        PERSON,
        'the type comes from the declaration',
      );
      assert.strictEqual(
        data.attributes.firstName,
        'Declared',
        'a field-typed param becomes an attribute',
      );
      assert.strictEqual(
        data.relationships.friend.links.self,
        `${REALM}person-1`,
        'a link-typed param becomes a relationship',
      );
    });
    test('a named create fills a value from the realm configuration', async function (assert) {
      let definition: OperationDefinition = {
        base: 'create',
        deterministic: true,
        of: PERSON,
        fill: { firstName: { $ref: 'realmConfig', key: 'defaultName' } as any },
      };
      let { core, commits } = stub({
        definitions: { Person: personDefinition() },
        settings: { defaultName: 'Configured' },
      });

      await commitBatch(
        core,
        [{ op: 'create', lid: 'minted', definition }],
        {},
      );

      let { data } = JSON.parse(commits[0].writes['Person/minted.json']);
      assert.strictEqual(
        data.attributes.firstName,
        'Configured',
        'the marker resolved against the settings the realm supplied',
      );
    });

    test('the realm is asked for its settings only when the batch reads one', async function (assert) {
      // Reading them is a parse of the realm's config document, and most
      // batches name no setting. One that does not must not pay for it.
      let plain = stub({ definitions: { Person: personDefinition() } });
      await commitBatch(
        plain.core,
        [
          {
            op: 'create',
            lid: 'minted',
            document: {
              data: {
                type: 'card',
                attributes: { firstName: 'Plain' },
                meta: { adoptsFrom: PERSON },
              },
            },
          },
        ],
        {},
      );
      assert.deepEqual(
        plain.calls(),
        ['drain'],
        'a create from a document never asks for them',
      );

      // The other shape a create takes, and the one that reaches the template
      // resolver — a declaration whose fill names params rather than settings.
      let declared = stub({
        definitions: { Person: personDefinition() },
        settings: { defaultName: 'Configured' },
      });
      await commitBatch(
        declared.core,
        [
          {
            op: 'create',
            lid: 'minted',
            definition: {
              base: 'create',
              deterministic: true,
              of: PERSON,
              params: { title: { kind: 'field', codeRef: STRING } },
              fill: { firstName: { $ref: 'params', key: 'title' } as any },
            },
            params: { title: 'Declared' },
          },
        ],
        {},
      );
      assert.deepEqual(
        declared.calls(),
        ['drain'],
        'and neither does a declaration whose template names none',
      );
    });

    test('the settings a batch stages from describe the state its drain left', async function (assert) {
      // The drain waits for indexing already in flight — which may be a write
      // to the realm's own config card. Settings read before it would stage
      // values the realm has already replaced, from a different moment than
      // the files staged beside them.
      let definition: OperationDefinition = {
        base: 'create',
        deterministic: true,
        of: PERSON,
        fill: { firstName: { $ref: 'realmConfig', key: 'defaultName' } as any },
      };
      let { core, calls } = stub({
        definitions: { Person: personDefinition() },
        settings: { defaultName: 'Configured' },
      });

      await commitBatch(
        core,
        [{ op: 'create', lid: 'minted', definition }],
        {},
      );

      assert.deepEqual(
        calls(),
        ['drain', 'settings'],
        'the settings are read after the drain, not before it',
      );
    });

    test('a named create naming a setting the realm does not configure is refused', async function (assert) {
      let definition: OperationDefinition = {
        base: 'create',
        deterministic: true,
        of: PERSON,
        fill: { firstName: { $ref: 'realmConfig', key: 'defaultName' } as any },
      };
      let { core, commits } = stub({
        definitions: { Person: personDefinition() },
        settings: { somethingElse: 'x' },
      });

      // Refused rather than left out: a template that silently wrote nothing
      // where a setting belongs would store the absence as the value, and a
      // card missing a field reads as the author's choice.
      let failure = await refusal(core, [
        { op: 'create', lid: 'minted', definition },
      ]);
      assert.strictEqual(failure?.status, 400);
      assert.strictEqual(failure?.code, 'invalid-params');
      assert.deepEqual(commits, [], 'nothing was written');
    });

    test('a named create resolves the actor and the card it is anchored on', async function (assert) {
      let definition: OperationDefinition = {
        base: 'create',
        deterministic: true,
        of: PERSON,
        fill: {
          firstName: { $ref: 'instance', key: 'firstName' } as any,
          friend: { $ref: 'instance', key: 'id' } as any,
          author: { $ref: 'actor' } as any,
        },
      };
      let { core, commits } = stub({
        stored: { 'person-1.json': cardFile({ firstName: 'Anchor' }, PERSON) },
        definitions: { Person: personDefinition() },
      });
      await commitBatch(
        core,
        [
          {
            op: 'create',
            lid: 'derived',
            href: `${REALM}person-1`,
            definition,
          },
        ],
        { actor: '@tester:localhost' },
      );

      let { data } = JSON.parse(commits[0].writes['Person/derived.json']);
      assert.strictEqual(
        data.attributes.firstName,
        'Anchor',
        "a member of the anchoring card's stored document",
      );
      assert.strictEqual(
        data.relationships.friend.links.self,
        `${REALM}person-1`,
        'the anchoring card, in a field the type declares as a link',
      );
      assert.strictEqual(
        data.attributes.author,
        '@tester:localhost',
        'the actor the request was authenticated as',
      );
    });
    test('a named create with no target in scope cannot read one', async function (assert) {
      let definition: OperationDefinition = {
        base: 'create',
        deterministic: true,
        of: PERSON,
        fill: { firstName: { $ref: 'instance', key: 'firstName' } as any },
      };
      let { core, commits } = stub({
        definitions: { Person: personDefinition() },
      });
      let failed = await refusal(core, [
        { op: 'create', lid: 'orphan', definition },
      ]);
      assert.deepEqual(failed, {
        status: 400,
        code: 'invalid-params',
        entry: 0,
      });
      assert.strictEqual(commits.length, 0, 'nothing is committed');
    });
    test('a named create links to a card the same batch mints', async function (assert) {
      let definition: OperationDefinition = {
        base: 'create',
        deterministic: true,
        of: PERSON,
        params: { buddy: { kind: 'link', codeRef: PERSON } },
        fill: { friend: { $ref: 'params', key: 'buddy' } as any },
      };
      let { core, commits } = stub({
        definitions: { Person: personDefinition() },
      });
      await commitBatch(
        core,
        [
          {
            op: 'create',
            lid: 'target',
            document: {
              data: {
                type: 'card',
                attributes: { firstName: 'Target' },
                meta: { adoptsFrom: PERSON },
              },
            },
          },
          {
            op: 'create',
            lid: 'linker',
            definition,
            params: { buddy: { lid: 'target' } },
          },
        ],
        {},
      );

      let { data } = JSON.parse(commits[0].writes['Person/linker.json']);
      assert.strictEqual(
        data.relationships.friend.links.self,
        `${REALM}Person/target`,
        'a link param given a local id resolves to the URL that card will hold',
      );
    });
    test('a local id cannot name a file outside the type it creates', async function (assert) {
      let { core, commits } = stub();
      let create = (lid: string): BatchEntry[] => [
        {
          op: 'create',
          lid,
          document: {
            data: {
              type: 'card',
              attributes: { firstName: 'Escapee' },
              meta: { adoptsFrom: PERSON },
            },
          },
        },
      ];
      // Each of these resolves, through a URL, to a file the create does not
      // name: the first two walk out of the type's directory and land on the
      // realm's own config, the third spreads one card over a path nobody asked
      // for, and the last two are cut short by a query or a fragment so the
      // card's id and its file stop naming each other.
      for (let lid of ['../realm', '%2e%2e/realm', 'a/b', 'a?b', 'a#b']) {
        assert.deepEqual(
          await refusal(core, create(lid)),
          { status: 400, code: 'invalid-params', entry: 0 },
          `a local id of "${lid}" is refused`,
        );
      }
      assert.strictEqual(commits.length, 0, 'nothing is committed');

      await commitBatch(core, create('mango-1'), {});
      assert.deepEqual(
        Object.keys(commits[0].writes),
        ['Person/mango-1.json'],
        'an ordinary local id still names its own file under the type',
      );
    });
    test('a create does not commit over a card already stored at its destination', async function (assert) {
      let { core, commits } = stub({
        stored: {
          'Person/taken.json': cardFile({ firstName: 'Incumbent' }, PERSON),
        },
      });
      let failed = await refusal(core, [
        {
          op: 'create',
          lid: 'taken',
          document: {
            data: {
              type: 'card',
              attributes: { firstName: 'Usurper' },
              meta: { adoptsFrom: PERSON },
            },
          },
        },
      ]);
      assert.deepEqual(failed, {
        status: 409,
        code: 'invalid-params',
        entry: 0,
      });
      assert.strictEqual(commits.length, 0, 'nothing is committed');
    });
    test('a side-load already stored as its type is linked to, not rewritten', async function (assert) {
      let incumbent = cardFile({ firstName: 'Incumbent' }, PET);
      let { core, commits } = stub({
        stored: { 'Pet/side.json': incumbent },
      });
      await commitBatch(
        core,
        [
          {
            op: 'create',
            lid: 'owner',
            document: {
              data: {
                type: 'card',
                attributes: { firstName: 'Hassan' },
                relationships: {
                  friend: { data: { type: 'card', lid: 'side' } },
                },
                meta: { adoptsFrom: PERSON },
              },
              included: [
                {
                  type: 'card',
                  lid: 'side',
                  attributes: { firstName: 'Resent' },
                  meta: { adoptsFrom: PET },
                },
              ],
            },
          },
        ],
        {},
      );
      assert.deepEqual(
        Object.keys(commits[0].writes),
        ['Person/owner.json'],
        'only the card being created is written',
      );
      let staged = JSON.parse(commits[0].writes['Person/owner.json']);
      assert.strictEqual(
        staged.data.relationships.friend.links.self,
        `${REALM}Pet/side`,
        'and it links to the card already stored there',
      );
    });
    test('a side-load linked to its stored card cannot be removed by the same batch', async function (assert) {
      let { core, commits } = stub({
        stored: { 'Pet/side.json': cardFile({ firstName: 'Incumbent' }, PET) },
      });
      let failed = await refusal(core, [
        {
          op: 'create',
          lid: 'owner',
          document: {
            data: {
              type: 'card',
              attributes: { firstName: 'Hassan' },
              relationships: {
                friend: { data: { type: 'card', lid: 'side' } },
              },
              meta: { adoptsFrom: PERSON },
            },
            included: [
              {
                type: 'card',
                lid: 'side',
                attributes: { firstName: 'Resent' },
                meta: { adoptsFrom: PET },
              },
            ],
          },
        },
        { op: 'delete', href: `${REALM}Pet/side` },
      ]);
      assert.deepEqual(
        failed,
        { status: 400, code: 'invalid-params', entry: 0 },
        'the batch is refused rather than committing a link to nothing',
      );
      assert.strictEqual(commits.length, 0, 'nothing is committed');
    });
    test('what only a linked side-load reached is not written', async function (assert) {
      let { core, commits } = stub({
        stored: { 'Pet/side.json': cardFile({ firstName: 'Incumbent' }, PET) },
      });
      await commitBatch(
        core,
        [
          {
            op: 'create',
            lid: 'owner',
            document: {
              data: {
                type: 'card',
                attributes: { firstName: 'Hassan' },
                relationships: {
                  friend: { data: { type: 'card', lid: 'side' } },
                },
                meta: { adoptsFrom: PERSON },
              },
              included: [
                {
                  type: 'card',
                  lid: 'side',
                  attributes: { firstName: 'Resent' },
                  relationships: {
                    friend: { data: { type: 'card', lid: 'deep' } },
                  },
                  meta: { adoptsFrom: PET },
                },
                {
                  type: 'card',
                  lid: 'deep',
                  attributes: { firstName: 'Nested' },
                  meta: { adoptsFrom: PET },
                },
                {
                  type: 'card',
                  lid: 'loose',
                  attributes: { firstName: 'Unlinked' },
                  meta: { adoptsFrom: PET },
                },
              ],
            },
          },
        ],
        {},
      );
      assert.deepEqual(
        Object.keys(commits[0].writes).sort(),
        ['Person/owner.json', 'Pet/loose.json'],
        'the card only the linked side-load pointed at is left out, and a side-load nothing linked to is written as before',
      );
    });
    test('a card another entry links to is written even when a linked side-load also reached it', async function (assert) {
      let { core, commits } = stub({
        stored: { 'Pet/side.json': cardFile({ firstName: 'Incumbent' }, PET) },
      });
      await commitBatch(
        core,
        [
          {
            op: 'create',
            lid: 'owner',
            document: {
              data: {
                type: 'card',
                attributes: { firstName: 'Hassan' },
                relationships: {
                  friend: { data: { type: 'card', lid: 'side' } },
                },
                meta: { adoptsFrom: PERSON },
              },
              included: [
                {
                  type: 'card',
                  lid: 'side',
                  attributes: { firstName: 'Resent' },
                  relationships: {
                    friend: { data: { type: 'card', lid: 'deep' } },
                  },
                  meta: { adoptsFrom: PET },
                },
                {
                  type: 'card',
                  lid: 'deep',
                  attributes: { firstName: 'Nested' },
                  meta: { adoptsFrom: PET },
                },
              ],
            },
          },
          {
            op: 'create',
            lid: 'other',
            document: {
              data: {
                type: 'card',
                attributes: { firstName: 'Other' },
                relationships: {
                  friend: { data: { type: 'card', lid: 'deep' } },
                },
                meta: { adoptsFrom: PERSON },
              },
            },
          },
        ],
        {},
      );
      assert.deepEqual(Object.keys(commits[0].writes).sort(), [
        'Person/other.json',
        'Person/owner.json',
        'Pet/deep.json',
      ]);
    });
    test('a stored file that is not a card resource is not linked to in a side-load’s place', async function (assert) {
      let { core, commits } = stub({
        stored: {
          'Pet/side.json': JSON.stringify({
            data: { type: 'not-a-card', meta: { adoptsFrom: PET } },
          }),
        },
      });
      let failed = await refusal(core, [
        {
          op: 'create',
          lid: 'owner',
          document: {
            data: {
              type: 'card',
              attributes: { firstName: 'Hassan' },
              relationships: {
                friend: { data: { type: 'card', lid: 'side' } },
              },
              meta: { adoptsFrom: PERSON },
            },
            included: [
              {
                type: 'card',
                lid: 'side',
                attributes: { firstName: 'Resent' },
                meta: { adoptsFrom: PET },
              },
            ],
          },
        },
      ]);
      assert.deepEqual(failed, {
        status: 409,
        code: 'invalid-params',
        entry: 0,
      });
      assert.strictEqual(commits.length, 0, 'nothing is committed');
    });
    test('a side-load stored as another type refuses the batch and is named', async function (assert) {
      let { core, commits } = stub({
        stored: {
          'Pet/side.json': cardFile(
            { firstName: 'Incumbent' },
            { module: `${REALM}other-pet`, name: 'Pet' },
          ),
        },
      });
      let failure: unknown;
      try {
        await commitBatch(
          core,
          [
            {
              op: 'create',
              lid: 'owner',
              document: {
                data: {
                  type: 'card',
                  attributes: { firstName: 'Hassan' },
                  relationships: {
                    friend: { data: { type: 'card', lid: 'side' } },
                  },
                  meta: { adoptsFrom: PERSON },
                },
                included: [
                  {
                    type: 'card',
                    lid: 'side',
                    attributes: { firstName: 'Resent' },
                    meta: { adoptsFrom: PET },
                  },
                ],
              },
            },
          ],
          {},
        );
      } catch (err: unknown) {
        failure = err;
      }
      assert.true(isOperationFailure(failure), 'the batch is refused');
      let { error } = failure as OperationFailure;
      assert.strictEqual(error.status, 409);
      assert.deepEqual(
        error.meta,
        {
          entry: 0,
          included: {
            lid: 'side',
            id: `${REALM}Pet/side`,
            adoptsFrom: PET,
          },
        },
        'the refusal names the side-load as the card that collided',
      );
      assert.true(
        error.detail.includes('"side"'),
        `the message names the side-load: ${error.detail}`,
      );
      assert.false(
        error.detail.includes('owner'),
        `and not the card being created: ${error.detail}`,
      );
      assert.strictEqual(commits.length, 0, 'nothing is committed');
    });
    test('a create names its card by the local id on the resource', async function (assert) {
      let { core, commits } = stub();
      await commitBatch(
        core,
        [
          {
            op: 'create',
            document: {
              data: {
                type: 'card',
                lid: 'owner',
                attributes: { firstName: 'Hassan' },
                meta: { adoptsFrom: PERSON },
              },
            },
          },
          {
            op: 'create',
            lid: 'pet',
            document: {
              data: {
                type: 'card',
                attributes: { firstName: 'Mango' },
                relationships: {
                  friend: { data: { type: 'card', lid: 'owner' } },
                },
                meta: { adoptsFrom: PET },
              },
            },
          },
        ],
        {},
      );
      assert.deepEqual(
        Object.keys(commits[0].writes).sort(),
        ['Person/owner.json', 'Pet/pet.json'],
        'a local id carried on the resource names the file, as a POST body does',
      );
      let staged = JSON.parse(commits[0].writes['Pet/pet.json']);
      assert.strictEqual(
        staged.data.relationships.friend.links.self,
        `${REALM}Person/owner`,
        'and another entry can link to it',
      );
    });
    test('a malformed side-load is refused rather than reaching the serializer', async function (assert) {
      let { core, commits } = stub({
        stored: {
          'person-1.json': cardFile({ firstName: 'Original' }, PERSON),
        },
      });
      let create = (included: unknown): BatchEntry[] => [
        {
          op: 'create',
          lid: 'primary',
          document: {
            data: {
              type: 'card',
              attributes: { firstName: 'Primary' },
              meta: { adoptsFrom: PERSON },
            },
            included,
          } as never,
        },
      ];
      assert.deepEqual(
        await refusal(core, create({ lid: 'not-a-list' })),
        { status: 400, code: 'invalid-params', entry: 0 },
        "an `included` that is not a list is the caller's payload to fix",
      );
      assert.deepEqual(
        await refusal(core, create([{ lid: 'x', attributes: {} }])),
        { status: 400, code: 'invalid-params', entry: 0 },
        'and so is a side-load that is not a card resource',
      );
      assert.deepEqual(
        await refusal(core, [
          {
            op: 'update',
            href: `${REALM}person-1`,
            document: {
              data: {
                type: 'card',
                attributes: { firstName: 'Patched' },
                meta: { adoptsFrom: PERSON },
              },
              included: { lid: 'not-a-list' },
            } as never,
          },
        ]),
        { status: 400, code: 'invalid-params', entry: 0 },
        'an update holds its side-loads to the same shape',
      );
      assert.strictEqual(commits.length, 0, 'nothing is committed');
    });
    test('staging leaves the document it was handed alone', async function (assert) {
      let { core } = stub();
      let sideLoaded = {
        type: 'card' as const,
        lid: 'sidecar',
        attributes: { firstName: 'Sidecar' },
        meta: { adoptsFrom: PET },
      };
      let before = JSON.stringify(sideLoaded);
      await commitBatch(
        core,
        [
          {
            op: 'create',
            lid: 'primary',
            document: {
              data: {
                type: 'card',
                attributes: { firstName: 'Primary' },
                meta: { adoptsFrom: PERSON },
              },
              included: [sideLoaded],
            },
          },
        ],
        {},
      );
      assert.strictEqual(
        JSON.stringify(sideLoaded),
        before,
        'the side-loaded resource the caller owns is not rewritten in place',
      );
    });
    test('a named create needs every value its declaration asks for', async function (assert) {
      let definition: OperationDefinition = {
        base: 'create',
        deterministic: true,
        of: PERSON,
        params: { title: { kind: 'field', codeRef: STRING } },
        fill: { firstName: { $ref: 'params', key: 'title' } as never },
      };
      let { core, commits } = stub({
        definitions: { Person: personDefinition() },
      });
      assert.deepEqual(
        await refusal(core, [{ op: 'create', lid: 'missing', definition }]),
        { status: 400, code: 'invalid-params', entry: 0 },
        'a declared param with no value is refused, not left off the card',
      );
      assert.strictEqual(commits.length, 0, 'nothing is committed');
    });
    test('a local id inside a data array is refused rather than dropped', async function (assert) {
      let { core, commits } = stub();
      let failed = await refusal(core, [
        {
          op: 'create',
          lid: 'target',
          document: {
            data: {
              type: 'card',
              attributes: { firstName: 'Target' },
              meta: { adoptsFrom: PERSON },
            },
          },
        },
        {
          op: 'create',
          lid: 'linker',
          document: {
            data: {
              type: 'card',
              attributes: { firstName: 'Linker' },
              // No per-member key to record the link on, so serialization would
              // store the collection with the edge missing.
              relationships: {
                friend: { data: [{ type: 'card', lid: 'target' }] },
              },
              meta: { adoptsFrom: PERSON },
            } as never,
          },
        },
      ]);
      assert.deepEqual(failed, {
        status: 400,
        code: 'invalid-params',
        entry: 1,
      });
      assert.strictEqual(commits.length, 0, 'nothing is committed');
    });
    test('a member written under its own key still links', async function (assert) {
      let { core, commits } = stub();
      await commitBatch(
        core,
        [
          {
            op: 'create',
            lid: 'target',
            document: {
              data: {
                type: 'card',
                attributes: { firstName: 'Target' },
                meta: { adoptsFrom: PERSON },
              },
            },
          },
          {
            op: 'create',
            lid: 'linker',
            document: {
              data: {
                type: 'card',
                attributes: { firstName: 'Linker' },
                relationships: {
                  'friend.0': { data: { type: 'card', lid: 'target' } },
                },
                meta: { adoptsFrom: PERSON },
              },
            },
          },
        ],
        {},
      );
      let { data } = JSON.parse(commits[0].writes['Person/linker.json']);
      assert.strictEqual(
        data.relationships['friend.0'].links.self,
        `${REALM}Person/target`,
      );
    });
    test('bytes the realm will not store are refused before anything commits', async function (assert) {
      let { core, commits } = stub({ sizeLimit: 1000 });
      let failed = await refusal(core, [
        {
          op: 'create',
          lid: 'small',
          document: {
            data: {
              type: 'card',
              attributes: { firstName: 'Small' },
              meta: { adoptsFrom: PERSON },
            },
          },
        },
        {
          op: 'create',
          lid: 'huge',
          document: {
            data: {
              type: 'card',
              attributes: { firstName: 'H'.repeat(4000) },
              meta: { adoptsFrom: PERSON },
            },
          },
        },
      ]);
      assert.strictEqual(failed?.entry, 1, 'the oversized entry is named');
      assert.strictEqual(
        failed?.status,
        413,
        "the realm's own answer for an oversized payload, so the caller is " +
          'told to send less rather than to send again',
      );
      assert.strictEqual(failed?.code, 'payload-too-large');
      assert.strictEqual(
        commits.length,
        0,
        'the entry ahead of it is not written either — the size ceiling is ' +
          'reached while the realm is still untouched',
      );
    });
    test('an empty batch touches nothing at all', async function (assert) {
      let { core, commits, lockDepth, drainCount } = stub();
      assert.deepEqual(await commitBatch(core, [], {}), []);
      assert.strictEqual(commits.length, 0, 'no commit');
      assert.strictEqual(lockDepth(), 0, 'the write lock is never taken');
      assert.strictEqual(drainCount(), 0, 'indexing is not drained');
    });
    test('a batch drains in-flight indexing before it serializes anything', async function (assert) {
      let { core, drainCount } = stub();
      await commitBatch(
        core,
        [
          {
            op: 'create',
            lid: 'one',
            document: {
              data: {
                type: 'card',
                attributes: { firstName: 'One' },
                meta: { adoptsFrom: PERSON },
              },
            },
          },
        ],
        {},
      );
      assert.strictEqual(
        drainCount(),
        1,
        'a card is serialized against a definition the realm has finished ' +
          'indexing',
      );
    });
    test('a batch that does not wait for indexing does not drain it either', async function (assert) {
      let { core, commits, drainCount } = stub();
      await commitBatch(
        core,
        [
          {
            op: 'create',
            lid: 'one',
            document: {
              data: {
                type: 'card',
                attributes: { firstName: 'One' },
                meta: { adoptsFrom: PERSON },
              },
            },
          },
        ],
        { waitForIndex: false },
      );
      // The option decides both halves. A caller that will not wait for its
      // own indexing gains nothing by waiting for anyone else's, and paying
      // the drain per write is what would make a run of writes queue behind
      // each other.
      assert.strictEqual(
        drainCount(),
        0,
        'staging is not held behind indexing already in flight',
      );
      assert.false(
        commits[0].waitForIndex,
        'and the commit is still told not to wait for its own',
      );
    });
    // The file locks serialize the read-merge-write of the files a batch names.
    // The drain waits on other writers' indexing, which can take as long as a
    // module's whole fan-out; waited for under the locks, every other writer
    // of those files would wait it out too.
    test('a batch waits for in-flight indexing before it takes its write locks', async function (assert) {
      let s = stub();
      await commitBatch(s.core, [createOne()], {});
      assert.deepEqual(
        s.drainLockDepths(),
        [0],
        'the one wait happens with no lock held',
      );
      assert.strictEqual(s.locksTaken(), 1, 'and the locks are taken once');
      assert.strictEqual(s.commits.length, 1, 'and the batch commits');
    });
    test('a pass that registers while the locks are being taken sends the batch back to drain without them', async function (assert) {
      let s = stub({ passesRegisteringAtLock: 1 });
      await commitBatch(s.core, [createOne()], {});
      assert.deepEqual(
        s.drainLockDepths(),
        [0, 0],
        'the pass that slipped in is waited for outside the locks as well',
      );
      assert.strictEqual(
        s.locksTaken(),
        2,
        'the locks are handed back and taken again',
      );
      assert.strictEqual(s.commits.length, 1, 'and the batch commits once');
    });
    test('a batch whose locks keep meeting a new pass stops handing them back', async function (assert) {
      let s = stub({ passesRegisteringAtLock: Infinity });
      await commitBatch(s.core, [createOne()], {});
      assert.strictEqual(
        s.locksTaken(),
        MAX_DRAIN_BEFORE_LOCK_ATTEMPTS,
        'the locks are taken a bounded number of times',
      );
      assert.deepEqual(
        s.drainLockDepths(),
        [...new Array(MAX_DRAIN_BEFORE_LOCK_ATTEMPTS).fill(0), 1],
        'and on the last turn what is left is waited for under them, so ' +
          'staging still sees no pass the drain covers in flight',
      );
      assert.strictEqual(s.commits.length, 1, 'and the batch commits once');
    });
    test('a batch with nothing in flight takes its locks without waiting', async function (assert) {
      let s = stub({ indexingInFlight: false });
      await commitBatch(s.core, [createOne()], {});
      assert.strictEqual(s.drainCount(), 0, 'nothing is waited for');
      assert.strictEqual(s.locksTaken(), 1, 'and the locks are taken once');
    });
    // A caller reporting where its write's time went reads one timeline. The
    // stages the coordinator owns end where the commit's begin, and the commit
    // is several frames away — so what is under test is that they meet: the
    // commit is handed the same timeline, and what it does not name is still
    // accounted for rather than lost.
    test('the commit stamps its stages on the write timeline', async function (assert) {
      let { core } = stub();
      let timings = new RequestTimings();
      let reported: unknown;
      let reporting: BatchCore = {
        ...core,
        async commitUnlocked(batch, options) {
          reported = options?.stageCursor;
          options?.stageCursor?.mark('persist');
          return core.commitUnlocked(batch, options);
        },
      };
      await commitBatch(
        reporting,
        [
          {
            op: 'create',
            lid: 'one',
            document: {
              data: {
                type: 'card',
                attributes: { firstName: 'One' },
                meta: { adoptsFrom: PERSON },
              },
            },
          },
        ],
        { timings },
      );

      assert.ok(reported, 'the commit is handed somewhere to stamp its stages');
      let stages = timings.stages();
      // `commit` is reached twice — once for the file list assembled before
      // the realm is called, once for the residual after it answers — so it
      // takes its place at the first of the two and the realm's own stages
      // follow it.
      assert.deepEqual(
        Object.keys(stages),
        ['drain', 'lock', 'stage', 'commit', 'persist'],
        'and the timeline reads in the order the write passed through them',
      );
    });

    test('a commit that throws still reports the stages it reached', async function (assert) {
      let { core } = stub();
      let timings = new RequestTimings();
      let failing: BatchCore = {
        ...core,
        async commitUnlocked() {
          throw new Error('the realm could not carry the commit out');
        },
      };
      try {
        await commitBatch(
          failing,
          [
            {
              op: 'create',
              lid: 'one',
              document: {
                data: {
                  type: 'card',
                  attributes: { firstName: 'One' },
                  meta: { adoptsFrom: PERSON },
                },
              },
            },
          ],
          { timings },
        );
        assert.ok(false, 'the batch throws');
      } catch (err: unknown) {
        assert.strictEqual(
          (err as Error).message,
          'the realm could not carry the commit out',
        );
      }
      // The write someone is most likely trying to account for is the one that
      // failed, so a stage that was reached is reported whether or not the
      // work inside it finished.
      assert.deepEqual(
        Object.keys(timings.stages()),
        ['drain', 'lock', 'stage', 'commit'],
        'the stages up to and including the failed commit are attributed',
      );
    });

    test('an update rewrites a side-loaded card that is already stored', async function (assert) {
      let { core, commits } = stub({
        stored: {
          'person-1.json': cardFile({ firstName: 'Original' }, PERSON),
          'Pet/side.json': cardFile({ firstName: 'Stored' }, PET),
        },
      });
      await commitBatch(
        core,
        [
          {
            op: 'update',
            href: `${REALM}person-1`,
            document: {
              data: {
                type: 'card',
                attributes: { firstName: 'Patched' },
                meta: { adoptsFrom: PERSON },
              },
              included: [
                {
                  type: 'card',
                  lid: 'side',
                  attributes: { firstName: 'Rewritten' },
                  meta: { adoptsFrom: PET },
                },
              ],
            },
          },
        ],
        {},
      );
      assert.true(
        commits[0].writes['Pet/side.json'].includes('Rewritten'),
        'a side-load names a card the caller is rewriting, as it does on a PATCH',
      );
    });
    test('a template that keys into the actor names a member that does not exist', async function (assert) {
      // The caller is a user id. A stored marker carrying a key asks for a
      // member of it, and answering the id anyway would write the caller
      // under a name the declaration did not mean.
      let definition: OperationDefinition = {
        base: 'create',
        deterministic: true,
        of: PERSON,
        fill: { firstName: { $ref: 'actor', key: 'id' } as never },
      };
      let { core, commits } = stub({
        definitions: { Person: personDefinition() },
      });
      assert.deepEqual(
        await refusal(core, [{ op: 'create', lid: 'anon', definition }], {
          actor: '@tester:localhost',
        }),
        { status: 400, code: 'invalid-params', entry: 0 },
        'a keyed actor read is refused even when the caller is known',
      );
      assert.strictEqual(commits.length, 0, 'nothing is committed');
    });
    test('the caller cannot be written into a relationship, however it is spelled', async function (assert) {
      // Two routes into the same edge: the field's own type makes a link out
      // of a bare marker, and `card(…)` declares one whatever field it fills.
      // A user id names no card, so either would store an edge pointing at a
      // URL nothing is stored at.
      for (let [name, fill] of [
        ['a bare marker in a link field', { friend: { $ref: 'actor' } }],
        [
          'a marker wrapped in card()',
          { friend: { $ref: 'card', value: { $ref: 'actor' } } },
        ],
        [
          'a marker inside a link list',
          { friend: [{ $ref: 'card', value: { $ref: 'actor' } }] },
        ],
      ] as [string, Record<string, unknown>][]) {
        let definition: OperationDefinition = {
          base: 'create',
          deterministic: true,
          of: PERSON,
          fill: fill as never,
        };
        let { core, commits } = stub({
          definitions: { Person: personDefinition() },
        });
        assert.deepEqual(
          await refusal(core, [{ op: 'create', lid: 'anon', definition }], {
            actor: '@tester:localhost',
          }),
          { status: 400, code: 'invalid-params', entry: 0 },
          `refused: ${name}`,
        );
        assert.strictEqual(commits.length, 0, `nothing committed for ${name}`);
      }
    });
    test('a template that reads the actor needs one', async function (assert) {
      let definition: OperationDefinition = {
        base: 'create',
        deterministic: true,
        of: PERSON,
        fill: { firstName: { $ref: 'actor' } as never },
      };
      let { core, commits } = stub({
        definitions: { Person: personDefinition() },
      });
      assert.deepEqual(
        await refusal(core, [{ op: 'create', lid: 'anon', definition }]),
        { status: 400, code: 'invalid-params', entry: 0 },
        'an actor-less invocation does not write an empty author',
      );
      assert.strictEqual(commits.length, 0, 'nothing is committed');
    });
    test('an update carries the patch to apply', async function (assert) {
      let { core, commits } = stub({
        stored: {
          'person-1.json': cardFile({ firstName: 'Original' }, PERSON),
        },
      });
      assert.deepEqual(
        await refusal(core, [
          { op: 'update', href: `${REALM}person-1` } as never,
        ]),
        { status: 400, code: 'invalid-params', entry: 0 },
        'a document-less update is the payload to fix, not a crash',
      );
      assert.strictEqual(commits.length, 0, 'nothing is committed');
    });
    test('a patch merges relationship keys rather than replacing the map', async function (assert) {
      let stored = JSON.stringify(
        {
          data: {
            type: 'card',
            attributes: { firstName: 'Original' },
            relationships: {
              friend: { links: { self: `${REALM}a` } },
              pet: { links: { self: `${REALM}b` } },
            },
            meta: { adoptsFrom: PERSON },
          },
        },
        null,
        2,
      );
      let { core, commits } = stub({ stored: { 'person-1.json': stored } });
      await commitBatch(
        core,
        [
          {
            op: 'update',
            href: `${REALM}person-1`,
            document: {
              data: {
                type: 'card',
                relationships: { pet: { links: { self: `${REALM}c` } } },
                meta: { adoptsFrom: PERSON },
              },
            },
          },
        ],
        {},
      );
      let { data } = JSON.parse(commits[0].writes['person-1.json']);
      assert.strictEqual(
        data.relationships.friend.links.self,
        `${REALM}a`,
        'a relationship the patch does not name is kept',
      );
      assert.strictEqual(
        data.relationships.pet.links.self,
        `${REALM}c`,
        'and one it does name is replaced',
      );
    });
    test('a replaced array drops the field metadata of the members it removed', async function (assert) {
      let stored = JSON.stringify(
        {
          data: {
            type: 'card',
            attributes: { nicknames: ['a', 'b', 'c'] },
            meta: {
              adoptsFrom: PERSON,
              fields: {
                'nicknames.0': { adoptsFrom: PET },
                'nicknames.2': { adoptsFrom: PET },
              },
            },
          },
        },
        null,
        2,
      );
      let { core, commits } = stub({ stored: { 'person-1.json': stored } });
      await commitBatch(
        core,
        [
          {
            op: 'update',
            href: `${REALM}person-1`,
            document: {
              data: {
                type: 'card',
                attributes: { nicknames: ['z'] },
                meta: { adoptsFrom: PERSON },
              },
            },
          },
        ],
        {},
      );
      let { data } = JSON.parse(commits[0].writes['person-1.json']);
      assert.deepEqual(
        data.attributes.nicknames,
        ['z'],
        'the array is replaced',
      );
      assert.strictEqual(
        data.meta.fields,
        undefined,
        "the removed members' per-index metadata does not survive to be " +
          're-applied when the array grows again',
      );
    });
    // ==========================================================================
    // `appendContainsMany`
    //
    // Every case below compares the committed bytes to what the same change
    // would have produced had the file been loaded, changed and written back —
    // which is the property the whole behavior rests on. The description it
    // stages is what makes a large card affordable; the bytes have to be the
    // ones the general-purpose path would have written, or the two ways of
    // changing a card would not be interchangeable.
    // ==========================================================================
    test('an item is appended to the array the field is stored in', async function (assert) {
      let stored = eventLog([{ label: 'first' }]);
      let { core, commits } = stub({
        stored: { 'log-1.json': stored },
        definitions: {
          EventLog: eventLogDefinition(),
          LogEvent: logEventDefinition(),
        },
      });
      await commitBatch(
        core,
        [
          {
            op: 'appendContainsMany',
            href: `${REALM}log-1`,
            field: 'events',
            items: [{ label: 'second' }],
          },
        ],
        {},
      );
      assert.strictEqual(
        commits[0].writes['log-1.json'],
        loadModifyWrite(stored, (resource) => {
          resource.attributes.events.push({ label: 'second' });
        }),
        'the file holds what loading it, appending and writing it back would have',
      );
    });
    test('an item appended to an empty array opens it', async function (assert) {
      let stored = eventLog([]);
      let { core, commits } = stub({
        stored: { 'log-1.json': stored },
        definitions: {
          EventLog: eventLogDefinition(),
          LogEvent: logEventDefinition(),
        },
      });
      await commitBatch(
        core,
        [
          {
            op: 'appendContainsMany',
            href: `${REALM}log-1`,
            field: 'events',
            items: [{ label: 'first' }],
          },
        ],
        {},
      );
      assert.strictEqual(
        commits[0].writes['log-1.json'],
        loadModifyWrite(stored, (resource) => {
          resource.attributes.events.push({ label: 'first' });
        }),
        'an empty array is filled rather than extended, with no stray comma',
      );
    });
    test("an item's links become relationship keys under the item's index", async function (assert) {
      let stored = eventLog([{ label: 'first' }]);
      let { core, commits } = stub({
        stored: { 'log-1.json': stored },
        definitions: {
          EventLog: eventLogDefinition(),
          LogEvent: logEventDefinition(),
        },
      });
      await commitBatch(
        core,
        [
          {
            op: 'appendContainsMany',
            href: `${REALM}log-1`,
            field: 'events',
            items: [
              {
                label: 'second',
                author: `${REALM}Person/mango`,
                witnesses: [`${REALM}Person/van-gogh`],
              },
            ],
          },
        ],
        {},
      );
      assert.strictEqual(
        commits[0].writes['log-1.json'],
        loadModifyWrite(stored, (resource) => {
          resource.attributes.events.push({ label: 'second' });
          // Relative, the way the realm's own serializer records a link inside
          // the writing realm — so a realm that is cloned or served under
          // another host keeps linking within itself.
          resource.relationships = {
            'events.1.author': { links: { self: './Person/mango' } },
            'events.1.witnesses.0': { links: { self: './Person/van-gogh' } },
          };
        }),
        'a link leaves the array and is recorded under the flattened key',
      );
    });
    test('a link to a card the same batch creates resolves to its minted url', async function (assert) {
      let stored = eventLog([]);
      let { core, commits } = stub({
        stored: { 'log-1.json': stored },
        definitions: {
          EventLog: eventLogDefinition(),
          LogEvent: logEventDefinition(),
          Person: personDefinition(),
        },
      });
      await commitBatch(
        core,
        [
          {
            op: 'create',
            lid: 'mango',
            document: {
              data: {
                type: 'card',
                attributes: { firstName: 'Mango' },
                meta: { adoptsFrom: PERSON },
              },
            },
          },
          {
            op: 'appendContainsMany',
            href: `${REALM}log-1`,
            field: 'events',
            items: [{ label: 'first', author: { lid: 'mango' } }],
          },
        ],
        {},
      );
      assert.strictEqual(
        commits[0].writes['log-1.json'],
        loadModifyWrite(stored, (resource) => {
          resource.attributes.events.push({ label: 'first' });
          resource.relationships = {
            'events.0.author': { links: { self: './Person/mango' } },
          };
        }),
        'the local id resolves to the card the create mints, stored the way ' +
          'every other write in the batch stores a link',
      );
    });
    test('an item that is not a saved card or a local id is not a link', async function (assert) {
      let { core, commits } = stub({
        stored: { 'log-1.json': eventLog([]) },
        definitions: {
          EventLog: eventLogDefinition(),
          LogEvent: logEventDefinition(),
        },
      });
      let failed = await refusal(core, [
        {
          op: 'appendContainsMany',
          href: `${REALM}log-1`,
          field: 'events',
          items: [{ label: 'first', author: 42 }],
        },
      ]);
      assert.deepEqual(failed, {
        status: 400,
        code: 'invalid-params',
        entry: 0,
      });
      assert.strictEqual(commits.length, 0, 'nothing is committed');
    });
    test('an item names its own type when that is not the declared one', async function (assert) {
      let stored = eventLog([{ label: 'first' }]);
      let { core, commits } = stub({
        stored: { 'log-1.json': stored },
        definitions: {
          EventLog: eventLogDefinition(),
          LogEvent: logEventDefinition(),
          HotfixEvent: hotfixEventDefinition(),
        },
      });
      await commitBatch(
        core,
        [
          {
            op: 'appendContainsMany',
            href: `${REALM}log-1`,
            field: 'events',
            items: [
              {
                label: 'second',
                // Declared by the item's own type and not by the declared one,
                // so an append that split against the declared type would
                // refuse it.
                severity: 'high',
                meta: { adoptsFrom: HOTFIX_EVENT },
              },
            ],
          },
        ],
        {},
      );
      assert.strictEqual(
        commits[0].writes['log-1.json'],
        loadModifyWrite(stored, (resource) => {
          resource.attributes.events.push({
            label: 'second',
            severity: 'high',
          });
          resource.meta.fields = { events: [{}, { adoptsFrom: HOTFIX_EVENT }] };
        }),
        'the item is split against its own type, and the sidecar reaches it — ' +
          'standing in for the item ahead of it that had no type of its own',
      );
    });
    test('an item cannot name a type the realm has no definition for', async function (assert) {
      let { core, commits } = stub({
        stored: { 'log-1.json': eventLog([]) },
        definitions: {
          EventLog: eventLogDefinition(),
          LogEvent: logEventDefinition(),
        },
      });
      let failed = await refusal(core, [
        {
          op: 'appendContainsMany',
          href: `${REALM}log-1`,
          field: 'events',
          items: [{ label: 'first', meta: { adoptsFrom: HOTFIX_EVENT } }],
        },
      ]);
      assert.deepEqual(failed, {
        status: 400,
        code: 'invalid-params',
        entry: 0,
      });
      assert.strictEqual(commits.length, 0, 'nothing is committed');
    });
    test('a link collection an author emptied is stored as one', async function (assert) {
      let stored = eventLog([]);
      let { core, commits } = stub({
        stored: { 'log-1.json': stored },
        definitions: {
          EventLog: eventLogDefinition(),
          LogEvent: logEventDefinition(),
        },
      });
      await commitBatch(
        core,
        [
          {
            op: 'appendContainsMany',
            href: `${REALM}log-1`,
            field: 'events',
            items: [{ label: 'first', author: null, witnesses: [] }],
          },
        ],
        {},
      );
      assert.strictEqual(
        commits[0].writes['log-1.json'],
        loadModifyWrite(stored, (resource) => {
          resource.attributes.events.push({ label: 'first' });
          resource.relationships = {
            'events.0.author': { links: { self: null } },
            'events.0.witnesses': { links: { self: null } },
          };
        }),
        'an emptied link and an emptied collection are both recorded, so the ' +
          'item reads back as emptied rather than as never set',
      );
    });
    test("an item's meta carries its type and nothing an append would drop", async function (assert) {
      let { core, commits } = stub({
        stored: { 'log-1.json': eventLog([]) },
        definitions: {
          EventLog: eventLogDefinition(),
          LogEvent: logEventDefinition(),
          HotfixEvent: hotfixEventDefinition(),
        },
      });
      let failed = await refusal(core, [
        {
          op: 'appendContainsMany',
          href: `${REALM}log-1`,
          field: 'events',
          items: [
            {
              label: 'first',
              meta: {
                adoptsFrom: HOTFIX_EVENT,
                // A nested value's own type, which the sidecar entry an append
                // writes has no room for.
                fields: { detail: { adoptsFrom: HOTFIX_EVENT } },
              },
            },
          ],
        },
      ]);
      assert.deepEqual(failed, {
        status: 400,
        code: 'invalid-params',
        entry: 0,
      });
      assert.strictEqual(commits.length, 0, 'nothing is committed');
    });
    test('a sidecar that describes more items than the field holds is refused', async function (assert) {
      // Positional, so one longer than the array names items that are not there
      // — and an entry appended after it would land at an index no item occupies.
      let stored = eventLog([{ label: 'first' }], undefined, {
        events: [{}, {}, {}],
      });
      let { core, commits } = stub({
        stored: { 'log-1.json': stored },
        definitions: {
          EventLog: eventLogDefinition(),
          LogEvent: logEventDefinition(),
          HotfixEvent: hotfixEventDefinition(),
        },
      });
      let failed = await refusal(core, [
        {
          op: 'appendContainsMany',
          href: `${REALM}log-1`,
          field: 'events',
          items: [{ label: 'second', meta: { adoptsFrom: HOTFIX_EVENT } }],
        },
      ]);
      assert.deepEqual(failed, {
        status: 500,
        code: 'internal-error',
        entry: 0,
      });
      assert.strictEqual(commits.length, 0, 'nothing is committed');
    });
    test('two fields are appended to in one entry', async function (assert) {
      let stored = eventLog([{ label: 'first' }], undefined, undefined, ['a']);
      let { core, commits } = stub({
        stored: { 'log-1.json': stored },
        definitions: {
          EventLog: eventLogDefinition(),
          LogEvent: logEventDefinition(),
        },
      });
      await commitBatch(
        core,
        [
          {
            op: 'appendContainsMany',
            href: `${REALM}log-1`,
            fields: { events: [{ label: 'second' }], notes: ['b'] },
          },
        ],
        {},
      );
      assert.strictEqual(
        commits[0].writes['log-1.json'],
        loadModifyWrite(stored, (resource) => {
          resource.attributes.events.push({ label: 'second' });
          resource.attributes.notes.push('b');
        }),
        'both arrays grow, from one pass over the file',
      );
    });
    test('a field that holds one value is not a field an append adds to', async function (assert) {
      let { core, commits } = stub({
        stored: { 'log-1.json': eventLog([]) },
        definitions: {
          EventLog: eventLogDefinition(),
          LogEvent: logEventDefinition(),
        },
      });
      let failed = await refusal(core, [
        {
          op: 'appendContainsMany',
          href: `${REALM}log-1`,
          field: 'title',
          items: ['x'],
        },
      ]);
      assert.deepEqual(failed, {
        status: 400,
        code: 'invalid-params',
        entry: 0,
      });
      assert.strictEqual(commits.length, 0, 'nothing is committed');
    });
    test('a field the type does not have is refused', async function (assert) {
      let { core } = stub({
        stored: { 'log-1.json': eventLog([]) },
        definitions: {
          EventLog: eventLogDefinition(),
          LogEvent: logEventDefinition(),
        },
      });
      let failed = await refusal(core, [
        {
          op: 'appendContainsMany',
          href: `${REALM}log-1`,
          field: 'nope',
          items: ['x'],
        },
      ]);
      assert.deepEqual(failed, {
        status: 400,
        code: 'invalid-params',
        entry: 0,
      });
    });
    test("a member the item's type does not declare is refused rather than stored", async function (assert) {
      let { core } = stub({
        stored: { 'log-1.json': eventLog([]) },
        definitions: {
          EventLog: eventLogDefinition(),
          LogEvent: logEventDefinition(),
        },
      });
      let failed = await refusal(core, [
        {
          op: 'appendContainsMany',
          href: `${REALM}log-1`,
          field: 'events',
          items: [{ label: 'first', severity: 'high' }],
        },
      ]);
      assert.deepEqual(failed, {
        status: 400,
        code: 'invalid-params',
        entry: 0,
      });
    });
    test('an append names the items to append', async function (assert) {
      let { core } = stub({
        stored: { 'log-1.json': eventLog([]) },
        definitions: {
          EventLog: eventLogDefinition(),
          LogEvent: logEventDefinition(),
        },
      });
      let failed = await refusal(core, [
        {
          op: 'appendContainsMany',
          href: `${REALM}log-1`,
          field: 'events',
          items: [],
        },
      ]);
      assert.deepEqual(failed, {
        status: 400,
        code: 'invalid-params',
        entry: 0,
      });
    });
    test('an append has nothing to add to when the card is not there', async function (assert) {
      let { core } = stub({
        definitions: {
          EventLog: eventLogDefinition(),
          LogEvent: logEventDefinition(),
        },
      });
      let failed = await refusal(core, [
        {
          op: 'appendContainsMany',
          href: `${REALM}log-1`,
          field: 'events',
          items: [{ label: 'first' }],
        },
      ]);
      assert.deepEqual(failed, {
        status: 404,
        code: 'target-not-found',
        entry: 0,
      });
    });
    test('a stored file an append cannot read is the realm to answer for', async function (assert) {
      let { core, commits } = stub({
        stored: { 'log-1.json': '{"data": {"attributes": {"events": [1, 2' },
        definitions: {
          EventLog: eventLogDefinition(),
          LogEvent: logEventDefinition(),
        },
      });
      let failed = await refusal(core, [
        {
          op: 'appendContainsMany',
          href: `${REALM}log-1`,
          field: 'events',
          items: [{ label: 'first' }],
        },
      ]);
      assert.deepEqual(failed, {
        status: 500,
        code: 'internal-error',
        entry: 0,
      });
      assert.strictEqual(commits.length, 0, 'nothing is written');
    });
    test('two appends to one card compose, and the file is written once', async function (assert) {
      let stored = eventLog([{ label: 'first' }]);
      let { core, commits } = stub({
        stored: { 'log-1.json': stored },
        definitions: {
          EventLog: eventLogDefinition(),
          LogEvent: logEventDefinition(),
        },
      });
      await commitBatch(
        core,
        [
          {
            op: 'appendContainsMany',
            href: `${REALM}log-1`,
            field: 'events',
            items: [{ label: 'second' }],
          },
          {
            op: 'appendContainsMany',
            href: `${REALM}log-1`,
            field: 'events',
            items: [{ label: 'third', author: `${REALM}Person/mango` }],
          },
        ],
        {},
      );
      assert.strictEqual(
        Object.keys(commits[0].writes).length,
        1,
        'one file, written once',
      );
      assert.strictEqual(
        commits[0].writes['log-1.json'],
        loadModifyWrite(stored, (resource) => {
          resource.attributes.events.push(
            { label: 'second' },
            { label: 'third' },
          );
          resource.relationships = {
            'events.2.author': { links: { self: './Person/mango' } },
          };
        }),
        'the second entry appends after the first rather than instead of it, ' +
          'and indexes its links against the composed array',
      );
    });
    test('a patch cannot merge over a card an append staged without reading', async function (assert) {
      let { core, commits } = stub({
        stored: { 'log-1.json': eventLog([]) },
        definitions: {
          EventLog: eventLogDefinition(),
          LogEvent: logEventDefinition(),
        },
      });
      let failed = await refusal(core, [
        {
          op: 'appendContainsMany',
          href: `${REALM}log-1`,
          field: 'events',
          items: [{ label: 'first' }],
        },
        {
          op: 'update',
          href: `${REALM}log-1`,
          document: {
            data: {
              type: 'card',
              attributes: { title: 'Renamed' },
              meta: { adoptsFrom: EVENT_LOG },
            },
          },
        },
      ]);
      assert.deepEqual(failed, {
        status: 400,
        code: 'invalid-params',
        entry: 1,
      });
      assert.strictEqual(commits.length, 0, 'nothing is committed');
    });
    test('an append composes over a patch staged earlier in the batch', async function (assert) {
      let { core, commits } = stub({
        stored: { 'log-1.json': eventLog([]) },
        definitions: {
          EventLog: eventLogDefinition(),
          LogEvent: logEventDefinition(),
        },
        serialize: (doc: any) => doc,
      });
      await commitBatch(
        core,
        [
          {
            op: 'update',
            href: `${REALM}log-1`,
            document: {
              data: {
                type: 'card',
                attributes: { title: 'Renamed' },
                meta: { adoptsFrom: EVENT_LOG },
              },
            },
          },
          {
            op: 'appendContainsMany',
            href: `${REALM}log-1`,
            field: 'events',
            items: [{ label: 'first' }],
          },
        ],
        {},
      );
      let { data } = JSON.parse(commits[0].writes['log-1.json']);
      assert.strictEqual(
        data.attributes.title,
        'Renamed',
        "the patch's change survives",
      );
      assert.deepEqual(
        data.attributes.events,
        [{ label: 'first' }],
        'and the append lands on top of it',
      );
    });
    test('an append has no base version to be computed on top of', async function (assert) {
      let { core } = stub({
        stored: { 'log-1.json': eventLog([]) },
        definitions: {
          EventLog: eventLogDefinition(),
          LogEvent: logEventDefinition(),
        },
      });
      let failed = await refusal(core, [
        {
          op: 'appendContainsMany',
          href: `${REALM}log-1`,
          field: 'events',
          items: [{ label: 'first' }],
          baseVersion: 'abc',
        },
      ]);
      assert.deepEqual(failed, {
        status: 400,
        code: 'invalid-params',
        entry: 0,
      });
    });
    test('a failing sibling leaves an append with nothing committed', async function (assert) {
      let { core, commits } = stub({
        stored: { 'log-1.json': eventLog([]) },
        definitions: {
          EventLog: eventLogDefinition(),
          LogEvent: logEventDefinition(),
        },
      });
      let failed = await refusal(core, [
        {
          op: 'appendContainsMany',
          href: `${REALM}log-1`,
          field: 'events',
          items: [{ label: 'first' }],
        },
        { op: 'delete', href: `${REALM}not-there` },
      ]);
      assert.deepEqual(failed, {
        status: 404,
        code: 'target-not-found',
        entry: 1,
      });
      assert.strictEqual(commits.length, 0, 'the append does not land either');
    });
    test('an append reports the version the commit wrote', async function (assert) {
      let { core } = stub({
        stored: { 'log-1.json': eventLog([]) },
        definitions: {
          EventLog: eventLogDefinition(),
          LogEvent: logEventDefinition(),
        },
      });
      let results = await commitBatch(
        core,
        [
          {
            op: 'appendContainsMany',
            href: `${REALM}log-1`,
            field: 'events',
            items: [{ label: 'first' }],
          },
        ],
        {},
      );
      assert.strictEqual(
        results[0]?.id,
        `${REALM}log-1`,
        'the target is reported',
      );
      assert.ok(
        results[0]?.meta.version,
        'with the version the file holds once the commit lands',
      );
      assert.strictEqual(
        results[0]?.meta.baseMatched,
        undefined,
        'and no base match, since an append names no base',
      );
    });
    // ==========================================================================
    // A *declared* `appendContainsMany`
    //
    // The cases above name the field and send the item on the wire. A
    // declaration instead carries the item as a template, the same shape a
    // `create`'s `fill` does, and an invocation supplies only the values that
    // template reads. What gets appended is therefore the declaration's to
    // say, and the wire members an ad-hoc append is read from are not read
    // for one at all.
    // ==========================================================================
    function declaredAppend(
      items: Record<string, unknown>,
      params?: Record<string, unknown>,
    ): OperationDefinition {
      return {
        base: 'appendContainsMany',
        deterministic: true,
        of: EVENT_LOG,
        ...(params ? { params } : {}),
        items,
      } as OperationDefinition;
    }

    function logStub(stored: string) {
      return stub({
        stored: { 'log-1.json': stored },
        definitions: {
          EventLog: eventLogDefinition(),
          LogEvent: logEventDefinition(),
        },
      });
    }

    test('a declared append writes the item its declaration describes', async function (assert) {
      let stored = eventLog([{ label: 'first' }]);
      let { core, commits } = logStub(stored);
      await commitBatch(
        core,
        [
          {
            op: 'appendContainsMany',
            href: `${REALM}log-1`,
            definition: declaredAppend(
              { events: { label: { $ref: 'params', key: 'summary' } } },
              { summary: { kind: 'field', codeRef: STRING } },
            ),
            params: { summary: 'second' },
          },
        ],
        {},
      );
      assert.strictEqual(
        commits[0].writes['log-1.json'],
        loadModifyWrite(stored, (resource) => {
          resource.attributes.events.push({ label: 'second' });
        }),
        'the field and the item come from the declaration, and the param ' +
          'fills the one member that reads it',
      );
    });

    test('a declared append stamps the caller rather than trusting the payload', async function (assert) {
      // The point of resolving the item here rather than sending it: who
      // appended a line is the realm's to say, and a caller cannot spell it.
      let stored = eventLog([]);
      let { core, commits } = logStub(stored);
      await commitBatch(
        core,
        [
          {
            op: 'appendContainsMany',
            href: `${REALM}log-1`,
            definition: declaredAppend({
              events: { label: { $ref: 'actor' } },
            }),
          },
        ],
        { actor: '@tester:localhost' },
      );
      assert.strictEqual(
        commits[0].writes['log-1.json'],
        loadModifyWrite(stored, (resource) => {
          resource.attributes.events.push({ label: '@tester:localhost' });
        }),
        'the caller the realm authenticated is what landed in the item',
      );
    });

    test('a declared append fills an item from the realm configuration', async function (assert) {
      let stored = eventLog([]);
      let { core, commits } = stub({
        stored: { 'log-1.json': stored },
        definitions: {
          EventLog: eventLogDefinition(),
          LogEvent: logEventDefinition(),
        },
        settings: { defaultName: 'Configured' },
      });
      await commitBatch(
        core,
        [
          {
            op: 'appendContainsMany',
            href: `${REALM}log-1`,
            definition: declaredAppend({
              events: { label: { $ref: 'realmConfig', key: 'defaultName' } },
            }),
          },
        ],
        {},
      );
      assert.strictEqual(
        commits[0].writes['log-1.json'],
        loadModifyWrite(stored, (resource) => {
          resource.attributes.events.push({ label: 'Configured' });
        }),
        'the marker resolved against the settings the realm supplied',
      );
    });

    test('a declared append appends to every field its declaration names', async function (assert) {
      // One item per field, because a declaration describes one thing to
      // append — not a list to be spread across them.
      let stored = eventLog([{ label: 'first' }], undefined, undefined, [
        'kept',
      ]);
      let { core, commits } = logStub(stored);
      await commitBatch(
        core,
        [
          {
            op: 'appendContainsMany',
            href: `${REALM}log-1`,
            definition: declaredAppend({
              events: { label: 'second' },
              notes: 'noted',
            }),
          },
        ],
        {},
      );
      assert.strictEqual(
        commits[0].writes['log-1.json'],
        loadModifyWrite(stored, (resource) => {
          resource.attributes.events.push({ label: 'second' });
          resource.attributes.notes.push('noted');
        }),
        'both arrays grew by exactly the one item declared for each',
      );
    });

    test('a declared append requires every param its declaration names', async function (assert) {
      let { core, commits } = logStub(eventLog([]));
      let failed = await refusal(core, [
        {
          op: 'appendContainsMany',
          href: `${REALM}log-1`,
          definition: declaredAppend(
            { events: { label: { $ref: 'params', key: 'summary' } } },
            { summary: { kind: 'field', codeRef: STRING } },
          ),
        },
      ]);
      assert.deepEqual(failed, {
        status: 400,
        code: 'invalid-params',
        entry: 0,
      });
      assert.strictEqual(commits.length, 0, 'nothing is committed');
    });

    test('a declared append that resolves to no item is refused', async function (assert) {
      // An empty declaration would otherwise commit a rewrite of the file
      // that changed nothing, which is a write the caller did not ask for.
      let { core, commits } = logStub(eventLog([]));
      let failed = await refusal(core, [
        {
          op: 'appendContainsMany',
          href: `${REALM}log-1`,
          definition: declaredAppend({}),
        },
      ]);
      assert.deepEqual(failed, {
        status: 400,
        code: 'invalid-params',
        entry: 0,
      });
      assert.strictEqual(commits.length, 0, 'nothing is committed');
    });

    test('a declared append keeps a param named for a wire member', async function (assert) {
      // `field`, `items` and `fields` are the members an *ad-hoc* append is
      // read from, so they are subtracted from its params. Nothing reserves
      // those names against an author, and a declared append never reads the
      // wire members — so subtracting them for one would make a declaration
      // that happens to name a param `field` refused on every invocation,
      // having lowered and indexed without a finding.
      let entry: EnvelopeEntry = {
        op: 'invoke',
        position: 0,
        name: 'note',
        href: `${REALM}log-1`,
        data: { field: 'audit', items: 'listed', fields: 'named' },
      };
      let declared = batchEntryFor(
        entry,
        declaredAppend(
          { notes: { $ref: 'params', key: 'field' } },
          { field: { kind: 'field', codeRef: STRING } },
        ),
      );
      assert.deepEqual(
        declared.params,
        { field: 'audit', items: 'listed', fields: 'named' },
        'a declared append is handed the payload the endpoint checked',
      );

      let adHoc = batchEntryFor(entry, {
        base: 'appendContainsMany',
        deterministic: true,
      } as OperationDefinition);
      assert.deepEqual(
        adHoc.params,
        {},
        'while an ad-hoc one still reads those members for itself',
      );
    });

    test('a create with nothing to create is refused', async function (assert) {
      let { core, commits } = stub();
      let failed = await refusal(core, [{ op: 'create', lid: 'empty' }]);
      assert.deepEqual(failed, {
        status: 400,
        code: 'invalid-params',
        entry: 0,
      });
      assert.strictEqual(commits.length, 0, 'nothing is committed');
    });

    // A caller's precondition is only binding where it runs. Evaluated before
    // `commitBatch`, a check can pass and the request then queue behind
    // another writer's whole write, so it holds only while the realm is
    // uncontended — which inverts what a conditional write is for. These pin
    // the placement rather than the outcome: a response asserts the same
    // status and body whether the check ran inside the lock, outside it, or
    // not at all, so no endpoint test can tell the three apart.
    test('a precondition runs inside the lock, after the drain, before anything is staged', async function (assert) {
      let s = stub({
        stored: {
          'person-1.json': cardFile({ firstName: 'Original' }, PERSON),
        },
      });
      let observed:
        | { lockDepth: number; drains: number; sourceReads: number }
        | undefined;
      await commitBatch(
        s.core,
        [
          {
            op: 'update',
            href: `${REALM}person-1`,
            document: {
              data: {
                type: 'card',
                attributes: { firstName: 'Updated' },
                meta: { adoptsFrom: PERSON },
              },
            },
          },
        ],
        {
          precondition: async () => {
            observed = {
              lockDepth: s.lockDepth(),
              drains: s.drainCount(),
              sourceReads: s.sourceReads(),
            };
          },
        },
      );

      assert.ok(observed, 'the precondition was called');
      assert.strictEqual(
        observed?.lockDepth,
        1,
        "with the batch's file locks held, so what it reads cannot move under it",
      );
      assert.strictEqual(
        observed?.drains,
        1,
        'after the drain, so the index it reads is current with the bytes',
      );
      // Not `commits.length`: everything between the hook and the commit —
      // the pre-state read, each entry's staging, the compose — leaves that at
      // zero, so a hook that had slipped past staging would still satisfy it.
      // A source read is the first thing staging does.
      assert.strictEqual(
        observed?.sourceReads,
        0,
        'and before anything had been read to stage from',
      );
      assert.strictEqual(s.commits.length, 1, 'the write then proceeds');
    });

    test('a removal runs its precondition inside the lock too', async function (assert) {
      // A removal stages nothing, so it takes neither the drain nor a staging
      // read — which leaves the lock as the only thing its precondition can
      // rest on, and the only thing a test can check it against.
      let s = stub({
        stored: {
          'person-1.json': cardFile({ firstName: 'Original' }, PERSON),
        },
      });
      let observed: { lockDepth: number; commits: number } | undefined;
      await commitBatch(s.core, [{ op: 'delete', href: `${REALM}person-1` }], {
        precondition: async () => {
          observed = { lockDepth: s.lockDepth(), commits: s.commits.length };
        },
      });

      assert.strictEqual(
        observed?.lockDepth,
        1,
        'the removal held the write lock when its precondition ran',
      );
      // A removal reads nothing to stage from, so the commit count is the only
      // thing that places it ahead of the removal itself. Without this the
      // test is satisfied by a hook anywhere inside the lock, including after
      // the file is gone.
      assert.strictEqual(
        observed?.commits,
        0,
        'and before the removal was committed',
      );
      assert.strictEqual(s.commits.length, 1, 'and the removal then proceeds');
    });

    test('a precondition that refuses writes nothing and commits nothing', async function (assert) {
      let { core, commits } = stub({
        stored: {
          'person-1.json': cardFile({ firstName: 'Original' }, PERSON),
        },
      });
      let failure = await commitBatch(
        core,
        [
          {
            op: 'update',
            href: `${REALM}person-1`,
            document: {
              data: {
                type: 'card',
                attributes: { firstName: 'Updated' },
                meta: { adoptsFrom: PERSON },
              },
            },
          },
        ],
        {
          precondition: async () => {
            throw new OperationFailure({
              id: `${REALM}person-1`,
              status: 412,
              code: 'version-conflict',
              title: 'Precondition Failed',
              detail: 'the card is not the one the caller saw',
            });
          },
        },
      ).then(
        () => undefined,
        (err: unknown) => (isOperationFailure(err) ? err.error : err),
      );

      assert.deepEqual(
        failure,
        {
          id: `${REALM}person-1`,
          status: 412,
          code: 'version-conflict',
          title: 'Precondition Failed',
          detail: 'the card is not the one the caller saw',
        },
        "the caller's own refusal is what the batch fails with, status included",
      );
      assert.strictEqual(commits.length, 0, 'and nothing is committed');
    });
  });

  // A create that names the path its card is stored at, in place of
  // `<directory>/<type directory>/<id>.json`.
  module('creation paths', function () {
    function person(firstName: string) {
      return {
        type: 'card' as const,
        attributes: { firstName },
        meta: { adoptsFrom: PERSON },
      };
    }

    test('a create lands at its creation path, and a later entry links to it by its local id', async function (assert) {
      let { core, commits } = stub();
      let results = await commitBatch(
        core,
        [
          {
            op: 'create',
            lid: 'author',
            creationPath: 'blog/my-first-post',
            document: { data: person('Hassan') },
          },
          {
            op: 'create',
            lid: 'pet',
            document: {
              data: {
                type: 'card',
                attributes: { firstName: 'Mango' },
                relationships: {
                  friend: { data: { type: 'card', lid: 'author' } },
                },
                meta: { adoptsFrom: PET },
              },
            },
          },
        ],
        {},
      );

      assert.deepEqual(
        Object.keys(commits[0].writes).sort(),
        ['Pet/pet.json', 'blog/my-first-post.json'],
        'the card is stored at its creation path, with no type directory',
      );
      assert.strictEqual(
        results[0]?.id,
        `${REALM}blog/my-first-post`,
        'and the path is its id',
      );
      let pet = JSON.parse(commits[0].writes['Pet/pet.json']);
      assert.strictEqual(
        pet.data.relationships.friend.links.self,
        `${REALM}blog/my-first-post`,
        'the link by local id resolves to the creation path',
      );
    });

    test('a create at a taken path is refused, and nothing in the batch lands', async function (assert) {
      let { core, commits } = stub({
        stored: { 'blog/taken.json': cardFile({ firstName: 'Stored' }, PET) },
      });
      let failed = await refusal(core, [
        {
          op: 'create',
          lid: 'other',
          document: { data: person('Lands nowhere') },
        },
        {
          op: 'create',
          creationPath: 'blog/taken',
          document: { data: person('Usurper') },
        },
      ]);
      assert.deepEqual(failed, {
        status: 409,
        code: 'invalid-params',
        entry: 1,
      });
      assert.strictEqual(commits.length, 0, 'nothing is committed');
    });

    test('two creates at one path are refused, and nothing in the batch lands', async function (assert) {
      let cases: [string, BatchEntry[]][] = [
        [
          'two creates naming one creation path',
          [
            {
              op: 'create',
              creationPath: 'blog/post',
              document: { data: person('First') },
            },
            {
              op: 'create',
              creationPath: 'blog/post',
              document: { data: person('Second') },
            },
          ],
        ],
        [
          'a creation path where another entry’s local id lands',
          [
            { op: 'create', lid: 'abc', document: { data: person('First') } },
            {
              op: 'create',
              creationPath: 'Person/abc',
              document: { data: person('Second') },
            },
          ],
        ],
      ];
      for (let [label, entries] of cases) {
        let { core, commits } = stub();
        let failed = await refusal(core, entries);
        assert.deepEqual(
          failed,
          { status: 409, code: 'invalid-params', entry: 1 },
          `${label} is refused at the later entry`,
        );
        assert.strictEqual(commits.length, 0, `${label} lands nothing`);
      }
    });

    test('a create stored beneath a file another entry writes is refused, in either order, and nothing in the batch lands', async function (assert) {
      let file: BatchEntry = {
        op: 'create',
        creationPath: 'notes',
        document: { data: person('A file') },
      };
      let beneath: BatchEntry = {
        op: 'create',
        creationPath: 'notes.json/today',
        document: { data: person('Beneath it') },
      };
      let cases: [string, BatchEntry[]][] = [
        ['the file first', [file, beneath]],
        ['the file beneath it first', [beneath, file]],
        [
          'beneath the file another entry’s local id lands at',
          [
            { op: 'create', lid: 'abc', document: { data: person('A file') } },
            {
              op: 'create',
              creationPath: 'Person/abc.json/today',
              document: { data: person('Beneath it') },
            },
          ],
        ],
      ];
      for (let [label, entries] of cases) {
        let { core, commits } = stub();
        let failed = await refusal(core, entries);
        assert.deepEqual(
          failed,
          { status: 400, code: 'invalid-params', entry: 1 },
          `${label} is refused at the later entry`,
        );
        assert.strictEqual(commits.length, 0, `${label} lands nothing`);
      }
    });

    test('a create stored beneath a file the realm already holds is refused, and nothing in the batch lands', async function (assert) {
      let notes = JSON.stringify({ data: person('A stored file') });
      let beneath: BatchEntry = {
        op: 'create',
        creationPath: 'notes.json/today',
        document: { data: person('Beneath it') },
      };
      let cases: [string, BatchEntry[], number][] = [
        ['alone', [beneath], 0],
        [
          'after a create that would otherwise land',
          [
            { op: 'create', lid: 'abc', document: { data: person('Lands') } },
            beneath,
          ],
          1,
        ],
        [
          'after an entry that removes the stored file',
          [{ op: 'delete', href: `${REALM}notes` }, beneath],
          1,
        ],
      ];
      for (let [label, entries, entry] of cases) {
        let { core, commits } = stub({ stored: { 'notes.json': notes } });
        let failed = await refusal(core, entries);
        assert.deepEqual(
          failed,
          { status: 400, code: 'invalid-params', entry },
          `${label}, it is refused`,
        );
        assert.strictEqual(commits.length, 0, `${label}, nothing lands`);
      }
      let { core, commits } = stub({ stored: { 'blog/old.json': notes } });
      assert.strictEqual(
        await refusal(core, [
          {
            op: 'create',
            creationPath: 'blog/today',
            document: { data: person('Beside it') },
          },
        ]),
        undefined,
        'a stored directory above a create is no obstacle',
      );
      assert.strictEqual(commits.length, 1);
    });

    test('a creation path is held to what a card id is held to', async function (assert) {
      for (let creationPath of [
        '.',
        '..',
        '../outside',
        'blog/../escape',
        'blog/./here',
        '%2E%2E/outside',
        'blog/%2e%2e/escape',
        'blog//post',
        '/blog/post',
        'blog/post/',
        '',
        'blog\\post',
        'post?draft',
        'post#draft',
        'notes/meeting.md',
        'logo.png',
        'blog/post.json',
      ]) {
        let { core, commits } = stub();
        let failed = await refusal(core, [
          { op: 'create', creationPath, document: { data: person('Nowhere') } },
        ]);
        assert.deepEqual(
          failed,
          { status: 400, code: 'invalid-params', entry: 0 },
          `"${creationPath}" is refused`,
        );
        assert.strictEqual(
          commits.length,
          0,
          `"${creationPath}" lands nothing`,
        );
      }
    });

    test('a batch that mints its ids takes a creation path only from a create that allows one', async function (assert) {
      let { core, commits } = stub({
        definitions: { Person: personDefinition() },
      });
      let failed = await refusal(
        core,
        [
          {
            op: 'create',
            creationPath: 'submissions/entry-1',
            document: { data: person('Through the base create') },
          },
        ],
        { mintIds: true },
      );
      assert.deepEqual(
        failed,
        { status: 403, code: 'operation-not-permitted', entry: 0 },
        'the base create allows none',
      );
      failed = await refusal(
        core,
        [
          {
            op: 'create',
            lid: 'entry',
            creationPath: 'submissions/entry-1',
            definition: { base: 'create', deterministic: true, of: PERSON },
          },
        ],
        { mintIds: true },
      );
      assert.deepEqual(
        failed,
        { status: 403, code: 'operation-not-permitted', entry: 0 },
        'nor does a declared create that does not opt in',
      );
      assert.strictEqual(commits.length, 0, 'nothing is committed');

      let results = await commitBatch(
        core,
        [
          {
            op: 'create',
            lid: 'entry',
            creationPath: 'submissions/entry-1',
            definition: {
              base: 'create',
              deterministic: true,
              of: PERSON,
              allowCreationPath: true,
            },
          },
        ],
        { mintIds: true },
      );
      assert.deepEqual(
        Object.keys(commits[0].writes),
        ['submissions/entry-1.json'],
        'a create that allows one lands at the path the caller named',
      );
      assert.strictEqual(results[0]?.id, `${REALM}submissions/entry-1`);
    });
  });

  // An entry whose authorization rests on the state it is about to change is
  // decided under the lock, by the `admit` it carries. What a response shows
  // is the same whether that ran inside the lock or before it, so these pin
  // where it runs and what it is handed.
  module('an entry admitted under the lock', function () {
    function update(href: string, firstName: string): BatchEntry {
      return {
        op: 'update',
        href,
        document: {
          data: {
            type: 'card',
            attributes: { firstName },
            meta: { adoptsFrom: PERSON },
          },
        },
      };
    }

    function firstNameIn(source: string | undefined) {
      return source === undefined
        ? undefined
        : (
            JSON.parse(source) as {
              data: { attributes: { firstName?: string } };
            }
          ).data.attributes.firstName;
    }

    test('is decided inside the lock, after the drain, against the bytes staging reads, before it stages', async function (assert) {
      let original = cardFile({ firstName: 'Original' }, PERSON);
      let serializations = 0;
      let s = stub({
        stored: { 'person-1.json': original },
        serialize: (doc: any) => {
          serializations++;
          return doc;
        },
      });
      let observed:
        | {
            judged: { id: string; source: string } | undefined;
            lockDepth: number;
            drains: number;
            serializations: number;
            readsOutsideLock: number;
          }
        | undefined;
      await commitBatch(s.core, [
        {
          ...update(`${REALM}person-1`, 'Updated'),
          admit: async (judged) => {
            observed = {
              judged,
              lockDepth: s.lockDepth(),
              drains: s.drainCount(),
              serializations,
              readsOutsideLock: s.readsOutsideLock(),
            };
          },
        },
      ]);

      assert.ok(observed, 'the entry was admitted');
      assert.deepEqual(
        observed?.judged,
        { id: `${REALM}person-1`, source: original },
        'handed the card’s stored source as the batch read it',
      );
      assert.strictEqual(observed?.lockDepth, 1, 'with the lock held');
      assert.strictEqual(observed?.drains, 1, 'after the drain');
      assert.strictEqual(
        observed?.readsOutsideLock,
        0,
        'having read nothing outside the lock',
      );
      assert.strictEqual(
        observed?.serializations,
        0,
        'before the entry was staged',
      );
      assert.strictEqual(
        s.sourceReads(),
        1,
        'and the card was read once, for both the admission and the staging',
      );
      assert.strictEqual(s.commits.length, 1, 'the write then proceeds');
    });

    test('a later entry in a serial run is judged by the card the earlier entries leave', async function (assert) {
      let { core, commits } = stub({
        stored: {
          'person-1.json': cardFile({ firstName: 'Original' }, PERSON),
        },
      });
      let judged: (string | undefined)[] = [];
      let admitRecording = async (subject: { source: string } | undefined) => {
        judged.push(firstNameIn(subject?.source));
      };
      await commitBatch(core, [
        { ...update(`${REALM}person-1`, 'First'), admit: admitRecording },
        { ...update(`${REALM}person-1`, 'Second'), admit: admitRecording },
      ]);
      assert.deepEqual(
        judged,
        ['Original', 'First'],
        'the second write is judged by the card the first one stages',
      );
      assert.strictEqual(commits.length, 1);
    });

    test('a card an earlier entry removes leaves nothing to judge, whatever is still on disk', async function (assert) {
      let s = stub({
        stored: {
          'person-1.json': cardFile({ firstName: 'Original' }, PERSON),
        },
      });
      let handed: unknown = 'unset';
      let failure = await commitBatch(s.core, [
        { op: 'delete', href: `${REALM}person-1` },
        {
          ...update(`${REALM}person-1`, 'Revived'),
          admit: async (judged) => {
            handed = judged;
            throw new OperationFailure({
              status: 403,
              code: 'operation-not-permitted',
              title: 'Operation not permitted',
              detail: 'not permitted',
            });
          },
        },
      ]).then(
        () => undefined,
        (err: unknown) => (isOperationFailure(err) ? err.error.code : err),
      );
      assert.strictEqual(handed, undefined);
      assert.strictEqual(failure, 'operation-not-permitted');
      assert.strictEqual(
        s.sourceReads(),
        1,
        'the card was not read again from disk',
      );
    });

    test('a card an earlier entry appends to is handed as the bytes beneath the append, marked so', async function (assert) {
      // The delete makes the batch read the card whole before anything
      // stages, and the append that runs first stages a description of the
      // card rather than its bytes. The card the append leaves is never held,
      // so the delete is handed the bytes from before it, marked as such:
      // they say what type the card is, and not what its fields will hold.
      let original = eventLog([{ label: 'first' }]);
      let { core } = stub({
        stored: { 'log-1.json': original },
        definitions: {
          EventLog: eventLogDefinition(),
          LogEvent: logEventDefinition(),
        },
      });
      let handed: unknown = 'unset';
      await commitBatch(core, [
        {
          op: 'appendContainsMany',
          href: `${REALM}log-1`,
          field: 'events',
          items: [{ label: 'second' }],
        },
        {
          op: 'delete',
          href: `${REALM}log-1`,
          admit: async (judged) => {
            handed = judged;
          },
        },
      ]).catch(() => undefined);
      assert.deepEqual(handed, {
        id: `${REALM}log-1`,
        source: original,
        beneathAppend: true,
      });
    });

    test('a second append to a card the batch never read whole is handed the bytes beneath the first', async function (assert) {
      let original = eventLog([{ label: 'first' }]);
      let s = stub({
        stored: { 'log-1.json': original },
        definitions: {
          EventLog: eventLogDefinition(),
          LogEvent: logEventDefinition(),
        },
      });
      let handed: unknown[] = [];
      let append = (label: string): BatchEntry => ({
        op: 'appendContainsMany',
        href: `${REALM}log-1`,
        field: 'events',
        items: [{ label }],
        admit: async (judged) => {
          handed.push(judged);
        },
      });
      await commitBatch(s.core, [append('second'), append('third')]);
      assert.deepEqual(
        handed,
        [
          { id: `${REALM}log-1`, source: original },
          { id: `${REALM}log-1`, source: original, beneathAppend: true },
        ],
        'the first append is handed the card, and the second the bytes beneath the first',
      );
      assert.strictEqual(s.readsOutsideLock(), 0, 'read inside the lock');
      assert.strictEqual(s.commits.length, 1, 'and both appends commit');
    });

    test('a refusal commits nothing, whichever group holds it', async function (assert) {
      let { core, commits } = stub({
        stored: {
          'person-1.json': cardFile({ firstName: 'One' }, PERSON),
          'person-2.json': cardFile({ firstName: 'Two' }, PERSON),
          'person-3.json': cardFile({ firstName: 'Three' }, PERSON),
        },
      });
      let failure = await commitBatch(core, [
        update(`${REALM}person-1`, 'First'),
        {
          op: 'parallel',
          members: [
            update(`${REALM}person-2`, 'Second'),
            {
              ...update(`${REALM}person-3`, 'Third'),
              label: '[1].boxel:operations[1]',
              admit: async () => {
                throw new OperationFailure({
                  id: `${REALM}person-3`,
                  status: 403,
                  code: 'operation-not-permitted',
                  title: 'Operation not permitted',
                  detail: 'not permitted',
                });
              },
            },
          ],
        },
      ]).then(
        () => undefined,
        (err: unknown) => (isOperationFailure(err) ? err.error : err),
      );

      assert.deepEqual(
        failure,
        {
          id: `${REALM}person-3`,
          status: 403,
          code: 'operation-not-permitted',
          title: 'Operation not permitted',
          detail: 'not permitted',
          meta: { entry: '[1].boxel:operations[1]' },
        },
        'the refusal is the batch’s, naming the refused entry',
      );
      assert.strictEqual(
        commits.length,
        0,
        'and neither the entry staged before it nor its sibling is committed',
      );
    });

    test('an append’s target, which staging never reads whole, is read for its admission under the lock', async function (assert) {
      let stored = eventLog([{ label: 'first' }]);
      let s = stub({
        stored: { 'log-1.json': stored },
        definitions: {
          EventLog: eventLogDefinition(),
          LogEvent: logEventDefinition(),
        },
      });
      let handed: { id: string; source: string } | undefined;
      await commitBatch(s.core, [
        {
          op: 'appendContainsMany',
          href: `${REALM}log-1`,
          field: 'events',
          items: [{ label: 'second' }],
          admit: async (judged) => {
            handed = judged;
          },
        },
      ]);
      assert.deepEqual(
        handed,
        { id: `${REALM}log-1`, source: stored },
        'handed the card’s stored source',
      );
      assert.strictEqual(s.readsOutsideLock(), 0, 'read inside the lock');
      assert.strictEqual(s.commits.length, 1);
    });

    test('a create that names no card is judged by the card it would mint', async function (assert) {
      let serializations = 0;
      let { core, commits } = stub({
        serialize: (doc: any) => {
          serializations++;
          return doc;
        },
      });
      let observed:
        | { id: string; firstName: string | undefined; serializations: number }
        | undefined;
      await commitBatch(core, [
        {
          op: 'create',
          lid: 'new-person',
          document: {
            data: {
              type: 'card',
              attributes: { firstName: 'New' },
              meta: { adoptsFrom: PERSON },
            },
          },
          admit: async (judged) => {
            observed = judged && {
              id: judged.id,
              firstName: firstNameIn(judged.source),
              serializations,
            };
          },
        },
      ]);
      assert.deepEqual(
        observed,
        {
          id: `${REALM}Person/new-person`,
          firstName: 'New',
          serializations: 1,
        },
        'handed the card it stages, once it is staged',
      );
      assert.strictEqual(commits.length, 1);
    });
  });
});
