import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { SupportedMimeType } from '@cardstack/runtime-common';
import type { DispatchDescription } from '@cardstack/runtime-common/realm';
import { setupCatalogTestSubset } from '../helpers/catalog-test-subset.ts';
import {
  credentials,
  mintTokens,
  prepareCredentials,
  REALM_KINDS,
  Recording,
  sendCell,
  setupMatrixServer,
  type Probe,
} from './harness.ts';

// The refusal matrix for the realm's own routes: one sample route for each
// way the realm's request pipeline treats a route (its posture: the options
// the route is registered with) at each level a request asks for, sent with
// every credential in every kind of realm. See `harness.ts`.

interface RealmProbe extends Probe {
  // The route the probe lands on, as `routeDescriptions()` names it: method,
  // media type and path pattern.
  lands: string;
}

const RUN_COMMIT_CHECK_PATH = '/_run-commit-check';

export const REALM_PROBES: RealmProbe[] = [
  // read
  {
    label: 'GET /_mtimes',
    lands: `GET ${SupportedMimeType.Mtimes} /_mtimes`,
    method: 'GET',
    path: '/_mtimes',
    accept: SupportedMimeType.Mtimes,
  },
  {
    label: 'GET /_info',
    lands: `GET ${SupportedMimeType.RealmInfo} /_info`,
    method: 'GET',
    path: '/_info',
    accept: SupportedMimeType.RealmInfo,
  },
  {
    label: 'GET card+json',
    lands: `GET ${SupportedMimeType.CardJson} /.*`,
    method: 'GET',
    path: '/person-1',
    accept: SupportedMimeType.CardJson,
  },
  {
    label: 'HEAD card+json',
    lands: `HEAD ${SupportedMimeType.CardJson} /.*`,
    method: 'HEAD',
    path: '/person-1',
    accept: SupportedMimeType.CardJson,
  },
  {
    label: 'QUERY /_search',
    lands: `QUERY ${SupportedMimeType.CardJson} /_search`,
    method: 'QUERY',
    path: '/_search',
    accept: SupportedMimeType.CardJson,
    body: 'not json',
  },
  {
    label: 'GET /_automations',
    lands: `GET ${SupportedMimeType.JSON} /_automations`,
    method: 'GET',
    path: '/_automations',
    accept: SupportedMimeType.JSON,
  },
  {
    label: 'GET a directory listing',
    lands: `GET ${SupportedMimeType.DirectoryListing} .*/`,
    method: 'GET',
    path: '/',
    accept: SupportedMimeType.DirectoryListing,
  },
  {
    label: "GET card+source of a card's document",
    lands: `GET ${SupportedMimeType.CardSource} /.*`,
    method: 'GET',
    path: '/person-1.json',
    accept: SupportedMimeType.CardSource,
  },
  {
    label: "HEAD card+source of a card's document",
    lands: `HEAD ${SupportedMimeType.CardSource} /.*`,
    method: 'HEAD',
    path: '/person-1.json',
    accept: SupportedMimeType.CardSource,
  },
  {
    label: 'GET /_capture/',
    lands: 'GET * *',
    method: 'GET',
    path: '/_capture/person-1',
    accept: 'image/png',
  },
  {
    label: 'POST /_capabilities',
    lands: `POST ${SupportedMimeType.JSON} /_capabilities`,
    method: 'POST',
    path: '/_capabilities',
    accept: SupportedMimeType.JSON,
    contentType: SupportedMimeType.JSON,
    body: 'not json',
  },
  {
    label: 'QUERY /_operations',
    lands: `QUERY ${SupportedMimeType.BoxelOperations} /_operations`,
    method: 'QUERY',
    path: '/_operations',
    accept: SupportedMimeType.BoxelOperations,
    contentType: SupportedMimeType.BoxelOperations,
    body: 'not json',
  },
  {
    // A `HEAD` in a bucket with no `HEAD` route of its own: the realm's
    // discovery answer.
    label: 'HEAD discovery',
    lands: `HEAD ${SupportedMimeType.JSON} /.*`,
    method: 'HEAD',
    path: '/person-1',
    accept: SupportedMimeType.JSON,
  },
  {
    label: 'GET /_readiness-check',
    lands: `GET ${SupportedMimeType.RealmInfo} /_readiness-check`,
    method: 'GET',
    path: '/_readiness-check',
    accept: SupportedMimeType.RealmInfo,
  },
  // write
  {
    label: 'PATCH card+json',
    lands: `PATCH ${SupportedMimeType.CardJson} /.+(?<!.json)`,
    method: 'PATCH',
    path: '/person-1',
    accept: SupportedMimeType.CardJson,
    body: 'not json',
  },
  {
    label: 'POST /_operations',
    lands: `POST ${SupportedMimeType.BoxelOperations} /_operations`,
    method: 'POST',
    path: '/_operations',
    accept: SupportedMimeType.BoxelOperations,
    contentType: SupportedMimeType.BoxelOperations,
    body: 'not json',
  },
  {
    label: 'POST /_atomic',
    lands: `POST ${SupportedMimeType.JSONAPI} /_atomic`,
    method: 'POST',
    path: '/_atomic',
    accept: SupportedMimeType.JSONAPI,
    body: '{}',
  },
  {
    label: `POST ${RUN_COMMIT_CHECK_PATH}`,
    lands: `POST ${SupportedMimeType.JSONAPI} ${RUN_COMMIT_CHECK_PATH}`,
    method: 'POST',
    path: RUN_COMMIT_CHECK_PATH,
    accept: SupportedMimeType.JSONAPI,
    body: 'not json',
  },
  {
    // Not `/_reindex`, which has the same posture but starts a reindex
    // whatever its body says.
    label: 'POST /_invalidate',
    lands: `POST ${SupportedMimeType.JSONAPI} /_invalidate`,
    method: 'POST',
    path: '/_invalidate',
    accept: SupportedMimeType.JSONAPI,
    body: 'not json',
  },
  {
    // No route takes it: the realm's fallback for a method it serves nothing
    // under.
    label: 'POST with no route',
    lands: 'POST * *',
    method: 'POST',
    path: '/sample.md',
    accept: 'text/plain',
    body: 'not json',
  },
  {
    label: 'POST /_session',
    lands: `POST ${SupportedMimeType.Session} /_session`,
    method: 'POST',
    path: '/_session',
    accept: SupportedMimeType.Session,
    body: 'not json',
  },
  // realm-owner
  {
    label: 'GET /_permissions',
    lands: `GET ${SupportedMimeType.Permissions} /_permissions`,
    method: 'GET',
    path: '/_permissions',
    accept: SupportedMimeType.Permissions,
  },
  {
    label: 'PATCH /_permissions',
    lands: `PATCH ${SupportedMimeType.Permissions} /_permissions`,
    method: 'PATCH',
    path: '/_permissions',
    accept: SupportedMimeType.Permissions,
    body: 'not json',
  },
];

