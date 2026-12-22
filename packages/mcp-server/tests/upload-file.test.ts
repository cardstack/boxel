// `boxel_upload_file` with a fake `RealmAccess` and fake downloads: inline
// bytes, a URL and an attached file each reach `writeBinary` through the
// write core; what is refused before anything is fetched or written; and the
// cap each fetch is held to.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type {
  DownloadInput,
  Downloads,
  McpCallReport,
  McpCaller,
} from '../src/types.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import { NO_DOCS } from '../src/docs.ts';
import {
  realmAccessWith,
  type RealmRefusal,
  type WriteBinaryInput,
} from '../src/realm-access.ts';
import {
  DOWNLOAD_TIMEOUT_MS,
  INLINE_MAX_BYTES,
  UPLOAD_FILE_TOOL_NAME,
  URL_MAX_BYTES,
  uploadFileTool,
} from '../src/tools/upload-file.ts';
import { MCP_TOOLS } from '../src/tools.ts';

const WRITER: McpCaller = { scopes: ['boxel:write'] };
const NOTES = 'https://boxel.example/u/notes/';
const MiB = 1024 * 1024;
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 250]);

async function upload(
  args: Record<string, unknown>,
  {
    fetched = async () => ({ bytes: PNG }),
    downloads = true,
  }: {
    fetched?: Downloads['fetch'];
    downloads?: boolean;
  } = {},
) {
  let writes: WriteBinaryInput[] = [];
  let fetches: DownloadInput[] = [];
  let report: McpCallReport = {};
  let result = await uploadFileTool.call(
    { workspace: NOTES, ...args },
    WRITER,
    report,
    {
      realmAccess: realmAccessWith({
        async writeBinary(input) {
          writes.push(input);
          return { url: input.url, version: 'hash-1' };
        },
        async indexingErrors(input) {
          return {
            data: [],
            meta: { write: { touchedBy: input.touchedBy, outcome: 'clean' } },
          };
        },
      }),
      ...(downloads
        ? {
            downloads: {
              fetch(input) {
                fetches.push(input);
                return fetched(input);
              },
            },
          }
        : {}),
      limits: DEFAULT_LIMITS,
      docs: NO_DOCS,
      deadline: Infinity,
    },
  );
  return {
    result,
    answer: result.structuredContent as Record<string, any>,
    writes,
    fetches,
    report,
  };
}

function base64Of(size: number): string {
  return Buffer.alloc(size, 7).toString('base64');
}

test('is served for boxel:write, annotated as a write that replaces, and takes ChatGPT files', () => {
  assert.ok(MCP_TOOLS.includes(uploadFileTool));
  assert.equal(uploadFileTool.scope, 'boxel:write');
  let { definition } = uploadFileTool;
  assert.equal(definition.name, UPLOAD_FILE_TOOL_NAME);
  assert.deepEqual(definition.annotations, {
    title: 'Upload a file',
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: true,
  });
  assert.deepEqual(definition._meta, { 'openai/fileParams': ['file'] });
  let description = definition.description ?? '';
  assert.match(description, /Safe to retry/);
});

test('every tool a served description names is itself served', () => {
  let served = new Set(MCP_TOOLS.map((tool) => tool.definition.name));
  for (let tool of MCP_TOOLS) {
    for (let [name] of (tool.definition.description ?? '').matchAll(
      /boxel_[a-z_]+/g,
    )) {
      assert.ok(served.has(name), `${tool.definition.name} names ${name}`);
    }
  }
});

test('stores inline base64 at the path, and answers the save apart from its check', async () => {
  let { result, answer, writes, fetches, report } = await upload({
    path: 'images/logo.png',
    content: Buffer.from(PNG).toString('base64'),
  });
  assert.equal(result.isError, undefined);
  assert.equal(fetches.length, 0);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].url, `${NOTES}images/logo.png`);
  assert.deepEqual([...writes[0].bytes], [...PNG]);
  assert.equal(writes[0].writeId, answer.writeId);
  assert.equal(report.writeId, answer.writeId);
  assert.deepEqual(answer.saved, [{ path: 'images/logo.png', etag: 'hash-1' }]);
  assert.equal(answer.checks, 'ok');
});

test('takes base64 as a data URL, with line breaks', async () => {
  let encoded = Buffer.from(PNG).toString('base64');
  let { writes } = await upload({
    path: 'logo.png',
    content: `data:image/png;base64,${encoded.slice(0, 4)}\n${encoded.slice(4)}`,
  });
  assert.deepEqual([...writes[0].bytes], [...PNG]);
});

test('takes exactly 2 MiB inline, and refuses a byte more without writing', async () => {
  let atLimit = await upload({
    path: 'big.bin',
    content: base64Of(INLINE_MAX_BYTES),
  });
  assert.equal(atLimit.result.isError, undefined);
  assert.equal(atLimit.writes[0].bytes.byteLength, INLINE_MAX_BYTES);

  let over = await upload({
    path: 'big.bin',
    content: base64Of(INLINE_MAX_BYTES + 1),
  });
  assert.equal(over.result.isError, true);
  assert.equal(over.answer.refused, 'invalid-input');
  assert.match(over.answer.next, /url/);
  assert.equal(over.writes.length, 0);
  assert.equal(over.report.writeId, undefined);
});

