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

// Every refusal the matrix recorded (`realm.json`) that the refusal mapper
// words, read back into its reason by the mapper's inverse and worded again,
// gives the same status, body and refusal headers the recording holds. So a
// change to the mapper that moves a refusal's bytes fails here, against the
// recording, without a server. A recorded answer the inverse does not read
// is a route's own answer (a 400 for a body that isn't JSON, a 403 of the
// run-commit check), or one the escape hatch carries, and is left alone.

interface Recording {
  headers: Record<string, Record<string, string>>;
  answers: Record<
    string,
    { status: number; headers: string; body: string; logs: string[] }
  >;
  cells: Record<string, Record<string, Record<string, string>>>;
}

// The headers the mapper decides. The rest of a recorded answer's headers
// come from the realm server around the realm (CORS, caching, `vary`),
// which the mapper never sees.
const MAPPED_HEADERS = [
  'content-type',
  'www-authenticate',
  'x-boxel-realm-archived',
  'x-boxel-realm-url',
  'x-boxel-realm-public-readable',
];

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

function contextFor(headers: Record<string, string>): RequestContext {
  return {
    realm: { url: REALM, isPublished: false } as Realm,
    permissions:
      headers['x-boxel-realm-public-readable'] === 'true'
        ? { '*': ['read'] }
        : {},
  };
}

module(`refusal-matrix/${basename(import.meta.filename)}`, function () {
  let recording = JSON.parse(
    readFileSync(join(import.meta.dirname, 'realm.json'), 'utf8'),
  ) as Recording;

  test('every refusal the matrix recorded maps through the mapper to the same bytes', async function (assert) {
    let worded = 0;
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
      worded++;
      let response = httpResponseFor(
        {
          kind: 'final',
          reason: refusal.reason,
          requester: { kind: 'unidentified' },
          message: refusal.message ?? '',
        },
        { requestContext: contextFor(headers), challenge },
      );
      let cells = cellsAnswering(recording, id);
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
          MAPPED_HEADERS.map((name) => [name, response.headers.get(name)]),
        ),
        Object.fromEntries(
          MAPPED_HEADERS.map((name) => [name, headers[name] ?? null]),
        ),
        `${id} (${cells[0]}): the headers the mapper decides`,
      );
    }
    assert.ok(
      worded > 0,
      `the recording holds refusals the mapper words (${worded})`,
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
