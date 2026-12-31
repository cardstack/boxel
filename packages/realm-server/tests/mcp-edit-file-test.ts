import QUnit from 'qunit';
const { module, test } = QUnit;
import { writeFileSync } from 'fs';
import { basename, join } from 'path';
import { v4 as uuidv4 } from 'uuid';
import type { PgAdapter } from '@cardstack/postgres';
import {
  computeContentHash,
  param,
  query,
  type Realm,
} from '@cardstack/runtime-common';
import { DEFAULT_LIMITS } from '@cardstack/mcp-server/src/limits';
import { NO_DOCS } from '@cardstack/mcp-server/src/docs';
import {
  isRealmRefusal,
  type RealmAccess,
} from '@cardstack/mcp-server/src/realm-access';
import { editFileTool } from '@cardstack/mcp-server/src/tools/edit-file';
import { fetchTool } from '@cardstack/mcp-server/src/tools/fetch';
import { CHECK_NEXT } from '@cardstack/mcp-server/src/write-check';
import { RETRY_NEXT } from '@cardstack/mcp-server/src/write-core';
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
// `boxel_edit_file` over the realm server's in-process access, against a
// mounted realm with a card type and a card of it: edits saved through
// `writeSource`, checked by the write's id with the cards that use the file,
// linted by the realm's real lint first, and refused from a stale version,
// as a retry of an edit that landed is.
// The tool through `/mcp` with a provider token is
// `mcp-edit-file-endpoint-test.ts`'s.
// ============================================================================

const SERVER = 'http://127.0.0.1:4444/';
const REALM = `${SERVER}edit/`;
const WRITER = '@mcp-edit-writer:localhost';

const MCP = buildRegistry(SERVER).find(
  (resource) => resourcePath(resource) === MCP_RESOURCE_PATH,
) as OAuthResource;

const PERSON = `import { contains, field, CardDef } from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';

export class Person extends CardDef {
  @field firstName = contains(StringField);
}
`;

function person(firstName: string): string {
  return JSON.stringify({
    data: {
      type: 'card',
      attributes: { firstName },
      meta: { adoptsFrom: { module: './person', name: 'Person' } },
    },
  });
}

