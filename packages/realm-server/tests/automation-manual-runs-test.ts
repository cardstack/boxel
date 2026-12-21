import QUnit from 'qunit';
import type { Readable } from 'stream';
const { module, test } = QUnit;
import { basename } from 'path';
import { randomUUID } from 'crypto';
import type { PgAdapter } from '@cardstack/postgres';
import {
  addToCreditsLedger,
  getLedgerEntries,
  getUserByMatrixUserId,
} from '@cardstack/billing/billing-queries';
import {
  createAutomationRun,
  finishAutomationRun,
  param,
  query,
  ri,
  rri,
  startAutomationRunAttempt,
  type AutomationRun,
  type QueuePublisher,
  type Realm,
  type VirtualNetwork,
} from '@cardstack/runtime-common';
import {
  readAutomationPreviewFile,
  readAutomationRunReport,
  startAutomationPreview,
  startAutomationRunNow,
  type AutomationRunReport,
  type ManualRunRequest,
  type ManualRunStart,
} from '@cardstack/runtime-common/automation-manual-runs';
import {
  removeAutomation,
  switchOnAutomation,
  type AutomationActorOptions,
} from '@cardstack/runtime-common/automations';
import {
  dropExpiredPreviewFiles,
  PREVIEW_FILES_KEPT_DAYS,
  previewFilesKeptUntil,
} from '@cardstack/runtime-common/automation-runs';
import {
  stageRunOverlayFile,
  stageRunOverlayFiles,
} from '@cardstack/runtime-common/run-overlay';
import type { TaskArgs } from '@cardstack/runtime-common/tasks/index';
import { automationTick } from '@cardstack/runtime-common/tasks/automation-tick';
import type { AutomationDeclaration } from '@cardstack/runtime-common/automation-declaration';
import {
  automationFixture,
  ensureTestUser,
  ROOMY_AUTOMATION_CAPS,
  setupPermissionedRealmCached,
  testCreatePrerenderAuth,
} from './helpers/index.ts';
import { nodeStreamToBuffer } from '../stream.ts';
import { setupCatalogTestSubset } from './helpers/catalog-test-subset.ts';

// Preview and Run now end to end: a direct writer starts a run at once, its
// job is claimed by a worker that runs the script in a real prerender tab as
// the person who clicked, and the run's report answers what it staged or
// saved, its log, timings and cost.

const realmURL = new URL('http://127.0.0.1:4444/automation-manual-runs-test/');
const OWNER = '@manual-runs-owner:localhost';
const CLICKER = '@manual-runs-clicker:localhost';
const READER = '@manual-runs-reader:localhost';
const REALM_USER = '@node-test_realm:localhost';
const SOURCE = 'application/vnd.card+source';

const WRITES = 'automation/writes';
const THROWS = 'automation/throws';
const SLOW = 'automation/slow';

