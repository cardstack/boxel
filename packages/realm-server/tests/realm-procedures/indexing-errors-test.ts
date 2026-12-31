import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type { Clearance } from '@cardstack/runtime-common/realm-procedures/clearance';
import {
  executeProcedure,
  mint,
  noLimits,
  type ClearCall,
  type Executed,
  type ProcedureHost,
} from '@cardstack/runtime-common/realm-procedures/contract';
import type {
  RealmDescriptor,
  RealmTarget,
} from '@cardstack/runtime-common/realm-procedures/procedure';
import {
  indexingErrors,
  POLICY_INDEX_FAILED_MESSAGE,
  type IndexingErrorsReport,
} from '@cardstack/runtime-common/realm-procedures/procedures/indexing-errors';
import { isRefusal } from '@cardstack/runtime-common/realm-procedures/refusal';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import type { WriteIndexOutcome } from '@cardstack/runtime-common/jobs/indexing';
import { ArchivedRealmError } from '@cardstack/runtime-common/router';

// The report on one write, for a caller the realm ACL refused, as a procedure
// run without HTTP: a stub Clear that declines the caller's reads, and a stub
// host whose write outcomes are scripted read by read.

const REALM = 'http://realm.test/';
const ME = '@policy-writer:example.test';
const OTHER = '@someone-else:example.test';
const TOUCHED_BY = 'client-request-1';
const DECLINED_MESSAGE = 'policy-writer does not have read permissions';

const requester: UserRequester = {
  kind: 'user',
  bearer: ME,
  via: 'session',
  limits: {},
};

const SEAL = new ArchivedRealmError('Realm is archived');

// A Clear whose realm ACL declined the caller's reads, leaving them to the
// policy, in a realm that is archived when `archived` is set.
const declineReads =
  (archived: boolean): ClearCall<Clearance, RealmDescriptor, RealmTarget> =>
  async (caller, descriptor, _target, transport) =>
    mint<Clearance>({
      requester: caller,
      effectiveUser: ME,
      level: descriptor.level,
      transport,
      coarse: {
        declined: 'all',
        kind: 'insufficient',
        refusal: { declined: 'acl-insufficient', message: DECLINED_MESSAGE },
      },
      rows: {},
      gateInputs: {},
      ...(archived ? { seal: SEAL } : {}),
    });

function unexpected(name: string) {
  return (): never => {
    throw new Error(`the work asked the host for ${name}`);
  };
}

