import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import supertest from 'supertest';
import {
  LINT_FILENAME_HEADER,
  SupportedMimeType,
  encodeLintFilename,
  rri,
  type Query,
  type Realm,
} from '@cardstack/runtime-common';
import { CLIENT_IP_HEADER } from '@cardstack/runtime-common/anonymous-access';
import {
  ClearFailed,
  noLimits,
} from '@cardstack/runtime-common/realm-procedures/contract';
import { listDirectory } from '@cardstack/runtime-common/realm-procedures/procedures/list-directory';
import type { Requester } from '@cardstack/runtime-common/realm-procedures/requester';
import type {
  AtomicWriteOperation,
  RealmAccess,
  RealmAccessCall,
  SearchEntriesInput,
} from '@cardstack/mcp-server/src/realm-access';
import type { RealmServerMcpCaller } from '../../lib/mcp-telemetry.ts';
import { inProcessRealmAccess } from '../../lib/mcp-realm-access.ts';
import { resolveOAuthAccessToken } from '../../lib/oauth-provider/lookup.ts';
import {
  MCP_RESOURCE_PATH,
  buildRegistry,
  oauthIssuer,
  type OAuthResource,
} from '../../lib/oauth-provider/registry.ts';
import { resourcePath } from '../../lib/oauth-provider/resource.ts';
import { requesterFromOAuthCaller } from '../../realm-procedures/requester.ts';
import { entryQueryOfCardQuery } from '../../realm-procedures/procedures/search-entries.ts';
import { insertBoxelApiAccessToken } from '../server-endpoints/helpers.ts';
import { inProcessHostFor } from '../helpers/workspace-list.ts';
import { setupCatalogTestSubset } from '../helpers/catalog-test-subset.ts';
import { warmLintThread } from '../helpers/lint-thread.ts';
import {
  MATRIX_FILE_SIZE_LIMIT_BYTES,
  mintTokens,
  policyCard,
  prepareCredentials,
  setupMatrixServer,
  READER,
  STRANGER,
  WRITER,
  REALM_KINDS,
  realmURLOf,
  type MatrixServer,
  type MintedTokens,
  type RealmKind,
} from '../refusal-matrix/harness.ts';
import { compareCell, normalizer, sideDuring, type Side } from './harness.ts';

// A route served from a procedure, and the connector's `RealmAccess` call that
// shares it, answer alike (ADR 055 §1.5, ADR 057 §1.1): for each caller,
// call and realm, what the route's procedure answered (`Executed`: the result
// beside the clearance it ran under, or the refusal) equals what the
// connector's did, before either encodes it (`harness.ts`).
//
// The realms are the refusal matrix's: private, public, archived (private
// and public), and one whose policy admits anonymous readers and lets the
// stranger read, read source and update its people. The callers are those
// `/mcp` carries, each a Boxel API OAuth caller: the owner with a read-only
// grant and with a write grant, and a reader, a writer and the stranger with
// a write grant. The route gets the token as a bearer; the connector gets the
// caller `/mcp`'s controller resolves it to. Callers `/mcp` never carries
// (nobody, a delegated session) have no connector side; the last test pins
// that the realm refuses to run a call for them that way.
//
// A write lands under a directory of each side's own, so one side's write
// never meets the other's, and the directory is named alike when the two
// are compared.

