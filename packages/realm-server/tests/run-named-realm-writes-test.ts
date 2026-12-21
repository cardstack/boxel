import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type { Readable } from 'stream';
import type { PgAdapter } from '@cardstack/postgres';
import { getAutomationRun } from '@cardstack/runtime-common';
import {
  HIT_A_CAP_REASON,
  NOT_A_DIRECT_WRITER_REASON,
} from '@cardstack/runtime-common/automation-runs';
import type { Realm, RealmAdapter } from '@cardstack/runtime-common';
import type { JobEventContent } from '@cardstack/base/matrix-event';
import {
  readAutomationRunReport,
  readAutomationPreviewFile,
} from '@cardstack/runtime-common/automation-manual-runs';
import { finishAutomationRun } from '@cardstack/runtime-common';
import {
  RUN_COMMIT_CHECK_PATH,
  RUN_COMMIT_PATH,
  decideRunCommit,
  forgetDeletedRealmCommits,
  pendingDecidedRunCommits,
  recordRunRealmTried,
  stageRunOverlayFile,
} from '@cardstack/runtime-common/run-overlay';
import { dbAdapterQuerier } from '@cardstack/runtime-common/expression';
import { finishDecidedRunCommits } from '@cardstack/runtime-common/tasks/run-automation';
import {
  buildMintRunToken,
  mintRunCommitApplyToken,
} from '../lib/run-token.ts';
import {
  runCommitTokenFor,
  createAutomationRunToken,
  createJWT,
  createVirtualNetwork,
  realmSecretSeed,
  automationFixture,
  setupPermissionedRealmsCached,
} from './helpers/index.ts';
import { startStubVendor, type StubVendor } from './helpers/stub-vendor.ts';
import { configureOutbound, resetOutbound } from '../lib/outbound/client.ts';
import { nodeStreamToBuffer } from '../stream.ts';
import { SupportedMimeType } from '@cardstack/runtime-common';

// ============================================================================
// Writes in another realm an automation's card gives `write` (ADR 026 §1.6).
// The realm stages a run's writes there in the run's overlay, under that
// realm, with the same refusals as the automation's own realm, and the run
// reads what it staged. It refuses the run's `callApi` calls, which go only
// through the automation's own realm. The `writes` cap counts every realm's
// files together. Each realm commits its own files as one batch, the automation's
// own realm last: it refuses to commit while another realm's staged files
// haven't landed, and a realm commits only once every realm that claimed
// before it has landed.
// ============================================================================

const ownURL = new URL('http://127.0.0.1:4444/named-writes-own/');
const rosterURL = new URL('http://127.0.0.1:4445/named-writes-roster/');
const calendarURL = new URL('http://127.0.0.1:4446/named-writes-calendar/');
const OWNER = '@owner:localhost';
// A direct writer of the automation's realm who isn't one of the roster
// realm's.
const OWN_WRITER = '@own-writer:localhost';
const SOURCE = 'application/vnd.card+source';
const JSONAPI = 'application/vnd.api+json';
const OPERATIONS = SupportedMimeType.BoxelOperations;

// An outside service, and a card type in the roster realm with an operation
// that calls it. An automation in the own realm declares that operation, so
// a run's call is one its own realm would meter and send.
const VENDOR_PORT = 4545;
const DIRECTORY_AUTOMATION = 'automation/directory';
const directoryModule = `
  import { CardDef } from "@cardstack/base/card-api";
  import { operation } from "@cardstack/base/operations";

  export class Directory extends CardDef {
    @operation static lookup = {
      base: 'callApi',
      url: 'http://127.0.0.1:${VENDOR_PORT}/status/200',
    };
  }
`;

// A person in the automation's realm, and a card in the roster and calendar
// realms that links to one, so a run's read in one realm meets a card it staged in the
// other.
const personModule = `
  import { CardDef, field, contains } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";

  export class Person extends CardDef {
    @field name = contains(StringField);
  }
`;
const palModule = `
  import { CardDef, field, linksTo } from "@cardstack/base/card-api";
  import { Person } from "${ownURL.href}person";

  export class Pal extends CardDef {
    @field pal = linksTo(Person);
  }
`;
const palDocument = JSON.stringify({
  data: {
    type: 'card',
    attributes: {},
    relationships: {
      pal: { links: { self: `${ownURL.href}people/ada` } },
    },
    meta: { adoptsFrom: { module: '../pal', name: 'Pal' } },
  },
});
function personDocument(name: string) {
  return JSON.stringify({
    data: {
      type: 'card',
      attributes: { name },
      meta: { adoptsFrom: { module: '../person', name: 'Person' } },
    },
  });
}