// A route's posture as the matrix tells postures apart: the options it is
// registered with, and the level a request to it asks for.
function postureOf(description: DispatchDescription): string {
  let level =
    description.path === '/_permissions'
      ? 'administer'
      : description.path === '/_capabilities'
        ? 'read'
        : ['PUT', 'PATCH', 'POST', 'DELETE'].includes(description.method)
          ? 'write'
          : 'read';
  let flags = (
    [
      'consumesCoarseOutcome',
      'coarseReadOnly',
      'appliesArchivedSeal',
      'admitsVerifiedNonReaders',
      'grantableBytes',
      'operationalEndpoint',
      'aclOnly',
    ] as const
  ).filter((flag) => description[flag]);
  return `${level}: ${flags.join(', ') || 'no options'}`;
}

module(`refusal-matrix/${basename(import.meta.filename)}`, function (hooks) {
  setupCatalogTestSubset(hooks);
  let matrix = setupMatrixServer(hooks, import.meta.filename);
  let recording = new Recording('realm.json');

  hooks.before(async function () {
    await prepareCredentials();
  });

  hooks.after(function (assert) {
    recording.finish(assert);
  });

  for (let kind of REALM_KINDS) {
    test(`in the ${kind} realm, every credential on every sample route`, async function (assert) {
      let started = matrix.current();
      let tokens = await mintTokens(started);
      let all = credentials(() => tokens);
      let cells = REALM_PROBES.flatMap((probe) =>
        all.map((credential) => ({ probe, credential })),
      );
      // The matrix pins a warm realm's answers. The first request a realm
      // answers does work once that later ones don't, and logs it (a realm
      // policy is compiled then, with its warnings), so one request goes
      // first, unrecorded, and no cell's answer depends on the order cells
      // are sent in.
      await sendCell(
        started,
        {
          credential: all[0],
          probe: REALM_PROBES.find((p) => p.label === 'GET card+json')!,
          target: started.realms[kind],
          realmRoute: true,
        },
        tokens.secrets,
      );
      if (recording.reverse) {
        cells.reverse();
      }
      for (let { probe, credential } of cells) {
        let answer = await sendCell(
          started,
          { credential, probe, target: started.realms[kind], realmRoute: true },
          tokens.secrets,
        );
        recording.check(
          assert,
          { realm: kind, route: probe.label, credential: credential.label },
          answer,
        );
      }
    });
  }

  test('every realm posture at every level has a sample route', async function (assert) {
    let descriptions = matrix.current().realms.private.routeDescriptions();
    let byRoute = new Map(
      descriptions.map((d) => [`${d.method} ${d.mimeType} ${d.path}`, d]),
    );
    let sampled = new Set<string>();
    for (let probe of REALM_PROBES) {
      let description = byRoute.get(probe.lands);
      assert.ok(description, `${probe.label} lands on a registered route`);
      if (description) {
        sampled.add(postureOf(description));
      }
    }
    let unsampled = [...new Set(descriptions.map(postureOf))]
      .filter((posture) => !sampled.has(posture))
      .sort();
    assert.deepEqual(unsampled, [], 'no posture is left without a sample');
  });
});