// Which `RealmAccess` calls the table has rows for, and why each other call
// has none. A call added to `RealmAccess` fails to compile here until it is
// given rows or a reason.
const COVERAGE: Record<RealmAccessCall, 'covered' | { leftOut: string }> = {
  listWorkspaces: 'covered',
  searchCards: 'covered',
  searchEntries: 'covered',
  readCard: 'covered',
  readFile: 'covered',
  listDirectory: 'covered',
  runOperations: 'covered',
  atomicWrite: 'covered',
  writeSource: 'covered',
  writeBinary: 'covered',
  deleteCard: 'covered',
  deleteFile: 'covered',
  lint: 'covered',
  checkCapabilities: 'covered',
  indexingErrors: 'covered',
  readDefinition: {
    leftOut:
      "`GET /_definition` is not in the Boxel API's route map, so it refuses a Boxel API OAuth caller the connector admits (`route-not-mapped`)",
  },
  prerenderModule: {
    leftOut:
      "`POST /_prerender-module` is not in the Boxel API's route map, so it refuses a Boxel API OAuth caller the connector admits (`route-not-mapped`)",
  },
  capture: {
    leftOut:
      'each cell renders in a prerender tab, which the realm-server tests of `/_capture` and the `capture` tool cover',
  },
  createWorkspace: {
    leftOut:
      'each cell creates a realm, which the realm-server tests of `/_create-realm` and the `createWorkspace` tool cover',
  },
};
void COVERAGE;

// The cards the realms hold, by the type their module exports.
const PERSON = (realm: string) => ({
  module: rri(`${realm}person`),
  name: 'Person',
});

// The two procedures the federated search runs under.
const SEARCHES = ['searchEntries', 'searchCards'];

// The realm a cross-realm search names besides the one in the cell.
function otherRealm(kind: RealmKind): RealmKind {
  return kind === 'public' ? 'private' : 'public';
}

interface Caller {
  label: string;
  token: string;
  caller: RealmServerMcpCaller;
}

