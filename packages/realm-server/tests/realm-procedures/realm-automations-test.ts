import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type { RealmResourceIdentifier } from '@cardstack/runtime-common';
import type { Clearance } from '@cardstack/runtime-common/realm-procedures/clearance';
import {
  executeProcedure,
  mint,
  noLimits,
  type ClearCall,
  type Executed,
} from '@cardstack/runtime-common/realm-procedures/contract';
import type {
  RealmDescriptor,
  RealmProcedure,
  RealmProcedureHost,
  RealmTarget,
} from '@cardstack/runtime-common/realm-procedures/procedure';
import {
  automationList,
  automationReaderList,
  automationRunList,
  automationStatus,
  automationWebhooks,
} from '@cardstack/runtime-common/realm-procedures/procedures/automation-views';
import {
  FOLLOW_AUTOMATION_KEY_APPROVALS_PATH,
  followAutomationKeyApprovalsOnRequest,
  type FollowAutomationKeyApprovalsRequest,
} from '@cardstack/runtime-common/realm-procedures/procedures/follow-automation-key-approvals';
import { admitRunOperations } from '@cardstack/runtime-common/realm-procedures/procedures/run-admission';
import {
  checkRunCommit,
  commitRunOverlay,
} from '@cardstack/runtime-common/realm-procedures/procedures/run-commit';
import { appendScriptRunLog } from '@cardstack/runtime-common/realm-procedures/procedures/run-log';
import { runState } from '@cardstack/runtime-common/realm-procedures/procedures/run-state';
import {
  isRefusal,
  type Refusal,
} from '@cardstack/runtime-common/realm-procedures/refusal';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import { RUN_LOG_MAX_REQUEST_BYTES } from '@cardstack/runtime-common/automation-run-log';
import type { AutomationRunCall } from '@cardstack/runtime-common/realm';

// The realm's automation views and its run routes, as procedures run without
// HTTP: each through `executeProcedure`, with a stub Clear that admits the
// call and a stub host holding only the members the procedure declares. The
// tests pin who each view answers for, the refusals each work makes, and
// what each asks of the realm.

const REALM = 'http://realm.test/';
const USER = '@automations-user:example.test';
const AUTOMATION = `${REALM}automations/nightly`;

const requester: UserRequester = {
  kind: 'user',
  bearer: USER,
  via: 'session',
  limits: {},
};

const RUN: AutomationRunCall = {
  runId: 'run-1',
  attempt: 1,
  automationId: AUTOMATION as RealmResourceIdentifier,
  actsAs: USER,
  readOnly: false,
  ownRealm: true,
  realm: REALM,
  writesCap: 10,
};

// What the stub Clear grants beyond the requester and the level.
interface Facts {
  requester?: UserRequester;
  principal?: string;
  coarse?: Clearance['coarse'];
  realmAuthority?: true;
  run?: AutomationRunCall;
}

function admit(
  postures: RealmDescriptor['posture'][],
  facts: Facts,
): ClearCall<Clearance, RealmDescriptor, RealmTarget> {
  return async (caller, descriptor, _target, transport) => {
    postures.push(descriptor.posture);
    return mint<Clearance>({
      requester: caller,
      effectiveUser: caller.kind === 'user' ? caller.bearer : undefined,
      level: descriptor.level,
      transport,
      coarse: facts.coarse ?? 'allowed',
      rows: {},
      gateInputs: {},
      ...(facts.principal ? { principal: facts.principal } : {}),
      ...(facts.realmAuthority ? { realmAuthority: true as const } : {}),
      ...(facts.run ? { run: facts.run } : {}),
    });
  };
}

async function execute<I, O, H extends Partial<RealmProcedureHost>>(
  procedure: RealmProcedure<I, O, H>,
  input: I,
  host: H,
  facts: Facts = {},
): Promise<{
  executed: Executed<O, Clearance>;
  posture: RealmDescriptor['posture'];
}> {
  let postures: RealmDescriptor['posture'][] = [];
  let executed = await executeProcedure(
    procedure,
    {
      requester: facts.requester ?? requester,
      target: { url: REALM },
      input: async () => input,
      transport: 'http',
    },
    admit(postures, facts),
    noLimits,
    host,
    { realm: () => REALM, admittedAs: () => 'allowed' },
  );
  return { executed, posture: postures[0] };
}

