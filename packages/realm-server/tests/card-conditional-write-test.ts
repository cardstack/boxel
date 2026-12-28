import QUnit from 'qunit';
const { module, test } = QUnit;
import type { Test, SuperTest } from 'supertest';
import { join, basename } from 'path';
import type { RealmHttpServer as Server } from '../server.ts';
import type { DirResult } from 'tmp';
import fsExtra from 'fs-extra';
const { existsSync, readFileSync } = fsExtra;
import type { Realm } from '@cardstack/runtime-common';
import {
  SKIP_INDEX_WAIT_HEADER,
  computeContentHash,
  rri,
} from '@cardstack/runtime-common';
import { LinkShapePolicy } from '@cardstack/runtime-common/link-shape-policy';
import {
  setupPermissionedRealmCached,
  setupMatrixRoom,
  closeServer,
  withRealmPath,
  type RealmRequest,
} from './helpers/index.ts';
import { resetCatalogRealms } from '../handlers/handle-fetch-catalog-realms.ts';
import type { PgAdapter } from '@cardstack/postgres';
import type { MatrixEvent } from '@cardstack/base/matrix-event';
import { APP_BOXEL_REALM_EVENT_TYPE } from '@cardstack/runtime-common/matrix-constants';
import {
  holdIndexingLane,
  waitForIncrementalIndexEvent,
} from './helpers/indexing.ts';

