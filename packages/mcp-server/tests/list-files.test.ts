// `boxel_list_files` with a fake `RealmAccess`: its definition, the folder it
// asks the realm to list, the shape of its answer, the folders it never lists
// or enters, and how it passes a refusal on.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { McpCallReport, McpCaller } from '../src/types.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import { NO_DOCS } from '../src/docs.ts';
import {
  realmAccessWith,
  type JsonApiDocument,
  type JsonApiResource,
  type ListDirectoryInput,
  type RealmAccess,
  type RealmRefusal,
} from '../src/realm-access.ts';
import {
  LIST_FILES_TOOL_NAME,
  listFilesTool,
} from '../src/tools/list-files.ts';
import { MCP_TOOLS } from '../src/tools.ts';

const READER: McpCaller = { scopes: ['boxel:read'] };
const WORKSPACE = 'https://boxel.example/u/notes/';

// A directory listing as the realm answers it: one relationship per entry,
// keyed by its name, a folder's with a trailing `/`.
function listing(
  folderURL: string,
  entries: [name: string, kind: 'file' | 'directory'][],
): JsonApiDocument {
  return {
    data: {
      type: 'directory',
      id: folderURL,
      relationships: Object.fromEntries(
        entries.map(([name, kind]) => [
          kind === 'directory' ? `${name}/` : name,
          {
            links: {
              related: `${folderURL}${name}${kind === 'directory' ? '/' : ''}`,
            },
            meta: kind === 'file' ? { kind, lastModified: 1 } : { kind },
          },
        ]),
      ),
    },
  };
}

// A realm that answers `outcome`, paged and with names left out as the realm
// pages a listing it is asked for a page of.
function answering(
  outcome: JsonApiDocument | RealmRefusal,
  seen: { input?: ListDirectoryInput; caller?: McpCaller } = {},
): RealmAccess {
  return realmAccessWith({
    async listDirectory(input, caller) {
      seen.input = input;
      seen.caller = caller;
      if ('refused' in outcome || !input.page) {
        return outcome;
      }
      let data = outcome.data as JsonApiResource;
      let omitted = new Set(input.omitNames ?? []);
      let entries = Object.entries(data.relationships ?? {}).filter(
        ([key]) => !omitted.has(key.replace(/\/$/, '')),
      );
      let start = input.page.number * input.page.size;
      return {
        data: {
          ...data,
          relationships: Object.fromEntries(
            entries.slice(start, start + input.page.size),
          ),
        },
        meta: { total: entries.length },
      };
    },
  });
}

// What the tool asks the realm for: one page of the folder at `url`, without
// file dates, and without the folders it never lists.
function pageOf(url: string, page = 0): ListDirectoryInput {
  return {
    url,
    page: { number: page, size: 100 },
    omitDates: true,
    omitNames: ['.history'],
  };
}

async function call(
  args: Record<string, unknown>,
  access: RealmAccess,
  report: McpCallReport = {},
  limits = DEFAULT_LIMITS,
) {
  return listFilesTool.call(args, READER, report, {
    realmAccess: access,
    limits,
    docs: NO_DOCS,
    deadline: Infinity,
  });
}

test('is served, needing boxel:read, read-only and honestly annotated', () => {
  assert.ok(MCP_TOOLS.includes(listFilesTool));
  assert.equal(listFilesTool.scope, 'boxel:read');
  let { definition } = listFilesTool;
  assert.equal(definition.name, LIST_FILES_TOOL_NAME);
  assert.equal(definition.name, 'boxel_list_files');
  assert.equal(definition.title, 'List files');
  assert.deepEqual(definition.annotations, {
    title: 'List files',
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });
  assert.deepEqual(definition.inputSchema.required, ['workspace']);
  assert.match(definition.description ?? '', /boxel_list_workspaces/);
  assert.match(definition.description ?? '', /Safe to call again/);
});

