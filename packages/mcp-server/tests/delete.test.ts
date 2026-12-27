// `boxel_delete` with a fake `RealmAccess` holding a workspace's cards and
// files: the route a version picks (the card's own etag to `deleteCard`, a
// file's version to `deleteFile`), a stale version refused with nothing
// removed, a retry of a landed removal, and paths refused before anything is
// sent.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { NO_DOCS } from '../src/docs.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import {
  realmAccessWith,
  type DeleteInput,
  type Done,
  type JsonApiResource,
  type RealmAccess,
  type RealmRefusal,
} from '../src/realm-access.ts';
import {
  DELETE_RETRY_NEXT,
  DELETE_TOOL_NAME,
  deleteTool,
} from '../src/tools/delete.ts';
import { MCP_TOOLS } from '../src/tools.ts';
import type { McpCallReport, McpCaller } from '../src/types.ts';
import { WRITE_CHECK_BUDGET_MS } from '../src/write-core.ts';

const WRITER: McpCaller = { scopes: ['boxel:read', 'boxel:write'] };
const PETS = 'https://boxel.example/u/pets/';

function versionOf(content: string): string {
  return createHash('sha256').update(content).digest('hex').slice(0, 16);
}

// A card's etag, as the index gives it: unlike its file's version.
function cardEtagOf(content: string): string {
  return `"card:${versionOf(content)}"`;
}

const REX = JSON.stringify({ data: { attributes: { name: 'Rex' } } });
const PET_GTS = 'export class Pet {}\n';

