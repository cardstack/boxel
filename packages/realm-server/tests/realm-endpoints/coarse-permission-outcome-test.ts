import { randomUUID } from 'crypto';
import QUnit from 'qunit';
const { module, test } = QUnit;
import type { Test, SuperTest, Response } from 'supertest';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { basename, join } from 'path';
import type { PgAdapter } from '@cardstack/postgres';
import type { Realm } from '@cardstack/runtime-common';
import {
  SupportedMimeType,
  archiveRealm,
  baseCardRef,
  unarchiveRealm,
} from '@cardstack/runtime-common';
import { MatrixClient } from '@cardstack/runtime-common/matrix-client';
import { Router, routeFlagsOf } from '@cardstack/runtime-common/router';
import { INDEXING_ERRORS } from '@cardstack/runtime-common/realm-procedures/procedures/indexing-errors';
import { CHECK_CAPABILITIES } from '@cardstack/runtime-common/realm-procedures/procedures/check-capabilities';
import { ATOMIC_WRITE } from '@cardstack/runtime-common/realm-procedures/procedures/atomic-write';
import { LINT } from '@cardstack/runtime-common/realm-procedures/procedures/lint';
import { SESSION_CREATE } from '@cardstack/runtime-common/realm-procedures/procedures/create-session';
import { SIGN_CAPTURE_URLS } from '@cardstack/runtime-common/realm-procedures/procedures/sign-capture-urls';
import {
  READ_PERMISSIONS,
  UPDATE_PERMISSIONS,
} from '@cardstack/runtime-common/realm-procedures/procedures/realm-permissions';
import {
  WRITE_BINARY,
  WRITE_SOURCE,
} from '@cardstack/runtime-common/realm-procedures/procedures/source-write';
import {
  DELETE_CARD,
  DELETE_FILE,
} from '@cardstack/runtime-common/realm-procedures/procedures/delete';
import {
  RUN_OPERATIONS_READ,
  RUN_OPERATIONS_WRITE,
} from '@cardstack/runtime-common/realm-procedures/procedures/run-operations';
import {
  setupPermissionedRealmCached,
  createJWT,
  realmServerTestMatrix,
  realmSecretSeed,
} from '../helpers/index.ts';
import { ANONYMOUS_BYTES_READ } from '@cardstack/runtime-common/anonymous-admission';
import {
  headFile,
  readFile,
  readFileFor,
} from '@cardstack/runtime-common/realm-procedures/procedures/read-file';

// The realm ACL's decision is recorded on the request and answered after
// routing, so every route — those that consume the recorded outcome and those
// that do not — must refuse a declined caller with the same status and body
// the ACL's refusal carries, before the route does any work of its own.

const MISSING_AUTH = 'Missing Authorization header';
const INSUFFICIENT = 'Insufficient permissions to perform this action';
// The automation routes an Automation card's view, its editor and the realm
// config read. Each tells a caller who isn't a direct writer so, rather than
// refusing them.
const AUTOMATION_ROUTES = [
  '/_automation-status',
  '/_automations',
  '/_automations-reading',
  '/_automation-runs',
  '/_automation-webhooks',
];
// The route that serves one of an automation's runs as a read-only card,
// which tells a caller who isn't a direct writer that no such card exists.
const AUTOMATION_RUN_CARD_ROUTE = '/_automation-runs/[^/]+';

// Each route by the family and method that selects it, with a body that would
// be answered as a 4xx of the route's own if the route were reached — so a
// refusal that arrives after the route's own work shows up as that 4xx rather
// than as the ACL's answer.
interface Probe {
  label: string;
  // Whether the route this probe lands on consumes the ACL's outcome.
  consumes: boolean;
  send: (request: SuperTest<Test>) => Test;
}

const readProbes: Probe[] = [
  // Routes that do not consume the ACL's outcome.
  {
    label: 'GET /_mtimes',
    consumes: false,
    send: (r) => r.get('/_mtimes').set('Accept', SupportedMimeType.Mtimes),
  },
  {
    label: 'GET /_capture/',
    consumes: false,
    send: (r) => r.get('/_capture/person-1').set('Accept', 'image/png'),
  },
  {
    label: 'GET a directory listing',
    consumes: false,
    send: (r) => r.get('/').set('Accept', SupportedMimeType.DirectoryListing),
  },
  // Routes that consume it.
  {
    label: 'GET /_info',
    consumes: true,
    send: (r) => r.get('/_info').set('Accept', SupportedMimeType.RealmInfo),
  },
  {
    label: 'QUERY /_search',
    consumes: true,
    send: (r) =>
      r
        .post('/_search')
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Accept', SupportedMimeType.CardJson)
        .send('not json'),
  },
  {
    label: 'GET card+json',
    consumes: true,
    send: (r) => r.get('/person-1').set('Accept', SupportedMimeType.CardJson),
  },
  {
    label: 'GET card+json of a .json path',
    consumes: true,
    send: (r) =>
      r.get('/person-1.json').set('Accept', SupportedMimeType.CardJson),
  },
  // The card+source read and the raw file serve consume it for any path that
  // names a file: module source, a data file's or a card's document's bytes
  // are what a grant can reach.
  {
    label: 'GET card+source',
    consumes: true,
    send: (r) =>
      r.get('/person.gts').set('Accept', SupportedMimeType.CardSource),
  },
  {
    label: 'GET card+source of a data file',
    consumes: true,
    send: (r) =>
      r.get('/sample.md').set('Accept', SupportedMimeType.CardSource),
  },
  {
    label: "GET card+source of a card's document",
    consumes: true,
    send: (r) =>
      r.get('/person-1.json').set('Accept', SupportedMimeType.CardSource),
  },
  // A hash this realm never interned, so the serve's own answer is a 404.
  {
    label: 'GET a hashed scoped stylesheet',
    consumes: true,
    send: (r) =>
      r.get(`/_scoped-css/person.gts.md5-${'0'.repeat(32)}.glimmer-scoped.css`),
  },
  {
    label: 'GET raw file',
    consumes: true,
    send: (r) => r.get('/sample.md'),
  },
  {
    label: 'GET transpiled module',
    consumes: true,
    send: (r) => r.get('/person'),
  },
  {
    label: 'QUERY /_operations',
    consumes: true,
    send: (r) =>
      r
        .post('/_operations')
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Accept', SupportedMimeType.BoxelOperations)
        .set('Content-Type', SupportedMimeType.BoxelOperations)
        .send('not json'),
  },
  // A read probe although it is a `POST`: the capability check writes nothing,
  // so the realm asks the read question of it rather than the one the method
  // would otherwise choose.
  {
    label: 'POST /_capabilities',
    consumes: true,
    send: (r) =>
      r
        .post('/_capabilities')
        .set('Accept', SupportedMimeType.JSON)
        .set('Content-Type', SupportedMimeType.JSON)
        .send('not json'),
  },
];

const writeProbes: Probe[] = [
  // Routes that do not consume the ACL's outcome.
  {
    label: 'POST /_reindex',
    consumes: false,
    send: (r) =>
      r
        .post('/_reindex')
        .set('Accept', SupportedMimeType.JSON)
        .send('not json'),
  },
  // Routes that consume it. The verbatim writes judge each write as the
  // operation it amounts to on its path.
  {
    label: 'POST /_atomic',
    consumes: true,
    send: (r) =>
      r.post('/_atomic').set('Accept', SupportedMimeType.JSONAPI).send('{}'),
  },
  {
    label: 'POST into the reserved _capture/ subtree',
    consumes: true,
    send: (r) =>
      r
        .post('/_capture/foo.gts')
        .set('Accept', SupportedMimeType.CardSource)
        .send('export const x = 1;'),
  },
  {
    label: 'POST card+source',
    consumes: true,
    send: (r) =>
      r
        .post('/new-file.gts')
        .set('Accept', SupportedMimeType.CardSource)
        .send('export const x = 1;'),
  },
  {
    label: 'POST octet-stream',
    consumes: true,
    send: (r) =>
      r
        .post('/new-file.bin')
        .set('Content-Type', SupportedMimeType.OctetStream)
        .send(Buffer.from([1, 2, 3])),
  },
  {
    label: 'DELETE card+source',
    consumes: true,
    send: (r) =>
      r.delete('/person.gts').set('Accept', SupportedMimeType.CardSource),
  },
  {
    label: 'POST card+json',
    consumes: true,
    send: (r) =>
      r.post('/').set('Accept', SupportedMimeType.CardJson).send('not json'),
  },
  {
    label: 'PATCH card+json',
    consumes: true,
    send: (r) =>
      r
        .patch('/person-1')
        .set('Accept', SupportedMimeType.CardJson)
        .send('not json'),
  },
  {
    label: 'DELETE card+json',
    consumes: true,
    send: (r) =>
      r.delete('/person-1').set('Accept', SupportedMimeType.CardJson),
  },
  {
    label: 'POST /_operations',
    consumes: true,
    send: (r) =>
      r
        .post('/_operations')
        .set('Accept', SupportedMimeType.BoxelOperations)
        .set('Content-Type', SupportedMimeType.BoxelOperations)
        .send('not json'),
  },
];

// A well-formed request for each route that consumes the ACL's outcome, so a
// caller it admits reaches the operation the route resolves. The card+json
// `HEAD` is not among them: the ACL lets every `HEAD` through, and the route
// asks the read question itself.
interface GatedProbe {
  route: string;
  send: (request: SuperTest<Test>, realmURL: string) => Test;
}

