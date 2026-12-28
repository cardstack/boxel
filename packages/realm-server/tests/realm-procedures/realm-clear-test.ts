import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type {
  Realm,
  RequestContext,
  RouteFacts,
} from '@cardstack/runtime-common/realm';
import {
  clearRealmCall,
  type RealmClearHost,
} from '@cardstack/runtime-common/realm-procedures/clear';
import {
  refusalOf,
  type ClearanceDraft,
} from '@cardstack/runtime-common/realm-procedures/clearance';
import type { RealmTarget } from '@cardstack/runtime-common/realm-procedures/procedure';
import {
  declined,
  isAclDeclined,
  isRefusal,
  type Declined,
  type Refusal,
} from '@cardstack/runtime-common/realm-procedures/refusal';
import { disclose } from '@cardstack/runtime-common/realm-procedures/disclose';
import type { Requester } from '@cardstack/runtime-common/realm-procedures/requester';
import type { RouteDescriptor } from '@cardstack/runtime-common/router';
import { withDisclosure } from '@cardstack/runtime-common/realm-procedures/disclose';

// The realm's Clear as a free function, against a fake realm: which steps it
// runs, in which order, for each requester state and each posture, and what
// it answers. The realm's own steps are exercised through the HTTP routes in
// realm-endpoints/clear-test.ts and the refusal matrix; here each step's
// answer is the fake's, so only Clear's order and its gates are under test.

const REALM = 'http://realm.test/private/';
const URL_IN_REALM = `${REALM}dir/`;

const READER: Requester = {
  kind: 'user',
  bearer: '@reader:localhost',
  via: 'session',
  limits: {},
};
const ANONYMOUS: Requester = { kind: 'anonymous' };
const INTERNAL: Requester = { kind: 'realm-internal' };
// A capture-URL token beside a call that presented nothing else.
const CAPTURE: Requester = {
  kind: 'capture',
  url: `${REALM}_capture/a.png?token=t`,
  token: { verified: false, failure: 'Error: invalid signature' },
  presented: { kind: 'anonymous' },
};

const READ: RouteDescriptor = {
  name: 'card.read',
  level: 'read',
  posture: {},
};
const WRITE: RouteDescriptor = {
  name: 'card.write',
  level: 'write',
  posture: {},
};
const ADMINISTER: RouteDescriptor = {
  name: 'realm.administer',
  level: 'administer',
  posture: {},
};

function target(url = URL_IN_REALM): RealmTarget {
  return { url };
}

function route(flags: Partial<RouteFacts> = {}): RouteFacts {
  return {
    name: 'fake',
    consumesCoarseOutcome: false,
    coarseReadOnly: false,
    appliesArchivedSeal: false,
    admitsVerifiedNonReaders: false,
    operationalEndpoint: false,
    aclOnly: false,
    takesRunWrites: false,
    ...flags,
  } as RouteFacts;
}

function refusal(reason: Refusal['reason']['code'], kind = 'final'): Refusal {
  return {
    refusal: true,
    kind: kind as Refusal['kind'],
    reason: { code: reason } as Refusal['reason'],
    requester: { kind: 'anonymous' },
    message: reason,
  };
}

interface Fake {
  host: RealmClearHost;
  steps: string[];
  // The URLs Clear asked run admission about.
  admittedRunsAt: string[];
  // The requester Clear opened the call with.
  opened: Requester[];
  context: () => RequestContext;
}