module(basename(import.meta.filename), function (hooks) {
  let realm: Realm;
  let dbAdapter: PgAdapter;
  let publisher: QueuePublisher;
  let virtualNetwork: VirtualNetwork;
  let options: AutomationActorOptions;

  setupCatalogTestSubset(hooks);
  setupPermissionedRealmCached(hooks, {
    realmURL,
    permissions: {
      [OWNER]: ['read', 'write'],
      [CLICKER]: ['read', 'write'],
      [READER]: ['read'],
      // The realm's own user, which indexes it.
      [REALM_USER]: ['read', 'write', 'realm-owner'],
    },
    fileSystem: {
      ...automationFixture({ operations: [], path: WRITES }),
      // Each run writes to a file named for when it was asked for, so one
      // test's commit can't stand in for another's.
      [`${WRITES}-script.js`]: [
        `let { dryRun, trigger, scheduledAt } = realm.current.automation;`,
        `await realm.fs.writeText('out/' + scheduledAt.replace(/[^0-9]/g, '') + '.txt', 'dryRun=' + dryRun + ' trigger=' + trigger.kind);`,
        `return 'ok';`,
      ].join('\n'),
      ...automationFixture({ operations: [], path: THROWS }),
      [`${THROWS}-script.js`]: [
        `await realm.fs.writeText('out/before-throw.txt', 'staged, never lands');`,
        `throw new Error('upstream said no');`,
      ].join('\n'),
      // Holds the automation's concurrency group for its 5 s time limit, so
      // a run of it queued behind stays pending meanwhile.
      ...automationFixture({
        operations: [],
        path: SLOW,
        caps: { seconds: 5 },
      }),
      [`${SLOW}-script.js`]: `while (true) {}`,
    },
    onRealmSetup(args) {
      realm = args.testRealm;
      dbAdapter = args.dbAdapter;
      publisher = args.publisher;
      virtualNetwork = args.virtualNetwork;
      options = { matrixServerName: 'localhost', virtualNetwork };
    },
  });

  // The automation's declaration as the route reads it from the card's
  // index row.
  function declarationOf(path: string): AutomationDeclaration {
    return {
      url: rri(`${realm.url}${path}`),
      realmURL: realm.url,
      script: rri(`${realm.url}${path}-script.js`),
      triggers: [],
      operations: [],
      realms: [],
      caps: ROOMY_AUTOMATION_CAPS,
      params: {},
      batchedAI: false,
      batchDeadlineMinutes: 60,
    };
  }

  function request(
    user: string,
    {
      path = WRITES,
      click = randomUUID(),
    }: { path?: string; click?: string } = {},
  ): ManualRunRequest {
    return {
      automationId: rri(`${realm.url}${path}`),
      realm: ri(realm.url),
      user,
      click,
      declaration: declarationOf(path),
    };
  }

  async function finished(start: ManualRunStart) {
    if (!start.ok) {
      throw new Error(`expected the run to start, got ${start.reason}`);
    }
    await start.job?.done;
    return start.run;
  }

  // The file the writing script names for the run.
  function fileOf(run: AutomationRun): string {
    return run.createdAt.replace(/[^0-9]/g, '');
  }

  async function reportFor(
    runId: string,
    user = CLICKER,
  ): Promise<AutomationRunReport> {
    let read = await readAutomationRunReport(
      dbAdapter,
      { runId, user },
      options,
    );
    if (!read.ok) {
      throw new Error(`expected a report, got ${read.reason}`);
    }
    return read.report;
  }

  async function readFile(path: string): Promise<string | undefined> {
    let sessions = JSON.parse(
      testCreatePrerenderAuth(OWNER, { [realm.url]: ['read', 'write'] }),
    ) as Record<string, string>;
    let response = await virtualNetwork.fetch(`${realm.url}${path}`, {
      headers: {
        Accept: SOURCE,
        Authorization: `Bearer ${sessions[realm.url]}`,
      },
    });
    if (!response.ok) {
      return undefined;
    }
    let { nodeStream } = response as Response & { nodeStream?: Readable };
    return nodeStream
      ? (await nodeStreamToBuffer(nodeStream)).toString('utf8')
      : await response.text();
  }

  test('a Preview runs as the clicker, leaves the realm unchanged and answers the files it staged', async function (assert) {
    let run = await finished(
      await startAutomationPreview(
        { dbAdapter, queue: publisher },
        request(CLICKER),
        options,
      ),
    );
    let file = fileOf(run);
    let report = await reportFor(run.id);
    assert.strictEqual(
      report.run.state,
      'complete',
      `the Preview completes (${report.run.errorReason}: ${report.run.errorMessage})`,
    );
    assert.strictEqual(report.run.actsAs, CLICKER, 'it ran as the clicker');
    assert.true(report.run.dryRun, 'its row is a Preview');
    assert.strictEqual(report.run.commitStartedAt, null, 'it never committed');
    assert.strictEqual(
      await readFile(`out/${file}.txt`),
      undefined,
      'nothing reached the realm',
    );
    assert.deepEqual(
      report.stagedFiles,
      [
        {
          path: `out/${file}.txt`,
          size: 'dryRun=true trigger=manual'.length,
        },
      ],
      'the report lists the batch the script staged',
    );
    let staged = await readAutomationPreviewFile(
      dbAdapter,
      { runId: run.id, path: `out/${file}.txt`, user: CLICKER },
      options,
    );
    assert.deepEqual(
      staged.ok ? new TextDecoder().decode(staged.content) : staged,
      'dryRun=true trigger=manual',
      'and a staged file reads back with the text the script wrote',
    );
    assert.deepEqual(
      await readAutomationPreviewFile(
        dbAdapter,
        { runId: run.id, path: `out/${file}.txt`, user: READER },
        options,
      ),
      { ok: false, reason: 'not-a-direct-writer' },
      "a reader can't read a staged file",
    );
    assert.strictEqual(report.stagedFilesReplacedBy, undefined);
    assert.strictEqual(report.committedPaths, undefined);
    assert.ok(
      report.log.lines.some((l) => l.kind === 'finish'),
      'the report carries the run log, ending with how the run ended',
    );
    assert.strictEqual(typeof report.timings.queuedMs, 'number');
    assert.strictEqual(typeof report.timings.runMs, 'number');
    assert.strictEqual(report.timings.commitMs, null);
    assert.deepEqual(
      {
        credits: report.cost.credits,
        callApiCalls: report.cost.callApiCalls,
        writes: report.cost.writes,
      },
      { credits: 0, callApiCalls: 0, writes: 0 },
      'a script that calls nothing outside costs nothing',
    );
  });

  test('a Preview keeps a removal it staged as a removal, which lists as one and reads as missing', async function (assert) {
    let run = await createAutomationRun(dbAdapter, {
      automationId: rri(`${realm.url}${WRITES}`),
      realm: ri(realm.url),
      trigger: 'manual',
      slot: randomUUID(),
      actsAs: CLICKER,
      dryRun: true,
    });
    await startAutomationRunAttempt(dbAdapter, run.id, 1);
    let staged = await stageRunOverlayFiles(
      dbAdapter,
      { runId: run.id, attempt: 1, grantedRealm: '' },
      [
        { path: 'doomed.txt', removed: true },
        { path: 'out/kept.txt', content: new TextEncoder().encode('written') },
      ],
      10,
    );
    assert.strictEqual(staged.kind, 'staged');
    await finishAutomationRun(dbAdapter, run.id, 1, { state: 'complete' });

    assert.deepEqual(
      await query(dbAdapter, [
        'SELECT path, size, removed FROM automation_preview_files WHERE run_id =',
        param(run.id),
        'ORDER BY path',
      ]),
      [
        { path: 'doomed.txt', size: 0, removed: true },
        { path: 'out/kept.txt', size: 'written'.length, removed: false },
      ],
      'the kept batch holds the removal as a removal, beside the write',
    );
    let report = await reportFor(run.id);
    assert.deepEqual(
      report.stagedFiles,
      [
        { path: 'doomed.txt', size: 0, removed: true },
        { path: 'out/kept.txt', size: 'written'.length },
      ],
      'the report lists the removal as one',
    );
    assert.deepEqual(
      await readAutomationPreviewFile(
        dbAdapter,
        { runId: run.id, path: 'doomed.txt', user: CLICKER },
        options,
      ),
      { ok: false, reason: 'missing' },
      'reading the removed path answers missing, not an empty file',
    );
    let kept = await readAutomationPreviewFile(
      dbAdapter,
      { runId: run.id, path: 'out/kept.txt', user: CLICKER },
      options,
    );
    assert.deepEqual(
      kept.ok ? new TextDecoder().decode(kept.content) : kept,
      'written',
    );
  });

  test('Run now runs as the clicker and commits', async function (assert) {
    let run = await finished(
      await startAutomationRunNow(
        { dbAdapter, queue: publisher },
        request(CLICKER),
        options,
      ),
    );
    let file = fileOf(run);
    let report = await reportFor(run.id);
    assert.strictEqual(
      report.run.state,
      'complete',
      `the run completes (${report.run.errorReason}: ${report.run.errorMessage})`,
    );
    assert.strictEqual(report.run.actsAs, CLICKER, 'it ran as the clicker');
    assert.false(report.run.dryRun);
    assert.ok(report.run.committedAt, 'its commit landed');
    assert.strictEqual(
      await readFile(`out/${file}.txt`),
      'dryRun=false trigger=manual',
      "the script's write is in the realm",
    );
    assert.deepEqual(report.committedPaths, [`out/${file}.txt`]);
    assert.strictEqual(report.stagedFiles, undefined);
    assert.strictEqual(report.cost.writes, 1, 'the commit counted its file');
    assert.strictEqual(typeof report.timings.commitMs, 'number');
  });

  test("Run now charges the run's compute to the clicker, not the automation's owner", async function (assert) {
    await ensureTestUser(dbAdapter, CLICKER);
    await ensureTestUser(dbAdapter, OWNER);
    let clicker = (await getUserByMatrixUserId(dbAdapter, CLICKER))!;
    let owner = (await getUserByMatrixUserId(dbAdapter, OWNER))!;
    for (let user of [clicker, owner]) {
      await addToCreditsLedger(dbAdapter, {
        userId: user.id,
        creditAmount: 10_000,
        creditType: 'extra_credit',
        subscriptionCycleId: null,
      });
    }
    let run = await finished(
      await startAutomationRunNow(
        { dbAdapter, queue: publisher },
        request(CLICKER),
        options,
      ),
    );

    let charges = await getLedgerEntries(dbAdapter, {
      runId: run.id,
      chargeKind: 'run',
    });
    assert.true(charges.length > 0, "the run's compute is charged");
    assert.true(
      charges.every((e) => e.userId === clicker.id),
      'to the person who clicked',
    );
    assert.deepEqual(
      await getLedgerEntries(dbAdapter, {
        userId: owner.id,
        chargeKind: 'run',
      }),
      [],
      "and nothing to the automation's owner",
    );
    let report = await reportFor(run.id);
    assert.true(report.run.prerenderTabMs > 0, 'the row holds its tab time');
    assert.strictEqual(
      report.cost.creditsByKind.run,
      -charges.reduce((sum, e) => sum + e.creditAmount, 0),
      "the run's report answers what it cost",
    );
  });

  test('a Preview whose script throws keeps nothing it staged', async function (assert) {
    let run = await finished(
      await startAutomationPreview(
        { dbAdapter, queue: publisher },
        request(CLICKER, { path: THROWS }),
        options,
      ),
    );
    let report = await reportFor(run.id);
    assert.strictEqual(report.run.state, 'error');
    assert.strictEqual(report.run.errorReason, 'script-error');
    let [{ kept, staged }] = await query(dbAdapter, [
      'SELECT (SELECT count(*)::int FROM automation_preview_files WHERE run_id =',
      param(run.id),
      ') AS kept, (SELECT count(*)::int FROM run_overlay_files WHERE run_id =',
      param(run.id),
      ') AS staged',
    ]);
    assert.strictEqual(kept, 0, 'no batch was kept');
    assert.strictEqual(staged, 0, 'its overlay was discarded');
    assert.strictEqual(await readFile('out/before-throw.txt'), undefined);
  });

  test("a clicker's newer Preview replaces the batch their earlier one kept, and leaves other people's", async function (assert) {
    let ctx = { dbAdapter, queue: publisher };
    let owners = await finished(
      await startAutomationPreview(ctx, request(OWNER), options),
    );
    let first = await finished(
      await startAutomationPreview(ctx, request(CLICKER), options),
    );
    assert.strictEqual(
      (await reportFor(first.id)).stagedFiles?.length,
      1,
      'the first Preview keeps its batch',
    );
    let second = await finished(
      await startAutomationPreview(ctx, request(CLICKER), options),
    );
    assert.strictEqual((await reportFor(second.id)).stagedFiles?.length, 1);
    let firstReport = await reportFor(first.id);
    assert.deepEqual(
      firstReport.stagedFiles,
      [],
      "the newer Preview discarded the earlier one's batch",
    );
    assert.strictEqual(
      firstReport.stagedFilesReplacedBy,
      second.id,
      'and the earlier report names the Preview that replaced it',
    );
    assert.strictEqual(
      (await reportFor(owners.id, OWNER)).stagedFiles?.length,
      1,
      "another person's Preview keeps its batch",
    );
  });

  test('a Preview that finishes after a later one has completed keeps nothing', async function (assert) {
    let automationId = rri(`${realm.url}${WRITES}`);
    let preview = (slot: string) =>
      createAutomationRun(dbAdapter, {
        automationId,
        realm: ri(realm.url),
        trigger: 'manual',
        slot,
        actsAs: CLICKER,
        dryRun: true,
      });
    // Asked for in this order; the later one's attempt finishes first.
    let earlier = await preview(randomUUID());
    let later = await preview(randomUUID());
    for (let [run, attempt] of [
      [later, 2],
      [earlier, 1],
    ] as const) {
      await startAutomationRunAttempt(dbAdapter, run.id, attempt);
      await stageRunOverlayFile(
        dbAdapter,
        { runId: run.id, attempt, grantedRealm: '' },
        `out/${run.id}.txt`,
        new TextEncoder().encode('staged'),
        10,
      );
      await finishAutomationRun(dbAdapter, run.id, attempt, {
        state: 'complete',
      });
    }
    assert.deepEqual(
      (await reportFor(later.id)).stagedFiles?.map(({ path }) => path),
      [`out/${later.id}.txt`],
      'the later Preview keeps its batch',
    );
    let earlierReport = await reportFor(earlier.id);
    assert.deepEqual(earlierReport.stagedFiles, []);
    assert.strictEqual(
      earlierReport.stagedFilesReplacedBy,
      later.id,
      'the earlier Preview, finishing last, keeps nothing and names the later one',
    );
  });

  test("a Preview's files are kept for days, then dropped when they expire or when the automation is turned off, and the report says which", async function (assert) {
    let automationId = rri(`${realm.url}${WRITES}`);
    // One complete Preview per person, so neither replaces the other.
    async function completedPreview(user: string) {
      let run = await createAutomationRun(dbAdapter, {
        automationId,
        realm: ri(realm.url),
        trigger: 'manual',
        slot: randomUUID(),
        actsAs: user,
        dryRun: true,
      });
      await startAutomationRunAttempt(dbAdapter, run.id, 1);
      await stageRunOverlayFile(
        dbAdapter,
        { runId: run.id, attempt: 1, grantedRealm: '' },
        `out/${run.id}.txt`,
        new TextEncoder().encode('staged'),
        10,
      );
      await finishAutomationRun(dbAdapter, run.id, 1, { state: 'complete' });
      return run;
    }
    let old = await completedPreview(CLICKER);
    let recent = await completedPreview(OWNER);

    let kept = await reportFor(old.id);
    assert.strictEqual(
      kept.stagedFiles?.length,
      1,
      'a Preview keeps its files',
    );
    assert.strictEqual(
      kept.stagedFilesKeptUntil,
      previewFilesKeptUntil(kept.run.finishedAt!),
      `the report says Boxel keeps them ${PREVIEW_FILES_KEPT_DAYS} days past the finish`,
    );
    assert.strictEqual(kept.stagedFilesDropped, undefined);

    // The clicker's Preview finished longer ago than Boxel keeps files.
    await query(dbAdapter, [
      `UPDATE automation_runs SET finished_at = now() - interval '6 days' WHERE id =`,
      param(old.id),
    ]);
    let dropped = await dropExpiredPreviewFiles(
      dbAdapter,
      Math.floor(Date.now() / 1000),
    );
    assert.deepEqual(dropped, [old.id], 'only the expired Preview is dropped');
    let expired = await reportFor(old.id);
    assert.deepEqual(expired.stagedFiles, [], 'its files are gone');
    assert.strictEqual(expired.stagedFilesDropped?.reason, 'expired');
    assert.strictEqual(expired.stagedFilesKeptUntil, undefined);
    assert.deepEqual(
      await readAutomationPreviewFile(
        dbAdapter,
        { runId: old.id, path: `out/${old.id}.txt`, user: CLICKER },
        options,
      ),
      { ok: false, reason: 'missing' },
      'and its file no longer reads',
    );
    assert.deepEqual(
      await dropExpiredPreviewFiles(dbAdapter, Math.floor(Date.now() / 1000)),
      [],
      'dropping again drops nothing',
    );
    assert.strictEqual(
      (await reportFor(recent.id, OWNER)).stagedFiles?.length,
      1,
      'a recent Preview keeps its files',
    );

    // Turning the automation off drops the rest.
    let switchedOn = await switchOnAutomation(
      dbAdapter,
      {
        automationId,
        realm: ri(realm.url),
        user: OWNER,
        declaration: declarationOf(WRITES),
      },
      options,
    );
    assert.true(switchedOn.ok, 'the automation switches on');
    let turnedOff = await removeAutomation(
      dbAdapter,
      { automationId, user: OWNER },
      options,
    );
    assert.true(turnedOff.ok, 'the automation turns off');
    let afterTurnOff = await reportFor(recent.id, OWNER);
    assert.deepEqual(afterTurnOff.stagedFiles, []);
    assert.strictEqual(afterTurnOff.stagedFilesDropped?.reason, 'turned-off');
    assert.strictEqual(
      (await reportFor(old.id)).stagedFilesDropped?.reason,
      'expired',
      'a Preview dropped earlier keeps the reason it was dropped for',
    );
  });

  test('a Preview that staged no files names no time Boxel keeps them until', async function (assert) {
    let run = await createAutomationRun(dbAdapter, {
      automationId: rri(`${realm.url}${WRITES}`),
      realm: ri(realm.url),
      trigger: 'manual',
      slot: randomUUID(),
      actsAs: CLICKER,
      dryRun: true,
    });
    await startAutomationRunAttempt(dbAdapter, run.id, 1);
    await finishAutomationRun(dbAdapter, run.id, 1, { state: 'complete' });

    let report = await reportFor(run.id);
    assert.deepEqual(report.stagedFiles, []);
    assert.strictEqual(report.stagedFilesKeptUntil, undefined);
    assert.strictEqual(report.stagedFilesDropped, undefined);
  });

  test("the automation tick drops an expired Preview's files and reports the run", async function (assert) {
    let run = await createAutomationRun(dbAdapter, {
      automationId: rri(`${realm.url}${WRITES}`),
      realm: ri(realm.url),
      trigger: 'manual',
      slot: randomUUID(),
      actsAs: CLICKER,
      dryRun: true,
    });
    await startAutomationRunAttempt(dbAdapter, run.id, 1);
    await stageRunOverlayFile(
      dbAdapter,
      { runId: run.id, attempt: 1, grantedRealm: '' },
      `out/${run.id}.txt`,
      new TextEncoder().encode('staged'),
      10,
    );
    await finishAutomationRun(dbAdapter, run.id, 1, { state: 'complete' });
    await query(dbAdapter, [
      `UPDATE automation_runs SET finished_at = now() - interval '${PREVIEW_FILES_KEPT_DAYS + 1} days' WHERE id =`,
      param(run.id),
    ]);

    let events: { runId?: string }[] = [];
    let noop = () => {};
    let taskArgs = {
      dbAdapter,
      queuePublisher: publisher,
      virtualNetwork,
      log: { info: noop, warn: noop, error: noop, debug: noop, trace: noop },
      reportStatus: noop,
      reportRealmEvent: (event: { runId?: string }) => {
        events.push(event);
      },
    } as unknown as TaskArgs;
    await automationTick(taskArgs)({ jobInfo: { id: 1 } } as any);

    let report = await reportFor(run.id);
    assert.deepEqual(report.stagedFiles, [], "the Preview's files are gone");
    assert.strictEqual(report.stagedFilesDropped?.reason, 'expired');
    assert.deepEqual(
      events.filter((e) => e.runId === run.id).length,
      1,
      'the tick reports the run whose files it dropped',
    );
  });

  test('a click sent again while its run is pending joins the job it enqueued', async function (assert) {
    let ctx = { dbAdapter, queue: publisher };
    // A slow run holds the automation's concurrency group, so the click's
    // run stays pending behind it.
    let holding = await startAutomationRunNow(
      ctx,
      request(CLICKER, { path: SLOW }),
      options,
    );
    let click = randomUUID();
    let first = await startAutomationPreview(
      ctx,
      request(CLICKER, { path: SLOW, click }),
      options,
    );
    let again = await startAutomationPreview(
      ctx,
      request(CLICKER, { path: SLOW, click }),
      options,
    );
    if (!first.ok || !again.ok) {
      throw new Error('expected both sends to answer the run');
    }
    assert.strictEqual(again.run.id, first.run.id, 'one click is one run');
    assert.strictEqual(again.run.state, 'pending');
    assert.ok(first.job, 'the first send enqueued the run');
    assert.strictEqual(
      again.job?.id,
      first.job?.id,
      'the second send joined the job the first enqueued',
    );
    await finished(holding);
    await finished(first);
    let after = await reportFor(first.run.id);
    assert.strictEqual(
      after.log.lines.filter((l) => l.kind === 'finish').length,
      1,
      'the run ran once',
    );
  });

  test('the same click answers the run it started, and no one else can take it', async function (assert) {
    let ctx = { dbAdapter, queue: publisher };
    let click = randomUUID();
    let first = await startAutomationPreview(
      ctx,
      request(CLICKER, { click }),
      options,
    );
    let run = await finished(first);
    let again = await startAutomationPreview(
      ctx,
      request(CLICKER, { click }),
      options,
    );
    assert.true(again.ok);
    if (again.ok) {
      assert.strictEqual(again.run.id, run.id, 'one click is one run');
      assert.strictEqual(
        again.job,
        undefined,
        'a finished run is not enqueued again',
      );
    }
    assert.deepEqual(
      await startAutomationPreview(ctx, request(OWNER, { click }), options),
      { ok: false, reason: 'click-reused' },
      "another person's click can't answer the clicker's run",
    );
    assert.deepEqual(
      await startAutomationRunNow(ctx, request(CLICKER, { click }), options),
      { ok: false, reason: 'click-reused' },
      "a Run now can't reuse a Preview's click",
    );
  });

  test("someone who isn't a direct writer can't start a Preview or Run now, and nothing is enqueued", async function (assert) {
    let ctx = { dbAdapter, queue: publisher };
    let click = randomUUID();
    assert.deepEqual(
      await startAutomationPreview(ctx, request(READER, { click }), options),
      { ok: false, reason: 'not-a-direct-writer' },
    );
    assert.deepEqual(
      await startAutomationRunNow(ctx, request(READER, { click }), options),
      { ok: false, reason: 'not-a-direct-writer' },
    );
    let [{ count }] = await query(dbAdapter, [
      'SELECT count(*)::int AS count FROM automation_runs WHERE slot =',
      param(click),
    ]);
    assert.strictEqual(count, 0, 'no run row was made');
    assert.deepEqual(
      await readAutomationRunReport(
        dbAdapter,
        {
          runId: (
            await finished(
              await startAutomationPreview(ctx, request(CLICKER), options),
            )
          ).id,
          user: READER,
        },
        options,
      ),
      { ok: false, reason: 'not-a-direct-writer' },
      "a reader can't read a run's report",
    );
  });

  test("Preview and Run now refuse a realm the automation isn't in, and another card's declaration", async function (assert) {
    let ctx = { dbAdapter, queue: publisher };
    assert.deepEqual(
      await startAutomationRunNow(
        ctx,
        { ...request(CLICKER), realm: ri('http://127.0.0.1:4444/elsewhere/') },
        options,
      ),
      { ok: false, reason: 'outside-realm' },
    );
    assert.deepEqual(
      await startAutomationPreview(
        ctx,
        { ...request(CLICKER), declaration: declarationOf(THROWS) },
        options,
      ),
      { ok: false, reason: 'other-card' },
    );
  });
});