module(basename(import.meta.filename), function (hooks) {
  let own: Realm;
  let roster: Realm;
  let calendar: Realm;
  let rosterAdapter: RealmAdapter;
  let dbAdapter: PgAdapter;

  setupPermissionedRealmsCached(hooks, {
    realms: [
      {
        realmURL: ownURL.href,
        permissions: {
          [OWNER]: ['read', 'write'],
          [OWN_WRITER]: ['read', 'write'],
          '@node-test_realm:localhost': ['read', 'realm-owner'],
        },
        fileSystem: {
          'notes.txt': 'own notes',
          'person.gts': personModule,
          'people/ada.json': personDocument('Ada'),
          ...automationFixture({
            path: DIRECTORY_AUTOMATION,
            operations: [
              {
                type: {
                  module: `${rosterURL.href}directory`,
                  name: 'Directory',
                },
                names: ['lookup'],
              },
            ],
          }),
        },
      },
      {
        realmURL: rosterURL.href,
        permissions: {
          [OWNER]: ['read', 'write'],
          '@node-test_realm:localhost': ['read', 'realm-owner'],
        },
        fileSystem: {
          'people.txt': 'Ada\n',
          'directory.gts': directoryModule,
          'pal.gts': palModule,
          'pals/cy.json': palDocument,
        },
      },
      {
        realmURL: calendarURL.href,
        permissions: {
          [OWNER]: ['read', 'write'],
          '@node-test_realm:localhost': ['read', 'realm-owner'],
        },
        fileSystem: {
          'closures.txt': '2026-12-25\n',
          'pal.gts': palModule,
          'pals/cy.json': palDocument,
        },
      },
    ],
    onRealmSetup(args) {
      [own, roster, calendar] = args.realms.map(({ realm }) => realm);
      rosterAdapter = args.realms[1].realmAdapter;
      dbAdapter = args.dbAdapter;
    },
  });

  let vendor: StubVendor;
  hooks.before(async function () {
    vendor = await startStubVendor({ port: VENDOR_PORT });
  });
  hooks.after(async function () {
    await vendor.close();
  });
  hooks.beforeEach(function () {
    configureOutbound({ devAllowlist: ['127.0.0.1', 'localhost'] });
    vendor.requests.length = 0;
  });
  hooks.afterEach(function () {
    resetOutbound();
  });

  // A run of an automation in the own realm whose card names the roster
  // realm with `write` and the calendar realm with `read`.
  async function startRun(writesCap = 100, automation?: string) {
    return await createAutomationRunToken(dbAdapter, own, OWNER, {
      grantedRealms: [rosterURL.href, calendarURL.href],
      writeRealms: [rosterURL.href],
      writesCap,
      automation,
    });
  }

  async function body(response: Response & { nodeStream?: Readable }) {
    return response.nodeStream
      ? (await nodeStreamToBuffer(response.nodeStream)).toString()
      : await response.text();
  }

  async function read(realm: Realm, token: string, path: string) {
    let response = (await realm.handle(
      new Request(`${realm.url}${path}`, {
        headers: { Accept: SOURCE, Authorization: `Bearer ${token}` },
      }),
    ))!;
    return {
      status: response.status,
      text: response.status === 200 ? await body(response) : undefined,
    };
  }

  async function stage(
    realm: Realm,
    token: string,
    path: string,
    content: string,
  ) {
    let response = (await realm.handle(
      new Request(`${realm.url}${path}`, {
        method: 'POST',
        headers: { Accept: SOURCE, Authorization: `Bearer ${token}` },
        body: content,
      }),
    ))!;
    let text = await response.text();
    let code: string | undefined;
    try {
      code = text ? JSON.parse(text).errors?.[0]?.code : undefined;
    } catch {
      code = undefined;
    }
    return { status: response.status, code };
  }

  async function commit(
    realm: Realm,
    token: string,
    path: string = RUN_COMMIT_PATH,
  ) {
    let response = (await realm.handle(
      new Request(`${realm.url}${path.slice(1)}`, {
        method: 'POST',
        headers: {
          Accept: JSONAPI,
          Authorization: `Bearer ${runCommitTokenFor(token)}`,
        },
      }),
    ))!;
    let text = await response.text();
    let json: any = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { text };
    }
    return { status: response.status, json };
  }

  async function overlayRows(runId: string) {
    return (await dbAdapter.execute(
      `SELECT granted_realm, path FROM run_overlay_files
         WHERE run_id = $1 ORDER BY granted_realm, path`,
      { bind: [runId] },
    )) as { granted_realm: string; path: string }[];
  }

  function session(realm: Realm) {
    return createJWT(realm, OWNER, ['read', 'write']);
  }

  async function readAs(
    realm: Realm,
    token: string,
    path: string,
    accept: string,
  ) {
    let response = (await realm.handle(
      new Request(`${realm.url}${path}`, {
        headers: { Accept: accept, Authorization: `Bearer ${token}` },
      }),
    ))!;
    return { status: response.status, text: await body(response) };
  }

  test('a run stages a write in a realm the card gives write, reads it back, and nobody else sees it', async function (assert) {
    let { token, run } = await startRun();
    let staged = await stage(roster, token, 'people.txt', 'Ada\nGrace\n');
    assert.strictEqual(staged.status, 204);
    assert.deepEqual(await read(roster, token, 'people.txt'), {
      status: 200,
      text: 'Ada\nGrace\n',
    });
    assert.deepEqual(
      await read(roster, session(roster), 'people.txt'),
      { status: 200, text: 'Ada\n' },
      'the realm still holds its own file',
    );
    assert.deepEqual(await overlayRows(run.id), [
      { granted_realm: roster.url, path: 'people.txt' },
    ]);
  });

  test('a run’s read in another realm of a card linking to one it staged in its own realm answers the staged card, or is refused', async function (assert) {
    let linkedName = (text: string) =>
      (
        (JSON.parse(text).included ?? []) as {
          id: string;
          attributes?: { name?: string };
        }[]
      ).find((r) => r.id.endsWith('people/ada'))?.attributes?.name;
    // The roster realm is one the card gives write, the calendar realm one
    // it gives only read.
    let realms: [string, Realm][] = [
      ['write', roster],
      ['read', calendar],
    ];
    let { token } = await startRun();
    for (let [access, realm] of realms) {
      let html = await readAs(
        realm,
        token,
        'pals/cy',
        SupportedMimeType.CardHtml,
      );
      assert.strictEqual(
        html.status,
        200,
        `${access}: before the run stages, its html read is answered: ${html.text}`,
      );
    }

    let staged = await stage(
      own,
      token,
      'people/ada.json',
      personDocument('Ada Lovelace'),
    );
    assert.strictEqual(staged.status, 204);

    for (let [access, realm] of realms) {
      let runRead = await readAs(
        realm,
        token,
        'pals/cy',
        SupportedMimeType.CardJson,
      );
      assert.strictEqual(runRead.status, 200, `${access}: ${runRead.text}`);
      assert.strictEqual(
        linkedName(runRead.text),
        'Ada Lovelace',
        `${access}: the run’s read includes the linked card as the run staged it in its own realm`,
      );
      let ordinary = await readAs(
        realm,
        session(realm),
        'pals/cy',
        SupportedMimeType.CardJson,
      );
      assert.strictEqual(
        linkedName(ordinary.text),
        'Ada',
        `${access}: everyone else’s read includes the own realm’s version`,
      );

      let refused = await readAs(
        realm,
        token,
        'pals/cy',
        SupportedMimeType.CardHtml,
      );
      assert.strictEqual(
        refused.status,
        406,
        `${access}: the html indexing made from the committed linked card is refused: ${refused.text}`,
      );
      assert.ok(
        refused.text.includes('people/ada'),
        `${access}: the refusal names the card the run staged: ${refused.text}`,
      );
      assert.strictEqual(
        (
          await readAs(
            realm,
            session(realm),
            'pals/cy',
            SupportedMimeType.CardHtml,
          )
        ).status,
        200,
        `${access}: an ordinary reader still gets the html`,
      );
    }
  });

  test('a realm the card gives only read refuses the run’s write', async function (assert) {
    let { token } = await startRun();
    let refused = await stage(calendar, token, 'closures.txt', 'none\n');
    assert.strictEqual(refused.status, 403);
  });

  test('a realm the card gives write refuses what the run’s own realm refuses, and any removal', async function (assert) {
    let { token, run } = await startRun();
    for (let path of ['realm.json', 'thing.gts']) {
      let refused = await stage(roster, token, path, '{}');
      assert.strictEqual(refused.status, 403, `${path} is refused`);
    }
    let removal = (await roster.handle(
      new Request(`${roster.url}people.txt`, {
        method: 'DELETE',
        headers: { Accept: SOURCE, Authorization: `Bearer ${token}` },
      }),
    ))!;
    let refusal = await removal.text();
    assert.strictEqual(removal.status, 403, refusal);
    assert.ok(
      refusal.includes(
        "it may remove files only in its automation's own realm",
      ),
      refusal,
    );
    assert.deepEqual(
      await read(roster, token, 'people.txt'),
      { status: 200, text: 'Ada\n' },
      'the run still reads the file',
    );
    assert.deepEqual(await overlayRows(run.id), [], 'nothing is staged');
  });

  test('a realm the card gives write refuses the run’s callApi, and nothing is sent, counted or reported', async function (assert) {
    // The run's automation declares the operation, so its own realm would
    // send the call and count it.
    let { token, run } = await startRun(100, DIRECTORY_AUTOMATION);
    let reported: unknown[] = [];
    let originals = [own, roster].map((realm) => {
      let original = realm.broadcastAutomationEvent;
      realm.broadcastAutomationEvent = async (event) => {
        reported.push(event);
        await original.call(realm, event);
      };
      return () => (realm.broadcastAutomationEvent = original);
    });
    try {
      let response = (await roster.handle(
        new Request(`${roster.url}_operations`, {
          method: 'POST',
          headers: {
            Accept: OPERATIONS,
            'Content-Type': OPERATIONS,
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            'boxel:operations': [
              {
                op: 'invoke',
                'boxel:name': 'lookup',
                data: {
                  meta: {
                    adoptsFrom: {
                      module: `${roster.url}directory`,
                      name: 'Directory',
                    },
                  },
                },
              },
            ],
          }),
        }),
      ))!;
      let body = await response.json();
      let error = body.errors?.[0] ?? body['boxel:results']?.[0]?.error;
      assert.strictEqual(response.status, 403, JSON.stringify(body));
      assert.strictEqual(error?.code, 'run-call-not-own-realm');
    } finally {
      originals.forEach((restore) => restore());
    }

    let row = (await getAutomationRun(dbAdapter, run.id))!;
    assert.strictEqual(row.state, 'running', 'the run goes on');
    assert.strictEqual(row.callApiCalls, 0, 'the call is not counted');
    assert.strictEqual(row.callApiResponseBytes, 0);
    assert.strictEqual(vendor.requests.length, 0, 'nothing is sent');
    assert.deepEqual(reported, [], 'no automation event is sent');
  });

  test('the writes cap counts the files staged in every realm together', async function (assert) {
    let { token } = await startRun(2);
    assert.strictEqual((await stage(own, token, 'one.txt', '1')).status, 204);
    assert.strictEqual(
      (await stage(roster, token, 'two.txt', '2')).status,
      204,
    );
    assert.strictEqual(
      (await stage(roster, token, 'two.txt', '2 again')).status,
      204,
      'rewriting a staged file isn’t another file',
    );
    let over = await stage(roster, token, 'three.txt', '3');
    assert.strictEqual(over.status, 403, 'a third file passes the cap');
    assert.strictEqual(
      (await stage(own, token, 'one.txt', '1 again')).status,
      401,
      'the file past the cap ended the run, in every realm',
    );
  });

  test('the same path stages apart in each realm', async function (assert) {
    let { token, run } = await startRun();
    assert.strictEqual(
      (await stage(own, token, 'shared.txt', 'own')).status,
      204,
    );
    assert.strictEqual(
      (await stage(roster, token, 'shared.txt', 'roster')).status,
      204,
    );
    assert.deepEqual(await read(own, token, 'shared.txt'), {
      status: 200,
      text: 'own',
    });
    assert.deepEqual(await read(roster, token, 'shared.txt'), {
      status: 200,
      text: 'roster',
    });
    assert.strictEqual((await overlayRows(run.id)).length, 2);
  });

  test('a realm the card gives write commits only as part of a decided commit', async function (assert) {
    let { token, run } = await startRun();
    await stage(roster, token, 'people.txt', 'Ada\nGrace\n');
    let refused = await commit(roster, token);
    assert.strictEqual(refused.status, 409, JSON.stringify(refused.json));
    assert.strictEqual(refused.json.errors[0].code, 'commit-not-decided');
    assert.deepEqual(await read(roster, session(roster), 'people.txt'), {
      status: 200,
      text: 'Ada\n',
    });
    let row = await getAutomationRun(dbAdapter, run.id);
    assert.strictEqual(row?.commitStartedAt, null, 'nothing is claimed');
  });

  test('the run report lists the realms a decided commit saved and the realms still to save', async function (assert) {
    let { token, run } = await startRun();
    await stage(roster, token, 'people.txt', 'Ada\nGrace\n');
    await stage(own, token, 'synced.txt', 'synced');
    assert.strictEqual(
      await decideRunCommit(dbAdapter, { runId: run.id, attempt: 1 }, [
        roster.url,
        own.url,
      ]),
      'decided',
    );
    assert.strictEqual((await commit(roster, token)).status, 200);
    assert.ok(
      await finishAutomationRun(dbAdapter, run.id, 1, {
        state: 'error',
        reason: 'commit-pending',
        message: 'the own realm is still to land',
      }),
    );
    let options = {
      matrixServerName: 'localhost',
      virtualNetwork: createVirtualNetwork(),
    };
    let reported = await readAutomationRunReport(
      dbAdapter,
      { runId: run.id, user: OWNER },
      options,
    );
    if (!reported.ok) {
      throw new Error(`expected a report, got ${reported.reason}`);
    }
    assert.deepEqual(reported.report.committedRealms, [
      { realm: roster.url, paths: ['people.txt'] },
    ]);
    assert.deepEqual(reported.report.pendingRealms, [own.url]);
    assert.strictEqual(
      reported.report.committedPaths,
      undefined,
      'the own realm saved nothing yet',
    );
    // A log that dropped the realm's commit line at its cap still names the
    // realm, from the realm's claim.
    await dbAdapter.execute(
      `DELETE FROM automation_run_log WHERE run_id = $1`,
      {
        bind: [run.id],
      },
    );
    let capped = await readAutomationRunReport(
      dbAdapter,
      { runId: run.id, user: OWNER },
      options,
    );
    if (!capped.ok) {
      throw new Error(`expected a report, got ${capped.reason}`);
    }
    assert.deepEqual(capped.report.committedRealms, [
      { realm: roster.url, paths: [] },
    ]);
  });

  test('deleting a realm keeps what a run that hasn’t decided staged for it', async function (assert) {
    let { token, run } = await startRun();
    await stage(roster, token, 'people.txt', 'Ada\nGrace\n');
    await stage(own, token, 'synced.txt', 'synced');
    assert.deepEqual(
      await forgetDeletedRealmCommits(dbAdapterQuerier(dbAdapter), roster.url),
      [],
      'no decided commit named the realm',
    );
    assert.deepEqual(
      await overlayRows(run.id),
      [
        { granted_realm: '', path: 'synced.txt' },
        { granted_realm: roster.url, path: 'people.txt' },
      ],
      'the run keeps its files, so its commit check ends it with nothing saved',
    );
  });

  test('a reconcile pass backs off a run whose realm just failed to land', async function (assert) {
    let { token, run } = await startRun();
    await stage(roster, token, 'people.txt', 'Ada\nGrace\n');
    await stage(own, token, 'synced.txt', 'synced');
    await decideRunCommit(dbAdapter, { runId: run.id, attempt: 1 }, [
      roster.url,
      own.url,
    ]);
    assert.ok(
      await finishAutomationRun(dbAdapter, run.id, 1, {
        state: 'error',
        reason: 'commit-pending',
      }),
    );
    let picked = async () =>
      (
        await pendingDecidedRunCommits(dbAdapter, {
          backoffSeconds: 300,
          limit: 10,
        })
      ).map(({ runId }) => runId);
    assert.deepEqual(await picked(), [run.id]);
    await recordRunRealmTried(dbAdapter, run.id, roster.url);
    assert.deepEqual(
      await picked(),
      [],
      'the run waits out its back-off, whichever realm failed',
    );
    assert.deepEqual(
      (
        await pendingDecidedRunCommits(dbAdapter, {
          runId: run.id,
          limit: 1,
        })
      ).map(({ realmURLs }) => realmURLs),
      [[own.url, roster.url].sort()],
      'an attempt scoped to the run still finds the commit',
    );
  });

  test('a realm deleted after the decision drops out, so the rest of the commit lands', async function (assert) {
    let { token, run } = await startRun();
    await stage(roster, token, 'people.txt', 'Ada\nGrace\n');
    await stage(own, token, 'synced.txt', 'synced');
    await decideRunCommit(dbAdapter, { runId: run.id, attempt: 1 }, [
      roster.url,
      own.url,
    ]);
    assert.strictEqual(
      (await commit(own, token)).status,
      409,
      'the own realm waits for the roster realm',
    );
    await forgetDeletedRealmCommits(dbAdapterQuerier(dbAdapter), roster.url);
    assert.deepEqual(await overlayRows(run.id), [
      { granted_realm: '', path: 'synced.txt' },
    ]);
    let landed = await commit(own, token);
    assert.strictEqual(landed.status, 200, JSON.stringify(landed.json));
    assert.ok((await getAutomationRun(dbAdapter, run.id))?.committedAt);
  });

  test('a Preview keeps each realm’s staged files apart', async function (assert) {
    let { token, run } = await startRun();
    await dbAdapter.execute(
      `UPDATE automation_runs SET dry_run = true WHERE id = $1`,
      { bind: [run.id] },
    );
    await stage(own, token, 'shared.txt', 'own');
    await stage(roster, token, 'shared.txt', 'roster');
    assert.ok(
      await finishAutomationRun(dbAdapter, run.id, 1, { state: 'complete' }),
    );
    let options = {
      matrixServerName: 'localhost',
      virtualNetwork: createVirtualNetwork(),
    };
    let reported = await readAutomationRunReport(
      dbAdapter,
      { runId: run.id, user: OWNER },
      options,
    );
    if (!reported.ok) {
      throw new Error(`expected a report, got ${reported.reason}`);
    }
    assert.deepEqual(
      reported.report.stagedFiles?.map(({ path, realm }) => [path, realm]),
      [
        ['shared.txt', undefined],
        ['shared.txt', roster.url],
      ],
      'the own realm’s files come first',
    );
    let decode = (r: Awaited<ReturnType<typeof readAutomationPreviewFile>>) =>
      r.ok ? new TextDecoder().decode(r.content) : r.reason;
    assert.strictEqual(
      decode(
        await readAutomationPreviewFile(
          dbAdapter,
          { runId: run.id, path: 'shared.txt', user: OWNER },
          options,
        ),
      ),
      'own',
    );
    assert.strictEqual(
      decode(
        await readAutomationPreviewFile(
          dbAdapter,
          {
            runId: run.id,
            path: 'shared.txt',
            user: OWNER,
            stagedRealm: roster.url,
          },
          options,
        ),
      ),
      'roster',
    );
    assert.deepEqual(await read(roster, session(roster), 'people.txt'), {
      status: 200,
      text: 'Ada\n',
    });
  });

  test('a realm answers whether it would commit the run’s files, and claims and writes nothing', async function (assert) {
    let { token, run } = await startRun();
    await stage(roster, token, 'people.txt', 'Ada\nGrace\n');
    let checked = await commit(roster, token, RUN_COMMIT_CHECK_PATH);
    assert.strictEqual(checked.status, 200, JSON.stringify(checked.json));
    assert.deepEqual(checked.json.data.attributes.files, ['people.txt']);
    let row = await getAutomationRun(dbAdapter, run.id);
    assert.strictEqual(row?.commitStartedAt, null, 'nothing is claimed');
    assert.deepEqual(await read(roster, session(roster), 'people.txt'), {
      status: 200,
      text: 'Ada\n',
    });

    // A file the realm wouldn't take, put in the overlay directly, as a
    // realm that changed since staging would leave it.
    await stageRunOverlayFile(
      dbAdapter,
      { runId: run.id, attempt: 1, grantedRealm: '' },
      'realm.json',
      new TextEncoder().encode('{}'),
      100,
    );
    let refused = await commit(own, token, RUN_COMMIT_CHECK_PATH);
    assert.strictEqual(refused.status, 403);
    assert.strictEqual(refused.json.errors[0].code, 'forbidden-path');
    assert.strictEqual(
      (await getAutomationRun(dbAdapter, run.id))?.commitStartedAt,
      null,
      'a refusal claims nothing either',
    );
    assert.strictEqual(
      (await commit(calendar, token, RUN_COMMIT_CHECK_PATH)).status,
      403,
      'a realm the run only reads answers no check',
    );
  });

  // A token that finishes the run's decided commit, as the worker mints it.
  function applyToken(run: { id: string } & Record<string, any>) {
    return mintRunCommitApplyToken({
      realmSecretSeed,
      run: run as any,
      realmURL: own.url,
      attempt: 1,
      writeRealms: [roster.url],
      realmServerURL: own.realmServerURL,
    });
  }

  test('a decided commit writes each realm, keeps a realm that can’t write yet, and lands once every realm has', async function (assert) {
    let { token, run } = await startRun();
    await stage(roster, token, 'people.txt', 'Ada\nGrace\n');
    await stage(own, token, 'reports/synced.txt', 'synced');
    assert.strictEqual(
      await decideRunCommit(dbAdapter, { runId: run.id, attempt: 1 }, [
        roster.url,
        own.url,
      ]),
      'decided',
    );
    assert.strictEqual(
      await decideRunCommit(dbAdapter, { runId: run.id, attempt: 1 }, [
        roster.url,
        own.url,
      ]),
      'not-running',
      'a commit is decided once',
    );
    assert.strictEqual(
      (await stage(own, token, 'late.txt', 'late')).status,
      401,
      'nothing stages once the commit is decided',
    );

    let ownFirst = await commit(own, token);
    assert.strictEqual(ownFirst.status, 409, 'the own realm lands last');
    assert.strictEqual(
      ownFirst.json.errors[0].code,
      'earlier-commit-unfinished',
    );

    // A file in the way of the automation's own realm, which its batch
    // refuses until the file goes.
    await own.write('reports', 'in the way');
    let rosterCommit = await commit(roster, token);
    assert.strictEqual(
      rosterCommit.status,
      200,
      JSON.stringify(rosterCommit.json),
    );
    let blocked = await commit(own, token);
    assert.strictEqual(blocked.status, 409, JSON.stringify(blocked.json));
    let row = await getAutomationRun(dbAdapter, run.id);
    assert.strictEqual(row?.committedAt, null, 'the run hasn’t landed');

    // The attempt ends; the decided commit and its files stay.
    assert.ok(
      await finishAutomationRun(dbAdapter, run.id, 1, {
        state: 'error',
        reason: 'commit-pending',
        message: 'waiting on the own realm',
      }),
    );
    assert.deepEqual(await overlayRows(run.id), [
      { granted_realm: '', path: 'reports/synced.txt' },
      { granted_realm: roster.url, path: 'people.txt' },
    ]);
    assert.strictEqual(
      (await commit(own, token)).status,
      401,
      'the run’s own token no longer admits a call',
    );

    await own.delete('reports');
    let finished = await commit(own, applyToken(run));
    assert.strictEqual(finished.status, 200, JSON.stringify(finished.json));
    let done = await getAutomationRun(dbAdapter, run.id);
    assert.ok(done?.committedAt, 'the run landed once every realm had');
    assert.strictEqual(done?.state, 'complete', 'and became complete');
    assert.deepEqual(await overlayRows(run.id), [], 'the overlay is gone');
    assert.deepEqual(await read(own, session(own), 'reports/synced.txt'), {
      status: 200,
      text: 'synced',
    });
  });

  test('an apply token reaches only the commit, and only a decided commit that hasn’t landed', async function (assert) {
    let { token, run } = await startRun();
    await stage(roster, token, 'people.txt', 'Ada\nGrace\n');
    let apply = applyToken(run);
    assert.strictEqual(
      (await commit(roster, apply)).status,
      401,
      'a commit nobody decided is refused',
    );
    await decideRunCommit(dbAdapter, { runId: run.id, attempt: 1 }, [
      roster.url,
      own.url,
    ]);
    assert.strictEqual(
      (await read(roster, apply, 'people.txt')).status,
      401,
      'a read is refused',
    );
    assert.strictEqual(
      (await commit(calendar, apply)).status,
      401,
      'a realm outside the commit is refused',
    );
    assert.strictEqual((await commit(roster, apply)).status, 200);
  });

  test('a later pass finishes a decided commit the attempt left', async function (assert) {
    let { token, run } = await startRun();
    await stage(roster, token, 'people.txt', 'Ada\nGrace\n');
    await stage(own, token, 'synced.txt', 'synced');
    await decideRunCommit(dbAdapter, { runId: run.id, attempt: 1 }, [
      roster.url,
      own.url,
    ]);
    assert.ok(
      await finishAutomationRun(dbAdapter, run.id, 1, {
        state: 'error',
        reason: 'commit-pending',
      }),
    );
    let warnings: string[] = [];
    let landed = await finishDecidedRunCommits({
      dbAdapter,
      virtualNetwork: createVirtualNetwork(),
      mintRunToken: buildMintRunToken(realmSecretSeed),
      log: {
        info: () => {},
        warn: (...args: any[]) => warnings.push(args.join(' ')),
        error: (...args: any[]) => warnings.push(args.join(' ')),
      },
      graceSeconds: 0,
    });
    assert.strictEqual(landed, 2, warnings.join('\n'));
    let done = await getAutomationRun(dbAdapter, run.id);
    assert.strictEqual(done?.state, 'complete');
    assert.deepEqual(await read(roster, session(roster), 'people.txt'), {
      status: 200,
      text: 'Ada\nGrace\n',
    });
    assert.deepEqual(await read(own, session(own), 'synced.txt'), {
      status: 200,
      text: 'synced',
    });
  });

  test('a realm deleted before its delete could leave a decided commit drops out when the commit is written', async function (assert) {
    let { token, run } = await startRun();
    let goneURL = new URL('/named-writes-gone/', roster.url).href;
    await stage(roster, token, 'people.txt', 'Ada\nGrace\n');
    await stage(own, token, 'synced.txt', 'synced');
    await decideRunCommit(dbAdapter, { runId: run.id, attempt: 1 }, [
      goneURL,
      roster.url,
      own.url,
    ]);
    assert.ok(
      await finishAutomationRun(dbAdapter, run.id, 1, {
        state: 'error',
        reason: 'commit-pending',
      }),
    );
    let warnings: string[] = [];
    let landed = await finishDecidedRunCommits({
      dbAdapter,
      virtualNetwork: createVirtualNetwork(),
      mintRunToken: buildMintRunToken(realmSecretSeed),
      log: {
        info: () => {},
        warn: (...args: any[]) => warnings.push(args.join(' ')),
        error: (...args: any[]) => warnings.push(args.join(' ')),
      },
      graceSeconds: 0,
    });
    assert.strictEqual(landed, 2, warnings.join('\n'));
    let done = await getAutomationRun(dbAdapter, run.id);
    assert.strictEqual(done?.state, 'complete');
    assert.deepEqual(
      await pendingDecidedRunCommits(dbAdapter, { runId: run.id, limit: 1 }),
      [],
      'nothing waits on the realm Boxel no longer serves',
    );
    assert.deepEqual(await read(roster, session(roster), 'people.txt'), {
      status: 200,
      text: 'Ada\nGrace\n',
    });
  });

  test('a realm the token doesn’t let the run write commits nothing', async function (assert) {
    let { token } = await startRun();
    let refused = await commit(calendar, token);
    assert.strictEqual(refused.status, 403);
  });

  // The `job` events the roster realm sends while `fn` runs: the realm each
  // is about, the writers it goes to, and the event as it reads when it is
  // sent.
  async function rosterJobEvents(fn: () => Promise<void>) {
    let sent: {
      realmURL: string;
      recipients: string[] | undefined;
      event: JobEventContent | undefined;
    }[] = [];
    let original = rosterAdapter.broadcastRealmEvent.bind(rosterAdapter);
    rosterAdapter.broadcastRealmEvent = (async (
      event,
      realmUrl,
      matrixClient,
      db,
      delivery,
    ) => {
      if (event.eventName !== 'job') {
        return await original(event, realmUrl, matrixClient, db, delivery);
      }
      let refreshed = await delivery?.refresh?.();
      sent.push({
        realmURL: realmUrl,
        recipients: delivery?.recipients ? [...delivery.recipients] : undefined,
        event: refreshed?.event as JobEventContent | undefined,
      });
    }) as RealmAdapter['broadcastRealmEvent'];
    try {
      await fn();
      // The realm reports a run's end without waiting on the report. Once
      // the first event arrives, the adapter stays in place a little longer,
      // so a second report of the same change is counted too.
      for (let i = 0; i < 50 && sent.length === 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    } finally {
      rosterAdapter.broadcastRealmEvent = original;
    }
    return sent;
  }

  test('a run the roster realm ends at its writes cap is reported to the automation’s realm', async function (assert) {
    let { token, run } = await startRun(1);
    assert.strictEqual(
      (await stage(roster, token, 'one.txt', '1')).status,
      204,
    );
    let sent = await rosterJobEvents(async () => {
      let over = await stage(roster, token, 'two.txt', '2');
      assert.strictEqual(over.status, 403, 'the second file passes the cap');
    });
    let ended = await getAutomationRun(dbAdapter, run.id);
    assert.strictEqual(ended?.state, 'error');
    assert.strictEqual(ended?.errorReason, HIT_A_CAP_REASON);
    assert.strictEqual(sent.length, 1, 'one event for the run’s end');
    assert.strictEqual(
      sent[0].realmURL,
      own.url,
      'about the automation’s realm',
    );
    assert.deepEqual(
      sent[0].recipients,
      [OWN_WRITER, OWNER].sort(),
      'to the direct writers of the automation’s realm',
    );
    assert.strictEqual(sent[0].event?.realmURL, own.url);
    assert.strictEqual(sent[0].event?.runId, run.id);
    assert.strictEqual(sent[0].event?.state, 'error');
  });

  test('a run the roster realm ends because its person is no longer a direct writer is reported to the automation’s realm', async function (assert) {
    let { token, run } = await startRun();
    await dbAdapter.execute(
      `UPDATE realm_user_permissions SET write = false
         WHERE realm_url = $1 AND username = $2`,
      { bind: [own.url, OWNER] },
    );
    let sent = await rosterJobEvents(async () => {
      let refused = await stage(roster, token, 'people.txt', 'Ada\nGrace\n');
      assert.strictEqual(refused.status, 403, 'the write is refused');
    });
    let ended = await getAutomationRun(dbAdapter, run.id);
    assert.strictEqual(ended?.state, 'error', 'the run ended');
    assert.strictEqual(ended?.errorReason, NOT_A_DIRECT_WRITER_REASON);
    assert.strictEqual(sent.length, 1, 'one event for the run’s end');
    assert.strictEqual(
      sent[0].realmURL,
      own.url,
      'about the automation’s realm',
    );
    assert.deepEqual(
      sent[0].recipients,
      [OWN_WRITER],
      'to the realm’s remaining direct writers',
    );
    assert.strictEqual(sent[0].event?.realmURL, own.url);
    assert.strictEqual(sent[0].event?.runId, run.id);
    assert.strictEqual(sent[0].event?.state, 'error');
  });
});