// A realm whose steps answer as `answers` says, recording each step Clear
// runs.
function fakeRealm(
  answers: {
    method?: string;
    automation?: boolean;
    route?: RouteFacts;
    oauthRefusal?: Refusal;
    capturedAs?: string;
    coarse?: 'allowed' | Declined;
    admitsDespite?: boolean;
    policyRefusal?: Refusal;
    sealed?: boolean;
    headRefusal?: Refusal;
    headReadRefusal?: Refusal;
    indexUnavailable?: boolean;
    turnedAway?: boolean;
    runReadOnly?: boolean;
  } = {},
): Fake {
  let steps: string[] = [];
  let admittedRunsAt: string[] = [];
  let opened: Requester[] = [];
  let context: RequestContext | undefined;
  let draft: ClearanceDraft = {};
  let host: RealmClearHost = {
    label: {
      method: answers.method ?? 'GET',
      call: `${answers.method ?? 'GET'} ${URL_IN_REALM}`,
      accept: null,
    },
    automation: answers.automation ?? false,
    realmURL: REALM,
    inRealm: (url) => url.startsWith(REALM),
    localPath: (url) => url.slice(REALM.length),
    open: async (requester) => {
      steps.push('open');
      opened.push(requester);
      context = withDisclosure({
        realm: { url: REALM } as Realm,
        permissions: {},
        ...(requester.kind === 'realm-internal'
          ? { realmInternal: true as const }
          : {}),
      });
      return context;
    },
    close: () => {
      steps.push('close');
    },
    record: (ctx, facts) => {
      Object.assign(draft, facts);
      Object.assign(ctx, facts);
    },
    draft: () => draft,
    admitRun: async (requester, url) => {
      steps.push('admitRun');
      admittedRunsAt.push(url);
      return {
        runId: 'run-1',
        attempt: 1,
        actsAs:
          requester.kind === 'run' ? requester.bearer : '@owner:localhost',
        realm: REALM,
        ownRealm: !answers.runReadOnly,
        readOnly: answers.runReadOnly ?? false,
      } as unknown as NonNullable<RequestContext['automationRun']>;
    },
    route: () => {
      steps.push('route');
      return answers.route ?? route();
    },
    admitConnectSession: async () => undefined,
    admitOAuthCaller: () => {
      steps.push('admitOAuthCaller');
      return answers.oauthRefusal;
    },
    capturedAs: async () => {
      steps.push('capturedAs');
      return answers.capturedAs;
    },
    recordCoarsePermission: async (ctx, level) => {
      steps.push('recordCoarsePermission');
      let coarse = answers.coarse ?? 'allowed';
      if (coarse === 'allowed') {
        host.record(ctx, { coarseAllowed: true });
      } else if (isAclDeclined(coarse)) {
        host.record(ctx, { coarseAllowed: false, coarseRefusal: coarse });
      } else {
        return refusalOf(ctx, level, coarse);
      }
      return undefined;
    },
    isSealed: async () => {
      steps.push('isSealed');
      return answers.sealed ?? false;
    },
    headForNonReader: async () => {
      steps.push('headForNonReader');
      return answers.headRefusal;
    },
    admitsDespiteCoarseRefusal: async () => {
      steps.push('admitsDespiteCoarseRefusal');
      return answers.admitsDespite ?? false;
    },
    refusalUnderPolicy: async () => {
      steps.push('refusalUnderPolicy');
      return answers.policyRefusal;
    },
    headAsksRead: async () => {
      steps.push('headAsksRead');
      return answers.headReadRefusal;
    },
    settleWriteLane: async () => {
      steps.push('settleWriteLane');
      return { coarseDeclined: 'writes', writesRefused: 'actor-required' };
    },
    vouchSession: async (ctx) => {
      steps.push('vouchSession');
      host.record(ctx, { principal: '@vouched:localhost' });
    },
    indexUnavailable: () =>
      answers.indexUnavailable
        ? refusal('index-unavailable', 'final')
        : undefined,
    turnedAway: () =>
      answers.turnedAway
        ? refusal('count-unavailable', 'unauthenticated')
        : undefined,
    grant: () => {
      steps.push('grant');
    },
    warn: () => {},
  };
  return {
    host,
    steps,
    admittedRunsAt,
    opened,
    context: () => {
      if (!context) {
        throw new Error('Clear opened no context');
      }
      return context;
    },
  };
}