test('lists the workspace root when no folder is named, each entry by its path in the workspace', async () => {
  let seen: { input?: ListDirectoryInput; caller?: McpCaller } = {};
  let report: McpCallReport = {};
  let result = await call(
    { workspace: WORKSPACE },
    answering(
      listing(WORKSPACE, [
        ['Person', 'directory'],
        ['index.json', 'file'],
        ['person.gts', 'file'],
      ]),
      seen,
    ),
    report,
  );
  assert.deepEqual(seen.input, pageOf(WORKSPACE));
  assert.strictEqual(seen.caller, READER, 'the caller is passed on as it is');
  assert.equal(result.isError, undefined);
  let expected = {
    url: WORKSPACE,
    entries: [
      { name: 'Person', path: 'Person/', kind: 'directory' },
      { name: 'index.json', path: 'index.json', kind: 'file' },
      { name: 'person.gts', path: 'person.gts', kind: 'file' },
    ],
    total: 3,
    page: 0,
    truncated: false,
  };
  assert.deepEqual(result.structuredContent, expected);
  assert.deepEqual(result.content, [
    { type: 'text', text: JSON.stringify(expected) },
  ]);
  assert.deepEqual(report, { truncated: false });
});

test('lists a nested folder however its path is spelled, so a folder path it answered can be passed back', async () => {
  for (let folder of ['notes/2026', 'notes/2026/', '/notes/2026/']) {
    let seen: { input?: ListDirectoryInput } = {};
    let folderURL = `${WORKSPACE}notes/2026/`;
    let result = await call(
      { workspace: WORKSPACE, folder },
      answering(
        listing(folderURL, [
          ['walks.md', 'file'],
          ['drafts', 'directory'],
        ]),
        seen,
      ),
    );
    assert.deepEqual(seen.input, pageOf(folderURL), folder);
    assert.deepEqual(result.structuredContent, {
      url: folderURL,
      entries: [
        { name: 'walks.md', path: 'notes/2026/walks.md', kind: 'file' },
        { name: 'drafts', path: 'notes/2026/drafts/', kind: 'directory' },
      ],
      total: 2,
      page: 0,
      truncated: false,
    });
  }
});

test('names a workspace without its trailing slash, query or fragment as the workspace itself', async () => {
  let seen: { input?: ListDirectoryInput } = {};
  await call(
    { workspace: 'https://boxel.example/u/notes?x=1#top', folder: 'Person' },
    answering(listing(`${WORKSPACE}Person/`, []), seen),
  );
  assert.deepEqual(seen.input, pageOf(`${WORKSPACE}Person/`));
});

test('asks for a folder whose name needs escaping by its URL, and answers its path as named', async () => {
  let seen: { input?: ListDirectoryInput } = {};
  let folderURL = `${WORKSPACE}My%20Notes/`;
  let result = await call(
    { workspace: WORKSPACE, folder: 'My Notes' },
    answering(listing(folderURL, [['a b.md', 'file']]), seen),
  );
  assert.deepEqual(seen.input, pageOf(folderURL));
  assert.deepEqual(
    (result.structuredContent as { entries: unknown[] }).entries,
    [{ name: 'a b.md', path: 'My Notes/a b.md', kind: 'file' }],
  );
});

test('asks for a folder whose name holds a character the realm keeps escaped by that character, so a listed path opens', async () => {
  // The realm reads a URL's path with `decodeURI`, which leaves `%26`, `%2B`,
  // `%2C` and the like escaped: a folder asked for so would name another.
  for (let [folder, segment] of [
    ['R&D', 'R&D'],
    ['a+b', 'a+b'],
    ['one,two', 'one,two'],
    ['k=v;x', 'k=v;x'],
    ['at@sign$', 'at@sign$'],
    ['what?', 'what%3F'],
    ['no#1', 'no%231'],
    ['time:12', 'time:12'],
  ]) {
    let seen: { input?: ListDirectoryInput } = {};
    let result = await call(
      { workspace: WORKSPACE, folder: `${folder}/` },
      answering(listing(`${WORKSPACE}${segment}/`, []), seen),
    );
    assert.equal(result.isError, undefined, folder);
    assert.deepEqual(seen.input, pageOf(`${WORKSPACE}${segment}/`), folder);
  }
});

test('never lists .history, whatever the realm answers, and leaves .git to the realm, which hides it', async () => {
  // A realm that answers the whole folder, whatever it was asked to leave out.
  let result = await call(
    { workspace: WORKSPACE },
    realmAccessWith({
      async listDirectory() {
        return listing(WORKSPACE, [
          ['.git', 'directory'],
          ['.history', 'directory'],
          ['.gitignore', 'file'],
          ['index.json', 'file'],
        ]);
      },
    }),
  );
  assert.deepEqual(
    (result.structuredContent as { entries: { name: string }[] }).entries.map(
      (entry) => entry.name,
    ),
    ['.git', '.gitignore', 'index.json'],
    'a .git the realm answered is passed on: hiding it is the realm’s',
  );
});