function operationsBatch(realmURL: string, name: string) {
  return JSON.stringify({
    'boxel:operations': [
      { op: 'invoke', 'boxel:name': name, href: `${realmURL}person-1` },
    ],
  });
}

// A verbatim write of a stored card's document, as the card+source routes
// and `/_atomic` send one.
function personDocument(realmURL: string) {
  return JSON.stringify({
    data: {
      type: 'card',
      attributes: { firstName: 'Mango' },
      meta: { adoptsFrom: { module: `${realmURL}person`, name: 'Person' } },
    },
  });
}

const gatedProbes: GatedProbe[] = [
  {
    route: `POST ${SupportedMimeType.CardSource}`,
    send: (r, realmURL) =>
      r
        .post('/person-1.json')
        .set('Accept', SupportedMimeType.CardSource)
        .send(personDocument(realmURL)),
  },
  {
    route: `POST ${SupportedMimeType.OctetStream}`,
    send: (r) =>
      r
        .post('/sample.md')
        .set('Accept', SupportedMimeType.OctetStream)
        .set('Content-Type', SupportedMimeType.OctetStream)
        .send(Buffer.from('# Changed')),
  },
  {
    route: `DELETE ${SupportedMimeType.CardSource}`,
    send: (r) =>
      r.delete('/person-1.json').set('Accept', SupportedMimeType.CardSource),
  },
  {
    route: `POST ${SupportedMimeType.JSONAPI}`,
    send: (r, realmURL) =>
      r
        .post('/_atomic')
        .set('Accept', SupportedMimeType.JSONAPI)
        .send(
          JSON.stringify({
            'atomic:operations': [
              {
                op: 'update',
                href: './person-1.json',
                data: JSON.parse(personDocument(realmURL)).data,
              },
            ],
          }),
        ),
  },
  {
    route: `GET ${SupportedMimeType.CardJson}`,
    send: (r) => r.get('/person-1').set('Accept', SupportedMimeType.CardJson),
  },
  {
    route: `POST ${SupportedMimeType.CardJson}`,
    send: (r, realmURL) =>
      r
        .post('/')
        .set('Accept', SupportedMimeType.CardJson)
        .send(
          JSON.stringify({
            data: {
              type: 'card',
              attributes: { firstName: 'Mango' },
              meta: {
                adoptsFrom: { module: `${realmURL}person`, name: 'Person' },
              },
            },
          }),
        ),
  },
  {
    route: `PATCH ${SupportedMimeType.CardJson}`,
    send: (r, realmURL) =>
      r
        .patch('/person-1')
        .set('Accept', SupportedMimeType.CardJson)
        .send(
          JSON.stringify({
            data: {
              type: 'card',
              attributes: { firstName: 'Mango' },
              meta: {
                adoptsFrom: { module: `${realmURL}person`, name: 'Person' },
              },
            },
          }),
        ),
  },
  {
    route: `DELETE ${SupportedMimeType.CardJson}`,
    send: (r) =>
      r.delete('/person-1').set('Accept', SupportedMimeType.CardJson),
  },
  ...[SupportedMimeType.BoxelOperations, SupportedMimeType.JSONAPI].flatMap(
    (accept) => [
      {
        route: `QUERY ${accept}`,
        send: (r: SuperTest<Test>, realmURL: string) =>
          r
            .post('/_operations')
            .set('X-HTTP-Method-Override', 'QUERY')
            .set('Accept', accept)
            .set('Content-Type', SupportedMimeType.BoxelOperations)
            .send(operationsBatch(realmURL, 'read')),
      },
      {
        route: `POST ${accept}`,
        send: (r: SuperTest<Test>, realmURL: string) =>
          r
            .post('/_operations')
            .set('Accept', accept)
            .set('Content-Type', SupportedMimeType.BoxelOperations)
            .send(operationsBatch(realmURL, 'delete')),
      },
    ],
  ),
];

// The realm's operational endpoints, each by the method, path and media type
// its own route is registered under. A request for one of these paths whose
// `Accept` names another route is handed to that route, so the media type the
// endpoint's route is registered under, carried as the request's
// `Content-Type`, must change nothing about the credentials it needs.
const operationalEndpoints: {
  method: 'GET' | 'POST';
  path: string;
  mimeType: SupportedMimeType;
}[] = [
  { method: 'POST', path: '/_session', mimeType: SupportedMimeType.Session },
  {
    method: 'GET',
    path: '/_readiness-check',
    mimeType: SupportedMimeType.RealmInfo,
  },
];

function assertRefusal(
  assert: Assert,
  response: Response,
  expected: { status: 401 | 403; body: string },
  label: string,
) {
  assert.strictEqual(response.status, expected.status, `${label}: status`);
  assert.strictEqual(response.text, expected.body, `${label}: body`);
}

