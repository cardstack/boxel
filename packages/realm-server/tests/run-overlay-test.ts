import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type { Readable } from 'stream';
import type { PgAdapter } from '@cardstack/postgres';
import {
  abandonAutomationRun,
  cancelAutomationRun,
  computeContentHash,
  finishAutomationRun,
  rri,
  startAutomationRunAttempt,
  SupportedMimeType,
} from '@cardstack/runtime-common';
import {
  RUN_COMMIT_PATH,
  stageRunOverlayFile,
} from '@cardstack/runtime-common/run-overlay';
import type { Realm } from '@cardstack/runtime-common';
import {
  runCommitTokenFor,
  createAutomationRunToken,
  createJWT,
  realmSecretSeed,
  setupPermissionedRealmCached,
} from './helpers/index.ts';
import { mintRunToken } from '../lib/run-token.ts';
import { nodeStreamToBuffer } from '../stream.ts';

// ============================================================================
// The run overlay: a run's writes are staged on the realm server, not written
// to the realm, and the run's own reads read through them. Nobody else sees a
// staged file. The run's `writes` cap bounds how many files it stages, a
// retry that takes the run over starts from an empty overlay, and every way a
// run ends discards its overlay.
// ============================================================================

const realmURL = new URL('http://127.0.0.1:4444/run-overlay-test/');
const OWNER = '@owner:localhost';
const SOURCE = 'application/vnd.card+source';

