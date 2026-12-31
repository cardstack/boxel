import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { v4 as uuidv4 } from 'uuid';
import type { PgAdapter } from '@cardstack/postgres';
import {
  param,
  query,
  readFileAsText,
  type Realm,
  type RealmAdapter,
} from '@cardstack/runtime-common';
import {
  LINT_NOT_RUN_RULE_IDS,
  MAX_LINT_SOURCE_BYTES,
} from '@cardstack/runtime-common/lint-headers';
import { computeContentHash } from '@cardstack/runtime-common/content-hash';
import { DEFAULT_LIMITS } from '@cardstack/mcp-server/src/limits';
import { NOT_LINTED_RULES } from '@cardstack/mcp-server/src/lint-step';
import { NO_DOCS } from '@cardstack/mcp-server/src/docs';
import {
  EXISTING_PATH_NEXT,
  createFilesTool,
} from '@cardstack/mcp-server/src/tools/create-files';
import { editFileTool } from '@cardstack/mcp-server/src/tools/edit-file';
import { CHECK_NEXT } from '@cardstack/mcp-server/src/write-check';
import { inProcessRealmAccess } from '../lib/mcp-realm-access.ts';
import type { RealmServerMcpCaller } from '../lib/mcp-telemetry.ts';
import {
  MCP_RESOURCE_PATH,
  buildRegistry,
  type OAuthResource,
} from '../lib/oauth-provider/registry.ts';
import { resourcePath } from '../lib/oauth-provider/resource.ts';
import { requesterFromOAuthCaller } from '../realm-procedures/requester.ts';
import {
  ensureMatrixAdminUser,
  setupPermissionedRealmCached,
} from './helpers/index.ts';
import { warmLintThread } from './helpers/lint-thread.ts';
import { inProcessHostFor } from './helpers/workspace-list.ts';

// ============================================================================
// `boxel_create_files` over the realm server's in-process access, against a
// mounted realm: a definition and the cards adopting from it, linted with the
// realm's own lint, written in one `add` batch, and checked by the write's
// indexing; a path that holds a file, a lint error, and a retry. Its scope at
// `/mcp` is `mcp-create-files-endpoint-test.ts`'s.
// ============================================================================

const SERVER = 'http://127.0.0.1:4444/';
const REALM = `${SERVER}create-files/`;
const WRITER = '@mcp-create-files-writer:localhost';

const MCP = buildRegistry(SERVER).find(
  (resource) => resourcePath(resource) === MCP_RESOURCE_PATH,
) as OAuthResource;

// Formatted as the realm's lint leaves it, so autofix changes nothing.
const PET = `import { contains, field, CardDef } from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';

export class Pet extends CardDef {
  @field name = contains(StringField);
}
`;

function pet(name: string): string {
  return JSON.stringify({
    data: {
      type: 'card',
      attributes: { name },
      meta: { adoptsFrom: { module: '../pet', name: 'Pet' } },
    },
  });
}

function writer(): RealmServerMcpCaller {
  let scopes = ['boxel:read', 'boxel:write'];
  let oauthCaller = {
    user: WRITER,
    userId: uuidv4(),
    grantId: uuidv4(),
    clientId: 'test-client',
    scopes,
    grantCreatedAt: 1_700_000_000,
  };
  return {
    scopes,
    oauthCaller,
    requester: requesterFromOAuthCaller(oauthCaller, MCP),
    callId: 'test-call',
  };
}