module(
  `route-realm-access/${basename(import.meta.filename)}`,
  function (hooks) {
    setupCatalogTestSubset(hooks);
    let matrix = setupMatrixServer(hooks, import.meta.filename);
    warmLintThread(hooks);
    let started: MatrixServer;
    let tokens: MintedTokens;
    let callers: Caller[];
    let access: RealmAccess<RealmServerMcpCaller>;

    hooks.before(async function () {
      await prepareCredentials();
    });

    hooks.beforeEach(async function () {
      started = matrix.current();
      tokens = await mintTokens(started);
      let origin = new URL(realmURLOf('private')).origin;
      callers = await oauthCallers(origin);
      // The connector's access as `/mcp` builds it, over the realms and the
      // search this server mounts.
      let realms = Object.values(started.realms);
      access = inProcessRealmAccess(
        inProcessHostFor(
          started.dbAdapter,
          origin,
          async (url) =>
            realms.find((realm) =>
              url.pathname.startsWith(new URL(realm.url).pathname),
            ),
          {
            realms: started.realmServer.testingOnlyRealms,
            reconciler: started.realmServer.testingOnlyReconciler,
            realmsRootPath: started.realmServer.testingOnlyRealmsRootPath,
            virtualNetwork: started.virtualNetwork,
          },
        ),
      );
    });

    async function oauthCallers(origin: string): Promise<Caller[]> {
      let mcp = buildRegistry(origin).find(
        (resource) => resourcePath(resource) === MCP_RESOURCE_PATH,
      ) as OAuthResource;
      let boxelApi = oauthIssuer(origin);
      let labelled: [string, string][] = [
        ['owner, boxel:read', tokens.oauth.read],
        ['owner, boxel:write', tokens.oauth.write],
      ];
      for (let [label, user] of [
        ['reader', READER],
        ['writer', WRITER],
        ['stranger', STRANGER],
      ] as const) {
        let { token } = await insertBoxelApiAccessToken(
          started.dbAdapter,
          user,
          'boxel:read boxel:write',
          { origin },
        );
        labelled.push([`${label}, boxel:write`, token]);
      }
      let resolved: Caller[] = [];
      for (let [label, token] of labelled) {
        let lookup = await resolveOAuthAccessToken(
          started.dbAdapter,
          token,
          boxelApi,
        );
        if (!lookup.ok) {
          throw new Error(`${label}: the token did not resolve`);
        }
        resolved.push({
          label,
          token,
          caller: {
            scopes: lookup.caller.scopes,
            oauthCaller: lookup.caller,
            requester: requesterFromOAuthCaller(lookup.caller, mcp),
            callId: 'route-realm-access',
          },
        });
      }
      return resolved;
    }

    // One request to the realm server, as `token` presents it.
    function send(
      method: 'GET' | 'POST' | 'DELETE' | 'QUERY',
      url: string,
      {
        token,
        accept,
        contentType,
        body,
        headers = {},
      }: {
        token: string;
        accept: string;
        contentType?: string;
        body?: string | Buffer;
        headers?: Record<string, string>;
      },
    ) {
      let { pathname, search } = new URL(url);
      let agent = supertest(started.server);
      let request = (
        method === 'QUERY'
          ? agent
              .post(`${pathname}${search}`)
              .set('X-HTTP-Method-Override', 'QUERY')
          : method === 'DELETE'
            ? agent.delete(`${pathname}${search}`)
            : method === 'POST'
              ? agent.post(`${pathname}${search}`)
              : agent.get(`${pathname}${search}`)
      )
        .set('Accept', accept)
        .set('Authorization', `Bearer ${token}`)
        .set(CLIENT_IP_HEADER, '127.0.0.1');
      if (contentType) {
        request = request.set('Content-Type', contentType);
      }
      for (let [name, value] of Object.entries(headers)) {
        request = request.set(name, value);
      }
      return body !== undefined ? request.send(body) : request;
    }

    // Runs one cell on both sides and compares what the named procedures
    // answered each. `replace` names what each side named differently on
    // purpose: [what the route named, what the connector named].
    async function cell(
      assert: Assert,
      at: string,
      procedures: readonly string[],
      route: () => Promise<unknown>,
      connector: () => Promise<unknown>,
      replace: [string, string][] = [],
    ) {
      compareCell(
        assert,
        at,
        await sideDuring(
          procedures,
          normalizer(replace.map(([routeName]) => [routeName, '<named>'])),
          route,
        ),
        await sideDuring(
          procedures,
          normalizer(
            replace.map(([, connectorName]) => [connectorName, '<named>']),
          ),
          connector,
        ),
      );
    }

    test('reads answer alike', async function (assert) {
      assert.timeout(300_000);
      for (let kind of REALM_KINDS) {
        let realm = started.realms[kind].url;
        for (let { label, token, caller } of callers) {
          let at = (call: string) => `${kind} | ${label} | ${call}`;
          // A card every realm holds, and one no realm holds.
          for (let path of ['person-1', 'no-such-card']) {
            await cell(
              assert,
              at(`readCard ${path}`),
              ['card.read'],
              () =>
                send('GET', `${realm}${path}`, {
                  token,
                  accept: SupportedMimeType.CardJson,
                }),
              () => access.readCard({ url: `${realm}${path}` }, caller),
            );
          }
          // The realm's root, a directory only the policy realm has, and one no
          // realm has.
          for (let path of ['', 'policies/', 'no-such-directory/']) {
            await cell(
              assert,
              at(`listDirectory /${path}`),
              ['directory.list'],
              () =>
                send('GET', `${realm}${path}`, {
                  token,
                  accept: SupportedMimeType.DirectoryListing,
                }),
              () => access.listDirectory({ url: `${realm}${path}` }, caller),
            );
          }
          // A text file, a module, a card's source (which the policy realm's
          // `readSource` grant opens to the stranger), and a path holding
          // nothing. The route is asked past its source cache (`noCache`),
          // which answers a module it has read before without the read, and
          // which `/mcp` never offers.
          for (let path of [
            'sample.md',
            'person.gts',
            'person-1.json',
            'no-such-file.md',
          ]) {
            await cell(
              assert,
              at(`readFile ${path}`),
              ['source.read'],
              () =>
                send('GET', `${realm}${path}?noCache`, {
                  token,
                  accept: SupportedMimeType.CardSource,
                }),
              () => access.readFile({ url: `${realm}${path}` }, caller),
            );
          }
          // A read batch through `/_operations`, sent as a `QUERY`.
          let writeId = `route-realm-access-read-${kind}-${label}`;
          let operations = [
            { op: 'invoke', 'boxel:name': 'read', href: `${realm}person-1` },
          ];
          await cell(
            assert,
            at('runOperations a read'),
            ['operations.read'],
            () =>
              send('QUERY', `${realm}_operations`, {
                token,
                accept: SupportedMimeType.BoxelOperations,
                contentType: SupportedMimeType.BoxelOperations,
                headers: { 'X-Boxel-Client-Request-Id': writeId },
                body: JSON.stringify({ 'boxel:operations': operations }),
              }),
            () =>
              access.runOperations(
                {
                  realm,
                  mode: 'read',
                  body: { 'boxel:operations': operations },
                  writeId,
                },
                caller,
              ),
          );
        }
      }
    });

    // `/_federated-search` runs `searchEntries`, which a connector's
    // `searchEntries` runs too. The connector's `searchCards` sends its card
    // query as the entry query it is searched as, which the route is sent
    // here, so it is compared with the route as well. Each side's rows are
    // compared beside its plan (see `sideDuring`).
    test('searches answer alike', async function (assert) {
      assert.timeout(300_000);
      let rows = 0;
      for (let kind of REALM_KINDS) {
        let realm = started.realms[kind].url;
        for (let { label, token, caller } of callers) {
          for (let [across, realms] of [
            ['', [realm]],
            [' across realms', [realm, realmURLOf(otherRealm(kind))]],
          ] as const) {
            // Each realm's person cards, by each realm's own Person type.
            let query = {
              filter: {
                any: realms.map((named) => ({ type: PERSON(named) })),
              },
            };
            let entryQuery = entryQueryOfCardQuery(query as Query, [...realms]);
            let route = await sideDuring(SEARCHES, normalizer(), () =>
              send('QUERY', new URL('/_federated-search', realm).href, {
                token,
                accept: SupportedMimeType.CardJson,
                contentType: SupportedMimeType.JSON,
                body: JSON.stringify(entryQuery),
              }),
            );
            compareCell(
              assert,
              `${kind} | ${label} | searchEntries${across}`,
              route,
              await sideDuring(SEARCHES, normalizer(), () =>
                access.searchEntries(
                  {
                    query: entryQuery as SearchEntriesInput['query'],
                    realms,
                  },
                  caller,
                ),
              ),
            );
            // `searchCards` runs the same work under its own name, so only
            // the name is read alike.
            let named = (side: Side) =>
              side.map((call) => ({ ...call, procedure: '<search>' }));
            compareCell(
              assert,
              `${kind} | ${label} | searchCards${across}`,
              named(route),
              named(
                await sideDuring(SEARCHES, normalizer(), () =>
                  access.searchCards({ query, realms }, caller),
                ),
              ),
            );
            rows += route.reduce(
              (sum, { computed }) =>
                sum +
                ((computed as { data?: unknown[] } | undefined)?.data?.length ??
                  0),
              0,
            );
          }
        }
      }
      assert.ok(rows > 0, 'some search finds rows to compare');
    });

    test('writes answer alike', async function (assert) {
      assert.timeout(600_000);
      let written = 0;
      for (let kind of REALM_KINDS) {
        let realm = started.realms[kind].url;
        for (let { label, token, caller } of callers) {
          let at = (call: string) => `${kind} | ${label} | ${call}`;
          let dirs = () => [`written-${written++}`, `written-${written++}`];

          // A batch through `/_operations`: a create at a new path, and an
          // update of a card no realm holds beside a create.
          let create = (dir: string) => ({
            op: 'invoke',
            'boxel:name': 'create',
            'boxel:creationPath': `${dir}/created`,
            data: {
              type: 'card',
              attributes: { firstName: 'Created' },
              meta: { adoptsFrom: PERSON(realm) },
            },
          });
          let updateMissing = (dir: string) => ({
            op: 'invoke',
            'boxel:name': 'update',
            href: `${realm}${dir}/missing`,
            data: { attributes: { firstName: 'Updated' } },
          });
          // An update of the card every realm holds, which the policy realm
          // lets the stranger make, so its policy decides the write. Both
          // sides write the card's own value back, so it is unchanged after.
          let updateHeld = () => ({
            op: 'invoke',
            'boxel:name': 'update',
            href: `${realm}person-1`,
            data: { attributes: { firstName: 'Mango' } },
          });
          for (let [batch, operations] of [
            ['a create', (dir: string) => [create(dir)]],
            [
              'a create beside an update of a missing card',
              (dir: string) => [create(dir), updateMissing(dir)],
            ],
            ['an update of a card the realm holds', () => [updateHeld()]],
          ] as const) {
            let [routeDir, connectorDir] = dirs();
            let writeId = `route-realm-access-${written}`;
            await cell(
              assert,
              at(`runOperations ${batch}`),
              ['operations.write'],
              () =>
                send('POST', `${realm}_operations`, {
                  token,
                  accept: SupportedMimeType.BoxelOperations,
                  contentType: SupportedMimeType.BoxelOperations,
                  headers: { 'X-Boxel-Client-Request-Id': writeId },
                  body: JSON.stringify({
                    'boxel:operations': operations(routeDir),
                  }),
                }),
              () =>
                access.runOperations(
                  {
                    realm,
                    mode: 'write',
                    body: { 'boxel:operations': operations(connectorDir) },
                    writeId,
                  },
                  caller,
                ),
              [[routeDir, connectorDir]],
            );
          }

          // A source write, and one a byte past the realm's limit for a file,
          // which the realm refuses for its size.
          for (let [write, content] of [
            ['writeSource', '# Note\n'],
            [
              'writeSource too large',
              'x'.repeat(MATRIX_FILE_SIZE_LIMIT_BYTES + 1),
            ],
          ] as const) {
            let [routeDir, connectorDir] = dirs();
            let writeId = `route-realm-access-${written}`;
            await cell(
              assert,
              at(write),
              ['source.write'],
              () =>
                send('POST', `${realm}${routeDir}/note.md`, {
                  token,
                  accept: SupportedMimeType.CardSource,
                  contentType: 'text/plain',
                  headers: { 'X-Boxel-Client-Request-Id': writeId },
                  body: content,
                }),
              () =>
                access.writeSource(
                  { url: `${realm}${connectorDir}/note.md`, content, writeId },
                  caller,
                ),
              [[routeDir, connectorDir]],
            );
          }

          // A binary write.
          let [routeDir, connectorDir] = dirs();
          let writeId = `route-realm-access-${written}`;
          let bytes = new Uint8Array([0, 1, 2, 3]);
          await cell(
            assert,
            at('writeBinary'),
            ['binary.write'],
            () =>
              send('POST', `${realm}${routeDir}/blob.bin`, {
                token,
                accept: SupportedMimeType.OctetStream,
                contentType: SupportedMimeType.OctetStream,
                headers: { 'X-Boxel-Client-Request-Id': writeId },
                body: Buffer.from(bytes),
              }),
            () =>
              access.writeBinary(
                {
                  url: `${realm}${connectorDir}/blob.bin`,
                  contentType: SupportedMimeType.OctetStream,
                  bytes,
                  writeId,
                },
                caller,
              ),
            [[routeDir, connectorDir]],
          );

          // A batch through `/_atomic`: an add of a new path, an update of a
          // path that is not there, and the two together, all or nothing.
          let add = (dir: string) => ({
            op: 'add' as const,
            href: `${dir}/added.md`,
            data: { type: 'source', attributes: { content: '# Added\n' } },
          });
          let update = (dir: string) => ({
            op: 'update' as const,
            href: `${dir}/missing.md`,
            data: { type: 'source', attributes: { content: '# No\n' } },
          });
          for (let [batch, operations] of [
            ['an add', (dir: string) => [add(dir)]],
            ['an update of a missing path', (dir: string) => [update(dir)]],
            [
              'an add beside an update of a missing path',
              (dir: string) => [add(dir), update(dir)],
            ],
          ] as const) {
            let [routeDir, connectorDir] = dirs();
            let writeId = `route-realm-access-${written}`;
            await cell(
              assert,
              at(`atomicWrite ${batch}`),
              ['atomic.write'],
              () =>
                send('POST', `${realm}_atomic`, {
                  token,
                  accept: SupportedMimeType.JSONAPI,
                  contentType: SupportedMimeType.JSONAPI,
                  headers: { 'X-Boxel-Client-Request-Id': writeId },
                  body: JSON.stringify({
                    'atomic:operations': operations(routeDir),
                  }),
                }),
              () =>
                access.atomicWrite(
                  {
                    realm,
                    operations: operations(
                      connectorDir,
                    ) as AtomicWriteOperation[],
                    writeId,
                  },
                  caller,
                ),
              [[routeDir, connectorDir]],
            );
          }
        }
      }
    });

    test('deletes answer alike', async function (assert) {
      assert.timeout(600_000);
      // Each removal, by the call that removes, the name it removes in its
      // side's directory, and the files that directory holds beforehand.
      let card = (realm: string) =>
        JSON.stringify({
          data: {
            type: 'card',
            attributes: { firstName: 'Removed' },
            meta: { adoptsFrom: PERSON(realm) },
          },
        });
      let removals: {
        removal: string;
        call: 'deleteCard' | 'deleteFile';
        name: string;
        holds: Record<string, (realm: string) => string>;
        ifMatch?: string;
      }[] = [
        {
          removal: 'a card the realm holds',
          call: 'deleteCard',
          name: 'card',
          holds: { 'card.json': card },
        },
        {
          removal: 'a card that is not there',
          call: 'deleteCard',
          name: 'missing',
          holds: {},
        },
        {
          removal: 'a card removal of a plain file',
          call: 'deleteCard',
          name: 'note.md',
          holds: { 'note.md': () => '# Note\n' },
        },
        {
          removal: 'a card removal of a JSON file that is no card',
          call: 'deleteCard',
          name: 'data.json',
          holds: { 'data.json': () => '{"not":"a card"}' },
        },
        {
          removal: 'a card removal under a validator it is not at',
          call: 'deleteCard',
          name: 'card',
          holds: { 'card.json': card },
          ifMatch: '"not-the-validator"',
        },
        {
          removal: 'a file the realm holds',
          call: 'deleteFile',
          name: 'note.md',
          holds: { 'note.md': () => '# Note\n' },
        },
        {
          removal: 'a module named without its extension',
          call: 'deleteFile',
          name: 'answer',
          holds: { 'answer.gts': () => 'export const answer = 42;\n' },
        },
        {
          removal: 'a file that is not there',
          call: 'deleteFile',
          name: 'missing.md',
          holds: {},
        },
        {
          removal: 'a file removal under a version it is not at',
          call: 'deleteFile',
          name: 'note.md',
          holds: { 'note.md': () => '# Note\n' },
          ifMatch: '"not-the-version"',
        },
      ];
      let removed = 0;
      for (let kind of REALM_KINDS) {
        let target = started.realms[kind];
        let realm = target.url;
        // Every directory this realm's cells use, written in one batch, in the
        // order the cells below take them.
        let fixtures = new Map<string, string>();
        let next = removed;
        for (let _caller of callers) {
          for (let { holds } of removals) {
            for (let _side of ['route', 'connector']) {
              let dir = `removal-${next++}`;
              for (let [name, content] of Object.entries(holds)) {
                fixtures.set(`${dir}/${name}`, content(realm));
              }
            }
          }
        }
        await target.writeMany(fixtures);
        for (let { label, token, caller } of callers) {
          for (let { removal, call, name, ifMatch } of removals) {
            let routeDir = `removal-${removed++}`;
            let connectorDir = `removal-${removed++}`;
            let writeId = `route-realm-access-removal-${removed}`;
            let headers: Record<string, string> = {
              'X-Boxel-Client-Request-Id': writeId,
              ...(ifMatch ? { 'If-Match': ifMatch } : {}),
            };
            await cell(
              assert,
              `${kind} | ${label} | ${call} ${removal}`,
              [call === 'deleteCard' ? 'card.delete' : 'source.delete'],
              () =>
                send('DELETE', `${realm}${routeDir}/${name}`, {
                  token,
                  accept:
                    call === 'deleteCard'
                      ? SupportedMimeType.CardJson
                      : SupportedMimeType.CardSource,
                  headers,
                }),
              () =>
                access[call](
                  {
                    url: `${realm}${connectorDir}/${name}`,
                    writeId,
                    ...(ifMatch ? { ifMatch } : {}),
                  },
                  caller,
                ),
              [[routeDir, connectorDir]],
            );
          }
        }
        // The policy realm's policy, which an OAuth caller removes only where
        // its user may (ADR 021 §1.6). `realm.json` names one policy card, so
        // both sides remove the same file, and it is written back before each
        // side, which then removes it from the same starting point.
        if (kind === 'policy') {
          let restorePolicy = () =>
            target.write('policies/realm.json', policyCard(realm));
          for (let { label, token, caller } of callers) {
            for (let [call, name] of [
              ['deleteCard', 'policies/realm'],
              ['deleteFile', 'policies/realm.json'],
            ] as const) {
              let writeId = `route-realm-access-policy-${removed++}`;
              await cell(
                assert,
                `${kind} | ${label} | ${call} the realm's policy`,
                [call === 'deleteCard' ? 'card.delete' : 'source.delete'],
                async () => {
                  await restorePolicy();
                  await send('DELETE', `${realm}${name}`, {
                    token,
                    accept:
                      call === 'deleteCard'
                        ? SupportedMimeType.CardJson
                        : SupportedMimeType.CardSource,
                    headers: { 'X-Boxel-Client-Request-Id': writeId },
                  });
                },
                async () => {
                  await restorePolicy();
                  await access[call](
                    { url: `${realm}${name}`, writeId },
                    caller,
                  );
                },
              );
              assert.strictEqual(
                (await target.operationCore.readFileAsText(
                  'policies/realm.json',
                )) === undefined,
                ['owner, boxel:write', 'writer, boxel:write'].includes(label),
                `${kind} | ${label} | ${call} removes the policy only where the user may`,
              );
            }
          }
        }
      }
    });

    test('checks answer alike', async function (assert) {
      assert.timeout(300_000);
      // An errored index row in the private realm, so its indexing errors
      // report holds a finding to compare, not only an empty list.
      let [row] = (await started.dbAdapter.execute(
        `SELECT url, type FROM boxel_index
         WHERE realm_url = $1 AND (is_deleted IS NULL OR is_deleted = FALSE)
         ORDER BY type, url LIMIT 1`,
        { bind: [realmURLOf('private')] },
      )) as { url: string; type: string }[];
      if (!row) {
        throw new Error('the private realm has no index row to mark errored');
      }
      await started.dbAdapter.execute(
        `UPDATE boxel_index SET has_error = TRUE, error_doc = $1::jsonb
         WHERE url = $2 AND type = $3`,
        {
          bind: [
            JSON.stringify({
              message: 'render failed',
              status: 500,
              title: 'RenderError',
              stack: 'Error: render failed\n    at render',
              additionalErrors: null,
            }),
            row.url,
            row.type,
          ],
        },
      );
      let findings = 0;
      for (let kind of REALM_KINDS) {
        let realm = started.realms[kind].url;
        for (let { label, token, caller } of callers) {
          let at = (call: string) => `${kind} | ${label} | ${call}`;

          // Whether the caller may read and update the realm's card, and
          // create one of its type and where; and a question the route
          // rejects.
          let card = `${realm}person-1`;
          let type = PERSON(realm);
          for (let [shape, body] of [
            [
              'reading, updating and creating',
              {
                checks: [
                  { target: card, operation: 'read' },
                  { target: card, operation: 'update' },
                  { target: type, operation: 'create' },
                ],
                grantedPaths: [{ type, operation: 'create' }],
              },
            ],
            [
              'an operation with no name',
              { checks: [{ target: card, operation: '' }] },
            ],
          ] as const) {
            await cell(
              assert,
              at(`checkCapabilities ${shape}`),
              ['capabilities.check'],
              () =>
                send('POST', `${realm}_capabilities`, {
                  token,
                  accept: SupportedMimeType.JSON,
                  contentType: SupportedMimeType.JSON,
                  body: JSON.stringify(body),
                }),
              () =>
                access.checkCapabilities(
                  {
                    realm,
                    ...(body as object),
                  },
                  caller,
                ),
            );
          }

          // The realm's indexing errors; the private realm holds one.
          let read = await sideDuring(
            ['indexing-errors.read'],
            normalizer(),
            () =>
              send('GET', `${realm}_indexing-errors`, {
                token,
                accept: SupportedMimeType.JSONAPI,
              }),
          );
          compareCell(
            assert,
            at('indexingErrors'),
            read,
            await sideDuring(['indexing-errors.read'], normalizer(), () =>
              access.indexingErrors({ realm }, caller),
            ),
          );
          findings += JSON.stringify(read).includes('render failed') ? 1 : 0;

          // A source autofix changes, and one the route rejects as empty.
          for (let [shape, source] of [
            ['a source', 'export const answer=42'],
            ['an empty source', '  \n'],
          ] as const) {
            await cell(
              assert,
              at(`lint ${shape}`),
              ['lint.check'],
              () =>
                send('QUERY', `${realm}_lint`, {
                  token,
                  accept: SupportedMimeType.JSON,
                  headers: {
                    [LINT_FILENAME_HEADER]: encodeLintFilename('answer.ts'),
                  },
                  body: source,
                }),
              () =>
                access.lint({ realm, filename: 'answer.ts', source }, caller),
            );
          }
        }
      }
      assert.ok(findings > 0, 'some indexing errors report holds the finding');
    });

    // A call about its caller names no realm, so it has a cell per caller.
    test("the caller's own calls answer alike", async function (assert) {
      for (let { label, token, caller } of callers) {
        await cell(
          assert,
          `${label} | listWorkspaces`,
          ['listWorkspaces'],
          () =>
            send('GET', new URL('/_user-realms', realmURLOf('private')).href, {
              token,
              accept: SupportedMimeType.JSONAPI,
            }),
          () => access.listWorkspaces({}, caller),
        );
      }
    });

    // `/mcp` carries only an OAuth caller, so a call from someone who presented
    // no credential, or a delegated session, has no connector side to compare:
    // the realm refuses to run any procedure that way for them.
    test('the connector carries no caller but an OAuth one', async function (assert) {
      let requesters: [string, Requester][] = [
        ['nobody', { kind: 'anonymous' }],
        [
          'a delegated session',
          {
            kind: 'user',
            bearer: READER,
            via: 'delegated',
            limits: { boundRealm: realmURLOf('private') },
          },
        ],
      ];
      for (let kind of REALM_KINDS) {
        let target: Realm = started.realms[kind];
        for (let [label, requester] of requesters) {
          await assert.rejects(
            target.execute(
              listDirectory,
              {
                requester,
                target: { url: target.url },
                input: async () => ({ url: target.url }),
                transport: 'mcp',
              },
              noLimits,
            ),
            (e: unknown) =>
              e instanceof ClearFailed &&
              /without an OAuth caller/.test(String(e.cause)),
            `${kind} | ${label}`,
          );
        }
      }
    });
  },
);