module(basename(import.meta.filename), function (hooks) {
  let realm: Realm;
  let dbAdapter: PgAdapter;

  setupPermissionedRealmCached(hooks, {
    realmURL,
    permissions: {
      [OWNER]: ['read', 'write'],
      '@node-test_realm:localhost': ['read', 'realm-owner'],
    },
    fileSystem: {
      'notes.txt': 'in the realm',
      'logs/2026-11.jsonl': '{"n":1}\n',
      'thing.gts': `import { CardDef } from 'https://cardstack.com/base/card-api';
export class Thing extends CardDef {}`,
      'person.gts': `import { CardDef, field, contains, containsMany } from 'https://cardstack.com/base/card-api';
import StringField from 'https://cardstack.com/base/string';
export class Person extends CardDef {
  @field name = contains(StringField);
  @field nicknames = containsMany(StringField);
}`,
      // A notice's `close` is an operation its type declares, so it resolves
      // only on a card whose type is Notice.
      'notice.gts': `import { CardDef, field, contains } from 'https://cardstack.com/base/card-api';
import StringField from 'https://cardstack.com/base/string';
import { operation, bxl } from 'https://cardstack.com/base/operations';
import { bxl as formula, jq } from '@cardstack/bxl';
export class Notice extends CardDef {
  @field body = contains(StringField);
  @field status = contains(StringField);
  @field headline = contains(StringField, {
    computeVia: formula(jq\`js_add("Notice: "; if .body == null then "" else .body end)\`),
  });
  @operation static close = { base: 'transform', set: { status: 'closed' } };
  @operation static stampHeadline = {
    base: 'transform',
    transformations: bxl\`.status = .headline;\`,
  };
}`,
      // A memo's type declares its own create, update and delete: its create
      // and update stamp the memo, and its delete withdraws the memo rather
      // than removing it.
      'memo.gts': `import { CardDef, field, contains } from 'https://cardstack.com/base/card-api';
import StringField from 'https://cardstack.com/base/string';
import { bxl, operation, params } from 'https://cardstack.com/base/operations';
export class Memo extends CardDef {
  @field body = contains(StringField);
  @field stamp = contains(StringField);
  @field status = contains(StringField);
  @operation static create = {
    base: 'create',
    of: () => Memo,
    params: { body: StringField },
    input: bxl\`{body: (.attributes.body // .body)}\`,
    fill: { body: params('body'), stamp: 'created' },
  };
  @operation static update = {
    base: 'update',
    input: bxl\`. + {attributes: ((.attributes // {}) + {stamp: "updated"})}\`,
  };
  @operation static delete = { base: 'transform', set: { status: 'withdrawn' } };
}`,
      'memos/m1.json': {
        data: {
          type: 'card',
          attributes: { body: 'First', status: 'posted' },
          meta: { adoptsFrom: { module: rri('../memo'), name: 'Memo' } },
        },
      },
      'memos/m2.json': {
        data: {
          type: 'card',
          attributes: { body: 'Second', status: 'posted' },
          meta: { adoptsFrom: { module: rri('../memo'), name: 'Memo' } },
        },
      },
      'notices/drill.json': {
        data: {
          type: 'card',
          attributes: { body: 'Drill at noon', status: 'open' },
          meta: { adoptsFrom: { module: rri('../notice'), name: 'Notice' } },
        },
      },
      'people/ada.json': {
        data: {
          type: 'card',
          attributes: { name: 'Ada', nicknames: [] },
          meta: { adoptsFrom: { module: rri('../person'), name: 'Person' } },
        },
      },
    },
    onRealmSetup(args) {
      realm = args.testRealm;
      dbAdapter = args.dbAdapter;
    },
  });

  function session() {
    return createJWT(realm, OWNER, ['read', 'write']);
  }

  async function body(response: Response & { nodeStream?: Readable }) {
    return response.nodeStream
      ? new Uint8Array(await nodeStreamToBuffer(response.nodeStream))
      : new Uint8Array(await response.arrayBuffer());
  }

  async function readText(token: string, path: string) {
    let response = (await realm.handle(
      new Request(`${realmURL.href}${path}`, {
        headers: { Accept: SOURCE, Authorization: `Bearer ${token}` },
      }),
    ))!;
    return {
      status: response.status,
      text:
        response.status === 200
          ? new TextDecoder().decode(await body(response))
          : undefined,
    };
  }

  async function writeText(
    token: string,
    path: string,
    content: string,
    headers: Record<string, string> = {},
  ) {
    let response = (await realm.handle(
      new Request(`${realmURL.href}${path}`, {
        method: 'POST',
        headers: {
          Accept: SOURCE,
          Authorization: `Bearer ${token}`,
          ...headers,
        },
        body: content,
      }),
    ))!;
    return { status: response.status, text: await response.text() };
  }

  async function writeBytes(
    token: string,
    path: string,
    bytes: Uint8Array<ArrayBuffer>,
  ) {
    let response = (await realm.handle(
      new Request(`${realmURL.href}${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          Authorization: `Bearer ${token}`,
        },
        body: bytes,
      }),
    ))!;
    return response.status;
  }

  async function list(token: string, dir = '') {
    let response = (await realm.handle(
      new Request(`${realmURL.href}${dir}`, {
        headers: {
          Accept: 'application/vnd.api+json; boxel=directory',
          Authorization: `Bearer ${token}`,
        },
      }),
    ))!;
    if (response.status !== 200) {
      return { status: response.status, names: [] as string[] };
    }
    let { data } = JSON.parse(await response.text());
    return {
      status: 200,
      names: Object.keys(data.relationships ?? {}).sort(),
    };
  }

  async function operations(
    token: string,
    entries: unknown[],
    envelope: Record<string, unknown> = {},
  ) {
    let response = (await realm.handle(
      new Request(`${realmURL.href}_operations`, {
        method: 'POST',
        headers: {
          Accept: SupportedMimeType.BoxelOperations,
          'Content-Type': SupportedMimeType.BoxelOperations,
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ ...envelope, 'boxel:operations': entries }),
      }),
    ))!;
    let text = await response.text();
    return { status: response.status, text, json: JSON.parse(text) };
  }

  async function atomic(token: string, ops: unknown[]) {
    let response = (await realm.handle(
      new Request(`${realmURL.href}_atomic`, {
        method: 'POST',
        headers: {
          Accept: SupportedMimeType.JSONAPI,
          'Content-Type': SupportedMimeType.JSONAPI,
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ 'atomic:operations': ops }),
      }),
    ))!;
    return { status: response.status, text: await response.text() };
  }

  function updateAda(name: string) {
    return {
      op: 'update',
      href: './people/ada.json',
      data: {
        type: 'source',
        attributes: {
          content: JSON.stringify({
            data: {
              type: 'card',
              attributes: { name, nicknames: [] },
              meta: { adoptsFrom: { module: '../person', name: 'Person' } },
            },
          }),
        },
        meta: {},
      },
    };
  }

  async function readCard(token: string, path: string) {
    let response = (await realm.handle(
      new Request(`${realmURL.href}${path}`, {
        headers: {
          Accept: SupportedMimeType.CardJson,
          Authorization: `Bearer ${token}`,
        },
      }),
    ))!;
    let text = await response.text();
    return {
      status: response.status,
      text,
      data: response.status === 200 ? JSON.parse(text).data : undefined,
    };
  }

  // A read of `path` as `accept`, through every route that answers one.
  async function readAs(
    token: string,
    path: string,
    accept: string,
    method = 'GET',
    body?: string,
  ) {
    let response = (await realm.handle(
      new Request(`${realmURL.href}${path}`, {
        method,
        headers: {
          Accept: accept,
          Authorization: `Bearer ${token}`,
          ...(body
            ? {
                'Content-Type': 'application/json',
                ...(path === '_search'
                  ? { 'X-HTTP-Method-Override': 'QUERY' }
                  : {}),
              }
            : {}),
        },
        body,
      }),
    ))!;
    return {
      status: response.status,
      headers: response.headers,
      text: await response.text(),
    };
  }

  async function readFileMeta(token: string, path: string) {
    let response = (await realm.handle(
      new Request(`${realmURL.href}${path}`, {
        headers: {
          Accept: SupportedMimeType.FileMeta,
          Authorization: `Bearer ${token}`,
        },
      }),
    ))!;
    let text = await response.text();
    return {
      status: response.status,
      text,
      attributes:
        response.status === 200 ? JSON.parse(text).data.attributes : undefined,
    };
  }

  // A read of a file's bytes through the raw file serve, which answers an
  // `Accept` no other route claims.
  async function readRaw(token: string, path: string, method = 'GET') {
    let response = (await realm.handle(
      new Request(`${realmURL.href}${path}`, {
        method,
        headers: { Accept: '*/*', Authorization: `Bearer ${token}` },
      }),
    ))!;
    return {
      status: response.status,
      headers: response.headers,
      bytes: response.status === 200 ? await body(response) : undefined,
    };
  }

  async function createCardJson(token: string, doc: unknown, dir = '') {
    let response = (await realm.handle(
      new Request(`${realmURL.href}${dir}`, {
        method: 'POST',
        headers: {
          Accept: SupportedMimeType.CardJson,
          'Content-Type': SupportedMimeType.CardJson,
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(doc),
      }),
    ))!;
    let text = await response.text();
    return {
      status: response.status,
      text,
      json: JSON.parse(text),
    };
  }

  // A card+json PATCH body for a Person, which names the card's type as every
  // card document does.
  function personPatch(attributes: Record<string, unknown>) {
    return {
      data: {
        type: 'card',
        attributes,
        meta: {
          adoptsFrom: { module: `${realmURL.href}person`, name: 'Person' },
        },
      },
    };
  }

  async function patchCardJson(
    token: string,
    path: string,
    doc: unknown,
    headers: Record<string, string> = {},
  ) {
    let response = (await realm.handle(
      new Request(`${realmURL.href}${path}`, {
        method: 'PATCH',
        headers: {
          Accept: SupportedMimeType.CardJson,
          'Content-Type': SupportedMimeType.CardJson,
          Authorization: `Bearer ${token}`,
          ...headers,
        },
        body: JSON.stringify(doc),
      }),
    ))!;
    let text = await response.text();
    return {
      status: response.status,
      text,
      json: JSON.parse(text),
    };
  }

  // The cards a search for every Person finds, by path, each with its name.
  async function searchPeople(token: string) {
    let response = (await realm.handle(
      new Request(`${realmURL.href}_search`, {
        method: 'POST',
        headers: {
          Accept: SupportedMimeType.CardJson,
          'Content-Type': 'application/json',
          'X-HTTP-Method-Override': 'QUERY',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          filter: {
            'item.on': { module: `${realmURL.href}person`, name: 'Person' },
          },
          fields: { entry: ['item'] },
        }),
      }),
    ))!;
    let text = await response.text();
    if (response.status !== 200) {
      return { status: response.status, text, names: {} };
    }
    let doc = JSON.parse(text);
    let names: Record<string, unknown> = {};
    for (let resource of [...(doc.included ?? []), ...(doc.data ?? [])]) {
      if (resource.type === 'card') {
        names[String(resource.id).replace(realmURL.href, '')] =
          resource.attributes?.name;
      }
    }
    return { status: 200, text, names };
  }

  async function overlayRows(runId: string) {
    return (await dbAdapter.execute(
      `SELECT attempt, path, size FROM run_overlay_files WHERE run_id = $1 ORDER BY attempt, path`,
      { bind: [runId] },
    )) as { attempt: string; path: string; size: number }[];
  }

  test('a staged write is visible to the run and invisible to everyone else', async function (assert) {
    let { token } = await createAutomationRunToken(dbAdapter, realm, OWNER);
    let staged = await writeText(token, 'cards/new.json', '{"staged":true}');
    assert.strictEqual(staged.status, 204, staged.text);

    assert.deepEqual(await readText(token, 'cards/new.json'), {
      status: 200,
      text: '{"staged":true}',
    });
    assert.strictEqual(
      (await readText(session(), 'cards/new.json')).status,
      404,
      'an ordinary reader does not see the staged file',
    );
    assert.strictEqual(
      (await realm.handle(
        new Request(`${realmURL.href}cards/new.json`, {
          method: 'HEAD',
          headers: { Accept: SOURCE, Authorization: `Bearer ${token}` },
        }),
      ))!.status,
      200,
      'the run finds that the staged file exists',
    );
  });

  test('a run reads the realm for a file it has not staged, and its staged copy once it has', async function (assert) {
    let { token } = await createAutomationRunToken(dbAdapter, realm, OWNER);
    assert.deepEqual(await readText(token, 'notes.txt'), {
      status: 200,
      text: 'in the realm',
    });
    await writeText(token, 'notes.txt', 'staged over the realm');
    assert.deepEqual(await readText(token, 'notes.txt'), {
      status: 200,
      text: 'staged over the realm',
    });
    assert.deepEqual(
      await readText(session(), 'notes.txt'),
      { status: 200, text: 'in the realm' },
      'the realm keeps its own copy',
    );
  });

  test('binary content is staged byte for byte', async function (assert) {
    let { token } = await createAutomationRunToken(dbAdapter, realm, OWNER);
    let bytes = new Uint8Array([0, 255, 128, 1, 2, 3, 0xc3, 0x28]);
    assert.strictEqual(await writeBytes(token, 'images/pixel.bin', bytes), 204);
    let response = (await realm.handle(
      new Request(`${realmURL.href}images/pixel.bin`, {
        headers: { Accept: SOURCE, Authorization: `Bearer ${token}` },
      }),
    ))!;
    assert.strictEqual(response.status, 200);
    assert.deepEqual([...(await body(response))], [...bytes]);
    assert.strictEqual(
      (await readText(session(), 'images/pixel.bin')).status,
      404,
    );
  });

  test('a run’s file metadata read describes the file it staged, and nobody else’s does', async function (assert) {
    let { token } = await createAutomationRunToken(dbAdapter, realm, OWNER);
    let realmMeta = await readFileMeta(token, 'notes.txt');
    assert.strictEqual(realmMeta.status, 200, realmMeta.text);
    assert.strictEqual(
      realmMeta.attributes.contentSize,
      'in the realm'.length,
      'a file the run has not staged is described as the realm holds it',
    );

    let content = 'staged over the realm';
    assert.strictEqual(
      (await writeText(token, 'notes.txt', content)).status,
      204,
    );
    let staged = await readFileMeta(token, 'notes.txt');
    assert.strictEqual(staged.status, 200, staged.text);
    assert.strictEqual(staged.attributes.name, 'notes.txt');
    assert.strictEqual(staged.attributes.contentSize, content.length);
    assert.strictEqual(
      staged.attributes.contentHash,
      computeContentHash(new TextEncoder().encode(content)),
    );

    let created = await writeText(token, 'drafts/plan.md', '# Plan');
    assert.strictEqual(created.status, 204, created.text);
    let fresh = await readFileMeta(token, 'drafts/plan.md');
    assert.strictEqual(fresh.status, 200, fresh.text);
    assert.strictEqual(fresh.attributes.contentSize, '# Plan'.length);

    let other = await readFileMeta(session(), 'notes.txt');
    assert.strictEqual(
      other.attributes.contentSize,
      'in the realm'.length,
      'an ordinary reader is described the realm’s file',
    );
    assert.strictEqual(
      (await readFileMeta(session(), 'drafts/plan.md')).status,
      404,
      'an ordinary reader finds no file the run created',
    );
  });

  test('a run’s raw byte read answers the bytes it staged, and nobody else’s does', async function (assert) {
    let { token } = await createAutomationRunToken(dbAdapter, realm, OWNER);
    let before = await readRaw(token, 'notes.txt');
    assert.strictEqual(before.status, 200);
    assert.strictEqual(new TextDecoder().decode(before.bytes), 'in the realm');

    await writeText(token, 'notes.txt', 'staged over the realm');
    let after = await readRaw(token, 'notes.txt');
    assert.strictEqual(after.status, 200);
    assert.strictEqual(
      new TextDecoder().decode(after.bytes),
      'staged over the realm',
    );
    assert.strictEqual(after.headers.get('cache-control'), 'no-store');

    let bytes = new Uint8Array([0, 255, 128, 1, 2, 3, 0xc3, 0x28]);
    assert.strictEqual(await writeBytes(token, 'images/pixel.bin', bytes), 204);
    let binary = await readRaw(token, 'images/pixel.bin');
    assert.strictEqual(binary.status, 200);
    assert.deepEqual([...binary.bytes!], [...bytes], 'byte for byte');
    let head = await readRaw(token, 'images/pixel.bin', 'HEAD');
    assert.strictEqual(head.status, 200);

    let other = await readRaw(session(), 'notes.txt');
    assert.strictEqual(
      new TextDecoder().decode(other.bytes),
      'in the realm',
      'an ordinary reader reads the realm’s bytes',
    );
    assert.strictEqual(
      (await readRaw(session(), 'images/pixel.bin')).status,
      404,
    );
  });

  test('a run lists its staged files beside the realm’s, and nobody else does', async function (assert) {
    let { token } = await createAutomationRunToken(dbAdapter, realm, OWNER);
    await writeText(token, 'logs/2026-12.jsonl', '{"n":2}\n');
    await writeText(token, 'reports/weekly/one.md', '# one');

    assert.deepEqual((await list(token, 'logs/')).names, [
      '2026-11.jsonl',
      '2026-12.jsonl',
    ]);
    assert.deepEqual((await list(session(), 'logs/')).names, ['2026-11.jsonl']);
    assert.true(
      (await list(token)).names.includes('reports/'),
      'a directory only staged files make is listed for the run',
    );
    assert.deepEqual((await list(token, 'reports/')).names, ['weekly/']);
    assert.deepEqual((await list(token, 'reports/weekly/')).names, ['one.md']);
    assert.strictEqual(
      (await list(session(), 'reports/')).status,
      404,
      'the realm has no such directory',
    );
  });

  test('the writes cap bounds the files a run stages, and a rewrite does not count again', async function (assert) {
    let { token, run } = await createAutomationRunToken(
      dbAdapter,
      realm,
      OWNER,
      {
        writesCap: 2,
      },
    );
    assert.strictEqual((await writeText(token, 'a.txt', 'a')).status, 204);
    assert.strictEqual((await writeText(token, 'b.txt', 'b')).status, 204);
    assert.strictEqual(
      (await writeText(token, 'a.txt', 'a again')).status,
      204,
      'rewriting a staged file is not another file',
    );
    assert.deepEqual(
      (await overlayRows(run.id)).map((r) => r.path),
      ['a.txt', 'b.txt'],
    );
    let refused = await writeText(token, 'c.txt', 'c');
    assert.strictEqual(refused.status, 403);
    assert.true(refused.text.includes('at most 2 files'), refused.text);
    assert.deepEqual(
      await overlayRows(run.id),
      [],
      'the file past the cap ended the run, which drops what it staged',
    );
  });

  test('a write past the writes cap ends the run, so its later calls are refused', async function (assert) {
    let { token, run } = await createAutomationRunToken(
      dbAdapter,
      realm,
      OWNER,
      { writesCap: 1 },
    );
    assert.strictEqual((await writeText(token, 'a.txt', 'a')).status, 204);
    let refused = await writeText(token, 'b.txt', 'b');
    assert.strictEqual(refused.status, 403, refused.text);
    let [row] = (await dbAdapter.execute(
      `SELECT state, error_reason, error_message FROM automation_runs WHERE id = '${run.id}'`,
    )) as { state: string; error_reason: string; error_message: string }[];
    assert.deepEqual(
      row,
      {
        state: 'error',
        error_reason: 'hit-a-cap',
        error_message: 'The run hit its writes cap',
      },
      'the run ended at its writes cap',
    );
    assert.strictEqual(
      (await writeText(token, 'a.txt', 'a again')).status,
      401,
      'a call after the run ended is refused as not running',
    );
    assert.strictEqual(
      (await readText(session(), 'a.txt')).status,
      404,
      'nothing the run staged reached the realm',
    );
  });

  test('an atomic write past the writes cap ends the run, so its later calls are refused', async function (assert) {
    let { token, run } = await createAutomationRunToken(
      dbAdapter,
      realm,
      OWNER,
      { writesCap: 1 },
    );
    let first = await atomic(token, [updateAda('Ada Lovelace')]);
    assert.strictEqual(first.status, 201, first.text);
    let refused = await atomic(token, [
      {
        op: 'add',
        href: './people/grace.json',
        data: {
          type: 'card',
          attributes: { name: 'Grace', nicknames: [] },
          meta: { adoptsFrom: { module: '../person', name: 'Person' } },
        },
      },
    ]);
    assert.strictEqual(refused.status, 403, refused.text);
    assert.strictEqual(
      JSON.parse(refused.text).errors?.[0]?.code,
      'writes-cap',
    );
    let [row] = (await dbAdapter.execute(
      `SELECT state, error_reason, error_message FROM automation_runs WHERE id = '${run.id}'`,
    )) as { state: string; error_reason: string; error_message: string }[];
    assert.deepEqual(
      row,
      {
        state: 'error',
        error_reason: 'hit-a-cap',
        error_message: 'The run hit its writes cap',
      },
      'the run ended at its writes cap',
    );
    assert.deepEqual(
      await overlayRows(run.id),
      [],
      'ending the run dropped what it staged',
    );
    assert.strictEqual(
      (await atomic(token, [updateAda('Ada again')])).status,
      401,
      'a call after the run ended is refused as not running',
    );
  });

  test('a run may not write realm.json', async function (assert) {
    let { token, run } = await createAutomationRunToken(
      dbAdapter,
      realm,
      OWNER,
    );
    assert.strictEqual(
      (await writeText(token, 'realm.json', '{}')).status,
      403,
    );
    assert.deepEqual(await overlayRows(run.id), []);
  });

  test('a run may not write a module', async function (assert) {
    let { token, run } = await createAutomationRunToken(
      dbAdapter,
      realm,
      OWNER,
    );
    for (let path of ['mine.gts', 'mine.ts', 'mine.gjs', 'mine.js']) {
      let refused = await writeText(token, path, `export class Mine {}`);
      assert.strictEqual(refused.status, 403, `${path}: ${refused.text}`);
    }
    assert.deepEqual(await overlayRows(run.id), []);
  });

  test('a run may not write a file a module’s name would resolve to', async function (assert) {
    let { token, run } = await createAutomationRunToken(
      dbAdapter,
      realm,
      OWNER,
    );
    let refused = await writeText(token, 'thing', `export class Thing {}`);
    assert.strictEqual(refused.status, 403, refused.text);
    assert.deepEqual(await overlayRows(run.id), []);
  });

  test('a run’s card may not name a type from a file that isn’t a module', async function (assert) {
    let { token, run } = await createAutomationRunToken(
      dbAdapter,
      realm,
      OWNER,
    );
    let source = `import { Automation } from '@cardstack/catalog/automation/automation';
export class Mine extends Automation {}`;
    assert.strictEqual(
      (await writeText(token, 'mine.txt', source)).status,
      204,
      'plain text is staged',
    );
    let card = (module: string, name: string) =>
      JSON.stringify({
        data: {
          type: 'card',
          attributes: {},
          meta: { adoptsFrom: { module, name } },
        },
      });
    for (let module of ['./mine.txt', './mine', './nowhere']) {
      let refused = await writeText(token, 'x.json', card(module, 'Mine'));
      assert.strictEqual(refused.status, 403, `${module}: ${refused.text}`);
    }
    // A key spelled with escapes names the same type once parsed.
    for (let [module, name] of [
      ['@cardstack/catalog/automation/automation', 'Automation'],
      ['@cardstack/catalog/realm-policy/realm-policy', 'RealmPolicy'],
      ['./mine.txt', 'Mine'],
    ]) {
      let escaped = card(module, name).replace(
        '"adoptsFrom"',
        '"\\u0061doptsFrom"',
      );
      assert.false(escaped.includes('adoptsFrom'), 'the key is escaped');
      let refused = await writeText(token, 'x.json', escaped);
      assert.strictEqual(refused.status, 403, `${module}: ${refused.text}`);
    }
    // A reader decodes a bad byte as U+FFFD and drops a leading byte-order
    // mark, so either would leave the card readable but unjudged.
    let encoder = new TextEncoder();
    for (let [module, name] of [
      ['@cardstack/catalog/automation/automation', 'Automation'],
      ['@cardstack/catalog/realm-policy/realm-policy', 'RealmPolicy'],
    ]) {
      let document = JSON.stringify({
        data: {
          type: 'card',
          attributes: { title: 'BAD' },
          meta: { adoptsFrom: { module, name } },
        },
      });
      let [before, after] = document.split('BAD');
      let badByte = new Uint8Array([
        ...encoder.encode(before),
        0xff,
        ...encoder.encode(after),
      ]);
      let byteOrderMark = new Uint8Array([
        0xef,
        0xbb,
        0xbf,
        ...encoder.encode(document),
      ]);
      for (let [label, bytes] of [
        ['a bad byte', badByte],
        ['a byte-order mark', byteOrderMark],
      ] as const) {
        assert.strictEqual(
          await writeBytes(token, 'x.json', bytes),
          403,
          `${name} with ${label} as octet-stream`,
        );
        let asSource = (await realm.handle(
          new Request(`${realmURL.href}x.json`, {
            method: 'POST',
            headers: { Accept: SOURCE, Authorization: `Bearer ${token}` },
            body: bytes,
          }),
        ))!;
        assert.strictEqual(
          asSource.status,
          403,
          `${name} with ${label} as card source`,
        );
      }
    }
    let named = await writeText(token, 'y.json', card('./thing', 'Thing'));
    assert.strictEqual(named.status, 204, named.text);
    assert.deepEqual(
      (await overlayRows(run.id)).map((row) => row.path),
      ['mine.txt', 'y.json'],
    );
  });

  async function removalRows(runId: string) {
    return (
      (await dbAdapter.execute(
        `SELECT path, removed, size FROM run_overlay_files WHERE run_id = $1 ORDER BY path`,
        { bind: [runId] },
      )) as { path: string; removed: boolean; size: number }[]
    ).map(({ path, removed, size }) => ({ path, removed, size }));
  }

  test('a run’s removal is staged: the run reads nothing there, and everyone else reads the realm’s file', async function (assert) {
    let { token, run } = await createAutomationRunToken(
      dbAdapter,
      realm,
      OWNER,
    );
    let removed = await remove(token, 'notes.txt', SOURCE);
    assert.strictEqual(removed.status, 204, removed.text);

    assert.strictEqual((await readText(token, 'notes.txt')).status, 404);
    assert.strictEqual((await readRaw(token, 'notes.txt')).status, 404);
    assert.strictEqual((await readFileMeta(token, 'notes.txt')).status, 404);
    assert.notOk(
      (await list(token)).names.includes('notes.txt'),
      'the run’s listing leaves the file out',
    );

    assert.deepEqual(await readText(session(), 'notes.txt'), {
      status: 200,
      text: 'in the realm',
    });
    assert.ok(
      (await list(session())).names.includes('notes.txt'),
      'everyone else lists the file',
    );
    assert.deepEqual(await removalRows(run.id), [
      { path: 'notes.txt', removed: true, size: 0 },
    ]);

    assert.strictEqual(
      (await remove(token, 'notes.txt', SOURCE)).status,
      404,
      'a file the run removed is not there to remove again',
    );
  });

  test('a run’s card removal is staged, and its card read and search leave the card out', async function (assert) {
    let { token, run } = await createAutomationRunToken(
      dbAdapter,
      realm,
      OWNER,
    );
    assert.strictEqual(
      (await searchPeople(token)).names['people/ada'],
      'Ada',
      'the run’s search finds the card before the removal',
    );
    let removed = await remove(token, 'people/ada', SupportedMimeType.CardJson);
    assert.strictEqual(removed.status, 204, removed.text);

    assert.strictEqual((await readCard(token, 'people/ada')).status, 404);
    assert.strictEqual((await readText(token, 'people/ada.json')).status, 404);
    let search = await searchPeople(token);
    assert.strictEqual(search.status, 200, search.text);
    assert.notOk(
      'people/ada' in search.names,
      'the run’s search omits the card it removed',
    );
    assert.notOk(
      JSON.parse(search.text).data.some((entry: { id: string }) =>
        entry.id.endsWith('people/ada'),
      ),
      'and has no entry for it',
    );

    assert.strictEqual(
      (await readCard(session(), 'people/ada')).status,
      200,
      'the realm keeps the card',
    );
    assert.strictEqual(
      (await searchPeople(session())).names['people/ada'],
      'Ada',
      'everyone else’s search finds it',
    );
    assert.deepEqual(await removalRows(run.id), [
      { path: 'people/ada.json', removed: true, size: 0 },
    ]);
  });

  test('a run’s delete operation is staged, and later entries find no card there', async function (assert) {
    let { token, run } = await createAutomationRunToken(
      dbAdapter,
      realm,
      OWNER,
    );
    let batch = await operations(token, [
      { op: 'invoke', 'boxel:name': 'delete', href: './people/ada' },
    ]);
    assert.strictEqual(batch.status, 200, batch.text);
    assert.deepEqual(await removalRows(run.id), [
      { path: 'people/ada.json', removed: true, size: 0 },
    ]);

    let read = await operations(token, [
      { op: 'invoke', 'boxel:name': 'read', href: './people/ada' },
    ]);
    assert.strictEqual(read.status, 404, read.text);
    assert.strictEqual(
      (await readCard(session(), 'people/ada')).status,
      200,
      'the realm keeps the card',
    );
  });

  test('a run’s write at a path it removed replaces the removal, and a removal replaces a write', async function (assert) {
    let { token, run } = await createAutomationRunToken(
      dbAdapter,
      realm,
      OWNER,
    );
    assert.strictEqual((await remove(token, 'notes.txt', SOURCE)).status, 204);
    assert.strictEqual(
      (await writeText(token, 'notes.txt', 'back again')).status,
      204,
    );
    assert.deepEqual(await readText(token, 'notes.txt'), {
      status: 200,
      text: 'back again',
    });
    assert.deepEqual(await removalRows(run.id), [
      { path: 'notes.txt', removed: false, size: 10 },
    ]);

    assert.strictEqual(
      (await writeText(token, 'scratch.txt', 'only the run’s')).status,
      204,
    );
    assert.strictEqual(
      (await remove(token, 'scratch.txt', SOURCE)).status,
      204,
      'a run removes a file only it staged',
    );
    assert.strictEqual((await readText(token, 'scratch.txt')).status, 404);
    assert.deepEqual(await removalRows(run.id), [
      { path: 'notes.txt', removed: false, size: 10 },
      { path: 'scratch.txt', removed: true, size: 0 },
    ]);
  });

  test('a run may not remove what it may not write', async function (assert) {
    let { token, run } = await createAutomationRunToken(
      dbAdapter,
      realm,
      OWNER,
    );
    for (let path of ['realm.json', 'thing.gts']) {
      let refused = await remove(token, path, SOURCE);
      assert.strictEqual(refused.status, 403, `${path}: ${refused.text}`);
      assert.ok(
        refused.text.includes('An automation run may not remove'),
        refused.text,
      );
    }
    assert.deepEqual(await removalRows(run.id), [], 'nothing is staged');
  });

  test('a run may not remove a RealmPolicy card or an automation card the realm stores', async function (assert) {
    for (let [path, module, name] of [
      [
        'guards/policy',
        '@cardstack/catalog/realm-policy/realm-policy',
        'RealmPolicy',
      ],
      [
        'guards/nightly',
        '@cardstack/catalog/automation/automation',
        'Automation',
      ],
    ]) {
      await realm.write(
        `${path}.json`,
        JSON.stringify({
          data: {
            type: 'card',
            attributes: {},
            meta: { adoptsFrom: { module, name } },
          },
        }),
      );
    }
    let { token, run } = await createAutomationRunToken(
      dbAdapter,
      realm,
      OWNER,
    );
    for (let [path, named] of [
      ['guards/policy', 'a RealmPolicy card'],
      ['guards/nightly', 'an automation card'],
    ]) {
      for (let accept of [SOURCE, SupportedMimeType.CardJson]) {
        let refused = await remove(token, path, accept);
        assert.strictEqual(refused.status, 403, `${path}: ${refused.text}`);
        assert.ok(
          refused.text.includes(`An automation run may not remove ${named}`),
          refused.text,
        );
      }
    }
    assert.deepEqual(await removalRows(run.id), [], 'nothing is staged');
  });

  test('a run’s card read leaves a linked card it removed out of the document', async function (assert) {
    await realm.write(
      'friend.gts',
      `import { CardDef, field, linksTo } from 'https://cardstack.com/base/card-api';
import { Person } from './person';
export class Friend extends CardDef {
  @field pal = linksTo(Person);
}`,
    );
    await realm.write(
      'friends/bo.json',
      JSON.stringify({
        data: {
          type: 'card',
          attributes: {},
          relationships: { pal: { links: { self: '../people/ada' } } },
          meta: { adoptsFrom: { module: '../friend', name: 'Friend' } },
        },
      }),
    );
    let linked = (text: string) =>
      ((JSON.parse(text).included ?? []) as { id: string }[]).some((r) =>
        r.id.endsWith('people/ada'),
      );
    let { token } = await createAutomationRunToken(dbAdapter, realm, OWNER);
    let before = await readCard(token, 'friends/bo');
    assert.strictEqual(before.status, 200, before.text);
    assert.true(linked(before.text), 'the linked card is included');

    let removed = await remove(token, 'people/ada', SupportedMimeType.CardJson);
    assert.strictEqual(removed.status, 204, removed.text);
    let after = await readCard(token, 'friends/bo');
    assert.strictEqual(after.status, 200, after.text);
    assert.false(linked(after.text), 'the run’s read leaves it out');
    assert.true(
      linked((await readCard(session(), 'friends/bo')).text),
      'everyone else’s read still includes it',
    );
  });

  test('a run’s reads of what links to or depends on a card it staged answer the staged card, or are refused', async function (assert) {
    await realm.write(
      'pal.gts',
      `import { CardDef, field, linksTo } from 'https://cardstack.com/base/card-api';
import { Person } from './person';
export class Pal extends CardDef {
  @field pal = linksTo(Person);
}`,
    );
    await realm.write(
      'pals/cy.json',
      JSON.stringify({
        data: {
          type: 'card',
          attributes: {},
          relationships: { pal: { links: { self: '../people/ada' } } },
          meta: { adoptsFrom: { module: '../pal', name: 'Pal' } },
        },
      }),
    );
    let linkedName = (text: string) =>
      (
        (JSON.parse(text).included ?? []) as {
          id: string;
          attributes?: { name?: string };
        }[]
      ).find((r) => r.id.endsWith('people/ada'))?.attributes?.name;
    let dependencyReads: [string, string][] = [
      [
        `_dependencies?url=${realmURL.href}people/ada`,
        SupportedMimeType.JSONAPI,
      ],
      [
        `_card-dependencies?url=${realmURL.href}people/ada`,
        SupportedMimeType.CardDependencies,
      ],
      ['_types', SupportedMimeType.CardTypeSummary],
      ['_definition?module=pal&name=Pal', SupportedMimeType.JSONAPI],
      ['_indexing-errors', SupportedMimeType.JSONAPI],
      ['_publishability', SupportedMimeType.JSONAPI],
      ['_host-routes', SupportedMimeType.JSON],
    ];
    let renderingReads: [string, string][] = [
      ['pals/cy', SupportedMimeType.CardHtml],
      ['pals/cy', SupportedMimeType.Markdown],
    ];
    let { token } = await createAutomationRunToken(dbAdapter, realm, OWNER);
    let realmStatus = new Map<string, number>();
    for (let [path, accept] of [...dependencyReads, ...renderingReads]) {
      let ordinary = await readAs(session(), path, accept);
      realmStatus.set(`${path} ${accept}`, ordinary.status);
      assert.strictEqual(
        (await readAs(token, path, accept)).status,
        ordinary.status,
        `${path} as ${accept}: before the run stages, it is answered as the realm answers`,
      );
    }
    // The test realm prerenders html but no markdown, so the html read is
    // the one that shows the refusal below comes from the run's staging.
    for (let [path, accept] of renderingReads.filter(
      ([, accept]) => accept === SupportedMimeType.CardHtml,
    )) {
      assert.strictEqual(
        realmStatus.get(`${path} ${accept}`),
        200,
        `${path} as ${accept}: the realm has a rendering to answer with`,
      );
    }

    let write = await writeText(
      token,
      'people/ada.json',
      JSON.stringify({
        data: {
          type: 'card',
          attributes: { name: 'Ada Lovelace', nicknames: [] },
          meta: { adoptsFrom: { module: '../person', name: 'Person' } },
        },
      }),
    );
    assert.strictEqual(write.status, 204, write.text);

    let runRead = await readCard(token, 'pals/cy');
    assert.strictEqual(runRead.status, 200, runRead.text);
    assert.strictEqual(
      linkedName(runRead.text),
      'Ada Lovelace',
      'the run’s read includes the linked card as the run staged it',
    );
    assert.strictEqual(
      linkedName((await readCard(session(), 'pals/cy')).text),
      'Ada',
      'everyone else’s read includes the realm’s version',
    );

    for (let [path, accept] of [...dependencyReads, ...renderingReads]) {
      let refused = await readAs(token, path, accept);
      assert.strictEqual(
        refused.status,
        406,
        `${path} as ${accept}: indexing made this from the committed card: ${refused.text}`,
      );
      assert.ok(
        refused.text.includes('this run'),
        `${path} as ${accept}: the refusal names the run's staged files: ${refused.text}`,
      );
      // The realm's own answer can change while the test runs, as indexing
      // renders the card's markdown, so the ordinary read is checked only for
      // the run's refusal.
      let ordinary = await readAs(session(), path, accept);
      assert.notOk(
        ordinary.text.includes('this run'),
        `${path} as ${accept}: an ordinary reader isn't refused for what the run staged: ${ordinary.text}`,
      );
    }

    let html = await readAs(
      token,
      '_search',
      SupportedMimeType.CardJson,
      'POST',
      JSON.stringify({
        filter: {
          'item.on': { module: `${realmURL.href}person`, name: 'Person' },
        },
      }),
    );
    assert.strictEqual(
      html.status,
      406,
      `a run’s search for html is refused once it has staged: ${html.text}`,
    );
    let items = await searchPeople(token);
    assert.strictEqual(items.status, 200, items.text);
    assert.strictEqual(
      items.names['people/ada'],
      'Ada Lovelace',
      'a run’s item search answers the card as staged',
    );

    let canClose = async (t: string) => {
      let response = await readAs(
        t,
        '_capabilities',
        SupportedMimeType.JSON,
        'POST',
        JSON.stringify({
          checks: [
            { operation: 'close', target: `${realmURL.href}notices/fresh` },
          ],
        }),
      );
      return JSON.parse(response.text).checks?.[0]?.allowed;
    };
    assert.false(
      await canClose(token),
      'no card is there before the run stages one',
    );
    let notice = await atomic(token, [
      {
        op: 'add',
        href: './notices/fresh.json',
        data: {
          type: 'card',
          attributes: { body: 'Fresh', status: 'open' },
          meta: { adoptsFrom: { module: '../notice', name: 'Notice' } },
        },
      },
    ]);
    assert.strictEqual(notice.status, 201, notice.text);
    assert.true(
      await canClose(token),
      'the run’s capability check judges the notice it staged',
    );
    assert.false(
      await canClose(session()),
      'an ordinary caller’s check finds no notice there',
    );

    let mtimes = async (t: string) =>
      JSON.parse((await readAs(t, '_mtimes', SupportedMimeType.Mtimes)).text)
        .data.attributes.mtimes as Record<string, number>;
    assert.strictEqual(
      (await writeText(token, 'drafts/new.txt', 'new')).status,
      204,
    );
    assert.strictEqual((await remove(token, 'notes.txt', SOURCE)).status, 204);
    let runMtimes = await mtimes(token);
    assert.ok(
      runMtimes[`${realmURL.href}drafts/new.txt`],
      'the run’s mtimes list a file only it created',
    );
    assert.false(
      `${realmURL.href}notes.txt` in runMtimes,
      'the run’s mtimes leave out a file it removed',
    );
    let realmMtimes = await mtimes(session());
    assert.false(`${realmURL.href}drafts/new.txt` in realmMtimes);
    assert.ok(realmMtimes[`${realmURL.href}notes.txt`]);

    let add = await atomic(token, [
      {
        op: 'add',
        href: './people/grace.json',
        data: {
          type: 'card',
          attributes: { name: 'Grace', nicknames: [] },
          meta: { adoptsFrom: { module: '../person', name: 'Person' } },
        },
      },
    ]);
    assert.strictEqual(add.status, 201, add.text);
    let source = await readAs(token, 'people/grace', SOURCE);
    assert.strictEqual(
      source.status,
      302,
      'the run’s source read of a card only it created redirects to its document',
    );
    assert.ok(source.headers.get('location')?.endsWith('people/grace.json'));
    assert.strictEqual(
      (await readAs(session(), 'people/grace', SOURCE)).status,
      404,
      'an ordinary reader finds nothing there',
    );
  });

  test('a removal counts against the writes cap', async function (assert) {
    let { token, run } = await createAutomationRunToken(
      dbAdapter,
      realm,
      OWNER,
      { writesCap: 1 },
    );
    assert.strictEqual((await remove(token, 'notes.txt', SOURCE)).status, 204);
    assert.deepEqual(await removalRows(run.id), [
      { path: 'notes.txt', removed: true, size: 0 },
    ]);
    let over = await writeText(token, 'more.txt', 'one too many');
    assert.strictEqual(over.status, 403, over.text);
    assert.true(over.text.includes('at most 1 files'), over.text);
    assert.deepEqual(
      await removalRows(run.id),
      [],
      'the file past the cap ended the run, which drops the staged removal too',
    );
  });

  test('a run’s appendLine is applied to its overlay, and the run reads the line back', async function (assert) {
    let { token, run } = await createAutomationRunToken(
      dbAdapter,
      realm,
      OWNER,
    );
    for (let n of [2, 3]) {
      let answer = await operations(token, [
        {
          op: 'invoke',
          'boxel:name': 'appendLine',
          href: './logs/2026-11.jsonl',
          data: { line: `{"n":${n}}` },
        },
      ]);
      assert.strictEqual(answer.status, 200, answer.text);
    }
    assert.deepEqual(
      await readText(token, 'logs/2026-11.jsonl'),
      { status: 200, text: '{"n":1}\n{"n":2}\n{"n":3}\n' },
      'the second append is made to the file as the first left it',
    );
    assert.deepEqual(
      await readText(session(), 'logs/2026-11.jsonl'),
      { status: 200, text: '{"n":1}\n' },
      'an ordinary reader sees the realm’s file',
    );
    assert.deepEqual(
      (await overlayRows(run.id)).map((row) => row.path),
      ['logs/2026-11.jsonl'],
    );
  });

  test('a run’s write operation on a card is applied to its overlay, and the run reads the card back', async function (assert) {
    let { token } = await createAutomationRunToken(dbAdapter, realm, OWNER);
    let answer = await operations(token, [
      {
        op: 'invoke',
        'boxel:name': 'appendContainsMany',
        href: './people/ada',
        data: { field: 'nicknames', items: ['Countess'] },
      },
    ]);
    assert.strictEqual(answer.status, 200, answer.text);

    let second = await operations(token, [
      {
        op: 'invoke',
        'boxel:name': 'appendContainsMany',
        href: './people/ada',
        data: { field: 'nicknames', items: ['Enchantress'] },
      },
    ]);
    assert.strictEqual(second.status, 200, second.text);

    let staged = await readCard(token, 'people/ada');
    assert.strictEqual(staged.status, 200, staged.text);
    assert.deepEqual(
      staged.data.attributes.nicknames,
      ['Countess', 'Enchantress'],
      'the second append splices into the card as the first staged it',
    );
    assert.deepEqual(
      (await readCard(session(), 'people/ada')).data.attributes.nicknames,
      [],
      'an ordinary reader sees the indexed card',
    );
  });

  test('a run’s cards.update is staged, and its card read and search answer the staged card', async function (assert) {
    let { token, run } = await createAutomationRunToken(
      dbAdapter,
      realm,
      OWNER,
    );
    let update = await atomic(token, [updateAda('Ada Lovelace')]);
    assert.strictEqual(update.status, 201, update.text);
    assert.deepEqual(
      (await overlayRows(run.id)).map((row) => row.path),
      ['people/ada.json'],
    );

    let staged = await readCard(token, 'people/ada');
    assert.strictEqual(staged.status, 200, staged.text);
    assert.strictEqual(staged.data.attributes.name, 'Ada Lovelace');
    assert.strictEqual(staged.data.id, `${realmURL.href}people/ada`);
    assert.strictEqual(
      staged.data.meta.adoptsFrom.module,
      `${realmURL.href}person`,
      'the type’s module is resolved against the card',
    );

    let found = await searchPeople(token);
    assert.strictEqual(found.status, 200, found.text);
    assert.deepEqual(
      found.names,
      { 'people/ada': 'Ada Lovelace' },
      'the search hit comes back staged',
    );

    assert.strictEqual(
      (await readCard(session(), 'people/ada')).data.attributes.name,
      'Ada',
      'an ordinary reader’s card read sees the indexed card',
    );
    assert.deepEqual(
      (await searchPeople(session())).names,
      { 'people/ada': 'Ada' },
      'an ordinary reader’s search sees the indexed card',
    );
  });

  test('a run’s update operation merges into the card as the run staged it', async function (assert) {
    let { token } = await createAutomationRunToken(dbAdapter, realm, OWNER);
    let renamed = await atomic(token, [updateAda('Ada Lovelace')]);
    assert.strictEqual(renamed.status, 201, renamed.text);
    let update = await operations(token, [
      {
        op: 'invoke',
        'boxel:name': 'update',
        href: './people/ada',
        data: {
          type: 'card',
          attributes: { nicknames: ['Countess'] },
          meta: {
            adoptsFrom: { module: `${realmURL.href}person`, name: 'Person' },
          },
        },
      },
    ]);
    assert.strictEqual(update.status, 200, update.text);
    let staged = await readCard(token, 'people/ada');
    assert.strictEqual(staged.data.attributes.name, 'Ada Lovelace');
    assert.deepEqual(staged.data.attributes.nicknames, ['Countess']);
  });

  test('a card read of a staged file that isn’t a card document is refused, not answered from the realm', async function (assert) {
    let { token } = await createAutomationRunToken(dbAdapter, realm, OWNER);
    let write = await writeText(token, 'people/ada.json', 'not a document');
    assert.strictEqual(write.status, 204, write.text);
    let read = await readCard(token, 'people/ada');
    assert.strictEqual(read.status, 422, read.text);
    assert.strictEqual(
      (await readCard(session(), 'people/ada')).data.attributes.name,
      'Ada',
    );
  });

  test('a run’s card+json HEAD and GET answer the card or file it staged', async function (assert) {
    let { token } = await createAutomationRunToken(dbAdapter, realm, OWNER);
    let realmHead = await readAs(
      token,
      'people/ada',
      SupportedMimeType.CardJson,
      'HEAD',
    );
    assert.strictEqual(realmHead.status, 200);
    assert.ok(
      realmHead.headers.get('etag'),
      'a card the run has not staged is answered as the realm holds it',
    );

    let write = await writeText(
      token,
      'people/ada.json',
      JSON.stringify({
        data: {
          type: 'card',
          attributes: { name: 'Ada Lovelace', nicknames: [] },
          meta: { adoptsFrom: { module: '../person', name: 'Person' } },
        },
      }),
    );
    assert.strictEqual(write.status, 204, write.text);
    let add = await atomic(token, [
      {
        op: 'add',
        href: './people/grace.json',
        data: {
          type: 'card',
          attributes: { name: 'Grace', nicknames: [] },
          meta: { adoptsFrom: { module: '../person', name: 'Person' } },
        },
      },
    ]);
    assert.strictEqual(add.status, 201, add.text);

    for (let path of ['people/ada', 'people/grace']) {
      let get = await readAs(token, path, SupportedMimeType.CardJson);
      let head = await readAs(token, path, SupportedMimeType.CardJson, 'HEAD');
      assert.strictEqual(get.status, 200, get.text);
      assert.strictEqual(head.status, 200, `${path}: the run finds the card`);
      assert.strictEqual(head.text, '', `${path}: a HEAD has no body`);
      for (let name of ['content-type', 'cache-control', 'etag']) {
        assert.strictEqual(
          head.headers.get(name),
          get.headers.get(name),
          `${path}: the HEAD's ${name} is the GET's`,
        );
      }
      assert.strictEqual(head.headers.get('cache-control'), 'no-store');
    }

    let realmFileBefore = await readAs(
      session(),
      'notes.txt',
      SupportedMimeType.CardJson,
    );
    assert.strictEqual(realmFileBefore.status, 200, realmFileBefore.text);
    let files: [string, string][] = [
      ['notes.txt', 'staged over the realm'],
      ['drafts/plan.md', '# Plan'],
    ];
    for (let [path, content] of files) {
      assert.strictEqual((await writeText(token, path, content)).status, 204);
      let get = await readAs(token, path, SupportedMimeType.CardJson);
      assert.strictEqual(get.status, 200, get.text);
      assert.strictEqual(
        JSON.parse(get.text).data.attributes.contentSize,
        content.length,
        `${path}: the GET describes the file the run staged`,
      );
      let head = await readAs(token, path, SupportedMimeType.CardJson, 'HEAD');
      assert.strictEqual(head.status, 200, `${path}: the run finds the file`);
      assert.strictEqual(head.text, '', `${path}: a HEAD has no body`);
      for (let name of ['content-type', 'cache-control', 'etag']) {
        assert.strictEqual(
          head.headers.get(name),
          get.headers.get(name),
          `${path}: the HEAD's ${name} is the GET's`,
        );
      }
      assert.strictEqual(head.headers.get('cache-control'), 'no-store');
    }
    let realmFile = await readAs(
      session(),
      'notes.txt',
      SupportedMimeType.CardJson,
    );
    assert.deepEqual(
      JSON.parse(realmFile.text).data.attributes,
      JSON.parse(realmFileBefore.text).data.attributes,
      'an ordinary reader is described the realm’s file, as before the run staged it',
    );
    assert.strictEqual(
      (await readAs(session(), 'drafts/plan.md', SupportedMimeType.CardJson))
        .status,
      404,
      'an ordinary reader finds no file the run created',
    );

    let notACard = await writeText(token, 'people/ada.json', 'not a document');
    assert.strictEqual(notACard.status, 204, notACard.text);
    assert.strictEqual(
      (await readAs(token, 'people/ada', SupportedMimeType.CardJson, 'HEAD'))
        .status,
      422,
      'a staged file that isn’t a card document is refused, as the GET refuses it',
    );

    let other = await readAs(
      session(),
      'people/ada',
      SupportedMimeType.CardJson,
      'HEAD',
    );
    assert.strictEqual(other.status, 200);
    assert.strictEqual(
      other.headers.get('etag'),
      realmHead.headers.get('etag'),
      'an ordinary reader is answered with the realm’s card',
    );
    assert.strictEqual(
      (
        await readAs(
          session(),
          'people/grace',
          SupportedMimeType.CardJson,
          'HEAD',
        )
      ).status,
      404,
      'an ordinary reader finds no card the run created',
    );
  });

  test('a run’s reads of a card or file it staged the removal of answer 404, and its card HEAD sends no validator once it has staged a removal', async function (assert) {
    let { token } = await createAutomationRunToken(dbAdapter, realm, OWNER);
    let before = await readAs(token, 'memos/m1', SupportedMimeType.CardJson);
    assert.strictEqual(before.status, 200, before.text);
    assert.ok(
      before.headers.get('etag'),
      'before staging a removal, the run is sent the realm’s validator',
    );

    assert.strictEqual(
      (await remove(token, 'people/ada', SupportedMimeType.CardJson)).status,
      204,
    );
    assert.strictEqual((await remove(token, 'notes.txt', SOURCE)).status, 204);

    let reads: [string, string, string?][] = [
      ['people/ada', SupportedMimeType.CardJson],
      ['people/ada', SupportedMimeType.CardJson, 'HEAD'],
      ['people/ada', SupportedMimeType.CardHtml],
      ['people/ada', SupportedMimeType.Markdown],
      ['_capture/people/ada?name=thumb', '*/*'],
      ['notes.txt', SupportedMimeType.CardJson],
      ['notes.txt', SupportedMimeType.CardJson, 'HEAD'],
      ['notes.txt', SupportedMimeType.FileMetaHtml],
      ['notes.txt', SupportedMimeType.Markdown],
      ['_capture/notes.txt?name=thumb', '*/*'],
    ];
    for (let [path, accept, method] of reads) {
      assert.strictEqual(
        (await readAs(token, path, accept, method)).status,
        404,
        `${method ?? 'GET'} ${path} as ${accept}: the run sees nothing there`,
      );
    }
    for (let [path, accept] of [
      ['people/ada', SupportedMimeType.CardJson],
      ['notes.txt', SupportedMimeType.CardJson],
    ]) {
      assert.strictEqual(
        (await readAs(session(), path, accept)).status,
        200,
        `${path}: an ordinary reader still finds the realm’s version`,
      );
    }

    let get = await readAs(token, 'memos/m1', SupportedMimeType.CardJson);
    let head = await readAs(
      token,
      'memos/m1',
      SupportedMimeType.CardJson,
      'HEAD',
    );
    assert.strictEqual(get.status, 200, get.text);
    assert.strictEqual(head.status, 200);
    for (let response of [get, head]) {
      assert.strictEqual(response.headers.get('cache-control'), 'no-store');
      assert.strictEqual(response.headers.get('etag'), null);
    }
    for (let method of ['GET', 'HEAD']) {
      let conditional = (await realm.handle(
        new Request(`${realmURL.href}memos/m1`, {
          method,
          headers: {
            Accept: SupportedMimeType.CardJson,
            Authorization: `Bearer ${token}`,
            'If-None-Match': before.headers.get('etag')!,
          },
        }),
      ))!;
      assert.strictEqual(
        conditional.status,
        200,
        `a ${method} with the validator it read before the removal is not a 304`,
      );
      assert.strictEqual(conditional.headers.get('etag'), null);
      assert.strictEqual(conditional.headers.get('cache-control'), 'no-store');
    }
  });

  test('a run’s html, markdown and capture reads of a card or file it staged are refused, since only indexing renders', async function (assert) {
    let { token } = await createAutomationRunToken(dbAdapter, realm, OWNER);
    let reads: [string, string][] = [
      ['people/ada', SupportedMimeType.CardHtml],
      ['people/ada', SupportedMimeType.Markdown],
      ['people/grace', SupportedMimeType.CardHtml],
      ['people/grace', SupportedMimeType.Markdown],
      ['notes.txt', SupportedMimeType.FileMetaHtml],
      ['notes.txt', SupportedMimeType.Markdown],
      ['drafts/plan.md', SupportedMimeType.FileMetaHtml],
      ['drafts/plan.md', SupportedMimeType.Markdown],
      ['_capture/people/ada?name=thumb', '*/*'],
      ['_capture/people/grace?name=thumb', '*/*'],
      ['_capture/notes.txt?name=thumb', '*/*'],
    ];
    let realmStatus = new Map<string, number>();
    for (let [path, accept] of reads) {
      let ordinary = await readAs(session(), path, accept);
      realmStatus.set(`${path} ${accept}`, ordinary.status);
      assert.strictEqual(
        (await readAs(token, path, accept)).status,
        ordinary.status,
        `${path} as ${accept}: a path the run has not staged is answered as the realm answers it`,
      );
    }

    let write = await writeText(
      token,
      'people/ada.json',
      JSON.stringify({
        data: {
          type: 'card',
          attributes: { name: 'Ada Lovelace', nicknames: [] },
          meta: { adoptsFrom: { module: '../person', name: 'Person' } },
        },
      }),
    );
    assert.strictEqual(write.status, 204, write.text);
    let add = await atomic(token, [
      {
        op: 'add',
        href: './people/grace.json',
        data: {
          type: 'card',
          attributes: { name: 'Grace', nicknames: [] },
          meta: { adoptsFrom: { module: '../person', name: 'Person' } },
        },
      },
    ]);
    assert.strictEqual(add.status, 201, add.text);
    assert.strictEqual(
      (await writeText(token, 'notes.txt', 'staged over the realm')).status,
      204,
    );
    assert.strictEqual(
      (await writeText(token, 'drafts/plan.md', '# Plan')).status,
      204,
    );

    for (let [path, accept] of reads) {
      let staged = await readAs(token, path, accept);
      assert.strictEqual(
        staged.status,
        406,
        `${path} as ${accept}: the run's staged version has no rendering`,
      );
      assert.ok(
        staged.text.includes('this run staged'),
        `${path} as ${accept}: the refusal says why: ${staged.text}`,
      );
      assert.strictEqual(
        (await readAs(session(), path, accept)).status,
        realmStatus.get(`${path} ${accept}`),
        `${path} as ${accept}: an ordinary reader is answered as the realm answers`,
      );
    }
  });

  test('a run’s read entry of a file it staged answers the staged file’s metadata', async function (assert) {
    let { token } = await createAutomationRunToken(dbAdapter, realm, OWNER);
    let created = await writeText(token, 'notes/new.txt', 'brand new');
    assert.strictEqual(created.status, 204, created.text);
    let updated = await writeText(token, 'notes.txt', 'rewritten by the run');
    assert.strictEqual(updated.status, 204, updated.text);

    let read = (href: string) => ({ op: 'invoke', 'boxel:name': 'read', href });
    let answer = await operations(token, [
      read('./notes/new.txt'),
      read('./notes.txt'),
    ]);
    assert.strictEqual(answer.status, 200, answer.text);
    let [fresh, rewritten] = answer.json['atomic:results'];
    assert.strictEqual(fresh.data.type, 'file-meta');
    assert.strictEqual(
      fresh.data.attributes.contentSize,
      'brand new'.length,
      'a file the run created is read',
    );
    assert.strictEqual(
      rewritten.data.attributes.contentSize,
      'rewritten by the run'.length,
      'a file the run rewrote is read as the run staged it',
    );

    let outside = await operations(session(), [read('./notes.txt')]);
    assert.strictEqual(outside.status, 200, outside.text);
    assert.notStrictEqual(
      outside.json['atomic:results'][0].data.attributes.contentSize,
      'rewritten by the run'.length,
      'an ordinary reader’s read entry doesn’t see the run’s file',
    );
  });

  test('a run’s read entry of a staged file that isn’t a card document is refused, not answered from the realm', async function (assert) {
    let { token } = await createAutomationRunToken(dbAdapter, realm, OWNER);
    let write = await writeText(token, 'people/ada.json', 'not a document');
    assert.strictEqual(write.status, 204, write.text);
    let answer = await operations(token, [
      { op: 'invoke', 'boxel:name': 'read', href: './people/ada' },
    ]);
    assert.strictEqual(answer.status, 422, answer.text);
    assert.strictEqual(answer.json.errors?.[0]?.code, 'target-errored');
  });

  test('racing writes can’t stage a path both as a file and as a directory', async function (assert) {
    let { token, run } = await createAutomationRunToken(
      dbAdapter,
      realm,
      OWNER,
    );
    let answers = await Promise.all([
      writeText(token, 'drafts', 'a file'),
      writeText(token, 'drafts/one.md', 'under a directory'),
    ]);
    assert.deepEqual(
      answers.map(({ status }) => status).sort(),
      [204, 409],
      'one of the two is staged and the other refused',
    );
    assert.strictEqual((await overlayRows(run.id)).length, 1);
  });

  test('a card a run creates is read back, and a search does not find it', async function (assert) {
    let { token } = await createAutomationRunToken(dbAdapter, realm, OWNER);
    let add = await atomic(token, [
      {
        op: 'add',
        href: './people/grace.json',
        data: {
          type: 'card',
          attributes: { name: 'Grace', nicknames: [] },
          meta: { adoptsFrom: { module: '../person', name: 'Person' } },
        },
      },
    ]);
    assert.strictEqual(add.status, 201, add.text);
    let again = await atomic(token, [
      {
        op: 'add',
        href: './people/grace.json',
        data: {
          type: 'card',
          attributes: { name: 'Grace' },
          meta: { adoptsFrom: { module: '../person', name: 'Person' } },
        },
      },
    ]);
    assert.strictEqual(
      again.status,
      409,
      'an add sees the file the run staged',
    );

    let created = await readCard(token, 'people/grace');
    assert.strictEqual(created.status, 200, created.text);
    assert.strictEqual(created.data.attributes.name, 'Grace');
    assert.deepEqual(
      (await searchPeople(token)).names,
      { 'people/ada': 'Ada' },
      'the search runs on the index, which never sees a staged card',
    );
    assert.strictEqual((await readCard(session(), 'people/grace')).status, 404);
  });

  test('a run’s card create is staged, read back by the run, and found by nobody else', async function (assert) {
    let { token, run } = await createAutomationRunToken(
      dbAdapter,
      realm,
      OWNER,
    );
    let created = await createCardJson(token, {
      data: {
        type: 'card',
        attributes: { name: 'Hopper', nicknames: ['Amazing Grace'] },
        meta: {
          adoptsFrom: { module: `${realmURL.href}person`, name: 'Person' },
        },
      },
    });
    assert.strictEqual(created.status, 201, created.text);
    let id = String(created.json.data.id);
    assert.strictEqual(created.json.data.attributes.name, 'Hopper');
    let path = id.replace(realmURL.href, '');
    assert.ok(path.startsWith('Person/'), `created at ${path}`);
    assert.deepEqual(
      (await overlayRows(run.id)).map((row) => row.path),
      [`${path}.json`],
      'the card is staged, not written',
    );

    let readBack = await readCard(token, path);
    assert.strictEqual(readBack.status, 200, readBack.text);
    assert.strictEqual(readBack.data.attributes.name, 'Hopper');
    assert.deepEqual(readBack.data.attributes.nicknames, ['Amazing Grace']);
    assert.strictEqual(
      (await readCard(session(), path)).status,
      404,
      'an ordinary reader does not see the staged card',
    );
    assert.deepEqual(
      (await searchPeople(token)).names,
      { 'people/ada': 'Ada' },
      'the search runs on the index, which never sees a staged card',
    );
  });

  test('a run’s card patch is staged, and merges into the card as the run sees it', async function (assert) {
    let { token, run } = await createAutomationRunToken(
      dbAdapter,
      realm,
      OWNER,
    );
    let renamed = await patchCardJson(
      token,
      'people/ada',
      personPatch({ name: 'Ada Lovelace' }),
    );
    assert.strictEqual(renamed.status, 200, renamed.text);
    assert.strictEqual(renamed.json.data.attributes.name, 'Ada Lovelace');

    let nicknamed = await patchCardJson(
      token,
      'people/ada',
      personPatch({ nicknames: ['Enchantress'] }),
    );
    assert.strictEqual(nicknamed.status, 200, nicknamed.text);
    assert.strictEqual(
      nicknamed.json.data.attributes.name,
      'Ada Lovelace',
      'the second patch merges into the card the first one staged',
    );
    assert.deepEqual(nicknamed.json.data.attributes.nicknames, ['Enchantress']);

    let unchanged = await patchCardJson(
      token,
      'people/ada',
      personPatch({ nicknames: ['Enchantress'] }),
    );
    assert.strictEqual(unchanged.status, 200, unchanged.text);
    assert.strictEqual(
      unchanged.json.data.attributes.name,
      'Ada Lovelace',
      'a patch that changes nothing answers the staged card, not the index',
    );

    let readBack = await readCard(token, 'people/ada');
    assert.strictEqual(readBack.data.attributes.name, 'Ada Lovelace');
    assert.deepEqual(readBack.data.attributes.nicknames, ['Enchantress']);
    assert.deepEqual(
      (await overlayRows(run.id)).map((row) => row.path),
      ['people/ada.json'],
    );
    let other = await readCard(session(), 'people/ada');
    assert.strictEqual(
      other.data.attributes.name,
      'Ada',
      'the realm keeps its own card',
    );
  });

  test('a run’s card patch of a card it created merges into the staged card', async function (assert) {
    let { token } = await createAutomationRunToken(dbAdapter, realm, OWNER);
    let created = await createCardJson(token, {
      data: {
        type: 'card',
        attributes: { name: 'Grace', nicknames: [] },
        meta: {
          adoptsFrom: { module: `${realmURL.href}person`, name: 'Person' },
        },
      },
    });
    assert.strictEqual(created.status, 201, created.text);
    let path = String(created.json.data.id).replace(realmURL.href, '');
    let patched = await patchCardJson(
      token,
      path,
      personPatch({ nicknames: ['Amazing Grace'] }),
    );
    assert.strictEqual(patched.status, 200, patched.text);
    assert.strictEqual(patched.json.data.attributes.name, 'Grace');
    assert.deepEqual(patched.json.data.attributes.nicknames, ['Amazing Grace']);
    assert.deepEqual((await readCard(token, path)).data.attributes.nicknames, [
      'Amazing Grace',
    ]);
  });

  test('a run’s conditional card patch is refused, since nothing holds its check until the commit', async function (assert) {
    let { token, run } = await createAutomationRunToken(
      dbAdapter,
      realm,
      OWNER,
    );
    let conditional = await patchCardJson(
      token,
      'people/ada',
      personPatch({ name: 'Ada Lovelace' }),
      { 'If-Match': '"some-version"' },
    );
    assert.strictEqual(conditional.status, 412, conditional.text);
    assert.deepEqual(await overlayRows(run.id), [], 'nothing is staged');

    let unconditional = await patchCardJson(
      token,
      'people/ada',
      personPatch({ name: 'Ada Lovelace' }),
      { 'If-Match': '*' },
    );
    assert.strictEqual(unconditional.status, 200, unconditional.text);
  });

  test('a run’s batch that asks for its base versions to be enforced is refused, since nothing holds its check until the commit', async function (assert) {
    let { token, run } = await createAutomationRunToken(
      dbAdapter,
      realm,
      OWNER,
    );
    let entry = {
      op: 'invoke',
      'boxel:name': 'update',
      href: './people/ada',
      data: {
        type: 'card',
        attributes: { nicknames: ['Countess'] },
        meta: {
          adoptsFrom: { module: `${realmURL.href}person`, name: 'Person' },
        },
      },
    };
    let enforced = await operations(token, [entry], {
      'boxel:enforceBaseVersions': true,
    });
    assert.strictEqual(enforced.status, 412, enforced.text);
    assert.strictEqual(enforced.json.errors[0].code, 'version-conflict');
    assert.deepEqual(await overlayRows(run.id), [], 'nothing is staged');

    let unenforced = await operations(token, [entry], {
      'boxel:enforceBaseVersions': false,
    });
    assert.strictEqual(unenforced.status, 200, unenforced.text);
  });

  test('a run’s conditional source write and removal are refused too, and `*` asks that the file be there', async function (assert) {
    let { token, run } = await createAutomationRunToken(
      dbAdapter,
      realm,
      OWNER,
    );
    let written = await writeText(token, 'notes.txt', 'staged', {
      'If-Match': '"some-version"',
    });
    assert.strictEqual(written.status, 412, written.text);
    let removed = await remove(token, 'notes.txt', SOURCE, {
      'If-Match': '"some-version"',
    });
    assert.strictEqual(removed.status, 412, removed.text);
    let created = await writeText(token, 'absent.txt', 'staged', {
      'If-Match': '*',
    });
    assert.strictEqual(created.status, 412, created.text);
    assert.deepEqual(await overlayRows(run.id), [], 'nothing is staged');

    let present = await writeText(token, 'notes.txt', 'staged', {
      'If-Match': '*',
    });
    assert.strictEqual(present.status, 204, present.text);
  });

  test('a run’s card patch that changes nothing stages nothing', async function (assert) {
    // Written once through the realm, so the stored file is in the form a
    // patch serializes it in.
    let canonical = await patchCardJson(
      session(),
      'people/ada',
      personPatch({ name: 'Ada' }),
    );
    assert.strictEqual(canonical.status, 200, canonical.text);
    let { token, run } = await createAutomationRunToken(
      dbAdapter,
      realm,
      OWNER,
    );
    let unchanged = await patchCardJson(
      token,
      'people/ada',
      personPatch({ name: 'Ada' }),
    );
    assert.strictEqual(unchanged.status, 200, unchanged.text);
    assert.strictEqual(unchanged.json.data.attributes.name, 'Ada');
    assert.deepEqual(
      await overlayRows(run.id),
      [],
      'the realm already holds these bytes, so no copy is staged',
    );
  });

  test('a run’s card patch at a path where it staged a plain file is refused as the realm refuses one', async function (assert) {
    let { token } = await createAutomationRunToken(dbAdapter, realm, OWNER);
    assert.strictEqual(
      (await writeText(token, 'drafts/memo', 'a plain file')).status,
      204,
    );
    let patched = await patchCardJson(
      token,
      'drafts/memo',
      personPatch({ name: 'Memo' }),
    );
    assert.strictEqual(patched.status, 415, patched.text);
  });

  test('a run’s card create of an automation or a realm policy is refused, and nothing is staged', async function (assert) {
    let { token, run } = await createAutomationRunToken(
      dbAdapter,
      realm,
      OWNER,
    );
    for (let [module, name] of [
      ['@cardstack/catalog/automation/automation', 'Automation'],
      ['@cardstack/catalog/realm-policy/realm-policy', 'RealmPolicy'],
    ]) {
      let created = await createCardJson(token, {
        data: {
          type: 'card',
          attributes: {},
          meta: { adoptsFrom: { module, name } },
        },
      });
      assert.true(
        created.status >= 400,
        `${name} is refused: ${created.status} ${created.text}`,
      );
    }
    assert.deepEqual(await overlayRows(run.id), [], 'nothing is staged');
  });

  function notice(op: 'add' | 'update', href: string, body: string) {
    return {
      op,
      href,
      data: {
        type: 'source',
        attributes: {
          content: JSON.stringify({
            data: {
              type: 'card',
              attributes: { body, status: 'open' },
              meta: { adoptsFrom: { module: '../notice', name: 'Notice' } },
            },
          }),
        },
        meta: {},
      },
    };
  }

  function close(href: string) {
    return { op: 'invoke', 'boxel:name': 'close', href };
  }

  test('a run’s declared operation on a card it created resolves against the staged card’s type', async function (assert) {
    let { token, run } = await createAutomationRunToken(
      dbAdapter,
      realm,
      OWNER,
    );
    let add = await atomic(token, [
      notice('add', './notices/fire-drill.json', 'Fire drill at noon'),
    ]);
    assert.strictEqual(add.status, 201, add.text);

    let closed = await operations(token, [close('./notices/fire-drill')]);
    assert.strictEqual(closed.status, 200, closed.text);
    let staged = await readCard(token, 'notices/fire-drill');
    assert.strictEqual(staged.status, 200, staged.text);
    assert.strictEqual(staged.data.attributes.status, 'closed');
    assert.deepEqual(
      (await overlayRows(run.id)).map((row) => row.path),
      ['notices/fire-drill.json'],
      'the operation’s result is staged over the card the run created',
    );
    assert.strictEqual(
      (await readCard(session(), 'notices/fire-drill')).status,
      404,
      'an ordinary reader sees no such card',
    );
  });

  test('a run’s declared operation on a card it re-typed resolves against the staged type', async function (assert) {
    let { token } = await createAutomationRunToken(dbAdapter, realm, OWNER);
    let retype = await atomic(token, [
      notice('update', './people/ada.json', 'Ada, as a notice'),
    ]);
    assert.strictEqual(retype.status, 201, retype.text);

    let closed = await operations(token, [close('./people/ada')]);
    assert.strictEqual(closed.status, 200, closed.text);
    let staged = await readCard(token, 'people/ada');
    assert.strictEqual(staged.data.attributes.status, 'closed');

    let realmSide = await operations(session(), [close('./people/ada')]);
    assert.strictEqual(
      realmSide.status,
      404,
      'outside the run the card is a Person, which declares no close',
    );
    assert.strictEqual(realmSide.json.errors?.[0]?.code, 'unknown-operation');
    assert.strictEqual(
      (await readCard(session(), 'people/ada')).data.attributes.name,
      'Ada',
    );
  });

  function memo(attributes: Record<string, unknown>) {
    return JSON.stringify({
      data: {
        type: 'card',
        attributes,
        meta: { adoptsFrom: { module: '../memo', name: 'Memo' } },
      },
    });
  }

  function memoSource(
    op: 'add' | 'update',
    href: string,
    attributes: Record<string, unknown>,
  ) {
    return {
      op,
      href,
      data: {
        type: 'source',
        attributes: { content: memo(attributes) },
        meta: {},
      },
    };
  }

  async function remove(
    token: string,
    path: string,
    accept: string,
    headers: Record<string, string> = {},
  ) {
    let response = (await realm.handle(
      new Request(`${realmURL.href}${path}`, {
        method: 'DELETE',
        headers: {
          Accept: accept,
          Authorization: `Bearer ${token}`,
          ...headers,
        },
      }),
    ))!;
    return { status: response.status, text: await response.text() };
  }

  test('a source DELETE of a card whose type declares its own delete checks If-Match before carrying it out', async function (assert) {
    let token = session();
    let sourceEtag = async (path: string) => {
      let response = (await realm.handle(
        new Request(`${realmURL.href}${path}`, {
          headers: { Accept: SOURCE, Authorization: `Bearer ${token}` },
        }),
      ))!;
      let etag = response.headers.get('etag');
      if (!etag) {
        throw new Error(`a source read of ${path} handed out no ETag`);
      }
      return etag;
    };

    let stale = await sourceEtag('memos/m1.json');
    let moved = await writeText(
      token,
      'memos/m1.json',
      memo({ body: 'Moved', status: 'posted' }),
    );
    assert.strictEqual(moved.status, 204, moved.text);

    let refused = await remove(token, 'memos/m1.json', SOURCE, {
      'If-Match': stale,
    });
    assert.strictEqual(refused.status, 412, refused.text);
    assert.strictEqual(
      (await readCard(token, 'memos/m1')).data.attributes.status,
      'posted',
      'a stale removal does not carry out the soft delete',
    );

    let removed = await remove(token, 'memos/m1.json', SOURCE, {
      'If-Match': await sourceEtag('memos/m1.json'),
    });
    assert.strictEqual(removed.status, 204, removed.text);
    assert.strictEqual(
      (await readCard(token, 'memos/m1')).data.attributes.status,
      'withdrawn',
      'a removal naming the current validator carries out the soft delete',
    );
  });

  test('a run’s writes carry out the create, update and delete its card’s type declares, on every route', async function (assert) {
    let { token, run } = await createAutomationRunToken(
      dbAdapter,
      realm,
      OWNER,
    );

    let synced = await atomic(token, [
      memoSource('add', './memos/new.json', { body: 'Synced' }),
      memoSource('update', './memos/m1.json', {
        body: 'Synced',
        status: 'posted',
      }),
    ]);
    assert.strictEqual(synced.status, 201, synced.text);
    let [created] = JSON.parse(synced.text)['atomic:results'] as {
      data: { id: string };
    }[];
    let mintedPath = created.data.id
      .replace(realmURL.href, '')
      .replace(/\.json$/, '');
    let minted = await readCard(token, mintedPath);
    assert.strictEqual(minted.status, 200, minted.text);
    assert.strictEqual(
      minted.data.attributes.stamp,
      'created',
      '/_atomic carries out the type’s create',
    );
    assert.strictEqual(
      (await readCard(token, 'memos/m1')).data.attributes.stamp,
      'updated',
      '/_atomic carries out the type’s update',
    );

    let saved = await writeText(
      token,
      'memos/m2.json',
      memo({ body: 'Saved', status: 'posted' }),
    );
    assert.strictEqual(saved.status, 204, saved.text);
    assert.strictEqual(
      (await readCard(token, 'memos/m2')).data.attributes.stamp,
      'updated',
      'card+source carries out the type’s update',
    );

    let deleted = await remove(token, 'memos/m1', SupportedMimeType.CardJson);
    assert.strictEqual(deleted.status, 204, deleted.text);
    assert.strictEqual(
      (await readCard(token, 'memos/m1')).data.attributes.status,
      'withdrawn',
      'a card+json DELETE carries out the type’s soft delete',
    );
    let removed = await remove(token, 'memos/m2.json', SOURCE);
    assert.strictEqual(removed.status, 204, removed.text);
    assert.strictEqual(
      (await readCard(token, 'memos/m2')).data.attributes.status,
      'withdrawn',
      'a card+source removal carries out the type’s soft delete',
    );

    assert.deepEqual(
      (await overlayRows(run.id)).map((row) => row.path),
      [`${mintedPath}.json`, 'memos/m1.json', 'memos/m2.json'].sort(),
      'every result is staged in the overlay',
    );
    let realmMemo = await readCard(session(), 'memos/m1');
    assert.strictEqual(
      realmMemo.data.attributes.status,
      'posted',
      'and the realm’s memo is as it was',
    );
    assert.strictEqual(realmMemo.data.attributes.stamp, null);
  });

  test('a run’s transform reads a card it staged as not indexed, never the realm row’s computed values', async function (assert) {
    let { token } = await createAutomationRunToken(dbAdapter, realm, OWNER);
    let update = await atomic(token, [
      notice('update', './notices/drill.json', 'Drill moved to two'),
    ]);
    assert.strictEqual(update.status, 201, update.text);

    let stamped = await operations(token, [
      { op: 'invoke', 'boxel:name': 'stampHeadline', href: './notices/drill' },
    ]);
    assert.strictEqual(
      stamped.status,
      400,
      `the computed headline of the staged notice isn't indexed, so the program can't read it: ${stamped.text}`,
    );
    assert.strictEqual(
      (await readCard(token, 'notices/drill')).data.attributes.status,
      'open',
      'the staged notice is left as the run staged it',
    );
  });

  test('a run’s read entry answers the card as the run staged it', async function (assert) {
    let { token } = await createAutomationRunToken(dbAdapter, realm, OWNER);
    let update = await atomic(token, [
      updateAda('Ada Lovelace'),
      notice('add', './notices/fire-drill.json', 'Fire drill at noon'),
    ]);
    assert.strictEqual(update.status, 201, update.text);

    let read = (href: string) => ({ op: 'invoke', 'boxel:name': 'read', href });
    let answer = await operations(token, [
      read('./people/ada'),
      read('./notices/fire-drill'),
    ]);
    assert.strictEqual(answer.status, 200, answer.text);
    let [ada, drill] = answer.json['atomic:results'];
    assert.strictEqual(ada.data.attributes.name, 'Ada Lovelace');
    assert.strictEqual(ada.data.id, `${realmURL.href}people/ada`);
    assert.strictEqual(
      drill.data.attributes.body,
      'Fire drill at noon',
      'a card the run created is read too',
    );
    assert.strictEqual(
      drill.data.meta.adoptsFrom.module,
      `${realmURL.href}notice`,
    );

    let outside = await operations(session(), [read('./people/ada')]);
    assert.strictEqual(outside.status, 200, outside.text);
    assert.strictEqual(
      outside.json['atomic:results'][0].data.attributes.name,
      'Ada',
      'an ordinary reader’s read entry sees the indexed card',
    );
  });

  test('a run’s atomic write stages every file or none', async function (assert) {
    let { token, run } = await createAutomationRunToken(
      dbAdapter,
      realm,
      OWNER,
    );
    let answer = await atomic(token, [
      updateAda('Ada Lovelace'),
      {
        op: 'add',
        href: './sneaky.gts',
        data: { type: 'source', attributes: { content: '' }, meta: {} },
      },
    ]);
    assert.strictEqual(answer.status, 403, answer.text);
    assert.deepEqual(await overlayRows(run.id), [], 'nothing is staged');
  });

  test('a run’s write operation meets the checks a staged write does', async function (assert) {
    let { token, run } = await createAutomationRunToken(
      dbAdapter,
      realm,
      OWNER,
      { writesCap: 1 },
    );
    let first = await operations(token, [
      {
        op: 'invoke',
        'boxel:name': 'appendLine',
        href: './logs/2026-11.jsonl',
        data: { line: '{"n":2}' },
      },
    ]);
    assert.strictEqual(first.status, 200, first.text);
    let second = await operations(token, [
      {
        op: 'invoke',
        'boxel:name': 'appendContainsMany',
        href: './people/ada',
        data: { field: 'nicknames', items: ['Countess'] },
      },
    ]);
    assert.strictEqual(second.status, 403, second.text);
    assert.strictEqual(second.json.errors?.[0]?.code, 'writes-cap');
    assert.deepEqual(
      await overlayRows(run.id),
      [],
      'the write past the cap ended the run, which drops what it staged',
    );
  });

  test('a run’s staged files are bounded in bytes together, and a rewrite counts once', async function (assert) {
    let { run } = await createAutomationRunToken(dbAdapter, realm, OWNER);
    let key = { runId: run.id, attempt: run.attempt!, grantedRealm: '' };
    let bytes = (n: number) => new Uint8Array(n);
    assert.strictEqual(
      (await stageRunOverlayFile(dbAdapter, key, 'a.bin', bytes(6), 10, 10))
        .kind,
      'staged',
    );
    assert.deepEqual(
      await stageRunOverlayFile(dbAdapter, key, 'b.bin', bytes(5), 10, 10),
      { kind: 'over-bytes', limit: 10 },
    );
    assert.strictEqual(
      (await stageRunOverlayFile(dbAdapter, key, 'a.bin', bytes(10), 10, 10))
        .kind,
      'staged',
      'a rewrite replaces its own bytes rather than adding to them',
    );
    assert.deepEqual(
      (await overlayRows(run.id)).map((row) => [row.path, Number(row.size)]),
      [['a.bin', 10]],
    );
  });

  test('a run cannot stage in a realm it may only read', async function (assert) {
    let { run } = await createAutomationRunToken(dbAdapter, realm, OWNER);
    let token = mintRunToken({
      realmSecretSeed,
      run: {
        ...run,
        realm: 'http://127.0.0.1:4444/run-overlay-elsewhere/' as never,
      },
      realmURL: 'http://127.0.0.1:4444/run-overlay-elsewhere/',
      readRealms: [realmURL.href],
      writesCap: 10,
      realmServerURL: realm.realmServerURL,
      timeLimitSeconds: 600,
    });
    assert.strictEqual(
      (await writeText(token, 'outside.txt', 'nope')).status,
      403,
    );
    assert.deepEqual(await overlayRows(run.id), []);
  });

  test('a retry that takes the run over starts from an empty overlay', async function (assert) {
    let { token, run } = await createAutomationRunToken(
      dbAdapter,
      realm,
      OWNER,
    );
    await writeText(token, 'first.txt', 'from attempt 1');
    await startAutomationRunAttempt(dbAdapter, run.id, 2);
    let retry = mintRunToken({
      realmSecretSeed,
      run: { ...run, attempt: 2 },
      realmURL: realmURL.href,
      readRealms: [],
      writesCap: 10,
      realmServerURL: realm.realmServerURL,
      timeLimitSeconds: 600,
    });
    assert.strictEqual((await readText(retry, 'first.txt')).status, 404);
    assert.deepEqual(
      await overlayRows(run.id),
      [],
      'the replaced attempt’s staged files are dropped',
    );
    assert.strictEqual(
      (await writeText(token, 'late.txt', 'from attempt 1')).status,
      401,
      'the replaced attempt can no longer stage',
    );
  });

  test('large binary content round-trips byte for byte', async function (assert) {
    let { token } = await createAutomationRunToken(dbAdapter, realm, OWNER);
    let bytes = new Uint8Array(200_003);
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = (i * 7919 + (i >> 8)) & 0xff;
    }
    assert.strictEqual(await writeBytes(token, 'big.bin', bytes), 204);
    let response = (await realm.handle(
      new Request(`${realmURL.href}big.bin`, {
        headers: { Accept: SOURCE, Authorization: `Bearer ${token}` },
      }),
    ))!;
    let back = await body(response);
    assert.strictEqual(back.byteLength, bytes.byteLength);
    assert.true(
      back.every((b, i) => b === bytes[i]),
      'every byte is the byte staged',
    );
  });

  test('staging holds a file to the limit the realm’s own write would', async function (assert) {
    let { token } = await createAutomationRunToken(dbAdapter, realm, OWNER);
    let padding = 'x'.repeat(600 * 1024);
    let card = JSON.stringify({
      data: {
        type: 'card',
        attributes: { padding },
        meta: { adoptsFrom: { module: '../thing', name: 'Thing' } },
      },
    });
    assert.strictEqual(
      (await writeText(token, 'cards/huge.json', card)).status,
      413,
      'a card document past the card limit is refused',
    );
    assert.strictEqual(
      (await writeText(token, 'data/big.json', JSON.stringify({ padding })))
        .status,
      204,
      'a .json file that is not a card takes the file limit',
    );
  });

  test('a path is not staged as both a file and a directory', async function (assert) {
    let { token } = await createAutomationRunToken(dbAdapter, realm, OWNER);
    assert.strictEqual((await writeText(token, 'clash', 'a file')).status, 204);
    assert.strictEqual(
      (await writeText(token, 'clash/inside.txt', 'under it')).status,
      409,
    );
    assert.strictEqual(
      (await writeText(token, 'dir/inside.txt', 'under it')).status,
      204,
    );
    assert.strictEqual((await writeText(token, 'dir', 'a file')).status, 409);
    assert.strictEqual(
      (await writeText(token, 'clash2', 'a sibling name')).status,
      204,
      'a sibling whose name starts the same is no clash',
    );
  });

  test('a card the commit would refuse is refused at staging, through each staging route, as the commit refuses it', async function (assert) {
    // A file at `Person` in the realm, which is where a Person card the
    // envelope creates gets its directory, so every card below would be under
    // a path the realm holds as a file.
    assert.strictEqual(
      (await writeText(session(), 'Person', 'a file, not a directory')).status,
      204,
    );
    let { token, run } = await createAutomationRunToken(
      dbAdapter,
      realm,
      OWNER,
    );
    let card = {
      data: {
        type: 'card',
        attributes: { name: 'Grace', nicknames: [] },
        meta: { adoptsFrom: { module: '../person', name: 'Person' } },
      },
    };

    // What the commit answers for the same card, staged in the overlay
    // directly, as a realm that changed since staging would leave it.
    let other = await createAutomationRunToken(dbAdapter, realm, OWNER);
    await stageRunOverlayFile(
      dbAdapter,
      { runId: other.run.id, attempt: other.run.attempt!, grantedRealm: '' },
      'Person/grace.json',
      new TextEncoder().encode(JSON.stringify(card)),
      10,
    );
    let committed = await realm.handle(
      new Request(`${realmURL.href}${RUN_COMMIT_PATH.slice(1)}`, {
        method: 'POST',
        headers: {
          Accept: SupportedMimeType.JSONAPI,
          Authorization: `Bearer ${runCommitTokenFor(other.token)}`,
        },
      }),
    );
    let commitText = await committed!.text();
    assert.strictEqual(committed!.status, 409, commitText);
    let commitError = JSON.parse(commitText).errors[0];
    assert.strictEqual(commitError.code, 'path-clash');
    assert.ok(
      commitError.detail.endsWith('; nothing was saved'),
      commitError.detail,
    );
    let reason = commitError.detail.replace(/; nothing was saved$/, '');

    let written = await writeText(
      token,
      'Person/grace.json',
      JSON.stringify(card),
    );
    assert.strictEqual(written.status, 409, 'the card+source write');
    let writeError = JSON.parse(written.text).errors[0];
    assert.strictEqual(writeError.code, 'path-clash');
    assert.strictEqual(writeError.detail, reason);

    let added = await atomic(token, [
      { op: 'add', href: './Person/grace.json', data: card.data },
    ]);
    assert.strictEqual(added.status, 409, `the atomic write: ${added.text}`);
    let addError = JSON.parse(added.text).errors[0];
    assert.strictEqual(addError.code, 'path-clash');
    assert.strictEqual(addError.detail, reason);

    let posted = await createCardJson(token, {
      data: {
        ...card.data,
        meta: {
          adoptsFrom: { module: `${realmURL.href}person`, name: 'Person' },
        },
      },
    });
    assert.strictEqual(posted.status, 409, `the card create: ${posted.text}`);
    // The card routes answer a refusal in the shape they always have, with
    // the commit's status and reason. The realm names the new card's file, so
    // the reason names that file where the others name `grace.json`.
    let [before, after] = reason.split('Person/grace.json');
    let postMessage = String(posted.json.errors[0].message);
    assert.ok(postMessage.startsWith(`${before}Person/`), postMessage);
    assert.ok(postMessage.endsWith(`.json${after}`), postMessage);

    let created = await operations(token, [
      {
        op: 'invoke',
        'boxel:name': 'create',
        data: {
          lid: 'grace',
          attributes: { name: 'Grace', nicknames: [] },
          meta: {
            adoptsFrom: { module: `${realmURL.href}person`, name: 'Person' },
          },
        },
      },
    ]);
    assert.strictEqual(
      created.status,
      409,
      `the operations envelope: ${created.text}`,
    );
    let createError = created.json.errors[0];
    assert.strictEqual(createError.code, 'path-clash');
    assert.strictEqual(createError.detail, reason);

    assert.deepEqual(await overlayRows(run.id), [], 'nothing is staged');
  });

  test('a run may not stage at a path the realm reserves, and is refused as the commit refuses it', async function (assert) {
    let { token, run } = await createAutomationRunToken(
      dbAdapter,
      realm,
      OWNER,
    );
    for (let path of ['notes.txt.boxel-partial', '_capture/notes.txt']) {
      let written = await writeText(token, path, 'nope');
      assert.strictEqual(written.status, 403, written.text);
      assert.strictEqual(
        JSON.parse(written.text).errors[0].code,
        'forbidden-path',
        `the card+source write of ${path}`,
      );
      let added = await atomic(token, [
        {
          op: 'add',
          href: `./${path}`,
          data: { type: 'source', attributes: { content: 'nope' }, meta: {} },
        },
      ]);
      assert.strictEqual(added.status, 403, added.text);
      assert.strictEqual(
        JSON.parse(added.text).errors[0].code,
        'forbidden-path',
        `the atomic write of ${path}`,
      );
      // The realm holds nothing there, and the answer is the reservation,
      // not that the file doesn't exist.
      let updated = await atomic(token, [
        {
          op: 'update',
          href: `./${path}`,
          data: { type: 'source', attributes: { content: 'nope' }, meta: {} },
        },
      ]);
      assert.strictEqual(updated.status, 403, updated.text);
      assert.strictEqual(
        JSON.parse(updated.text).errors[0].code,
        'forbidden-path',
        `the atomic update of ${path}`,
      );
    }
    let appended = await operations(token, [
      {
        op: 'invoke',
        'boxel:name': 'appendLine',
        href: './_capture/log.txt',
        data: { line: 'nope' },
      },
    ]);
    assert.strictEqual(appended.status, 403, appended.text);
    assert.strictEqual(appended.json.errors[0].code, 'forbidden-path');
    assert.deepEqual(await overlayRows(run.id), []);
  });

  test('a file refused for its path and its size is refused for its path, as the commit refuses it', async function (assert) {
    let { token, run } = await createAutomationRunToken(
      dbAdapter,
      realm,
      OWNER,
    );
    // Past the card limit, within the file limit, so the size check runs on
    // the staged bytes.
    let card = JSON.stringify({
      data: {
        type: 'card',
        attributes: { padding: 'x'.repeat(600 * 1024) },
        meta: { adoptsFrom: { module: '../thing', name: 'Thing' } },
      },
    });
    let overCardLimit = await writeText(token, 'notes.txt/huge.json', card);
    assert.strictEqual(overCardLimit.status, 409, overCardLimit.text);
    assert.strictEqual(
      JSON.parse(overCardLimit.text).errors[0].code,
      'path-clash',
    );
    // Past every limit, so the body is never read whole.
    let overReadLimit = await writeText(
      token,
      'notes.txt/huge.txt',
      'x'.repeat(5 * 1024 * 1024 + 1),
    );
    assert.strictEqual(overReadLimit.status, 409, overReadLimit.text);
    assert.strictEqual(
      JSON.parse(overReadLimit.text).errors[0].code,
      'path-clash',
    );
    assert.deepEqual(await overlayRows(run.id), []);
  });

  for (let [ending, end] of [
    [
      'finishes complete (a Preview)',
      (id: string) =>
        finishAutomationRun(dbAdapter, id, 1, { state: 'complete' }),
    ],
    [
      'fails',
      (id: string) =>
        finishAutomationRun(dbAdapter, id, 1, {
          state: 'error',
          reason: 'script-error',
        }),
    ],
    ['is canceled', (id: string) => cancelAutomationRun(dbAdapter, id, OWNER)],
    [
      'is abandoned',
      (id: string) => abandonAutomationRun(dbAdapter, id, 'timed-out'),
    ],
  ] as const) {
    test(`a run that ${ending} leaves no staged file behind`, async function (assert) {
      let { token, run } = await createAutomationRunToken(
        dbAdapter,
        realm,
        OWNER,
      );
      await writeText(token, 'scratch.txt', 'staged');
      await writeBytes(token, 'scratch.bin', new Uint8Array([1, 2, 3]));
      assert.strictEqual((await overlayRows(run.id)).length, 2);
      assert.ok(await end(run.id), 'the run ended');
      assert.deepEqual(await overlayRows(run.id), []);
      assert.strictEqual(
        (await readText(session(), 'scratch.txt')).status,
        404,
        'nothing reached the realm',
      );
    });
  }
});