module(basename(import.meta.filename), function (hooks) {
  // The tool lints with a real lint.
  warmLintThread(hooks);
  let db: PgAdapter;
  let realm: Realm;
  let adapter: RealmAdapter;

  hooks.before(async function () {
    await ensureMatrixAdminUser();
  });

  setupPermissionedRealmCached(hooks, {
    realmURL: new URL(REALM),
    permissions: {
      // The realm's own user, which its indexer reads it as.
      '@node-test_realm:localhost': ['read', 'write', 'realm-owner'],
      [WRITER]: ['read', 'write'],
    },
    fileSystem: {
      'notes.md': '# Notes\n',
    },
    onRealmSetup: ({ dbAdapter, testRealm, testRealmAdapter }) => {
      db = dbAdapter;
      realm = testRealm;
      adapter = testRealmAdapter;
    },
  });

  // A tool as `/mcp` runs it for the writer.
  async function call(
    tool: typeof createFilesTool,
    args: Record<string, unknown>,
  ) {
    await query(db, [
      `INSERT INTO realm_registry (url, kind, disk_id, owner_username) VALUES (`,
      param(REALM),
      `, 'source', 'test/create-files', 'test-owner') ON CONFLICT (url) DO NOTHING`,
    ]);
    let realmAccess = inProcessRealmAccess(
      inProcessHostFor(db, SERVER, async (url) =>
        String(url).startsWith(realm.url) ? realm : undefined,
      ),
    );
    let result = await tool.call(
      { workspace: REALM, ...args },
      writer(),
      {},
      {
        realmAccess,
        limits: DEFAULT_LIMITS,
        docs: NO_DOCS,
        deadline: Infinity,
      },
    );
    return {
      isError: result.isError,
      answer: result.structuredContent as Record<string, any>,
    };
  }

  async function create(files: { path: string; content: string }[]) {
    return await call(createFilesTool, { files });
  }

  async function contentOf(path: string): Promise<string | undefined> {
    let file = await readFileAsText(path, (p) => adapter.openFile(p));
    return file?.content;
  }

  test('creates a definition and two cards adopting from it in one call, checks them ok, and answers the cards as the realm stored them', async function (assert) {
    let { isError, answer } = await create([
      { path: 'pet.gts', content: PET },
      { path: 'Pet/mango.json', content: pet('Mango') },
      { path: 'Pet/kiwi.json', content: pet('Kiwi') },
    ]);
    assert.strictEqual(isError, undefined, JSON.stringify(answer));
    assert.deepEqual(answer.saved, [
      { path: 'pet.gts' },
      { path: 'Pet/mango.json' },
      { path: 'Pet/kiwi.json' },
    ]);
    assert.strictEqual(answer.checks, 'ok', JSON.stringify(answer));
    assert.strictEqual(answer.next, CHECK_NEXT.ok);
    let stored = [
      { path: 'Pet/mango.json', content: await contentOf('Pet/mango.json') },
      { path: 'Pet/kiwi.json', content: await contentOf('Pet/kiwi.json') },
    ];
    assert.notStrictEqual(
      stored[0].content,
      pet('Mango'),
      'the realm stored the card as it formats it',
    );
    assert.deepEqual(
      answer.fixed.map(({ path, content }: any) => ({ path, content })),
      stored,
      'the cards as stored, and not the definition autofix left alone',
    );

    // An edit made from the answer alone, with no read in between.
    let mango = answer.fixed[0];
    let edited = await call(editFileTool, {
      path: mango.path,
      etag: mango.etag,
      edits: [{ oldText: '"name": "Mango"', newText: '"name": "Mango II"' }],
    });
    assert.strictEqual(
      edited.isError,
      undefined,
      JSON.stringify(edited.answer),
    );
    assert.strictEqual(
      JSON.parse((await contentOf('Pet/mango.json'))!).data.attributes.name,
      'Mango II',
    );
    let card = await realm.realmIndexQueryEngine.instance(
      new URL(`${REALM}Pet/mango`),
    );
    assert.strictEqual(
      card?.type,
      'instance',
      'the card indexed from the definition written with it',
    );
  });

  test('saves a code file as autofix left it, and answers it in fixed', async function (assert) {
    let unformatted = PET.replace(/'/g, '"');
    let { answer } = await create([{ path: 'pet.gts', content: unformatted }]);
    assert.deepEqual(
      answer.saved,
      [{ path: 'pet.gts' }],
      JSON.stringify(answer),
    );
    assert.deepEqual(answer.fixed, [
      { path: 'pet.gts', content: PET, etag: computeContentHash(PET) },
    ]);
    assert.strictEqual(await contentOf('pet.gts'), PET);
  });

  test('a path that holds a file is refused, with what to use instead, and the file is unchanged', async function (assert) {
    let { isError, answer } = await create([
      { path: 'other.md', content: 'Other' },
      { path: 'notes.md', content: '# Something else\n' },
    ]);
    assert.true(isError, JSON.stringify(answer));
    assert.strictEqual(answer.refused, 'already-exists');
    assert.strictEqual(answer.next, EXISTING_PATH_NEXT);
    assert.strictEqual(await contentOf('notes.md'), '# Notes\n');
    assert.strictEqual(
      await contentOf('other.md'),
      undefined,
      'nothing in the batch was written',
    );
  });

  test("a lint error autofix can't repair refuses the whole call, and nothing is written", async function (assert) {
    let { isError, answer } = await create([
      { path: 'pet.gts', content: PET },
      { path: 'broken.gts', content: 'export class Broken {\n' },
      { path: 'Pet/mango.json', content: pet('Mango') },
    ]);
    assert.true(isError, JSON.stringify(answer));
    assert.strictEqual(answer.refused, 'lint-errors');
    assert.ok(
      (answer.message as string).includes('broken.gts'),
      `names the file: ${answer.message}`,
    );
    for (let path of ['pet.gts', 'broken.gts', 'Pet/mango.json']) {
      assert.strictEqual(await contentOf(path), undefined, `${path} unwritten`);
    }
  });

  test('a module too large for the realm to lint is saved as sent, and named in notLinted', async function (assert) {
    let content = `// ${'x'.repeat(MAX_LINT_SOURCE_BYTES)}\n`;
    let { isError, answer } = await create([{ path: 'large.ts', content }]);
    assert.strictEqual(isError, undefined, JSON.stringify(answer));
    assert.deepEqual(answer.saved, [{ path: 'large.ts' }]);
    assert.deepEqual(
      answer.notLinted?.map(({ path }: any) => path),
      ['large.ts'],
      JSON.stringify(answer),
    );
    assert.strictEqual(await contentOf('large.ts'), content);
    assert.deepEqual(
      [...NOT_LINTED_RULES].sort(),
      Object.values(LINT_NOT_RUN_RULE_IDS).sort(),
      'the tools know every rule lint names when it skips a file',
    );
  });

  test('a retry of a call that landed writes nothing again: the same files change nothing, and changed ones are refused', async function (assert) {
    let files = [
      { path: 'a.md', content: 'A' },
      { path: 'b.md', content: 'B' },
    ];
    let first = await create(files);
    assert.deepEqual(first.answer.saved, [{ path: 'a.md' }, { path: 'b.md' }]);

    let same = await create(files);
    assert.strictEqual(same.isError, undefined, JSON.stringify(same.answer));
    assert.deepEqual(same.answer.saved, [{ path: 'a.md' }, { path: 'b.md' }]);

    let changed = await create([
      { path: 'a.md', content: 'A, again' },
      { path: 'b.md', content: 'B' },
    ]);
    assert.true(changed.isError, JSON.stringify(changed.answer));
    assert.strictEqual(changed.answer.refused, 'already-exists');
    assert.strictEqual(changed.answer.next, EXISTING_PATH_NEXT);
    assert.strictEqual(await contentOf('a.md'), 'A');
  });
});