test('refuses a listing the realm says is of a .history folder, whatever was asked', async () => {
  let result = await call(
    { workspace: WORKSPACE, folder: 'drafts' },
    answering(listing(`${WORKSPACE}.history/`, [['secret.md', 'file']])),
  );
  assert.equal(result.isError, true);
  assert.equal(
    (result.structuredContent as unknown as RealmRefusal).refused,
    'invalid-input',
  );
});

test('asks the realm for a .git folder, and passes its answer on', async () => {
  let seen: { input?: ListDirectoryInput } = {};
  let refusal: RealmRefusal = {
    refused: 'not-found',
    message: `there is no directory at ${WORKSPACE}.git/`,
  };
  let result = await call(
    { workspace: WORKSPACE, folder: '.git' },
    answering(refusal, seen),
  );
  assert.deepEqual(seen.input, pageOf(`${WORKSPACE}.git/`));
  assert.deepEqual(result.structuredContent, refusal);
});

test('answers a folder a page of 100 entries at a time, with its total', async () => {
  let names = Array.from(
    { length: 250 },
    (_, i) => `card-${String(i).padStart(3, '0')}.json`,
  );
  let access = answering(
    listing(
      WORKSPACE,
      names.map((name) => [name, 'file']),
    ),
  );
  let pages: string[][] = [];
  for (let page of [undefined, 1, 2, 3]) {
    let result = await call(
      { workspace: WORKSPACE, ...(page !== undefined ? { page } : {}) },
      access,
    );
    assert.equal(result.isError, undefined);
    let answer = result.structuredContent as {
      entries: { name: string }[];
      total: number;
      page: number;
      truncated: boolean;
    };
    assert.equal(answer.total, 250);
    assert.equal(answer.page, page ?? 0);
    assert.equal(answer.truncated, false);
    pages.push(answer.entries.map((entry) => entry.name));
  }
  assert.deepEqual(
    pages.map((page) => page.length),
    [100, 100, 50, 0],
    'a page past the end holds no entries',
  );
  assert.deepEqual(pages.flat(), names, 'every entry once, in order');
});

test('pages a listing itself when the realm answers the whole folder, without a total', async () => {
  let names = Array.from(
    { length: 150 },
    (_, i) => `card-${String(i).padStart(3, '0')}.json`,
  );
  let access = realmAccessWith({
    async listDirectory() {
      return listing(
        WORKSPACE,
        names.map((name) => [name, 'file']),
      );
    },
  });
  let pages: string[][] = [];
  for (let page of [0, 1]) {
    let result = await call({ workspace: WORKSPACE, page }, access);
    let answer = result.structuredContent as {
      entries: { name: string }[];
      total: number;
    };
    assert.equal(answer.total, 150);
    pages.push(answer.entries.map((entry) => entry.name));
  }
  assert.deepEqual(pages.flat(), names, 'each page is the next 100 or fewer');
  assert.equal(pages[0].length, 100);
});

test('keeps a page of a folder of thousands within the size limit', async () => {
  let names = Array.from(
    { length: 2000 },
    (_, i) => `${'x'.repeat(36)}-${i}.json`,
  );
  let result = await call(
    { workspace: WORKSPACE, page: 7 },
    answering(
      listing(
        WORKSPACE,
        names.map((name) => [name, 'file']),
      ),
    ),
  );
  assert.equal(result.isError, undefined);
  let answer = result.structuredContent as {
    entries: unknown[];
    total: number;
    truncated: boolean;
  };
  assert.equal(answer.entries.length, 100);
  assert.equal(answer.total, 2000);
  assert.equal(answer.truncated, false);
  assert.ok(
    Buffer.byteLength(JSON.stringify(result.structuredContent)) <=
      DEFAULT_LIMITS.resultBytes,
  );
});

