import QUnit from 'qunit';
const { module, test } = QUnit;
import supertest from 'supertest';
import type { Response } from 'supertest';
import { basename, join } from 'path';
import fsExtra from 'fs-extra';
const { writeFileSync } = fsExtra;
import { logger, rri, type Realm } from '@cardstack/runtime-common';
import {
  requestDefinitionLookup,
  DEFINITION_RETRY_AFTER_SECONDS,
} from '@cardstack/runtime-common/card-operations';
import { FilterRefersToNonexistentTypeError } from '@cardstack/runtime-common/definition-lookup';
import {
  setupPermissionedRealmsCached,
  withRealmPath,
  type RealmRequest,
} from './helpers/index.ts';
import { resetCatalogRealms } from '../handlers/handle-fetch-catalog-realms.ts';
import type { PgAdapter } from '@cardstack/postgres';
import type { OAuthCaller } from '@cardstack/runtime-common/oauth-route-admission';
import { isRealmRefusal } from '@cardstack/mcp-server/src/realm-access';
import { inProcessRealmAccess } from '../lib/mcp-realm-access.ts';
import {
  MCP_RESOURCE_PATH,
  buildRegistry,
  type OAuthResource,
} from '../lib/oauth-provider/registry.ts';
import { resourcePath } from '../lib/oauth-provider/resource.ts';
import { requesterFromOAuthCaller } from '../realm-procedures/requester.ts';
import { inProcessHostFor } from './helpers/workspace-list.ts';

// A card read whose type's definition cannot be read just now (its module's
// prerender timed out, or the prerenderer was unavailable) says nothing about
// the card. It is answered as the retryable `Definition not ready` 503 a search
// gets, with `Retry-After`. A realm side-loading such a card as a cross-realm
// link passes the 503 on. A card that is missing or not indexed yet keeps its
// 404, and a link to one is not turned into a retryable 503.

const providerRealmURL = 'http://127.0.0.1:5541/test/';
const consumerRealmURL = 'http://127.0.0.1:5542/test/';

// A card source written straight to disk, so the realm has no index row for it.
const UNINDEXED_MODEL = {
  data: {
    type: 'card',
    attributes: { cardTitle: 'Pending' },
    meta: { adoptsFrom: { module: './model', name: 'Model' } },
  },
};

function adoptsFrom(module: string, name: string) {
  return { adoptsFrom: { module: rri(module), name } };
}

function linking(path: string) {
  return {
    data: {
      attributes: { cardTitle: `links ${path}` },
      relationships: {
        model: { links: { self: `${providerRealmURL}${path}` } },
      },
      meta: adoptsFrom('./holder', 'Holder'),
    },
  };
}

// The `serve time` lines the realm writes while `fn` runs. They go to the
// named `perf` logger at debug, so a tap on its method factory sees them, and
// its level is held at debug for the duration so LOG_LEVELS cannot hide them.
async function serveTimeLinesDuring(
  fn: () => Promise<void>,
): Promise<string[]> {
  let log = logger('perf');
  let lines: string[] = [];
  let originalFactory = log.methodFactory;
  let originalLevel = log.getLevel();
  log.methodFactory = (methodName, level, loggerName) => {
    let raw = originalFactory(methodName, level, loggerName);
    return (...args: unknown[]) => {
      let line = args.map(String).join(' ');
      if (methodName === 'debug' && line.startsWith('serve time:')) {
        lines.push(line);
      }
      raw(...args);
    };
  };
  // Rebinds the logger's methods, which is what puts the tap in place.
  log.setLevel('debug');
  try {
    await fn();
  } finally {
    log.methodFactory = originalFactory;
    log.setLevel(originalLevel);
  }
  return lines;
}