// A workspace's files by path. A card is a `.json` file, read by `readCard`
// with its card etag; any other path `readCard` answers as a file. A name
// with no extension resolves `.gts` first, then `.json`, as the realm's
// fallbacks do. Each removal refuses an `ifMatch` its route doesn't match:
// `deleteCard` the card's etag, `deleteFile` the file's version.
function workspace(
  files: Record<string, string>,
  {
    readRefused,
    beforeDelete = () => {},
    findings = [],
  }: {
    readRefused?: RealmRefusal['refused'];
    beforeDelete?: (files: Record<string, string>) => void;
    findings?: JsonApiResource[];
  } = {},
) {
  let calls: { route: 'card' | 'file'; input: DeleteInput }[] = [];
  let checked: { waitMs?: number }[] = [];
  let resolve = (url: string, extensions: string[]) => {
    let path = url.slice(PETS.length);
    for (let candidate of [path, ...extensions.map((e) => `${path}${e}`)]) {
      if (files[candidate] !== undefined) {
        return candidate;
      }
    }
    return undefined;
  };
  let realmAccess: RealmAccess = realmAccessWith({
    async readCard({ url }) {
      if (readRefused) {
        return { refused: readRefused, message: 'may not read' };
      }
      let path = resolve(url.replace(/\.json$/, ''), ['.json']);
      if (path === undefined) {
        return { refused: 'not-found', message: `nothing at ${url}` };
      }
      if (!path.endsWith('.json')) {
        return {
          document: { data: { type: 'file-meta', id: `${PETS}${path}` } },
          file: true,
        };
      }
      return {
        url: `${PETS}${path.replace(/\.json$/, '')}`,
        realm: PETS,
        document: {
          data: {
            type: 'card',
            id: `${PETS}${path}`,
            meta: { version: versionOf(files[path]) },
          },
        },
        etag: cardEtagOf(files[path]),
      };
    },
    async deleteCard(input) {
      beforeDelete(files);
      let path = resolve(input.url.replace(/\.json$/, ''), ['.json']);
      if (path === undefined || !path.endsWith('.json')) {
        return { refused: 'not-found', message: `no card at ${input.url}` };
      }
      // `W/` aside, but not quotes, as the realm compares.
      if (input.ifMatch?.replace(/^W\//, '') !== cardEtagOf(files[path])) {
        return { refused: 'version-conflict', message: 'stale If-Match' };
      }
      calls.push({ route: 'card', input });
      delete files[path];
      return {} as Done;
    },
    async deleteFile(input) {
      beforeDelete(files);
      let path = resolve(input.url, ['.gts', '.json']);
      if (path === undefined) {
        return { refused: 'not-found', message: `no file at ${input.url}` };
      }
      if (input.ifMatch !== versionOf(files[path])) {
        return { refused: 'version-conflict', message: 'stale If-Match' };
      }
      calls.push({ route: 'file', input });
      delete files[path];
      return { url: `${PETS}${path}` };
    },
    async indexingErrors({ touchedBy, waitMs }) {
      checked.push({ waitMs });
      return {
        data: findings,
        meta: {
          writes: [touchedBy ?? []].flat().map((id) => ({
            touchedBy: id,
            outcome: findings.length ? 'errors' : 'clean',
          })),
        },
      };
    },
  });
  return { files, calls, checked, realmAccess };
}

async function remove(
  args: Record<string, unknown>,
  realmAccess: RealmAccess,
  report: McpCallReport = {},
  deadline = Date.now() + DEFAULT_LIMITS.callTimeoutMs,
) {
  let result = await deleteTool.call(
    { workspace: PETS, ...args },
    WRITER,
    report,
    { realmAccess, docs: NO_DOCS, deadline, limits: DEFAULT_LIMITS },
  );
  return {
    result,
    answer: result.structuredContent as Record<string, any>,
    report,
  };
}

test('is served, needing boxel:write, with honest annotations and a description that says it is final and safe to retry', () => {
  assert.ok(MCP_TOOLS.includes(deleteTool));
  assert.equal(deleteTool.scope, 'boxel:write');
  let { definition } = deleteTool;
  assert.equal(definition.name, DELETE_TOOL_NAME);
  assert.equal(definition.annotations?.readOnlyHint, false);
  assert.equal(definition.annotations?.destructiveHint, true);
  assert.equal(definition.annotations?.idempotentHint, true);
  assert.match(definition.description ?? '', /One path per call/);
  assert.match(definition.description ?? '', /final/);
  assert.match(definition.description ?? '', /Safe to retry/);
});

test('a card removed with its own etag goes through deleteCard, and is checked within the card budget', async () => {
  let pets = workspace({ 'Pet/rex.json': REX, 'pet.gts': PET_GTS });
  let { answer, result } = await remove(
    { path: 'Pet/rex', etag: cardEtagOf(REX) },
    pets.realmAccess,
  );
  assert.equal(result.isError, undefined);
  assert.deepEqual(
    pets.calls.map(({ route, input }) => [route, input.url, input.ifMatch]),
    [['card', `${PETS}Pet/rex`, cardEtagOf(REX)]],
  );
  assert.equal(pets.calls[0].input.writeId, answer.writeId);
  assert.equal(pets.files['Pet/rex.json'], undefined);
  assert.equal(pets.files['pet.gts'], PET_GTS);
  assert.deepEqual(answer.saved, [
    { path: 'Pet/rex.json', requested: 'Pet/rex' },
  ]);
  assert.equal(answer.checks, 'ok');
  assert.ok((pets.checked[0].waitMs ?? 0) <= WRITE_CHECK_BUDGET_MS.card);
});

test("a card removed with its contentVersion, the file's version, goes through deleteFile", async () => {
  let pets = workspace({ 'Pet/rex.json': REX });
  let { answer, result } = await remove(
    { path: 'Pet/rex.json', etag: versionOf(REX) },
    pets.realmAccess,
  );
  assert.equal(result.isError, undefined);
  assert.deepEqual(
    pets.calls.map(({ route }) => route),
    ['file'],
  );
  assert.equal(pets.files['Pet/rex.json'], undefined);
  assert.deepEqual(answer.saved, [{ path: 'Pet/rex.json' }]);
});

test('a file removed with the etag fetch gave goes through deleteFile, and the check names the cards that used it', async () => {
  let finding: JsonApiResource = {
    type: 'error',
    id: `${PETS}Pet/rex`,
    attributes: { message: 'pet.gts not found' },
  };
  let pets = workspace(
    { 'Pet/rex.json': REX, 'pet.gts': PET_GTS },
    { findings: [finding] },
  );
  let { answer, result } = await remove(
    { path: 'pet.gts', etag: versionOf(PET_GTS) },
    pets.realmAccess,
  );
  assert.equal(result.isError, undefined);
  assert.deepEqual(
    pets.calls.map(({ route }) => route),
    ['file'],
  );
  assert.equal(pets.files['pet.gts'], undefined);
  assert.deepEqual(answer.saved, [{ path: 'pet.gts' }]);
  assert.equal(answer.checks, 'errors');
  assert.deepEqual(
    answer.errors.map((error: JsonApiResource) => error.id),
    [`${PETS}Pet/rex`],
  );
});

test('an extensionless path the realm resolves to another file names the file removed', async () => {
  let pets = workspace({ 'pet.gts': PET_GTS });
  let { answer } = await remove(
    { path: 'pet', etag: versionOf(PET_GTS) },
    pets.realmAccess,
  );
  assert.deepEqual(answer.saved, [{ path: 'pet.gts', requested: 'pet' }]);
});

test('a stale etag is refused version-conflict, and nothing is removed, on either route', async () => {
  for (let etag of [cardEtagOf('{}'), versionOf('{}')]) {
    let pets = workspace({ 'Pet/rex.json': REX });
    let { answer, result, report } = await remove(
      { path: 'Pet/rex', etag },
      pets.realmAccess,
    );
    assert.equal(result.isError, true);
    assert.equal(answer.refused, 'version-conflict');
    assert.equal(answer.next, DELETE_RETRY_NEXT['version-conflict']);
    assert.equal(report.refused, 'version-conflict');
    assert.equal(pets.files['Pet/rex.json'], REX);
  }
});

test('a card that changes between the read and the removal is refused by the realm, and not removed', async () => {
  let pets = workspace(
    { 'Pet/rex.json': REX },
    {
      beforeDelete: (files) => {
        files['Pet/rex.json'] = '{"data":{}}';
      },
    },
  );
  let { answer } = await remove(
    { path: 'Pet/rex', etag: cardEtagOf(REX) },
    pets.realmAccess,
  );
  assert.equal(answer.refused, 'version-conflict');
  assert.equal(pets.files['Pet/rex.json'], '{"data":{}}');
});

test('a retry of a landed removal is refused, telling the model its earlier attempt removed it (W5)', async () => {
  for (let etag of [cardEtagOf(REX), versionOf(REX)]) {
    let pets = workspace({ 'Pet/rex.json': REX });
    let first = await remove({ path: 'Pet/rex', etag }, pets.realmAccess);
    assert.equal(first.result.isError, undefined);
    let retry = await remove({ path: 'Pet/rex', etag }, pets.realmAccess);
    assert.equal(retry.result.isError, true);
    assert.equal(retry.answer.refused, 'not-found');
    assert.match(retry.answer.next, /earlier attempt removed it/);
    assert.equal(pets.calls.length, 1);
  }
});

test('a caller who may not read the card is left to the realm, which removes it by its file version', async () => {
  let pets = workspace({ 'Pet/rex.json': REX }, { readRefused: 'forbidden' });
  let { result } = await remove(
    { path: 'Pet/rex.json', etag: versionOf(REX) },
    pets.realmAccess,
  );
  assert.equal(result.isError, undefined);
  assert.equal(pets.files['Pet/rex.json'], undefined);
});

test('a path no write names is refused before anything is sent', async () => {
  for (let path of ['.git/config', '_atomic', '../other/x.json', 'Pet/']) {
    let read = false;
    let realmAccess = realmAccessWith({
      async readCard() {
        read = true;
        return { refused: 'not-found', message: 'unexpected' };
      },
    });
    let { answer, report } = await remove({ path, etag: 'v1' }, realmAccess);
    assert.equal(answer.refused, 'invalid-input', path);
    assert.equal(read, false, path);
    assert.equal(report.writeId, undefined, path);
  }
});

test('a call already answered as timed out by the time it would remove removes nothing', async () => {
  let pets = workspace({ 'Pet/rex.json': REX });
  let deadline = Date.now() + 50;
  let slow = realmAccessWith({
    ...pets.realmAccess,
    async readCard(input, caller) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return await pets.realmAccess.readCard(input, caller);
    },
  });
  let { answer } = await remove(
    { path: 'Pet/rex', etag: cardEtagOf(REX) },
    slow,
    {},
    deadline,
  );
  assert.equal(answer.refused, 'unavailable');
  assert.equal(pets.files['Pet/rex.json'], REX);
});