// A conditional write: `If-Match` on a card+json `PATCH` or `DELETE`, which
// lets a client say "only apply this if the card is still the one I saw" and
// be refused rather than silently overwrite a card that moved underneath it.
//
// The validator it names is the card's `ETag` — the one a `GET` of the card
// hands out, built from the index row. That is what an HTTP conditional
// request names, and the realm's read-your-own-writes contract is what makes
// it usable: a client is served its own writes, so the validator it holds
// describes what it last read.
module(basename(import.meta.filename), function () {
  module('conditional card writes', function (hooks) {
    let realmURL = new URL('http://127.0.0.1:4444/test/');
    let testRealm: Realm;
    let testRealmHttpServer: Server;
    let request: RealmRequest;
    // The realm-scoped `request` above prefixes the realm's path, which is
    // what the card URLs want and what `/_server-session` — a server route,
    // not a realm one — must not have.
    let serverRequest: SuperTest<Test>;
    let dir: DirResult;
    let dbAdapter: PgAdapter;

    function onRealmSetup(args: {
      testRealm: Realm;
      testRealmHttpServer: Server;
      request: SuperTest<Test>;
      dir: DirResult;
      dbAdapter: PgAdapter;
    }) {
      testRealm = args.testRealm;
      testRealmHttpServer = args.testRealmHttpServer;
      request = withRealmPath(args.request, realmURL);
      serverRequest = args.request;
      dir = args.dir;
      dbAdapter = args.dbAdapter;
    }

    function getRealmSetup() {
      return {
        testRealm,
        testRealmHttpServer,
        request,
        serverRequest,
        dir,
        dbAdapter,
      };
    }

    function cardFile(name: string) {
      return join(dir.name, 'realm_server_1', 'test', name);
    }

    function patchPersonBody(firstName: string) {
      return {
        data: {
          type: 'card',
          attributes: { firstName },
          meta: {
            adoptsFrom: { module: rri('./person.gts'), name: 'Person' },
          },
        },
      };
    }

    function patchFriendBody(firstName: string) {
      return {
        data: {
          type: 'card',
          attributes: { firstName },
          meta: {
            adoptsFrom: { module: rri('./friend.gts'), name: 'Friend' },
          },
        },
      };
    }

    // Both halves of an incremental index pass. The initiation event is
    // broadcast once per commit, as its first file changes and *before*
    // indexing runs, so it is the earliest signal that something was staged — a test asserting a write was refused
    // has to count it, or it only checks that the refusal failed to finish.
    function indexEvents(messages: MatrixEvent[], indexType: string) {
      return messages.filter(
        (m) =>
          m.type === APP_BOXEL_REALM_EVENT_TYPE &&
          m.content.eventName === 'index' &&
          m.content.indexType === indexType,
      );
    }

    hooks.afterEach(async function () {
      await closeServer(testRealmHttpServer);
      resetCatalogRealms();
    });

    module('public writable realm', function (hooks) {
      setupPermissionedRealmCached(hooks, {
        fixture: 'realistic',
        realmURL,
        permissions: {
          '*': ['read', 'write'],
          '@node-test_realm:localhost': ['read', 'realm-owner'],
        },
        onRealmSetup,
      });

      let { getMessagesSince } = setupMatrixRoom(hooks, getRealmSetup);

      test('a PATCH naming a validator the card has moved past is refused, and writes nothing', async function (assert) {
        let firstRead = await request
          .get('/person-1')
          .set('Accept', 'application/vnd.card+json');
        let staleEtag = firstRead.get('etag') ?? '';
        assert.ok(staleEtag, 'the read hands out a validator');

        let moved = await request
          .patch('/person-1')
          .send(patchPersonBody('Van Gogh'))
          .set('Accept', 'application/vnd.card+json');
        assert.strictEqual(
          moved.status,
          200,
          `the unconditional write succeeds: ${moved.text}`,
        );
        assert.notStrictEqual(
          moved.get('etag'),
          staleEtag,
          'and moves the card past the validator read above',
        );
        let bytesBefore = readFileSync(cardFile('person-1.json'), 'utf8');

        let response = await request
          .patch('/person-1')
          .send(patchPersonBody('Paper'))
          .set('Accept', 'application/vnd.card+json')
          .set('If-Match', staleEtag);

        assert.strictEqual(response.status, 412, 'HTTP 412 status');
        assert.strictEqual(
          readFileSync(cardFile('person-1.json'), 'utf8'),
          bytesBefore,
          'the stored file is untouched',
        );
        let after = await request
          .get('/person-1')
          .set('Accept', 'application/vnd.card+json');
        assert.strictEqual(
          after.body?.data?.attributes?.firstName,
          'Van Gogh',
          'and the card still reads as the write before it left it',
        );
      });

      test('a PATCH naming the validator the card still carries is applied', async function (assert) {
        let read = await request
          .get('/person-1')
          .set('Accept', 'application/vnd.card+json');
        let etag = read.get('etag') ?? '';
        assert.ok(etag, 'the read hands out a validator');

        let response = await request
          .patch('/person-1')
          .send(patchPersonBody('Van Gogh'))
          .set('Accept', 'application/vnd.card+json')
          .set('If-Match', etag);

        assert.strictEqual(
          response.status,
          200,
          `HTTP 200 status: ${response.text}`,
        );
        assert.strictEqual(
          response.body?.data?.attributes?.firstName,
          'Van Gogh',
          'and answers with the patched card, as an unconditional PATCH does',
        );
      });

      test('a PATCH asking only that the card be there is applied', async function (assert) {
        let response = await request
          .patch('/person-1')
          .send(patchPersonBody('Van Gogh'))
          .set('Accept', 'application/vnd.card+json')
          .set('If-Match', '*');

        assert.strictEqual(
          response.status,
          200,
          `HTTP 200 status: ${response.text}`,
        );
        assert.strictEqual(
          response.body?.data?.attributes?.firstName,
          'Van Gogh',
          'and the patch lands',
        );
      });

      test('a validator the realm never issued is refused whatever its spelling', async function (assert) {
        for (let ifMatch of [
          '"not-a-validator"',
          'W/"not-a-validator"',
          '"one", "two"',
        ]) {
          let response = await request
            .patch('/person-1')
            .send(patchPersonBody('Van Gogh'))
            .set('Accept', 'application/vnd.card+json')
            .set('If-Match', ifMatch);
          assert.strictEqual(
            response.status,
            412,
            `If-Match: ${ifMatch} is refused`,
          );
        }
      });

      test('an If-Match naming no validator is refused, not ignored', async function (assert) {
        // The dangerous shape is the empty one, because it is what a client
        // produces by interpolating an ETag it never read. Read as an absent
        // header it writes unconditionally, so the caller is told its
        // conditional write succeeded while the overwrite it asked to be
        // protected from is exactly what happened. The neighbouring test for a
        // write carrying no If-Match at all is what makes this a distinction
        // rather than a restatement: that one must still be 200.
        //
        // The comma spellings are here because RFC 9110 §5.6.1.2 has a
        // recipient ignore empty list elements, which makes them well-formed
        // lists of nothing rather than junk — so they have to land on this
        // answer for the same reason, not be rejected as malformed.
        //
        // These four are four *distinct* values on the wire, which is not the
        // same as four distinct spellings in the source. Leading and trailing
        // OWS is stripped twice over before the realm sees a header — once by
        // the HTTP parser and again by the `Headers` constructor — so a
        // whitespace-only value arrives as `''` and `' , '` arrives as `','`.
        // Writing those would pin two inputs while appearing to pin four. The
        // interior whitespace in `', ,'` survives, which is the case the
        // §5.6.1.2 reading is actually about.
        let bytesBefore = readFileSync(cardFile('person-1.json'), 'utf8');
        for (let ifMatch of ['', ',', ',,', ', ,']) {
          let response = await request
            .patch('/person-1')
            .send(patchPersonBody('Van Gogh'))
            .set('If-Match', ifMatch)
            .set('Accept', 'application/vnd.card+json');

          assert.strictEqual(
            response.status,
            412,
            `If-Match: ${JSON.stringify(ifMatch)} is refused: ${response.text}`,
          );
          assert.strictEqual(
            readFileSync(cardFile('person-1.json'), 'utf8'),
            bytesBefore,
            `and writes nothing for ${JSON.stringify(ifMatch)}`,
          );
        }
      });

      test('a DELETE whose If-Match names no validator is refused too', async function (assert) {
        // The removal path builds this precondition separately from the patch
        // path, so covering one says nothing about the other. It is also the
        // verb where reading an empty If-Match as an absent one is least
        // recoverable: a patch applied against a card that moved can be
        // patched again, and a card removed cannot be un-removed.
        let response = await request
          .delete('/person-1')
          .set('Accept', 'application/vnd.card+json')
          .set('If-Match', '');

        assert.strictEqual(
          response.status,
          412,
          `HTTP 412 status: ${response.text}`,
        );
        assert.true(
          existsSync(cardFile('person-1.json')),
          'and the card is still there',
        );
      });

      test('a validator the realm issued matches when the client echoes it as weak', async function (assert) {
        let read = await request
          .get('/person-1')
          .set('Accept', 'application/vnd.card+json');
        let etag = read.get('etag') ?? '';
        assert.ok(etag, 'the read hands out a validator');

        let response = await request
          .patch('/person-1')
          .send(patchPersonBody('Van Gogh'))
          .set('Accept', 'application/vnd.card+json')
          .set('If-Match', `W/${etag}`);

        assert.strictEqual(
          response.status,
          200,
          `the W/ prefix is ignored on both sides: ${response.text}`,
        );
      });

      test('a validator a write handed back is accepted by the next write', async function (assert) {
        // The validator a client doing consecutive conditional edits holds is
        // the one its own last write returned, not one from a read — and a
        // write response spells it in its own shape. Every other validator in
        // this file comes from a `GET`, so without this the gate's coverage of
        // that shape rests on reading the comparison rather than on a test.
        let written = await request
          .patch('/person-1')
          .send(patchPersonBody('Van Gogh'))
          .set('Accept', 'application/vnd.card+json');
        assert.strictEqual(
          written.status,
          200,
          `HTTP 200 status: ${written.text}`,
        );
        let echoEtag = written.get('etag') ?? '';
        assert.ok(echoEtag, 'the write hands back a validator');

        let response = await request
          .patch('/person-1')
          .send(patchPersonBody('Paper'))
          .set('Accept', 'application/vnd.card+json')
          .set('If-Match', echoEtag);

        assert.strictEqual(
          response.status,
          200,
          `the echo's own validator is accepted: ${response.text}`,
        );
        assert.strictEqual(
          response.body?.data?.attributes?.firstName,
          'Paper',
          'and the second edit lands',
        );
      });

      test('a refused write enqueues no indexing and broadcasts no event', async function (assert) {
        let read = await request
          .get('/person-1')
          .set('Accept', 'application/vnd.card+json');
        let staleEtag = read.get('etag') ?? '';
        let setupSince = Date.now();
        let moved = await request
          .patch('/person-1')
          .send(patchPersonBody('Van Gogh'))
          .set('Accept', 'application/vnd.card+json');
        assert.strictEqual(moved.status, 200, 'the card is moved past it');

        // Drain the setup write's own events before the window opens. A
        // write's index events are broadcast without await ordering, so the
        // `PATCH` above can return — having waited for its index job — while
        // its incremental event is still on its way. Opening the window
        // without flushing it first lets that event land inside the window and
        // be read as the refusal's, which names the same card.
        await waitForIncrementalIndexEvent(getMessagesSince, setupSince);

        let since = Date.now();
        let refused = await request
          .patch('/person-1')
          .send(patchPersonBody('Paper'))
          .set('Accept', 'application/vnd.card+json')
          .set('If-Match', staleEtag);
        assert.strictEqual(
          refused.status,
          412,
          'the conditional write is refused',
        );

        // The control is a write to a DIFFERENT card. Its event proves the
        // window is one an event can arrive in — without a control, "no
        // event" is equally satisfied by a listener that sees nothing at all.
        // Aiming it elsewhere is what makes the two outcomes distinguishable:
        // a control over the same card with the same body would be a no-op if
        // the refused write had landed, and the commit writes nothing and
        // queues nothing for a no-op, so the counts would agree either way.
        let accepted = await request
          .patch('/person-2')
          .send(patchPersonBody('Paper'))
          .set('Accept', 'application/vnd.card+json');
        assert.strictEqual(accepted.status, 200, 'the control write succeeds');
        await waitForIncrementalIndexEvent(getMessagesSince, since);

        let messages = await getMessagesSince(since);
        // Both halves are checked: the initiation event is broadcast once per
        // commit, as its first file changes and *before* indexing runs, so a
        // refusal that staged anything shows up there first.
        //
        // The assertion is about which card the window's events name, not how
        // many there are: the control's presence proves the window is one an
        // event can arrive in, and the refused card's absence is the claim.
        for (let indexType of ['incremental-index-initiation', 'incremental']) {
          let named = indexEvents(messages, indexType).map((event) => {
            let content = event.content as {
              invalidations?: string[];
              updatedFile?: string;
            };
            return [
              ...(content.invalidations ?? []),
              ...(content.updatedFile ? [content.updatedFile] : []),
            ].join(' ');
          });
          assert.true(
            named.some((urls) => urls.includes('person-2')),
            `the control's ${indexType} event arrived in the window`,
          );
          assert.false(
            named.some((urls) => urls.includes('person-1')),
            `no ${indexType} event in the window names the refused card`,
          );
        }
      });

      test('a DELETE naming a validator the card has moved past is refused, and removes nothing', async function (assert) {
        let read = await request
          .get('/person-1')
          .set('Accept', 'application/vnd.card+json');
        let staleEtag = read.get('etag') ?? '';
        let moved = await request
          .patch('/person-1')
          .send(patchPersonBody('Van Gogh'))
          .set('Accept', 'application/vnd.card+json');
        assert.strictEqual(moved.status, 200, 'the card is moved past it');

        let response = await request
          .delete('/person-1')
          .set('Accept', 'application/vnd.card+json')
          .set('If-Match', staleEtag);

        assert.strictEqual(response.status, 412, 'HTTP 412 status');
        assert.true(
          existsSync(cardFile('person-1.json')),
          'the card is still on disk',
        );
        let after = await request
          .get('/person-1')
          .set('Accept', 'application/vnd.card+json');
        assert.strictEqual(after.status, 200, 'and still serves');
      });

      test('a DELETE naming the validator the card still carries removes it', async function (assert) {
        let read = await request
          .get('/person-1')
          .set('Accept', 'application/vnd.card+json');
        let etag = read.get('etag') ?? '';
        assert.ok(etag, 'the read hands out a validator');

        let response = await request
          .delete('/person-1')
          .set('Accept', 'application/vnd.card+json')
          .set('If-Match', etag);

        assert.strictEqual(
          response.status,
          204,
          `HTTP 204 status: ${response.text}`,
        );
        assert.false(
          existsSync(cardFile('person-1.json')),
          'and the card is gone',
        );
      });

      test('a DELETE asking only that the card be there removes it', async function (assert) {
        let response = await request
          .delete('/person-1')
          .set('Accept', 'application/vnd.card+json')
          .set('If-Match', '*');

        assert.strictEqual(
          response.status,
          204,
          `HTTP 204 status: ${response.text}`,
        );
        assert.false(
          existsSync(cardFile('person-1.json')),
          'and the card is gone',
        );
      });

      test('asking only that a card be there says nothing about one that is not', async function (assert) {
        // `*` is a question about existence, which these handlers answer for
        // themselves — so it reaches the 404 an unconditional request would,
        // rather than a 412 that would say less.
        let unconditional = await request
          .delete('/no-such-card')
          .set('Accept', 'application/vnd.card+json');
        let conditional = await request
          .delete('/no-such-card')
          .set('Accept', 'application/vnd.card+json')
          .set('If-Match', '*');

        assert.strictEqual(
          conditional.status,
          unconditional.status,
          'the two answer alike',
        );
        assert.strictEqual(conditional.status, 404, 'with a 404');
      });

      test('a body the realm would refuse anyway is still answered by what is wrong with it', async function (assert) {
        let response = await request
          .patch('/person-1')
          .send({ data: 'not a card resource' })
          .set('Accept', 'application/vnd.card+json')
          .set('If-Match', '"not-a-validator"');

        assert.strictEqual(
          response.status,
          400,
          'the payload is reported before the precondition it would also fail',
        );
      });

      // A lane that will not settle, arranged the way one actually arises: a
      // job that is claimed and never completes. A bare unfulfilled row is not
      // that — the worker picks it up, and with empty args it fails, which
      // poisons the realm's next index job rather than leaving the lane stuck.
      // Holding a reservation with a far-future lock is the "a worker died
      // with a job claimed" case, and nothing runs it.
      // `jobType` is the point of the fixture rather than a detail of it: the
      // gate is scoped to the job types that can leave a row describing bytes
      // the realm no longer stores, so which kind of work occupies the lane is
      // what decides whether a conditional write may proceed. So is the file
      // the job names: only a pass indexing the card's own bytes can leave its
      // row behind them.
      function wedgeIndexingLane(jobType = 'incremental-index') {
        return holdIndexingLane(dbAdapter, realmURL.href, {
          jobType,
          workerId: 'conditional-write-test-worker',
          changedURLs: [new URL('person-1.json', realmURL).href],
        });
      }

      test('a conditional write the realm cannot decide is refused, not answered', async function (assert) {
        // The validator is built from the index, so a lane that will not
        // settle is exactly the state in which the row still describes the
        // pre-write card and a stale validator would match. Refusing is the
        // point of checking at all: answering would turn the congestion this
        // guards against into a silent accept.
        let read = await request
          .get('/person-1')
          .set('Accept', 'application/vnd.card+json');
        let etag = read.get('etag') ?? '';
        assert.ok(etag, 'the read hands out a validator');
        let bytesBefore = readFileSync(cardFile('person-1.json'), 'utf8');

        let unwedge = await wedgeIndexingLane();
        try {
          let response = await request
            .patch('/person-1')
            .send(patchPersonBody('Van Gogh'))
            .set('Accept', 'application/vnd.card+json')
            .set(SKIP_INDEX_WAIT_HEADER, 'true')
            .set('If-Match', etag);

          // Not a 412: the caller's validator may well be current, and the
          // realm is saying it cannot tell — its own fault to report, and one
          // that repeating the request fixes.
          assert.strictEqual(
            response.status,
            503,
            `HTTP 503 status: ${response.text}`,
          );
          assert.strictEqual(
            readFileSync(cardFile('person-1.json'), 'utf8'),
            bytesBefore,
            'and the stored file is untouched',
          );
        } finally {
          await unwedge();
        }

        // The control: the same request, unchanged, against an unwedged lane.
        // Without it a 503 from any other cause would read as this one's, and
        // the test would pass on a realm that refuses conditional writes for
        // reasons that have nothing to do with the wedge.
        let afterUnwedge = await request
          .patch('/person-1')
          .send(patchPersonBody('Van Gogh'))
          .set('Accept', 'application/vnd.card+json')
          .set(SKIP_INDEX_WAIT_HEADER, 'true')
          .set('If-Match', etag);
        assert.strictEqual(
          afterUnwedge.status,
          200,
          `the same write succeeds once the lane clears: ${afterUnwedge.text}`,
        );
      });

      test('an If-Match naming no validator is refused even when the lane will not settle', async function (assert) {
        // This is what makes the placement of that refusal a claim rather than
        // a comment. It sits ahead of the lane query deliberately: the answer
        // is decided by the request alone, so letting it reach a check that
        // can fail closed would let an unsatisfiable precondition come back as
        // a 503 — "retry this", for a request no retry can fix.
        //
        // Every other spelling-of-nothing test runs against a settled lane, so
        // it reaches the ordinary comparison and is refused there whatever the
        // order. Only a wedged lane tells the two placements apart: 412 with
        // the guard where it is, 503 with it moved below the query. Without
        // this case, moving that block reddens nothing.
        //
        // No skip-index-wait here, and it must stay that way: the point is
        // that this answer does not depend on indexing, so the request must
        // not be the one that opts out of waiting for it.
        let bytesBefore = readFileSync(cardFile('person-1.json'), 'utf8');
        let unwedge = await wedgeIndexingLane();
        try {
          let response = await request
            .patch('/person-1')
            .send(patchPersonBody('Van Gogh'))
            .set('Accept', 'application/vnd.card+json')
            .set('If-Match', ',');

          assert.strictEqual(
            response.status,
            412,
            `refused on the request, not deferred to the lane: ${response.text}`,
          );
          assert.strictEqual(
            readFileSync(cardFile('person-1.json'), 'utf8'),
            bytesBefore,
            'and writes nothing',
          );
        } finally {
          await unwedge();
        }
      });

      test('indexing that cannot invalidate a validator does not refuse the write', async function (assert) {
        // The narrowing this gate applies has a cost if it is wrong in either
        // direction, and only this test fails if it is deleted. A from-scratch
        // pass re-derives rows from files nobody changed: it moves
        // `indexed_at` without moving content, so it cannot leave a row
        // describing bytes the realm no longer stores, and a validator built
        // from that row cannot be stale in the way this gate exists to catch.
        //
        // Asking whether the lane is occupied at all would be fail-closed and
        // wrong in practice rather than merely conservative. One from-scratch
        // job lands in every realm's lane after any deploy that moves the UI
        // checksum, so every conditional write on the fleet would 503 for the
        // length of a reindex — a scheduled outage for the exact feature this
        // adds.
        //
        // Its sibling above is the discriminator: the same wedge, the same
        // request, differing only in which job holds the lane, and that one
        // must still be 503. If the two ever agree, one of them is wrong.
        //
        // Both carry `x-boxel-skip-index-wait`, and this half cannot do
        // without it. A wedge occupies the realm's index concurrency group, so
        // while it is held no index job for this realm can be claimed —
        // including the one this very write enqueues. A write that is allowed
        // through therefore cannot finish indexing until the wedge lifts, and
        // a response that waited for its own indexing would hang rather than
        // answer. That is a property of the fixture, not of the gate: the
        // refusing sibling never reaches indexing precisely because it is
        // refused, which is why only this half feels it. The header makes the
        // write answer from its serialized echo, so what is measured is
        // whether the gate let it proceed rather than whether the wedge also
        // blocks the work behind it.
        let read = await request
          .get('/person-1')
          .set('Accept', 'application/vnd.card+json');
        let etag = read.get('etag') ?? '';
        assert.ok(etag, 'the read hands out a validator');

        let unwedge = await wedgeIndexingLane('from-scratch-index');
        try {
          let response = await request
            .patch('/person-1')
            .send(patchPersonBody('Van Gogh'))
            .set('Accept', 'application/vnd.card+json')
            .set(SKIP_INDEX_WAIT_HEADER, 'true')
            .set('If-Match', etag);

          assert.strictEqual(
            response.status,
            200,
            `a from-scratch job in the lane does not refuse the write: ${response.text}`,
          );
          assert.strictEqual(
            response.body?.data?.attributes?.firstName,
            'Van Gogh',
            'and the patch lands',
          );
        } finally {
          await unwedge();
        }
      });

      test('a write carrying no If-Match is unaffected by any of this', async function (assert) {
        let response = await request
          .patch('/person-1')
          .send(patchPersonBody('Van Gogh'))
          .set('Accept', 'application/vnd.card+json');

        assert.strictEqual(
          response.status,
          200,
          `HTTP 200 status: ${response.text}`,
        );
        let removal = await request
          .delete('/person-1')
          .set('Accept', 'application/vnd.card+json');
        assert.strictEqual(removal.status, 204, 'and so is the removal');
      });

      // The same request on the source routes: a card+source or octet-stream
      // `POST`, or a card+source `DELETE`, of a file's bytes. Their validator
      // is the `ETag` a source read hands out, which describes the bytes
      // rather than an index row, or the file's version, the bare content
      // hash the `/mcp` file tools read and send back.
      module('source writes', function () {
        const SOURCE = 'application/vnd.card+source';

        async function writeText(path: string, text: string, ifMatch?: string) {
          let post = request.post(path).set('Accept', SOURCE);
          if (ifMatch !== undefined) {
            post = post.set('If-Match', ifMatch);
          }
          return await post.send(text);
        }

        async function sourceEtag(path: string) {
          let read = await request.get(path).set('Accept', SOURCE);
          let etag = read.get('etag') ?? '';
          if (!etag) {
            throw new Error(`a source read of ${path} handed out no ETag`);
          }
          return etag;
        }

        test('of two writers holding one validator, only the first write lands', async function (assert) {
          let created = await writeText('/notes/race.md', 'first draft\n');
          assert.strictEqual(created.status, 204, 'the file is created');
          let etag = await sourceEtag('/notes/race.md');

          let first = await writeText('/notes/race.md', 'from A\n', etag);
          assert.strictEqual(
            first.status,
            204,
            `the first writer's write lands: ${first.text}`,
          );
          let second = await writeText('/notes/race.md', 'from B\n', etag);
          assert.strictEqual(
            second.status,
            412,
            `the second writer is refused: ${second.text}`,
          );
          assert.strictEqual(
            readFileSync(cardFile('notes/race.md'), 'utf8'),
            'from A\n',
            "the file holds the first writer's bytes",
          );
        });

        test('the validator a write hands back is accepted by the next write, until another writer moves the file', async function (assert) {
          let first = await writeText('/notes/chain.md', 'one\n');
          let second = await writeText(
            '/notes/chain.md',
            'two\n',
            first.get('etag') ?? '',
          );
          assert.strictEqual(
            second.status,
            204,
            `a write naming the previous write's validator lands: ${second.text}`,
          );
          await writeText('/notes/chain.md', 'from elsewhere\n');
          let third = await writeText(
            '/notes/chain.md',
            'three\n',
            second.get('etag') ?? '',
          );
          assert.strictEqual(
            third.status,
            412,
            `and is refused once the file has moved: ${third.text}`,
          );
          assert.strictEqual(
            readFileSync(cardFile('notes/chain.md'), 'utf8'),
            'from elsewhere\n',
            "the other writer's bytes are kept",
          );
        });

        test('a DELETE naming a validator the file has moved past removes nothing', async function (assert) {
          await writeText('/notes/doomed.md', 'as read\n');
          let staleEtag = await sourceEtag('/notes/doomed.md');
          let moved = await writeText('/notes/doomed.md', 'as moved\n');
          assert.strictEqual(moved.status, 204, 'another writer moves it');

          let refused = await request
            .delete('/notes/doomed.md')
            .set('Accept', SOURCE)
            .set('If-Match', staleEtag);
          assert.strictEqual(
            refused.status,
            412,
            `the stale removal is refused: ${refused.text}`,
          );
          assert.strictEqual(
            readFileSync(cardFile('notes/doomed.md'), 'utf8'),
            'as moved\n',
            'and the file is still there as the other writer left it',
          );

          let removed = await request
            .delete('/notes/doomed.md')
            .set('Accept', SOURCE)
            .set('If-Match', await sourceEtag('/notes/doomed.md'));
          assert.strictEqual(
            removed.status,
            204,
            `a removal naming the current validator lands: ${removed.text}`,
          );
          assert.false(
            existsSync(cardFile('notes/doomed.md')),
            'and removes the file',
          );
        });

        test("a binary write naming a validator the file has moved past is refused, as the file's own read hands it out", async function (assert) {
          let upload = (bytes: number[], ifMatch?: string) => {
            let post = request
              .post('/pictures/pixel.png')
              .set('Content-Type', 'application/octet-stream');
            if (ifMatch !== undefined) {
              post = post.set('If-Match', ifMatch);
            }
            return post.send(Buffer.from(bytes));
          };
          // The image read rather than the source read: it carries the
          // validator a browser holds for the file.
          let imageEtag = async () =>
            (
              await request.get('/pictures/pixel.png').set('Accept', 'image/*')
            ).get('etag') ?? '';

          assert.strictEqual((await upload([1, 2, 3])).status, 204);
          let staleEtag = await imageEtag();
          assert.ok(staleEtag, 'the read hands out a validator');
          assert.strictEqual((await upload([4, 5, 6])).status, 204);

          let refused = await upload([7, 8, 9], staleEtag);
          assert.strictEqual(
            refused.status,
            412,
            `the stale write is refused: ${refused.text}`,
          );
          assert.deepEqual(
            [...readFileSync(cardFile('pictures/pixel.png'))],
            [4, 5, 6],
            'and the bytes are unchanged',
          );
          let applied = await upload([7, 8, 9], await imageEtag());
          assert.strictEqual(
            applied.status,
            204,
            `a write naming the current validator lands: ${applied.text}`,
          );
        });

        test("a write naming the file's version is checked against it", async function (assert) {
          await writeText('/notes/versioned.md', 'v1\n');
          let stale = computeContentHash('v1\n');
          await writeText('/notes/versioned.md', 'v2\n');

          let refused = await writeText('/notes/versioned.md', 'v3\n', stale);
          assert.strictEqual(
            refused.status,
            412,
            `a version the file moved past is refused: ${refused.text}`,
          );
          let applied = await writeText(
            '/notes/versioned.md',
            'v3\n',
            computeContentHash('v2\n'),
          );
          assert.strictEqual(
            applied.status,
            204,
            `the version the file holds is accepted: ${applied.text}`,
          );
          assert.strictEqual(
            readFileSync(cardFile('notes/versioned.md'), 'utf8'),
            'v3\n',
          );
        });

        test('an If-Match naming no validator, or asking for a file that is not there, writes nothing', async function (assert) {
          await writeText('/notes/kept.md', 'kept\n');
          for (let ifMatch of ['', ',']) {
            let response = await writeText('/notes/kept.md', 'lost\n', ifMatch);
            assert.strictEqual(
              response.status,
              412,
              `If-Match: ${JSON.stringify(ifMatch)} is refused`,
            );
          }
          assert.strictEqual(
            readFileSync(cardFile('notes/kept.md'), 'utf8'),
            'kept\n',
          );

          // A source `POST` creates a missing file, so `*` — "only if it is
          // there" — is what keeps one from being created.
          let missing = await writeText('/notes/absent.md', 'new\n', '*');
          assert.strictEqual(missing.status, 412, '`*` on a missing file');
          assert.false(
            existsSync(cardFile('notes/absent.md')),
            'creates nothing',
          );
          let present = await writeText('/notes/kept.md', 'replaced\n', '*');
          assert.strictEqual(
            present.status,
            204,
            '`*` on a file that is there',
          );
        });

        test('a DELETE with If-Match: * removes a file that is there, and answers a missing one 404', async function (assert) {
          await writeText('/notes/starred.md', 'here\n');
          let removed = await request
            .delete('/notes/starred.md')
            .set('Accept', SOURCE)
            .set('If-Match', '*');
          assert.strictEqual(
            removed.status,
            204,
            `\`*\` on a file that is there: ${removed.text}`,
          );
          assert.false(existsSync(cardFile('notes/starred.md')));

          // The same DELETE without If-Match answers 404, so the precondition
          // is not evaluated (RFC 9110 §13.2.1).
          let missing = await request
            .delete('/notes/starred.md')
            .set('Accept', SOURCE)
            .set('If-Match', '*');
          assert.strictEqual(missing.status, 404, '`*` on a missing file');
        });
      });
    });

    // A card read picks its link shape per request, and the shapes take
    // different variants of one validator so a client holding either is never
    // 304'd to the other. That distinction is about representations; a
    // conditional write asks about the card, so a client that read it under
    // the narrower shape must not be refused for it.
    module('a realm serving the narrower read shape', function (hooks) {
      setupPermissionedRealmCached(hooks, {
        fixture: 'realistic',
        realmURL,
        permissions: {
          '*': ['read', 'write'],
          '@node-test_realm:localhost': ['read', 'realm-owner'],
        },
        linkShapePolicy: LinkShapePolicy.pinned('links-only'),
        onRealmSetup,
      });

      test('a validator issued by a links-only read still names the card', async function (assert) {
        let read = await request
          .get('/hassan')
          .set('Accept', 'application/vnd.card+json');
        assert.strictEqual(read.status, 200, `HTTP 200 status: ${read.text}`);
        assert.strictEqual(
          (read.body?.included ?? []).length,
          0,
          'the read answered the link without side-loading its target',
        );
        let etag = read.get('etag') ?? '';
        assert.ok(etag, 'and handed out a validator');

        let response = await request
          .patch('/hassan')
          .send(patchFriendBody('Hassan'))
          .set('Accept', 'application/vnd.card+json')
          .set('If-Match', etag);

        assert.strictEqual(
          response.status,
          200,
          `the write is not refused over the shape it was read in: ${response.text}`,
        );
      });
    });
  });
});