function writerCaller(): RealmServerMcpCaller {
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
  warmLintThread(hooks);
  let db: PgAdapter;
  let realm: Realm;
  let realmPath: string;

  hooks.before(async function () {
    await ensureMatrixAdminUser();
  });

  setupPermissionedRealmCached(hooks, {
    realmURL: new URL(REALM),
    permissions: {
      '@node-test_realm:localhost': ['read', 'write', 'realm-owner'],
      [WRITER]: ['read', 'write'],
    },
    fileSystem: {
      'person.gts': PERSON,
      'person-1.json': person('Mango'),
    },
    onRealmSetup: ({ dbAdapter, testRealm, testRealmPath }) => {
      db = dbAdapter;
      realm = testRealm;
      realmPath = testRealmPath;
    },
  });

  async function access(): Promise<RealmAccess<RealmServerMcpCaller>> {
    await query(db, [
      `INSERT INTO realm_registry (url, kind, disk_id, owner_username) VALUES (`,
      param(REALM),
      `, 'source', 'test/edit', 'test-owner') ON CONFLICT (url) DO NOTHING`,
    ]);
    return inProcessRealmAccess(
      inProcessHostFor(db, SERVER, async (url) =>
        String(url).startsWith(realm.url) ? realm : undefined,
      ),
    );
  }

  async function etagOf(path: string): Promise<string> {
    let read = await (
      await access()
    ).readFile({ url: `${REALM}${path}` }, writerCaller());
    if (isRealmRefusal(read) || !read.version) {
      throw new Error(`no version for ${path}: ${JSON.stringify(read)}`);
    }
    return read.version;
  }

  async function edit(args: Record<string, unknown>) {
    let result = await editFileTool.call(
      { workspace: REALM, ...args },
      writerCaller(),
      {},
      {
        realmAccess: await access(),
        limits: DEFAULT_LIMITS,
        docs: NO_DOCS,
        deadline: Date.now() + DEFAULT_LIMITS.callTimeoutMs,
      },
    );
    return result.structuredContent as Record<string, any>;
  }

  async function source(path: string): Promise<string> {
    let read = await (
      await access()
    ).readFile({ url: `${REALM}${path}` }, writerCaller());
    if (isRealmRefusal(read)) {
      throw new Error(JSON.stringify(read));
    }
    return read.content;
  }

  test('a .gts edit that breaks the card using it checks errors naming that card, and an edit from the etag it answered fixes it', async function (assert) {
    let broken = await edit({
      path: 'person.gts',
      etag: await etagOf('person.gts'),
      edits: [{ oldText: 'class Person', newText: 'class Someone' }],
    });
    assert.strictEqual(broken.checks, 'errors', JSON.stringify(broken));
    assert.strictEqual(broken.next, CHECK_NEXT.errors);
    let urls = (broken.errors as { attributes: { url: string } }[]).map(
      (finding) => finding.attributes.url,
    );
    assert.ok(
      urls.some((url) => url.startsWith(`${REALM}person-1`)),
      `the card adopting from the module is listed: ${JSON.stringify(urls)}`,
    );

    let fixed = await edit({
      path: 'person.gts',
      etag: broken.saved[0].etag,
      edits: [{ oldText: 'class Someone', newText: 'class Person' }],
    });
    assert.strictEqual(fixed.checks, 'ok', JSON.stringify(fixed));
    assert.strictEqual(await source('person.gts'), PERSON);
  });

  test('text the lint autofixed is the text saved, and comes back as lintFixed', async function (assert) {
    let answer = await edit({
      path: 'person.gts',
      etag: await etagOf('person.gts'),
      edits: [
        {
          oldText: "import StringField from '@cardstack/base/string';\n",
          newText:
            "import StringField from '@cardstack/base/string';\nimport NumberField from '@cardstack/base/number';\n",
        },
      ],
    });
    assert.strictEqual(answer.refused, undefined, JSON.stringify(answer));
    assert.strictEqual(answer.lintFixed?.content, PERSON);
    assert.strictEqual(await source('person.gts'), PERSON);
  });

  test("a lint error autofix can't fix refuses the edit with its line, and nothing is saved", async function (assert) {
    let answer = await edit({
      path: 'person.gts',
      etag: await etagOf('person.gts'),
      edits: [
        {
          oldText: 'export class Person',
          newText: 'const leftover = 1;\n\nexport class Person',
        },
      ],
    });
    assert.strictEqual(answer.refused, 'lint-errors', JSON.stringify(answer));
    assert.ok(
      (answer.errors as { line: number; message: string }[]).some(
        ({ line, message }) => line === 4 && message.includes('leftover'),
      ),
      JSON.stringify(answer.errors),
    );
    assert.strictEqual(await source('person.gts'), PERSON);
  });

  // The whole flow a model follows for a file longer than one answer: `fetch`
  // pages through it by `nextOffset` to the text it changes, then edits it
  // from the etag the first page gave.
  test('a file longer than one fetch is read in pages and edited past the first page', async function (assert) {
    let lines = Array.from(
      { length: 4000 },
      (_, n) => `Line ${n}: the quick brown fox — jumps over the lazy dog.`,
    );
    let long = `${lines.join('\n')}\n`;
    assert.ok(
      Buffer.byteLength(long) > DEFAULT_LIMITS.resultBytes * 3,
      'longer than three answers',
    );
    await realm.write('long.md', long);
    let context = {
      realmAccess: await access(),
      limits: DEFAULT_LIMITS,
      docs: NO_DOCS,
      deadline: Date.now() + DEFAULT_LIMITS.callTimeoutMs,
    };
    let pages: string[] = [];
    let etags = new Set<string>();
    let offset: number | undefined = 0;
    while (offset !== undefined && pages.length < 10) {
      let result = await fetchTool.call(
        { id: `${REALM}long.md`, offset },
        writerCaller(),
        {},
        context,
      );
      assert.notOk(result.isError, JSON.stringify(result.structuredContent));
      let { text, metadata } = result.structuredContent as {
        text: string;
        metadata: { etag?: string; nextOffset?: number };
      };
      pages.push(text);
      if (metadata.etag) {
        etags.add(metadata.etag);
      }
      offset = metadata.nextOffset;
    }
    assert.ok(pages.length > 1, `read in ${pages.length} pages`);
    assert.strictEqual(pages.join(''), long, 'the pages are the file, whole');
    assert.deepEqual(
      [...etags],
      [await etagOf('long.md')],
      "every page carries the whole file's version",
    );

    let answer = await edit({
      path: 'long.md',
      etag: [...etags][0],
      edits: [
        {
          oldText: 'Line 3999: the quick',
          newText: 'Line 3999: the slow',
        },
      ],
    });
    assert.strictEqual(answer.refused, undefined, JSON.stringify(answer));
    let saved = await (
      await access()
    ).readFile(
      { url: `${REALM}long.md`, maxBytes: DEFAULT_LIMITS.writeBytes.file },
      writerCaller(),
    );
    assert.strictEqual(
      isRealmRefusal(saved) ? saved.message : saved.content,
      long.replace('Line 3999: the quick', 'Line 3999: the slow'),
    );
  });

  // A file put in the workspace without saving it through the realm has no
  // version the realm recorded, so each page takes the hash its metadata
  // records.
  test('every page of a long file written straight to disk carries its version', async function (assert) {
    let long = 'The quick brown fox jumps over the lazy dog.\n'.repeat(3000);
    writeFileSync(join(realmPath, 'on-disk.md'), long);
    let context = {
      realmAccess: await access(),
      limits: DEFAULT_LIMITS,
      docs: NO_DOCS,
      deadline: Date.now() + DEFAULT_LIMITS.callTimeoutMs,
    };
    let etags: (string | undefined)[] = [];
    let offset: number | undefined = 0;
    while (offset !== undefined && etags.length < 10) {
      let result = await fetchTool.call(
        { id: `${REALM}on-disk.md`, offset },
        writerCaller(),
        {},
        context,
      );
      assert.notOk(result.isError, JSON.stringify(result.structuredContent));
      let { metadata } = result.structuredContent as {
        metadata: { etag?: string; nextOffset?: number };
      };
      etags.push(metadata.etag);
      offset = metadata.nextOffset;
    }
    assert.ok(etags.length > 1, `read in ${etags.length} pages`);
    assert.deepEqual(
      etags,
      etags.map(() => computeContentHash(long)),
      "every page carries the whole file's hash",
    );
  });

  test('an edit from a version that has moved is refused version-conflict', async function (assert) {
    let stale = await etagOf('person-1.json');
    await realm.write('person-1.json', person('Paper'));
    let answer = await edit({
      path: 'person-1.json',
      etag: stale,
      edits: [{ oldText: 'Paper', newText: 'Kiwi' }],
    });
    assert.strictEqual(
      answer.refused,
      'version-conflict',
      JSON.stringify(answer),
    );
    assert.strictEqual(await source('person-1.json'), person('Paper'));
  });

  test('a retry of an edit that landed is refused version-conflict, saying the earlier attempt may have landed, and the file holds one edit', async function (assert) {
    let call = {
      path: 'person-1.json',
      etag: await etagOf('person-1.json'),
      edits: [{ oldText: '"Mango"', newText: '"Mango Mango"' }],
    };
    let first = await edit(call);
    assert.strictEqual(first.refused, undefined, JSON.stringify(first));

    let retry = await edit(call);
    assert.strictEqual(
      retry.refused,
      'version-conflict',
      JSON.stringify(retry),
    );
    assert.strictEqual(retry.next, RETRY_NEXT['version-conflict']);
    assert.strictEqual(retry.saved, undefined, 'it claims nothing was saved');
    assert.strictEqual(
      await source('person-1.json'),
      person('Mango Mango'),
      'the edit was made once',
    );
  });
});
