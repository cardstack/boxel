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
  RealmProcedure,
  RealmProcedureHost,
  RealmTarget,
} from '@cardstack/runtime-common/realm-procedures/procedure';
import {
  cancelIndexingJob,
  invalidateURLs,
  queueFullReindex,
  queueReindex,
  type InvalidateURLsInput,
} from '@cardstack/runtime-common/realm-procedures/procedures/indexing-control';
import {
  isRefusal,
  type Refusal,
} from '@cardstack/runtime-common/realm-procedures/refusal';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import { RealmPaths } from '@cardstack/runtime-common/paths';

// The realm's indexing control as procedures run without HTTP: each through
// `executeProcedure`, with a stub Clear that admits the call and a stub host
// holding only the members the procedure declares. The tests pin what each
// asks of the realm, the descriptor Clear judges it under, and the refusals
// the invalidation makes of its URLs.

const REALM = 'http://realm.test/';
const USER = '@indexing-user:example.test';

const requester: UserRequester = {
  kind: 'user',
  bearer: USER,
  via: 'session',
  limits: {},
};

// A Clear that admits every call at the descriptor's level, recording the
// descriptor it was asked to judge.
function admit(
  asked: RealmDescriptor[],
  effectiveUser: string | null,
): ClearCall<Clearance, RealmDescriptor, RealmTarget> {
  return async (caller, descriptor, _target, transport) => {
    asked.push(descriptor);
    return mint<Clearance>({
      requester: caller,
      ...(effectiveUser ? { effectiveUser } : {}),
      level: descriptor.level,
      transport,
      coarse: 'allowed',
      rows: {},
      gateInputs: {},
    });
  };
}

async function execute<I, O, H extends Partial<RealmProcedureHost>>(
  procedure: RealmProcedure<I, O, H>,
  input: I,
  host: H,
  // The user the call acts as; null for a call that acts as nobody.
  effectiveUser: string | null = USER,
): Promise<{ executed: Executed<O, Clearance>; asked: RealmDescriptor[] }> {
  let asked: RealmDescriptor[] = [];
  let executed = await executeProcedure(
    procedure,
    {
      requester,
      target: { url: REALM },
      input: async () => input,
      transport: 'http',
    },
    admit(asked, effectiveUser),
    noLimits,
    host,
    { realm: () => REALM, admittedAs: () => 'allowed' },
  );
  return { executed, asked };
}

function refusalOf<O>(executed: Executed<O, Clearance>): Refusal {
  if (!isRefusal(executed)) {
    throw new Error('the call was not refused');
  }
  return executed;
}

// Each administers the realm's index: write, judged by the realm ACL alone.
function assertAdministers(
  assert: Assert,
  asked: RealmDescriptor[],
  name: string,
) {
  assert.deepEqual(
    asked.map(({ name, level, posture }) => ({ name, level, posture })),
    [{ name, level: 'write', posture: { aclOnly: true } }],
    `Clear judges ${name} at write, ACL only`,
  );
}