function resultOf<O>(executed: Executed<O, Clearance>): O {
  if (isRefusal(executed)) {
    throw new Error(`the call was refused: ${executed.message}`);
  }
  return executed.result;
}

function refusalOf<O>(executed: Executed<O, Clearance>): Refusal {
  if (!isRefusal(executed)) {
    throw new Error('the call was not refused');
  }
  return executed;
}

const DOCUMENT = { data: { type: 'automation-status' } } as never;

// A coarse outcome the realm ACL declined, which a view consumes.
const DECLINED = {
  declined: 'all',
  kind: 'forbidden',
  refusal: { code: 'acl-insufficient' },
} as unknown as Clearance['coarse'];

module(`realm-procedures/${basename(import.meta.filename)}`, function () {
  module('automation views', function () {
    test('a view answers for the session Clear vouched for, and consumes the ACL outcome', async function (assert) {
      let asked: unknown[] = [];
      let { executed, posture } = await execute(
        automationStatus,
        { automation: AUTOMATION, keyApprovals: true },
        {
          automationStatus: async (query) => {
            asked.push(query);
            return { status: 200, document: DOCUMENT };
          },
        },
        { principal: USER },
      );
      assert.strictEqual(resultOf(executed), DOCUMENT);
      assert.deepEqual(asked, [
        { viewer: USER, automation: AUTOMATION, keyApprovals: true },
      ]);
      assert.true(posture.vouchesSession, 'Clear vouches for the session');
      assert.true(posture.consumesCoarseOutcome, 'the ACL outcome is shown');
      assert.true(posture.appliesArchivedSeal, 'an archived realm answers');
    });

    test('a caller the ACL declined, a render and an operator are no one to a view', async function (assert) {
      let cases: [string, Facts][] = [
        ['the ACL declined', { principal: USER, coarse: DECLINED }],
        ['a render', { principal: USER, realmAuthority: true }],
        [
          'an operator',
          {
            principal: USER,
            requester: { ...requester, via: 'diagnostic' },
          },
        ],
        ['no vouched session', {}],
      ];
      for (let [label, facts] of cases) {
        let viewers: (string | undefined)[] = [];
        let host = {
          automationList: async (viewer: string | undefined) => {
            viewers.push(viewer);
            return { status: 200 as const, document: DOCUMENT };
          },
        };
        let { executed } = await execute(automationList, {}, host, facts);
        assert.strictEqual(resultOf(executed), DOCUMENT, `${label}: answered`);
        assert.deepEqual(viewers, [undefined], `${label}: as no one`);
      }
    });

    test('a status or run list query the realm refuses is a 400 naming why', async function (assert) {
      let status = await execute(
        automationStatus,
        { automation: null, keyApprovals: false },
        {
          automationStatus: async () => ({
            status: 400,
            message: 'name an automation',
          }),
        },
      );
      let refused = refusalOf(status.executed);
      assert.deepEqual(refused.reason, { code: 'invalid-automation-query' });
      assert.strictEqual(refused.message, 'name an automation');

      let asked: unknown[] = [];
      let runs = await execute(
        automationRunList,
        { automation: AUTOMATION, page: '2', limit: 'x', run: null },
        {
          automationRunList: async (query) => {
            asked.push(query);
            return { status: 400, message: 'limit is not a number' };
          },
        },
        { principal: USER },
      );
      assert.deepEqual(asked, [
        {
          viewer: USER,
          automation: AUTOMATION,
          page: '2',
          limit: 'x',
          run: null,
        },
      ]);
      assert.strictEqual(
        refusalOf(runs.executed).message,
        'limit is not a number',
      );
    });

    test('the reader and webhook lists answer for the viewer', async function (assert) {
      let viewers: (string | undefined)[] = [];
      let readers = await execute(
        automationReaderList,
        {},
        {
          automationReaderList: async (viewer) => {
            viewers.push(viewer);
            return { status: 200, document: DOCUMENT };
          },
        },
        { principal: USER },
      );
      let webhooks = await execute(
        automationWebhooks,
        {},
        {
          automationWebhooks: async (viewer) => {
            viewers.push(viewer);
            return { status: 200, document: DOCUMENT };
          },
        },
        { principal: USER },
      );
      assert.strictEqual(resultOf(readers.executed), DOCUMENT);
      assert.strictEqual(resultOf(webhooks.executed), DOCUMENT);
      assert.deepEqual(viewers, [USER, USER]);
    });
  });

  module('run routes', function () {
    test('only a run calls a run route, as Clear checks before the work', async function (assert) {
      for (let [procedure, from] of [
        [runState, 'own-realm'],
        [appendScriptRunLog, 'own-realm'],
        [admitRunOperations, 'own-realm'],
        [commitRunOverlay, 'written-realm'],
        [checkRunCommit, 'written-realm'],
      ] as const) {
        assert.strictEqual(
          procedure.descriptor.posture.admitsOnlyRuns?.from,
          from,
          procedure.descriptor.name,
        );
        assert.true(
          procedure.descriptor.posture.aclOnly,
          `${procedure.descriptor.name}: answered on the ACL alone`,
        );
      }
    });

    test('a run asking whether it is running is told it is', async function (assert) {
      let { executed } = await execute(runState, {}, {}, { run: RUN });
      assert.deepEqual(resultOf(executed), { runId: 'run-1' });
    });

    test("a run's log lines are stored without its token, and a body too large or malformed is refused", async function (assert) {
      let appended: unknown[] = [];
      let host = {
        appendScriptRunLog: async (
          run: AutomationRunCall,
          lines: unknown[],
          secrets: string[],
        ) => {
          appended.push({ run: run.runId, lines, secrets });
          return { stored: lines.length, dropped: 0 };
        },
      };
      let text = JSON.stringify({
        events: [{ at: 1, kind: 'activity', line: 'counting' }],
      });
      let stored = await execute(
        appendScriptRunLog,
        { declaredBytes: text.length, text, secrets: ['token'] },
        host,
        { run: RUN },
      );
      assert.deepEqual(resultOf(stored.executed), {
        runId: 'run-1',
        stored: 1,
        dropped: 0,
      });
      assert.deepEqual(appended, [
        {
          run: 'run-1',
          lines: [
            { at: 1, source: 'script', kind: 'activity', message: 'counting' },
          ],
          secrets: ['token'],
        },
      ]);

      let tooLarge = `A run's log request carries at most ${RUN_LOG_MAX_REQUEST_BYTES} bytes`;
      for (let [label, input, error] of [
        [
          'declared too large',
          {
            declaredBytes: RUN_LOG_MAX_REQUEST_BYTES + 1,
            text: undefined,
            secrets: [],
          },
          { status: 413, code: 'too-large', detail: tooLarge },
        ],
        [
          'sent too large',
          {
            declaredBytes: 0,
            text: 'x'.repeat(RUN_LOG_MAX_REQUEST_BYTES + 1),
            secrets: [],
          },
          { status: 413, code: 'too-large', detail: tooLarge },
        ],
        [
          'not JSON',
          { declaredBytes: 3, text: 'nah', secrets: [] },
          { status: 400, code: 'invalid-body', detail: 'The body is not JSON' },
        ],
        [
          'no events',
          { declaredBytes: 2, text: '{}', secrets: [] },
          {
            status: 400,
            code: 'invalid-body',
            detail: 'the body must be { "events": [...] }',
          },
        ],
      ] as const) {
        let { executed } = await execute(
          appendScriptRunLog,
          { ...input, secrets: [] },
          host,
          { run: RUN },
        );
        assert.deepEqual(
          refusalOf(executed).reason,
          { code: 'run-refused', error },
          label,
        );
      }
      assert.strictEqual(appended.length, 1, 'nothing more is stored');
    });

    test("a run's admission answers what the realm checked", async function (assert) {
      let answer = {
        refusal: { code: 'binding-not-approved', detail: 'approve it' },
      } as never;
      let { executed } = await execute(
        admitRunOperations,
        {},
        { admitRunOperations: async () => answer },
        { run: RUN },
      );
      assert.deepEqual(resultOf(executed), { runId: 'run-1', answer });
    });

    test("a run's commit and its check answer the files, or the realm's refusal as the run reads it", async function (assert) {
      let refused = {
        status: 409,
        code: 'overlay-changed',
        title: 'Conflict',
        detail: 'staged again',
      };
      let commits: string[] = [];
      let committed = await execute(
        commitRunOverlay,
        {},
        {
          commitRunOverlay: async (run) => {
            commits.push(run.runId);
            return { files: ['a.json'], removed: ['b.json'] };
          },
        },
        { run: RUN },
      );
      assert.deepEqual(resultOf(committed.executed), {
        runId: 'run-1',
        files: ['a.json'],
        removed: ['b.json'],
      });
      assert.deepEqual(commits, ['run-1']);

      let refusedCommit = await execute(
        commitRunOverlay,
        {},
        { commitRunOverlay: async () => ({ refused }) },
        { run: RUN },
      );
      let refusal = refusalOf(refusedCommit.executed);
      assert.deepEqual(refusal.reason, { code: 'run-refused', error: refused });
      assert.strictEqual(refusal.message, 'staged again');

      let checked = await execute(
        checkRunCommit,
        {},
        { checkRunCommit: async () => ({ files: ['a.json'] }) },
        { run: { ...RUN, ownRealm: false } },
      );
      assert.deepEqual(resultOf(checked.executed), {
        runId: 'run-1',
        files: ['a.json'],
      });
      let refusedCheck = await execute(
        checkRunCommit,
        {},
        { checkRunCommit: async () => ({ refused }) },
        { run: RUN },
      );
      assert.deepEqual(refusalOf(refusedCheck.executed).reason, {
        code: 'run-refused',
        error: refused,
      });
    });
  });

  module('key approvals follow', function () {
    test('a follow starts for the automations the body names, or for every one when it names none', async function (assert) {
      let started: (FollowAutomationKeyApprovalsRequest | undefined)[] = [];
      let host = {
        startKeyApprovalFollow: (
          touched: FollowAutomationKeyApprovalsRequest | undefined,
        ) => {
          started.push(touched);
        },
      };
      resultOf(
        (
          await execute(
            followAutomationKeyApprovalsOnRequest,
            { body: '' },
            host,
          )
        ).executed,
      );
      resultOf(
        (
          await execute(
            followAutomationKeyApprovalsOnRequest,
            {
              body: JSON.stringify({
                automationIds: [AUTOMATION],
                reportChanges: false,
              }),
            },
            host,
          )
        ).executed,
      );
      assert.deepEqual(started, [
        undefined,
        { automationIds: [AUTOMATION], reportChanges: false },
      ]);

      for (let body of [
        'nah',
        '{"automationIds":[]}',
        '{"automationIds":[1]}',
        `{"automationIds":["${AUTOMATION}"],"reportChanges":"no"}`,
      ]) {
        let refused = refusalOf(
          (await execute(followAutomationKeyApprovalsOnRequest, { body }, host))
            .executed,
        );
        assert.deepEqual(refused.reason, { code: 'invalid-input' }, body);
        assert.strictEqual(
          refused.message,
          `the body of ${FOLLOW_AUTOMATION_KEY_APPROVALS_PATH} names no automations as { automationIds: string[] (at least one), reportChanges?: boolean }`,
        );
      }
      assert.strictEqual(started.length, 2, 'no follow starts for those');
    });
  });
});