module(`realm-procedures/${basename(import.meta.filename)}`, function () {
  module('each requester state', function () {
    test('a session user the ACL allows is cleared at the descriptor’s level', async function (assert) {
      let realm = fakeRealm();
      let outcome = await clearRealmCall(
        READER,
        READ,
        target(),
        'http',
        realm.host,
      );
      assert.false(isRefusal(outcome), 'cleared');
      if (!isRefusal(outcome)) {
        assert.strictEqual(outcome.level, 'read');
        assert.strictEqual(outcome.transport, 'http');
        assert.strictEqual(outcome.requester.kind, 'user');
      }
      assert.deepEqual(realm.steps, [
        'open',
        'route',
        'admitOAuthCaller',
        'recordCoarsePermission',
        'isSealed',
        'grant',
        'close',
      ]);
    });

    test('nobody the ACL refuses is refused as the ACL refused them', async function (assert) {
      let realm = fakeRealm({
        coarse: declined('acl-unauthenticated', 'Missing Authorization header'),
      });
      let outcome = await clearRealmCall(
        ANONYMOUS,
        READ,
        target(),
        'http',
        realm.host,
      );
      assert.true(isRefusal(outcome), 'refused');
      if (isRefusal(outcome)) {
        assert.strictEqual(outcome.kind, 'unauthenticated');
      }
      assert.deepEqual(realm.steps, [
        'open',
        'route',
        'admitOAuthCaller',
        'recordCoarsePermission',
        'refusalUnderPolicy',
        'close',
      ]);
    });

    test('a credential that failed is refused as Clear’s step declined it', async function (assert) {
      let realm = fakeRealm({
        coarse: declined('authentication', 'Token expired'),
      });
      let outcome = await clearRealmCall(
        { kind: 'unidentified' },
        READ,
        target(),
        'http',
        realm.host,
      );
      assert.true(isRefusal(outcome), 'refused');
      if (isRefusal(outcome)) {
        assert.strictEqual(outcome.message, 'Token expired');
      }
    });

    test('a realm-internal call is not judged by the ACL, the OAuth admission or a capture token', async function (assert) {
      let realm = fakeRealm();
      let outcome = await clearRealmCall(
        INTERNAL,
        WRITE,
        target(),
        'http',
        realm.host,
      );
      assert.false(isRefusal(outcome), 'cleared');
      assert.deepEqual(realm.steps, ['open', 'route', 'grant', 'close']);
    });

    test('a run-token call is admitted as its run first, and skips the OAuth admission', async function (assert) {
      let realm = fakeRealm({
        automation: true,
        route: route({ takesRunWrites: true }),
      });
      let outcome = await clearRealmCall(
        {
          kind: 'run',
          bearer: '@owner:localhost',
          run: { id: 'run-1', attempt: 1 },
        },
        WRITE,
        target(),
        'http',
        realm.host,
      );
      assert.false(isRefusal(outcome), 'cleared');
      assert.deepEqual(realm.steps.slice(0, 4), [
        'open',
        'admitRun',
        'route',
        'recordCoarsePermission',
      ]);
      assert.deepEqual(
        realm.admittedRunsAt,
        [URL_IN_REALM],
        'the run is admitted for the URL the call names',
      );
    });

    test('a run’s write to a route that doesn’t stage it is refused, naming the run', async function (assert) {
      let realm = fakeRealm({ automation: true });
      let outcome = await clearRealmCall(
        {
          kind: 'run',
          bearer: '@owner:localhost',
          run: { id: 'run-1', attempt: 1 },
        },
        WRITE,
        target(),
        'http',
        realm.host,
      );
      assert.true(isRefusal(outcome), 'refused');
      if (isRefusal(outcome)) {
        assert.strictEqual(outcome.requester.kind, 'run');
        assert.strictEqual(outcome.effectiveUser, '@owner:localhost');
      }
      assert.false(
        realm.steps.includes('recordCoarsePermission'),
        'the ACL is not asked',
      );
    });

    // A run acts as a direct writer of its realm, which run admission checks
    // first, so these answer only a run the ACL declined after admission
    // found its person a direct writer, and a read-only run that reached a
    // removal: the step stands behind run admission.
    test('a run’s staged write from a person the ACL declined is refused as not a direct writer, last', async function (assert) {
      let realm = fakeRealm({
        automation: true,
        coarse: declined('acl-insufficient', 'Insufficient permissions'),
        route: route({
          takesRunWrites: true,
          consumesCoarseOutcome: true,
          stagesRunWrites: 'write',
        }),
        admitsDespite: true,
      });
      let outcome = await clearRealmCall(
        {
          kind: 'run',
          bearer: '@owner:localhost',
          run: { id: 'run-1', attempt: 1 },
        },
        WRITE,
        target(),
        'http',
        realm.host,
      );
      if (!isRefusal(outcome)) {
        throw new Error('expected a refusal');
      }
      assert.deepEqual(outcome.reason, { code: 'not-a-direct-writer' });
      assert.strictEqual(
        outcome.message,
        "The person this run acts as is not a direct writer of this workspace, so the run's write was not staged",
      );
      assert.strictEqual(outcome.requester.kind, 'run');
      assert.false(realm.steps.includes('grant'), 'nothing is granted');
    });

    test('a read-only run’s removal is refused as a write it can’t stage, naming the path', async function (assert) {
      let realm = fakeRealm({
        automation: true,
        runReadOnly: true,
        route: route({ takesRunWrites: true, stagesRunWrites: 'removal' }),
      });
      let outcome = await clearRealmCall(
        {
          kind: 'run',
          bearer: '@owner:localhost',
          run: { id: 'run-1', attempt: 1 },
        },
        WRITE,
        target(),
        'http',
        realm.host,
      );
      if (!isRefusal(outcome)) {
        throw new Error('expected a refusal');
      }
      assert.deepEqual(outcome.reason, { code: 'run-write-not-staged' });
      assert.strictEqual(
        outcome.message,
        `an automation run may not remove ${URL_IN_REALM.slice(REALM.length)}: it may only read this realm`,
      );
    });

    test('a run’s staged write from a direct writer is cleared, and a route that stages nothing is not asked', async function (assert) {
      for (let stagesRunWrites of ['write', 'removal', undefined] as const) {
        let realm = fakeRealm({
          automation: true,
          route: route({
            takesRunWrites: true,
            ...(stagesRunWrites ? { stagesRunWrites } : {}),
          }),
        });
        let outcome = await clearRealmCall(
          {
            kind: 'run',
            bearer: '@owner:localhost',
            run: { id: 'run-1', attempt: 1 },
          },
          WRITE,
          target(),
          'http',
          realm.host,
        );
        assert.false(
          isRefusal(outcome),
          `${stagesRunWrites ?? 'none'}: cleared`,
        );
      }
    });

    test('an OAuth refusal is final, before the ACL', async function (assert) {
      let refused = refusal('insufficient-scope');
      let realm = fakeRealm({ oauthRefusal: refused });
      let outcome = await clearRealmCall(
        READER,
        READ,
        target(),
        'http',
        realm.host,
      );
      assert.strictEqual(outcome, refused);
      assert.deepEqual(realm.steps, [
        'open',
        'route',
        'admitOAuthCaller',
        'close',
      ]);
    });

    test('a capture-URL token’s user is admitted without the ACL, and named on the clearance', async function (assert) {
      let realm = fakeRealm({ capturedAs: '@captured:localhost' });
      let outcome = await clearRealmCall(
        CAPTURE,
        READ,
        target(),
        'http',
        realm.host,
      );
      assert.false(isRefusal(outcome), 'cleared');
      if (!isRefusal(outcome)) {
        assert.strictEqual(outcome.effectiveUser, '@captured:localhost');
      }
      assert.false(realm.steps.includes('recordCoarsePermission'));
      assert.deepEqual(
        realm.opened,
        [ANONYMOUS],
        'every other step judges the call as its other credential',
      );
    });

    test('a capture-URL token that authorizes nothing falls through to the ACL', async function (assert) {
      let realm = fakeRealm();
      let outcome = await clearRealmCall(
        CAPTURE,
        READ,
        target(),
        'http',
        realm.host,
      );
      assert.false(isRefusal(outcome), 'cleared');
      assert.deepEqual(realm.steps, [
        'open',
        'route',
        'admitOAuthCaller',
        'capturedAs',
        'recordCoarsePermission',
        'isSealed',
        'grant',
        'close',
      ]);
    });

    test('an /mcp call naming a URL outside the realm is an error, before anything is judged', async function (assert) {
      let realm = fakeRealm();
      await assert.rejects(
        clearRealmCall(
          READER,
          READ,
          target('http://elsewhere.test/dir/'),
          'mcp',
          realm.host,
        ),
        /is not in the realm/,
      );
      assert.deepEqual(realm.steps, []);
    });
  });

  module('each posture', function () {
    test('a route that consumes the ACL’s refusal answers a caller it admits despite it', async function (assert) {
      let realm = fakeRealm({
        coarse: declined('acl-insufficient', 'Insufficient permissions'),
        route: route({ consumesCoarseOutcome: true }),
        admitsDespite: true,
      });
      let outcome = await clearRealmCall(
        READER,
        READ,
        target(),
        'http',
        realm.host,
      );
      assert.false(isRefusal(outcome), 'cleared');
    });

    test('a route that consumes the ACL’s refusal still refuses one it does not admit, as the policy words it', async function (assert) {
      let worded = refusal('not-found', 'insufficient');
      let realm = fakeRealm({
        coarse: declined('acl-insufficient', 'Insufficient permissions'),
        route: route({ consumesCoarseOutcome: true }),
        policyRefusal: worded,
      });
      let outcome = await clearRealmCall(
        READER,
        READ,
        target(),
        'http',
        realm.host,
      );
      assert.strictEqual(outcome, worded);
    });

    test('a refusal of administration is never consumed', async function (assert) {
      let realm = fakeRealm({
        coarse: declined('acl-insufficient', 'Insufficient permissions'),
        route: route({ consumesCoarseOutcome: true }),
        admitsDespite: true,
      });
      let outcome = await clearRealmCall(
        READER,
        ADMINISTER,
        target(),
        'http',
        realm.host,
      );
      assert.true(isRefusal(outcome), 'refused');
      assert.false(
        realm.steps.includes('admitsDespiteCoarseRefusal'),
        'the route is not asked',
      );
    });

    test('an archived realm seals a caller the ACL allowed', async function (assert) {
      let realm = fakeRealm({ sealed: true });
      let outcome = await clearRealmCall(
        READER,
        READ,
        target(),
        'http',
        realm.host,
      );
      assert.true(isRefusal(outcome), 'refused');
      if (isRefusal(outcome)) {
        assert.strictEqual(outcome.reason.code, 'archived');
      }
    });

    test('an archived realm hands its seal to a route that applies it, for a caller admitted despite the ACL', async function (assert) {
      let realm = fakeRealm({
        sealed: true,
        coarse: declined('acl-insufficient', 'Insufficient permissions'),
        route: route({
          consumesCoarseOutcome: true,
          appliesArchivedSeal: true,
        }),
        admitsDespite: true,
      });
      let outcome = await clearRealmCall(
        READER,
        READ,
        target(),
        'http',
        realm.host,
      );
      assert.false(isRefusal(outcome), 'cleared');
      if (!isRefusal(outcome)) {
        assert.ok(outcome.seal, 'the route holds the seal');
      }
    });

    test('a non-reader’s HEAD of a coarse read-only route gets the discovery answer', async function (assert) {
      let discovery = disclose(refusal('forbidden', 'insufficient'), {
        as: 'discovery',
      });
      let realm = fakeRealm({
        method: 'HEAD',
        route: route({ coarseReadOnly: true }),
        headRefusal: discovery,
      });
      let outcome = await clearRealmCall(
        READER,
        READ,
        target(),
        'http',
        realm.host,
      );
      assert.strictEqual(outcome, discovery);
    });

    test('a HEAD the route answers with a read’s headers asks the read question after the index check and before the budget', async function (assert) {
      let reads = route({
        consumesCoarseOutcome: true,
        headAsksRead: {
          anonymous: { operations: ['read'], counted: 'once-served' },
        },
      });
      let admitted = fakeRealm({ method: 'HEAD', route: reads });
      let order: string[] = [];
      let { host } = admitted;
      let outcome = await clearRealmCall(ANONYMOUS, READ, target(), 'http', {
        ...host,
        indexUnavailable: (ctx) => {
          order.push('indexUnavailable');
          return host.indexUnavailable(ctx);
        },
        headAsksRead: async (ctx, anonymous) => {
          order.push('headAsksRead');
          return await host.headAsksRead(ctx, anonymous);
        },
        turnedAway: (ctx) => {
          order.push('turnedAway');
          return host.turnedAway(ctx);
        },
      });
      assert.false(isRefusal(outcome), 'a caller it admits is cleared');
      assert.deepEqual(order, [
        'indexUnavailable',
        'headAsksRead',
        'turnedAway',
      ]);

      let discovery: Refusal = {
        ...refusal('authentication-required', 'unauthenticated'),
        shown: { as: 'discovery' },
      };
      let refused = fakeRealm({
        method: 'HEAD',
        route: reads,
        headReadRefusal: discovery,
      });
      assert.strictEqual(
        await clearRealmCall(ANONYMOUS, READ, target(), 'http', refused.host),
        discovery,
        'anyone else gets the discovery answer',
      );

      let get = fakeRealm({ method: 'GET', route: reads });
      await clearRealmCall(READER, READ, target(), 'http', get.host);
      assert.false(
        get.steps.includes('headAsksRead'),
        'a GET of the same route is not asked again',
      );
    });

    test('a route that asks about writes has its write lane settled last, and the clearance carries it', async function (assert) {
      let checks = route({
        consumesCoarseOutcome: true,
        settlesWriteLane: true,
      });
      let admitted = fakeRealm({ route: checks });
      let order: string[] = [];
      let { host } = admitted;
      let outcome = await clearRealmCall(READER, READ, target(), 'http', {
        ...host,
        turnedAway: (ctx) => {
          order.push('turnedAway');
          return host.turnedAway(ctx);
        },
        settleWriteLane: async (ctx) => {
          order.push('settleWriteLane');
          return await host.settleWriteLane(ctx);
        },
      });
      if (isRefusal(outcome)) {
        throw new Error(`expected a clearance, got ${outcome.reason.code}`);
      }
      assert.deepEqual(order, ['turnedAway', 'settleWriteLane']);
      assert.deepEqual(outcome.writeLane, {
        coarseDeclined: 'writes',
        writesRefused: 'actor-required',
      });

      let turnedAway = fakeRealm({ route: checks, turnedAway: true });
      await clearRealmCall(READER, READ, target(), 'http', turnedAway.host);
      assert.false(
        turnedAway.steps.includes('settleWriteLane'),
        'a caller turned away has no lane settled',
      );

      let plain = fakeRealm({ route: route({ consumesCoarseOutcome: true }) });
      let read = await clearRealmCall(
        READER,
        READ,
        target(),
        'http',
        plain.host,
      );
      assert.false(plain.steps.includes('settleWriteLane'), 'another route');
      assert.strictEqual(
        isRefusal(read) ? 'refused' : read.writeLane,
        undefined,
        'its clearance carries no lane',
      );
    });

    test('a route only a run may call refuses anyone else, after every other check', async function (assert) {
      let ownRealmOnly = route({
        admitsOnlyRuns: {
          from: 'own-realm',
          refusal: { title: 'Forbidden', detail: 'Only a run, in its realm' },
        },
      });
      let user = fakeRealm({ route: ownRealmOnly });
      let refused = await clearRealmCall(
        READER,
        READ,
        target(),
        'http',
        user.host,
      );
      if (!isRefusal(refused)) {
        throw new Error('expected a refusal');
      }
      assert.deepEqual(refused.reason, {
        code: 'not-a-run',
        title: 'Forbidden',
      });
      assert.strictEqual(refused.message, 'Only a run, in its realm');
      assert.false(user.steps.includes('grant'), 'nothing is granted');

      // A caller another step refuses hears that step's refusal.
      let notReader = await clearRealmCall(
        READER,
        READ,
        target(),
        'http',
        fakeRealm({ route: ownRealmOnly, indexUnavailable: true }).host,
      );
      assert.deepEqual(
        isRefusal(notReader) ? notReader.reason : undefined,
        { code: 'index-unavailable' },
        'an earlier refusal wins',
      );

      let runCall: Requester = {
        kind: 'run',
        bearer: '@owner:localhost',
        run: { id: 'run-1', attempt: 1 },
      };
      // A run reading another realm is not in its own realm, and writes
      // nothing there.
      for (let from of ['own-realm', 'written-realm'] as const) {
        let elsewhere = await clearRealmCall(
          runCall,
          READ,
          target(),
          'http',
          fakeRealm({
            automation: true,
            runReadOnly: true,
            route: route({
              admitsOnlyRuns: { from, refusal: { detail: 'Only a run' } },
            }),
          }).host,
        );
        assert.deepEqual(
          isRefusal(elsewhere) ? elsewhere.reason : undefined,
          { code: 'not-a-run' },
          `${from}: a read-only run is refused, with no title`,
        );
        let own = await clearRealmCall(
          runCall,
          READ,
          target(),
          'http',
          fakeRealm({
            automation: true,
            route: route({
              admitsOnlyRuns: { from, refusal: { detail: 'Only a run' } },
            }),
          }).host,
        );
        assert.false(
          isRefusal(own),
          `${from}: the run in its realm is cleared`,
        );
      }
    });

    test('a route that reads who is looking has the session vouched for last, and the clearance carries its principal', async function (assert) {
      let vouched = fakeRealm({
        route: route({ consumesCoarseOutcome: true, vouchesSession: true }),
      });
      let outcome = await clearRealmCall(
        READER,
        READ,
        target(),
        'http',
        vouched.host,
      );
      if (isRefusal(outcome)) {
        throw new Error(`expected a clearance, got ${outcome.reason.code}`);
      }
      assert.strictEqual(outcome.principal, '@vouched:localhost');
      assert.deepEqual(vouched.steps.slice(-3), [
        'vouchSession',
        'grant',
        'close',
      ]);

      let refused = fakeRealm({
        route: route({ vouchesSession: true }),
        indexUnavailable: true,
      });
      await clearRealmCall(READER, READ, target(), 'http', refused.host);
      assert.false(
        refused.steps.includes('vouchSession'),
        'a refused caller is not vouched for',
      );

      let plain = fakeRealm();
      let read = await clearRealmCall(
        READER,
        READ,
        target(),
        'http',
        plain.host,
      );
      assert.false(plain.steps.includes('vouchSession'), 'another route');
      assert.strictEqual(
        isRefusal(read) ? 'refused' : read.principal,
        undefined,
        'its clearance carries no principal',
      );
    });

    test('a realm with no index refuses, and a caller turned away is refused, after every other check', async function (assert) {
      let unavailable = await clearRealmCall(
        READER,
        READ,
        target(),
        'http',
        fakeRealm({ indexUnavailable: true }).host,
      );
      assert.true(isRefusal(unavailable), 'no index');
      if (isRefusal(unavailable)) {
        assert.strictEqual(unavailable.kind, 'final');
        assert.deepEqual(unavailable.reason, { code: 'index-unavailable' });
      }
      let turnedAway = await clearRealmCall(
        ANONYMOUS,
        READ,
        target(),
        'http',
        fakeRealm({ turnedAway: true }).host,
      );
      assert.true(isRefusal(turnedAway), 'turned away');
      if (isRefusal(turnedAway)) {
        assert.strictEqual(turnedAway.kind, 'unauthenticated');
        assert.deepEqual(turnedAway.reason, { code: 'count-unavailable' });
      }
    });

    test('a throw that is no refusal goes up, and the call is closed', async function (assert) {
      let realm = fakeRealm();
      let fake = realm.host;
      let host: RealmClearHost = {
        ...fake,
        recordCoarsePermission: async () => {
          realm.steps.push('recordCoarsePermission');
          throw new Error('the database is down');
        },
      };
      await assert.rejects(
        clearRealmCall(READER, READ, target(), 'http', host),
        /the database is down/,
      );
      assert.strictEqual(realm.steps.at(-1), 'close', 'closed');
    });
  });
});
