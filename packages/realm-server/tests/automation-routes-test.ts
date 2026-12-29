import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename, join } from 'path';
import { statSync, utimesSync, writeFileSync } from 'fs';
import { createHmac, randomUUID } from 'crypto';
import type { SuperTest, Test } from 'supertest';
import type { PgAdapter } from '@cardstack/postgres';
import {
  addToCreditsLedger,
  getUserByMatrixUserId,
} from '@cardstack/billing/billing-queries';
import {
  insertPermissions,
  archiveRealm,
  createAutomationRun,
  dbAdapterQuerier,
  getAutomationRun,
  param,
  query,
  recordAIBatch,
  ri,
  rri,
  SupportedMimeType,
  type AutomationRun,
  type DefinitionLookup,
  type QueuePublisher,
  type Realm,
  type SpendCharge,
  type VirtualNetwork,
} from '@cardstack/runtime-common';
import {
  getAutomation,
  waitForKeyApproval,
} from '@cardstack/runtime-common/automations';
import { syncAutomationsAfterIndex } from '@cardstack/runtime-common/automation-index-hook';
import type {
  AutomationKeyApprovalStatus,
  SlotKeyApprovalStatus,
} from '@cardstack/runtime-common/automation-key-approval-status';
import {
  AUTOMATION_CAP_NAMES,
  MANUAL_RUN_TRIGGER,
  type AutomationCaps,
} from '@cardstack/runtime-common/automation-declaration';
import {
  versionKeyOf,
  type CurrentAutomationVersionKey,
} from '@cardstack/runtime-common/automation-key-approval';
import {
  recordAutomationRunVersion,
  startAutomationRunAttempt,
  waitAutomationRun,
} from '@cardstack/runtime-common/automation-runs';
import { saveRunJournal } from '@cardstack/runtime-common/automation-run-journal';
import { pendingDecidedRunCommits } from '@cardstack/runtime-common/run-overlay';
import { readRunDeclaration } from '@cardstack/runtime-common/automation-run-limits';
import { MAX_WEBHOOK_PAYLOAD_CHARS } from '@cardstack/runtime-common/automation-run-command';
import {
  INCREMENTAL_INDEX_JOB_TIMEOUT_SEC,
  indexingConcurrencyGroup,
  makeIncrementalArgsWithCallerMetadata,
  systemInitiatedIndexPriority,
} from '@cardstack/runtime-common/jobs/indexing';
import {
  appendRunLog,
  type RunLogLine,
} from '@cardstack/runtime-common/automation-run-log';
import {
  followAutomationRunLog,
  type AutomationRunLogPage,
} from '@cardstack/runtime-common/automation-run-log-follow';
import {
  AUTOMATION_PAUSE_PATH,
  AUTOMATION_PREVIEW_PATH,
  AUTOMATION_REMOVE_PATH,
  AUTOMATION_RESUME_PATH,
  AUTOMATION_RUN_CANCEL_PATH,
  AUTOMATION_RUN_LOG_PATH,
  AUTOMATION_RUN_NOW_PATH,
  AUTOMATION_SWITCH_ON_PATH,
} from '@cardstack/runtime-common/automation-routes';
import {
  automationFixture,
  createAutomationRunToken,
  createJWT,
  ensureTestUser,
  insertIncomingWebhookRow,
  realmSecretSeed,
  ROOMY_AUTOMATION_CAPS,
  setupPermissionedRealmCached,
  setupSecretsKeyring,
  testAccountStandings,
  setupProcessPricing,
  silentPricingReporter,
  testPricingEnv,
} from './helpers/index.ts';
import { setupCatalogTestSubset } from './helpers/catalog-test-subset.ts';
import { mintOAuthToken } from './helpers/oauth-provider-flow.ts';
import { testOAuthProviderConfig } from './helpers/oauth-provider.ts';
import { oauthIssuer } from '../lib/oauth-provider/registry.ts';
import { secureSessionAuth } from './helpers/secure-session.ts';
import {
  keyApprovalNoticeSendsSettled,
  setKeyApprovalNoticeSender,
} from '../lib/automation-key-approval-notices.ts';
import { KEY_NOTICES_UPDATED_EVENT_TYPE } from '@cardstack/runtime-common/matrix-constants';
import { configureOutbound, resetOutbound } from '../lib/outbound/client.ts';
import { secretsKeyring } from '../lib/secrets-at-rest/index.ts';
import { addUserKey, mintKeyWriteTicket } from '../lib/user-keys.ts';
import { shareKey } from '../lib/key-shares.ts';
import { fillSlots } from '../lib/key-bindings.ts';
import { createJWT as createRealmServerJWT } from '../utils/jwt.ts';
import { checkPricingAtStartup, currentPricing } from '../lib/pricing.ts';

// The realm-server routes a direct writer drives an automation with: the
// switch-on estimate, switch-on, Preview, Run now, pause, resume, remove and
// cancel. Each acts as the session's own user, and answers only a direct
// writer of the realm the request names.

const realmURL = new URL('http://127.0.0.1:4444/automation-routes-test/');
const secureOriginURL = new URL('https://secure.automation-routes.test/secure');
const OWNER = '@automation-routes-owner:localhost';
const WRITER = '@automation-routes-writer:localhost';
const READER = '@automation-routes-reader:localhost';
const REALM_USER = '@node-test_realm:localhost';

const DAILY = 'automation/daily';
const NO_MONTHLY_CAP = 'automation/no-monthly-cap';
const HOOKED = 'automation/hooked';
const BATCHED = 'automation/batched';
const HOOK_PATH = 'whk_routes';
const OUTSIDER = '@automation-routes-outsider:localhost';
// Automations whose daily credit cap the tests reach: one with a webhook
// trigger, whose first run after a resume can start at once, and one whose
// next run is next new year's day.
const CAPPED = 'automation/capped';
const CAPPED_HOOK_PATH = 'whk_routes_capped';
const CAPPED_LATER = 'automation/capped-later';
const DAILY_CAP = 600;
// An automation whose script doesn't parse.
const BROKEN = 'automation/broken';
// An automation declaring an operation whose request carries the payer's
// own key, so each payer needs their own binding for it.
const KEYED = 'automation/keyed';
const VENDOR = 'http://127.0.0.1:4547';
const INBOX = { module: `${realmURL.href}inbox`, name: 'Inbox' };
const inboxModule = `
  import { CardDef } from "@cardstack/base/card-api";
  import { operation } from "@cardstack/base/operations";

  export class Inbox extends CardDef {
    @operation static list = {
      base: 'callApi',
      url: '${VENDOR}/echo/list',
      headers: { authorization: 'Bearer {{userKey}}' },
    };
    @operation static shared = {
      base: 'callApi',
      url: '${VENDOR}/echo/shared',
      headers: { authorization: 'Bearer {{apiKey}}' },
    };
  }
`;
// An automation declaring an operation whose request carries the realm's
// shared key, so the share's key owner approves it.
const SHARED = 'automation/shared';
// An automation declaring two operations whose requests carry the realm's
// shared key, on two card types.
const SHARED_TWO = 'automation/shared-two';
const OUTBOX = { module: `${realmURL.href}outbox`, name: 'Outbox' };
const outboxModule = `
  import { CardDef } from "@cardstack/base/card-api";
  import { operation } from "@cardstack/base/operations";

  export class Outbox extends CardDef {
    @operation static post = {
      base: 'callApi',
      url: '${VENDOR}/echo/post',
      headers: { authorization: 'Bearer {{apiKey}}' },
    };
  }
`;
// An automation declaring the keyed operation first, then one the Inbox
// doesn't define.
const KEYED_THEN_MISSING = 'automation/keyed-then-missing';
// An automation declaring the keyed operation and the shared one, so one
// approval can land while the other is still missing.
const KEYED_AND_SHARED = 'automation/keyed-and-shared';

// The card of the automation declaring two shared-key operations, with the
// operations `operations` declares.
function sharedTwoFixture(
  operations: { type: { module: string; name: string }; names: string[] }[],
) {
  return automationFixture({
    operations,
    path: SHARED_TWO,
    triggers: [
      {
        kind: 'cron',
        label: 'daily',
        expression: '0 9 * * *',
        timeZone: 'UTC',
      },
    ],
  });
}

// The keyed automation's card and script, as the realm starts with them.
function keyedFixture() {
  return automationFixture({
    operations: [{ type: INBOX, names: ['list'] }],
    path: KEYED,
    triggers: [
      {
        kind: 'cron',
        label: 'daily',
        expression: '0 9 * * *',
        timeZone: 'UTC',
      },
    ],
  });
}