// Runs the report on `touchedBy` (`TOUCHED_BY` by default), answering the
// host's reads of the writes' outcomes in turn from `reads`: each read is
// answered with the outcomes of the ids it asks about, in their order.
async function reportOn(
  reads: (WriteIndexOutcome | Record<string, WriteIndexOutcome>)[],
  {
    archived = false,
    touchedBy = TOUCHED_BY as string | string[],
    waitMs = 30_000,
    waitsOut = false,
    readWaits = [] as number[],
    indexingErrorRows = async () => [],
  }: {
    archived?: boolean;
    touchedBy?: string | string[];
    waitMs?: number;
    // Each read that waits on indexing takes its whole wait, as one that a
    // write still indexing keeps waiting does.
    waitsOut?: boolean;
    // Collects the wait each read of the write outcomes is given, in turn.
    readWaits?: number[];
    indexingErrorRows?: ProcedureHost<
      typeof indexingErrors
    >['indexingErrorRows'];
  } = {},
): Promise<Executed<IndexingErrorsReport, Clearance>> {
  let left = [...reads];
  let host: ProcedureHost<typeof indexingErrors> = {
    runHasStaged: unexpected('runHasStaged'),
    drainForIndexReport: unexpected('drainForIndexReport'),
    writeIndexOutcomes: async (ids, wait, opts) => {
      readWaits.push(wait);
      if (waitsOut && !opts?.untilQueued) {
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
      let next = left.shift();
      if (!next) {
        throw new Error('the work read the write outcomes too many times');
      }
      return ids.map((id) =>
        'kind' in next ? (next as WriteIndexOutcome) : next[id],
      );
    },
    indexingErrorRows,
    staleRenderingRows: async () => [],
    capabilityCore: unexpected('capabilityCore'),
  };
  return await executeProcedure(
    indexingErrors,
    {
      requester,
      target: { url: REALM },
      input: async () => ({
        url: `${REALM}_indexing-errors`,
        skipIndexWait: false,
        touchedBy,
        waitMs,
      }),
      transport: 'http',
    },
    declineReads(archived),
    noLimits,
    host,
    { realm: () => REALM, admittedAs: () => 'allowed' },
  );
}

module(`realm-procedures/${basename(import.meta.filename)}`, function () {
  test("a write still the caller's own once indexing ends is reported", async function (assert) {
    let executed = await reportOn([
      { kind: 'pending', jobIds: [1], writers: [ME] },
      { kind: 'index-failed', jobId: 1, message: 'boom', writers: [ME] },
    ]);
    if (isRefusal(executed)) {
      throw new Error(`the call was refused: ${executed.message}`);
    }
    assert.deepEqual(executed.result.meta.write, {
      touchedBy: TOUCHED_BY,
      outcome: 'index-failed',
      failure: POLICY_INDEX_FAILED_MESSAGE,
    });
  });

  test('a write whose findings the wait runs out on is pending, answered within the wait', async function (assert) {
    let started = Date.now();
    let executed = await reportOn(
      [
        { kind: 'pending', jobIds: [1], writers: [ME] },
        {
          kind: 'indexed',
          jobIds: [1],
          urls: [`${REALM}a.json`],
          writers: [ME],
          complete: true,
        },
      ],
      { waitMs: 300, indexingErrorRows: () => new Promise(() => {}) },
    );
    let elapsed = Date.now() - started;
    if (isRefusal(executed)) {
      throw new Error(`the call was refused: ${executed.message}`);
    }
    assert.deepEqual(executed.result.meta.write, {
      touchedBy: TOUCHED_BY,
      outcome: 'pending',
    });
    assert.deepEqual(executed.result.data, []);
    assert.ok(elapsed < 1_000, `it answered within its wait (${elapsed} ms)`);
  });

  test('a write that indexed is reported with its findings while another in the list runs out the wait', async function (assert) {
    let indexed: WriteIndexOutcome = {
      kind: 'indexed',
      jobIds: [1],
      urls: [],
      writers: [ME],
      complete: true,
    };
    let held: WriteIndexOutcome = {
      kind: 'pending',
      jobIds: [2],
      writers: [ME],
    };
    let started = Date.now();
    let executed = await reportOn(
      [
        { done: indexed, held },
        { done: indexed, held },
      ],
      {
        touchedBy: ['done', 'held'],
        waitMs: 1_000,
        waitsOut: true,
        indexingErrorRows: async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          return [];
        },
      },
    );
    let elapsed = Date.now() - started;
    if (isRefusal(executed)) {
      throw new Error(`the call was refused: ${executed.message}`);
    }
    assert.deepEqual(
      executed.result.meta.writes?.map(({ touchedBy, outcome }) => [
        touchedBy,
        outcome,
      ]),
      [
        ['done', 'clean'],
        ['held', 'pending'],
      ],
    );
    assert.ok(elapsed < 1_200, `it answered within its wait (${elapsed} ms)`);
  });

  test('the read of whose a write is may take the whole wait', async function (assert) {
    // A read a slow database answers after the time a job takes to be queued
    // still learns the writer, while the wait has time left.
    let readWaits: number[] = [];
    let executed = await reportOn(
      [
        { kind: 'pending', jobIds: [1], writers: [ME] },
        { kind: 'index-failed', jobId: 1, message: 'boom', writers: [ME] },
      ],
      { waitMs: 29_000, readWaits },
    );
    if (isRefusal(executed)) {
      throw new Error(`the call was refused: ${executed.message}`);
    }
    // The wait less the second the findings' read keeps.
    assert.strictEqual(
      readWaits[0],
      28_000,
      'the first read has the whole wait for indexing',
    );
    assert.strictEqual(executed.result.meta.write?.outcome, 'index-failed');
  });

  test("a write the wait ran out before reading is pending, not refused as another's", async function (assert) {
    // Read once: a write whose writer isn't known is not waited on.
    let executed = await reportOn(
      [{ kind: 'pending', jobIds: [], writers: [], unread: true }],
      { archived: true },
    );
    if (isRefusal(executed)) {
      throw new Error(`the call was refused: ${executed.message}`);
    }
    assert.deepEqual(executed.result.meta.write, {
      touchedBy: TOUCHED_BY,
      outcome: 'pending',
    });
  });

  test('a write another writer joined while the realm waited is refused as the ACL refused it', async function (assert) {
    let executed = await reportOn([
      { kind: 'pending', jobIds: [1], writers: [ME] },
      { kind: 'index-failed', jobId: 1, message: 'boom', writers: [ME, OTHER] },
    ]);
    if (!isRefusal(executed)) {
      throw new Error('the call was not refused');
    }
    assert.strictEqual(executed.kind, 'insufficient');
    assert.deepEqual(executed.reason, { code: 'forbidden' });
    assert.strictEqual(executed.message, DECLINED_MESSAGE);
  });

  test('a write a caller who was not signed in also sent is refused as the ACL refused it', async function (assert) {
    let executed = await reportOn([
      { kind: 'index-failed', jobId: 1, message: 'boom', writers: [ME, null] },
    ]);
    if (!isRefusal(executed)) {
      throw new Error('the call was not refused');
    }
    assert.deepEqual(executed.reason, { code: 'forbidden' });
  });

  test("in an archived realm, the caller's own write is refused as archived", async function (assert) {
    let executed = await reportOn(
      [{ kind: 'pending', jobIds: [1], writers: [ME] }],
      { archived: true },
    );
    if (!isRefusal(executed)) {
      throw new Error('the call was not refused');
    }
    assert.deepEqual(executed.reason, { code: 'archived' });
    assert.strictEqual(executed.message, SEAL.message);
  });

  test("in an archived realm, another's write is refused as the ACL refused it, not as archived", async function (assert) {
    let executed = await reportOn(
      [{ kind: 'pending', jobIds: [1], writers: [OTHER] }],
      { archived: true },
    );
    if (!isRefusal(executed)) {
      throw new Error('the call was not refused');
    }
    assert.deepEqual(executed.reason, { code: 'forbidden' });
    assert.strictEqual(executed.message, DECLINED_MESSAGE);
  });

  test("a list of the caller's own writes is reported write by write", async function (assert) {
    let executed = await reportOn(
      [
        {
          w1: { kind: 'pending', jobIds: [1], writers: [ME] },
          w2: {
            kind: 'index-failed',
            jobId: 2,
            message: 'boom',
            writers: [ME],
          },
        },
        {
          w1: {
            kind: 'indexed',
            jobIds: [1],
            urls: [],
            writers: [ME],
            complete: true,
          },
        },
      ],
      { touchedBy: ['w1', 'w2'] },
    );
    if (isRefusal(executed)) {
      throw new Error(`the call was refused: ${executed.message}`);
    }
    assert.deepEqual(executed.result.meta.writes, [
      { touchedBy: 'w1', outcome: 'clean', indexedURLs: [] },
      {
        touchedBy: 'w2',
        outcome: 'index-failed',
        failure: POLICY_INDEX_FAILED_MESSAGE,
      },
    ]);
  });

  test("a list naming another's write is refused whole, before any wait", async function (assert) {
    let executed = await reportOn(
      [
        {
          w1: { kind: 'pending', jobIds: [1], writers: [ME] },
          w2: { kind: 'pending', jobIds: [2], writers: [OTHER] },
        },
      ],
      { touchedBy: ['w1', 'w2'] },
    );
    if (!isRefusal(executed)) {
      throw new Error('the call was not refused');
    }
    assert.deepEqual(executed.reason, { code: 'forbidden' });
    assert.strictEqual(executed.message, DECLINED_MESSAGE);
  });

  test('a list whose write another writer joined while the realm waited is refused whole', async function (assert) {
    let executed = await reportOn(
      [
        {
          w1: { kind: 'pending', jobIds: [1], writers: [ME] },
          w2: {
            kind: 'index-failed',
            jobId: 2,
            message: 'boom',
            writers: [ME],
          },
        },
        {
          w1: {
            kind: 'indexed',
            jobIds: [1],
            urls: [],
            writers: [ME, OTHER],
            complete: true,
          },
        },
      ],
      { touchedBy: ['w1', 'w2'] },
    );
    if (!isRefusal(executed)) {
      throw new Error('the call was not refused');
    }
    assert.deepEqual(executed.reason, { code: 'forbidden' });
  });
});
