import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { RealmPaths, SupportedMimeType } from '@cardstack/runtime-common';
import type { DispatchDescription } from '@cardstack/runtime-common/realm';
import { setupCatalogTestSubset } from '../helpers/catalog-test-subset.ts';
import {
  prepareCredentials,
  REALM_KINDS,
  Recording,
  runMatrix,
  setupMatrixServer,
  type Probe,
  MATRIX_FILE_SIZE_LIMIT_BYTES,
} from './harness.ts';

// The refusal matrix for the realm's own routes: one sample route for each
// way the realm's request pipeline treats a route (its posture: the options
// the route is registered with) at each level a request asks for, sent with
// every credential in every kind of realm. See `harness.ts`.

interface RealmProbe extends Probe {
  // The route the probe lands on, as `routeDescriptions()` names it: method,
  // media type and path pattern. Left out for a probe the realm answers on its
  // path alone, from a dispatch the list doesn't name.
  lands?: string;
}

const RUN_COMMIT_CHECK_PATH = '/_run-commit-check';
const RUN_STATE_PATH = '/_run-state';
const RUN_LOG_PATH = '/_run-log';

const REALM_PROBES: RealmProbe[] = [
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
    label: 'QUERY /_info',
    lands: `QUERY ${SupportedMimeType.RealmInfo} /_info`,
    method: 'QUERY',
    path: '/_info',
    accept: SupportedMimeType.RealmInfo,
  },
  {
    label: 'GET /_host-routes',
    lands: `GET ${SupportedMimeType.JSON} /_host-routes`,
    method: 'GET',
    path: '/_host-routes',
    accept: SupportedMimeType.JSON,
  },
  {
    label: 'GET /_publishability',
    lands: `GET ${SupportedMimeType.JSONAPI} /_publishability`,
    method: 'GET',
    path: '/_publishability',
    accept: SupportedMimeType.JSONAPI,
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
    // A search must be sent as `QUERY`, so a caller the realm admits is
    // answered with the route's own refusal of the method and nothing is
    // searched.
    label: 'GET /_search',
    lands: `GET ${SupportedMimeType.CardJson} /_search`,
    method: 'GET',
    path: '/_search',
    accept: SupportedMimeType.CardJson,
  },
  {
    // Whitespace only, so a caller the realm admits is answered with the
    // route's own refusal of an empty source and no lint runs.
    label: 'QUERY /_lint',
    lands: `QUERY ${SupportedMimeType.JSON} /_lint`,
    method: 'QUERY',
    path: '/_lint',
    accept: SupportedMimeType.JSON,
    body: '  ',
  },
  {
    // A write no index job carries, so a caller the policy judges is answered
    // as for a write of their own that changed nothing.
    label: 'GET /_indexing-errors?touchedBy',
    lands: `GET ${SupportedMimeType.JSONAPI} /_indexing-errors`,
    method: 'GET',
    path: '/_indexing-errors?touchedBy=refusal-matrix-write&waitMs=0',
    accept: SupportedMimeType.JSONAPI,
  },
  {
    label: 'GET /_automations',
    lands: `GET ${SupportedMimeType.JSON} /_automations`,
    method: 'GET',
    path: '/_automations',
    accept: SupportedMimeType.JSON,
  },
  {
    // Not `/_run-admission`, which has the same posture but checks the run's
    // operations.
    label: `GET ${RUN_STATE_PATH}`,
    lands: `GET ${SupportedMimeType.JSONAPI} ${RUN_STATE_PATH}`,
    method: 'GET',
    path: RUN_STATE_PATH,
    accept: SupportedMimeType.JSONAPI,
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
    // A name with no extension of its own: a reader is redirected to the
    // file it resolves to, and a caller the policy judges reads it as named.
    label: 'GET card+source of a name with no extension',
    lands: `GET ${SupportedMimeType.CardSource} /.*`,
    method: 'GET',
    path: '/person-1',
    accept: SupportedMimeType.CardSource,
  },
  {
    label: 'GET card+source of a file that is not there',
    lands: `GET ${SupportedMimeType.CardSource} /.*`,
    method: 'GET',
    path: '/no-such-file.gts',
    accept: SupportedMimeType.CardSource,
  },
  {
    // The realm root names no file, so no `readSource` grant reaches it.
    label: 'GET card+source of the realm root',
    lands: `GET ${SupportedMimeType.CardSource} /.*`,
    method: 'GET',
    path: '/',
    accept: SupportedMimeType.CardSource,
  },
  {
    label: 'HEAD card+source of the realm root',
    lands: `HEAD ${SupportedMimeType.CardSource} /.*`,
    method: 'HEAD',
    path: '/',
    accept: SupportedMimeType.CardSource,
  },
  {
    label: 'GET card+source of the permissions path',
    lands: `GET ${SupportedMimeType.CardSource} /.*`,
    method: 'GET',
    path: '/_permissions',
    accept: SupportedMimeType.CardSource,
  },
  {
    label: 'HEAD card+source of the permissions path',
    lands: `HEAD ${SupportedMimeType.CardSource} /.*`,
    method: 'HEAD',
    path: '/_permissions',
    accept: SupportedMimeType.CardSource,
  },
  {
    // A source read of a hashed stylesheet's URL is answered by the
    // stylesheet serve, on its path alone. No stylesheet has this hash.
    label: 'GET card+source of a hashed stylesheet',
    lands: 'GET * /_scoped-css/*',
    method: 'GET',
    path: `/_scoped-css/person.gts.md5-${'0'.repeat(32)}.glimmer-scoped.css`,
    accept: SupportedMimeType.CardSource,
  },
  {
    // No route takes it: the realm's fallback file and module serve.
    label: 'GET a file with no route',
    lands: 'GET * *',
    method: 'GET',
    path: '/sample.md',
    accept: 'text/plain',
  },
  {
    label: 'HEAD a file with no route',
    lands: 'HEAD * *',
    method: 'HEAD',
    path: '/sample.md',
    accept: 'text/plain',
  },
  {
    label: 'GET the realm root with no route',
    lands: 'GET * *',
    method: 'GET',
    path: '/',
    accept: 'text/plain',
  },
  {
    label: 'GET /_capture/',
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
  // The card and file views, each served from a procedure, and the
  // permissions path's twin of each that answers a path.
  {
    label: 'GET card+html',
    lands: `GET ${SupportedMimeType.CardHtml} /.*`,
    method: 'GET',
    path: '/person-1',
    accept: SupportedMimeType.CardHtml,
  },
  {
    label: 'GET card+html of the permissions path',
    lands: `GET ${SupportedMimeType.CardHtml} /.*`,
    method: 'GET',
    path: '/_permissions',
    accept: SupportedMimeType.CardHtml,
  },
  {
    label: 'GET file-meta+html',
    lands: `GET ${SupportedMimeType.FileMetaHtml} /.*`,
    method: 'GET',
    path: '/sample.md',
    accept: SupportedMimeType.FileMetaHtml,
  },
  {
    label: 'GET file-meta+html of the permissions path',
    lands: `GET ${SupportedMimeType.FileMetaHtml} /.*`,
    method: 'GET',
    path: '/_permissions',
    accept: SupportedMimeType.FileMetaHtml,
  },
  {
    label: 'GET markdown',
    lands: `GET ${SupportedMimeType.Markdown} /.*`,
    method: 'GET',
    path: '/person-1',
    accept: SupportedMimeType.Markdown,
  },
  {
    label: 'GET markdown of the permissions path',
    lands: `GET ${SupportedMimeType.Markdown} /.*`,
    method: 'GET',
    path: '/_permissions',
    accept: SupportedMimeType.Markdown,
  },
  {
    label: 'GET file-meta',
    lands: `GET ${SupportedMimeType.FileMeta} /.*`,
    method: 'GET',
    path: '/sample.md',
    accept: SupportedMimeType.FileMeta,
  },
  {
    label: 'GET file-meta of the permissions path',
    lands: `GET ${SupportedMimeType.FileMeta} /.*`,
    method: 'GET',
    path: '/_permissions',
    accept: SupportedMimeType.FileMeta,
  },
  {
    label: 'GET /_types',
    lands: `GET ${SupportedMimeType.CardTypeSummary} /_types`,
    method: 'GET',
    path: '/_types',
    accept: SupportedMimeType.CardTypeSummary,
  },
  {
    label: 'GET /_dependencies',
    lands: `GET ${SupportedMimeType.JSONAPI} /_dependencies`,
    method: 'GET',
    path: '/_dependencies?url=person-1',
    accept: SupportedMimeType.JSONAPI,
  },
  {
    label: 'GET /_card-dependencies',
    lands: `GET ${SupportedMimeType.CardDependencies} /_card-dependencies`,
    method: 'GET',
    path: '/_card-dependencies?url=person-1',
    accept: SupportedMimeType.CardDependencies,
  },
  {
    label: 'HEAD discovery of the permissions path',
    lands: `HEAD ${SupportedMimeType.JSON} /.*`,
    method: 'HEAD',
    path: '/_permissions',
    accept: SupportedMimeType.JSON,
  },
  {
    label: 'HEAD /_readiness-check',
    lands: `HEAD ${SupportedMimeType.JSON} /_readiness-check`,
    method: 'HEAD',
    path: '/_readiness-check',
    accept: SupportedMimeType.JSON,
  },
  {
    label: 'HEAD /_search',
    lands: `HEAD ${SupportedMimeType.CardJson} /_search`,
    method: 'HEAD',
    path: '/_search',
    accept: SupportedMimeType.CardJson,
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
    label: 'POST card+json',
    lands: `POST ${SupportedMimeType.CardJson} (/|/.+/)`,
    method: 'POST',
    path: '/',
    accept: SupportedMimeType.CardJson,
    body: 'not json',
  },
  {
    // A card that doesn't exist, so a caller who may delete it deletes
    // nothing.
    label: 'DELETE card+json',
    lands: `DELETE ${SupportedMimeType.CardJson} /|/.+(?<!.json)`,
    method: 'DELETE',
    path: '/no-such-card',
    accept: SupportedMimeType.CardJson,
  },
  {
    // One byte more than the realm takes for a file, so a caller the realm
    // clears is refused for its size and writes nothing.
    label: 'POST card+source',
    lands: `POST ${SupportedMimeType.CardSource} /.*`,
    method: 'POST',
    path: '/sample.md',
    accept: SupportedMimeType.CardSource,
    contentType: 'text/markdown',
    body: 'x'.repeat(MATRIX_FILE_SIZE_LIMIT_BYTES + 1),
  },
  {
    label: 'POST octet-stream',
    lands: `POST ${SupportedMimeType.OctetStream} /.*`,
    method: 'POST',
    path: '/sample.md',
    accept: SupportedMimeType.OctetStream,
    contentType: SupportedMimeType.OctetStream,
    body: 'x'.repeat(MATRIX_FILE_SIZE_LIMIT_BYTES + 1),
  },
  {
    // A file that doesn't exist, so a caller who may delete it deletes
    // nothing.
    label: 'DELETE card+source',
    lands: `DELETE ${SupportedMimeType.CardSource} /.+`,
    method: 'DELETE',
    path: '/no-such-file.md',
    accept: SupportedMimeType.CardSource,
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
    label: `POST ${RUN_LOG_PATH}`,
    lands: `POST ${SupportedMimeType.JSONAPI} ${RUN_LOG_PATH}`,
    method: 'POST',
    path: RUN_LOG_PATH,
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
  let { posture } = description.descriptor;
  let flags: string[] = (
    [
      'consumesCoarseOutcome',
      'coarseReadOnly',
      'appliesArchivedSeal',
      'admitsVerifiedNonReaders',
      'operationalEndpoint',
      'aclOnly',
      'takesRunWrites',
      'admitsOnlyModuleWriters',
      'admitsOnlyOwnWriteReports',
      'vouchesSession',
    ] as const
  ).filter((flag) => posture[flag]);
  // Which runs a route only a run may call admits.
  if (posture.admitsOnlyRuns) {
    flags.push(`admitsOnlyRuns ${posture.admitsOnlyRuns.from}`);
  }
  // What a route admits a caller who isn't signed in for, in full: routes that
  // differ only in that are different postures.
  if (posture.anonymous) {
    flags.push(`anonymous ${JSON.stringify(posture.anonymous)}`);
  }
  if (posture.headAsksRead) {
    flags.push(`headAsksRead ${JSON.stringify(posture.headAsksRead)}`);
  }
  return `${level}: ${flags.join(', ') || 'no options'}`;
}

module(`refusal-matrix/${basename(import.meta.filename)}`, function (hooks) {
  setupCatalogTestSubset(hooks);
  let matrix = setupMatrixServer(hooks, import.meta.filename);
  let recording = new Recording('realm.json', REALM_KINDS);

  hooks.before(async function () {
    await prepareCredentials();
  });

  hooks.after(function (assert) {
    recording.finish(assert);
  });

  for (let kind of REALM_KINDS) {
    test(`in the ${kind} realm, every credential on every sample route`, async function (assert) {
      await runMatrix(assert, {
        started: matrix.current(),
        recording,
        probes: REALM_PROBES,
        target: kind,
        cellRealm: kind,
        realmRoute: true,
      });
    });
  }

  test('every realm posture at every level has a sample route', async function (assert) {
    let descriptions = matrix.current().realms.private.routeDescriptions();
    let byRoute = new Map(
      descriptions.map((d) => [`${d.method} ${d.mimeType} ${d.path}`, d]),
    );
    let realm = matrix.current().realms.private;
    let sampled = new Set<string>();
    for (let probe of REALM_PROBES) {
      // Asks the realm where the probe's request goes, so a route added or
      // changed later that captures it fails here rather than leaving the
      // probe sampling some other posture.
      let route = realm.routeFor(
        new Request(
          new RealmPaths(new URL(realm.url)).fileURL(
            probe.path.replace(/^\//, ''),
          ),
          {
            method: probe.method,
            headers: {
              ...(probe.accept ? { Accept: probe.accept } : {}),
              ...(probe.contentType
                ? { 'Content-Type': probe.contentType }
                : {}),
            },
          },
        ),
      );
      let reached = route
        ? `${route.method} ${route.mimeType} ${route.path}`
        : undefined;
      assert.strictEqual(
        reached,
        probe.lands,
        `${probe.label} is dispatched to the route it says it lands on`,
      );
      let description = probe.lands ? byRoute.get(probe.lands) : undefined;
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