module(`realm-endpoints/${basename(import.meta.filename)}`, function () {
  module('on a private realm', function (hooks) {
    let testRealm: Realm;
    let testRealmPath: string;
    let request: SuperTest<Test>;
    let dbAdapter: PgAdapter;

    setupPermissionedRealmCached(hooks, {
      fixture: 'simple',
      permissions: {
        '@owner:localhost': ['read', 'write', 'realm-owner'],
        '@writer:localhost': ['read', 'write'],
        '@reader:localhost': ['read'],
        '@node-test_realm:localhost': ['read', 'realm-owner'],
      },
      onRealmSetup(args) {
        testRealm = args.testRealm;
        testRealmPath = args.testRealmPath;
        request = args.request;
        dbAdapter = args.dbAdapter;
      },
    });

    function readerAuth() {
      return `Bearer ${createJWT(testRealm, '@reader:localhost', ['read'])}`;
    }

    test('an anonymous caller is refused with 401 on every route, before the route runs', async function (assert) {
      for (let probe of [...readProbes, ...writeProbes]) {
        let response = await probe.send(request);
        assertRefusal(
          assert,
          response,
          { status: 401, body: MISSING_AUTH },
          probe.label,
        );
        assert.strictEqual(
          response.get('X-Boxel-Realm-Url'),
          testRealm.url,
          `${probe.label}: carries the realm URL header`,
        );
      }
    });

    test('a reader is refused with 403 on every write route, before the route runs', async function (assert) {
      for (let probe of writeProbes) {
        assertRefusal(
          assert,
          await probe.send(request).set('Authorization', readerAuth()),
          { status: 403, body: INSUFFICIENT },
          probe.label,
        );
      }
    });

    test("a reader is refused with 403 on the administrators' permissions route", async function (assert) {
      assertRefusal(
        assert,
        await request
          .get('/_permissions')
          .set('Accept', SupportedMimeType.Permissions)
          .set('Authorization', readerAuth()),
        { status: 403, body: INSUFFICIENT },
        'GET /_permissions',
      );
      assertRefusal(
        assert,
        await request
          .patch('/_permissions')
          .set('Accept', SupportedMimeType.Permissions)
          .set('Authorization', readerAuth())
          .send('not json'),
        { status: 403, body: INSUFFICIENT },
        'PATCH /_permissions',
      );
    });

    test('a reader the ACL allows still reaches the routes it may read', async function (assert) {
      let card = await request
        .get('/person-1')
        .set('Accept', SupportedMimeType.CardJson)
        .set('Authorization', readerAuth());
      assert.strictEqual(card.status, 200, 'card+json read is served');
      let raw = await request
        .get('/sample.md')
        .set('Authorization', readerAuth());
      assert.strictEqual(raw.status, 200, 'raw file is served');
    });

    test('a caller the ACL refused on an archived realm gets the refusal, not the seal', async function (assert) {
      await archiveRealm(dbAdapter, new URL(testRealm.url));
      for (let probe of [...readProbes, ...writeProbes]) {
        let response = await probe.send(request);
        assertRefusal(
          assert,
          response,
          { status: 401, body: MISSING_AUTH },
          `archived: ${probe.label}`,
        );
        assert.notOk(
          response.get('X-Boxel-Realm-Archived'),
          `archived: ${probe.label}: carries no archived marker`,
        );
      }
      for (let probe of writeProbes) {
        let response = await probe
          .send(request)
          .set('Authorization', readerAuth());
        assertRefusal(
          assert,
          response,
          { status: 403, body: INSUFFICIENT },
          `archived reader: ${probe.label}`,
        );
        assert.notOk(
          response.get('X-Boxel-Realm-Archived'),
          `archived reader: ${probe.label}: carries no archived marker`,
        );
      }
      await unarchiveRealm(dbAdapter, new URL(testRealm.url));
    });

    // The options the router generates for every route, as recorded in
    // `route-options.json`. A change to how the options are produced is
    // checked against the record; a change to a route's options on purpose
    // re-records it:
    //   ROUTE_OPTIONS_RECORD=1 TEST_FILES=realm-endpoints/coarse-permission-outcome-test pnpm test
    test('the route options the router generates are the recorded ones', async function (assert) {
      let file = join(import.meta.dirname, 'route-options.json');
      let described = testRealm
        .routeDescriptions()
        .map(
          ({
            method,
            mimeType,
            path,
            consumesCoarseOutcome,
            coarseReadOnly,
            appliesArchivedSeal,
            admitsVerifiedNonReaders,
            operationalEndpoint,
            aclOnly,
            takesRunWrites,
            stagesRunWrites,
            anonymous,
            headAsksRead,
            settlesWriteLane,
            admitsOnlyModuleWriters,
            admitsOnlyOwnWriteReports,
            vouchesSession,
            admitsOnlyRuns,
          }) => ({
            method,
            mimeType,
            path,
            consumesCoarseOutcome,
            coarseReadOnly,
            appliesArchivedSeal,
            admitsVerifiedNonReaders,
            operationalEndpoint,
            aclOnly,
            takesRunWrites,
            ...(stagesRunWrites ? { stagesRunWrites } : {}),
            ...(anonymous ? { anonymous } : {}),
            ...(headAsksRead ? { headAsksRead } : {}),
            ...(settlesWriteLane ? { settlesWriteLane } : {}),
            ...(admitsOnlyModuleWriters ? { admitsOnlyModuleWriters } : {}),
            ...(admitsOnlyOwnWriteReports ? { admitsOnlyOwnWriteReports } : {}),
            ...(vouchesSession ? { vouchesSession } : {}),
            ...(admitsOnlyRuns ? { admitsOnlyRuns } : {}),
          }),
        )
        .sort((a, b) =>
          `${a.method} ${a.mimeType} ${a.path}`.localeCompare(
            `${b.method} ${b.mimeType} ${b.path}`,
          ),
        );
      if (process.env.ROUTE_OPTIONS_RECORD === '1') {
        writeFileSync(file, `${JSON.stringify(described, null, 2)}\n`);
      }
      assert.deepEqual(
        described,
        JSON.parse(readFileSync(file, 'utf8')),
        'every route is registered with the recorded options (re-record with ROUTE_OPTIONS_RECORD=1 when a route changes on purpose)',
      );
    });

    // Every route declares a descriptor: a name, and the level a call to it
    // asks for. A route that changes what the realm stores asks for write,
    // the permissions routes ask for administer, and every other route,
    // the capability check included, asks for read. Two routes share a
    // name only when they are one operation entered two ways.
    test('every route declares a name and the level its method and path imply', async function (assert) {
      let levelOf = (route: { method: string; path: string }) =>
        route.path === '/_permissions'
          ? 'administer'
          : route.path === '/_capabilities'
            ? 'read'
            : ['PUT', 'PATCH', 'POST', 'DELETE'].includes(route.method)
              ? 'write'
              : 'read';
      let byName = new Map<string, Set<string>>();
      for (let route of testRealm.routeDescriptions()) {
        let at = `${route.method} ${route.mimeType} ${route.path}`;
        assert.ok(route.name, `${at}: has a name`);
        assert.strictEqual(route.level, levelOf(route), `${at}: level`);
        let {
          method: _m,
          mimeType: _t,
          path: _p,
          name,
          level,
          ...posture
        } = route;
        let declared = byName.get(name) ?? new Set();
        declared.add(JSON.stringify({ level, posture }));
        byName.set(name, declared);
      }
      for (let [name, declared] of byName) {
        assert.strictEqual(
          declared.size,
          1,
          `${name}: one level and posture (${[...declared].join(' vs ')})`,
        );
      }
    });

    // A route served from a procedure registers under the procedure's own
    // descriptor (ADR 055 §1.2), so the options the router generates are the
    // procedure's posture, and the level the pipeline asks for a request is
    // the procedure's level.
    test("the indexing errors route takes its options and level from the procedure's descriptor", async function (assert) {
      let [route, ...others] = testRealm
        .routeDescriptions()
        .filter(
          (route) =>
            route.method === 'GET' && route.path === '/_indexing-errors',
        );
      assert.strictEqual(others.length, 0, 'one route');
      let { method: _m, mimeType, path: _p, name, level, ...options } = route;
      assert.strictEqual(mimeType, SupportedMimeType.JSONAPI);
      assert.strictEqual(name, INDEXING_ERRORS.name, 'name');
      assert.strictEqual(level, INDEXING_ERRORS.level, 'level');
      assert.deepEqual(
        options,
        routeFlagsOf(INDEXING_ERRORS.posture),
        "the options are the procedure's posture",
      );
      let chosen = testRealm.descriptorFor(
        new Request(`${testRealm.url}_indexing-errors`, {
          headers: { Accept: SupportedMimeType.JSONAPI },
        }),
      );
      assert.deepEqual(
        { name: chosen.name, level: chosen.level },
        { name: INDEXING_ERRORS.name, level: INDEXING_ERRORS.level },
        "the pipeline asks for the procedure's level",
      );
    });

    for (let [label, mimeType, descriptor] of [
      ['card+source', SupportedMimeType.CardSource, WRITE_SOURCE],
      ['octet-stream', SupportedMimeType.OctetStream, WRITE_BINARY],
    ] as const) {
      test(`the ${label} write route takes its options and level from the procedure's descriptor`, async function (assert) {
        let [route, ...others] = testRealm
          .routeDescriptions()
          .filter(
            (route) =>
              route.method === 'POST' &&
              route.mimeType === mimeType &&
              route.path === '/.*',
          );
        assert.strictEqual(others.length, 0, 'one route');
        let {
          method: _m,
          mimeType: _t,
          path: _p,
          name,
          level,
          ...options
        } = route;
        assert.strictEqual(name, descriptor.name, 'name');
        assert.strictEqual(level, descriptor.level, 'level');
        assert.deepEqual(
          options,
          routeFlagsOf(descriptor.posture),
          "the options are the procedure's posture",
        );
        let chosen = testRealm.descriptorFor(
          new Request(`${testRealm.url}notes/readme.md`, {
            method: 'POST',
            headers: { Accept: mimeType },
          }),
        );
        assert.deepEqual(
          { name: chosen.name, level: chosen.level },
          { name: descriptor.name, level: descriptor.level },
          "the pipeline asks for the procedure's level",
        );
      });
    }

    // Each entry mode of the operations envelope is its own procedure, under
    // both media types the route answers.
    for (let [method, descriptor] of [
      ['POST', RUN_OPERATIONS_WRITE],
      ['QUERY', RUN_OPERATIONS_READ],
    ] as const) {
      for (let mimeType of [
        SupportedMimeType.BoxelOperations,
        SupportedMimeType.JSONAPI,
      ]) {
        test(`the ${method} ${mimeType} operations route takes its options and level from the procedure's descriptor`, async function (assert) {
          let [route, ...others] = testRealm
            .routeDescriptions()
            .filter(
              (route) =>
                route.method === method &&
                route.mimeType === mimeType &&
                route.path === '/_operations',
            );
          assert.strictEqual(others.length, 0, 'one route');
          let {
            method: _m,
            mimeType: _t,
            path: _p,
            name,
            level,
            ...options
          } = route;
          assert.strictEqual(name, descriptor.name, 'name');
          assert.strictEqual(level, descriptor.level, 'level');
          assert.deepEqual(
            options,
            routeFlagsOf(descriptor.posture),
            "the options are the procedure's posture",
          );
          let chosen = testRealm.descriptorFor(
            new Request(`${testRealm.url}_operations`, {
              method,
              headers: { Accept: mimeType },
            }),
          );
          assert.deepEqual(
            { name: chosen.name, level: chosen.level },
            { name: descriptor.name, level: descriptor.level },
            "the pipeline asks for the procedure's level",
          );
        });
      }
    }
    test("the atomic write route takes its options and level from the procedure's descriptor", async function (assert) {
      let [route, ...others] = testRealm
        .routeDescriptions()
        .filter(
          (route) => route.method === 'POST' && route.path === '/_atomic',
        );
      assert.strictEqual(others.length, 0, 'one route');
      let { method: _m, mimeType, path: _p, name, level, ...options } = route;
      assert.strictEqual(mimeType, SupportedMimeType.JSONAPI);
      assert.strictEqual(name, ATOMIC_WRITE.name, 'name');
      assert.strictEqual(level, ATOMIC_WRITE.level, 'level');
      assert.deepEqual(
        options,
        routeFlagsOf(ATOMIC_WRITE.posture),
        "the options are the procedure's posture",
      );
      let chosen = testRealm.descriptorFor(
        new Request(`${testRealm.url}_atomic`, {
          method: 'POST',
          headers: { Accept: SupportedMimeType.JSONAPI },
        }),
      );
      assert.deepEqual(
        { name: chosen.name, level: chosen.level },
        { name: ATOMIC_WRITE.name, level: ATOMIC_WRITE.level },
        "the pipeline asks for the procedure's level",
      );
    });

    for (let [label, mimeType, path, descriptor] of [
      ['card+json', SupportedMimeType.CardJson, '/|/.+(?<!.json)', DELETE_CARD],
      ['card+source', SupportedMimeType.CardSource, '/.+', DELETE_FILE],
    ] as const) {
      test(`the ${label} removal route takes its options and level from the procedure's descriptor`, async function (assert) {
        let [route, ...others] = testRealm
          .routeDescriptions()
          .filter(
            (route) =>
              route.method === 'DELETE' &&
              route.mimeType === mimeType &&
              route.path === path,
          );
        assert.strictEqual(others.length, 0, 'one route');
        let {
          method: _m,
          mimeType: _t,
          path: _p,
          name,
          level,
          ...options
        } = route;
        assert.strictEqual(name, descriptor.name, 'name');
        assert.strictEqual(level, descriptor.level, 'level');
        assert.deepEqual(
          options,
          routeFlagsOf(descriptor.posture),
          "the options are the procedure's posture",
        );
        let chosen = testRealm.descriptorFor(
          new Request(`${testRealm.url}person-1`, {
            method: 'DELETE',
            headers: { Accept: mimeType },
          }),
        );
        assert.deepEqual(
          { name: chosen.name, level: chosen.level },
          { name: descriptor.name, level: descriptor.level },
          "the pipeline asks for the procedure's level",
        );
      });
    }

    test("the capability check route takes its options and level from the procedure's descriptor", async function (assert) {
      let [route, ...others] = testRealm
        .routeDescriptions()
        .filter(
          (route) => route.method === 'POST' && route.path === '/_capabilities',
        );
      assert.strictEqual(others.length, 0, 'one route');
      let { method: _m, mimeType, path: _p, name, level, ...options } = route;
      assert.strictEqual(mimeType, SupportedMimeType.JSON);
      assert.strictEqual(name, CHECK_CAPABILITIES.name, 'name');
      assert.strictEqual(level, CHECK_CAPABILITIES.level, 'level');
      assert.deepEqual(
        options,
        routeFlagsOf(CHECK_CAPABILITIES.posture),
        "the options are the procedure's posture",
      );
      let chosen = testRealm.descriptorFor(
        new Request(`${testRealm.url}_capabilities`, {
          method: 'POST',
          headers: { Accept: SupportedMimeType.JSON },
        }),
      );
      assert.deepEqual(
        { name: chosen.name, level: chosen.level },
        { name: CHECK_CAPABILITIES.name, level: CHECK_CAPABILITIES.level },
        "the pipeline asks for the procedure's level",
      );
    });

    test("the permissions routes take their options and level from the procedures' descriptors", async function (assert) {
      for (let [method, descriptor] of [
        ['GET', READ_PERMISSIONS],
        ['PATCH', UPDATE_PERMISSIONS],
      ] as const) {
        let [route, ...others] = testRealm
          .routeDescriptions()
          .filter(
            (route) =>
              route.method === method && route.path === '/_permissions',
          );
        assert.strictEqual(others.length, 0, `one ${method} route`);
        let { method: _m, mimeType, path: _p, name, level, ...options } = route;
        assert.strictEqual(mimeType, SupportedMimeType.Permissions);
        assert.deepEqual(
          { name, level, options },
          {
            name: descriptor.name,
            level: descriptor.level,
            options: routeFlagsOf(descriptor.posture),
          },
          `${method}: the options are the procedure's posture`,
        );
        let chosen = testRealm.descriptorFor(
          new Request(`${testRealm.url}_permissions`, {
            method,
            headers: { Accept: SupportedMimeType.Permissions },
          }),
        );
        assert.deepEqual(
          { name: chosen.name, level: chosen.level },
          { name: descriptor.name, level: descriptor.level },
          `${method}: the pipeline asks for the procedure's level`,
        );
      }
    });

    test("the lint route takes its options and level from the procedure's descriptor", async function (assert) {
      let [route, ...others] = testRealm
        .routeDescriptions()
        .filter((route) => route.method === 'QUERY' && route.path === '/_lint');
      assert.strictEqual(others.length, 0, 'one route');
      let { method: _m, mimeType, path: _p, name, level, ...options } = route;
      assert.strictEqual(mimeType, SupportedMimeType.JSON);
      assert.strictEqual(name, LINT.name, 'name');
      assert.strictEqual(level, LINT.level, 'level');
      assert.deepEqual(
        options,
        routeFlagsOf(LINT.posture),
        "the options are the procedure's posture",
      );
      let chosen = testRealm.descriptorFor(
        new Request(`${testRealm.url}_lint`, {
          method: 'QUERY',
          headers: { Accept: SupportedMimeType.JSON },
        }),
      );
      assert.deepEqual(
        { name: chosen.name, level: chosen.level },
        { name: LINT.name, level: LINT.level },
        "the pipeline asks for the procedure's level",
      );
      let { consumesCoarseOutcome: _c, ...ignoringOutcome } = LINT.posture;
      assert.throws(
        () =>
          new Router(new URL(testRealm.url)).query(
            '/_lint',
            SupportedMimeType.JSON,
            async () => new globalThis.Response(),
            { ...LINT, posture: ignoringOutcome },
          ),
        /needs a route that consumes the ACL's outcome/,
        'a route that leaves the outcome to the ACL refuses to register as admitting only module writers',
      );
    });

    for (let [label, method, path, mimeType, descriptor] of [
      [
        'session',
        'POST',
        '/_session',
        SupportedMimeType.Session,
        SESSION_CREATE,
      ],
      [
        'capture URL signing',
        'QUERY',
        '/_sign-capture-urls',
        SupportedMimeType.JSON,
        SIGN_CAPTURE_URLS,
      ],
    ] as const) {
      test(`the ${label} route takes its options and level from the procedure's descriptor`, async function (assert) {
        let [route, ...others] = testRealm
          .routeDescriptions()
          .filter((route) => route.method === method && route.path === path);
        assert.strictEqual(others.length, 0, 'one route');
        let {
          method: _m,
          mimeType: routeMimeType,
          path: _p,
          name,
          level,
          ...options
        } = route;
        assert.strictEqual(routeMimeType, mimeType);
        assert.strictEqual(name, descriptor.name, 'name');
        assert.strictEqual(level, descriptor.level, 'level');
        assert.deepEqual(
          options,
          routeFlagsOf(descriptor.posture),
          "the options are the procedure's posture",
        );
        let chosen = testRealm.descriptorFor(
          new Request(`${testRealm.url}${path.slice(1)}`, {
            method,
            headers: { Accept: mimeType },
          }),
        );
        assert.deepEqual(
          { name: chosen.name, level: chosen.level },
          { name: descriptor.name, level: descriptor.level },
          "the pipeline asks for the procedure's level",
        );
      });
    }

    // The dispatches made on a request's path alone declare descriptors of
    // their own, one per entry mode for the catch-alls, which no router
    // route lists.
    test('the dispatches made on the path alone declare a name and level per entry mode', async function (assert) {
      let at = (
        method: string,
        path: string,
        headers: Record<string, string> = {},
      ) =>
        testRealm.descriptorFor(
          new Request(`${testRealm.url}${path}`, { method, headers }),
        );
      let stylesheet =
        '_scoped-css/person.gts.md5-0123456789abcdef0123456789abcdef.glimmer-scoped.css';
      let cases: [ReturnType<typeof at>, string, string, string][] = [
        [at('GET', '_capture/x.png'), 'capture.serve', 'read', 'a capture'],
        [at('GET', stylesheet), 'stylesheet.serve', 'read', 'a stylesheet'],
        [
          at('HEAD', 'x.json.boxel-partial'),
          'partial-write-path.head',
          'read',
          "a partial write's HEAD",
        ],
        [
          at('GET', 'x.json.boxel-partial'),
          'partial-write-path.read',
          'read',
          "a partial write's GET",
        ],
        [
          at('POST', 'x.json.boxel-partial', {
            Accept: SupportedMimeType.CardSource,
          }),
          'partial-write-path.write',
          'write',
          'a write to a partial write',
        ],
        [
          at('POST', '_capture/x.gts', {
            Accept: SupportedMimeType.CardSource,
          }),
          'reserved-path.refuse',
          'write',
          'a write to a reserved path',
        ],
        [
          at('GET', '_readiness-check'),
          'readiness.probe',
          'read',
          'the bare health probe',
        ],
        [
          at('HEAD', 'sample.md', { Accept: 'text/plain' }),
          'unrouted.head',
          'read',
          "the fallback serve's HEAD",
        ],
        [
          at('GET', 'sample.md', { Accept: 'text/plain' }),
          'unrouted.read',
          'read',
          "the fallback serve's GET",
        ],
        [
          at('PUT', 'sample.md', { Accept: 'text/plain' }),
          'unrouted.write',
          'write',
          'a write no route claims',
        ],
        [
          at('OPTIONS', 'sample.md'),
          'unrouted.other',
          'read',
          'any other method no route claims',
        ],
        [
          at('GET', '_permissions', {
            Accept: SupportedMimeType.Permissions,
          }),
          'permissions.read',
          'administer',
          'the permissions read',
        ],
        [
          at('HEAD', '_permissions', { Accept: 'application/json' }),
          'permissions-path.head',
          'administer',
          "a HEAD of the permissions path its routes don't answer",
        ],
        [
          at('GET', '_permissions', { Accept: SupportedMimeType.CardJson }),
          'permissions-path.read',
          'administer',
          "a GET of the permissions path its routes don't answer",
        ],
        [
          at('PUT', '_permissions', { Accept: 'text/plain' }),
          'permissions-path.refuse',
          'administer',
          'a creation write to the permissions path',
        ],
        [
          at('POST', '_permissions', {
            Accept: SupportedMimeType.CardSource,
          }),
          'permissions-path.refuse',
          'administer',
          'a creation write a catch-all route would otherwise take',
        ],
        [
          at('DELETE', '_permissions', { Accept: 'text/plain' }),
          'permissions-path.write',
          'administer',
          'a removal at the permissions path',
        ],
        [
          at('DELETE', '_permissions', { Accept: SupportedMimeType.CardJson }),
          'permissions-path.write',
          'administer',
          'a card removal at the permissions path (deleteCard)',
        ],
        [
          at('DELETE', '_permissions', {
            Accept: SupportedMimeType.CardSource,
          }),
          'permissions-path.write',
          'administer',
          'a source removal at the permissions path (deleteFile)',
        ],
        [
          at('OPTIONS', '_permissions'),
          'permissions-path.other',
          'administer',
          'any other method at the permissions path',
        ],
      ];
      for (let [actual, name, level, label] of cases) {
        assert.deepEqual(
          { name: actual.name, level: actual.level },
          { name, level },
          label,
        );
      }
    });

    // A source read's posture and level depend on the path it names, and
    // each is a procedure value's own descriptor (ADR 055 §1.2). Route choice
    // judges the HTTP read under the very descriptor `readFileFor` picks for
    // `/mcp`, so the route's options are the procedure's exported posture and
    // the level the pipeline derives is the procedure's level.
    test('a source read is judged under the descriptor of the procedure that serves its path', async function (assert) {
      let stylesheet =
        '_scoped-css/person.gts.md5-0123456789abcdef0123456789abcdef.glimmer-scoped.css';
      let paths: [string, string][] = [
        ['person.gts', 'a module'],
        ['person-1.json', "a card's document"],
        ['person-1', 'a name with no extension'],
        ['sample.md', 'a data file'],
        ['images/logo.png', 'a binary file'],
        ['', "the realm's root"],
        ['_permissions', 'the permissions path'],
        ['x.json.boxel-partial', 'a partial write'],
        [stylesheet, 'a hashed stylesheet'],
        ['_capture/x.png', 'a capture'],
      ];
      // A capture and a stylesheet are served for a `GET` only, so a `HEAD` of
      // either is the source read's of the file the path names.
      for (let method of ['GET', 'HEAD'] as const) {
        for (let [path, label] of paths) {
          let chosen = testRealm.descriptorFor(
            new Request(`${testRealm.url}${path}`, {
              method,
              headers: { Accept: SupportedMimeType.CardSource },
            }),
          );
          let procedure = readFileFor(path, method);
          assert.strictEqual(
            chosen,
            procedure.descriptor,
            `${method} ${label}: ${procedure.descriptor.name}`,
          );
        }
      }
      assert.deepEqual(
        readFile.descriptor.posture,
        { consumesCoarseOutcome: true, anonymous: ANONYMOUS_BYTES_READ },
        "a file's bytes are what a readSource grant reaches",
      );
      assert.deepEqual(
        headFile.descriptor.posture,
        {
          consumesCoarseOutcome: true,
          anonymous: ANONYMOUS_BYTES_READ,
          headAsksRead: {
            anonymous: ANONYMOUS_BYTES_READ,
            skipsRealmInternal: true,
          },
        },
        "a file's HEAD asks the read question in Clear",
      );
      for (let method of ['GET', 'HEAD'] as const) {
        assert.deepEqual(
          readFileFor('', method).descriptor.posture,
          { coarseReadOnly: true },
          `${method} the realm's root names no file, so no grant reaches it`,
        );
      }
    });

    test('exactly the routes that hand the outcome to the policy gate consume it', async function (assert) {
      let consumers = testRealm
        .routeDescriptions()
        .filter((route) => route.consumesCoarseOutcome)
        .map((route) => `${route.method} ${route.mimeType} ${route.path}`)
        .sort();
      assert.deepEqual(
        consumers,
        [
          `GET ${SupportedMimeType.CardJson} /.*`,
          `HEAD ${SupportedMimeType.CardJson} /.*`,
          `GET ${SupportedMimeType.CardSource} /.*`,
          `HEAD ${SupportedMimeType.CardSource} /.*`,
          'GET * *',
          'HEAD * *',
          `POST ${SupportedMimeType.CardJson} (/|/.+/)`,
          `PATCH ${SupportedMimeType.CardJson} /.+(?<!.json)`,
          `DELETE ${SupportedMimeType.CardJson} /|/.+(?<!.json)`,
          `GET ${SupportedMimeType.CardJson} /_search`,
          `QUERY ${SupportedMimeType.CardJson} /_search`,
          `POST ${SupportedMimeType.BoxelOperations} /_operations`,
          `POST ${SupportedMimeType.JSONAPI} /_operations`,
          `POST ${SupportedMimeType.JSON} /_capabilities`,
          `QUERY ${SupportedMimeType.BoxelOperations} /_operations`,
          `QUERY ${SupportedMimeType.JSONAPI} /_operations`,
          `GET ${SupportedMimeType.RealmInfo} /_info`,
          `QUERY ${SupportedMimeType.RealmInfo} /_info`,
          `GET ${SupportedMimeType.JSON} /_host-routes`,
          `QUERY ${SupportedMimeType.JSON} /_lint`,
          `GET ${SupportedMimeType.JSONAPI} /_indexing-errors`,
          `GET ${SupportedMimeType.JSON} /_automation-status`,
          `GET ${SupportedMimeType.JSON} /_automations`,
          `GET ${SupportedMimeType.JSON} /_automations-reading`,
          `GET ${SupportedMimeType.JSON} /_automation-runs`,
          `GET ${SupportedMimeType.CardJson} /_automation-runs/[^/]+`,
          `GET ${SupportedMimeType.JSON} /_automation-webhooks`,
          `POST ${SupportedMimeType.CardSource} /.*`,
          `POST ${SupportedMimeType.OctetStream} /.*`,
          `DELETE ${SupportedMimeType.CardSource} /.+`,
          `POST ${SupportedMimeType.JSONAPI} /_atomic`,
          'GET * /_scoped-css/*',
        ].sort(),
        "the consumer set is the card+json read and writes, the card+source read and the fallback file serve of a file's bytes, the verbatim writes, the search, the operations envelope, the capability check, the realm info, the host routes, the lint, the indexing errors report, the automation routes and the hashed stylesheet serve",
      );
      let nonConsumers = testRealm
        .routeDescriptions()
        .filter((route) => !route.consumesCoarseOutcome);
      assert.true(
        nonConsumers.length > 0,
        'the remaining routes are enumerated as non-consumers',
      );
      assert.deepEqual(
        nonConsumers
          .filter((route) => route.path === '*')
          .map((route) => route.method)
          .sort(),
        ['DELETE', 'PATCH', 'POST', 'QUERY'],
        'the fallback serve consumes it only for a read of a file’s bytes',
      );
    });

    test('exactly the routes left to the ACL by decision say so, and every route declares what it does with the outcome', async function (assert) {
      let describe = (route: {
        method: string;
        mimeType: string;
        path: string;
      }) => `${route.method} ${route.mimeType} ${route.path}`;
      assert.deepEqual(
        testRealm
          .routeDescriptions()
          .filter((route) => route.aclOnly)
          .map(describe)
          .sort(),
        [
          `GET ${SupportedMimeType.CardHtml} /.*`,
          `GET ${SupportedMimeType.FileMetaHtml} /.*`,
          `GET ${SupportedMimeType.Markdown} /.*`,
          `GET ${SupportedMimeType.FileMeta} /.*`,
          `GET ${SupportedMimeType.CardTypeSummary} /_types`,
          `GET ${SupportedMimeType.Mtimes} /_mtimes`,
          `GET ${SupportedMimeType.JSONAPI} /_dependencies`,
          `GET ${SupportedMimeType.CardDependencies} /_card-dependencies`,
          `GET ${SupportedMimeType.JSONAPI} /_publishability`,
          `GET ${SupportedMimeType.JSONAPI} /_definition`,
          `GET ${SupportedMimeType.JSONAPI} /_module-definitions`,
          `QUERY ${SupportedMimeType.JSON} /_sign-capture-urls`,
          `POST ${SupportedMimeType.JSONAPI} /_run-commit`,
          `POST ${SupportedMimeType.JSONAPI} /_run-commit-check`,
          `POST ${SupportedMimeType.JSONAPI} /_run-log`,
          `GET ${SupportedMimeType.JSONAPI} /_run-admission`,
          `GET ${SupportedMimeType.JSONAPI} /_run-state`,
          `POST ${SupportedMimeType.JSONAPI} /_follow-automation-key-approvals`,
          `GET ${SupportedMimeType.Permissions} /_permissions`,
          `PATCH ${SupportedMimeType.Permissions} /_permissions`,
          `POST ${SupportedMimeType.JSON} /_cancel-indexing-job`,
          `POST ${SupportedMimeType.JSON} /_reindex`,
          `POST ${SupportedMimeType.JSON} /_full-reindex`,
          `POST ${SupportedMimeType.JSONAPI} /_invalidate`,
        ].sort(),
        "the index-backed reads, an automation run's commit and its commit check, its log, its state check and its admission, the worker's request to check a realm's automations' key approvals, and the administration routes",
      );
      assert.deepEqual(
        testRealm
          .routeDescriptions()
          .filter(
            (route) =>
              route.aclOnly &&
              (route.consumesCoarseOutcome || route.coarseReadOnly),
          )
          .map(describe),
        [],
        'none of them also consumes the outcome or serves code',
      );
      // The ACL lets every `HEAD` through, so a `HEAD` route has no refusal
      // to decide about.
      assert.deepEqual(
        testRealm
          .routeDescriptions()
          .filter(
            (route) =>
              route.path !== '*' &&
              route.method !== 'HEAD' &&
              !route.consumesCoarseOutcome &&
              !route.coarseReadOnly &&
              !route.operationalEndpoint &&
              !route.aclOnly,
          )
          .map(describe),
        [],
        'every other route consumes the outcome, serves code, or is an operational endpoint',
      );
    });

    test('exactly the consuming routes that run what an admitted caller asks for apply the archived seal themselves', async function (assert) {
      assert.deepEqual(
        testRealm
          .routeDescriptions()
          .filter((route) => route.appliesArchivedSeal)
          .map((route) => `${route.method} ${route.mimeType} ${route.path}`)
          .sort(),
        [
          `GET ${SupportedMimeType.CardJson} /.*`,
          `POST ${SupportedMimeType.CardJson} (/|/.+/)`,
          `PATCH ${SupportedMimeType.CardJson} /.+(?<!.json)`,
          `DELETE ${SupportedMimeType.CardJson} /|/.+(?<!.json)`,
          `GET ${SupportedMimeType.CardJson} /_search`,
          `QUERY ${SupportedMimeType.CardJson} /_search`,
          `POST ${SupportedMimeType.BoxelOperations} /_operations`,
          `POST ${SupportedMimeType.JSONAPI} /_operations`,
          `POST ${SupportedMimeType.JSON} /_capabilities`,
          `QUERY ${SupportedMimeType.BoxelOperations} /_operations`,
          `QUERY ${SupportedMimeType.JSONAPI} /_operations`,
          `GET ${SupportedMimeType.RealmInfo} /_info`,
          `QUERY ${SupportedMimeType.RealmInfo} /_info`,
          `GET ${SupportedMimeType.JSONAPI} /_indexing-errors`,
          `GET ${SupportedMimeType.JSON} /_host-routes`,
          `GET ${SupportedMimeType.JSON} /_automation-status`,
          `GET ${SupportedMimeType.JSON} /_automations`,
          `GET ${SupportedMimeType.JSON} /_automations-reading`,
          `GET ${SupportedMimeType.JSON} /_automation-runs`,
          `GET ${SupportedMimeType.CardJson} /_automation-runs/[^/]+`,
          `GET ${SupportedMimeType.JSON} /_automation-webhooks`,
          `POST ${SupportedMimeType.CardSource} /.*`,
          `POST ${SupportedMimeType.OctetStream} /.*`,
          `DELETE ${SupportedMimeType.CardSource} /.+`,
          `POST ${SupportedMimeType.JSONAPI} /_atomic`,
          'GET * /_scoped-css/*',
        ].sort(),
        'the card+json read and writes, the verbatim writes, the search, the operations envelope, the capability check, the realm info, the report on one write, the host routes and the automation routes, which apply it by never sealing, and the hashed stylesheet serve',
      );
      assert.deepEqual(
        testRealm
          .routeDescriptions()
          .filter(
            (route) =>
              route.appliesArchivedSeal && !route.consumesCoarseOutcome,
          ),
        [],
        'each of them consumes the ACL’s outcome',
      );
    });

    test('exactly the search routes admit a verified user the ACL refuses in a realm with no policy', async function (assert) {
      assert.deepEqual(
        testRealm
          .routeDescriptions()
          .filter((route) => route.admitsVerifiedNonReaders)
          .map((route) => `${route.method} ${route.mimeType} ${route.path}`)
          .sort(),
        [
          `GET ${SupportedMimeType.CardJson} /_search`,
          `QUERY ${SupportedMimeType.CardJson} /_search`,
        ].sort(),
        'the search, which answers such a user with no rows as a federated search does',
      );
      assert.deepEqual(
        testRealm
          .routeDescriptions()
          .filter(
            (route) =>
              route.admitsVerifiedNonReaders && !route.consumesCoarseOutcome,
          ),
        [],
        'each of them consumes the ACL’s outcome',
      );
    });

    test('exactly the routes that serve code and the file tree are coarse-read-only', async function (assert) {
      assert.deepEqual(
        testRealm
          .routeDescriptions()
          .filter((route) => route.coarseReadOnly)
          .map((route) => `${route.method} ${route.mimeType} ${route.path}`)
          .sort(),
        [`GET ${SupportedMimeType.DirectoryListing} .*/`],
        'the directory listing',
      );
      // The card+source read and the fallback file and module serve are
      // coarse-read-only where they read the realm's root, which names no
      // file, under descriptors of their own.
      for (let [method, accept] of [
        ['GET', SupportedMimeType.CardSource],
        ['HEAD', SupportedMimeType.CardSource],
        ['GET', 'text/plain'],
        ['HEAD', 'text/plain'],
      ]) {
        let { posture } = testRealm.descriptorFor(
          new Request(testRealm.url, { method, headers: { Accept: accept } }),
        );
        assert.true(
          posture.coarseReadOnly,
          `${method} ${accept} of the realm's root is coarse-read-only`,
        );
      }
    });

    test('exactly the routes that serve stored bytes hand a data file’s read to the gate', async function (assert) {
      let bytesReads = testRealm
        .routeDescriptions()
        .filter(
          (route) =>
            route.consumesCoarseOutcome &&
            route.anonymous?.operations.includes('readSource'),
        )
        .map((route) => `${route.method} ${route.mimeType} ${route.path}`)
        .sort();
      assert.deepEqual(
        bytesReads,
        [
          `GET ${SupportedMimeType.CardSource} /.*`,
          `HEAD ${SupportedMimeType.CardSource} /.*`,
          'GET * *',
          'HEAD * *',
        ].sort(),
        'the card+source read and the fallback file serve, and not the directory listing',
      );
      testRealm.__testOnlySetCoarseAdmission(() => true);
      try {
        // The caller is anonymous and the realm has no policy, so the gate
        // refuses every read it is handed, as a not-found.
        let reads: [string, Test][] = [
          [
            'card+source of a data file',
            request
              .get('/sample.md')
              .set('Accept', SupportedMimeType.CardSource),
          ],
          [
            "card+source of a card's document",
            request
              .get('/person-1.json')
              .set('Accept', SupportedMimeType.CardSource),
          ],
          ['the file serve of a data file', request.get('/sample.md')],
          [
            'card+source of module source',
            request
              .get('/person.gts')
              .set('Accept', SupportedMimeType.CardSource),
          ],
          ['the module serve of module source', request.get('/person.gts')],
          [
            'the module serve of the name a module is imported by',
            request.get('/person'),
          ],
        ];
        for (let [label, read] of reads) {
          let before = testRealm.__testOnlyPolicyGateStats().policyLoads;
          let response = await read;
          assert.strictEqual(response.status, 404, `admitting: ${label}`);
          assert.strictEqual(
            testRealm.__testOnlyPolicyGateStats().policyLoads,
            before + 1,
            `admitting: ${label}: the refusal is the gate’s`,
          );
        }
        // The card+source read reads a name with no extension exactly as
        // named. Nothing is stored under this one, so there is nothing for the
        // gate to judge, and the card it would redirect a reader to is not
        // reached.
        for (let [label, read] of [
          [
            'card+source of a name with no extension',
            request
              .get('/person-1')
              .set('Accept', SupportedMimeType.CardSource),
          ],
        ] as [string, Test][]) {
          assert.strictEqual(
            (await read).status,
            404,
            `admitting: ${label} is not there`,
          );
        }
        let before = testRealm.__testOnlyPolicyGateStats().policyLoads;
        for (let [label, read] of [
          [
            'a directory listing',
            request.get('/').set('Accept', SupportedMimeType.DirectoryListing),
          ],
        ] as [string, Test][]) {
          assertRefusal(
            assert,
            await read,
            { status: 401, body: MISSING_AUTH },
            `admitting: ${label} keeps the realm ACL’s refusal`,
          );
        }
        assert.strictEqual(
          testRealm.__testOnlyPolicyGateStats().policyLoads,
          before,
          'admitting: none of which reaches the gate',
        );
      } finally {
        testRealm.__testOnlySetCoarseAdmission(undefined);
      }
    });

    test('exactly the operational endpoints answer a caller without credentials and pass the archived seal', async function (assert) {
      // The probe's `HEAD` is its own route in every media type whose `HEAD`
      // is the realm's discovery answer, which is every one but card+source
      // and card+json, whose `HEAD` reads what is stored at the path.
      let probeHeads = [
        ...new Set(
          Object.values(SupportedMimeType).filter(
            (mimeType) =>
              mimeType !== SupportedMimeType.CardSource &&
              mimeType !== SupportedMimeType.CardJson,
          ),
        ),
      ].map((mimeType) => `HEAD ${mimeType} /_readiness-check`);
      assert.deepEqual(
        testRealm
          .routeDescriptions()
          .filter((route) => route.operationalEndpoint)
          .map((route) => `${route.method} ${route.mimeType} ${route.path}`)
          .sort(),
        [
          `POST ${SupportedMimeType.Session} /_session`,
          `GET ${SupportedMimeType.RealmInfo} /_readiness-check`,
          // Boxel Connect's code exchange, disconnect and renewal, which
          // check their own credential (ADR 052).
          `POST ${SupportedMimeType.JSON} /_connect-session`,
          `DELETE ${SupportedMimeType.JSON} /_connect-session`,
          `POST ${SupportedMimeType.JSON} /_connect-session/renew`,
          ...probeHeads,
        ].sort(),
        'the session sign-in, the connect session exchange and the health probe, and none of the routes that read or write what the realm stores',
      );
    });

    test('the sign-in and the readiness check answer an anonymous caller', async function (assert) {
      let matrixClient = new MatrixClient({
        serverName: 'localhost',
        matrixURL: realmServerTestMatrix.url,
        username: realmServerTestMatrix.username,
        seed: realmSecretSeed,
      });
      await matrixClient.login();
      let openIdToken = await matrixClient.getOpenIdToken();
      let session = await request
        .post('/_session')
        .set('Accept', SupportedMimeType.Session)
        .set('Content-Type', SupportedMimeType.Session)
        .send(JSON.stringify(openIdToken));
      assert.strictEqual(session.status, 201, '_session authenticates');
      assert.ok(
        session.get('Authorization'),
        '_session issues a session token',
      );

      let readiness = await request
        .get('/_readiness-check')
        .set('Accept', SupportedMimeType.RealmInfo);
      assert.strictEqual(readiness.status, 200, '_readiness-check answers');
    });

    test('a readiness probe that reaches none of its routes asks an anonymous caller for credentials', async function (assert) {
      // Sent with no `Accept`, the probe passes an archived realm's seal as an
      // operational endpoint, but no route of the endpoint answers it, so it
      // meets the realm ACL as any other read does.
      assertRefusal(
        assert,
        await request.get('/_readiness-check'),
        { status: 401, body: MISSING_AUTH },
        'GET _readiness-check with no Accept',
      );
    });

    test('a request for an operational endpoint’s path that the router hands to another route needs that route’s credentials, whatever its Content-Type', async function (assert) {
      // Something for the card+source read of `_readiness-check` to find.
      let stored = await request
        .post('/_readiness-check')
        .set('Accept', SupportedMimeType.CardSource)
        .set('Content-Type', 'text/plain')
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, '@owner:localhost', ['read', 'write', 'realm-owner'])}`,
        )
        .send('stored at the probe path');
      assert.strictEqual(stored.status, 204, 'the owner stores the file');

      // Every other route the router can hand an endpoint's path to: one
      // registered for the endpoint's method whose path, which the router
      // matches as an anchored regular expression, matches the endpoint's.
      let lookalikes = operationalEndpoints.flatMap((endpoint) =>
        testRealm
          .routeDescriptions()
          .filter(
            (route) =>
              route.method === endpoint.method &&
              route.mimeType !== '*' &&
              !route.operationalEndpoint &&
              new RegExp(`^${route.path}$`).test(endpoint.path),
          )
          .map((route) => ({ endpoint, accept: String(route.mimeType) })),
      );
      let reached = lookalikes.map(
        ({ endpoint, accept }) =>
          `${endpoint.method} ${accept} ${endpoint.path}`,
      );
      for (let route of [
        `POST ${SupportedMimeType.CardSource} /_session`,
        `POST ${SupportedMimeType.OctetStream} /_session`,
        `GET ${SupportedMimeType.CardSource} /_readiness-check`,
      ]) {
        assert.true(
          reached.includes(route),
          `${route} is among the routes the endpoints' paths reach`,
        );
      }

      for (let { endpoint, accept } of lookalikes) {
        for (let contentType of [endpoint.mimeType, 'text/plain']) {
          let send = () => {
            let sent = (
              endpoint.method === 'POST'
                ? request.post(endpoint.path)
                : request.get(endpoint.path)
            )
              .set('Accept', accept)
              .set('Content-Type', contentType);
            return endpoint.method === 'POST'
              ? sent.send('written without credentials')
              : sent;
          };
          let label = `${endpoint.method} ${endpoint.path} (Accept: ${accept}, Content-Type: ${contentType})`;
          assertRefusal(
            assert,
            await send(),
            { status: 401, body: MISSING_AUTH },
            `anonymous ${label}`,
          );
          if (endpoint.method === 'POST') {
            assertRefusal(
              assert,
              await send().set('Authorization', readerAuth()),
              { status: 403, body: INSUFFICIENT },
              `reader ${label}`,
            );
          }
        }
      }
      assert.false(
        existsSync(join(testRealmPath, '_session')),
        'nothing is written at _session',
      );
    });

    // The capability check's path asks for read only on the check's own
    // route. A request for that path which the router hands to a write route
    // asks for what that route asks for, so a reader may not write there.
    test('a write the router hands a route at the capability check’s path asks for write', async function (assert) {
      let writes: { label: string; send: () => Test }[] = [
        {
          label: 'card+source write',
          send: () =>
            request
              .post('/_capabilities')
              .set('Accept', SupportedMimeType.CardSource)
              .send('planted'),
        },
        {
          label: 'octet-stream write',
          send: () =>
            request
              .post('/_capabilities')
              .set('Accept', SupportedMimeType.OctetStream)
              .set('Content-Type', SupportedMimeType.OctetStream)
              .send(Buffer.from('planted')),
        },
        {
          label: 'a write no route claims',
          send: () =>
            request
              .put('/_capabilities')
              .set('Accept', 'text/plain')
              .set('Content-Type', 'text/plain')
              .send('planted'),
        },
      ];
      for (let { label, send } of writes) {
        assertRefusal(
          assert,
          await send().set('Authorization', readerAuth()),
          { status: 403, body: INSUFFICIENT },
          `reader ${label}`,
        );
      }
      assert.false(
        existsSync(join(testRealmPath, '_capabilities')),
        'nothing is written at _capabilities',
      );
    });

    // Administering a realm is a person's own write (ADR 024 §1.3), so the
    // writer and the owner both pass the ACL here and meet the reservation.
    test('the permissions path asks for administer of every request, and stores no file', async function (assert) {
      let auth = (user: 'reader' | 'writer' | 'owner') =>
        `Bearer ${createJWT(
          testRealm,
          `@${user}:localhost`,
          user === 'owner'
            ? ['read', 'write', 'realm-owner']
            : user === 'writer'
              ? ['read', 'write']
              : ['read'],
        )}`;
      let reads: { label: string; send: () => Test }[] = [
        {
          label: 'GET application/json',
          send: () =>
            request.get('/_permissions').set('Accept', 'application/json'),
        },
        {
          label: 'GET card+json',
          send: () =>
            request
              .get('/_permissions')
              .set('Accept', SupportedMimeType.CardJson),
        },
        {
          label: 'GET card+source',
          send: () =>
            request
              .get('/_permissions')
              .set('Accept', SupportedMimeType.CardSource),
        },
      ];
      let writes: { label: string; send: () => Test }[] = [
        {
          label: 'card+source write',
          send: () =>
            request
              .post('/_permissions')
              .set('Accept', SupportedMimeType.CardSource)
              .send('planted'),
        },
        {
          label: 'octet-stream write',
          send: () =>
            request
              .post('/_permissions')
              .set('Accept', SupportedMimeType.OctetStream)
              .set('Content-Type', SupportedMimeType.OctetStream)
              .send(Buffer.from('planted')),
        },
        {
          label: 'a write no route claims',
          send: () =>
            request
              .put('/_permissions')
              .set('Accept', 'text/plain')
              .set('Content-Type', 'text/plain')
              .send('planted'),
        },
      ];
      for (let { label, send } of reads) {
        assertRefusal(
          assert,
          await send().set('Authorization', auth('reader')),
          { status: 403, body: INSUFFICIENT },
          `reader ${label}`,
        );
      }
      for (let { label, send } of writes) {
        assertRefusal(
          assert,
          await send().set('Authorization', auth('reader')),
          { status: 403, body: INSUFFICIENT },
          `reader ${label}`,
        );
      }
      for (let user of ['writer', 'owner'] as const) {
        for (let { label, send } of writes) {
          let response = await send().set('Authorization', auth(user));
          assert.strictEqual(response.status, 400, `${user} ${label}: status`);
          assert.strictEqual(
            response.body.errors?.[0]?.message,
            "'_permissions' is reserved for the realm's permissions and cannot be written to",
            `${user} ${label}: refused as reserved`,
          );
        }
      }
      let atomic = await request
        .post('/_atomic')
        .set('Accept', SupportedMimeType.JSONAPI)
        .set('Authorization', auth('writer'))
        .send(
          JSON.stringify({
            'atomic:operations': [
              {
                op: 'add',
                href: '_permissions',
                data: {
                  type: 'source',
                  attributes: { content: 'planted' },
                  meta: {},
                },
              },
            ],
          }),
        );
      assert.strictEqual(atomic.status, 422, 'writer /_atomic: status');
      assert.strictEqual(
        atomic.body.errors?.[0]?.title,
        'Reserved path',
        'writer /_atomic: refused as a reserved path',
      );
      assert.false(
        existsSync(join(testRealmPath, '_permissions')),
        'nothing is written at _permissions',
      );

      // A file stored there before the path was reserved reaches the route
      // that claims the request, at administer: a reader is refused, and an
      // administrator can read it and remove it.
      writeFileSync(join(testRealmPath, '_permissions'), 'stored before');
      assertRefusal(
        assert,
        await request
          .get('/_permissions')
          .set('Accept', SupportedMimeType.CardSource)
          .set('Authorization', auth('reader')),
        { status: 403, body: INSUFFICIENT },
        'reader GET card+source of a stored file',
      );
      let read = await request
        .get('/_permissions')
        .set('Accept', SupportedMimeType.CardSource)
        .set('Authorization', auth('owner'));
      assert.strictEqual(read.status, 200, 'owner GET card+source: status');
      let storedBytes = read.text ?? Buffer.from(read.body).toString('utf8');
      assert.strictEqual(
        storedBytes,
        'stored before',
        'owner GET card+source: the stored bytes',
      );
      assertRefusal(
        assert,
        await request
          .delete('/_permissions')
          .set('Accept', SupportedMimeType.CardSource)
          .set('Authorization', auth('reader')),
        { status: 403, body: INSUFFICIENT },
        'reader DELETE card+source',
      );
      assert.true(
        existsSync(join(testRealmPath, '_permissions')),
        "a reader's removal leaves the file",
      );
      let removal = await request
        .delete('/_permissions')
        .set('Accept', SupportedMimeType.CardSource)
        .set('Authorization', auth('owner'));
      assert.strictEqual(
        removal.status,
        204,
        'owner DELETE card+source: status',
      );
      assert.false(
        existsSync(join(testRealmPath, '_permissions')),
        "an administrator's removal removes the file",
      );
    });

    test('every consuming route hands an admitted caller to the policy gate', async function (assert) {
      // Some consumers answer an admitted caller with something other than a
      // refusal, and each is pinned on its own. The search hands them to the
      // policy's query lane, which answers with rows (below). The capability
      // check answers a decision per pair, a 200 with denials in it (its own
      // module). The realm info resolves no operation, and answers them with
      // the info (below). The host routes resolve none either, and answer them
      // as a realm with no routes (the host routes module). The automation
      // routes resolve none either, and tell them they aren't a direct writer
      // (below). The lint runs no operation and admits only a caller the
      // policy lets update a module (the verbatim-write policy module). The
      // hashed stylesheet serve hands them nothing to judge and serves the
      // stylesheet (the capture-authority module). The byte reads, the
      // card+source read and the fallback file serve, hand them to the gate
      // for a file only, which is pinned on its own (below).
      let byteReads = [
        `GET ${SupportedMimeType.CardSource}`,
        `HEAD ${SupportedMimeType.CardSource}`,
        'GET *',
        'HEAD *',
      ];
      let consumers = testRealm
        .routeDescriptions()
        .filter((route) => route.consumesCoarseOutcome)
        .filter(
          (route) =>
            route.path !== '/_search' &&
            route.path !== '/_capabilities' &&
            route.path !== '/_info' &&
            route.path !== '/_host-routes' &&
            route.path !== '/_lint' &&
            route.path !== '/_indexing-errors' &&
            !AUTOMATION_ROUTES.includes(route.path) &&
            route.path !== AUTOMATION_RUN_CARD_ROUTE &&
            route.path !== '/_scoped-css/*',
        )
        .map((route) => `${route.method} ${route.mimeType}`)
        .filter((route) => route !== `HEAD ${SupportedMimeType.CardJson}`)
        .filter((route) => !byteReads.includes(route))
        .sort();
      assert.deepEqual(
        gatedProbes.map((probe) => probe.route).sort(),
        consumers,
        'there is a probe for every consuming route',
      );
      testRealm.__testOnlySetCoarseAdmission(() => true);
      try {
        for (let probe of gatedProbes) {
          let before = testRealm.__testOnlyPolicyGateStats().policyLoads;
          let response = await probe.send(request, testRealm.url);
          // The caller is anonymous, so the ACL would not let them read the
          // realm, and the gate's refusal reaches them as a not-found.
          assert.strictEqual(response.status, 404, `${probe.route}: status`);
          assert.strictEqual(
            testRealm.__testOnlyPolicyGateStats().policyLoads,
            before + 1,
            `${probe.route}: the refusal is the gate’s, for a realm with no policy`,
          );
        }
      } finally {
        testRealm.__testOnlySetCoarseAdmission(undefined);
      }
      let person = await request
        .get('/person-1')
        .set('Accept', SupportedMimeType.CardJson)
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, '@owner:localhost', ['read', 'write', 'realm-owner'])}`,
        );
      assert.strictEqual(person.status, 200, 'and nothing was deleted');
    });

    test('the realm info answers an admitted caller without asking the policy gate', async function (assert) {
      testRealm.__testOnlySetCoarseAdmission(() => true);
      try {
        for (let send of [
          () =>
            request.get('/_info').set('Accept', SupportedMimeType.RealmInfo),
          () =>
            request
              .post('/_info')
              .set('X-HTTP-Method-Override', 'QUERY')
              .set('Accept', SupportedMimeType.RealmInfo),
        ]) {
          let before = testRealm.__testOnlyPolicyGateStats().policyLoads;
          let response = await send();
          assert.strictEqual(response.status, 200, 'admitting: answered');
          assert.strictEqual(
            response.body.data.id,
            testRealm.url,
            'admitting: with the realm’s info',
          );
          assert.strictEqual(
            testRealm.__testOnlyPolicyGateStats().policyLoads,
            before,
            'admitting: and nothing asked the gate',
          );
        }
      } finally {
        testRealm.__testOnlySetCoarseAdmission(undefined);
      }
    });

    test("the automation routes tell an admitted caller they aren't a direct writer without asking the policy gate", async function (assert) {
      testRealm.__testOnlySetCoarseAdmission(() => true);
      try {
        for (let path of AUTOMATION_ROUTES) {
          let before = testRealm.__testOnlyPolicyGateStats().policyLoads;
          let response = await request
            .get(path)
            .set('Accept', SupportedMimeType.JSON);
          assert.strictEqual(response.status, 200, `${path}: answered`);
          assert.deepEqual(
            response.body.meta,
            { directWriter: false },
            `${path}: as a caller who isn't a direct writer`,
          );
          assert.strictEqual(
            testRealm.__testOnlyPolicyGateStats().policyLoads,
            before,
            `${path}: and nothing asked the gate`,
          );
        }
        let before = testRealm.__testOnlyPolicyGateStats().policyLoads;
        let runCard = await request
          .get(`/_automation-runs/${randomUUID()}`)
          .set('Accept', SupportedMimeType.CardJson);
        assert.strictEqual(
          runCard.status,
          404,
          "a run's card: no such card, as for a caller who isn't a direct writer",
        );
        assert.strictEqual(
          testRealm.__testOnlyPolicyGateStats().policyLoads,
          before,
          "a run's card: and nothing asked the gate",
        );
      } finally {
        testRealm.__testOnlySetCoarseAdmission(undefined);
      }
    });

    test('the search hands an admitted caller to the query lane, which a realm with no policy answers with no rows', async function (assert) {
      let search = () =>
        request
          .post('/_search')
          .set('X-HTTP-Method-Override', 'QUERY')
          .set('Accept', SupportedMimeType.CardJson)
          .set('Content-Type', 'application/json')
          .set(
            'Authorization',
            `Bearer ${createJWT(testRealm, '@stranger:localhost')}`,
          )
          .send(JSON.stringify({ filter: { 'item.on': baseCardRef } }));
      testRealm.__testOnlySetCoarseAdmission(() => true);
      try {
        let response = await search();
        assert.strictEqual(response.status, 200, 'admitting: status');
        assert.deepEqual(
          response.body.data,
          [],
          'admitting: no rows, since no grant admits the caller to any',
        );
        assert.strictEqual(response.body.meta.page.total, 0);

        await archiveRealm(dbAdapter, new URL(testRealm.url));
        try {
          let archived = await search();
          assert.strictEqual(
            archived.status,
            response.status,
            'admitting: an archived realm answers with the same status',
          );
          assert.strictEqual(
            archived.text,
            response.text,
            'admitting: and the same body, since no grant admits the caller to a row',
          );
          assert.notOk(
            archived.get('X-Boxel-Realm-Archived'),
            'admitting: and nothing says the realm is archived',
          );
        } finally {
          await unarchiveRealm(dbAdapter, new URL(testRealm.url));
        }
      } finally {
        testRealm.__testOnlySetCoarseAdmission(undefined);
      }
    });

    test('an admission reaches only consuming routes, and never a refusal of realm-owner authority', async function (assert) {
      testRealm.__testOnlySetCoarseAdmission(() => true);
      try {
        for (let probe of [...readProbes, ...writeProbes]) {
          if (probe.consumes) {
            continue;
          }
          assertRefusal(
            assert,
            await probe.send(request),
            { status: 401, body: MISSING_AUTH },
            `admitting: anonymous ${probe.label}`,
          );
        }
        for (let probe of writeProbes) {
          if (probe.consumes) {
            continue;
          }
          assertRefusal(
            assert,
            await probe.send(request).set('Authorization', readerAuth()),
            { status: 403, body: INSUFFICIENT },
            `admitting: reader ${probe.label}`,
          );
        }
        assertRefusal(
          assert,
          await request
            .post('/sample.md')
            .set('Accept', 'text/plain')
            .set('Content-Type', 'text/plain')
            .set('Authorization', readerAuth())
            .send('overwritten'),
          { status: 403, body: INSUFFICIENT },
          'admitting: a write no route claims falls to the fallback and is refused',
        );
        // The permissions path asks for administer of whatever reaches it,
        // a card read through the card+json catch-all included.
        assertRefusal(
          assert,
          await request
            .get('/_permissions')
            .set('Accept', SupportedMimeType.CardJson)
            .set('Authorization', readerAuth()),
          { status: 403, body: INSUFFICIENT },
          'admitting: reader GET card+json /_permissions',
        );

        let before = testRealm.__testOnlyPolicyGateStats().policyLoads;
        let card = await request
          .get('/person-1')
          .set('Accept', SupportedMimeType.CardJson);
        assert.strictEqual(
          card.status,
          404,
          'admitting: an anonymous card+json read reaches its handler, and the policy gate refuses it for a realm with no policy',
        );
        assert.strictEqual(
          testRealm.__testOnlyPolicyGateStats().policyLoads,
          before + 1,
          'admitting: the refusal is the gate’s',
        );

        await archiveRealm(dbAdapter, new URL(testRealm.url));
        try {
          let archived = await request
            .get('/person-1')
            .set('Accept', SupportedMimeType.CardJson);
          assert.strictEqual(
            archived.status,
            card.status,
            'admitting: an admitted read the gate refuses is refused in an archived realm as in an active one',
          );
          assert.strictEqual(
            archived.text,
            card.text,
            'admitting: with the same body',
          );
          assert.notOk(
            archived.get('X-Boxel-Realm-Archived'),
            'admitting: and nothing says the realm is archived',
          );
        } finally {
          await unarchiveRealm(dbAdapter, new URL(testRealm.url));
        }
      } finally {
        testRealm.__testOnlySetCoarseAdmission(undefined);
      }
    });
  });
});