test('refuses content that is not base64', async () => {
  for (let content of ['not base64!', 'abc', 'ab=c']) {
    let { answer, writes } = await upload({ path: 'a.png', content });
    assert.equal(answer.refused, 'invalid-input', content);
    assert.equal(writes.length, 0);
  }
});

test('needs exactly one of content, url and file', async () => {
  for (let args of [
    { path: 'a.png' },
    { path: 'a.png', content: 'AAAA', url: 'https://files.example/a.png' },
    {
      path: 'a.png',
      url: 'https://files.example/a.png',
      file: { download_url: 'https://files.example/a', file_id: 'f' },
    },
  ]) {
    let { answer, writes, fetches } = await upload(args);
    assert.equal(answer.refused, 'invalid-input');
    assert.match(answer.message, /exactly one/);
    assert.equal(writes.length + fetches.length, 0);
  }
});

test('fetches a URL, held to the smaller of 10 MiB and the limit for its kind', async () => {
  // An image's limit (5 MiB) is under 10 MiB; audio's (20) and video's (50)
  // are over it.
  for (let [path, maxBytes] of [
    ['images/photo.png', DEFAULT_LIMITS.writeBytes.file],
    ['sounds/song.mp3', URL_MAX_BYTES],
    ['clips/talk.mp4', URL_MAX_BYTES],
  ] as const) {
    let { answer, writes, fetches } = await upload({
      path,
      url: 'https://files.example/source',
    });
    assert.deepEqual(fetches, [
      {
        url: 'https://files.example/source',
        maxBytes,
        timeoutMs: DOWNLOAD_TIMEOUT_MS,
      },
    ]);
    assert.deepEqual([...writes[0].bytes], [...PNG]);
    assert.deepEqual(answer.saved, [{ path, etag: 'hash-1' }]);
  }
  assert.equal(DEFAULT_LIMITS.writeBytes.file, 5 * MiB);
});

test('fetches an attached file by its download_url, and never names that URL', async () => {
  let secret = 'https://files.oaiusercontent.example/abc?sig=secret-token';
  let { writes, fetches } = await upload({
    path: 'photo.jpg',
    file: { download_url: secret, file_id: 'file_1', mime_type: 'image/jpeg' },
  });
  assert.equal(fetches[0].url, secret);
  assert.equal(writes.length, 1);

  let refused = await upload(
    {
      path: 'photo.jpg',
      file: { download_url: secret, file_id: 'file_1' },
    },
    {
      fetched: async () => ({
        refused: 'invalid-input',
        message: 'files.oaiusercontent.example answered 403',
      }),
    },
  );
  assert.equal(refused.answer.refused, 'invalid-input');
  assert.match(refused.answer.next, /attach the file again/);
  assert.doesNotMatch(JSON.stringify(refused.answer), /secret-token/);
  assert.equal(refused.writes.length, 0);
});

test('passes on a refused fetch, writing nothing and minting no writeId', async () => {
  for (let refusal of [
    { refused: 'invalid-input', message: 'larger than 5242880 bytes' },
    { refused: 'unavailable', message: 'timed out' },
  ] as RealmRefusal[]) {
    let { result, answer, writes, report } = await upload(
      { path: 'a.png', url: 'https://files.example/a.png' },
      { fetched: async () => refusal },
    );
    assert.equal(result.isError, true);
    assert.equal(answer.refused, refusal.refused);
    assert.equal(answer.message, refusal.message);
    assert.match(answer.next, /Nothing was written/);
    assert.equal(writes.length, 0);
    assert.equal(report.writeId, undefined);
  }
});

test('refuses a path no write names before fetching anything', async () => {
  for (let path of ['.git/config', '_atomic', '../other/a.png', 'folder/']) {
    let { answer, fetches, writes } = await upload({
      path,
      url: 'https://files.example/a.png',
    });
    assert.equal(answer.refused, 'invalid-input', path);
    assert.equal(fetches.length + writes.length, 0, path);
  }
});

test('refuses a URL that is not http(s), and a URL with no downloads given', async () => {
  let ftp = await upload({ path: 'a.png', url: 'ftp://files.example/a.png' });
  assert.equal(ftp.answer.refused, 'invalid-input');
  assert.equal(ftp.fetches.length, 0);

  let none = await upload(
    { path: 'a.png', url: 'https://files.example/a.png' },
    { downloads: false },
  );
  assert.equal(none.answer.refused, 'not-implemented');
  assert.match(none.answer.next, /base64/);
});

test('a fetched file over the limit for its kind is refused by the write core too', async () => {
  // A downloads that ignored its cap still can't store an oversize image.
  let { answer, writes } = await upload(
    { path: 'a.png', url: 'https://files.example/a.png' },
    { fetched: async () => ({ bytes: new Uint8Array(5 * MiB + 1) }) },
  );
  assert.equal(answer.refused, 'invalid-input');
  assert.equal(writes.length, 0);
});
