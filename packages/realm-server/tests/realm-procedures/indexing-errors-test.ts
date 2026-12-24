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

// Runs the report on `TOUCHED_BY`, answering the host's reads of the write's
// outcome in turn from `outcomes`.
async function reportOn(
  outcomes: WriteIndexOutcome[],
  { archived = false } = {},
): Promise<Executed<IndexingErrorsReport, Clearance>> {
  let reads = [...outcomes];
  let host: ProcedureHost<typeof indexingErrors> = {
    runHasStaged: unexpected('runHasStaged'),
    drainForIndexReport: unexpected('drainForIndexReport'),
    writeIndexOutcome: async () => {
      let next = reads.shift();
      if (!next) {
        throw new Error('the work read the write outcome too many times');
      }
      return next;
    },
    indexingErrorRows: unexpected('indexingErrorRows'),
    staleRenderingRows: unexpected('staleRenderingRows'),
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
        touchedBy: TOUCHED_BY,
        waitMs: 30_000,
      }),
      transport: 'http',
    },
    declineReads(archived),
    noLimits,
    host,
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
});