test('refuses a folder it never enters, a dot segment, a URL and a workspace that is no URL, without asking the realm', async () => {
  for (let [args, pattern] of [
    [
      { workspace: WORKSPACE, folder: '.history' },
      /`folder` must not be inside `\.history\/`/,
    ],
    [{ workspace: WORKSPACE, folder: 'a/.history/b' }, /\.history\//],
    [{ workspace: WORKSPACE, folder: 'notes\\..\\.history' }, /\.history\//],
    [{ workspace: WORKSPACE, folder: 'notes\\.history' }, /\.history\//],
    [{ workspace: WORKSPACE, folder: '.his\ttory/' }, /\.history\//],
    [{ workspace: WORKSPACE, folder: '.his\ntory' }, /\.history\//],
    [{ workspace: WORKSPACE, folder: '%2Ehistory' }, /\.history\//],
    [{ workspace: WORKSPACE, folder: '%252Ehistory' }, /\.history\//],
    [{ workspace: WORKSPACE, folder: '.his%09tory' }, /\.history\//],
    [{ workspace: WORKSPACE, folder: 'notes%5C..%5C.history' }, /\.history\//],
    [{ workspace: WORKSPACE, folder: 'x%255C..%255C.history' }, /\.history\//],
    [{ workspace: WORKSPACE, folder: '%25252525252525252E' }, /\.history\//],
    [{ workspace: `${WORKSPACE}notes/%5C..%5C.history/` }, /\.history\//],
    [{ workspace: WORKSPACE, folder: '../other' }, /`\.` or `\.\.`/],
    [{ workspace: WORKSPACE, folder: 'a/./b' }, /`\.` or `\.\.`/],
    [{ workspace: WORKSPACE, folder: `${WORKSPACE}Person/` }, /not a URL/],
    [{ workspace: `${WORKSPACE}.history/` }, /`workspace` must not be inside/],
    [
      { workspace: `${WORKSPACE}a/%2Ehistory/` },
      /`workspace` must not be inside/,
    ],
    [{ workspace: WORKSPACE, page: -1 }, /`page`/],
    [{ workspace: WORKSPACE, page: 1.5 }, /`page`/],
    [{ workspace: WORKSPACE, page: '2' }, /`page`/],
    [{ workspace: WORKSPACE, folder: 7 }, /path inside the workspace/],
    [{ workspace: 'notes' }, /workspace URL/],
    [{ workspace: 'file:///etc/' }, /workspace URL/],
    [{}, /workspace URL/],
  ] as [Record<string, unknown>, RegExp][]) {
    let asked = false;
    let report: McpCallReport = {};
    let result = await call(
      args,
      realmAccessWith({
        async listDirectory() {
          asked = true;
          return listing(WORKSPACE, []);
        },
      }),
      report,
    );
    assert.equal(result.isError, true, JSON.stringify(args));
    let answer = result.structuredContent as unknown as RealmRefusal;
    assert.equal(answer.refused, 'invalid-input');
    assert.match(answer.message, pattern);
    assert.equal(report.refused, 'invalid-input');
    assert.equal(asked, false, `${JSON.stringify(args)} reaches no realm`);
  }
});

test('passes a refusal on as an error result, and reports its code', async () => {
  let refusal: RealmRefusal = {
    refused: 'not-found',
    message: `there is no directory at ${WORKSPACE}nowhere/`,
  };
  let report: McpCallReport = {};
  let result = await call(
    { workspace: WORKSPACE, folder: 'nowhere' },
    answering(refusal),
    report,
  );
  assert.equal(result.isError, true);
  assert.deepEqual(result.structuredContent, refusal);
  assert.equal(report.refused, 'not-found');
});

test('cuts a page over the size limit short, naming the paths it left out', async () => {
  let names = Array.from({ length: 40 }, (_, i) => `card-${i}.json`);
  let report: McpCallReport = {};
  let result = await call(
    { workspace: WORKSPACE },
    answering(
      listing(
        WORKSPACE,
        names.map((name) => [name, 'file']),
      ),
    ),
    report,
    { ...DEFAULT_LIMITS, resultBytes: 1500 },
  );
  assert.equal(result.isError, undefined);
  let answer = result.structuredContent as {
    entries: { path: string }[];
    truncated: boolean;
    cut: string[];
  };
  assert.equal(answer.truncated, true);
  assert.ok(answer.entries.length > 0 && answer.entries.length < names.length);
  assert.deepEqual(
    [...answer.entries.map((entry) => entry.path), ...answer.cut],
    names,
    'every entry is either answered or named as cut, in order',
  );
  assert.equal(report.truncated, true);
});