module(basename(import.meta.filename), function (hooks) {
  let provider: Realm;
  let providerPath: string;
  let dbAdapter: PgAdapter;
  let providerRequest: RealmRequest;
  let consumerRequest: RealmRequest;
  let restore: (() => void) | undefined;

  setupPermissionedRealmsCached(hooks, {
    realms: [
      {
        realmURL: providerRealmURL,
        permissions: {
          '*': ['read', 'write', 'realm-owner'],
          '@node-test_realm:localhost': ['read', 'realm-owner'],
        },
        fileSystem: {
          'model.gts': `
            import { CardDef, field, contains } from "@cardstack/base/card-api";
            import StringField from "@cardstack/base/string";

            export class Model extends CardDef {
              @field cardTitle = contains(StringField);
            }
          `,
          'model-1.json': {
            data: {
              attributes: { cardTitle: 'Model 1' },
              meta: adoptsFrom('./model', 'Model'),
            },
          },
        },
      },
      {
        realmURL: consumerRealmURL,
        permissions: {
          '*': ['read', 'write', 'realm-owner'],
          '@node-test_realm:localhost': ['read', 'realm-owner'],
        },
        fileSystem: {
          'holder.gts': `
            import { CardDef, field, contains, linksTo } from "@cardstack/base/card-api";
            import StringField from "@cardstack/base/string";

            export class Holder extends CardDef {
              @field cardTitle = contains(StringField);
              @field model = linksTo(CardDef);
            }
          `,
          'holds-model.json': linking('model-1'),
          'holds-missing.json': linking('no-such-model'),
          'holds-unindexed.json': linking('unindexed-model'),
        },
      },
    ],
    onRealmSetup({ realms, dbAdapter: adapter }) {
      dbAdapter = adapter;
      let [providerFixture, consumerFixture] = realms.slice(-2);
      provider = providerFixture.realm;
      providerPath = providerFixture.realmPath;
      providerRequest = withRealmPath(
        supertest(providerFixture.realmHttpServer),
        new URL(providerRealmURL),
      );
      consumerRequest = withRealmPath(
        supertest(consumerFixture.realmHttpServer),
        new URL(consumerRealmURL),
      );
    },
  });

  hooks.afterEach(function () {
    restore?.();
    restore = undefined;
    resetCatalogRealms();
  });

  // Makes the provider realm's lookups of `Model` fail as the realm's own
  // lookup does when the module's prerender timed out, until the returned
  // `recover` is called. The failure enters beneath the request path's
  // lookup, where the realm's lookup raises it.
  function failModelLookups(): { recover: () => void } {
    // The realm hands its operation core the request path's lookup, which
    // refuses rather than answering undefined.
    let lookup = provider.operationCore.definitionLookup as ReturnType<
      typeof requestDefinitionLookup
    >;
    let original = {
      lookupDefinition: lookup.lookupDefinition,
      lookupDefinitionEntry: lookup.lookupDefinitionEntry,
    };
    let failing = true;
    let fails = (codeRef: { name: string }) =>
      failing && codeRef.name === 'Model';
    let failingLookup = requestDefinitionLookup({
      lookupDefinition: async (codeRef) => {
        if (fails(codeRef)) {
          throw new FilterRefersToNonexistentTypeError(codeRef, {
            transient: true,
          });
        }
        return await original.lookupDefinition.call(lookup, codeRef);
      },
      lookupDefinitionEntry: async (codeRef) => {
        if (fails(codeRef)) {
          throw new FilterRefersToNonexistentTypeError(codeRef, {
            transient: true,
          });
        }
        return await original.lookupDefinitionEntry.call(lookup, codeRef);
      },
    });
    lookup.lookupDefinition = failingLookup.lookupDefinition;
    lookup.lookupDefinitionEntry = failingLookup.lookupDefinitionEntry;
    restore = () => {
      lookup.lookupDefinition = original.lookupDefinition;
      lookup.lookupDefinitionEntry = original.lookupDefinitionEntry;
    };
    return {
      recover: () => {
        failing = false;
      },
    };
  }

  function assertDefinitionNotReady(assert: Assert, response: Response) {
    assert.strictEqual(response.status, 503, `HTTP 503: ${response.text}`);
    assert.strictEqual(
      response.headers['retry-after'],
      String(DEFINITION_RETRY_AFTER_SECONDS),
      'says when to retry',
    );
    assert.strictEqual(
      response.body.errors?.[0]?.title,
      'Definition not ready',
    );
    assert.notOk(
      response.body.errors?.[0]?.awaitingIndex,
      'not told the card is awaiting indexing',
    );
  }

  test('a card whose type definition cannot be read just now answers 503, then serves once it can', async function (assert) {
    let { recover } = failModelLookups();
    let refused = await providerRequest
      .get('/model-1')
      .set('Accept', 'application/vnd.card+json');
    assertDefinitionNotReady(assert, refused);

    let conditional = await providerRequest
      .get('/model-1')
      .set('Accept', 'application/vnd.card+json')
      .set('If-None-Match', '"stale-etag"');
    assertDefinitionNotReady(assert, conditional);

    recover();
    let served = await providerRequest
      .get('/model-1')
      .set('Accept', 'application/vnd.card+json');
    assert.strictEqual(served.status, 200, `HTTP 200: ${served.text}`);
    assert.strictEqual(served.body.data.attributes.cardTitle, 'Model 1');
  });

  // `/mcp` reads the card through the same procedure, and is told it is
  // unavailable for now, in the 503's words.
  test('an /mcp read of a card whose type definition cannot be read just now is unavailable, then reads once it can', async function (assert) {
    let origin = new URL(providerRealmURL).origin;
    let mcp = buildRegistry(origin).find(
      (resource) => resourcePath(resource) === MCP_RESOURCE_PATH,
    ) as OAuthResource;
    let oauthCaller: OAuthCaller = {
      user: '@mcp-reader:localhost',
      userId: 'mcp-reader',
      grantId: 'unused',
      clientId: 'test-client',
      scopes: ['boxel:read'],
      grantCreatedAt: 1_700_000_000,
    };
    let caller = {
      scopes: oauthCaller.scopes,
      oauthCaller,
      requester: requesterFromOAuthCaller(oauthCaller, mcp),
      callId: 'test-call',
    };
    let access = inProcessRealmAccess(
      inProcessHostFor(dbAdapter, origin, async (url) =>
        String(url).startsWith(providerRealmURL) ? provider : undefined,
      ),
    );
    let url = `${providerRealmURL}model-1`;

    let { recover } = failModelLookups();
    let refused = await access.readCard({ url }, caller);
    assert.true(isRealmRefusal(refused), JSON.stringify(refused));
    assert.strictEqual((refused as { refused: string }).refused, 'unavailable');
    assert.true(
      (refused as { message: string }).message.startsWith(
        'Definition not ready: ',
      ),
      (refused as { message: string }).message,
    );

    recover();
    let read = await access.readCard({ url }, caller);
    assert.false(isRealmRefusal(read), JSON.stringify(read));
    assert.strictEqual(
      (
        read as unknown as {
          document: { data: { attributes: { cardTitle: string } } };
        }
      ).document.data.attributes.cardTitle,
      'Model 1',
    );
  });

  test('a card whose cross-realm link cannot be read just now answers 503, then serves once it can', async function (assert) {
    let { recover } = failModelLookups();
    let refused = await consumerRequest
      .get('/holds-model')
      .set('Accept', 'application/vnd.card+json');
    assertDefinitionNotReady(assert, refused);

    recover();
    let served = await consumerRequest
      .get('/holds-model')
      .set('Accept', 'application/vnd.card+json');
    assert.strictEqual(served.status, 200, `HTTP 200: ${served.text}`);
    let linked = (served.body.included ?? []).find(
      (resource: { id: string }) =>
        resource.id === `${providerRealmURL}model-1`,
    );
    assert.strictEqual(linked?.attributes?.cardTitle, 'Model 1');
  });

  test('a card read that answers 503 still logs its serve time', async function (assert) {
    let { recover } = failModelLookups();
    let refused: Response | undefined;
    let lines = await serveTimeLinesDuring(async () => {
      refused = await consumerRequest
        .get('/holds-model')
        .set('Accept', 'application/vnd.card+json');
    });
    recover();
    assertDefinitionNotReady(assert, refused!);
    // The link's own read, on the provider realm, logs its line too.
    let consumerLines = lines
      .map((line) => line.replace(/^serve time: \d+ms/, 'serve time: Nms'))
      .filter((line) => line.includes(consumerRealmURL));
    assert.deepEqual(
      consumerLines,
      [
        `serve time: Nms - GET ${consumerRealmURL}holds-model application/vnd.card+json`,
      ],
      'the read logs one serve-time line though it threw',
    );
  });

  test('a card that is not there, or not indexed yet, keeps its 404', async function (assert) {
    writeFileSync(
      join(providerPath, 'unindexed-model.json'),
      JSON.stringify(UNINDEXED_MODEL),
    );

    let missing = await providerRequest
      .get('/no-such-model')
      .set('Accept', 'application/vnd.card+json');
    assert.strictEqual(missing.status, 404, `HTTP 404: ${missing.text}`);
    assert.strictEqual(missing.body.errors?.[0]?.awaitingIndex, undefined);

    let unindexed = await providerRequest
      .get('/unindexed-model')
      .set('Accept', 'application/vnd.card+json');
    assert.strictEqual(unindexed.status, 404, `HTTP 404: ${unindexed.text}`);
    assert.true(unindexed.body.errors?.[0]?.awaitingIndex);
  });

  test('a link to a card that is not there, or not indexed yet, is answered as before', async function (assert) {
    writeFileSync(
      join(providerPath, 'unindexed-model.json'),
      JSON.stringify(UNINDEXED_MODEL),
    );
    for (let path of ['/holds-missing', '/holds-unindexed']) {
      let response = await consumerRequest
        .get(path)
        .set('Accept', 'application/vnd.card+json');
      assert.notStrictEqual(
        response.status,
        503,
        `${path} is not told to retry: ${response.status} ${response.text}`,
      );
      assert.strictEqual(
        response.headers['retry-after'],
        undefined,
        `${path} carries no Retry-After`,
      );
    }
  });
});