module(basename(import.meta.filename), function (hooks) {
  let realm: Realm;
  let dbAdapter: PgAdapter;
  let request: SuperTest<Test>;
  let virtualNetwork: VirtualNetwork;
  let testRealmPath: string;
  let publisher: QueuePublisher;
  // Mounts a realm the server's registry holds, such as one `/_create-realm`
  // made.
  let mountRealm: (url: string) => Promise<Realm | undefined>;

  setupProcessPricing(hooks, 'automation-routes-test');

  setupCatalogTestSubset(hooks);
  // The tests seal incoming webhooks' signing secrets.
  setupSecretsKeyring(hooks);
  setupPermissionedRealmCached(hooks, {
    realmURL,
    secureOriginURL,
    permissions: {
      [OWNER]: ['read', 'write'],
      [WRITER]: ['read', 'write'],
      [READER]: ['read'],
      // The realm's own user, which indexes it.
      [REALM_USER]: ['read', 'write', 'realm-owner'],
    },
    fileSystem: {
      ...automationFixture({
        operations: [],
        path: DAILY,
        triggers: [
          {
            kind: 'cron',
            label: 'daily',
            expression: '0 9 * * *',
            timeZone: 'UTC',
          },
        ],
      }),
      [`${DAILY}-script.js`]: `return 'ok';`,
      'inbox.gts': inboxModule,
      ...keyedFixture(),
      [`${KEYED}-script.js`]: `return 'ok';`,
      ...automationFixture({
        operations: [{ type: INBOX, names: ['shared'] }],
        path: SHARED,
        triggers: [
          {
            kind: 'cron',
            label: 'daily',
            expression: '0 9 * * *',
            timeZone: 'UTC',
          },
        ],
      }),
      [`${SHARED}-script.js`]: `return 'ok';`,
      'outbox.gts': outboxModule,
      ...sharedTwoFixture([
        { type: INBOX, names: ['shared'] },
        { type: OUTBOX, names: ['post'] },
      ]),
      [`${SHARED_TWO}-script.js`]: `return 'ok';`,
      ...automationFixture({
        operations: [{ type: INBOX, names: ['list', 'shared'] }],
        path: KEYED_AND_SHARED,
        triggers: [
          {
            kind: 'cron',
            label: 'daily',
            expression: '0 9 * * *',
            timeZone: 'UTC',
          },
        ],
      }),
      [`${KEYED_AND_SHARED}-script.js`]: `return 'ok';`,
      ...automationFixture({
        operations: [{ type: INBOX, names: ['list', 'nowhere'] }],
        path: KEYED_THEN_MISSING,
        triggers: [
          {
            kind: 'cron',
            label: 'daily',
            expression: '0 9 * * *',
            timeZone: 'UTC',
          },
        ],
      }),
      [`${KEYED_THEN_MISSING}-script.js`]: `return 'ok';`,
      ...automationFixture({
        operations: [],
        path: CAPPED,
        caps: { dailyCredits: DAILY_CAP },
        triggers: [
          {
            kind: 'webhook',
            label: 'deliveries',
            webhookPath: CAPPED_HOOK_PATH,
          },
        ],
      }),
      [`${CAPPED}-script.js`]: `return 'ok';`,
      ...automationFixture({
        operations: [],
        path: CAPPED_LATER,
        caps: { dailyCredits: DAILY_CAP },
        triggers: [
          {
            kind: 'cron',
            label: 'new-year',
            expression: '0 0 1 1 *',
            timeZone: 'UTC',
          },
        ],
      }),
      [`${CAPPED_LATER}-script.js`]: `return 'ok';`,
      ...automationFixture({
        operations: [],
        path: BROKEN,
        triggers: [
          {
            kind: 'cron',
            label: 'daily',
            expression: '0 9 * * *',
            timeZone: 'UTC',
          },
        ],
      }),
      [`${BROKEN}-script.js`]: 'await realm.fs.writeText(\n',
      ...automationFixture({
        operations: [],
        path: BATCHED,
        batchedAI: true,
        triggers: [
          {
            kind: 'cron',
            label: 'daily',
            expression: '0 9 * * *',
            timeZone: 'UTC',
          },
        ],
      }),
      [`${BATCHED}-script.js`]: `return 'ok';`,
      ...automationFixture({
        operations: [],
        path: NO_MONTHLY_CAP,
        caps: { dailyCredits: 50, monthlyCredits: null },
      }),
      ...automationFixture({
        operations: [],
        path: HOOKED,
        triggers: [
          {
            kind: 'cron',
            label: 'daily',
            expression: '0 9 * * *',
            timeZone: 'UTC',
          },
          { kind: 'webhook', label: 'deliveries', webhookPath: HOOK_PATH },
        ],
      }),
      [`${HOOKED}-script.js`]: `return 'ok';`,
    },
    // A Boxel API token reads the automation status as its user does.
    oauthProvider: testOAuthProviderConfig(),
    onRealmSetup(args) {
      realm = args.testRealm;
      dbAdapter = args.dbAdapter;
      request = args.request;
      virtualNetwork = args.virtualNetwork;
      testRealmPath = args.testRealmPath;
      publisher = args.publisher;
      let { testingOnlyReconciler } = args.testRealmServer.testRealmServer;
      mountRealm = (url) => testingOnlyReconciler.lookupOrMount(url);
    },
  });

  function auth(
    user: string,
    claims: { realmAuthority?: true; delegated?: boolean } = {},
  ): string {
    return `Bearer ${createRealmServerJWT(
      { user, sessionRoom: 'test-session', ...claims },
      realmSecretSeed,
    )}`;
  }

  function cardURL(path = DAILY): string {
    return `${realm.url}${path}`;
  }

  function automationId(path = DAILY) {
    return rri(cardURL(path));
  }

  async function post(
    path: string,
    user: string,
    attributes: Record<string, unknown>,
    {
      id = cardURL(),
      type = 'automation',
      authorization = auth(user),
    }: { id?: string; type?: string; authorization?: string } = {},
  ) {
    return await request
      .post(path)
      .set('Authorization', authorization)
      .set('Content-Type', 'application/json')
      .send({
        data: { type, id, attributes: { realm: realm.url, ...attributes } },
      });
  }

  async function switchOn(user = OWNER, path = DAILY) {
    let response = await post(
      AUTOMATION_SWITCH_ON_PATH,
      user,
      { monthlyCredits: ROOMY_AUTOMATION_CAPS.monthlyCredits },
      { id: cardURL(path) },
    );
    if (response.status !== 201) {
      throw new Error(
        `could not switch the automation on: ${response.status} ${response.text}`,
      );
    }
    return response;
  }

  // A run's job is claimed by this process's worker, so a test waits for the
  // run it started to end before the realm is torn down.
  async function ended(runId: string): Promise<AutomationRun> {
    let deadline = Date.now() + 60_000;
    for (;;) {
      let run = await getAutomationRun(dbAdapter, runId);
      if (
        run &&
        (run.state === 'complete' ||
          run.state === 'error' ||
          run.state === 'canceled')
      ) {
        return run;
      }
      if (Date.now() > deadline) {
        throw new Error(`run ${runId} didn't end: ${run?.state}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  // Gives `user` `credits` more credits to spend: enough by default for a
  // run at the roomy caps, whose minimum balance a resume's payer must hold.
  async function fund(user: string, credits = 1_000_000) {
    await ensureTestUser(dbAdapter, user);
    let { id } = (await getUserByMatrixUserId(dbAdapter, user))!;
    await addToCreditsLedger(dbAdapter, {
      userId: id,
      creditAmount: credits,
      creditType: 'extra_credit',
      subscriptionCycleId: null,
    });
  }

  // Charges `credits` to `user` as the automation at `path`'s storage, now,
  // which its daily and monthly credit caps count.
  async function chargeAutomation(user: string, path: string, credits: number) {
    await ensureTestUser(dbAdapter, user);
    let { id: userId } = (await getUserByMatrixUserId(dbAdapter, user))!;
    let charge: SpendCharge = {
      kind: 'storage',
      realm: ri(realm.url),
      automationId: automationId(path),
      day: new Date().toISOString().slice(0, 10),
      pricingVersion: currentPricing()!.version,
    };
    await addToCreditsLedger(dbAdapter, {
      userId,
      creditAmount: -credits,
      creditType: 'extra_credit_used',
      subscriptionCycleId: null,
      charge,
      chargeId: randomUUID(),
    });
  }

  async function keyWriteTicket(
    user: string,
    action: 'add' | 'share' | 'delete' | 'replace',
    { keyId = null }: { keyId?: string | null } = {},
  ) {
    return (
      await mintKeyWriteTicket(dbAdapter, user, {
        action,
        keyId,
        realmURL: action === 'share' ? realmURL.href : null,
        shareId: null,
      })
    ).ticket;
  }

  // Adds a key of `user`'s own, named `name`.
  async function addKey(user: string, name = 'vendor') {
    return await addUserKey(dbAdapter, secretsKeyring(), {
      owner: user,
      name,
      value: `sk-${user.slice(1, 12)}-${name}-routes-key`,
      ticket: await keyWriteTicket(user, 'add'),
    });
  }

  // Adds a key of `user`'s own and shares it in the realm.
  async function shareOwnKey(user: string) {
    let key = await addKey(user);
    return await shareKey(dbAdapter, {
      owner: user,
      realm: realmURL.href,
      keyId: key.id,
      label: `Vendor ${user.slice(1).split(':')[0]}`,
      ticket: await keyWriteTicket(user, 'share', { keyId: key.id }),
    });
  }

  // Approves the Inbox's `operation` as `user`, filling its one slot with
  // `fill`, for automations, as the approval screen does. `automation`
  // names the automation the confirmation also approves, and the version
  // its approver was shown.
  async function approveOperation(
    user: string,
    operation: string,
    fill: { keyId: string } | { shareId: string },
    automation?: { id: string; version: string },
  ) {
    let authorization = await secureSessionAuth(dbAdapter, user);
    let shown = (
      await request
        .get('/_key-bindings/preview')
        .query({
          realm: realmURL.href,
          module: INBOX.module,
          name: INBOX.name,
          operation,
        })
        .set('Authorization', authorization)
    ).body.data.attributes;
    let [slot] = shown.slots;
    return await request
      .post('/_key-bindings')
      .set('Authorization', authorization)
      .set('Origin', secureOriginURL.origin)
      .set('Content-Type', 'application/json')
      .send({
        data: {
          type: 'key-binding-approval',
          attributes: {
            realm: realmURL.href,
            operations: [
              {
                codeRef: INBOX,
                operation,
                expectedDestination: shown.destination,
                slots: {
                  [slot.slot]: {
                    ...fill,
                    expectedFingerprint: slot.fingerprint,
                  },
                },
              },
            ],
            ...(automation ? { automation } : {}),
          },
        },
      });
  }

  // The automation's key approvals, as the switch-on estimate answers them.
  async function keyApprovalsOf(path: string, user = OWNER) {
    let response = await request
      .get(AUTOMATION_SWITCH_ON_PATH)
      .query({ realm: realm.url, automation: cardURL(path) })
      .set('Authorization', auth(user));
    if (response.status !== 200) {
      throw new Error(
        `the estimate answered ${response.status}: ${response.text}`,
      );
    }
    return response.body.data.attributes.keyApprovals;
  }

  // Rewrites the keyed automation's card as the fixture writes it, with its
  // attributes changed by `change`.
  async function editCard(
    path: typeof KEYED,
    change: (attributes: Record<string, unknown>) => void,
  ) {
    let doc = JSON.parse(keyedFixture()[`${path}.json`]);
    change(doc.data.attributes);
    await realm.write(`${path}.json`, JSON.stringify(doc, null, 2));
  }

  // An edit that asks the key's owner again: the automation calls one more
  // operation. `editCard(KEYED, () => {})` reverts it.
  function callsOneMore(attributes: Record<string, unknown>) {
    attributes.operations = [
      { targetType: INBOX, operation: 'list' },
      { targetType: INBOX, operation: 'shared' },
    ];
  }

  // Waits for the automation's row to reach `state`, as an index pass over
  // an edit moves it once the pass commits.
  async function reachesState(path: string, state: string) {
    let deadline = Date.now() + 60_000;
    for (;;) {
      let row = await getAutomation(dbAdapter, automationId(path));
      if (row?.state === state) {
        return row;
      }
      if (Date.now() > deadline) {
        throw new Error(
          `${path} didn't reach ${state}; it is ${row?.state ?? 'not switched on'}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  async function resume(user: string, path = DAILY) {
    return await post(
      AUTOMATION_RESUME_PATH,
      user,
      { monthlyCredits: ROOMY_AUTOMATION_CAPS.monthlyCredits },
      { id: cardURL(path) },
    );
  }

  module('the switch-on estimate', function () {
    test('a direct writer reads the estimate and the monthly cap the card sets', async function (assert) {
      let response = await request
        .get(AUTOMATION_SWITCH_ON_PATH)
        .query({ realm: realm.url, automation: cardURL() })
        .set('Authorization', auth(OWNER));
      assert.strictEqual(response.status, 200, response.text);
      let { data } = response.body;
      assert.strictEqual(data.type, 'automation-estimate');
      assert.strictEqual(data.id, cardURL());
      assert.false(data.attributes.switchedOn, 'it is not switched on yet');
      assert.strictEqual(
        data.attributes.monthlyCredits,
        ROOMY_AUTOMATION_CAPS.monthlyCredits,
        'it names the card’s monthly cap',
      );
      let { estimate } = data.attributes;
      assert.deepEqual(
        estimate.triggers.map((t: { label: string }) => t.label),
        ['daily'],
      );
      assert.ok(
        estimate.unboundedRunsPerMonth >= 28,
        `a daily trigger counts a month of runs (${estimate.unboundedRunsPerMonth})`,
      );
      assert.ok(estimate.credits > 0, 'the estimate prices those runs');
      assert.strictEqual(
        estimate.pricingVersion,
        currentPricing()?.version,
        'at the server’s current prices',
      );
    });

    test('a card that turns on batched AI is estimated with each run’s AI cap counted once, as one that doesn’t', async function (assert) {
      let estimateOf = async (path: string) => {
        let response = await request
          .get(AUTOMATION_SWITCH_ON_PATH)
          .query({ realm: realm.url, automation: cardURL(path) })
          .set('Authorization', auth(OWNER));
        assert.strictEqual(response.status, 200, response.text);
        return response.body.data.attributes.estimate;
      };
      let plain = await estimateOf(DAILY);
      let batched = await estimateOf(BATCHED);
      assert.strictEqual(
        batched.perRun.aiCredits,
        ROOMY_AUTOMATION_CAPS.aiCredits,
        'the AI cap already bounds each batch and its fallback',
      );
      assert.deepEqual(batched.perRun, plain.perRun);
    });

    test('the estimate prices a run’s AI at twice the most its automation’s recent runs spent, leaves AI out before any run has spent on it, and reports the most a run can cost beside it', async function (assert) {
      let estimateOf = async () => {
        let response = await request
          .get(AUTOMATION_SWITCH_ON_PATH)
          .query({ realm: realm.url, automation: cardURL(DAILY) })
          .set('Authorization', auth(OWNER));
        assert.strictEqual(response.status, 200, response.text);
        return response.body.data.attributes.estimate;
      };
      let before = await estimateOf();
      assert.strictEqual(
        before.expectedPerRun.aiCredits,
        0,
        'with no run to learn from, AI is left out, not priced at its cap',
      );
      assert.true(before.aiUnmeasured, 'and the estimate says so');
      assert.true(before.perRun.aiCredits > 0, 'the cap still allows AI');

      let earlier = await createAutomationRun(dbAdapter, {
        automationId: automationId(DAILY),
        realm: ri(realm.url),
        trigger: 'manual',
        slot: randomUUID(),
        actsAs: OWNER,
        dryRun: false,
      });
      await query(dbAdapter, [
        "UPDATE automation_runs SET state = 'complete', finished_at = now(), ai_credits_spent = 7 WHERE id =",
        param(earlier.id),
      ]);
      let after = await estimateOf();
      assert.strictEqual(after.expectedPerRun.aiCredits, 14, 'twice the 7');
      assert.false(after.aiUnmeasured);
      assert.deepEqual(after.perRun, before.perRun, 'the most a run can cost');
      let runs =
        after.unboundedRunsPerMonth +
        after.boundedRunsPerMonth +
        after.onceRuns;
      assert.true(runs > 0, 'the card’s triggers run');
      assert.strictEqual(
        after.credits,
        Math.ceil(after.expectedPerRun.totalCredits * runs),
      );
      assert.true(after.credits > before.credits);
    });

    test('a caller who is not a direct writer is refused', async function (assert) {
      let response = await request
        .get(AUTOMATION_SWITCH_ON_PATH)
        .query({ realm: realm.url, automation: cardURL() })
        .set('Authorization', auth(READER));
      assert.strictEqual(response.status, 403, response.text);
    });

    test('a server without prices answers 503', async function (assert) {
      checkPricingAtStartup(
        'automation-routes-test',
        {},
        silentPricingReporter,
      );
      try {
        let response = await request
          .get(AUTOMATION_SWITCH_ON_PATH)
          .query({ realm: realm.url, automation: cardURL() })
          .set('Authorization', auth(OWNER));
        assert.strictEqual(response.status, 503, response.text);
      } finally {
        checkPricingAtStartup(
          'automation-routes-test',
          testPricingEnv(),
          silentPricingReporter,
        );
      }
    });
  });

  module('switching on', function () {
    test('a direct writer switches the automation on and becomes its payer', async function (assert) {
      let response = await switchOn(OWNER);
      let { data, meta } = response.body;
      assert.strictEqual(data.type, 'automation');
      assert.strictEqual(data.id, cardURL());
      assert.strictEqual(data.attributes.state, 'active');
      assert.true(data.attributes.viewerIsPayer);
      assert.ok(data.attributes.nextRun, 'its daily trigger has a next run');
      assert.ok(meta.estimate.credits > 0, 'it answers the estimate too');
      let row = await getAutomation(dbAdapter, automationId());
      assert.strictEqual(row?.payer, OWNER, 'the caller is the payer');
      assert.strictEqual(
        row?.capsSnapshot.monthlyCredits,
        ROOMY_AUTOMATION_CAPS.monthlyCredits,
        'the snapshot holds the monthly cap the caller agreed to',
      );

      let again = await post(AUTOMATION_SWITCH_ON_PATH, WRITER, {
        monthlyCredits: ROOMY_AUTOMATION_CAPS.monthlyCredits,
      });
      assert.strictEqual(again.status, 409, 'a second switch-on is refused');
      assert.strictEqual(
        (await getAutomation(dbAdapter, automationId()))?.payer,
        OWNER,
        'and the payer stays',
      );
    });

    test("switch-on refuses a webhook trigger naming a webhook the realm can't use", async function (assert) {
      let switchOnHooked = () =>
        post(
          AUTOMATION_SWITCH_ON_PATH,
          OWNER,
          { monthlyCredits: ROOMY_AUTOMATION_CAPS.monthlyCredits },
          { id: cardURL(HOOKED) },
        );
      let unknown = await switchOnHooked();
      assert.strictEqual(unknown.status, 422, unknown.text);
      assert.ok(
        unknown.text.includes(`Boxel has no incoming webhook at`),
        unknown.text,
      );

      let id = await insertIncomingWebhookRow(dbAdapter, {
        username: OUTSIDER,
        webhookPath: HOOK_PATH,
        signingSecret: 'outsider-secret',
      });
      let foreign = await switchOnHooked();
      assert.strictEqual(foreign.status, 422, foreign.text);
      assert.ok(
        foreign.text.includes('doesn’t belong to a realm administrator'),
        foreign.text,
      );
      assert.strictEqual(
        await getAutomation(dbAdapter, automationId(HOOKED)),
        undefined,
        'nothing was switched on',
      );

      await dbAdapter.execute(`DELETE FROM incoming_webhooks WHERE id = $1`, {
        bind: [id],
      });
      await insertIncomingWebhookRow(dbAdapter, {
        username: WRITER,
        webhookPath: HOOK_PATH,
        signingSecret: 'writer-secret',
      });
      let on = await switchOnHooked();
      assert.strictEqual(
        on.status,
        201,
        `another direct writer's webhook is the realm's: ${on.text}`,
      );
    });

    test('switch-on without a monthly cap is refused', async function (assert) {
      let missing = await post(AUTOMATION_SWITCH_ON_PATH, OWNER, {});
      assert.strictEqual(missing.status, 400, missing.text);
      let notANumber = await post(AUTOMATION_SWITCH_ON_PATH, OWNER, {
        monthlyCredits: '100',
      });
      assert.strictEqual(notANumber.status, 400, notANumber.text);
      let otherCap = await post(AUTOMATION_SWITCH_ON_PATH, OWNER, {
        monthlyCredits: ROOMY_AUTOMATION_CAPS.monthlyCredits - 1,
      });
      assert.strictEqual(
        otherCap.status,
        409,
        `a cap other than the card's is refused: ${otherCap.text}`,
      );
      let cardHasNone = await post(
        AUTOMATION_SWITCH_ON_PATH,
        OWNER,
        { monthlyCredits: 50 },
        { id: cardURL(NO_MONTHLY_CAP) },
      );
      assert.strictEqual(
        cardHasNone.status,
        422,
        `a card with no monthly cap can't be switched on: ${cardHasNone.text}`,
      );
      assert.strictEqual(
        await getAutomation(dbAdapter, automationId()),
        undefined,
        'nothing was switched on',
      );
      assert.strictEqual(
        await getAutomation(dbAdapter, automationId(NO_MONTHLY_CAP)),
        undefined,
      );
    });

    test('a caller who is not a direct writer is refused', async function (assert) {
      let response = await post(AUTOMATION_SWITCH_ON_PATH, READER, {
        monthlyCredits: ROOMY_AUTOMATION_CAPS.monthlyCredits,
      });
      assert.strictEqual(response.status, 403, response.text);
      assert.strictEqual(
        await getAutomation(dbAdapter, automationId()),
        undefined,
      );
    });

    test("a session that isn't the user's own is refused", async function (assert) {
      // Both are refused by the session check: a delegated session, and an
      // ordinary session carrying realm authority, which only a render or
      // diagnostic session may carry.
      for (let [claims, status] of [
        [{ realmAuthority: true as const }, 401],
        [{ delegated: true }, 401],
      ] as const) {
        let response = await post(
          AUTOMATION_SWITCH_ON_PATH,
          OWNER,
          { monthlyCredits: ROOMY_AUTOMATION_CAPS.monthlyCredits },
          { authorization: auth(OWNER, claims) },
        );
        assert.strictEqual(
          response.status,
          status,
          `${JSON.stringify(claims)}: ${response.text}`,
        );
      }
      assert.strictEqual(
        await getAutomation(dbAdapter, automationId()),
        undefined,
      );
    });

    test('an automation outside the realm named is refused', async function (assert) {
      let response = await post(
        AUTOMATION_SWITCH_ON_PATH,
        OWNER,
        { monthlyCredits: ROOMY_AUTOMATION_CAPS.monthlyCredits },
        { id: 'http://127.0.0.1:4444/another-realm/automation/daily' },
      );
      assert.strictEqual(response.status, 400, response.text);
    });
  });

  module('webhook deliveries', function (hooks) {
    // The incoming webhook the hooked automation's trigger names, made by a
    // direct writer who isn't the payer.
    const SECRET = 'writer-secret';

    hooks.beforeEach(async function () {
      await insertIncomingWebhookRow(dbAdapter, {
        username: WRITER,
        webhookPath: HOOK_PATH,
        signingSecret: SECRET,
      });
    });

    async function switchOnHooked() {
      await fund(OWNER);
      await switchOn(OWNER, HOOKED);
    }

    async function deliver(deliveryId: string, payload: unknown) {
      let body = JSON.stringify(payload);
      let signature =
        'sha256=' +
        createHmac('sha256', SECRET).update(body, 'utf8').digest('hex');
      return await request
        .post(`/_webhooks/${HOOK_PATH}`)
        .set('Content-Type', 'application/json')
        .set('X-Hub-Signature-256', signature)
        .set('X-GitHub-Delivery', deliveryId)
        .send(body);
    }

    async function runsOfHooked(): Promise<AutomationRun[]> {
      let rows = (await dbAdapter.execute(
        `SELECT id FROM automation_runs WHERE automation_id = $1 ORDER BY created_at`,
        { bind: [automationId(HOOKED)] },
      )) as { id: string }[];
      return (await Promise.all(
        rows.map(({ id }) => getAutomationRun(dbAdapter, id)),
      )) as AutomationRun[];
    }

    test('a delivery starts a run of the webhook trigger with the payload, acting as the payer', async function (assert) {
      await switchOnHooked();
      let payload = { action: 'opened', number: 7 };
      let response = await deliver('delivery-1', payload);
      assert.strictEqual(response.status, 200, response.text);
      assert.strictEqual(response.body.automationRunsStarted, 1);

      let [run, ...others] = await runsOfHooked();
      assert.strictEqual(others.length, 0, 'one run');
      assert.strictEqual(run.trigger, 'deliveries', 'the webhook trigger');
      assert.strictEqual(
        run.slot,
        'delivery:delivery-1',
        "the slot is the delivery's id",
      );
      assert.strictEqual(
        run.actsAs,
        OWNER,
        "it acts as the payer, not the webhook's owner",
      );
      let [job] = (await dbAdapter.execute(
        `SELECT args FROM jobs WHERE args->>'dedupeKey' = $1`,
        {
          bind: [
            `automation:${automationId(HOOKED)}:deliveries:delivery:delivery-1`,
          ],
        },
      )) as { args: { commandInput: Record<string, unknown> } }[];
      assert.deepEqual(
        job?.args.commandInput.webhookPayload,
        payload,
        "the run's job carries the payload",
      );
      let ranAs = await ended(run.id);
      assert.strictEqual(
        ranAs.state,
        'complete',
        `it runs (${ranAs.errorReason}: ${ranAs.errorMessage})`,
      );
    });

    test('a delivery whose body is too large starts a run that ends saying so, without the body', async function (assert) {
      await switchOnHooked();
      let payload = { blob: 'x'.repeat(MAX_WEBHOOK_PAYLOAD_CHARS) };
      let response = await deliver('delivery-too-large', payload);
      assert.strictEqual(response.status, 200, response.text);
      assert.strictEqual(response.body.automationRunsStarted, 1);

      let [run] = await runsOfHooked();
      let [job] = (await dbAdapter.execute(
        `SELECT args FROM jobs WHERE args->>'dedupeKey' = $1`,
        {
          bind: [
            `automation:${automationId(HOOKED)}:deliveries:delivery:delivery-too-large`,
          ],
        },
      )) as { args: { commandInput: Record<string, unknown> } }[];
      assert.strictEqual(
        job?.args.commandInput.webhookPayload,
        undefined,
        "the run's job doesn't carry the body",
      );
      assert.strictEqual(
        job?.args.commandInput.webhookPayloadChars,
        JSON.stringify(payload).length,
        "the run's job carries the body's length",
      );
      let ranAs = await ended(run.id);
      assert.strictEqual(ranAs.state, 'error');
      assert.strictEqual(ranAs.errorReason, 'webhook-payload-too-large');
    });

    test("a delivery whose body is too large ends saying so while an earlier run's commit is still landing", async function (assert) {
      await switchOnHooked();
      let first = await deliver('delivery-earlier', { attempt: 1 });
      assert.strictEqual(first.body.automationRunsStarted, 1, first.text);
      let [earlier] = await runsOfHooked();
      let earlierEnded = await ended(earlier.id);
      // The earlier run decided a commit to a realm that can't be reached,
      // so the commit is still landing when the next run starts.
      await dbAdapter.execute(
        `UPDATE automation_runs SET state = 'error', committed_at = NULL WHERE id = $1`,
        { bind: [earlier.id] },
      );
      await dbAdapter.execute(
        `INSERT INTO automation_run_realm_commits (run_id, realm_url, attempt, decided_at) VALUES ($1, $2, $3, now())`,
        {
          bind: [
            earlier.id,
            'http://127.0.0.1:1/unreachable/',
            earlierEnded.attempt,
          ],
        },
      );
      assert.strictEqual(
        (
          await pendingDecidedRunCommits(dbAdapter, {
            automationId: automationId(HOOKED),
            limit: 5,
          })
        ).length,
        1,
        "the earlier run's commit is still landing",
      );

      let payload = { blob: 'x'.repeat(MAX_WEBHOOK_PAYLOAD_CHARS) };
      let response = await deliver('delivery-too-large-behind', payload);
      assert.strictEqual(response.body.automationRunsStarted, 1, response.text);
      let run = (await runsOfHooked()).find(({ id }) => id !== earlier.id)!;
      let ranAs = await ended(run.id);
      assert.strictEqual(ranAs.state, 'error');
      assert.strictEqual(
        ranAs.errorReason,
        'webhook-payload-too-large',
        'the run says the body was too large, not that it waited on the earlier commit',
      );
    });

    test('a redelivery joins the run the first delivery started', async function (assert) {
      await switchOnHooked();
      let first = await deliver('delivery-2', { attempt: 1 });
      assert.strictEqual(first.body.automationRunsStarted, 1, first.text);
      let again = await deliver('delivery-2', { attempt: 2 });
      assert.strictEqual(again.status, 200, again.text);
      assert.strictEqual(again.body.automationRunsStarted, 0);
      let runs = await runsOfHooked();
      assert.strictEqual(runs.length, 1, 'no second run');
      await ended(runs[0].id);
      let late = await deliver('delivery-2', { attempt: 3 });
      assert.strictEqual(late.body.automationRunsStarted, 0, late.text);
      assert.strictEqual(
        (await runsOfHooked()).length,
        1,
        'a redelivery after the run ended starts nothing either',
      );
    });

    test('a paused automation takes no delivery', async function (assert) {
      await switchOnHooked();
      let paused = await post(
        AUTOMATION_PAUSE_PATH,
        OWNER,
        {},
        { id: cardURL(HOOKED) },
      );
      assert.strictEqual(paused.status, 200, paused.text);
      let response = await deliver('delivery-3', { paused: true });
      assert.strictEqual(response.status, 200, response.text);
      assert.strictEqual(response.body.automationRunsStarted, 0);
      assert.deepEqual(await runsOfHooked(), [], 'no run');
    });

    test('a delivery to a webhook whose owner lost write pauses the automation and starts no run', async function (assert) {
      await switchOnHooked();
      await dbAdapter.execute(
        `DELETE FROM realm_user_permissions WHERE username = $1 AND realm_url = $2`,
        { bind: [WRITER, realm.url] },
      );
      let response = await deliver('delivery-4', { foreign: true });
      assert.strictEqual(response.status, 200, response.text);
      assert.strictEqual(response.body.automationRunsStarted, 0);
      assert.deepEqual(await runsOfHooked(), [], 'no run');
      let automation = await getAutomation(dbAdapter, automationId(HOOKED));
      assert.strictEqual(automation?.state, 'paused');
      assert.strictEqual(automation?.pauseReason, 'webhook-owner-lost-access');
    });

    test('an automation whose snapshot has no webhookPaths takes no delivery, even to a webhook its card names', async function (assert) {
      await switchOnHooked();
      await dbAdapter.execute(
        `UPDATE automations SET caps_snapshot = caps_snapshot - 'webhookPaths' WHERE automation_id = $1`,
        { bind: [automationId(HOOKED)] },
      );
      let response = await deliver('delivery-6', { unagreed: true });
      assert.strictEqual(response.status, 200, response.text);
      assert.strictEqual(response.body.automationRunsStarted, 0);
      assert.deepEqual(await runsOfHooked(), [], 'no run');
    });

    test('an automation that is off takes no delivery', async function (assert) {
      let response = await deliver('delivery-5', { off: true });
      assert.strictEqual(response.status, 200, response.text);
      assert.strictEqual(response.body.automationRunsStarted, 0);
      assert.deepEqual(await runsOfHooked(), []);
    });

    // Makes every automation take of a delivery fail, by refusing the run
    // row the take inserts, for the length of `fn`.
    async function whileRunsAreRefused(fn: () => Promise<void>) {
      await dbAdapter.execute(
        `CREATE OR REPLACE FUNCTION refuse_automation_run() RETURNS trigger AS $$
         BEGIN RAISE EXCEPTION 'the test refuses every automation run'; END
         $$ LANGUAGE plpgsql`,
      );
      await dbAdapter.execute(
        `CREATE TRIGGER refuse_automation_run BEFORE INSERT ON automation_runs
         FOR EACH ROW EXECUTE FUNCTION refuse_automation_run()`,
      );
      try {
        await fn();
      } finally {
        await dbAdapter.execute(
          `DROP TRIGGER IF EXISTS refuse_automation_run ON automation_runs`,
        );
        await dbAdapter.execute(
          `DROP FUNCTION IF EXISTS refuse_automation_run()`,
        );
      }
    }

    test('a delivery with the sender’s id that no automation could take, and that enqueued no command, answers 500', async function (assert) {
      await switchOnHooked();
      await whileRunsAreRefused(async () => {
        let response = await deliver('delivery-7', { refused: true });
        assert.strictEqual(
          response.status,
          500,
          'the sender delivers it again',
        );
      });
      assert.deepEqual(await runsOfHooked(), [], 'no run');
      let again = await deliver('delivery-7', { refused: false });
      assert.strictEqual(again.status, 200, again.text);
      assert.strictEqual(
        again.body.automationRunsStarted,
        1,
        'the redelivery starts the run',
      );
      await ended((await runsOfHooked())[0].id);
    });

    test('a delivery with no id from the sender answers 200 when no automation could take it', async function (assert) {
      await switchOnHooked();
      let body = JSON.stringify({ unnamed: true });
      let signature =
        'sha256=' +
        createHmac('sha256', SECRET).update(body, 'utf8').digest('hex');
      await whileRunsAreRefused(async () => {
        let response = await request
          .post(`/_webhooks/${HOOK_PATH}`)
          .set('Content-Type', 'application/json')
          .set('X-Hub-Signature-256', signature)
          .send(body);
        assert.strictEqual(
          response.status,
          200,
          'a redelivery would get a new id and start a second run, so the sender is not asked to deliver again',
        );
        assert.strictEqual(response.body.automationRunsStarted, 0);
      });
    });

    test('a delivery that enqueued a command answers 200 when no automation could take it', async function (assert) {
      await switchOnHooked();
      let [webhook] = (await dbAdapter.execute(
        `SELECT id FROM incoming_webhooks WHERE webhook_path = $1`,
        { bind: [HOOK_PATH] },
      )) as { id: string }[];
      await dbAdapter.execute(
        `INSERT INTO webhook_commands (id, incoming_webhook_id, command, command_filter, created_at, updated_at)
         VALUES ($1, $2, $3, NULL, NOW(), NOW())`,
        {
          bind: [
            randomUUID(),
            webhook.id,
            'http://test-realm/commands/process-github-event',
          ],
        },
      );
      await whileRunsAreRefused(async () => {
        let response = await deliver('delivery-8', { withCommand: true });
        assert.strictEqual(
          response.status,
          200,
          'a redelivery would enqueue the command twice, so the sender is not asked to deliver again',
        );
        assert.strictEqual(response.body.commandsExecuted, 1);
        assert.strictEqual(response.body.automationRunsStarted, 0);
      });
    });
  });

  module('pause, resume and remove', function () {
    test('a direct writer pauses, resumes and removes an automation', async function (assert) {
      await switchOn(OWNER);
      await fund(WRITER);

      let paused = await post(AUTOMATION_PAUSE_PATH, WRITER, {});
      assert.strictEqual(paused.status, 200, paused.text);
      assert.strictEqual(paused.body.data.attributes.state, 'paused');
      assert.strictEqual(paused.body.data.attributes.pauseReason, 'requested');
      assert.false(paused.body.data.attributes.viewerIsPayer);
      assert.strictEqual(
        (await post(AUTOMATION_PAUSE_PATH, WRITER, {})).status,
        409,
        'pausing a paused automation is refused',
      );

      let noCap = await post(AUTOMATION_RESUME_PATH, WRITER, {});
      assert.strictEqual(noCap.status, 400, 'resume names the monthly cap');
      let resumed = await post(AUTOMATION_RESUME_PATH, WRITER, {
        monthlyCredits: ROOMY_AUTOMATION_CAPS.monthlyCredits,
      });
      assert.strictEqual(resumed.status, 200, resumed.text);
      assert.strictEqual(resumed.body.data.attributes.state, 'active');
      assert.true(
        resumed.body.data.attributes.viewerIsPayer,
        'whoever resumes becomes the payer',
      );
      assert.strictEqual(
        (await getAutomation(dbAdapter, automationId()))?.payer,
        WRITER,
      );
      assert.strictEqual(
        (
          await post(AUTOMATION_RESUME_PATH, WRITER, {
            monthlyCredits: ROOMY_AUTOMATION_CAPS.monthlyCredits,
          })
        ).status,
        409,
        'resuming an active automation is refused',
      );

      let removed = await post(AUTOMATION_REMOVE_PATH, OWNER, {});
      assert.strictEqual(removed.status, 200, removed.text);
      assert.strictEqual(
        await getAutomation(dbAdapter, automationId()),
        undefined,
        'the row is gone',
      );
      assert.strictEqual(
        (await post(AUTOMATION_PAUSE_PATH, OWNER, {})).status,
        404,
        'an automation that is not switched on has nothing to pause',
      );
    });

    test('a pause leaves a run that waits on a batch waiting, a resume makes the resumer the run’s identity, and a remove cancels the run', async function (assert) {
      await switchOn(OWNER);
      await fund(WRITER);
      // A run whose first pass sent its AI requests as a batch due back in an
      // hour, so no resume or tick starts its next pass during the test.
      let run = await createAutomationRun(dbAdapter, {
        automationId: automationId(),
        realm: ri(realm.url),
        trigger: 'manual',
        slot: randomUUID(),
        actsAs: OWNER,
        dryRun: false,
      });
      await startAutomationRunAttempt(dbAdapter, run.id, 1);
      let batchId = `batch_${randomUUID()}`;
      await recordAIBatch(dbAdapter, {
        batchId,
        runId: run.id,
        actsAs: OWNER,
        realm: ri(realm.url),
        automationId: automationId(),
        model: 'openai/gpt-4.1-mini',
        requestCount: 1,
        estimatedUsd: 0.01,
        runAIReservation: `reservation-${batchId}`,
        reservedCredits: 2,
        deadline: new Date(Date.now() + 60 * 60 * 1000),
        expiresAt: null,
        state: 'in_progress',
      });
      await saveRunJournal(dbAdapterQuerier(dbAdapter), run.id, [
        {
          method: 'resolve',
          args: JSON.stringify([{ prompt: 'Summarize the day' }]),
          customId: 'request-0',
        },
      ]);
      await waitAutomationRun(dbAdapter, run.id, 1, {
        runId: run.id,
        scheduledAt: new Date().toISOString(),
        dryRun: false,
        triggerKind: 'manual',
      });

      let paused = await post(AUTOMATION_PAUSE_PATH, WRITER, {});
      assert.strictEqual(paused.status, 200, paused.text);
      assert.deepEqual(
        [
          (await getAutomationRun(dbAdapter, run.id))?.state,
          (await getAutomationRun(dbAdapter, run.id))?.actsAs,
        ],
        ['waiting', OWNER],
        'the pause leaves the run waiting on its batch',
      );

      let resumed = await resume(WRITER);
      assert.strictEqual(resumed.status, 200, resumed.text);
      let afterResume = await getAutomationRun(dbAdapter, run.id);
      assert.deepEqual(
        [afterResume?.state, afterResume?.actsAs],
        ['waiting', WRITER],
        'the run acts as the person who resumed, and waits on its batch until the batch is due',
      );
      let [batch] = await query(dbAdapter, [
        'SELECT acts_as FROM ai_batches WHERE batch_id =',
        param(batchId),
      ]);
      assert.strictEqual(
        batch?.acts_as,
        OWNER,
        'the batch stays billed to whom the run acted as when it sent the batch',
      );

      let removed = await post(AUTOMATION_REMOVE_PATH, OWNER, {});
      assert.strictEqual(removed.status, 200, removed.text);
      assert.strictEqual(
        (await getAutomationRun(dbAdapter, run.id))?.state,
        'canceled',
        'the remove cancels the waiting run',
      );
    });

    test('a caller who is not a direct writer is refused', async function (assert) {
      await switchOn(OWNER);
      for (let [path, attributes] of [
        [AUTOMATION_PAUSE_PATH, {}],
        [
          AUTOMATION_RESUME_PATH,
          { monthlyCredits: ROOMY_AUTOMATION_CAPS.monthlyCredits },
        ],
        [AUTOMATION_REMOVE_PATH, {}],
      ] as const) {
        let response = await post(path, READER, attributes);
        assert.strictEqual(response.status, 403, `${path}: ${response.text}`);
      }
      let row = await getAutomation(dbAdapter, automationId());
      assert.strictEqual(row?.state, 'active', 'the automation is untouched');
      assert.strictEqual(row?.payer, OWNER);
    });
  });

  module('key approvals at switch-on', function (hooks) {
    hooks.beforeEach(function () {
      configureOutbound({ devAllowlist: ['127.0.0.1', 'localhost'] });
    });
    hooks.afterEach(function () {
      resetOutbound();
    });

    function operationStates(keyApprovals: {
      operations: {
        operation: string;
        state: string;
        missing?: {
          slot: string;
          canApprove: string;
          shares?: { id: string; label: string; owner: string | null }[];
        }[];
      }[];
    }) {
      return keyApprovals.operations.map(({ operation, state, missing }) => ({
        operation,
        state,
        ...(missing ? { missing } : {}),
      }));
    }

    // Switches the keyed automation on as the owner and approves the owner's
    // own key for it, naming the version switch-on answered.
    async function switchOnApproved(path = KEYED) {
      let shown = (await switchOn(OWNER, path)).body.meta.keyApprovals;
      if (path === KEYED) {
        await approveOwnKey(OWNER, shown.version);
      }
      return await reachesState(path, 'active');
    }

    async function approveOwnKey(user: string, version: string) {
      let key = await addKey(user);
      let approved = await approveOperation(
        user,
        'list',
        { keyId: key.id },
        { id: cardURL(KEYED), version },
      );
      if (approved.status !== 201) {
        throw new Error(
          `approving list answered ${approved.status}: ${approved.text}`,
        );
      }
      return approved;
    }

    // A run of the automation at `path` acting as `actsAs`, whose attempt
    // read the automation at `version` (the current version, or a
    // confirmation as switch-on answers it, `versionOfConfirmation`), and the
    // operations its card declares now, and recorded them. `manual` makes it
    // a Preview's or a Run now's.
    async function runReading(
      path: string,
      actsAs: string,
      version: string | CurrentAutomationVersionKey,
      { manual = false }: { manual?: boolean } = {},
    ) {
      let { token, run } = await createAutomationRunToken(
        dbAdapter,
        realm,
        actsAs,
        { automation: path },
      );
      if (manual) {
        await dbAdapter.execute(
          `UPDATE automation_runs SET trigger = $1 WHERE id = $2`,
          { bind: [MANUAL_RUN_TRIGGER, run.id] },
        );
      }
      let read = await readRunDeclaration({
        dbAdapter,
        definitionLookup: {} as DefinitionLookup,
        virtualNetwork,
        automationId: automationId(path),
      });
      if (!read.ok) {
        throw new Error(`the card doesn't read: ${read.message}`);
      }
      let recorded = await recordAutomationRunVersion(
        dbAdapter,
        run.id,
        run.attempt!,
        typeof version === 'string' ? versionOfConfirmation(version) : version,
        read.declaration.operations,
      );
      return { token, run: recorded! };
    }

    // The version a confirmation names (`confirmationOf`): its capability
    // key and each cap, in `AUTOMATION_CAP_NAMES` order.
    function versionOfConfirmation(
      confirmation: string,
    ): CurrentAutomationVersionKey {
      let [key, ...caps] = confirmation.split('.');
      let ceilings = Object.fromEntries(
        AUTOMATION_CAP_NAMES.map((name, i) => [
          name,
          caps[i] === 'none' ? null : Number(caps[i]),
        ]),
      ) as unknown as AutomationCaps;
      // A confirmation names only the scope key; the run records it for
      // the previous release too.
      return { capability: { key, caps: ceilings }, legacyCapabilityKey: key };
    }

    // The automation at `path` as the realm reads it now, with `payer` as
    // its payer.
    async function versionRead(
      path: string,
      payer: string,
    ): Promise<CurrentAutomationVersionKey> {
      let read = await readRunDeclaration({
        dbAdapter,
        definitionLookup: {} as DefinitionLookup,
        virtualNetwork,
        automationId: automationId(path),
      });
      if (!read.ok) {
        throw new Error(`the card doesn't read: ${read.message}`);
      }
      let version = await realm.automationVersionOf({
        declaration: read.declaration,
        payer,
      });
      return await versionKeyOf(version!);
    }

    // The realm's answer to the run's admission request.
    async function admit(token: string) {
      let response = (await realm.handleAutomation(
        new Request(`${realm.url}_run-admission`, {
          headers: {
            Accept: 'application/vnd.api+json',
            Authorization: `Bearer ${token}`,
          },
        }),
      ))!;
      return (await response.json()).data.attributes;
    }

    // Runs the index hook over the keyed card, as the pass after an edit
    // does, and answers what it did to the automation.
    async function syncAfterEdit() {
      let synced = await syncAutomationsAfterIndex({
        dbAdapter,
        definitionLookup: {} as DefinitionLookup,
        virtualNetwork,
        realmURL: realm.url,
        touched: [`${cardURL(KEYED)}.json`],
        readFile: async (url) =>
          url === `${cardURL(KEYED)}-script.js` ? `return 'ok';` : undefined,
      });
      return synced.get(automationId(KEYED));
    }

    test('an automation that needs no key switches on active, its operations all approved', async function (assert) {
      let response = await switchOn(OWNER, DAILY);
      assert.strictEqual(response.body.data.attributes.state, 'active');
      assert.true(response.body.meta.keyApprovals.approved);
      assert.deepEqual(response.body.meta.keyApprovals.operations, []);
    });

    test('a switch-on whose key approvals the realm can’t check, its script unreadable, is refused', async function (assert) {
      await realm.delete(`${KEYED}-script.js`);
      let response = await post(
        AUTOMATION_SWITCH_ON_PATH,
        OWNER,
        { monthlyCredits: ROOMY_AUTOMATION_CAPS.monthlyCredits },
        { id: cardURL(KEYED) },
      );
      assert.strictEqual(response.status, 422, response.text);
      assert.strictEqual(
        await getAutomation(dbAdapter, automationId(KEYED)),
        undefined,
        'nothing is switched on',
      );
    });

    test('a missing approval the payer can give: the automation switches on waiting, with no next run and nothing enqueued', async function (assert) {
      let response = await switchOn(OWNER, KEYED);
      assert.strictEqual(
        response.body.data.attributes.state,
        'waiting-for-key-approval',
      );
      assert.strictEqual(response.body.data.attributes.nextRun, null);
      let { keyApprovals } = response.body.meta;
      assert.false(keyApprovals.approved);
      assert.strictEqual(typeof keyApprovals.version, 'string');
      assert.deepEqual(operationStates(keyApprovals), [
        {
          operation: 'list',
          state: 'missing',
          missing: [{ slot: 'userKey', canApprove: 'payer' }],
        },
      ]);
      let row = await getAutomation(dbAdapter, automationId(KEYED));
      assert.strictEqual(row?.state, 'waiting-for-key-approval');
      assert.strictEqual(row?.nextRun, null);
      let [{ n }] = await dbAdapter.execute(
        `SELECT COUNT(*)::int AS n FROM automation_runs WHERE automation_id = $1`,
        { bind: [automationId(KEYED)] },
      );
      assert.strictEqual(n, 0, 'nothing is enqueued while it waits');
    });

    test('a binding approved without naming the automation still leaves the automation waiting for the key owner’s approval of it', async function (assert) {
      let key = await addKey(OWNER);
      let approved = await approveOperation(OWNER, 'list', { keyId: key.id });
      assert.strictEqual(approved.status, 201, approved.text);
      let response = await switchOn(OWNER, KEYED);
      assert.strictEqual(
        response.body.data.attributes.state,
        'waiting-for-key-approval',
      );
      assert.deepEqual(operationStates(response.body.meta.keyApprovals), [
        {
          operation: 'list',
          state: 'missing',
          missing: [{ slot: 'userKey', canApprove: 'payer' }],
        },
      ]);
    });

    test('a missing approval another key owner must give, and one the payer gives for their own share', async function (assert) {
      let writers = await shareOwnKey(WRITER);
      let response = await switchOn(OWNER, SHARED);
      assert.strictEqual(
        response.body.data.attributes.state,
        'waiting-for-key-approval',
      );
      assert.deepEqual(operationStates(response.body.meta.keyApprovals), [
        {
          operation: 'shared',
          state: 'missing',
          missing: [
            {
              slot: 'apiKey',
              canApprove: 'another-key-owner',
              shares: [
                {
                  id: writers.id,
                  label: 'Vendor automation-routes-writer',
                  owner: WRITER,
                },
              ],
            },
          ],
        },
      ]);

      let owners = await shareOwnKey(OWNER);
      assert.deepEqual(
        operationStates(await keyApprovalsOf(SHARED)),
        [
          {
            operation: 'shared',
            state: 'missing',
            missing: [
              {
                slot: 'apiKey',
                canApprove: 'payer',
                shares: [
                  {
                    id: owners.id,
                    label: 'Vendor automation-routes-owner',
                    owner: OWNER,
                  },
                ],
              },
            ],
          },
        ],
        'a share whose key the payer owns is the payer’s to approve',
      );
    });

    test('a share’s owner is named only to a caller ADR 011 lets see them', async function (assert) {
      let share = await shareOwnKey(WRITER);
      await switchOn(OWNER, SHARED);
      await dbAdapter.execute(
        `UPDATE key_shares SET owner = $1 WHERE id = $2`,
        { bind: [OUTSIDER, share.id] },
      );
      let [missing] = (await keyApprovalsOf(SHARED)).operations[0].missing;
      assert.strictEqual(missing.canApprove, 'another-key-owner');
      assert.deepEqual(
        missing.shares,
        [
          {
            id: share.id,
            label: 'Vendor automation-routes-writer',
            owner: null,
          },
        ],
        'the share is named, its owner is not',
      );
    });

    test('an automation’s approval batch holds the missing approvals the caller can give, and the confirmation makes the automation active', async function (assert) {
      let shown = (await switchOn(OWNER, KEYED)).body.meta.keyApprovals;
      let key = await addKey(OWNER);
      let authorization = await secureSessionAuth(dbAdapter, OWNER);
      let asked = await request
        .post('/_key-bindings/batch')
        .set('Authorization', authorization)
        .set('Content-Type', 'application/vnd.api+json')
        .send({
          data: {
            type: 'key-binding-batch',
            attributes: { automation: cardURL(KEYED) },
          },
        });
      assert.strictEqual(asked.status, 200, asked.text);
      let batch = asked.body.data.attributes;
      assert.deepEqual(batch.automation, {
        id: cardURL(KEYED),
        version: shown.version,
      });
      let [{ limits }] = batch.automations;
      assert.strictEqual(limits.length, 8, 'the batch lists every cap');
      assert.true(
        limits.every(
          (l: { approved?: unknown; raised: boolean; text: string }) =>
            l.approved === undefined && !l.raised && l.text.length > 0,
        ),
        'a first approval has no earlier ceiling to compare with',
      );
      let operations = batch.groups.flatMap(
        (g: { operations: unknown[] }) => g.operations,
      );
      assert.deepEqual(
        operations.map(
          (o: {
            name: string;
            key: string;
            card: { exportName: string };
            slots: { slot: string; status: string }[];
          }) => [
            o.name,
            o.card.exportName,
            o.slots.map((s) => `${s.slot}:${s.status}`),
          ],
        ),
        [['list', 'Inbox', ['1.userKey:new']]],
        'the operation the automation is missing, on its own card type, its slot chosen apart from other card types’',
      );
      assert.strictEqual(operations[0].slots[0].token, 'userKey');
      assert.deepEqual(batch.fillers.automations['1.userKey'], [key.id]);

      let other = await request
        .post('/_key-bindings/batch')
        .set('Authorization', await secureSessionAuth(dbAdapter, WRITER))
        .set('Content-Type', 'application/vnd.api+json')
        .send({
          data: {
            type: 'key-binding-batch',
            attributes: { automation: cardURL(KEYED) },
          },
        });
      assert.strictEqual(other.status, 200, other.text);
      assert.deepEqual(
        other.body.data.attributes.groups,
        [],
        'the payer’s own key is nobody else’s to approve',
      );

      let approved = await approveOperation(
        OWNER,
        'list',
        { keyId: key.id },
        { id: cardURL(KEYED), version: batch.automation.version },
      );
      assert.strictEqual(approved.status, 201, approved.text);
      await reachesState(KEYED, 'active');
      let again = await request
        .post('/_key-bindings/batch')
        .set('Authorization', authorization)
        .set('Content-Type', 'application/vnd.api+json')
        .send({
          data: {
            type: 'key-binding-batch',
            attributes: { automation: cardURL(KEYED) },
          },
        });
      assert.deepEqual(
        again.body.data.attributes.groups,
        [],
        'nothing is left once the approval lands',
      );
    });

    test('a binding approved without naming the automation is in the automation’s batch as approved for cards, not yet for the automation', async function (assert) {
      let key = await addKey(OWNER);
      let approved = await approveOperation(OWNER, 'list', { keyId: key.id });
      assert.strictEqual(approved.status, 201, approved.text);
      await switchOn(OWNER, KEYED);
      let asked = await request
        .post('/_key-bindings/batch')
        .set('Authorization', await secureSessionAuth(dbAdapter, OWNER))
        .set('Content-Type', 'application/vnd.api+json')
        .send({
          data: {
            type: 'key-binding-batch',
            attributes: { automation: cardURL(KEYED) },
          },
        });
      assert.strictEqual(asked.status, 200, asked.text);
      let [operation] = asked.body.data.attributes.groups[0].operations;
      assert.strictEqual(operation.status, 'automation');
      assert.strictEqual(operation.slots[0].approved.keyId, key.id);
    });

    test('a share owner’s batch for an automation holds the slots the owner’s share fills, and approving the batch makes the automation active', async function (assert) {
      let share = await shareOwnKey(WRITER);
      await switchOn(OWNER, SHARED);
      let ask = async (attributes: Record<string, unknown>) =>
        await request
          .post('/_key-bindings/batch')
          .set('Authorization', await secureSessionAuth(dbAdapter, WRITER))
          .set('Content-Type', 'application/vnd.api+json')
          .send({ data: { type: 'key-binding-batch', attributes } });
      let asked = await ask({ automation: cardURL(SHARED) });
      assert.strictEqual(asked.status, 200, asked.text);
      let batch = asked.body.data.attributes;
      let [operation] = batch.groups.flatMap(
        (g: { operations: unknown[] }) => g.operations,
      );
      assert.strictEqual(operation.name, 'shared');
      assert.deepEqual(
        operation.slots.map((s: { slot: string; token: string }) => [
          s.slot,
          s.token,
        ]),
        [['1.apiKey', 'apiKey']],
      );
      assert.deepEqual(batch.fillers.automations['1.apiKey'], [share.id]);

      let weighed = await ask({
        automation: cardURL(SHARED),
        operations: [operation.key],
      });
      assert.strictEqual(weighed.status, 200, weighed.text);
      assert.deepEqual(
        weighed.body.data.attributes.fillers.automations['1.apiKey'],
        [share.id],
        'the operations filter names an operation by its key',
      );

      let approved = await approveOperation(
        WRITER,
        'shared',
        { shareId: share.id },
        { id: cardURL(SHARED), version: batch.automation.version },
      );
      assert.strictEqual(approved.status, 201, approved.text);
      await reachesState(SHARED, 'active');
    });

    test('one batch holds several automations’ missing approvals once, and one confirmation approves them all', async function (assert) {
      let share = await shareOwnKey(WRITER);
      await switchOn(OWNER, SHARED);
      await switchOn(OWNER, KEYED_AND_SHARED);
      let authorization = await secureSessionAuth(dbAdapter, WRITER);
      let asked = await request
        .post('/_key-bindings/batch')
        .set('Authorization', authorization)
        .set('Content-Type', 'application/vnd.api+json')
        .send({
          data: {
            type: 'key-binding-batch',
            attributes: {
              automations: [cardURL(SHARED), cardURL(KEYED_AND_SHARED)],
            },
          },
        });
      assert.strictEqual(asked.status, 200, asked.text);
      let batch = asked.body.data.attributes;
      let operations = batch.groups.flatMap(
        (g: { operations: { name: string }[] }) => g.operations,
      );
      assert.deepEqual(
        operations.map((o: { name: string }) => o.name),
        ['shared'],
        'the operation both automations declare is shown once, and the payer’s own key is left out',
      );
      assert.strictEqual(batch.automation, undefined);
      assert.deepEqual(
        batch.automations.map((a: { id: string }) => a.id).sort(),
        [cardURL(KEYED_AND_SHARED), cardURL(SHARED)].sort(),
      );
      assert.true(
        batch.automations.every(
          (a: { changes: { first: boolean } }) => a.changes.first,
        ),
        'neither was approved by the share owner before',
      );
      assert.strictEqual(batch.changes.first, 2);
      assert.true(/^[2-9A-Z]{2}-[2-9A-Z]{3}$/.test(batch.changes.code));

      let waiting = await request
        .get('/_key-bindings/waiting')
        .query({ realm: realmURL.href })
        .set('Authorization', auth(WRITER));
      assert.strictEqual(waiting.status, 200, waiting.text);
      assert.strictEqual(
        waiting.body.data.attributes.changes.code,
        batch.changes.code,
        'the app’s read of what waits shows the code the approve page shows',
      );
      // The approve page opened for one of them shows a code of its own,
      // which a read naming that automation answers.
      let onlyShared = await request
        .post('/_key-bindings/batch')
        .set('Authorization', authorization)
        .set('Content-Type', 'application/vnd.api+json')
        .send({
          data: {
            type: 'key-binding-batch',
            attributes: { automation: cardURL(SHARED) },
          },
        });
      assert.strictEqual(onlyShared.status, 200, onlyShared.text);
      let waitingFor = (user: string, automation: string) =>
        request
          .get('/_key-bindings/waiting')
          .query({ realm: realmURL.href, automation })
          .set('Authorization', auth(user));
      let one = await waitingFor(WRITER, cardURL(SHARED));
      assert.strictEqual(one.status, 200, one.text);
      assert.deepEqual(
        one.body.data.attributes.automations.map((a: { id: string }) => a.id),
        [cardURL(SHARED)],
      );
      assert.strictEqual(
        one.body.data.attributes.changes.code,
        onlyShared.body.data.attributes.changes.code,
        'one automation’s code is the one the approve page shows for it alone',
      );
      assert.notStrictEqual(
        one.body.data.attributes.changes.code,
        batch.changes.code,
        'and not the code for every waiting automation',
      );
      let notHers = await waitingFor(OWNER, cardURL(SHARED));
      assert.strictEqual(notHers.status, 200, notHers.text);
      assert.strictEqual(
        notHers.body.data.attributes.changes,
        null,
        'an automation that waits only on someone else has no code to show',
      );
      let unknown = await waitingFor(WRITER, cardURL('Automation/none'));
      assert.strictEqual(unknown.status, 200, unknown.text);
      assert.deepEqual(unknown.body.data.attributes.automations, []);
      // A realm the caller writes doesn't answer for an automation of another
      // realm, which waits on the same caller there.
      let created = await request
        .post('/_create-realm')
        .set('Accept', 'application/vnd.api+json')
        .set('Content-Type', 'application/json')
        .set('Authorization', auth(WRITER))
        .send(
          JSON.stringify({
            data: {
              type: 'realm',
              attributes: { name: 'Other', endpoint: `other-${randomUUID()}` },
            },
          }),
        );
      assert.strictEqual(created.status, 202, created.text);
      let fromAnotherRealm = await request
        .get('/_key-bindings/waiting')
        .query({ realm: created.body.data.id, automation: cardURL(SHARED) })
        .set('Authorization', auth(WRITER));
      assert.strictEqual(fromAnotherRealm.status, 200, fromAnotherRealm.text);
      assert.deepEqual(fromAnotherRealm.body.data.attributes.automations, []);
      assert.strictEqual(fromAnotherRealm.body.data.attributes.changes, null);
      let elsewhere = await request
        .get('/_key-bindings/waiting')
        .query({ realm: realmURL.href })
        .set('Authorization', auth(OWNER));
      assert.strictEqual(elsewhere.status, 200, elsewhere.text);
      assert.deepEqual(
        elsewhere.body.data.attributes.operations.map(
          (o: { label: string; status: string }) => o.status,
        ),
        ['new'],
        'the payer is asked only for the keyed operation, their own key',
      );
      // One waiting automation whose card or script can't be read leaves
      // the others to be asked about.
      let check = realm.checkAutomationKeyApprovals.bind(realm);
      realm.checkAutomationKeyApprovals = async (args) =>
        args.automationId === automationId(SHARED) ? undefined : check(args);
      try {
        let unreadable = await request
          .get('/_key-bindings/waiting')
          .query({ realm: realmURL.href })
          .set('Authorization', auth(WRITER));
        assert.strictEqual(unreadable.status, 200, unreadable.text);
        assert.deepEqual(
          unreadable.body.data.attributes.automations.map(
            (a: { id: string }) => a.id,
          ),
          [cardURL(KEYED_AND_SHARED)],
        );
      } finally {
        realm.checkAutomationKeyApprovals = check;
      }
      let notAWriter = await request
        .get('/_key-bindings/waiting')
        .query({ realm: realmURL.href })
        .set('Authorization', auth(READER));
      assert.strictEqual(notAWriter.status, 404, notAWriter.text);

      let shown = (
        await request
          .get('/_key-bindings/preview')
          .query({
            realm: realmURL.href,
            module: INBOX.module,
            name: INBOX.name,
            operation: 'shared',
          })
          .set('Authorization', authorization)
      ).body.data.attributes;
      let confirm = (changes: string | undefined) =>
        request
          .post('/_key-bindings')
          .set('Authorization', authorization)
          .set('Origin', secureOriginURL.origin)
          .set('Content-Type', 'application/json')
          .send({
            data: {
              type: 'key-binding-approval',
              attributes: {
                realm: realmURL.href,
                operations: [
                  {
                    codeRef: INBOX,
                    operation: 'shared',
                    expectedDestination: shown.destination,
                    slots: {
                      [shown.slots[0].slot]: {
                        shareId: share.id,
                        expectedFingerprint: shown.slots[0].fingerprint,
                      },
                    },
                  },
                ],
                automations: batch.automations.map(
                  (a: { id: string; version: string }) => ({
                    id: a.id,
                    version: a.version,
                  }),
                ),
                changes,
              },
            },
          });
      let unnamed = await confirm(undefined);
      assert.strictEqual(
        unnamed.status,
        400,
        'several automations are approved only on the summary shown for them',
      );
      let stale = await confirm('0'.repeat(64));
      assert.strictEqual(
        stale.status,
        409,
        'a summary other than the one shown is refused',
      );
      let approved = await confirm(batch.changes.digest);
      assert.strictEqual(approved.status, 201, approved.text);
      await reachesState(SHARED, 'active');
      let [{ n }] = await dbAdapter.execute(
        `SELECT COUNT(*)::int AS n FROM automation_key_approvals WHERE automation_id = $1 AND approved_by = $2`,
        { bind: [automationId(KEYED_AND_SHARED), WRITER] },
      );
      assert.strictEqual(
        n,
        1,
        'the automation still waiting on the payer has the share owner’s approval too',
      );
      assert.strictEqual(
        (await getAutomation(dbAdapter, automationId(KEYED_AND_SHARED)))?.state,
        'waiting-for-key-approval',
        'and waits only on the payer’s own key',
      );
    });

    test('a share owner’s batch for an automation leaves out an operation on a card type in a realm the share owner can’t read and keeps the ones the owner can read', async function (assert) {
      // A realm the payer makes, which the share owner can't read, holding a
      // card type whose operation sends the automation's realm's shared key.
      let created = await request
        .post('/_create-realm')
        .set('Accept', 'application/vnd.api+json')
        .set('Content-Type', 'application/json')
        .set('Authorization', auth(OWNER))
        .send(
          JSON.stringify({
            data: {
              type: 'realm',
              attributes: {
                name: 'Ledgers',
                endpoint: `ledgers-${randomUUID()}`,
              },
            },
          }),
        );
      assert.strictEqual(created.status, 202, created.text);
      let ledgersURL: string = created.body.data.id;
      let ledgers = (await mountRealm(ledgersURL))!;
      await ledgers.write(
        'ledger.gts',
        `
          import { CardDef } from "@cardstack/base/card-api";
          import { operation } from "@cardstack/base/operations";

          export class Ledger extends CardDef {
            @operation static post = {
              base: 'callApi',
              url: '${VENDOR}/echo/ledger',
              headers: { authorization: 'Bearer {{apiKey}}' },
            };
          }
        `,
      );
      await ledgers.indexing();
      let LEDGER = { module: `${ledgersURL}ledger`, name: 'Ledger' };

      // The automation declares the Inbox's shared-key operation, in its own
      // realm, and the Ledger's, in the realm the share owner can't read.
      const MIXED = 'automation/shared-across-realms';
      for (let [path, contents] of Object.entries(
        automationFixture({
          operations: [
            { type: INBOX, names: ['shared'] },
            { type: LEDGER, names: ['post'] },
          ],
          path: MIXED,
          triggers: [
            {
              kind: 'cron',
              label: 'daily',
              expression: '0 9 * * *',
              timeZone: 'UTC',
            },
          ],
        }),
      )) {
        await realm.write(
          path,
          path.endsWith('-script.js') ? `return 'ok';` : contents,
        );
      }
      await realm.indexing();

      let share = await shareOwnKey(WRITER);
      let shown = (await switchOn(OWNER, MIXED)).body.meta.keyApprovals;
      assert.deepEqual(
        shown.operations.map(
          (o: {
            operation: string;
            state: string;
            refusal?: { code: string; detail: string };
            missing?: { canApprove: string; shares?: { owner: string }[] }[];
          }) => [
            o.operation,
            o.refusal ? `${o.state}: ${o.refusal.detail}` : o.state,
            (o.missing ?? []).map((m) => m.canApprove),
            (o.missing ?? []).flatMap((m) =>
              (m.shares ?? []).map((s) => s.owner),
            ),
          ],
        ),
        [
          ['shared', 'missing', ['another-key-owner'], [WRITER]],
          ['post', 'missing', ['another-key-owner'], [WRITER]],
        ],
        'the payer reads both card types, and the share owner’s share fills both operations’ slots',
      );

      let batchOperations = async () => {
        let asked = await request
          .post('/_key-bindings/batch')
          .set('Authorization', await secureSessionAuth(dbAdapter, WRITER))
          .set('Content-Type', 'application/vnd.api+json')
          .send({
            data: {
              type: 'key-binding-batch',
              attributes: { automation: cardURL(MIXED) },
            },
          });
        assert.strictEqual(asked.status, 200, asked.text);
        let batch = asked.body.data.attributes;
        return {
          batch,
          operations: batch.groups
            .flatMap(
              (g: {
                operations: {
                  name: string;
                  card: { exportName: string };
                  slots: { slot: string }[];
                }[];
              }) => g.operations,
            )
            .map(
              (o: {
                name: string;
                card: { exportName: string };
                slots: { slot: string }[];
              }) => [o.name, o.card.exportName, o.slots.map((s) => s.slot)],
            )
            // By name: which operations the batch holds is what's checked,
            // not the order it lists them in.
            .sort((a: string[], b: string[]) => a[0].localeCompare(b[0])),
        };
      };

      let { batch, operations } = await batchOperations();
      assert.deepEqual(
        operations,
        [['shared', 'Inbox', ['1.apiKey']]],
        'the operation on the card type the share owner can’t read is left out, and the one on the type the owner can read is kept',
      );
      assert.notOk(
        JSON.stringify(batch).includes(ledgersURL),
        'the batch says nothing of the realm the share owner can’t read',
      );
      assert.deepEqual(batch.fillers.automations['1.apiKey'], [share.id]);

      await insertPermissions(dbAdapter, new URL(ledgersURL), {
        [WRITER]: ['read'],
      });
      assert.deepEqual(
        (await batchOperations()).operations,
        [
          ['post', 'Ledger', ['2.apiKey']],
          ['shared', 'Inbox', ['1.apiKey']],
        ],
        'once the share owner can read the realm, the operation on its card type is in the batch',
      );
    });

    test('an automation’s batch says which operations the realm’s policy opens to people who aren’t signed in, per card type', async function (assert) {
      await shareOwnKey(WRITER);
      await switchOn(OWNER, SHARED);
      let asked: { module: string; name: string }[] = [];
      let opened: string[] = [];
      let original = realm.sharedKeyOperationsOpenToAnonymous.bind(realm);
      realm.sharedKeyOperationsOpenToAnonymous = async (type) => {
        asked.push({ module: String(type.module), name: type.name });
        return opened;
      };
      let openToAnonymous = async () => {
        let batch = await request
          .post('/_key-bindings/batch')
          .set('Authorization', await secureSessionAuth(dbAdapter, WRITER))
          .set('Content-Type', 'application/vnd.api+json')
          .send({
            data: {
              type: 'key-binding-batch',
              attributes: { automation: cardURL(SHARED) },
            },
          });
        assert.strictEqual(batch.status, 200, batch.text);
        let [operation] = batch.body.data.attributes.groups[0].operations;
        assert.strictEqual(operation.name, 'shared');
        return operation.openToAnonymous;
      };
      try {
        assert.false(
          await openToAnonymous(),
          'an operation the policy doesn’t open to them is not',
        );
        opened = ['shared'];
        assert.true(
          await openToAnonymous(),
          'an operation the policy opens to them is, so the approve page warns about approving it for open cards',
        );
        assert.deepEqual(
          asked.map(({ name }) => name),
          ['Inbox', 'Inbox'],
          'the realm is asked about the card type the operation is on, once per batch',
        );
        assert.true(
          asked.every(({ module }) => module.endsWith('/inbox')),
          'with the type’s own module',
        );
      } finally {
        realm.sharedKeyOperationsOpenToAnonymous = original;
      }
    });

    test('an automation that is not switched on has no approval batch', async function (assert) {
      let asked = await request
        .post('/_key-bindings/batch')
        .set('Authorization', await secureSessionAuth(dbAdapter, OWNER))
        .set('Content-Type', 'application/vnd.api+json')
        .send({
          data: {
            type: 'key-binding-batch',
            attributes: { automation: cardURL(KEYED) },
          },
        });
      assert.strictEqual(asked.status, 404, asked.text);
      let mixed = await request
        .post('/_key-bindings/batch')
        .set('Authorization', await secureSessionAuth(dbAdapter, OWNER))
        .set('Content-Type', 'application/vnd.api+json')
        .send({
          data: {
            type: 'key-binding-batch',
            attributes: {
              automation: cardURL(KEYED),
              target: { kind: 'instance', url: cardURL(KEYED) },
            },
          },
        });
      assert.strictEqual(mixed.status, 400, mixed.text);
    });

    test('a share whose key doesn’t fit the slot is no share the slot can use', async function (assert) {
      let share = await shareOwnKey(WRITER);
      // The shared key becomes an OAuth app's, good only at another host.
      await dbAdapter.execute(
        `INSERT INTO oauth_clients (key_id, client_id, grant_type, token_url, token_auth, api_hosts) VALUES ($1, 'elsewhere', 'client_credentials', $2, 'client_secret_post', ARRAY['api.github.com'])`,
        { bind: [share.keyId!, `${VENDOR}/token`] },
      );
      let response = await switchOn(OWNER, SHARED);
      assert.deepEqual(
        response.body.meta.keyApprovals.operations[0].missing.map(
          (m: { canApprove: string }) => m.canApprove,
        ),
        ['nobody-yet'],
        'nobody can approve the slot until a share whose key fits it is shared',
      );
    });

    test('an {{apiKey}} slot with no share in the realm can be approved by nobody yet', async function (assert) {
      let response = await switchOn(OWNER, SHARED);
      assert.deepEqual(operationStates(response.body.meta.keyApprovals), [
        {
          operation: 'shared',
          state: 'missing',
          missing: [{ slot: 'apiKey', canApprove: 'nobody-yet' }],
        },
      ]);
    });

    test('another key owner’s approval landing makes the automation active, with its next run computed', async function (assert) {
      let share = await shareOwnKey(WRITER);
      let shown = (await switchOn(OWNER, SHARED)).body.meta.keyApprovals;
      let approved = await approveOperation(
        WRITER,
        'shared',
        { shareId: share.id },
        { id: cardURL(SHARED), version: shown.version },
      );
      assert.strictEqual(approved.status, 201, approved.text);
      let row = await getAutomation(dbAdapter, automationId(SHARED));
      assert.strictEqual(row?.state, 'active');
      assert.notStrictEqual(row?.nextRun, null, 'its next run is computed');
      assert.true(
        (await keyApprovalsOf(SHARED)).approved,
        'every operation reads as approved',
      );
      let [record] = await dbAdapter.execute(
        `SELECT approved_by, version FROM automation_key_approvals WHERE automation_id = $1`,
        { bind: [automationId(SHARED)] },
      );
      assert.strictEqual(record.approved_by, WRITER);
      let version = record.version as {
        payer: string;
        operations: string[];
        triggers: { label: string }[];
      };
      assert.strictEqual(version.payer, OWNER, 'the approval names the payer');
      assert.deepEqual(
        version.triggers.map(({ label }) => label),
        ['daily'],
      );
      assert.strictEqual(version.operations.length, 1);
    });

    test('an approval landing keeps the payer’s own switch-on as the moment a revocation of the payer’s sessions is held against', async function (assert) {
      let share = await shareOwnKey(WRITER);
      let switched = (await switchOn(OWNER, SHARED)).body;
      let before = await getAutomation(dbAdapter, automationId(SHARED));
      // Another second passes, so a schedule restarted at the approval would
      // move the anchor past the switch-on.
      await new Promise((resolve) => setTimeout(resolve, 1100));
      let approved = await approveOperation(
        WRITER,
        'shared',
        { shareId: share.id },
        { id: cardURL(SHARED), version: switched.meta.keyApprovals.version },
      );
      assert.strictEqual(approved.status, 201, approved.text);
      let row = await getAutomation(dbAdapter, automationId(SHARED));
      assert.strictEqual(row?.state, 'active');
      assert.strictEqual(
        row?.scheduledSince,
        before?.scheduledSince,
        'scheduled_since stays the payer’s switch-on',
      );
      assert.true(
        (row?.nextRun ?? 0) > Math.floor(Date.now() / 1000),
        'the next run is after the approval',
      );
    });

    test('resuming a suspended share runs an automation that waited on it again', async function (assert) {
      let share = await shareOwnKey(WRITER);
      let shown = (await switchOn(OWNER, SHARED)).body.meta.keyApprovals;
      let approved = await approveOperation(
        WRITER,
        'shared',
        { shareId: share.id },
        { id: cardURL(SHARED), version: shown.version },
      );
      assert.strictEqual(approved.status, 201, approved.text);
      let suspended = await request
        .post(`/_key-shares/${share.id}/suspend`)
        .set('Authorization', auth(OWNER));
      assert.strictEqual(suspended.status, 200, suspended.text);
      // A run refused share-suspended moves the automation to waiting.
      await waitForKeyApproval(dbAdapter, automationId(SHARED), {
        payer: OWNER,
      });
      assert.strictEqual(
        (await getAutomation(dbAdapter, automationId(SHARED)))?.state,
        'waiting-for-key-approval',
      );
      let ticket = (
        await mintKeyWriteTicket(dbAdapter, WRITER, {
          action: 'resume',
          keyId: null,
          realmURL: null,
          shareId: share.id,
        })
      ).ticket;
      let resumed = await request
        .post(`/_key-shares/${share.id}/resume`)
        .set('Authorization', auth(WRITER))
        .set('Content-Type', 'application/json')
        .send({ meta: { ticket } });
      assert.strictEqual(resumed.status, 200, resumed.text);
      assert.strictEqual(
        (await getAutomation(dbAdapter, automationId(SHARED)))?.state,
        'active',
        'the approval the share kept matches again',
      );
    });

    test('an approval naming a version the automation no longer has is refused', async function (assert) {
      await switchOn(OWNER, KEYED);
      let key = await addKey(OWNER);
      let approved = await approveOperation(
        OWNER,
        'list',
        { keyId: key.id },
        { id: cardURL(KEYED), version: 'not-the-version-shown' },
      );
      assert.strictEqual(approved.status, 409, approved.text);
      assert.strictEqual(
        (await getAutomation(dbAdapter, automationId(KEYED)))?.state,
        'waiting-for-key-approval',
      );
    });

    test('an approval shown at one callApiCalls cap is refused once the card raises the cap', async function (assert) {
      let shown = (await switchOn(OWNER, KEYED)).body.meta.keyApprovals;
      await editCard(KEYED, (attributes) => {
        let caps = attributes.caps as Record<string, number>;
        attributes.caps = { ...caps, callApiCalls: caps.callApiCalls + 100 };
      });
      let key = await addKey(OWNER);
      let approved = await approveOperation(
        OWNER,
        'list',
        { keyId: key.id },
        { id: cardURL(KEYED), version: shown.version },
      );
      assert.strictEqual(approved.status, 409, approved.text);
      let [{ n }] = await dbAdapter.execute(
        `SELECT COUNT(*)::int AS n FROM automation_key_approvals WHERE automation_id = $1`,
        { bind: [automationId(KEYED)] },
      );
      assert.strictEqual(n, 0, 'no approval is recorded at a cap never shown');
    });

    test('an approval shown before a change to the schedule still lands', async function (assert) {
      await fund(OWNER);
      let shown = (await switchOn(OWNER, KEYED)).body.meta.keyApprovals;
      await editCard(KEYED, (attributes) => {
        attributes.triggers = [
          {
            kind: 'cron',
            label: 'daily',
            expression: '0 10 * * *',
            timeZone: 'UTC',
          },
        ];
      });
      await approveOwnKey(OWNER, shown.version);
      await reachesState(KEYED, 'active');
      assert.true((await keyApprovalsOf(KEYED)).approved);
    });

    test('an approval lasts for the life of the automation: a pause and a resume by the same payer need no approval again', async function (assert) {
      await fund(OWNER);
      await switchOnApproved();
      assert.strictEqual(
        (await post(AUTOMATION_PAUSE_PATH, OWNER, {}, { id: cardURL(KEYED) }))
          .status,
        200,
      );
      let resumed = await resume(OWNER, KEYED);
      assert.strictEqual(resumed.status, 200, resumed.text);
      assert.strictEqual(resumed.body.data.attributes.state, 'active');
      assert.true(resumed.body.meta.keyApprovals.approved);
    });

    for (let [what, edit] of [
      [
        'the script',
        async () => realm.write(`${KEYED}-script.js`, `return 'changed';`),
      ],
      [
        'the params',
        async () =>
          editCard(KEYED, (attributes) => {
            attributes.params = [{ name: 'city', value: 'Paris' }];
          }),
      ],
    ] as const) {
      test(`an edit to ${what} keeps the automation running, and asks the key’s owner nothing`, async function (assert) {
        await switchOnApproved();
        await edit();
        await realm.indexing();
        // The realm's own follow, run here so the assertion doesn't race the
        // pass's.
        await realm.followAutomationKeyApprovals([automationId(KEYED)]);
        let row = await getAutomation(dbAdapter, automationId(KEYED));
        assert.strictEqual(
          row?.state,
          'active',
          'the automation keeps running',
        );
        assert.true((await keyApprovalsOf(KEYED)).approved);
        let listed = await request
          .get('/_key-approval-notices')
          .set('Authorization', auth(OWNER));
        assert.strictEqual(listed.status, 200, listed.text);
        assert.deepEqual(listed.body.data, [], 'no notice');
        assert.strictEqual(listed.body.meta.unread, 0);
      });
    }

    test('an edit to the operations moves the automation back to waiting for key approval', async function (assert) {
      await switchOnApproved();
      await editCard(KEYED, callsOneMore);
      let row = await reachesState(KEYED, 'waiting-for-key-approval');
      assert.strictEqual(row.nextRun, null);
      assert.false((await keyApprovalsOf(KEYED)).approved);
    });

    test('an edit to the caps that asks for no more keeps the approval', async function (assert) {
      await switchOnApproved();
      await editCard(KEYED, (attributes) => {
        let caps = attributes.caps as Record<string, number>;
        attributes.caps = {
          ...caps,
          callApiCalls: caps.callApiCalls - 1,
          seconds: caps.seconds - 1,
        };
      });
      // The index hook's own comparison, run here so the assertion doesn't
      // race the pass's hook.
      let synced = await syncAfterEdit();
      assert.strictEqual(synced?.kind, 'recomputed');
      let row = await getAutomation(dbAdapter, automationId(KEYED));
      assert.strictEqual(row?.state, 'active', 'the automation keeps running');
      let approvals = await keyApprovalsOf(KEYED);
      assert.true(
        approvals.approved,
        'a lower callApiCalls cap and a lower time limit still match the approval',
      );
    });

    for (let [what, raise] of [
      [
        'callApiCalls',
        (caps: Record<string, number | null>) => ({
          ...caps,
          callApiCalls: Number(caps.callApiCalls) + 1,
        }),
      ],
      [
        'writes',
        (caps: Record<string, number | null>) => ({
          ...caps,
          writes: Number(caps.writes) + 1,
        }),
      ],
      [
        'seconds',
        (caps: Record<string, number | null>) => ({
          ...caps,
          seconds: Number(caps.seconds) + 1,
        }),
      ],
      [
        'monthlyCredits',
        (caps: Record<string, number | null>) => ({
          ...caps,
          monthlyCredits: Number(caps.monthlyCredits) + 1,
        }),
      ],
    ] as const) {
      test(`raising the ${what} cap ends the approval's match`, async function (assert) {
        await switchOnApproved();
        await editCard(KEYED, (attributes) => {
          attributes.caps = raise(
            attributes.caps as Record<string, number | null>,
          );
        });
        await syncAfterEdit();
        let approvals = await keyApprovalsOf(KEYED);
        assert.false(
          approvals.approved,
          'the key’s owner is asked to approve the higher cap',
        );
        assert.notStrictEqual(
          (await getAutomation(dbAdapter, automationId(KEYED)))?.state,
          'active',
          'the automation stops running at the higher cap',
        );
      });
    }

    test('a re-approval’s batch lists every cap beside the ceiling last approved, marking only the raised one', async function (assert) {
      await switchOnApproved();
      let approvedCaps: Record<string, number | null> = {};
      await editCard(KEYED, (attributes) => {
        approvedCaps = attributes.caps as Record<string, number | null>;
        attributes.caps = {
          ...approvedCaps,
          callApiCalls: Number(approvedCaps.callApiCalls) + 5,
          writes: Number(approvedCaps.writes) - 1,
        };
      });
      await syncAfterEdit();
      let asked = await request
        .post('/_key-bindings/batch')
        .set('Authorization', await secureSessionAuth(dbAdapter, OWNER))
        .set('Content-Type', 'application/vnd.api+json')
        .send({
          data: {
            type: 'key-binding-batch',
            attributes: { automation: cardURL(KEYED) },
          },
        });
      assert.strictEqual(asked.status, 200, asked.text);
      let [automation] = asked.body.data.attributes.automations;
      let limits = automation.limits as {
        cap: string;
        label: string;
        value: number | null;
        approved?: { value: number | null };
        raised: boolean;
      }[];
      assert.deepEqual(
        limits.map(({ cap }) => cap),
        [
          'callApiCalls',
          'responseBytes',
          'resolveCalls',
          'aiCredits',
          'writes',
          'seconds',
          'dailyCredits',
          'monthlyCredits',
        ],
        'every cap the approval binds, in the order the card lists them',
      );
      let byCap = Object.fromEntries(limits.map((l) => [l.cap, l]));
      assert.deepEqual(
        [
          byCap.callApiCalls.value,
          byCap.callApiCalls.approved?.value,
          byCap.callApiCalls.raised,
        ],
        [
          Number(approvedCaps.callApiCalls) + 5,
          approvedCaps.callApiCalls,
          true,
        ],
        'the raised cap, beside the ceiling last approved',
      );
      assert.deepEqual(
        [byCap.writes.value, byCap.writes.approved?.value, byCap.writes.raised],
        [Number(approvedCaps.writes) - 1, approvedCaps.writes, false],
        'a lowered cap isn’t marked',
      );
      assert.deepEqual(
        limits.filter((l) => l.raised).map((l) => l.cap),
        ['callApiCalls'],
      );
      assert.deepEqual(
        automation.changes.raisedCaps.map((c: { cap: string }) => c.cap),
        ['callApiCalls'],
        'the limits mark the same rise the summary names',
      );
    });

    test('a re-approval of an approval whose version predates caps reads the ceilings it was matched on', async function (assert) {
      await switchOnApproved();
      // An approval recorded before caps entered its version keeps them only
      // in the caps column, as the backfill left it.
      await dbAdapter.execute(
        `UPDATE automation_key_approvals SET version = version - 'caps' WHERE automation_id = $1`,
        { bind: [automationId(KEYED)] },
      );
      let approvedCaps: Record<string, number | null> = {};
      await editCard(KEYED, (attributes) => {
        approvedCaps = attributes.caps as Record<string, number | null>;
        attributes.caps = {
          ...approvedCaps,
          callApiCalls: Number(approvedCaps.callApiCalls) + 5,
        };
      });
      await syncAfterEdit();
      let asked = await request
        .post('/_key-bindings/batch')
        .set('Authorization', await secureSessionAuth(dbAdapter, OWNER))
        .set('Content-Type', 'application/vnd.api+json')
        .send({
          data: {
            type: 'key-binding-batch',
            attributes: { automation: cardURL(KEYED) },
          },
        });
      assert.strictEqual(asked.status, 200, asked.text);
      let [automation] = asked.body.data.attributes.automations;
      let limits = automation.limits as {
        cap: string;
        approved?: { value: number | null };
        raised: boolean;
      }[];
      let calls = limits.find((l) => l.cap === 'callApiCalls');
      assert.deepEqual(
        [calls?.approved?.value, calls?.raised],
        [approvedCaps.callApiCalls, true],
        'the raised cap, beside the ceiling from the caps column',
      );
      assert.deepEqual(
        automation.changes.raisedCaps.map((c: { cap: string }) => c.cap),
        ['callApiCalls'],
        'the summary names the rise too',
      );
    });

    test('a change to the schedule keeps the approval', async function (assert) {
      await switchOnApproved();
      await editCard(KEYED, (attributes) => {
        attributes.triggers = [
          {
            kind: 'cron',
            label: 'twice daily',
            expression: '0 9,21 * * *',
            timeZone: 'America/Denver',
            count: 3,
          },
        ];
      });
      let synced = await syncAfterEdit();
      assert.strictEqual(synced?.kind, 'recomputed');
      let row = await getAutomation(dbAdapter, automationId(KEYED));
      assert.strictEqual(row?.state, 'active', 'the automation keeps running');
      assert.notStrictEqual(row?.nextRun, null, 'on its new schedule');
      assert.true(
        (await keyApprovalsOf(KEYED)).approved,
        'a new timing, label and run count still match the approval',
      );
    });

    test('an approval a former payer gave with their own key doesn’t hold the automation back once a new payer approves theirs', async function (assert) {
      await fund(OWNER);
      await fund(WRITER);
      await switchOnApproved();
      assert.strictEqual(
        (await post(AUTOMATION_PAUSE_PATH, OWNER, {}, { id: cardURL(KEYED) }))
          .status,
        200,
      );
      let resumed = await resume(WRITER, KEYED);
      assert.strictEqual(
        resumed.body.data.attributes.state,
        'waiting-for-key-approval',
      );
      await approveOwnKey(WRITER, resumed.body.meta.keyApprovals.version);
      await reachesState(KEYED, 'active');
      // An edit that asks for no more: the former payer's approval, still
      // recorded beside the new one, is for a binding no run uses now.
      await editCard(KEYED, (attributes) => {
        let caps = attributes.caps as Record<string, number>;
        attributes.caps = { ...caps, seconds: caps.seconds - 1 };
      });
      let synced = await syncAfterEdit();
      assert.strictEqual(synced?.kind, 'recomputed');
      assert.strictEqual(
        (await getAutomation(dbAdapter, automationId(KEYED)))?.state,
        'active',
      );
    });

    test('revoking a binding a former payer approved with their own key leaves the automation running', async function (assert) {
      await fund(OWNER);
      await fund(WRITER);
      await switchOnApproved();
      let [{ binding_id: formerPayers }] = await dbAdapter.execute(
        `SELECT binding_id FROM automation_key_approvals WHERE automation_id = $1`,
        { bind: [automationId(KEYED)] },
      );
      assert.strictEqual(
        (await post(AUTOMATION_PAUSE_PATH, OWNER, {}, { id: cardURL(KEYED) }))
          .status,
        200,
      );
      let resumed = await resume(WRITER, KEYED);
      await approveOwnKey(WRITER, resumed.body.meta.keyApprovals.version);
      await reachesState(KEYED, 'active');
      let revoked = await request
        .delete(`/_key-bindings/${formerPayers}`)
        .set('Authorization', await secureSessionAuth(dbAdapter, OWNER))
        .set('Origin', secureOriginURL.origin);
      assert.strictEqual(revoked.status, 204, revoked.text);
      let row = await getAutomation(dbAdapter, automationId(KEYED));
      assert.strictEqual(row?.state, 'active');
      assert.notStrictEqual(row?.nextRun, null);
    });

    test('revoking the binding of an operation the card no longer declares leaves the automation running', async function (assert) {
      await fund(OWNER);
      await switchOnApproved();
      let [{ binding_id }] = await dbAdapter.execute(
        `SELECT binding_id FROM automation_key_approvals WHERE automation_id = $1`,
        { bind: [automationId(KEYED)] },
      );
      await editCard(KEYED, (attributes) => {
        attributes.operations = [];
      });
      await syncAfterEdit();
      assert.strictEqual(
        (await getAutomation(dbAdapter, automationId(KEYED)))?.state,
        'active',
      );
      let revoked = await request
        .delete(`/_key-bindings/${binding_id}`)
        .set('Authorization', await secureSessionAuth(dbAdapter, OWNER))
        .set('Origin', secureOriginURL.origin);
      assert.strictEqual(revoked.status, 204, revoked.text);
      // The revocation moves it to waiting, and the check once it commits
      // finds nothing missing.
      let row = await getAutomation(dbAdapter, automationId(KEYED));
      assert.strictEqual(row?.state, 'active');
      assert.notStrictEqual(row?.nextRun, null);
    });

    test('revoking the binding an automation uses moves it to waiting for key approval', async function (assert) {
      await switchOnApproved();
      let [{ binding_id }] = await dbAdapter.execute(
        `SELECT binding_id FROM automation_key_approvals WHERE automation_id = $1`,
        { bind: [automationId(KEYED)] },
      );
      let revoked = await request
        .delete(`/_key-bindings/${binding_id}`)
        .set('Authorization', await secureSessionAuth(dbAdapter, OWNER))
        .set('Origin', secureOriginURL.origin);
      assert.strictEqual(revoked.status, 204, revoked.text);
      let row = await getAutomation(dbAdapter, automationId(KEYED));
      assert.strictEqual(row?.state, 'waiting-for-key-approval');
      assert.strictEqual(row?.nextRun, null);
      let [{ n }] = await dbAdapter.execute(
        `SELECT COUNT(*)::int AS n FROM automation_key_approvals WHERE automation_id = $1`,
        { bind: [automationId(KEYED)] },
      );
      assert.strictEqual(
        n,
        0,
        'the automation’s approval went with its binding',
      );
    });

    test('an approval that ended after switch-on is caught by a run’s admission in the realm', async function (assert) {
      await switchOnApproved();
      let { version } = await keyApprovalsOf(KEYED);
      let ask = async ({ manual = false }: { manual?: boolean } = {}) =>
        await admit(
          (await runReading(KEYED, OWNER, version, { manual })).token,
        );
      assert.deepEqual(await ask(), { refusal: null, operations: 1 });

      await dbAdapter.execute(
        `DELETE FROM automation_key_approvals WHERE automation_id = $1`,
        { bind: [automationId(KEYED)] },
      );
      let refused = await ask();
      assert.strictEqual(refused.refusal?.code, 'key-approval-ended');
      assert.strictEqual(refused.refusal?.operation, 'list');
      assert.deepEqual(
        await ask({ manual: true }),
        { refusal: null, operations: 1 },
        'a run started by hand is served by the key its starter owns',
      );
    });

    module('what serves a run’s calls', function () {
      // The Inbox's `operation` filled as a call of `run` makes it, acting
      // as `caller`, without sending anything.
      async function fillFor(run: AutomationRun, operation: string) {
        let definition =
          (await realm.operationCore.definitionLookup.lookupDefinition({
            module: rri(INBOX.module),
            name: INBOX.name,
          }))!.operations![operation];
        return await fillSlots(dbAdapter, secretsKeyring, {
          realmURL: realm.url,
          type: INBOX,
          operation,
          caller: run.actsAs,
          mode: 'automation',
          runId: run.id,
          request: definition.callApi!,
        });
      }

      // The run's script invoking the Inbox's `operation` through the realm,
      // with the run's token; answers the response's body.
      async function invokeAs(token: string, operation: string) {
        let response = (await realm.handleAutomation(
          new Request(`${realm.url}_operations`, {
            method: 'POST',
            headers: {
              Accept: SupportedMimeType.BoxelOperations,
              'Content-Type': SupportedMimeType.BoxelOperations,
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({
              'boxel:operations': [
                {
                  op: 'invoke',
                  'boxel:name': operation,
                  data: { meta: { adoptsFrom: INBOX } },
                },
              ],
            }),
          }),
        ))!;
        return JSON.parse(await response.text());
      }

      async function refusalOf(promise: Promise<unknown>) {
        try {
          await promise;
        } catch (e: any) {
          return e.error?.code ?? String(e);
        }
        return undefined;
      }

      test('a binding revoked mid-run refuses the run’s next call', async function (assert) {
        await switchOnApproved();
        let { version } = await keyApprovalsOf(KEYED);
        let { run } = await runReading(KEYED, OWNER, version);
        let [filled] = await fillFor(run, 'list');
        assert.strictEqual(filled.name, 'userKey', 'the first call is served');

        let [{ binding_id }] = await dbAdapter.execute(
          `SELECT binding_id FROM automation_key_approvals WHERE automation_id = $1`,
          { bind: [automationId(KEYED)] },
        );
        let revoked = await request
          .delete(`/_key-bindings/${binding_id}`)
          .set('Authorization', await secureSessionAuth(dbAdapter, OWNER))
          .set('Origin', secureOriginURL.origin);
        assert.strictEqual(revoked.status, 204, revoked.text);
        assert.strictEqual(
          await refusalOf(fillFor(run, 'list')),
          'binding-not-approved',
          'the run’s next call is refused',
        );
      });

      test('an approval that ends mid-run, its binding still active, refuses the run’s next call', async function (assert) {
        await switchOnApproved();
        let { version } = await keyApprovalsOf(KEYED);
        let { run } = await runReading(KEYED, OWNER, version);
        await fillFor(run, 'list');
        await dbAdapter.execute(
          `DELETE FROM automation_key_approvals WHERE automation_id = $1`,
          { bind: [automationId(KEYED)] },
        );
        assert.strictEqual(
          await refusalOf(fillFor(run, 'list')),
          'key-approval-ended',
        );
      });

      test('a run’s call is served only by an approval that matches the version the run read', async function (assert) {
        await switchOnApproved();
        let approved = await versionRead(KEYED, OWNER);
        let reading = async (
          change: (version: CurrentAutomationVersionKey) => void,
        ) => {
          let version = structuredClone(approved);
          change(version);
          return (await runReading(KEYED, OWNER, version)).run;
        };
        let other = await reading((version) => {
          version.capability.key = '0'.repeat(version.capability.key.length);
        });
        assert.strictEqual(
          await refusalOf(fillFor(other, 'list')),
          'key-approval-ended',
          'a run that read another capability is refused',
        );
        let raised = await reading((version) => {
          version.capability.caps.writes += 1;
        });
        assert.strictEqual(
          await refusalOf(fillFor(raised, 'list')),
          'key-approval-ended',
          'a run that read a higher cap is refused',
        );
        let unbounded = await reading((version) => {
          version.capability.caps.monthlyCredits = null;
        });
        assert.strictEqual(
          await refusalOf(fillFor(unbounded, 'list')),
          'key-approval-ended',
          'a run that read no credit limit where one was approved is refused',
        );
        let lower = await reading((version) => {
          version.capability.caps.callApiCalls -= 1;
          version.capability.caps.seconds -= 1;
        });
        assert.strictEqual(
          (await fillFor(lower, 'list')).length,
          1,
          'a run that read lower caps is served',
        );
        let legacy = await reading(() => {});
        await dbAdapter.execute(
          `UPDATE automation_runs SET version_scope_key = NULL WHERE id = $1`,
          { bind: [legacy.id] },
        );
        assert.strictEqual(
          (await fillFor(legacy, 'list')).length,
          1,
          'a run that recorded only the capability key, as the previous release records it, is served',
        );
        let noCapability = await reading(() => {});
        await dbAdapter.execute(
          `UPDATE automation_runs SET version_scope_key = NULL, version_capability_key = NULL, version_caps = NULL WHERE id = $1`,
          { bind: [noCapability.id] },
        );
        assert.strictEqual(
          await refusalOf(fillFor(noCapability, 'list')),
          'key-approval-ended',
          'a run whose recorded version has no capability is refused',
        );
      });

      test('an approved automation waiting on a changed request lists that request in its summary, with a code', async function (assert) {
        await switchOnApproved();
        await dbAdapter.execute(
          `UPDATE key_bindings SET state = 'needs-reapproval' WHERE realm_url = $1 AND operation_name = 'list'`,
          { bind: [realmURL.href] },
        );
        await dbAdapter.execute(
          `UPDATE automations SET state = 'waiting-for-key-approval' WHERE automation_id = $1`,
          { bind: [automationId(KEYED)] },
        );
        let waiting = await request
          .get('/_key-bindings/waiting')
          .query({ realm: realmURL.href })
          .set('Authorization', auth(OWNER));
        assert.strictEqual(waiting.status, 200, waiting.text);
        let { changes, operations } = waiting.body.data.attributes;
        assert.deepEqual(
          operations.map((o: { status: string }) => o.status),
          ['changed'],
        );
        assert.deepEqual(changes.lines, ['Request changed: Inbox list']);
        assert.true(/^[2-9A-Z]{2}-[2-9A-Z]{3}$/.test(changes.code));
      });

      test('an approved automation whose approval has no scope key lists the calls it waits on in its summary, though its version is unchanged', async function (assert) {
        await switchOnApproved();
        await dbAdapter.execute(
          `UPDATE automation_key_approvals SET scope_key = NULL WHERE automation_id = $1`,
          { bind: [automationId(KEYED)] },
        );
        await dbAdapter.execute(
          `UPDATE automations SET state = 'waiting-for-key-approval' WHERE automation_id = $1`,
          { bind: [automationId(KEYED)] },
        );
        let waiting = await request
          .get('/_key-bindings/waiting')
          .query({ realm: realmURL.href })
          .set('Authorization', auth(OWNER));
        assert.strictEqual(waiting.status, 200, waiting.text);
        let { changes } = waiting.body.data.attributes;
        assert.deepEqual(changes.lines, ['Not approved yet: Inbox list']);
        assert.true(/^[2-9A-Z]{2}-[2-9A-Z]{3}$/.test(changes.code));
      });

      test('an approval moved to a version with the same scope keeps its scope key, and one moved to another scope loses it', async function (assert) {
        await switchOnApproved();
        let scopeKey = async () =>
          (
            await dbAdapter.execute(
              `SELECT scope_key FROM automation_key_approvals WHERE automation_id = $1`,
              { bind: [automationId(KEYED)] },
            )
          )[0].scope_key;
        let approvedKey = await scopeKey();
        assert.strictEqual(typeof approvedKey, 'string');
        // An approval of a version that adds a schedule, whose trigger names
        // no webhook path, re-written with the same scope key.
        await dbAdapter.execute(
          `UPDATE automation_key_approvals
              SET version = jsonb_set(version, '{triggers}',
                    coalesce(version->'triggers', '[]'::jsonb) || '[{"cron":"0 9 * * *","webhookPath":null}]'::jsonb)
            WHERE automation_id = $1`,
          { bind: [automationId(KEYED)] },
        );
        assert.strictEqual(
          await scopeKey(),
          approvedKey,
          'a trigger with no webhook path changes no scope',
        );
        // The previous release moves the approval to a version with a new
        // webhook, leaving the scope key as it was.
        await dbAdapter.execute(
          `UPDATE automation_key_approvals
              SET version = jsonb_set(version, '{triggers}',
                    version->'triggers' || '[{"webhookPath":"new-hook"}]'::jsonb)
            WHERE automation_id = $1`,
          { bind: [automationId(KEYED)] },
        );
        assert.strictEqual(
          await scopeKey(),
          null,
          'a new webhook clears the scope key nobody approved',
        );
      });

      test('an approval recorded with no capability matches no version', async function (assert) {
        await switchOnApproved();
        let approved = await versionRead(KEYED, OWNER);
        await dbAdapter.execute(
          `UPDATE automation_key_approvals SET scope_key = NULL, caps = NULL WHERE automation_id = $1`,
          { bind: [automationId(KEYED)] },
        );
        assert.false(
          (await keyApprovalsOf(KEYED)).approved,
          'the version the approval was given at doesn’t match it',
        );
        let { run } = await runReading(KEYED, OWNER, approved);
        assert.strictEqual(
          await refusalOf(fillFor(run, 'list')),
          'key-approval-ended',
          'and a run that read that version is refused',
        );
      });

      test('an operation an edit adds after the attempt’s read isn’t checked at that run’s admission', async function (assert) {
        await switchOnApproved();
        let { version } = await keyApprovalsOf(KEYED);
        let { token } = await runReading(KEYED, OWNER, version);
        await editCard(KEYED, callsOneMore);
        assert.deepEqual(await admit(token), {
          refusal: null,
          operations: 1,
        });
      });

      test('a call refused for a key approval ends the run uncounted, and moves the automation to waiting for key approval', async function (assert) {
        await switchOnApproved();
        let { version } = await keyApprovalsOf(KEYED);
        let { token, run } = await runReading(KEYED, OWNER, version);
        await dbAdapter.execute(
          `DELETE FROM automation_key_approvals WHERE automation_id = $1`,
          { bind: [automationId(KEYED)] },
        );
        let body = await invokeAs(token, 'list');
        assert.strictEqual(
          body.errors?.[0]?.code,
          'key-approval-ended',
          JSON.stringify(body),
        );
        let ended = await getAutomationRun(dbAdapter, run.id);
        assert.strictEqual(ended?.state, 'error');
        assert.strictEqual(ended?.errorReason, 'key-approval-ended');
        let row = await getAutomation(dbAdapter, automationId(KEYED));
        assert.strictEqual(row?.state, 'waiting-for-key-approval');
        assert.strictEqual(row?.nextRun, null);
      });

      test('a call refused for a key approval puts a run that has waited on a batch back to waiting, and moves the automation to waiting for key approval', async function (assert) {
        await switchOnApproved();
        let { version } = await keyApprovalsOf(KEYED);
        let { token, run } = await runReading(KEYED, OWNER, version);
        // This pass is a later one: an earlier pass's batch left its base, and
        // its wait left the job input the next pass starts from.
        await dbAdapter.execute(
          `UPDATE automation_runs SET overlay_base_attempt = attempt WHERE id = $1`,
          { bind: [run.id] },
        );
        await dbAdapter.execute(
          `INSERT INTO automation_run_journals (run_id, entries, chars, job_input) VALUES ($1, '[]'::jsonb, 0, '{}'::jsonb)`,
          { bind: [run.id] },
        );
        await dbAdapter.execute(
          `DELETE FROM automation_key_approvals WHERE automation_id = $1`,
          { bind: [automationId(KEYED)] },
        );
        let body = await invokeAs(token, 'list');
        assert.strictEqual(
          body.errors?.[0]?.code,
          'key-approval-ended',
          JSON.stringify(body),
        );
        let held = await getAutomationRun(dbAdapter, run.id);
        assert.deepEqual(
          [held?.state, held?.errorReason, held?.overlayBaseAttempt],
          ['waiting', null, run.attempt],
          'the run waits with the base its batch left',
        );
        let row = await getAutomation(dbAdapter, automationId(KEYED));
        assert.strictEqual(row?.state, 'waiting-for-key-approval');
      });

      test('an edit between the attempt’s read and the realm’s check is compared against the attempt’s read', async function (assert) {
        await switchOnApproved();
        let { version } = await keyApprovalsOf(KEYED);
        let { token: readBefore } = await runReading(KEYED, OWNER, version);
        await editCard(KEYED, callsOneMore);
        let edited = (await keyApprovalsOf(KEYED)).version;
        assert.notStrictEqual(edited, version, 'the edit changed the version');
        assert.deepEqual(
          await admit(readBefore),
          { refusal: null, operations: 1 },
          'a run that read the card before the edit is admitted',
        );
        let { token: readAfter } = await runReading(KEYED, OWNER, edited);
        let refused = (await admit(readAfter)).refusal;
        assert.strictEqual(
          refused?.code,
          'key-approval-ended',
          'a run that read the edited card is refused',
        );
        assert.strictEqual(
          refused?.shareId,
          undefined,
          'a refusal of the payer’s own key names no share',
        );
      });

      test('a params edit keeps the automation’s approvals matching, and its runs are served', async function (assert) {
        await switchOnApproved();
        let { version } = await keyApprovalsOf(KEYED);
        await editCard(KEYED, (attributes) => {
          attributes.params = [{ name: 'place', value: 'elsewhere' }];
        });
        let edited = await keyApprovalsOf(KEYED);
        assert.true(edited.approved, 'the approvals still match');
        assert.strictEqual(
          edited.version,
          version,
          'the version a confirmation names is unchanged',
        );
        let { token } = await runReading(
          KEYED,
          OWNER,
          await versionRead(KEYED, OWNER),
        );
        assert.deepEqual(
          await admit(token),
          { refusal: null, operations: 1 },
          'a run that read the edited card is admitted',
        );
      });

      module('Preview and Run now', function (hooks) {
        let shareId: string;
        hooks.beforeEach(async function () {
          // The realm's key is the owner's, approved for automations only.
          shareId = (await shareOwnKey(OWNER)).id;
          let approved = await approveOperation(OWNER, 'shared', { shareId });
          assert201(approved);
        });

        function assert201(response: { status: number; text: string }) {
          if (response.status !== 201) {
            throw new Error(
              `approving answered ${response.status}: ${response.text}`,
            );
          }
        }

        // A Preview of the shared automation started by `user`, its attempt
        // having read the card with `user` as payer.
        async function previewBy(user: string) {
          let { version } = await keyApprovalsOf(SHARED, user);
          return await runReading(SHARED, user, version, { manual: true });
        }

        test('a Preview using another owner’s automations-only binding is refused, at admission and at the call', async function (assert) {
          let { token, run } = await previewBy(WRITER);
          assert.strictEqual(
            await refusalOf(fillFor(run, 'shared')),
            'interactive-use-not-approved',
          );
          assert.strictEqual(
            (await admit(token)).refusal?.code,
            'interactive-use-not-approved',
          );
        });

        test('a Preview’s call refused for a key approval ends the run, and leaves the automation as it is', async function (assert) {
          // The automation is active with the Preview's starter as payer, so
          // a run of its triggers refused the same way would move it to
          // waiting for key approval.
          await fund(WRITER);
          let shown = (await switchOn(WRITER, SHARED)).body.meta.keyApprovals;
          assert201(
            await approveOperation(
              OWNER,
              'shared',
              { shareId },
              { id: cardURL(SHARED), version: shown.version },
            ),
          );
          let before = await getAutomation(dbAdapter, automationId(SHARED));
          assert.strictEqual(before?.state, 'active');
          let [capabilityKey, ...caps] = shown.version.split('.');
          let { token, run } = await runReading(
            SHARED,
            WRITER,
            ['0'.repeat(capabilityKey.length), ...caps].join('.'),
            { manual: true },
          );
          let body = await invokeAs(token, 'shared');
          assert.strictEqual(
            body.errors?.[0]?.code,
            'interactive-use-not-approved',
            JSON.stringify(body),
          );
          let ended = await getAutomationRun(dbAdapter, run.id);
          assert.strictEqual(ended?.state, 'error');
          assert.strictEqual(
            ended?.errorReason,
            'interactive-use-not-approved',
          );
          let after = await getAutomation(dbAdapter, automationId(SHARED));
          assert.strictEqual(after?.state, 'active');
          assert.strictEqual(after?.nextRun, before?.nextRun);
        });

        test('a Preview using a key its starter owns is served', async function (assert) {
          let { token, run } = await previewBy(OWNER);
          assert.strictEqual((await fillFor(run, 'shared')).length, 1);
          assert.deepEqual(await admit(token), {
            refusal: null,
            operations: 1,
          });
        });

        test('a run refused by a suspended share is answered with that share', async function (assert) {
          let suspended = await request
            .post(`/_key-shares/${shareId}/suspend`)
            .set('Authorization', auth(OWNER));
          assert.strictEqual(suspended.status, 200, suspended.text);
          let { token } = await previewBy(OWNER);
          let answer = await admit(token);
          assert.strictEqual(answer.refusal?.code, 'share-suspended');
          assert.strictEqual(
            answer.refusal?.shareId,
            shareId,
            'the admission names the share, which a notice opens the fix for',
          );
        });

        test('a Preview using a binding approved for interactive use is served, and counts against the share’s budget', async function (assert) {
          await dbAdapter.execute(
            `UPDATE key_bindings SET interactive = true WHERE share_id = $1`,
            { bind: [shareId] },
          );
          await dbAdapter.execute(
            `UPDATE key_shares SET daily_budget = 10 WHERE id = $1`,
            { bind: [shareId] },
          );
          let budgetUsed = async () => {
            let [row] = await dbAdapter.execute(
              `SELECT count FROM rate_limit_budgets WHERE budget_key = $1 AND period = 'day'`,
              { bind: [JSON.stringify(['key-limit', 'share', shareId])] },
            );
            return row ? Number(row.count) : 0;
          };
          let { run } = await previewBy(WRITER);
          assert.strictEqual((await fillFor(run, 'shared')).length, 1);
          assert.strictEqual(
            await budgetUsed(),
            1,
            'a Preview served through interactive use counts as an interactive call',
          );
          let { run: owners } = await previewBy(OWNER);
          await fillFor(owners, 'shared');
          assert.strictEqual(
            await budgetUsed(),
            1,
            'the key’s owner’s own Preview counts against nothing',
          );
        });

        test('a Preview using an approval that matches the card with its starter as payer is served', async function (assert) {
          await fund(WRITER);
          let shown = (await switchOn(WRITER, SHARED)).body.meta.keyApprovals;
          let { run: unapproved } = await previewBy(WRITER);
          assert.strictEqual(
            await refusalOf(fillFor(unapproved, 'shared')),
            'interactive-use-not-approved',
            'refused before the key’s owner approves the automation',
          );
          assert201(
            await approveOperation(
              OWNER,
              'shared',
              { shareId },
              { id: cardURL(SHARED), version: shown.version },
            ),
          );
          let { run } = await previewBy(WRITER);
          assert.strictEqual((await fillFor(run, 'shared')).length, 1);
        });
      });
    });

    // The automations the realm sends an `automation` event for while `act`
    // runs, as their realm's direct writers receive it.
    async function automationEventsDuring(act: () => Promise<unknown>) {
      let sent: string[] = [];
      let original = realm.broadcastAutomationEvent;
      realm.broadcastAutomationEvent = async (event) => {
        sent.push(event.automation);
        return await original.call(realm, event);
      };
      try {
        await act();
      } finally {
        realm.broadcastAutomationEvent = original;
      }
      return sent;
    }

    async function approvalRowsOf(path: string) {
      return await dbAdapter.execute(
        `SELECT binding_id, approved_by, capability_key, caps, updated_at FROM automation_key_approvals WHERE automation_id = $1 ORDER BY binding_id`,
        { bind: [automationId(path)] },
      );
    }

    test('an edit and its revert leave the automation active, with nobody asked to approve it again', async function (assert) {
      await switchOnApproved();
      let approvals = await approvalRowsOf(KEYED);
      await editCard(KEYED, callsOneMore);
      await reachesState(KEYED, 'waiting-for-key-approval');
      // The fixture as it was, which is the version its key owner approved.
      await editCard(KEYED, () => {});
      let row = await reachesState(KEYED, 'active');
      assert.notStrictEqual(row.nextRun, null, 'its schedule starts again');
      assert.deepEqual(
        await approvalRowsOf(KEYED),
        approvals,
        'the approval its key owner gave matches again, unchanged',
      );
      assert.true((await keyApprovalsOf(KEYED)).approved);
    });

    test('an edit that adds an operation needing a key to an automation with no approval moves it to waiting for key approval at once', async function (assert) {
      let switchedOn = await switchOn(OWNER, DAILY);
      assert.strictEqual(switchedOn.body.data.attributes.state, 'active');
      await realm.write(
        `${DAILY}.json`,
        automationFixture({
          operations: [{ type: INBOX, names: ['list'] }],
          path: DAILY,
          triggers: [
            {
              kind: 'cron',
              label: 'daily',
              expression: '0 9 * * *',
              timeZone: 'UTC',
            },
          ],
        })[`${DAILY}.json`],
      );
      let row = await reachesState(DAILY, 'waiting-for-key-approval');
      assert.strictEqual(row.nextRun, null);
      let [{ n }] = await dbAdapter.execute(
        `SELECT COUNT(*)::int AS n FROM automation_runs WHERE automation_id = $1`,
        { bind: [automationId(DAILY)] },
      );
      assert.strictEqual(n, 0, 'no run had to be refused to move it');
      assert.deepEqual(operationStates(await keyApprovalsOf(DAILY)), [
        {
          operation: 'list',
          state: 'missing',
          missing: [{ slot: 'userKey', canApprove: 'payer' }],
        },
      ]);
    });

    test('deleting a key sends an automation event for each automation it moved to waiting for key approval', async function (assert) {
      await switchOnApproved();
      let [{ key_id: keyId }] = await dbAdapter.execute(
        `SELECT b.key_id FROM automation_key_approvals a JOIN key_bindings b ON b.id = a.binding_id WHERE a.automation_id = $1`,
        { bind: [automationId(KEYED)] },
      );
      let sent = await automationEventsDuring(async () => {
        let deleted = await request
          .delete(`/_user-keys/${keyId}`)
          .set('Authorization', auth(OWNER))
          .set('Content-Type', 'application/json')
          .send({
            meta: {
              ticket: await keyWriteTicket(OWNER, 'delete', {
                keyId: keyId as string,
              }),
            },
          });
        assert.strictEqual(deleted.status, 204, deleted.text);
      });
      assert.deepEqual(sent, [automationId(KEYED)]);
      assert.strictEqual(
        (await getAutomation(dbAdapter, automationId(KEYED)))?.state,
        'waiting-for-key-approval',
      );
    });

    test('removing a grant sends an automation event for each automation it moved to waiting for key approval', async function (assert) {
      await switchOnApproved();
      let [{ grant_id: grantId }] = await dbAdapter.execute(
        `SELECT b.grant_id FROM automation_key_approvals a JOIN key_bindings b ON b.id = a.binding_id WHERE a.automation_id = $1`,
        { bind: [automationId(KEYED)] },
      );
      let sent = await automationEventsDuring(async () => {
        let removed = await request
          .delete(`/_user-key-grants/${grantId}`)
          .set('Authorization', await secureSessionAuth(dbAdapter, OWNER))
          .set('Origin', secureOriginURL.origin);
        assert.strictEqual(removed.status, 200, removed.text);
      });
      assert.deepEqual(sent, [automationId(KEYED)]);
      assert.strictEqual(
        (await getAutomation(dbAdapter, automationId(KEYED)))?.state,
        'waiting-for-key-approval',
      );
    });

    test('deleting a key sends an automation event for a paused automation its bindings served, which keeps its pause', async function (assert) {
      await switchOnApproved();
      assert.strictEqual(
        (await post(AUTOMATION_PAUSE_PATH, OWNER, {}, { id: cardURL(KEYED) }))
          .status,
        200,
      );
      let [{ key_id: keyId }] = await dbAdapter.execute(
        `SELECT b.key_id FROM automation_key_approvals a JOIN key_bindings b ON b.id = a.binding_id WHERE a.automation_id = $1`,
        { bind: [automationId(KEYED)] },
      );
      let sent = await automationEventsDuring(async () => {
        let deleted = await request
          .delete(`/_user-keys/${keyId}`)
          .set('Authorization', auth(OWNER))
          .set('Content-Type', 'application/json')
          .send({
            meta: {
              ticket: await keyWriteTicket(OWNER, 'delete', {
                keyId: keyId as string,
              }),
            },
          });
        assert.strictEqual(deleted.status, 204, deleted.text);
      });
      assert.deepEqual(
        sent,
        [automationId(KEYED)],
        'its approvals changed, so an open console reads it again',
      );
      assert.strictEqual(
        (await getAutomation(dbAdapter, automationId(KEYED)))?.state,
        'paused',
      );
    });

    // Changes a file of the realm on disk, as an edit made while no realm
    // server watched the files does: no incremental pass indexes it, and the
    // realm holds none of its earlier bytes, so a from-scratch pass is the
    // first to index it.
    // A from-scratch pass finds the files that changed by their modified
    // time, which the index holds to the second, so the edit moves the
    // file's time past the one indexed even when it lands in the same second.
    function editUnwatched(path: string, content: string) {
      let file = join(testRealmPath, path);
      let indexed = statSync(file).mtimeMs;
      writeFileSync(file, content);
      let modified = new Date(Math.max(Date.now(), indexed + 1000));
      utimesSync(file, modified, modified);
      realm.clearLocalSourceCaches();
    }

    // Runs a from-scratch pass over the realm, whose worker asks the realm to
    // check its automations' key approvals once the pass's hook has synced
    // them, and answers how many checks the realm ran. With `realmChecks`
    // false the realm answers the request without checking, which leaves the
    // automations as the hook alone moves them.
    async function fromScratchPass({ realmChecks = true } = {}) {
      let checks: Promise<void>[] = [];
      let original = realm.followAutomationKeyApprovalsAfterFromScratchPass;
      realm.followAutomationKeyApprovalsAfterFromScratchPass = function () {
        let check = realmChecks ? original.call(realm) : Promise.resolve();
        checks.push(check);
        return check;
      };
      try {
        await realm.reindex();
        await Promise.all(checks);
      } finally {
        realm.followAutomationKeyApprovalsAfterFromScratchPass = original;
      }
      return checks.length;
    }

    test('a revert a from-scratch pass is the first to index runs a waiting automation again, with nobody asked to approve it again', async function (assert) {
      await switchOnApproved();
      let approvals = await approvalRowsOf(KEYED);
      await editCard(KEYED, callsOneMore);
      await reachesState(KEYED, 'waiting-for-key-approval');
      // The realm's own check after that pass reads the card as the realm
      // holds it, so it settles before the file changes under it.
      await realm.incrementalIndexing();
      editUnwatched(`${KEYED}.json`, keyedFixture()[`${KEYED}.json`]);

      assert.strictEqual(
        await fromScratchPass({ realmChecks: false }),
        1,
        'the worker asks the realm once',
      );
      assert.strictEqual(
        (await getAutomation(dbAdapter, automationId(KEYED)))?.state,
        'waiting-for-key-approval',
        "the worker's index hook alone leaves it waiting",
      );

      await fromScratchPass();
      let row = await reachesState(KEYED, 'active');
      assert.notStrictEqual(row.nextRun, null, 'its schedule starts again');
      assert.deepEqual(
        await approvalRowsOf(KEYED),
        approvals,
        'the approval its key owner gave matches again, unchanged',
      );
    });

    test('an edit a from-scratch pass is the first to index, adding an operation needing a key to an automation with no approval, moves it to waiting for key approval', async function (assert) {
      let switchedOn = await switchOn(OWNER, DAILY);
      assert.strictEqual(switchedOn.body.data.attributes.state, 'active');
      editUnwatched(
        `${DAILY}.json`,
        automationFixture({
          operations: [{ type: INBOX, names: ['list'] }],
          path: DAILY,
          triggers: [
            {
              kind: 'cron',
              label: 'daily',
              expression: '0 9 * * *',
              timeZone: 'UTC',
            },
          ],
        })[`${DAILY}.json`],
      );

      await fromScratchPass();
      let row = await reachesState(DAILY, 'waiting-for-key-approval');
      assert.strictEqual(row.nextRun, null);
      assert.deepEqual(operationStates(await keyApprovalsOf(DAILY)), [
        {
          operation: 'list',
          state: 'missing',
          missing: [{ slot: 'userKey', canApprove: 'payer' }],
        },
      ]);
    });

    test('a from-scratch pass leaves a paused automation paused', async function (assert) {
      await switchOnApproved();
      await editCard(KEYED, callsOneMore);
      await reachesState(KEYED, 'waiting-for-key-approval');
      await realm.incrementalIndexing();
      assert.strictEqual(
        (await post(AUTOMATION_PAUSE_PATH, OWNER, {}, { id: cardURL(KEYED) }))
          .status,
        200,
      );
      editUnwatched(`${KEYED}.json`, keyedFixture()[`${KEYED}.json`]);

      assert.strictEqual(
        await fromScratchPass(),
        0,
        'the worker asks nothing of a realm whose automations are all paused',
      );
      assert.strictEqual(
        (await getAutomation(dbAdapter, automationId(KEYED)))?.state,
        'paused',
      );
    });

    test('the request to check the automations’ key approvals takes a caller the realm grants write', async function (assert) {
      let path = `${new URL(realm.url).pathname}_follow-automation-key-approvals`;
      let refused = await request
        .post(path)
        .set('Accept', 'application/vnd.api+json')
        .set('Authorization', `Bearer ${createJWT(realm, READER, ['read'])}`);
      assert.strictEqual(refused.status, 403, refused.text);
      let answered = await request
        .post(path)
        .set('Accept', 'application/vnd.api+json')
        .set(
          'Authorization',
          `Bearer ${createJWT(realm, WRITER, ['read', 'write'])}`,
        );
      assert.strictEqual(answered.status, 202, answered.text);
    });

    // Runs an incremental pass over `paths` that no realm awaits, enqueued
    // the way the prerender reconcile retries a transient failure, whose
    // worker asks the realm to check the key approvals of the automations
    // the pass touched, and waits for the check the request started. Answers
    // the automation ids of each request the realm got. With `realmChecks`
    // false the realm answers without checking, which leaves the automations
    // as the hook alone moves them.
    async function workerPass(paths: string[], { realmChecks = true } = {}) {
      let asked: string[][] = [];
      let original = realm.followAutomationKeyApprovalsAfterWorkerPass;
      realm.followAutomationKeyApprovalsAfterWorkerPass = function (
        automationIds,
        opts,
      ) {
        asked.push([...automationIds]);
        return realmChecks
          ? original.call(realm, automationIds, opts)
          : Promise.resolve();
      };
      try {
        let job = await publisher.publish({
          jobType: 'incremental-index',
          concurrencyGroup: indexingConcurrencyGroup(realm.url),
          timeout: INCREMENTAL_INDEX_JOB_TIMEOUT_SEC,
          priority: systemInitiatedIndexPriority(realm.url),
          args: makeIncrementalArgsWithCallerMetadata(
            {
              realmURL: realm.url,
              realmUsername: await realm.getRealmOwnerUsername(),
              changes: paths.map((path) => ({
                url: `${realm.url}${path}`,
                operation: 'update' as const,
              })),
              ignoreData: {},
            },
            null,
          ),
        });
        // The worker waits for the realm's answer before it settles the job,
        // and the check the answer started is among the realm's indexing.
        await job.done;
        await realm.incrementalIndexing();
      } finally {
        realm.followAutomationKeyApprovalsAfterWorkerPass = original;
      }
      return asked;
    }

    test("a revert a worker's incremental pass is the first to index runs a waiting automation again, with nobody asked to approve it again", async function (assert) {
      await switchOnApproved();
      let approvals = await approvalRowsOf(KEYED);
      await editCard(KEYED, callsOneMore);
      await reachesState(KEYED, 'waiting-for-key-approval');
      // The realm's own check after that pass reads the card as the realm
      // holds it, so it settles before the file changes under it.
      await realm.incrementalIndexing();
      editUnwatched(`${KEYED}.json`, keyedFixture()[`${KEYED}.json`]);

      assert.deepEqual(
        await workerPass([`${KEYED}.json`], { realmChecks: false }),
        [[automationId(KEYED)]],
        'the worker asks the realm once, naming the automation whose card the pass touched',
      );
      assert.strictEqual(
        (await getAutomation(dbAdapter, automationId(KEYED)))?.state,
        'waiting-for-key-approval',
        "the worker's index hook alone leaves it waiting",
      );

      await workerPass([`${KEYED}.json`]);
      let row = await reachesState(KEYED, 'active');
      assert.notStrictEqual(row.nextRun, null, 'its schedule starts again');
      assert.deepEqual(
        await approvalRowsOf(KEYED),
        approvals,
        'the approval its key owner gave matches again, unchanged',
      );
    });

    test("an edit a worker's incremental pass is the first to index, adding an operation needing a key to an automation with no approval, moves it to waiting for key approval", async function (assert) {
      let switchedOn = await switchOn(OWNER, DAILY);
      assert.strictEqual(switchedOn.body.data.attributes.state, 'active');
      editUnwatched(
        `${DAILY}.json`,
        automationFixture({
          operations: [{ type: INBOX, names: ['list'] }],
          path: DAILY,
          triggers: [
            {
              kind: 'cron',
              label: 'daily',
              expression: '0 9 * * *',
              timeZone: 'UTC',
            },
          ],
        })[`${DAILY}.json`],
      );

      await workerPass([`${DAILY}.json`]);
      let row = await reachesState(DAILY, 'waiting-for-key-approval');
      assert.strictEqual(row.nextRun, null);
      assert.deepEqual(operationStates(await keyApprovalsOf(DAILY)), [
        {
          operation: 'list',
          state: 'missing',
          missing: [{ slot: 'userKey', canApprove: 'payer' }],
        },
      ]);
    });

    test("a worker's incremental pass doesn't ask the realm to check a paused automation", async function (assert) {
      await switchOnApproved();
      await switchOn(OWNER, DAILY);
      assert.strictEqual(
        (await post(AUTOMATION_PAUSE_PATH, OWNER, {}, { id: cardURL(KEYED) }))
          .status,
        200,
      );

      assert.deepEqual(
        await workerPass([`${KEYED}-script.js`, `${DAILY}.json`]),
        [[automationId(DAILY)]],
      );
      assert.strictEqual(
        (await getAutomation(dbAdapter, automationId(KEYED)))?.state,
        'paused',
      );
    });

    test("an incremental pass the realm awaits is checked by the realm and at its worker's request, and the second check moves and reports nothing", async function (assert) {
      await switchOnApproved();
      await editCard(KEYED, callsOneMore);
      await reachesState(KEYED, 'waiting-for-key-approval');
      await realm.incrementalIndexing();

      let asked: string[][] = [];
      let original = realm.followAutomationKeyApprovalsAfterWorkerPass;
      realm.followAutomationKeyApprovalsAfterWorkerPass = function (
        automationIds,
        opts,
      ) {
        asked.push([...automationIds]);
        return original.call(realm, automationIds, opts);
      };
      let sent: string[];
      try {
        sent = await automationEventsDuring(async () => {
          await realm.write(`${KEYED}.json`, keyedFixture()[`${KEYED}.json`]);
          await realm.incrementalIndexing();
        });
      } finally {
        realm.followAutomationKeyApprovalsAfterWorkerPass = original;
      }
      assert.deepEqual(
        asked,
        [[automationId(KEYED)]],
        "the realm's own pass asks the realm too",
      );
      assert.strictEqual(
        (await getAutomation(dbAdapter, automationId(KEYED)))?.state,
        'active',
      );
      assert.deepEqual(
        sent,
        [automationId(KEYED)],
        'one automation event, for the one move',
      );
    });

    test('the request to check the automations’ key approvals starts checking only the automations its body names, and refuses a body that names none', async function (assert) {
      let path = `${new URL(realm.url).pathname}_follow-automation-key-approvals`;
      let auth = `Bearer ${createJWT(realm, WRITER, ['read', 'write'])}`;
      let asked: { automationIds: string[]; reportChanges: boolean }[] = [];
      let fromScratch = 0;
      let original = realm.followAutomationKeyApprovalsAfterWorkerPass;
      let originalFromScratch =
        realm.followAutomationKeyApprovalsAfterFromScratchPass;
      realm.followAutomationKeyApprovalsAfterWorkerPass = async function (
        automationIds,
        { reportChanges },
      ) {
        asked.push({ automationIds: [...automationIds], reportChanges });
      };
      realm.followAutomationKeyApprovalsAfterFromScratchPass =
        async function () {
          fromScratch++;
        };
      try {
        let answered = await request
          .post(path)
          .set('Accept', 'application/vnd.api+json')
          .set('Content-Type', 'application/json')
          .set('Authorization', auth)
          .send(
            JSON.stringify({
              automationIds: [automationId(KEYED)],
              reportChanges: false,
            }),
          );
        assert.strictEqual(answered.status, 202, answered.text);
        for (let body of [
          'not json',
          '{}',
          '{"automationIds":[1]}',
          '{"automationIds":[]}',
          '{"automationIds":["x"],"reportChanges":"no"}',
        ]) {
          let refused = await request
            .post(path)
            .set('Accept', 'application/vnd.api+json')
            .set('Content-Type', 'application/json')
            .set('Authorization', auth)
            .send(body);
          assert.strictEqual(refused.status, 400, `${body}: ${refused.text}`);
        }
      } finally {
        realm.followAutomationKeyApprovalsAfterWorkerPass = original;
        realm.followAutomationKeyApprovalsAfterFromScratchPass =
          originalFromScratch;
      }
      assert.deepEqual(asked, [
        { automationIds: [automationId(KEYED)], reportChanges: false },
      ]);
      assert.strictEqual(fromScratch, 0, 'it checks no other automation');
    });

    test('approving a slot again with another key sends an automation event for the automation whose approval it ended', async function (assert) {
      await switchOnApproved();
      let other = await addKey(OWNER, 'vendor-backup');
      let sent = await automationEventsDuring(async () => {
        let approved = await approveOperation(OWNER, 'list', {
          keyId: other.id,
        });
        assert.strictEqual(approved.status, 201, approved.text);
      });
      assert.deepEqual(sent, [automationId(KEYED)]);
      assert.strictEqual(
        (await getAutomation(dbAdapter, automationId(KEYED)))?.state,
        'waiting-for-key-approval',
        'its approval was given for the key the binding sent before',
      );
    });

    // Switches the shared automation on with WRITER's share approved for it,
    // and answers the share.
    async function switchOnShared() {
      let share = await shareOwnKey(WRITER);
      let shown = (await switchOn(OWNER, SHARED)).body.meta.keyApprovals;
      let approved = await approveOperation(
        WRITER,
        'shared',
        { shareId: share.id },
        { id: cardURL(SHARED), version: shown.version },
      );
      if (approved.status !== 201) {
        throw new Error(
          `approving shared answered ${approved.status}: ${approved.text}`,
        );
      }
      await reachesState(SHARED, 'active');
      return share;
    }

    test('unsharing a key sends an automation event for each automation its share’s bindings served, and moves it to waiting for key approval', async function (assert) {
      let share = await switchOnShared();
      let sent = await automationEventsDuring(async () => {
        let unshared = await request
          .delete(`/_key-shares/${share.id}`)
          .set('Authorization', auth(WRITER));
        assert.strictEqual(unshared.status, 204, unshared.text);
      });
      assert.deepEqual(sent, [automationId(SHARED)]);
      assert.strictEqual(
        (await getAutomation(dbAdapter, automationId(SHARED)))?.state,
        'waiting-for-key-approval',
      );
    });

    test('swapping a key into a share sends an automation event for each automation whose approval of its bindings the swap ended', async function (assert) {
      let share = await switchOnShared();
      let suspended = await request
        .post(`/_key-shares/${share.id}/suspend`)
        .set('Authorization', auth(OWNER));
      assert.strictEqual(suspended.status, 200, suspended.text);
      let key = await addKey(OWNER);
      let ticket = (
        await mintKeyWriteTicket(dbAdapter, OWNER, {
          action: 'swap',
          keyId: key.id,
          realmURL: null,
          shareId: share.id,
        })
      ).ticket;
      let sent = await automationEventsDuring(async () => {
        let swapped = await request
          .post(`/_key-shares/${share.id}/swap`)
          .set('Authorization', await secureSessionAuth(dbAdapter, OWNER))
          .set('Origin', secureOriginURL.origin)
          .set('Content-Type', 'application/json')
          .send({
            data: { type: 'key-share', attributes: { keyId: key.id } },
            meta: { ticket },
          });
        assert.strictEqual(swapped.status, 200, swapped.text);
      });
      assert.deepEqual(sent, [automationId(SHARED)]);
      assert.strictEqual(
        (await getAutomation(dbAdapter, automationId(SHARED)))?.state,
        'waiting-for-key-approval',
        'the approval was given for the key the share held before',
      );
    });

    test('a revert written with no realm events runs the automation again and sends no automation event', async function (assert) {
      await switchOnApproved();
      await editCard(KEYED, callsOneMore);
      await reachesState(KEYED, 'waiting-for-key-approval');
      await realm.incrementalIndexing();
      let sent = await automationEventsDuring(async () => {
        await realm.write(`${KEYED}.json`, keyedFixture()[`${KEYED}.json`], {
          broadcastRealmEvents: false,
        });
        await realm.incrementalIndexing();
      });
      assert.strictEqual(
        (await getAutomation(dbAdapter, automationId(KEYED)))?.state,
        'active',
        'the realm’s check moved the row once the pass landed',
      );
      assert.deepEqual(sent, [], 'and reported nothing');
    });

    test('removing the automation removes its approvals', async function (assert) {
      await switchOnApproved();
      assert.strictEqual(
        (await post(AUTOMATION_REMOVE_PATH, OWNER, {}, { id: cardURL(KEYED) }))
          .status,
        200,
      );
      let [{ n }] = await dbAdapter.execute(
        `SELECT COUNT(*)::int AS n FROM automation_key_approvals WHERE automation_id = $1`,
        { bind: [automationId(KEYED)] },
      );
      assert.strictEqual(n, 0);
    });
  });

  module('key approvals on the automation status', function (hooks) {
    hooks.beforeEach(function () {
      configureOutbound({ devAllowlist: ['127.0.0.1', 'localhost'] });
    });
    hooks.afterEach(function () {
      resetOutbound();
    });

    // The automation's key approvals as `viewer`, a direct writer, reads
    // them on its card's status.
    async function statusKeyApprovals(
      path: string,
      viewer = OWNER,
      { ask = true }: { ask?: boolean } = {},
    ) {
      let query = new URLSearchParams({ automation: cardURL(path) });
      if (ask) {
        query.set('keyApprovals', 'true');
      }
      let response = await request
        .get(`${new URL(realm.url).pathname}_automation-status?${query}`)
        .set('Accept', 'application/json')
        .set(
          'Authorization',
          `Bearer ${createJWT(realm, viewer, ['read', 'write'])}`,
        );
      if (response.status !== 200) {
        throw new Error(
          `the status answered ${response.status}: ${response.text}`,
        );
      }
      return response.body.data.attributes.keyApprovals;
    }

    // Each slot of each operation, without the time it was approved.
    function slotsOf(keyApprovals: AutomationKeyApprovalStatus): {
      operation: string;
      slots: (Omit<SlotKeyApprovalStatus, 'approvedAt' | 'share'> & {
        share?: string;
      })[];
    }[] {
      return keyApprovals.operations.map(({ operation, slots }) => ({
        operation,
        slots: slots.map(({ approvedAt: _approvedAt, share, ...slot }) => ({
          ...slot,
          ...(share ? { share: share.label } : {}),
        })),
      }));
    }

    async function approveSharedFor(path: string, version: string) {
      let share = await shareOwnKey(WRITER);
      let approved = await approveOperation(
        WRITER,
        'shared',
        { shareId: share.id },
        { id: cardURL(path), version },
      );
      if (approved.status !== 201) {
        throw new Error(
          `approving shared answered ${approved.status}: ${approved.text}`,
        );
      }
      return share;
    }

    async function automationEventsDuring(act: () => Promise<unknown>) {
      let sent: string[] = [];
      let original = realm.broadcastAutomationEvent;
      realm.broadcastAutomationEvent = async (event) => {
        sent.push(event.automation);
        return await original.call(realm, event);
      };
      try {
        await act();
      } finally {
        realm.broadcastAutomationEvent = original;
      }
      return sent;
    }

    test('the status carries key approvals only when asked, and only for a switched-on automation', async function (assert) {
      assert.strictEqual(
        await statusKeyApprovals(KEYED),
        undefined,
        'an automation that is off has no payer to check approvals for',
      );
      await switchOn(OWNER, KEYED);
      assert.strictEqual(
        await statusKeyApprovals(KEYED, OWNER, { ask: false }),
        undefined,
        'a status read that does not ask checks nothing',
      );
      assert.false((await statusKeyApprovals(KEYED)).approved);
    });

    test('a boxel:read token reads the key approvals its user’s session reads, and a non-writer’s token none', async function (assert) {
      async function boxelReadToken(user: string) {
        await ensureTestUser(dbAdapter, user);
        let { id: userId } = (await getUserByMatrixUserId(dbAdapter, user))!;
        let { token } = await mintOAuthToken(dbAdapter, {
          userId,
          resource: oauthIssuer(realmURL.origin),
          scope: 'boxel:read',
        });
        return `Bearer ${token}`;
      }
      let status = `${new URL(realm.url).pathname}_automation-status?${new URLSearchParams(
        { automation: cardURL(KEYED), keyApprovals: 'true' },
      )}`;
      await switchOn(OWNER, KEYED);
      let response = await request
        .get(status)
        .set('Accept', 'application/json')
        .set('Authorization', await boxelReadToken(OWNER));
      assert.strictEqual(response.status, 200, response.text);
      let { keyApprovals } = response.body.data.attributes;
      assert.false(keyApprovals.approved, 'the owner’s key isn’t approved yet');
      assert.deepEqual(
        keyApprovals,
        await statusKeyApprovals(KEYED),
        'the token reads what its user’s session reads',
      );
      let reader = await request
        .get(status)
        .set('Accept', 'application/json')
        .set('Authorization', await boxelReadToken(READER));
      assert.strictEqual(reader.status, 200, reader.text);
      assert.false(
        reader.body.meta.directWriter,
        'the reader is told they aren’t a direct writer',
      );
      assert.strictEqual(
        reader.body.data,
        null,
        'the reader is shown no status, so no key approvals',
      );
    });

    test('every key approved: each slot names its key and when its owner approved the automation', async function (assert) {
      let shown = (await switchOn(OWNER, KEYED)).body.meta.keyApprovals;
      let key = await addKey(OWNER, 'Vendor key');
      let approved = await approveOperation(
        OWNER,
        'list',
        { keyId: key.id },
        { id: cardURL(KEYED), version: shown.version },
      );
      assert.strictEqual(approved.status, 201, approved.text);
      await reachesState(KEYED, 'active');
      let keyApprovals = await statusKeyApprovals(KEYED);
      assert.true(keyApprovals.approved);
      assert.deepEqual(slotsOf(keyApprovals), [
        {
          operation: 'list',
          slots: [
            {
              slot: 'userKey',
              kind: 'userKey',
              state: 'approved',
              key: { name: 'Vendor key' },
              viewerIsKeyOwner: true,
              keyOwner: OWNER,
            },
          ],
        },
      ]);
      let [{ updated_at }] = await dbAdapter.execute(
        `SELECT updated_at FROM automation_key_approvals WHERE automation_id = $1`,
        { bind: [automationId(KEYED)] },
      );
      assert.strictEqual(
        keyApprovals.operations[0].slots[0].approvedAt,
        new Date(updated_at as string).toISOString(),
        'the slot says when the key’s owner approved the automation',
      );
      assert.deepEqual(
        slotsOf(await statusKeyApprovals(KEYED, WRITER))[0].slots[0],
        {
          slot: 'userKey',
          kind: 'userKey',
          state: 'approved',
          viewerIsKeyOwner: false,
          keyOwner: OWNER,
        },
        'a personal key’s name is shown to its owner alone',
      );
    });

    test('an approval waiting on the viewer links the viewer to the approve page', async function (assert) {
      await switchOn(OWNER, KEYED);
      assert.deepEqual(slotsOf(await statusKeyApprovals(KEYED)), [
        {
          operation: 'list',
          slots: [
            {
              slot: 'userKey',
              kind: 'userKey',
              state: 'waiting',
              viewerIsKeyOwner: true,
              keyOwner: OWNER,
              fix: 'approve',
            },
          ],
        },
      ]);
    });

    test('an approval waiting on someone else names who acts, and links only the key’s owner', async function (assert) {
      await shareOwnKey(WRITER);
      await switchOn(OWNER, SHARED);
      assert.deepEqual(
        slotsOf(await statusKeyApprovals(SHARED, OWNER)),
        [
          {
            operation: 'shared',
            slots: [
              {
                slot: 'apiKey',
                kind: 'apiKey',
                state: 'waiting',
                viewerIsKeyOwner: false,
                keyOwner: WRITER,
                actor: 'key-owner',
              },
            ],
          },
        ],
        'the payer is told the share’s owner approves, and gets no link',
      );
      assert.deepEqual(
        slotsOf(await statusKeyApprovals(SHARED, WRITER))[0].slots[0],
        {
          slot: 'apiKey',
          kind: 'apiKey',
          state: 'waiting',
          viewerIsKeyOwner: true,
          keyOwner: WRITER,
          fix: 'approve',
        },
        'the share’s owner gets the approve link',
      );
    });

    test('an approved share names the share and its owner', async function (assert) {
      let shown = (await switchOn(OWNER, SHARED)).body.meta.keyApprovals;
      let sent = await automationEventsDuring(() =>
        approveSharedFor(SHARED, shown.version),
      );
      assert.deepEqual(
        sent.filter((id) => id === automationId(SHARED)),
        [automationId(SHARED)],
        'an approval that makes the automation active is reported once',
      );
      await reachesState(SHARED, 'active');
      assert.deepEqual(slotsOf(await statusKeyApprovals(SHARED)), [
        {
          operation: 'shared',
          slots: [
            {
              slot: 'apiKey',
              kind: 'apiKey',
              state: 'approved',
              share: 'Vendor automation-routes-writer',
              viewerIsKeyOwner: false,
              keyOwner: WRITER,
            },
          ],
        },
      ]);
    });

    test('a binding that needs reapproval links its key’s owner to review the changes', async function (assert) {
      let shown = (await switchOn(OWNER, SHARED)).body.meta.keyApprovals;
      await approveSharedFor(SHARED, shown.version);
      await dbAdapter.execute(
        `UPDATE key_bindings SET state = 'needs-reapproval' WHERE realm_url = $1 AND operation_name = 'shared'`,
        { bind: [realmURL.href] },
      );
      let [ownerView] = slotsOf(await statusKeyApprovals(SHARED, OWNER));
      assert.deepEqual(
        [ownerView.slots[0].state, ownerView.slots[0].actor],
        ['needs-reapproval', 'key-owner'],
      );
      let [writerView] = slotsOf(await statusKeyApprovals(SHARED, WRITER));
      assert.deepEqual(
        [writerView.slots[0].state, writerView.slots[0].fix],
        ['needs-reapproval', 'review-changes'],
      );
    });

    test('a suspended share links any realm administrator to swap a key in', async function (assert) {
      let shown = (await switchOn(OWNER, SHARED)).body.meta.keyApprovals;
      let share = await approveSharedFor(SHARED, shown.version);
      let sent = await automationEventsDuring(async () => {
        let suspended = await request
          .post(`/_key-shares/${share.id}/suspend`)
          .set('Authorization', auth(OWNER));
        assert.strictEqual(suspended.status, 200, suspended.text);
      });
      assert.deepEqual(
        sent.filter((id) => id === automationId(SHARED)),
        [automationId(SHARED)],
        'suspending the share tells the realm’s direct writers once',
      );
      let [{ slots }] = slotsOf(await statusKeyApprovals(SHARED, OWNER));
      assert.deepEqual(
        [slots[0].state, slots[0].share, slots[0].fix],
        ['share-suspended', 'Vendor automation-routes-writer', 'swap-key'],
      );
      let [full] = (await statusKeyApprovals(SHARED, OWNER)).operations;
      assert.deepEqual(
        full.slots[0].share,
        {
          id: share.id,
          label: 'Vendor automation-routes-writer',
          suspensionReason: 'suspended-by-writer',
          suspendedBy: OWNER,
          suspendedByViewer: true,
        },
        'the slot says why the share is suspended, and who suspended it',
      );
    });

    test('a rejected key keeps its approval and links its owner to replace the key', async function (assert) {
      let shown = (await switchOn(OWNER, KEYED)).body.meta.keyApprovals;
      let key = await addKey(OWNER);
      let approved = await approveOperation(
        OWNER,
        'list',
        { keyId: key.id },
        { id: cardURL(KEYED), version: shown.version },
      );
      assert.strictEqual(approved.status, 201, approved.text);
      await dbAdapter.execute(
        `UPDATE user_key_grants SET state = 'rejected', rejected_at = now(), last_probe_at = now() WHERE key_id = $1`,
        { bind: [key.id] },
      );
      let keyApprovals = await statusKeyApprovals(KEYED);
      let [slot] = keyApprovals.operations[0].slots;
      assert.deepEqual(
        [slot.state, slot.fix, typeof slot.approvedAt],
        ['key-rejected', 'replace-key', 'string'],
      );
      assert.true(
        keyApprovals.approved,
        'a rejected key ends no approval, so the automation is still approved',
      );
      let [{ slots }] = slotsOf(await statusKeyApprovals(KEYED, WRITER));
      assert.deepEqual(
        [slots[0].state, slots[0].fix, slots[0].actor, slots[0].keyOwner],
        ['key-rejected', undefined, 'key-owner', OWNER],
        'another realm administrator is told the key’s owner replaces the key',
      );
    });

    test('a refused share links its key’s owner to replace the key, and any other realm administrator to replace the shared key', async function (assert) {
      let shown = (await switchOn(OWNER, SHARED)).body.meta.keyApprovals;
      let share = await approveSharedFor(SHARED, shown.version);
      await dbAdapter.execute(
        `UPDATE user_key_grants SET state = 'rejected', rejected_at = now(), last_probe_at = now() WHERE key_id = $1`,
        { bind: [share.keyId!] },
      );
      let [writerView] = (await statusKeyApprovals(SHARED, WRITER)).operations;
      assert.deepEqual(
        [
          writerView.slots[0].state,
          writerView.slots[0].viewerIsKeyOwner,
          writerView.slots[0].fix,
          writerView.slots[0].actor,
        ],
        ['key-rejected', true, 'replace-key', undefined],
        'the key’s owner replaces the key itself',
      );
      let [ownerView] = (await statusKeyApprovals(SHARED, OWNER)).operations;
      assert.deepEqual(
        [
          ownerView.slots[0].state,
          ownerView.slots[0].viewerIsKeyOwner,
          ownerView.slots[0].fix,
          ownerView.slots[0].actor,
          ownerView.slots[0].share?.id,
        ],
        ['key-rejected', false, 'swap-key', undefined, share.id],
        'another realm administrator replaces the shared key with one of their own keys',
      );
    });

    test('a shared OAuth app that can’t mint stays its owner’s to fix, with no replace offered to other realm administrators', async function (assert) {
      let shown = (await switchOn(OWNER, SHARED)).body.meta.keyApprovals;
      let share = await approveSharedFor(SHARED, shown.version);
      // The shared key becomes a client_credentials app whose token endpoint
      // refused its secret.
      await dbAdapter.execute(
        `UPDATE user_keys SET kind = 'oauth-client' WHERE id = $1`,
        {
          bind: [share.keyId!],
        },
      );
      await dbAdapter.execute(
        `INSERT INTO oauth_clients (key_id, client_id, grant_type, token_url, token_auth, api_hosts, state, broken_at) VALUES ($1, 'machine', 'client_credentials', $2, 'client_secret_post', ARRAY['127.0.0.1:4547'], 'broken', now())`,
        { bind: [share.keyId!, `${VENDOR}/token`] },
      );
      let [ownerView] = (await statusKeyApprovals(SHARED, OWNER)).operations;
      assert.deepEqual(
        [
          ownerView.slots[0].state,
          ownerView.slots[0].fix,
          ownerView.slots[0].actor,
        ],
        ['key-rejected', undefined, 'key-owner'],
        'the swap would refuse the share, so another realm administrator is told the key’s owner fixes it',
      );
      let [writerView] = (await statusKeyApprovals(SHARED, WRITER)).operations;
      assert.deepEqual(
        [writerView.slots[0].state, writerView.slots[0].fix],
        ['key-rejected', 'replace-key'],
        'the app’s owner replaces the app’s secret',
      );
    });

    test('an {{apiKey}} slot with no share links any realm administrator to share a key', async function (assert) {
      await switchOn(OWNER, SHARED);
      assert.deepEqual(slotsOf(await statusKeyApprovals(SHARED)), [
        {
          operation: 'shared',
          slots: [
            {
              slot: 'apiKey',
              kind: 'apiKey',
              state: 'no-share',
              viewerIsKeyOwner: false,
              keyOwner: null,
              fix: 'share-key',
            },
          ],
        },
      ]);
    });

    test('sharing a key tells the realm’s direct writers, and the slot then waits on the share’s owner', async function (assert) {
      await switchOn(OWNER, SHARED);
      await shareOwnKey(WRITER);
      let key = await addKey(OWNER, 'second');
      let routeSent = await automationEventsDuring(async () => {
        let shared = await request
          .post('/_key-shares')
          .set('Authorization', await secureSessionAuth(dbAdapter, OWNER))
          .set('Origin', secureOriginURL.origin)
          .set('Content-Type', 'application/json')
          .send({
            data: {
              type: 'key-share',
              attributes: {
                realm: realmURL.href,
                keyId: key.id,
                label: 'Owner vendor',
              },
            },
            meta: {
              ticket: await keyWriteTicket(OWNER, 'share', { keyId: key.id }),
            },
          });
        assert.strictEqual(shared.status, 201, shared.text);
      });
      assert.deepEqual(
        routeSent.filter((id) => id === automationId(SHARED)),
        [automationId(SHARED)],
        'sharing a key through the route tells the realm’s direct writers once',
      );
      let [{ slots }] = slotsOf(await statusKeyApprovals(SHARED, OWNER));
      assert.deepEqual(
        [
          slots[0].state,
          slots[0].keyOwner,
          slots[0].viewerIsKeyOwner,
          slots[0].fix,
          slots[0].actor,
        ],
        ['waiting', null, true, 'approve', undefined],
        'with shares of two people, no one owner is named, and the viewer who owns one approves',
      );
    });

    test('a share of a sign-in app is no share an automation can send', async function (assert) {
      let share = await shareOwnKey(WRITER);
      await dbAdapter.execute(
        `INSERT INTO oauth_clients (key_id, client_id, grant_type, token_url, authorize_url, token_auth) VALUES ($1, 'sign-in', 'authorization_code', $2, $3, 'client_secret_post')`,
        { bind: [share.keyId!, `${VENDOR}/token`, `${VENDOR}/authorize`] },
      );
      await switchOn(OWNER, SHARED);
      let [{ slots }] = slotsOf(await statusKeyApprovals(SHARED, WRITER));
      assert.deepEqual(
        [slots[0].state, slots[0].fix],
        ['no-share', 'share-key'],
        'the app’s owner is offered no approval the approve page has nothing for',
      );
    });

    test('a share whose key doesn’t fit the slot is no share the slot can use', async function (assert) {
      let share = await shareOwnKey(WRITER);
      // The share's key is good only at another API host than the one the
      // operation calls, so the approve page offers the share for nothing.
      await dbAdapter.execute(
        `INSERT INTO oauth_clients (key_id, client_id, grant_type, token_url, token_auth, api_hosts) VALUES ($1, 'elsewhere', 'client_credentials', $2, 'client_secret_post', ARRAY['api.github.com'])`,
        { bind: [share.keyId!, `${VENDOR}/token`] },
      );
      let shown = (await switchOn(OWNER, SHARED)).body.meta.keyApprovals;
      assert.deepEqual(
        shown.operations.map(
          ({ missing }: { missing: { canApprove: string }[] }) =>
            missing.map(({ canApprove }) => canApprove),
        ),
        [['nobody-yet']],
        'the switch-on screen finds nobody who can approve the slot',
      );
      let [{ slots }] = slotsOf(await statusKeyApprovals(SHARED, WRITER));
      assert.deepEqual(
        [slots[0].state, slots[0].fix],
        ['no-share', 'share-key'],
        'the section offers the share’s owner no approval the approve page can’t give',
      );
    });

    test('resuming a suspended share tells the realm’s direct writers of an automation the suspension left active', async function (assert) {
      let shown = (await switchOn(OWNER, SHARED)).body.meta.keyApprovals;
      let share = await approveSharedFor(SHARED, shown.version);
      await reachesState(SHARED, 'active');
      let suspended = await request
        .post(`/_key-shares/${share.id}/suspend`)
        .set('Authorization', auth(OWNER));
      assert.strictEqual(suspended.status, 200, suspended.text);
      let ticket = (
        await mintKeyWriteTicket(dbAdapter, OWNER, {
          action: 'resume',
          keyId: null,
          realmURL: null,
          shareId: share.id,
        })
      ).ticket;
      let sent = await automationEventsDuring(async () => {
        let resumed = await request
          .post(`/_key-shares/${share.id}/resume`)
          .set('Authorization', auth(OWNER))
          .set('Content-Type', 'application/json')
          .send({ meta: { ticket } });
        assert.strictEqual(resumed.status, 200, resumed.text);
      });
      assert.deepEqual(
        sent.filter((id) => id === automationId(SHARED)),
        [automationId(SHARED)],
        'resuming the share tells the realm’s direct writers once',
      );
      let [{ slots }] = slotsOf(await statusKeyApprovals(SHARED));
      assert.strictEqual(slots[0].state, 'approved');
    });

    test('replacing a key tells the direct writers of each realm whose bindings use the key', async function (assert) {
      let shown = (await switchOn(OWNER, KEYED)).body.meta.keyApprovals;
      let key = await addKey(OWNER);
      let approved = await approveOperation(
        OWNER,
        'list',
        { keyId: key.id },
        { id: cardURL(KEYED), version: shown.version },
      );
      assert.strictEqual(approved.status, 201, approved.text);
      let sent = await automationEventsDuring(async () => {
        let replaced = await request
          .patch(`/_user-keys/${key.id}`)
          .set('Authorization', auth(OWNER))
          .set('Content-Type', 'application/json')
          .send({
            data: {
              type: 'user-key',
              id: key.id,
              attributes: { value: 'sk-replaced-routes-key' },
            },
            meta: {
              ticket: await keyWriteTicket(OWNER, 'replace', { keyId: key.id }),
            },
          });
        assert.strictEqual(replaced.status, 200, replaced.text);
      });
      assert.deepEqual(
        sent.filter((id) => id === automationId(KEYED)),
        [automationId(KEYED)],
        'replacing the key tells the realm’s direct writers once',
      );
    });

    test('a key’s owner who shares no realm grant with the viewer is not named (ADR 011)', async function (assert) {
      let shown = (await switchOn(OWNER, SHARED)).body.meta.keyApprovals;
      await approveSharedFor(SHARED, shown.version);
      // The share's owner leaves this realm, so the two share no realm at
      // all.
      await dbAdapter.execute(
        `DELETE FROM realm_user_permissions WHERE username = $1 AND realm_url = $2`,
        { bind: [WRITER, realm.url] },
      );
      let [{ slots }] = slotsOf(await statusKeyApprovals(SHARED, OWNER));
      assert.deepEqual(
        [slots[0].share, slots[0].viewerIsKeyOwner, slots[0].keyOwner],
        ['Vendor automation-routes-writer', false, null],
        'the viewer learns which share the slot sends, not whose key it holds',
      );

      // A share's owner is named as the realm's key-share listings name
      // them: a grant naming both of them in another realm isn't enough.
      await insertPermissions(
        dbAdapter,
        new URL('http://127.0.0.1:4444/automation-routes-elsewhere/'),
        { [WRITER]: ['read'], [OWNER]: ['read'] },
      );
      [{ slots }] = slotsOf(await statusKeyApprovals(SHARED, OWNER));
      assert.strictEqual(slots[0].keyOwner, null);
      await insertPermissions(dbAdapter, realmURL, { [WRITER]: ['read'] });
      [{ slots }] = slotsOf(await statusKeyApprovals(SHARED, OWNER));
      assert.strictEqual(
        slots[0].keyOwner,
        WRITER,
        'a row of the automation’s realm naming the share’s owner names them',
      );
    });

    test('an approval that lands while another is still missing tells the realm’s direct writers', async function (assert) {
      let shown = (await switchOn(OWNER, KEYED_AND_SHARED)).body.meta
        .keyApprovals;
      let key = await addKey(OWNER);
      let sent = await automationEventsDuring(async () => {
        let approved = await approveOperation(
          OWNER,
          'list',
          { keyId: key.id },
          { id: cardURL(KEYED_AND_SHARED), version: shown.version },
        );
        assert.strictEqual(approved.status, 201, approved.text);
      });
      assert.strictEqual(
        (await getAutomation(dbAdapter, automationId(KEYED_AND_SHARED)))?.state,
        'waiting-for-key-approval',
        'the shared operation still waits',
      );
      assert.deepEqual(
        sent.filter((id) => id === automationId(KEYED_AND_SHARED)),
        [automationId(KEYED_AND_SHARED)],
        `one automation event names the automation: ${JSON.stringify(sent)}`,
      );
      assert.deepEqual(
        slotsOf(await statusKeyApprovals(KEYED_AND_SHARED)).map(
          ({ operation, slots }) => [operation, slots[0].state],
        ),
        [
          ['list', 'approved'],
          ['shared', 'no-share'],
        ],
      );
    });
  });

  module('admitting the payer a resume makes', function (hooks) {
    hooks.beforeEach(function () {
      configureOutbound({ devAllowlist: ['127.0.0.1', 'localhost'] });
    });
    hooks.afterEach(function () {
      resetOutbound();
      testAccountStandings.clear();
    });

    // Adds a key for `user` and approves the keyed automation's `list`
    // operation with it, for automations, as the approval screen does,
    // naming the automation when `automation` says which.
    async function approveOwnKey(
      user: string,
      automation?: { id: string; version: string },
    ) {
      let key = await addKey(user);
      let approved = await approveOperation(
        user,
        'list',
        { keyId: key.id },
        automation,
      );
      if (approved.status !== 201) {
        throw new Error(
          `approving list answered ${approved.status}: ${approved.text}`,
        );
      }
    }

    async function assertStillPaused(
      assert: Assert,
      path: string,
      payer: string,
    ) {
      let row = await getAutomation(dbAdapter, automationId(path));
      assert.strictEqual(row?.state, 'paused', 'the automation stays paused');
      assert.strictEqual(row?.pauseReason, 'requested');
      assert.strictEqual(row?.payer, payer, 'the payer is unchanged');
    }

    test('a new payer with no binding of their own for a {{userKey}} slot resumes it waiting for key approval, and it runs once they approve it', async function (assert) {
      await fund(OWNER);
      await fund(WRITER);
      let shown = (await switchOn(OWNER, KEYED)).body.meta.keyApprovals;
      await approveOwnKey(OWNER, {
        id: cardURL(KEYED),
        version: shown.version,
      });
      assert.strictEqual(
        (await getAutomation(dbAdapter, automationId(KEYED)))?.state,
        'active',
      );
      assert.strictEqual(
        (await post(AUTOMATION_PAUSE_PATH, OWNER, {}, { id: cardURL(KEYED) }))
          .status,
        200,
      );

      let resumed = await resume(WRITER, KEYED);
      assert.strictEqual(resumed.status, 200, resumed.text);
      assert.strictEqual(
        resumed.body.data.attributes.state,
        'waiting-for-key-approval',
        'the new payer has no approval of their own, so the automation waits',
      );
      assert.strictEqual(resumed.body.data.attributes.nextRun, null);
      assert.deepEqual(
        resumed.body.meta.keyApprovals.operations.map(
          (o: { operation: string; state: string; missing?: unknown }) => [
            o.operation,
            o.state,
            o.missing,
          ],
        ),
        [['list', 'missing', [{ slot: 'userKey', canApprove: 'payer' }]]],
        'the new payer approves their own key',
      );

      await approveOwnKey(WRITER, {
        id: cardURL(KEYED),
        version: resumed.body.meta.keyApprovals.version,
      });
      let row = await getAutomation(dbAdapter, automationId(KEYED));
      assert.strictEqual(row?.state, 'active', 'the approval landing runs it');
      assert.strictEqual(row?.payer, WRITER);
      assert.notStrictEqual(row?.nextRun, null);
    });

    test('a resume passes over a missing key approval and answers the refusal of a later operation', async function (assert) {
      await fund(OWNER);
      await fund(WRITER);
      await switchOn(OWNER, KEYED_THEN_MISSING);
      assert.strictEqual(
        (
          await post(
            AUTOMATION_PAUSE_PATH,
            OWNER,
            {},
            { id: cardURL(KEYED_THEN_MISSING) },
          )
        ).status,
        200,
      );
      // WRITER has no binding for `list`, which only makes the automation
      // wait; `nowhere` isn't an operation the Inbox defines, which a run
      // would be refused for.
      let refused = await resume(WRITER, KEYED_THEN_MISSING);
      assert.strictEqual(refused.status, 422, refused.text);
      assert.strictEqual(refused.body.meta.code, 'target-not-found');
      await assertStillPaused(assert, KEYED_THEN_MISSING, OWNER);
    });

    test('a resume whose key approvals the realm can’t check, its script unreadable once admitted, is refused', async function (assert) {
      await fund(OWNER);
      await switchOn(OWNER, KEYED);
      assert.strictEqual(
        (await post(AUTOMATION_PAUSE_PATH, OWNER, {}, { id: cardURL(KEYED) }))
          .status,
        200,
      );
      // The script reads for the payer's admission and then can't be read
      // for the key approvals check.
      let original = realm.checkAutomationKeyApprovals.bind(realm);
      realm.checkAutomationKeyApprovals = async () => undefined;
      try {
        let refused = await resume(OWNER, KEYED);
        assert.strictEqual(refused.status, 422, refused.text);
      } finally {
        realm.checkAutomationKeyApprovals = original;
      }
      await assertStillPaused(assert, KEYED, OWNER);
    });

    test('a new payer whose balance is short of one run’s minimum is refused, and the automation stays paused', async function (assert) {
      await switchOn(OWNER);
      assert.strictEqual(
        (await post(AUTOMATION_PAUSE_PATH, OWNER, {})).status,
        200,
      );
      await fund(WRITER, 10);

      let refused = await resume(WRITER);
      assert.strictEqual(refused.status, 422, refused.text);
      assert.strictEqual(refused.body.meta.code, 'insufficient-credits');
      assert.false(
        refused.body.errors[0].includes(' 10 '),
        'the refusal never says what the person holds',
      );
      await assertStillPaused(assert, DAILY, OWNER);

      await fund(WRITER);
      let resumed = await resume(WRITER);
      assert.strictEqual(resumed.status, 200, resumed.text);
      assert.strictEqual(
        (await getAutomation(dbAdapter, automationId()))?.payer,
        WRITER,
        'once the balance covers a run, the resume makes them the payer',
      );
    });

    test('a new payer whose account can’t sign in is refused, and the automation stays paused', async function (assert) {
      await fund(WRITER);
      await switchOn(OWNER);
      assert.strictEqual(
        (await post(AUTOMATION_PAUSE_PATH, OWNER, {})).status,
        200,
      );
      testAccountStandings.set(WRITER, 'deactivated');

      let refused = await resume(WRITER);
      assert.strictEqual(refused.status, 422, refused.text);
      assert.strictEqual(refused.body.meta.code, 'account-deactivated');
      await assertStillPaused(assert, DAILY, OWNER);
    });

    test('a resume whose first run falls on a day the automation has spent its daily cap is refused, and the automation stays paused', async function (assert) {
      await fund(WRITER);
      await insertIncomingWebhookRow(dbAdapter, {
        username: OWNER,
        webhookPath: CAPPED_HOOK_PATH,
        signingSecret: 'capped-secret',
      });
      await switchOn(OWNER, CAPPED);
      assert.strictEqual(
        (await post(AUTOMATION_PAUSE_PATH, OWNER, {}, { id: cardURL(CAPPED) }))
          .status,
        200,
      );
      await chargeAutomation(OWNER, CAPPED, DAILY_CAP);

      let refused = await resume(WRITER, CAPPED);
      assert.strictEqual(refused.status, 422, refused.text);
      assert.strictEqual(refused.body.meta.code, 'daily-credit-cap-reached');
      await assertStillPaused(assert, CAPPED, OWNER);
    });

    test('a cap spent today doesn’t refuse a resume whose first run falls on a later day', async function (assert) {
      await fund(WRITER);
      await switchOn(OWNER, CAPPED_LATER);
      assert.strictEqual(
        (
          await post(
            AUTOMATION_PAUSE_PATH,
            OWNER,
            {},
            { id: cardURL(CAPPED_LATER) },
          )
        ).status,
        200,
      );
      await chargeAutomation(OWNER, CAPPED_LATER, DAILY_CAP);

      let resumed = await resume(WRITER, CAPPED_LATER);
      assert.strictEqual(resumed.status, 200, resumed.text);
      assert.strictEqual(
        (await getAutomation(dbAdapter, automationId(CAPPED_LATER)))?.payer,
        WRITER,
      );
    });

    test('a script that doesn’t parse refuses the resume, and the automation stays paused', async function (assert) {
      await fund(WRITER);
      await switchOn(OWNER, BROKEN);
      assert.strictEqual(
        (await post(AUTOMATION_PAUSE_PATH, OWNER, {}, { id: cardURL(BROKEN) }))
          .status,
        200,
      );

      let refused = await resume(WRITER, BROKEN);
      assert.strictEqual(refused.status, 422, refused.text);
      assert.strictEqual(refused.body.meta.code, 'script-error');
      assert.true(
        refused.body.errors[0].includes("doesn't parse"),
        refused.body.errors[0],
      );
      await assertStillPaused(assert, BROKEN, OWNER);
    });

    test('an automation that isn’t paused is refused as not paused, whatever its new payer could pay', async function (assert) {
      await switchOn(OWNER);
      let refused = await resume(WRITER);
      assert.strictEqual(refused.status, 409, refused.text);
      assert.strictEqual(
        (await getAutomation(dbAdapter, automationId()))?.payer,
        OWNER,
      );
    });
  });

  module('Preview and Run now', function () {
    test('a direct writer starts a Preview, which runs as and is charged to them', async function (assert) {
      let response = await post(AUTOMATION_PREVIEW_PATH, WRITER, {
        click: randomUUID(),
      });
      assert.strictEqual(response.status, 202, response.text);
      let { data } = response.body;
      assert.strictEqual(data.type, 'automation-run');
      assert.true(data.attributes.dryRun, 'it is a Preview');
      assert.strictEqual(data.attributes.trigger, 'manual');
      let run = await ended(data.id);
      assert.strictEqual(run.actsAs, WRITER, 'it acts as the caller');
      assert.strictEqual(
        run.state,
        'complete',
        `it completes (${run.errorReason}: ${run.errorMessage})`,
      );
      assert.strictEqual(run.commitStartedAt, null, 'it never commits');
    });

    test('a direct writer starts a Run now, whether or not the automation is switched on', async function (assert) {
      let response = await post(AUTOMATION_RUN_NOW_PATH, OWNER, {
        click: randomUUID(),
      });
      assert.strictEqual(response.status, 202, response.text);
      assert.false(response.body.data.attributes.dryRun, 'it commits');
      let run = await ended(response.body.data.id);
      assert.strictEqual(run.actsAs, OWNER);
      assert.strictEqual(
        run.state,
        'complete',
        `it completes (${run.errorReason}: ${run.errorMessage})`,
      );
      assert.strictEqual(
        await getAutomation(dbAdapter, automationId()),
        undefined,
        'running it by hand does not switch it on',
      );
    });

    test('a click is required, and one already used for another kind of run is refused', async function (assert) {
      let missing = await post(AUTOMATION_PREVIEW_PATH, OWNER, {});
      assert.strictEqual(missing.status, 400, missing.text);
      let click = randomUUID();
      let preview = await post(AUTOMATION_PREVIEW_PATH, OWNER, { click });
      assert.strictEqual(preview.status, 202, preview.text);
      let reused = await post(AUTOMATION_RUN_NOW_PATH, OWNER, { click });
      assert.strictEqual(reused.status, 409, reused.text);
      await ended(preview.body.data.id);
    });

    test('a caller who is not a direct writer is refused', async function (assert) {
      for (let path of [AUTOMATION_PREVIEW_PATH, AUTOMATION_RUN_NOW_PATH]) {
        let response = await post(path, READER, { click: randomUUID() });
        assert.strictEqual(response.status, 403, `${path}: ${response.text}`);
      }
      let [{ count }] = (await dbAdapter.execute(
        `SELECT COUNT(*)::int AS count FROM automation_runs WHERE automation_id = '${automationId()}'`,
      )) as { count: number }[];
      assert.strictEqual(count, 0, 'no run was started');
    });
  });

  module('canceling a run', function () {
    async function pendingRun(): Promise<AutomationRun> {
      // A pending run with no job, so it stays pending until canceled.
      return await createAutomationRun(dbAdapter, {
        automationId: automationId(),
        realm: ri(realm.url),
        trigger: 'manual',
        slot: randomUUID(),
        actsAs: OWNER,
        dryRun: false,
      });
    }

    test('a direct writer cancels a run', async function (assert) {
      let run = await pendingRun();
      let response = await post(
        AUTOMATION_RUN_CANCEL_PATH,
        WRITER,
        {},
        { type: 'automation-run', id: run.id },
      );
      assert.strictEqual(response.status, 200, response.text);
      assert.strictEqual(response.body.data.attributes.state, 'canceled');
      assert.strictEqual(response.body.data.attributes.canceledBy, WRITER);
      let again = await post(
        AUTOMATION_RUN_CANCEL_PATH,
        WRITER,
        {},
        { type: 'automation-run', id: run.id },
      );
      assert.strictEqual(again.status, 409, 'an ended run is not cancelable');
    });

    test('a caller who is not a direct writer is refused, and an unknown run is not found', async function (assert) {
      let run = await pendingRun();
      let refused = await post(
        AUTOMATION_RUN_CANCEL_PATH,
        READER,
        {},
        { type: 'automation-run', id: run.id },
      );
      assert.strictEqual(refused.status, 403, refused.text);
      assert.strictEqual(
        (await getAutomationRun(dbAdapter, run.id))?.state,
        'pending',
        'the run is untouched',
      );
      for (let id of [randomUUID(), 'not-a-run']) {
        let missing = await post(
          AUTOMATION_RUN_CANCEL_PATH,
          OWNER,
          {},
          { type: 'automation-run', id },
        );
        assert.strictEqual(missing.status, 404, `${id}: ${missing.text}`);
      }
    });

    test('a direct writer naming a run in another realm finds no run', async function (assert) {
      let elsewhere = 'http://127.0.0.1:4444/another-realm/';
      let run = await createAutomationRun(dbAdapter, {
        automationId: rri(`${elsewhere}automation/daily`),
        realm: ri(elsewhere),
        trigger: 'manual',
        slot: randomUUID(),
        actsAs: OWNER,
        dryRun: false,
      });
      let response = await post(
        AUTOMATION_RUN_CANCEL_PATH,
        OWNER,
        {},
        { type: 'automation-run', id: run.id },
      );
      assert.strictEqual(response.status, 404, response.text);
      assert.strictEqual(
        (await getAutomationRun(dbAdapter, run.id))?.state,
        'pending',
        'the run is untouched',
      );
    });
  });

  module("reading a run's log", function () {
    let at = Date.UTC(2026, 10, 17, 9, 0, 0);

    function line(
      message: string,
      fields: Partial<RunLogLine> = {},
    ): RunLogLine {
      return {
        at: at++,
        source: 'script',
        kind: 'console',
        level: 'log',
        message,
        ...fields,
      };
    }

    // A pending run with no job, so nothing but the test writes its log.
    async function runWithLog(lines: RunLogLine[]): Promise<AutomationRun> {
      let run = await createAutomationRun(dbAdapter, {
        automationId: automationId(),
        realm: ri(realm.url),
        trigger: 'manual',
        slot: randomUUID(),
        actsAs: OWNER,
        dryRun: false,
      });
      await appendRunLog(dbAdapter, run.id, lines);
      return run;
    }

    // A fetch that reaches the test's realm server through supertest, with
    // `user`'s session.
    function fetchAs(user: string) {
      return async (url: string) => {
        let { pathname, search } = new URL(url);
        let response = await request
          .get(`${pathname}${search}`)
          .set('Authorization', auth(user));
        return new Response(response.text, { status: response.status });
      };
    }

    async function readLog(
      runId: string,
      query: Record<string, string | number> = {},
      user = WRITER,
    ) {
      return await request
        .get(AUTOMATION_RUN_LOG_PATH)
        .query({ realm: realm.url, run: runId, ...query })
        .set('Authorization', auth(user));
    }

    test('a direct writer reads a run’s log page by page', async function (assert) {
      let run = await runWithLog([
        line('one', { scriptLine: 3 }),
        line('two'),
        line('three'),
        line('Milestone: Fetch', {
          kind: 'milestone',
          level: undefined,
          data: { name: 'Fetch' },
        }),
        // Written before ADR 049, with the cost in its message as well.
        line('resolve test/model: 200 (900 ms, $0.002000)', {
          kind: 'resolve',
          data: { model: 'test/model', status: 200, costInUsd: 0.002 },
        }),
      ]);

      let first = await readLog(run.id, { limit: 2 });
      assert.strictEqual(first.status, 200, first.text);
      assert.strictEqual(first.body.data.type, 'automation-run-log');
      assert.strictEqual(first.body.data.id, run.id);
      let page = first.body.data.attributes;
      assert.strictEqual(page.state, 'pending');
      assert.deepEqual(
        page.lines.map((l: { seq: number; message: string }) => [
          l.seq,
          l.message,
        ]),
        [
          [0, 'one'],
          [1, 'two'],
        ],
      );
      assert.strictEqual(
        page.lines[0].scriptLine,
        3,
        'a line keeps its script line',
      );
      assert.strictEqual(page.lines[0].level, 'log');
      assert.true(page.more, 'the log holds more');
      assert.strictEqual(page.next, 1);
      assert.strictEqual(page.total, 5);
      assert.strictEqual(page.dropped, 0);

      let second = (await readLog(run.id, { limit: 2, after: page.next })).body
        .data.attributes;
      assert.deepEqual(
        second.lines.map((l: { seq: number }) => l.seq),
        [2, 3],
      );
      assert.deepEqual(second.lines[1].data, { name: 'Fetch' });
      assert.strictEqual(
        second.lines[1].level,
        undefined,
        'a milestone has no level',
      );
      assert.true(second.more);

      let last = (await readLog(run.id, { limit: 2, after: second.next })).body
        .data.attributes;
      assert.deepEqual(
        last.lines.map((l: { seq: number }) => l.seq),
        [4],
      );
      assert.deepEqual(
        last.lines[0].data,
        { model: 'test/model', status: 200 },
        'a stored AI request’s cost is never served to a writer',
      );
      assert.strictEqual(
        last.lines[0].message,
        'resolve test/model: 200 (900 ms)',
        'nor is the cost a stored line’s message names',
      );
      assert.false(last.more, 'the last page says so');
      assert.strictEqual(last.next, 4);

      let past = (await readLog(run.id, { after: last.next })).body.data
        .attributes;
      assert.deepEqual(past.lines, [], 'nothing past the end');
      assert.strictEqual(past.next, 4, 'and the cursor stays where it was');

      let whole = (await readLog(run.id)).body.data.attributes;
      assert.strictEqual(whole.lines.length, 5, 'one page holds a short log');
      assert.false(whole.more);
    });

    test('a page ends at the lines the run’s row counts', async function (assert) {
      let run = await runWithLog([line('one'), line('two')]);
      // A line written but not counted on the run's row, as when an
      // append commits while the page is read.
      await dbAdapter.execute(
        `INSERT INTO automation_run_log (run_id, seq, at, source, kind, level, message) VALUES ('${run.id}', 2, now(), 'script', 'console', 'log', 'three')`,
      );
      let page = (await readLog(run.id)).body.data.attributes;
      assert.deepEqual(
        page.lines.map((l: { message: string }) => l.message),
        ['one', 'two'],
        'the uncounted line is left for a later page',
      );
      assert.strictEqual(page.next, 1, 'and the cursor stops short of it');
      assert.false(page.more);
      await dbAdapter.execute(
        `UPDATE automation_runs SET log_lines = 3 WHERE id = '${run.id}'`,
      );
      let later = (await readLog(run.id, { after: page.next })).body.data
        .attributes;
      assert.deepEqual(
        later.lines.map((l: { message: string }) => l.message),
        ['three'],
        'the next page reads it once it is counted',
      );
    });

    test('a level filter keeps the lines at those levels, and the cursor passes the rest', async function (assert) {
      let run = await runWithLog([
        line('debugging', { level: 'log' }),
        line('careful', { level: 'warn' }),
        line('Fetching', { kind: 'activity', level: undefined }),
        line('broke', { level: 'error' }),
        line('fine', { level: 'info' }),
        line('debugging again', { level: 'log' }),
      ]);
      let messages = (page: AutomationRunLogPage) =>
        page.lines.map((l) => l.message);

      let problems = (await readLog(run.id, { level: 'warn,error' })).body.data
        .attributes;
      assert.deepEqual(messages(problems), ['careful', 'broke']);
      assert.false(problems.more);
      assert.strictEqual(
        problems.next,
        5,
        'the cursor passes the lines the filter left out',
      );
      assert.strictEqual(problems.total, 6, 'total counts every line');

      let info = (await readLog(run.id, { level: 'info' })).body.data
        .attributes;
      assert.deepEqual(
        messages(info),
        ['Fetching', 'fine'],
        'a line with no level reads as info',
      );

      let paged = (await readLog(run.id, { level: 'warn,error', limit: 1 }))
        .body.data.attributes;
      assert.deepEqual(messages(paged), ['careful']);
      assert.true(paged.more);
      assert.strictEqual(paged.next, 1, 'a full page ends at its last line');
      let rest = (
        await readLog(run.id, {
          level: 'warn,error',
          limit: 1,
          after: paged.next,
        })
      ).body.data.attributes;
      assert.deepEqual(messages(rest), ['broke']);

      let bad = await readLog(run.id, { level: 'warn,debug' });
      assert.strictEqual(bad.status, 400, bad.text);
    });

    test('a log past its cap says how many lines were dropped', async function (assert) {
      let run = await runWithLog([]);
      await appendRunLog(
        dbAdapter,
        run.id,
        [line('kept'), line('dropped'), line('dropped too')],
        { maxLines: 1 },
      );
      let page = (await readLog(run.id)).body.data.attributes;
      assert.deepEqual(
        page.lines.map((l: { message: string }) => l.message),
        ['kept'],
        'no line of the page stands for the dropped ones',
      );
      assert.strictEqual(page.dropped, 2);
      assert.strictEqual(page.total, 1);
    });

    test('a caller who is not a direct writer is refused', async function (assert) {
      let run = await runWithLog([line('secret')]);
      let reader = await readLog(run.id, {}, READER);
      assert.strictEqual(reader.status, 403, reader.text);
      assert.notOk(reader.text.includes('secret'), 'and reads no line');
      let unknown = await readLog(randomUUID(), {}, READER);
      assert.strictEqual(
        unknown.status,
        403,
        'refused the same way for a run that does not exist',
      );
      assert.strictEqual(
        unknown.body.errors[0].detail,
        reader.body.errors[0].detail,
      );

      // Both are refused by the session check: a delegated session, and an
      // ordinary session carrying realm authority, which only a render or
      // diagnostic session may carry.
      for (let [claims, status] of [
        [{ realmAuthority: true as const }, 401],
        [{ delegated: true }, 401],
      ] as const) {
        let response = await request
          .get(AUTOMATION_RUN_LOG_PATH)
          .query({ realm: realm.url, run: run.id })
          .set('Authorization', auth(WRITER, claims));
        assert.strictEqual(
          response.status,
          status,
          `${JSON.stringify(claims)}: ${response.text}`,
        );
      }

      let { token } = await createAutomationRunToken(dbAdapter, realm, WRITER);
      let runToken = await request
        .get(AUTOMATION_RUN_LOG_PATH)
        .query({ realm: realm.url, run: run.id })
        .set('Authorization', `Bearer ${token}`);
      assert.strictEqual(
        runToken.status,
        401,
        `a run token is refused by the session check: ${runToken.text}`,
      );

      let anonymous = await request
        .get(AUTOMATION_RUN_LOG_PATH)
        .query({ realm: realm.url, run: run.id });
      assert.strictEqual(anonymous.status, 401, anonymous.text);
    });

    test('a run of another realm, or no run, is not found', async function (assert) {
      let elsewhere = 'http://127.0.0.1:4444/somewhere-else/';
      let run = await createAutomationRun(dbAdapter, {
        automationId: rri(`${elsewhere}automation/daily`),
        realm: ri(elsewhere),
        trigger: 'manual',
        slot: randomUUID(),
        actsAs: OWNER,
        dryRun: false,
      });
      await appendRunLog(dbAdapter, run.id, [line('elsewhere')]);
      let response = await readLog(run.id);
      assert.strictEqual(response.status, 404, response.text);
      assert.strictEqual((await readLog(randomUUID())).status, 404);
      assert.strictEqual((await readLog('not-a-run')).status, 404);
    });

    test('the page parameters are checked', async function (assert) {
      let run = await runWithLog([line('one')]);
      let queries: Record<string, string | number>[] = [
        { limit: 0 },
        { limit: 1001 },
        { limit: 'many' },
        { after: -2 },
        { after: 1.5 },
        { after: 2 ** 31 },
      ];
      for (let query of queries) {
        let response = await readLog(run.id, query);
        assert.strictEqual(
          response.status,
          400,
          `${JSON.stringify(query)}: ${response.text}`,
        );
      }
    });

    test('a follower receives a running run’s lines as they arrive, and stops once it ends', async function (assert) {
      let { run } = await createAutomationRunToken(dbAdapter, realm, OWNER);
      await appendRunLog(dbAdapter, run.id, [line('started')], {
        attempt: 1,
      });

      let pages: AutomationRunLogPage[] = [];
      let errors: Error[] = [];
      let arrived = (message: string) =>
        pages.some((p) => p.lines.some((l) => l.message === message));
      let until = async (what: string, condition: () => boolean) => {
        let deadline = Date.now() + 10_000;
        while (!condition()) {
          if (Date.now() > deadline) {
            throw new Error(`timed out waiting for ${what}`);
          }
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      };
      let follower = followAutomationRunLog({
        fetch: fetchAs(WRITER),
        realmServerURL: new URL(realm.url).origin,
        realm: realm.url,
        runId: run.id,
        intervalMs: 1000,
        onPage: (page) => pages.push(page),
        onError: (error) => errors.push(error),
      });
      try {
        await until('the first line', () => arrived('started'));
        assert.strictEqual(pages[0].state, 'running');

        await appendRunLog(dbAdapter, run.id, [line('working')], {
          attempt: 1,
        });
        await until('a line the next poll reads', () => arrived('working'));

        await appendRunLog(
          dbAdapter,
          run.id,
          [line('more'), line('and more')],
          { attempt: 1 },
        );
        follower.wake();
        await until('the lines a wake reads', () => arrived('and more'));

        // The run's row ends before its last line is written, as the
        // realm server ends a run, so the follower reads once more.
        await dbAdapter.execute(
          `UPDATE automation_runs SET state = 'complete', finished_at = now() WHERE id = '${run.id}'`,
        );
        follower.wake();
        await until('a page that reads the run ended', () =>
          pages.some((p) => p.state === 'complete'),
        );
        await appendRunLog(dbAdapter, run.id, [
          line('The run finished', {
            source: 'platform',
            kind: 'finish',
            level: 'info',
          }),
        ]);
        follower.wake();
        await follower.done;
      } finally {
        follower.stop();
      }
      assert.deepEqual(
        pages.flatMap((p) => p.lines.map((l) => l.message)),
        ['started', 'working', 'more', 'and more', 'The run finished'],
        'each line arrives once, in order, the last one after the run ended',
      );
      assert.strictEqual(pages.at(-1)?.state, 'complete');
      assert.deepEqual(errors, [], 'no read failed');
    });

    test('a follower of a finished run reads its whole log and stops', async function (assert) {
      let run = await runWithLog([line('one'), line('two'), line('three')]);
      await dbAdapter.execute(
        `UPDATE automation_runs SET state = 'complete', finished_at = now() WHERE id = '${run.id}'`,
      );
      let pages: AutomationRunLogPage[] = [];
      let follower = followAutomationRunLog({
        fetch: fetchAs(WRITER),
        realmServerURL: new URL(realm.url).origin,
        realm: realm.url,
        runId: run.id,
        limit: 2,
        intervalMs: 10,
        onPage: (page) => pages.push(page),
      });
      await follower.done;
      assert.deepEqual(
        pages.flatMap((p) => p.lines.map((l) => l.message)),
        ['one', 'two', 'three'],
      );
    });

    // A fetch that answers each read from `answers` in turn and records when
    // each read was asked.
    function scriptedFetch(answers: Partial<AutomationRunLogPage>[]) {
      let asked: number[] = [];
      let fetch = async () => {
        asked.push(Date.now());
        let answer = answers.shift();
        if (answer === undefined) {
          throw new Error('no more scripted answers');
        }
        let attributes = {
          state: 'running',
          lines: [],
          next: -1,
          more: false,
          total: 0,
          dropped: 0,
          ...answer,
        };
        return new Response(
          JSON.stringify({
            data: { type: 'automation-run-log', id: 'run', attributes },
          }),
          { status: 200 },
        );
      };
      return { fetch, asked };
    }

    test('a wake does not cut short the read after a run ends', async function (assert) {
      let intervalMs = 300;
      let { fetch, asked } = scriptedFetch([
        { state: 'complete' },
        { state: 'complete' },
      ]);
      let follower = followAutomationRunLog({
        fetch,
        realmServerURL: 'http://127.0.0.1:4444/',
        realm: realm.url,
        runId: randomUUID(),
        intervalMs,
        // A `job` event that arrives as the run ends.
        onPage: () => follower.wake(),
      });
      follower.wake();
      await follower.done;
      assert.strictEqual(asked.length, 2, 'it reads once more, then stops');
      assert.ok(
        asked[1] - asked[0] >= intervalMs - 20,
        `the last read waits its interval (${asked[1] - asked[0]} ms)`,
      );
    });

    test('a follower stopped during a read that fails reports nothing and settles at once', async function (assert) {
      let fail!: (error: Error) => void;
      let failing = new Promise<never>((_resolve, reject) => {
        fail = reject;
      });
      failing.catch(() => {});
      let errors: Error[] = [];
      let follower = followAutomationRunLog({
        fetch: async () => await failing,
        realmServerURL: 'http://127.0.0.1:4444/',
        realm: realm.url,
        runId: randomUUID(),
        intervalMs: 60_000,
        onPage: () => assert.ok(false, 'no page is read'),
        onError: (error) => errors.push(error),
      });
      follower.stop();
      fail(new Error('the network went away'));
      let settled = await Promise.race([
        follower.done.then(() => true),
        new Promise((resolve) => setTimeout(() => resolve(false), 2000)),
      ]);
      assert.true(settled, 'done settles without waiting an interval');
      assert.deepEqual(
        errors,
        [],
        'the failure after the stop is not reported',
      );
    });

    test('a follower stops when its read is refused', async function (assert) {
      let run = await runWithLog([line('one')]);
      let errors: Error[] = [];
      let follower = followAutomationRunLog({
        fetch: fetchAs(READER),
        realmServerURL: new URL(realm.url).origin,
        realm: realm.url,
        runId: run.id,
        intervalMs: 10,
        onPage: () => assert.ok(false, 'no page is read'),
        onError: (error) => errors.push(error),
      });
      await follower.done;
      assert.strictEqual(errors.length, 1);
      assert.strictEqual((errors[0] as { status?: number }).status, 403);
    });
  });

  // A caller who isn't a direct writer is refused before anything about the
  // realm's automations or runs is read, so the refusal is the same whether
  // or not they exist.
  module('refusing a caller who is not a direct writer', function () {
    test('names nothing that exists', async function (assert) {
      let estimate = await request
        .get(AUTOMATION_SWITCH_ON_PATH)
        .query({ realm: realm.url, automation: cardURL('automation/nothing') })
        .set('Authorization', auth(READER));
      assert.strictEqual(estimate.status, 403, estimate.text);
      for (let path of [AUTOMATION_PAUSE_PATH, AUTOMATION_REMOVE_PATH]) {
        let response = await post(path, READER, {});
        assert.strictEqual(
          response.status,
          403,
          `${path} of an automation that isn't switched on: ${response.text}`,
        );
      }
      let cancel = await post(
        AUTOMATION_RUN_CANCEL_PATH,
        READER,
        {},
        { type: 'automation-run', id: randomUUID() },
      );
      assert.strictEqual(cancel.status, 403, `an unknown run: ${cancel.text}`);
      let log = await request
        .get(AUTOMATION_RUN_LOG_PATH)
        .query({ realm: realm.url, run: randomUUID() })
        .set('Authorization', auth(READER));
      assert.strictEqual(log.status, 403, `an unknown run's log: ${log.text}`);
    });
  });

  module('an archived realm', function () {
    test('switch-on, resume, Preview and Run now are refused', async function (assert) {
      await switchOn(OWNER);
      assert.strictEqual(
        (await post(AUTOMATION_PAUSE_PATH, OWNER, {})).status,
        200,
      );
      await archiveRealm(dbAdapter, new URL(realm.url));

      let resumed = await post(AUTOMATION_RESUME_PATH, OWNER, {
        monthlyCredits: ROOMY_AUTOMATION_CAPS.monthlyCredits,
      });
      assert.strictEqual(resumed.status, 409, resumed.text);
      assert.strictEqual(
        (await getAutomation(dbAdapter, automationId()))?.state,
        'paused',
        'the automation stays paused',
      );

      await post(AUTOMATION_REMOVE_PATH, OWNER, {});
      let switchedOn = await post(AUTOMATION_SWITCH_ON_PATH, OWNER, {
        monthlyCredits: ROOMY_AUTOMATION_CAPS.monthlyCredits,
      });
      assert.strictEqual(switchedOn.status, 409, switchedOn.text);
      assert.strictEqual(
        await getAutomation(dbAdapter, automationId()),
        undefined,
        'nothing is switched on',
      );

      for (let path of [AUTOMATION_PREVIEW_PATH, AUTOMATION_RUN_NOW_PATH]) {
        let response = await post(path, OWNER, { click: randomUUID() });
        assert.strictEqual(response.status, 409, `${path}: ${response.text}`);
      }
    });
  });

  module('key approval notices', function (hooks) {
    // Each recipient the notices told their key notices changed, in order.
    let told: string[];

    hooks.beforeEach(function () {
      configureOutbound({ devAllowlist: ['127.0.0.1', 'localhost'] });
      told = [];
      setKeyApprovalNoticeSender(async (user, eventType) => {
        if (eventType === KEY_NOTICES_UPDATED_EVENT_TYPE) {
          told.push(user);
        }
      });
    });
    hooks.afterEach(async function () {
      await keyApprovalNoticeSendsSettled();
      setKeyApprovalNoticeSender(undefined);
      resetOutbound();
    });

    // The user's key approval notices, as the app and the key page read them.
    async function noticesOf(user: string) {
      let response = await request
        .get('/_key-approval-notices')
        .set('Authorization', auth(user))
        .set('Accept', 'application/vnd.api+json');
      if (response.status !== 200) {
        throw new Error(
          `the notices answered ${response.status}: ${response.text}`,
        );
      }
      return response.body as {
        data: { id: string; attributes: Record<string, any> }[];
        meta: { unread: number };
      };
    }

    async function markRead(
      user: string,
      ids: string[],
      authorization?: string,
    ) {
      return await request
        .post('/_key-approval-notices/read')
        .set(
          'Authorization',
          authorization ?? (await secureSessionAuth(dbAdapter, user)),
        )
        .set('Origin', secureOriginURL.origin)
        .set('Content-Type', 'application/json')
        .send({
          data: ids.map((id) => ({ type: 'key-approval-notice', id })),
        });
    }

    // Who was told, once every send so far has settled.
    async function toldSoFar() {
      await keyApprovalNoticeSendsSettled();
      return [...new Set(told)].sort();
    }

    // Shares a key of `user`'s own into the realm through the route the
    // secure window and the CLI use.
    async function shareThroughRoute(user: string) {
      let key = await addKey(user);
      return await request
        .post('/_key-shares')
        .set('Authorization', await secureSessionAuth(dbAdapter, user))
        .set('Origin', secureOriginURL.origin)
        .set('Content-Type', 'application/json')
        .send({
          data: {
            type: 'key-share',
            attributes: {
              realm: realmURL.href,
              keyId: key.id,
              label: 'Vendor via the route',
            },
          },
          meta: {
            ticket: await keyWriteTicket(user, 'share', { keyId: key.id }),
          },
        });
    }

    const SHARED_OPERATION = {
      operation: 'shared',
      targetType: INBOX,
      destination: `${VENDOR}/echo/shared`,
    };

    test('switching on an automation that waits on another key owner records a notice for that owner, counted in the badge', async function (assert) {
      await shareOwnKey(WRITER);
      await switchOn(OWNER, SHARED);

      let { data, meta } = await noticesOf(WRITER);
      assert.strictEqual(meta.unread, 1, 'the badge counts the notice');
      assert.strictEqual(data.length, 1);
      let [{ attributes }] = data;
      assert.strictEqual(attributes.automation, cardURL(SHARED));
      assert.strictEqual(attributes.realm, realm.url);
      assert.strictEqual(
        attributes.title,
        'Test automation',
        'the notice names the card by its indexed title',
      );
      assert.deepEqual(attributes.operations, [
        { ...SHARED_OPERATION, ask: 'approve' },
      ]);
      assert.strictEqual(attributes.readAt, null);
      assert.deepEqual(await toldSoFar(), [WRITER]);

      let payer = await noticesOf(OWNER);
      assert.deepEqual(payer.data, [], 'the payer gets no key-owner notice');
      assert.strictEqual(payer.meta.unread, 0);
    });

    test('an automation whose only missing approval is the payer’s records no notice', async function (assert) {
      await switchOn(OWNER, KEYED);
      await reachesState(KEYED, 'waiting-for-key-approval');
      for (let user of [OWNER, WRITER]) {
        assert.deepEqual((await noticesOf(user)).data, [], user);
      }
      assert.deepEqual(await toldSoFar(), []);
    });

    test('the key page marks a notice read, and only a secure-origin session may', async function (assert) {
      await shareOwnKey(WRITER);
      await switchOn(OWNER, SHARED);
      let [{ id }] = (await noticesOf(WRITER)).data;

      let refused = await markRead(WRITER, [id], auth(WRITER));
      assert.strictEqual(refused.status, 403, refused.text);
      assert.strictEqual((await noticesOf(WRITER)).meta.unread, 1);

      let marked = await markRead(WRITER, [id]);
      assert.strictEqual(marked.status, 200, marked.text);
      assert.deepEqual(marked.body.meta, { marked: 1, unread: 0 });
      let { data, meta } = await noticesOf(WRITER);
      assert.strictEqual(meta.unread, 0);
      assert.strictEqual(data.length, 1, 'a read notice is still listed');
      assert.strictEqual(typeof data[0].attributes.readAt, 'string');

      let other = await markRead(OWNER, [id]);
      assert.strictEqual(
        other.body.meta.marked,
        0,
        'another user’s notice is passed over',
      );
    });

    test('checking the automation again keeps one notice per owner, and its read mark', async function (assert) {
      await shareOwnKey(WRITER);
      await switchOn(OWNER, SHARED);
      let [{ id }] = (await noticesOf(WRITER)).data;
      await markRead(WRITER, [id]);
      await toldSoFar();
      told = [];

      await realm.followAutomationKeyApprovals([automationId(SHARED)]);
      await realm.followAutomationKeyApprovals([automationId(SHARED)]);

      let { data, meta } = await noticesOf(WRITER);
      assert.deepEqual(
        data.map((notice) => notice.id),
        [id],
        'one notice per owner per automation',
      );
      assert.strictEqual(meta.unread, 0, 'the notice stays read');
      assert.deepEqual(
        await toldSoFar(),
        [],
        'an unchanged notice tells nobody',
      );
    });

    test('an {{apiKey}} slot no share in the realm fills asks the realm’s direct writers to share a key', async function (assert) {
      await switchOn(OWNER, SHARED);

      let { data, meta } = await noticesOf(WRITER);
      assert.strictEqual(meta.unread, 1);
      assert.deepEqual(data[0].attributes.operations, [
        { ...SHARED_OPERATION, ask: 'share-a-key' },
      ]);
      assert.deepEqual(
        (await noticesOf(READER)).data,
        [],
        'a reader is not asked',
      );
      assert.deepEqual(
        (await noticesOf(OWNER)).data,
        [],
        'the payer is not asked',
      );
      assert.deepEqual(await toldSoFar(), [WRITER]);
    });

    test('sharing a key into the realm turns the ask to share a key into an ask to approve', async function (assert) {
      await switchOn(OWNER, SHARED);
      let [before] = (await noticesOf(WRITER)).data;
      await markRead(WRITER, [before.id]);
      await toldSoFar();
      told = [];

      let shared = await shareThroughRoute(WRITER);
      assert.strictEqual(shared.status, 201, shared.text);

      let { data, meta } = await noticesOf(WRITER);
      assert.deepEqual(data[0].attributes.operations, [
        { ...SHARED_OPERATION, ask: 'approve' },
      ]);
      assert.strictEqual(
        meta.unread,
        1,
        'a notice asking about something new is unread again',
      );
      assert.deepEqual(await toldSoFar(), [WRITER]);
    });

    test('resuming an automation into waiting for key approval records the notice again', async function (assert) {
      await fund(OWNER);
      await shareOwnKey(WRITER);
      await switchOn(OWNER, SHARED);
      let paused = await post(
        AUTOMATION_PAUSE_PATH,
        OWNER,
        {},
        { id: cardURL(SHARED) },
      );
      assert.strictEqual(paused.status, 200, paused.text);
      assert.deepEqual((await noticesOf(WRITER)).data, []);
      await toldSoFar();
      told = [];

      let resumed = await resume(OWNER, SHARED);
      assert.strictEqual(resumed.status, 200, resumed.text);
      assert.strictEqual(
        resumed.body.data.attributes.state,
        'waiting-for-key-approval',
      );

      let { data, meta } = await noticesOf(WRITER);
      assert.deepEqual(
        data.map(({ attributes }) => attributes.operations),
        [[{ ...SHARED_OPERATION, ask: 'approve' }]],
      );
      assert.strictEqual(meta.unread, 1);
      assert.deepEqual(await toldSoFar(), [WRITER]);
    });

    test('a key owner who no longer writes the realm stops seeing the notice', async function (assert) {
      await shareOwnKey(WRITER);
      await switchOn(OWNER, SHARED);
      assert.strictEqual((await noticesOf(WRITER)).data.length, 1);

      await dbAdapter.execute(
        `DELETE FROM realm_user_permissions WHERE username = $1 AND realm_url = $2`,
        { bind: [WRITER, realm.url] },
      );

      let { data, meta } = await noticesOf(WRITER);
      assert.deepEqual(data, [], 'nothing of the realm is listed');
      assert.strictEqual(meta.unread, 0, 'nor counted');
    });

    test('a suspended share asks its owner for nothing, since no approval lifts a suspension', async function (assert) {
      let share = await shareOwnKey(WRITER);
      await switchOn(OWNER, SHARED);
      let { version } = await keyApprovalsOf(SHARED);
      let approved = await approveOperation(
        WRITER,
        'shared',
        { shareId: share.id },
        { id: cardURL(SHARED), version },
      );
      assert.strictEqual(approved.status, 201, approved.text);
      await reachesState(SHARED, 'active');
      let suspended = await request
        .post(`/_key-shares/${share.id}/suspend`)
        .set('Authorization', auth(OWNER));
      assert.strictEqual(suspended.status, 200, suspended.text);
      await waitForKeyApproval(dbAdapter, automationId(SHARED), {
        payer: OWNER,
      });

      await realm.followAutomationKeyApprovals([automationId(SHARED)]);

      assert.strictEqual(
        (await getAutomation(dbAdapter, automationId(SHARED)))?.state,
        'waiting-for-key-approval',
      );
      assert.deepEqual((await noticesOf(WRITER)).data, []);
    });

    test('an edit that takes one of two operations off the card narrows the notice, which stays read', async function (assert) {
      await switchOn(OWNER, SHARED_TWO);
      let [before] = (await noticesOf(WRITER)).data;
      assert.deepEqual(
        before.attributes.operations.map(
          (o: { operation: string }) => o.operation,
        ),
        ['shared', 'post'],
      );
      await markRead(WRITER, [before.id]);
      await toldSoFar();
      told = [];

      let edited = sharedTwoFixture([{ type: INBOX, names: ['shared'] }]);
      await realm.write(`${SHARED_TWO}.json`, edited[`${SHARED_TWO}.json`]);
      // Settles once the realm has checked the automations the pass touched.
      await realm.incrementalIndexing();

      let { data, meta } = await noticesOf(WRITER);
      assert.strictEqual(
        (await getAutomation(dbAdapter, automationId(SHARED_TWO)))?.state,
        'waiting-for-key-approval',
        'the automation still waits',
      );
      assert.deepEqual(
        data.map(({ id, attributes }) => [
          id,
          attributes.operations.map((o: { operation: string }) => o.operation),
        ]),
        [[before.id, ['shared']]],
        'the same notice names only the remaining operation',
      );
      assert.strictEqual(meta.unread, 0, 'and keeps its read mark');
      assert.deepEqual(await toldSoFar(), [WRITER]);
    });

    test('the key owner’s approval landing ends the notice', async function (assert) {
      let share = await shareOwnKey(WRITER);
      await switchOn(OWNER, SHARED);
      await toldSoFar();
      told = [];
      let { version } = await keyApprovalsOf(SHARED);

      let approved = await approveOperation(
        WRITER,
        'shared',
        { shareId: share.id },
        { id: cardURL(SHARED), version },
      );
      assert.strictEqual(approved.status, 201, approved.text);
      await reachesState(SHARED, 'active');

      let { data, meta } = await noticesOf(WRITER);
      assert.deepEqual(data, []);
      assert.strictEqual(meta.unread, 0);
      assert.deepEqual(await toldSoFar(), [WRITER]);
    });

    test('removing the automation ends the notice', async function (assert) {
      await shareOwnKey(WRITER);
      await switchOn(OWNER, SHARED);
      await toldSoFar();
      told = [];

      let removed = await post(
        AUTOMATION_REMOVE_PATH,
        OWNER,
        {},
        { id: cardURL(SHARED) },
      );
      assert.strictEqual(removed.status, 200, removed.text);

      assert.deepEqual((await noticesOf(WRITER)).data, []);
      let [{ n }] = await dbAdapter.execute(
        `SELECT COUNT(*)::int AS n FROM automation_key_approval_notices WHERE automation_id = $1`,
        { bind: [automationId(SHARED)] },
      );
      assert.strictEqual(n, 0, 'the row went with the automation');
      assert.deepEqual(await toldSoFar(), [WRITER]);
    });

    test('pausing the automation ends the notice', async function (assert) {
      await shareOwnKey(WRITER);
      await switchOn(OWNER, SHARED);
      await toldSoFar();
      told = [];

      let paused = await post(
        AUTOMATION_PAUSE_PATH,
        OWNER,
        {},
        { id: cardURL(SHARED) },
      );
      assert.strictEqual(paused.status, 200, paused.text);

      assert.deepEqual((await noticesOf(WRITER)).data, []);
      assert.deepEqual(await toldSoFar(), [WRITER]);
    });

    test('an edit that takes the operation off the card ends the notice', async function (assert) {
      await shareOwnKey(WRITER);
      await switchOn(OWNER, SHARED);
      await toldSoFar();
      told = [];

      let edited = automationFixture({
        operations: [],
        path: SHARED,
        triggers: [
          {
            kind: 'cron',
            label: 'daily',
            expression: '0 9 * * *',
            timeZone: 'UTC',
          },
        ],
      });
      await realm.write(`${SHARED}.json`, edited[`${SHARED}.json`]);
      // The notice is sent after the automation's row has changed.
      await realm.incrementalIndexing();
      await reachesState(SHARED, 'active');

      assert.deepEqual((await noticesOf(WRITER)).data, []);
      assert.deepEqual(await toldSoFar(), [WRITER]);
    });
  });
});