module(`realm-procedures/${basename(import.meta.filename)}`, function () {
  module('cancelIndexingJob', function () {
    test('cancels the running jobs, or every job when asked to cancel pending ones', async function (assert) {
      let canceled: string[] = [];
      let host: ProcedureHost<typeof cancelIndexingJob> = {
        cancelIndexingJobs: async (which) => {
          canceled.push(which);
        },
      };
      let { executed, asked } = await execute(
        cancelIndexingJob,
        { cancelPending: false },
        host,
      );
      assert.false(isRefusal(executed), 'the call is served');
      assertAdministers(assert, asked, 'indexing-job.cancel');
      await execute(cancelIndexingJob, { cancelPending: true }, host);
      assert.deepEqual(canceled, ['running', 'all']);
    });
  });

  // What a reindex procedure queues, with the descriptor Clear judged it
  // under.
  async function queuedBy(
    procedure: typeof queueReindex | typeof queueFullReindex,
  ) {
    let queued: { clearLastModified: boolean }[] = [];
    let host: ProcedureHost<typeof queueReindex> = {
      queueReindex: async (opts) => {
        queued.push(opts);
      },
    };
    let { executed, asked } = await execute(procedure, undefined, host);
    return { executed, asked, queued };
  }

  module('queueReindex', function () {
    test('queues a reindex that keeps when each file was last indexed', async function (assert) {
      let { executed, asked, queued } = await queuedBy(queueReindex);
      assert.false(isRefusal(executed), 'the call is served');
      assertAdministers(assert, asked, 'reindex.queue');
      assert.deepEqual(queued, [{ clearLastModified: false }]);
    });
  });

  module('queueFullReindex', function () {
    test('queues a reindex that forgets when each file was last indexed', async function (assert) {
      let { executed, asked, queued } = await queuedBy(queueFullReindex);
      assert.false(isRefusal(executed), 'the call is served');
      assertAdministers(assert, asked, 'full-reindex.queue');
      assert.deepEqual(queued, [{ clearLastModified: true }]);
    });
  });

  module('invalidateURLs', function () {
    type Host = ProcedureHost<typeof invalidateURLs>;
    const paths = new RealmPaths(new URL(REALM));

    function recordingHost() {
      let invalidated: { urls: string[]; initiatedBy: string | null }[] = [];
      let host: Host = {
        paths,
        invalidateIndex: async (urls, initiatedBy) => {
          invalidated.push({ urls: urls.map((u) => u.href), initiatedBy });
        },
      };
      return { host, invalidated };
    }

    function bodyOf(urls: unknown): InvalidateURLsInput {
      return { body: { json: { data: { attributes: { urls } } } } };
    }

    test('invalidates each URL once, attributed to the user the call acts as', async function (assert) {
      let { host, invalidated } = recordingHost();
      let { executed, asked } = await execute(
        invalidateURLs,
        bodyOf([
          `${REALM}person.gts`,
          `${REALM}Person/1.json`,
          `${REALM}person.gts`,
        ]),
        host,
      );
      assert.false(isRefusal(executed), 'the call is served');
      assertAdministers(assert, asked, 'urls.invalidate');
      assert.deepEqual(invalidated, [
        {
          urls: [`${REALM}person.gts`, `${REALM}Person/1.json`],
          initiatedBy: USER,
        },
      ]);
    });

    test('a call that acts as nobody is attributed to no one', async function (assert) {
      let { host, invalidated } = recordingHost();
      await execute(invalidateURLs, bodyOf([`${REALM}a.json`]), host, null);
      assert.deepEqual(invalidated, [
        { urls: [`${REALM}a.json`], initiatedBy: null },
      ]);
    });

    test('a body it cannot read URLs from is invalid input, and nothing is invalidated', async function (assert) {
      let cases: [string, InvalidateURLsInput, string][] = [
        [
          'not JSON',
          { body: { unreadable: 'Unexpected token' } },
          'The request body was not json: Unexpected token',
        ],
        [
          'JSON null',
          { body: { json: null } },
          'The request body was missing urls',
        ],
        [
          'no urls',
          { body: { json: { data: { attributes: {} } } } },
          'The request body was missing urls',
        ],
        [
          'urls not an array',
          bodyOf(`${REALM}a.json`),
          'urls must be an array of URL strings',
        ],
        [
          'a url that is not a string',
          bodyOf([`${REALM}a.json`, 7]),
          'urls must be an array of URL strings',
        ],
        [
          'a url that does not parse',
          bodyOf(['not a url']),
          'urls contains an invalid URL: not a url (Invalid URL)',
        ],
        [
          'a url in another realm',
          bodyOf([`${REALM}a.json`, 'http://other.test/b.json']),
          'URL is not in realm: http://other.test/b.json',
        ],
      ];
      for (let [label, input, message] of cases) {
        let { host, invalidated } = recordingHost();
        let refusal = refusalOf(
          (await execute(invalidateURLs, input, host)).executed,
        );
        assert.strictEqual(refusal.reason.code, 'invalid-input', label);
        assert.strictEqual(refusal.kind, 'final', label);
        assert.strictEqual(refusal.message, message, label);
        assert.strictEqual(refusal.effectiveUser, USER, label);
        assert.deepEqual(invalidated, [], `${label}: nothing is invalidated`);
      }
    });
  });
});