test('an argument it does not take is refused', async () => {
  let pets = workspace({ 'Pet/rex.json': REX });
  let { answer } = await remove(
    { path: 'Pet/rex', etag: cardEtagOf(REX), paths: ['Pet/rex'] },
    pets.realmAccess,
  );
  assert.equal(answer.refused, 'invalid-input');
  assert.match(answer.message, /paths/);
});

test("a card's etag sent without its quotes still removes the card, sending the realm's own validator", async () => {
  let pets = workspace({ 'Pet/rex.json': REX });
  let { result } = await remove(
    { path: 'Pet/rex', etag: cardEtagOf(REX).replace(/"/g, '') },
    pets.realmAccess,
  );
  assert.equal(result.isError, undefined);
  assert.deepEqual(
    pets.calls.map(({ route, input }) => [route, input.ifMatch]),
    [['card', cardEtagOf(REX)]],
  );
});

test("a card's contentVersion removes the card's .json, not a module of the same name", async () => {
  let pets = workspace({ 'both.json': REX, 'both.gts': PET_GTS });
  let { answer, result } = await remove(
    { path: 'both', etag: versionOf(REX) },
    pets.realmAccess,
  );
  assert.equal(result.isError, undefined);
  assert.equal(pets.files['both.json'], undefined);
  assert.equal(pets.files['both.gts'], PET_GTS);
  assert.deepEqual(answer.saved, [{ path: 'both.json', requested: 'both' }]);
});

test('a read refused unavailable is answered as it is, and nothing is removed', async () => {
  let pets = workspace({ 'Pet/rex.json': REX }, { readRefused: 'unavailable' });
  let { answer, report } = await remove(
    { path: 'Pet/rex', etag: cardEtagOf(REX) },
    pets.realmAccess,
  );
  assert.equal(answer.refused, 'unavailable');
  assert.equal(pets.calls.length, 0);
  assert.equal(report.writeId, undefined);
  assert.equal(pets.files['Pet/rex.json'], REX);
});

test('an etag of * is refused before anything is sent, since the realm would check nothing', async () => {
  for (let etag of ['*', ' * ', 'v1, *']) {
    let pets = workspace({ 'Pet/rex.json': REX });
    let { answer, report } = await remove(
      { path: 'Pet/rex.json', etag },
      pets.realmAccess,
    );
    assert.equal(answer.refused, 'invalid-input', etag);
    assert.equal(report.writeId, undefined, etag);
    assert.equal(pets.files['Pet/rex.json'], REX, etag);
  }
});
