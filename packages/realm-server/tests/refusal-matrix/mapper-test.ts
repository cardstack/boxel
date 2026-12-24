import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { readFileSync } from 'fs';
import { join } from 'path';
import type { Realm, RequestContext } from '@cardstack/runtime-common/realm';
import {
  httpResponseFor,
  refusalFromHttpResponse,
  type ChallengeWording,
} from '@cardstack/runtime-common/realm-procedures/http';
import {
  boxelApiResource,
  buildRegistry,
} from '../../lib/oauth-provider/registry.ts';
import { bearerChallenge } from '../../lib/oauth-provider/resource.ts';
import { withDisclosure } from '@cardstack/runtime-common/realm-procedures/disclose';

// Every refusal the matrix recorded (`realm.json`) that the refusal mapper
// words, read back into its reason by the mapper's inverse and worded again,
// gives the same status, body and refusal headers the recording holds. So a
// change to the mapper that moves a refusal's bytes fails here, against the
// recording, without a server. A recorded answer the inverse does not read
// is a route's own answer (a 400 for a body that isn't JSON), or one worded
// as a route words its own (a 404, the discovery answer, a run route's
// refusal of a caller that isn't a run), and is left alone.

interface Recording {
  headers: Record<string, Record<string, string>>;
  answers: Record<
    string,
    { status: number; headers: string; body: string; logs: string[] }
  >;
  cells: Record<string, Record<string, Record<string, string>>>;
}

// The headers the mapper decides, itself or through `createResponse`. The
// rest of a recorded answer's headers come from the realm server around the
// realm (CORS, caching), which the mapper never sees.
const MAPPED_HEADERS = [
  'content-type',
  'www-authenticate',
  'x-boxel-realm-archived',
  'x-boxel-realm-url',
  'x-boxel-realm-public-readable',
  'access-control-expose-headers',
  'vary',
];

// What the realm server's CORS middleware writes where the mapper's response
// leaves the header unset: a bare refusal reaches the wire with these, and
// one the mapper words through `createResponse` keeps its own.
const SERVER_FILLS: Record<string, string> = {
  vary: 'Origin',
  'access-control-expose-headers':
    'ETag, Location, Retry-After, Content-Range, Accept-Ranges, Content-Length, Content-Disposition, X-Boxel-Live-Search-Cache, WWW-Authenticate',
};

// The realms whose ACL lets anyone read (`permissionsOf` in `harness.ts`).
const PUBLIC_REALMS = ['public', 'archived-public'];

// How many of the recording's answers the inverse reads, by reason, or by
// the mask Disclose put on it: the coverage this test gives. A change to the
// recording or to the inverse that moves these is a deliberate one,
// re-counted here.
const WORDED: Record<string, number> = {
  'authentication-required': 1283,
  archived: 169,
  'token-refused': 202,
  forbidden: 166,
  'insufficient-scope': 146,
  'shown as sign-in': 24,
};

// The recording names the realm `<realm>/` and the server `<origin>`. The
// challenge is worded as the realm server words it for the Boxel API.
const REALM = '<realm>/';
const ORIGIN = 'http://realm-server.test';
const registry = buildRegistry(ORIGIN);
const challenge: ChallengeWording = (options) =>
  bearerChallenge(ORIGIN, boxelApiResource(registry, ORIGIN), options).replace(
    ORIGIN,
    '<origin>',
  );

// A request context as the pipeline leaves it in the realm the answer was
// recorded in. An answer shared by several realms is the same bytes in each,
// so any of them serves.
function contextFor(cells: string[]): RequestContext {
  let realms = cells.map((cell) => cell.split(' | ')[0]);
  return withDisclosure({
    realm: { url: REALM, isPublished: false } as Realm,
    permissions: realms.some((realm) => PUBLIC_REALMS.includes(realm))
      ? { '*': ['read'] }
      : {},
  });
}

module(`refusal-matrix/${basename(import.meta.filename)}`, function () {
  let recording = JSON.parse(
    readFileSync(join(import.meta.dirname, 'realm.json'), 'utf8'),
  ) as Recording;

  test('every refusal the matrix recorded maps through the mapper to the same bytes', async function (assert) {
    let worded: Record<string, number> = {};
    for (let [id, answer] of Object.entries(recording.answers)) {
      let headers = recording.headers[answer.headers];
      let recorded = new Response(answer.body, {
        status: answer.status,
        headers,
      });
      let refusal = await refusalFromHttpResponse(recorded);
      if (!refusal) {
        continue;
      }
      let key = refusal.shown
        ? `shown as ${refusal.shown.as}`
        : refusal.reason.code;
      worded[key] = (worded[key] ?? 0) + 1;
      let cells = cellsAnswering(recording, id);
      let response = httpResponseFor(
        {
          refusal: true,
          kind: 'final',
          reason: refusal.reason,
          ...(refusal.shown ? { shown: refusal.shown } : {}),
          requester: { kind: 'unidentified' },
          message: refusal.message ?? '',
        },
        { requestContext: contextFor(cells), challenge },
      );
      assert.strictEqual(
        response.status,
        answer.status,
        `${id} (${cells[0]}): status`,
      );
      assert.strictEqual(
        await response.text(),
        answer.body,
        `${id} (${cells[0]}): body`,
      );
      assert.deepEqual(
        Object.fromEntries(
          MAPPED_HEADERS.map((name) => [
            name,
            response.headers.get(name) ?? SERVER_FILLS[name] ?? null,
          ]),
        ),
        Object.fromEntries(
          MAPPED_HEADERS.map((name) => [name, headers[name] ?? null]),
        ),
        `${id} (${cells[0]}): the headers the mapper decides, and the server's fills where it leaves one unset`,
      );
    }
    assert.deepEqual(
      worded,
      WORDED,
      'the inverse reads as many of the recorded answers as it did, by reason',
    );
  });
});

function cellsAnswering(recording: Recording, id: string): string[] {
  let cells: string[] = [];
  for (let [realm, routes] of Object.entries(recording.cells)) {
    for (let [route, byCredential] of Object.entries(routes)) {
      for (let [credential, answerId] of Object.entries(byCredential)) {
        if (answerId === id) {
          cells.push(`${realm} | ${route} | ${credential}`);
        }
      }
    }
  }
  return cells;
}
