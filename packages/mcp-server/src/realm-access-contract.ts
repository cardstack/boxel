// The contract every `RealmAccess` implementation keeps, as tests written
// once and run against each (ADR 057 §1.1): the realm server's in-process one,
// under QUnit, and the in-memory reference one in this package, under
// node:test, which proves the suite itself. So a later implementation, over
// HTTP say, is held to the same answers.
//
// The suite is framework-neutral: it takes the few assertions it needs, and
// a harness that seeds users and workspaces however the implementation under
// test stores them. It knows nothing of how a caller is verified; the harness
// hands it callers ready-made.

import type { McpCaller } from './types.ts';
import { MAX_CHECKED_WRITES } from './tools/check.ts';
import {
  BodyRefused,
  REALM_ACCESS_CALLS,
  isRealmRefusal,
  type CaptureInput,
  type RealmAccess,
  type Capabilities,
  type CardDocument,
  type CheckCapabilitiesInput,
  type CreateWorkspaceInput,
  type ListDirectoryInput,
  type LintReport,
  type OperationsResults,
  type Outcome,
  type RealmAccessCall,
  type RealmRefusal,
  type SourceFile,
  type Workspace,
} from './realm-access.ts';

// What the suite asserts with: the subset node:assert/strict and QUnit's
// `assert` share.
export interface ContractAssert {
  ok(value: unknown, message?: string): void;
  strictEqual(actual: unknown, expected: unknown, message?: string): void;
  deepEqual(actual: unknown, expected: unknown, message?: string): void;
}

// A workspace as the harness seeds it: on the user's list at `url`, with the
// user's own permission there (`none` is on the list, but with no
// permission, as after a revocation that left the list alone).
export interface WorkspaceSeed {
  url: string;
  permission: 'read' | 'write' | 'none';
  archived?: boolean;
}

export interface RealmAccessHarness<C extends McpCaller> {
  access(): RealmAccess<C>;
  // A new user whose workspace list names `workspaces` in order, as a caller
  // whose connection holds `boxel:read` and, unless `readOnly`, `boxel:write`.
  userWith(
    workspaces: readonly WorkspaceSeed[],
    options?: { readOnly?: boolean },
  ): Promise<C>;
  // Takes the user's own permission on the workspace at `url` away.
  removePermission(caller: C, url: string): Promise<void>;
  // The calls the implementation serves beyond `listWorkspaces`, which the
  // suite doesn't expect to be refused `not-implemented`.
  served?: readonly RealmAccessCall[];
  // The workspace the read cases read, holding what `READ_WORKSPACE`
  // describes, with a caller who may read it and one who may not. Where an
  // implementation serves `readCard`, `readFile`, `listDirectory`,
  // `prerenderModule`, `capture` or `readDefinition`, it supplies one.
  readWorkspace?(): Promise<ReadWorkspace<C>>;
  // Where an implementation serves `createWorkspace` and can make a
  // workspace in the test (it has somewhere to put one), it says so, and the
  // suite makes one and retries it.
  createsWorkspaces?: boolean;
  // The workspace the write cases write, with a caller who may write it and
  // two who may not. Where an implementation serves `atomicWrite`, it
  // supplies one, and serves `readFile`, which the cases read back through.
  // Each case writes paths of its own, so cases that share a workspace don't
  // see each other's files.
  writeWorkspace?(): Promise<WriteWorkspace<C>>;
}

export interface WriteWorkspace<C extends McpCaller> {
  // The workspace's URL, ending in `/`.
  url: string;
  // A caller whose user may write the workspace, over a connection that may
  // write (`boxel:write`).
  writer: C;
  // A caller whose user may only read it, over a connection that may write.
  reader: C;
  // A caller whose user may write it, over a connection that may only read.
  readOnlyWriter: C;
}

// What the read workspace holds, which the harness seeds however its
// implementation stores a realm's files: one card, stored as
// `<card>.json` and adopting from the card type `typeName` that the module
// `typeModule` exports, whose field `firstName` it sets, and one directory
// holding one Markdown file, which holds `fileContent`.
export const READ_WORKSPACE = {
  card: 'person-1',
  typeModule: 'person',
  typeName: 'Person',
  firstName: 'Mango',
  directory: 'notes',
  file: 'readme.md',
  fileContent: '# Notes\n',
} as const;

export interface ReadWorkspace<C extends McpCaller> {
  // The workspace's URL, ending in `/`.
  url: string;
  // A caller whose user may read the workspace, over a connection that may
  // write (`boxel:write` too), so what refuses its write is the workspace's
  // permission and not the connection's ceiling.
  reader: C;
  // A caller whose user may not read it, over the same kind of connection.
  stranger: C;
  // A caller whose user may write the workspace, over a connection that may
  // only read (`boxel:read` alone).
  readOnlyWriter: C;
  // The same user over a connection that may write (`boxel:write` too), for
  // an implementation that serves `writeSource`, `writeBinary` or
  // `runOperations`. Its writes go under paths no read case reads.
  writer?: C;
}

export type ContractTests = Record<
  string,
  (assert: ContractAssert) => Promise<void>
>;

// A URL under which a test's workspaces are unique, so tests that share a
// store don't see each other's.
function workspaceURL(base: string, name: string): string {
  return `${base}${name}/`;
}

export function realmAccessContract<C extends McpCaller>(
  harness: RealmAccessHarness<C>,
  // The origin the implementation serves workspaces under.
  base: string,
): ContractTests {
  let unique = () => `${base}c${Math.random().toString(36).slice(2, 10)}/`;
  let served = new Set<RealmAccessCall>([
    'listWorkspaces',
    ...(harness.served ?? []),
  ]);

  async function listed(caller: C): Promise<Workspace[]> {
    let outcome = await harness.access().listWorkspaces({}, caller);
    if (isRealmRefusal(outcome)) {
      throw new Error(`refused: ${outcome.refused}: ${outcome.message}`);
    }
    return outcome.workspaces;
  }

  let tests: ContractTests = {
    'lists the workspaces the caller can open, in list order, with what the connection may do there':
      async (assert) => {
        let at = unique();
        let caller = await harness.userWith([
          { url: workspaceURL(at, 'shared'), permission: 'read' },
          { url: workspaceURL(at, 'own'), permission: 'write' },
          { url: workspaceURL(at, 'revoked'), permission: 'none' },
        ]);
        assert.deepEqual(await listed(caller), [
          {
            url: workspaceURL(at, 'shared'),
            archived: false,
            permission: 'read',
          },
          {
            url: workspaceURL(at, 'own'),
            archived: false,
            permission: 'write',
          },
        ]);
      },

    'a connection that may only read sees every workspace as read': async (
      assert,
    ) => {
      let at = unique();
      let caller = await harness.userWith(
        [
          { url: workspaceURL(at, 'own'), permission: 'write' },
          { url: workspaceURL(at, 'shared'), permission: 'read' },
        ],
        { readOnly: true },
      );
      assert.deepEqual(
        (await listed(caller)).map(({ permission }) => permission),
        ['read', 'read'],
      );
    },

    'an archived workspace is listed, marked, only for a user who may write it':
      async (assert) => {
        let at = unique();
        let caller = await harness.userWith([
          { url: workspaceURL(at, 'own'), permission: 'write', archived: true },
          {
            url: workspaceURL(at, 'shared'),
            permission: 'read',
            archived: true,
          },
          { url: workspaceURL(at, 'open'), permission: 'read' },
        ]);
        assert.deepEqual(await listed(caller), [
          { url: workspaceURL(at, 'own'), archived: true, permission: 'write' },
          {
            url: workspaceURL(at, 'open'),
            archived: false,
            permission: 'read',
          },
        ]);
      },

    'a permission removed between two calls is gone on the second': async (
      assert,
    ) => {
      let at = unique();
      let caller = await harness.userWith([
        { url: workspaceURL(at, 'kept'), permission: 'read' },
        { url: workspaceURL(at, 'lost'), permission: 'write' },
      ]);
      assert.deepEqual(
        (await listed(caller)).map(({ url }) => url),
        [workspaceURL(at, 'kept'), workspaceURL(at, 'lost')],
      );
      await harness.removePermission(caller, workspaceURL(at, 'lost'));
      assert.deepEqual(
        (await listed(caller)).map(({ url }) => url),
        [workspaceURL(at, 'kept')],
      );
    },

    'a user with no workspaces gets an empty list, not a refusal': async (
      assert,
    ) => {
      let caller = await harness.userWith([]);
      assert.deepEqual(await listed(caller), []);
    },
  };

  // Only where the implementation leaves a call unserved: one that serves
  // every call has none to check.
  if (REALM_ACCESS_CALLS.some((call) => !served.has(call))) {
    tests[
      'every call the implementation does not serve is refused not-implemented, as a value'
    ] = async (assert) => {
      let caller = await harness.userWith([]);
      let access = harness.access();
      for (let call of REALM_ACCESS_CALLS) {
        if (served.has(call)) {
          continue;
        }
        // Each call's input is typed for its route; an unserved call reads
        // none of it.
        let outcome = await (
          access[call] as (
            input: Record<string, never>,
            caller: C,
          ) => Promise<unknown>
        )({}, caller);
        assert.ok(isRealmRefusal(outcome), `${call} is refused`);
        assert.strictEqual(
          (outcome as { refused: string }).refused,
          'not-implemented',
          `${call} is refused not-implemented`,
        );
        assert.ok(
          typeof (outcome as { message: unknown }).message === 'string' &&
            (outcome as { message: string }).message.includes(call),
          `${call}'s refusal names it`,
        );
      }
    };
  }

  // A workspace's indexing errors, where the implementation serves them. The
  // findings are the route's to test; these hold whatever a workspace
  // stores. A filter to one write is answered as a report on that write
  // (`meta.write`), never as the whole workspace's, and a filter that isn't
  // well formed is refused.
  if (served.has('indexingErrors')) {
    tests[
      'indexingErrors: a filter to one write is answered as a report on that write'
    ] = async (assert) => {
      let { url, reader } = await readWorkspace();
      let outcome = await harness
        .access()
        .indexingErrors(
          { realm: url, touchedBy: `no-such-write-${unique()}`, waitMs: 0 },
          reader,
        );
      assert.ok(!isRealmRefusal(outcome), JSON.stringify(outcome));
      let document = outcome as {
        data: unknown[];
        meta?: { write?: { outcome?: string } };
      };
      assert.deepEqual(document.data, [], 'no findings for an unknown write');
      assert.strictEqual(
        document.meta?.write?.outcome,
        'no-index-pass',
        'a write no index pass carries is reported as such',
      );
    };
    tests[
      'indexingErrors: a filter to a list of writes is answered as a report on each, in order'
    ] = async (assert) => {
      let { url, reader } = await readWorkspace();
      // As many writes as one `boxel_check` asks about, named in reverse and
      // with one named twice.
      let ids = Array.from(
        { length: MAX_CHECKED_WRITES },
        () => `no-such-write-${unique()}`,
      );
      let named = [...ids].reverse();
      let outcome = await harness
        .access()
        .indexingErrors(
          { realm: url, touchedBy: [...named, named[0]], waitMs: 0 },
          reader,
        );
      assert.ok(!isRealmRefusal(outcome), JSON.stringify(outcome));
      let document = outcome as {
        data: unknown[];
        meta?: {
          write?: unknown;
          writes?: { touchedBy?: string; outcome?: string }[];
        };
      };
      assert.deepEqual(document.data, [], 'no findings for unknown writes');
      assert.strictEqual(document.meta?.write, undefined);
      assert.deepEqual(
        document.meta?.writes?.map(({ touchedBy, outcome }) => ({
          touchedBy,
          outcome,
        })),
        named.map((touchedBy) => ({ touchedBy, outcome: 'no-index-pass' })),
        'one report per write, in the order first named',
      );
    };
    tests[
      'indexingErrors: a filter that is not well formed is refused invalid-input'
    ] = async (assert) => {
      let { url, reader } = await readWorkspace();
      for (let filter of [
        { waitMs: 1 },
        { touchedBy: 'client-request-1', waitMs: -1 },
        { touchedBy: 'client-request-1', waitMs: 50_001 },
        { touchedBy: '' },
        { touchedBy: [] },
        { touchedBy: ['client-request-1', ''] },
        {
          touchedBy: Array.from(
            { length: MAX_CHECKED_WRITES + 1 },
            (_, n) => `client-request-${n}`,
          ),
        },
      ]) {
        let outcome = await harness
          .access()
          .indexingErrors({ realm: url, ...filter }, reader);
        assert.ok(isRealmRefusal(outcome), JSON.stringify(outcome));
        assert.strictEqual(
          (outcome as { refused: string }).refused,
          'invalid-input',
          `${JSON.stringify(filter)} is refused invalid-input`,
        );
      }
    };
    tests["indexingErrors: a workspace this server doesn't hold is not found"] =
      async (assert) => {
        let caller = await harness.userWith([]);
        let outcome = await harness
          .access()
          .indexingErrors({ realm: `${unique()}nowhere/` }, caller);
        assert.ok(isRealmRefusal(outcome), JSON.stringify(outcome));
        assert.strictEqual(
          (outcome as { refused: string }).refused,
          'not-found',
        );
      };
  }

  // The searches, where the implementation serves them. Each is asked as
  // the connector asks it; the cards a search finds are the route's to
  // test, so these hold only what holds whatever a workspace stores.
  if (served.has('searchCards') && served.has('searchEntries')) {
    let searches = {
      searchCards: (caller: C, realms?: string[]) =>
        harness
          .access()
          .searchCards({ query: {}, ...(realms ? { realms } : {}) }, caller),
      searchEntries: (caller: C, realms?: string[]) =>
        harness
          .access()
          .searchEntries({ query: {}, ...(realms ? { realms } : {}) }, caller),
    };
    for (let [call, search] of Object.entries(searches)) {
      tests[
        `${call}: a workspace the caller can't read answers no rows, and the search is not refused`
      ] = async (assert) => {
        let at = unique();
        let closed = workspaceURL(at, 'closed');
        let caller = await harness.userWith([
          { url: closed, permission: 'none' },
        ]);
        let outcome = await search(caller, [closed]);
        assert.ok(!isRealmRefusal(outcome), JSON.stringify(outcome));
        assert.deepEqual((outcome as { data: unknown }).data, [], 'no rows');
      };
      tests[
        `${call}: with no realms named, a caller with no workspace it can read gets no rows`
      ] = async (assert) => {
        let at = unique();
        let caller = await harness.userWith([
          { url: workspaceURL(at, 'revoked'), permission: 'none' },
        ]);
        let outcome = await search(caller);
        assert.ok(!isRealmRefusal(outcome), JSON.stringify(outcome));
        assert.deepEqual((outcome as { data: unknown }).data, []);
      };
      tests[
        `${call}: with no realms named, a caller who reads a workspace is searched there, not refused`
      ] = async (assert) => {
        let at = unique();
        let caller = await harness.userWith([
          { url: workspaceURL(at, 'own'), permission: 'read' },
          { url: workspaceURL(at, 'revoked'), permission: 'none' },
        ]);
        let outcome = await search(caller);
        assert.ok(!isRealmRefusal(outcome), JSON.stringify(outcome));
        assert.ok(
          Array.isArray((outcome as { data: unknown }).data),
          'a document of rows',
        );
      };
      tests[`${call}: a realm this server doesn't hold is not found`] = async (
        assert,
      ) => {
        let caller = await harness.userWith([]);
        let outcome = await search(caller, [`${unique()}nowhere/`]);
        assert.ok(isRealmRefusal(outcome), JSON.stringify(outcome));
        assert.strictEqual(
          (outcome as { refused: string }).refused,
          'not-found',
        );
      };
      tests[
        `${call}: a query with a filter member no query has is invalid input`
      ] = async (assert) => {
        let at = unique();
        let own = workspaceURL(at, 'own');
        let caller = await harness.userWith([{ url: own, permission: 'read' }]);
        let outcome = await harness
          .access()
          [
            call as 'searchCards' | 'searchEntries'
          ]({ query: { filter: { bogus: {} } }, realms: [own] }, caller);
        assert.ok(isRealmRefusal(outcome), JSON.stringify(outcome));
        assert.strictEqual(
          (outcome as { refused: string }).refused,
          'invalid-input',
        );
      };
      tests[`${call}: an empty list of realms is invalid input`] = async (
        assert,
      ) => {
        let caller = await harness.userWith([]);
        let outcome = await search(caller, []);
        assert.ok(isRealmRefusal(outcome), JSON.stringify(outcome));
        assert.strictEqual(
          (outcome as { refused: string }).refused,
          'invalid-input',
        );
      };
    }
  }

  // The reads of one workspace's contents, where the implementation serves
  // them: what a caller who may read it is answered, and each way a read is
  // refused. A URL that is not one is invalid, and one that no workspace on
  // the implementation holds is not found, before any permission is asked.
  let reads = {
    readCard: (caller: C, url: string) =>
      harness.access().readCard({ url }, caller),
    readFile: (caller: C, url: string) =>
      harness.access().readFile({ url }, caller),
    listDirectory: (caller: C, url: string) =>
      harness.access().listDirectory({ url }, caller),
  };
  let refusedAs = async (
    assert: ContractAssert,
    outcome: Promise<unknown>,
    code: string,
  ) => {
    let answered = await outcome;
    assert.ok(isRealmRefusal(answered), JSON.stringify(answered));
    assert.strictEqual((answered as { refused: string }).refused, code);
  };
  let readWorkspace = async () => {
    if (!harness.readWorkspace) {
      throw new Error('a harness that serves reads supplies readWorkspace');
    }
    return await harness.readWorkspace();
  };
  let fileIn = (url: string) =>
    `${url}${READ_WORKSPACE.directory}/${READ_WORKSPACE.file}`;
  for (let call of ['readCard', 'readFile', 'listDirectory'] as const) {
    if (!served.has(call)) {
      continue;
    }
    let read = reads[call];
    tests[`${call}: a URL that is not one is invalid input`] = async (
      assert,
    ) => {
      let { reader } = await readWorkspace();
      await refusedAs(assert, read(reader, 'not a url'), 'invalid-input');
    };
    tests[`${call}: a URL no workspace here holds is not found`] = async (
      assert,
    ) => {
      let { reader } = await readWorkspace();
      await refusedAs(
        assert,
        read(reader, `${unique()}nowhere/${READ_WORKSPACE.card}`),
        'not-found',
      );
    };
    tests[`${call}: a caller who may not read the workspace is refused`] =
      async (assert) => {
        let { url, stranger } = await readWorkspace();
        let target =
          call === 'readCard'
            ? `${url}${READ_WORKSPACE.card}`
            : call === 'readFile'
              ? fileIn(url)
              : url;
        await refusedAs(assert, read(stranger, target), 'forbidden');
      };
  }
  if (served.has('readCard')) {
    tests['readCard: a card the caller may read is its document'] = async (
      assert,
    ) => {
      let { url, reader } = await readWorkspace();
      let card = `${url}${READ_WORKSPACE.card}`;
      let outcome = await reads.readCard(reader, card);
      assert.ok(!isRealmRefusal(outcome), JSON.stringify(outcome));
      let { document } = outcome as CardDocument;
      let { data } = document as {
        data: { id: string; attributes: Record<string, unknown> };
      };
      assert.strictEqual(data.id, card);
      assert.strictEqual(data.attributes.firstName, READ_WORKSPACE.firstName);
      assert.strictEqual((outcome as CardDocument).file, undefined);
    };
    tests[
      'readCard: a path that holds a file is its metadata, marked as a file'
    ] = async (assert) => {
      let { url, reader } = await readWorkspace();
      let file = `${url}${READ_WORKSPACE.directory}/${READ_WORKSPACE.file}`;
      let outcome = await reads.readCard(reader, file);
      assert.ok(!isRealmRefusal(outcome), JSON.stringify(outcome));
      let { document, file: marked } = outcome as CardDocument;
      assert.strictEqual(marked, true);
      assert.strictEqual(
        (document.data as { type?: unknown } | null)?.type,
        'file-meta',
      );
    };
    tests[
      'readCard: a card carries its validator, and the version of its stored file that readFile answers'
    ] = async (assert) => {
      let { url, reader } = await readWorkspace();
      let card = `${url}${READ_WORKSPACE.card}`;
      let outcome = await reads.readCard(reader, card);
      assert.ok(!isRealmRefusal(outcome), JSON.stringify(outcome));
      let { document, etag } = outcome as CardDocument;
      assert.ok(
        typeof etag === 'string' && etag.length > 0,
        `a validator: ${etag}`,
      );
      let version = (document.data as { meta?: { version?: unknown } } | null)
        ?.meta?.version;
      let file = await harness
        .access()
        .readFile({ url: `${card}.json` }, reader);
      assert.ok(!isRealmRefusal(file), JSON.stringify(file));
      assert.strictEqual(
        version,
        (file as SourceFile).version,
        "the document's version is the stored file's",
      );
    };
    tests['readCard: a card the workspace does not hold is not found'] = async (
      assert,
    ) => {
      let { url, reader } = await readWorkspace();
      await refusedAs(
        assert,
        reads.readCard(reader, `${url}no-such-card`),
        'not-found',
      );
    };
  }
  if (served.has('readFile')) {
    tests[
      'readFile: a file the caller may read is its text, with its media type and version'
    ] = async (assert) => {
      let { url, reader } = await readWorkspace();
      let file = fileIn(url);
      let outcome = await reads.readFile(reader, file);
      assert.ok(!isRealmRefusal(outcome), JSON.stringify(outcome));
      let read = outcome as SourceFile;
      assert.strictEqual(read.url, file);
      assert.strictEqual(read.content, READ_WORKSPACE.fileContent);
      assert.strictEqual(read.encoding, undefined);
      assert.ok(read.contentType.startsWith('text/markdown'), read.contentType);
      assert.ok(
        typeof read.version === 'string' && read.version !== '',
        `version: ${read.version}`,
      );
    };
    tests[
      'readFile: a name with no extension is read as the file it resolves to'
    ] = async (assert) => {
      let { url, reader } = await readWorkspace();
      let outcome = await reads.readFile(
        reader,
        `${url}${READ_WORKSPACE.card}`,
      );
      assert.ok(!isRealmRefusal(outcome), JSON.stringify(outcome));
      let read = outcome as SourceFile;
      assert.strictEqual(read.url, `${url}${READ_WORKSPACE.card}.json`);
      let { data } = JSON.parse(read.content) as {
        data: { attributes: Record<string, unknown> };
      };
      assert.strictEqual(data.attributes.firstName, READ_WORKSPACE.firstName);
    };
    tests[
      "readFile: a file longer than maxBytes is its first bytes, truncated, with the whole file's version"
    ] = async (assert) => {
      let { url, reader } = await readWorkspace();
      let file = fileIn(url);
      let whole = await harness.access().readFile({ url: file }, reader);
      let outcome = await harness
        .access()
        .readFile({ url: file, maxBytes: 3 }, reader);
      assert.ok(!isRealmRefusal(outcome), JSON.stringify(outcome));
      let read = outcome as SourceFile;
      assert.strictEqual(read.url, file);
      assert.strictEqual(read.content, READ_WORKSPACE.fileContent.slice(0, 3));
      assert.strictEqual(read.truncated, true);
      assert.ok(
        read.version === undefined ||
          read.version === (whole as SourceFile).version,
        `a version, where given, is the whole file's: ${read.version}`,
      );
      assert.ok(
        read.size === undefined ||
          read.size === Buffer.byteLength(READ_WORKSPACE.fileContent),
        `size, where known, is the whole file's: ${read.size}`,
      );
    };
    tests[
      'readFile: a read from offset is the page there, truncated only where the file goes on'
    ] = async (assert) => {
      let { url, reader } = await readWorkspace();
      let file = fileIn(url);
      let middle = await harness
        .access()
        .readFile({ url: file, offset: 2, maxBytes: 3 }, reader);
      assert.ok(!isRealmRefusal(middle), JSON.stringify(middle));
      assert.strictEqual(
        (middle as SourceFile).content,
        READ_WORKSPACE.fileContent.slice(2, 5),
      );
      assert.strictEqual((middle as SourceFile).truncated, true);
      let last = await harness
        .access()
        .readFile({ url: file, offset: 5, maxBytes: 100 }, reader);
      assert.ok(!isRealmRefusal(last), JSON.stringify(last));
      assert.strictEqual(
        (last as SourceFile).content,
        READ_WORKSPACE.fileContent.slice(5),
      );
      assert.strictEqual((last as SourceFile).truncated, undefined);
      assert.ok((last as SourceFile).version !== undefined);
    };
    tests['readFile: a file within maxBytes is read whole'] = async (
      assert,
    ) => {
      let { url, reader } = await readWorkspace();
      let outcome = await harness.access().readFile(
        {
          url: fileIn(url),
          maxBytes: Buffer.byteLength(READ_WORKSPACE.fileContent),
        },
        reader,
      );
      assert.ok(!isRealmRefusal(outcome), JSON.stringify(outcome));
      let read = outcome as SourceFile;
      assert.strictEqual(read.content, READ_WORKSPACE.fileContent);
      assert.strictEqual(read.truncated, undefined);
      assert.ok(typeof read.version === 'string' && read.version !== '');
    };
    tests[
      'readFile: a maxBytes that is not a positive whole number is invalid input'
    ] = async (assert) => {
      let { url, reader } = await readWorkspace();
      for (let maxBytes of [0, -1, 1.5]) {
        await refusedAs(
          assert,
          harness.access().readFile({ url: fileIn(url), maxBytes }, reader),
          'invalid-input',
        );
      }
      for (let offset of [-1, 1.5]) {
        await refusedAs(
          assert,
          harness.access().readFile({ url: fileIn(url), offset }, reader),
          'invalid-input',
        );
      }
    };
    tests['readFile: a file the workspace does not hold is not found'] = async (
      assert,
    ) => {
      let { url, reader } = await readWorkspace();
      await refusedAs(
        assert,
        reads.readFile(reader, `${url}no-such-file.md`),
        'not-found',
      );
    };
  }
  if (served.has('listDirectory')) {
    tests[
      'listDirectory: a directory the caller may read lists its entries, a directory by a trailing slash'
    ] = async (assert) => {
      let { url, reader } = await readWorkspace();
      let entries = async (directory: string) => {
        let outcome = await reads.listDirectory(reader, directory);
        assert.ok(!isRealmRefusal(outcome), JSON.stringify(outcome));
        let { data } = outcome as {
          data: { id: string; relationships: Record<string, unknown> };
        };
        assert.strictEqual(data.id, directory);
        return Object.keys(data.relationships);
      };
      let root = await entries(url);
      for (let entry of [
        `${READ_WORKSPACE.card}.json`,
        `${READ_WORKSPACE.directory}/`,
      ]) {
        assert.ok(root.includes(entry), `the workspace lists ${entry}`);
      }
      assert.deepEqual(await entries(`${url}${READ_WORKSPACE.directory}/`), [
        READ_WORKSPACE.file,
      ]);
    };
    tests[
      'listDirectory: a page of a directory answers its total, without the names left out, and without dates when asked'
    ] = async (assert) => {
      let { url, reader } = await readWorkspace();
      let listed = async (input: Omit<ListDirectoryInput, 'url'>) => {
        let outcome = await harness
          .access()
          .listDirectory({ url, ...input }, reader);
        assert.ok(!isRealmRefusal(outcome), JSON.stringify(outcome));
        let { data, meta } = outcome as {
          data: { relationships: Record<string, { meta?: object }> };
          meta?: { total?: number };
        };
        return { relationships: data.relationships, total: meta?.total };
      };
      let whole = await listed({});
      assert.strictEqual(
        whole.total,
        undefined,
        'an unpaged listing has no total',
      );
      let names = Object.keys(whole.relationships);
      assert.ok(
        names.length >= 2,
        'the workspace root holds at least two entries',
      );
      let pages = [];
      for (let number of [0, 1]) {
        let page = await listed({ page: { number, size: 1 } });
        assert.strictEqual(page.total, names.length);
        pages.push(...Object.keys(page.relationships));
      }
      assert.deepEqual(pages, names.slice(0, 2), 'each page is the next slice');
      let without = await listed({
        page: { number: 0, size: names.length },
        omitNames: [READ_WORKSPACE.directory],
        omitDates: true,
      });
      assert.strictEqual(without.total, names.length - 1);
      assert.deepEqual(
        Object.keys(without.relationships),
        names.filter((name) => name !== `${READ_WORKSPACE.directory}/`),
      );
      for (let [name, entry] of Object.entries(without.relationships)) {
        assert.ok(
          !(entry.meta && 'lastModified' in entry.meta),
          `${name} carries no date`,
        );
      }
    };
    tests[
      'listDirectory: a directory the workspace does not hold is not found'
    ] = async (assert) => {
      let { url, reader } = await readWorkspace();
      await refusedAs(
        assert,
        reads.listDirectory(reader, `${url}no-such-directory/`),
        'not-found',
      );
    };
  }
  // A capability check, where the implementation serves it. What the policy
  // decides is the route's to test; these hold whatever a workspace's policy
  // says: the shape of the answer, the request rejected whole, and a caller
  // the workspace lets only read told no about a write.
  if (served.has('checkCapabilities')) {
    let check = (
      caller: C,
      input: Omit<CheckCapabilitiesInput, 'realm'>,
      realm: string,
    ) => harness.access().checkCapabilities({ realm, ...input }, caller);
    tests['checkCapabilities: no questions are answered with no answers'] =
      async (assert) => {
        let { url, reader } = await readWorkspace();
        assert.deepEqual(await check(reader, { checks: [] }, url), {
          checks: [],
        });
      };
    tests[
      'checkCapabilities: a call that asks nothing is answered with no answers'
    ] = async (assert) => {
      let { url, reader } = await readWorkspace();
      assert.deepEqual(await check(reader, {}, url), { checks: [] });
    };
    tests[
      'checkCapabilities: a connection that may only read is told no about a write its user may make'
    ] = async (assert) => {
      let { url, readOnlyWriter } = await readWorkspace();
      let target = `${url}${READ_WORKSPACE.card}`;
      let outcome = await check(
        readOnlyWriter,
        {
          checks: [
            { target, operation: 'read' },
            { target, operation: 'update' },
          ],
        },
        url,
      );
      assert.ok(!isRealmRefusal(outcome), JSON.stringify(outcome));
      assert.deepEqual(
        (outcome as Capabilities).checks.map(({ operation, allowed }) => ({
          operation,
          allowed,
        })),
        [
          { operation: 'read', allowed: true },
          { operation: 'update', allowed: false },
        ],
      );
    };
    tests['checkCapabilities: a malformed pair is invalid input'] = async (
      assert,
    ) => {
      let { url, reader } = await readWorkspace();
      await refusedAs(
        assert,
        check(
          reader,
          {
            checks: [{ target: `${url}${READ_WORKSPACE.card}`, operation: '' }],
          },
          url,
        ),
        'invalid-input',
      );
    };
    tests['checkCapabilities: more than 100 questions are invalid input'] =
      async (assert) => {
        let { url, reader } = await readWorkspace();
        let pair = {
          target: `${url}${READ_WORKSPACE.card}`,
          operation: 'read',
        };
        await refusedAs(
          assert,
          check(
            reader,
            { checks: Array.from({ length: 101 }, () => pair) },
            url,
          ),
          'invalid-input',
        );
      };
    tests[
      "checkCapabilities: a workspace this server doesn't hold is not found"
    ] = async (assert) => {
      let { reader } = await readWorkspace();
      await refusedAs(
        assert,
        check(reader, { checks: [] }, `${unique()}nowhere/`),
        'not-found',
      );
    };
    tests[
      'checkCapabilities: a caller who may not read the workspace is refused'
    ] = async (assert) => {
      let { url, stranger } = await readWorkspace();
      await refusedAs(
        assert,
        check(stranger, { checks: [] }, url),
        'forbidden',
      );
    };
    tests[
      'checkCapabilities: a caller the workspace lets only read may read its card and not update it'
    ] = async (assert) => {
      let { url, reader } = await readWorkspace();
      let target = `${url}${READ_WORKSPACE.card}`;
      let outcome = await check(
        reader,
        {
          checks: [
            { target, operation: 'read' },
            { target, operation: 'update' },
          ],
        },
        url,
      );
      assert.ok(!isRealmRefusal(outcome), JSON.stringify(outcome));
      let answers = (outcome as Capabilities).checks;
      assert.deepEqual(
        answers.map(({ operation, target, allowed }) => ({
          operation,
          target,
          allowed,
        })),
        [
          { operation: 'read', target, allowed: true },
          { operation: 'update', target, allowed: false },
        ],
        'one answer per pair, in the order asked',
      );
    };
  }

  // Making a workspace, where the implementation serves it. The connection
  // must be able to write, and the input must name a workspace the route
  // could make; a workspace made is on the caller's list, and a second call
  // for its endpoint is refused as existing, so a retry whose first attempt
  // landed makes no second workspace.
  if (served.has('createWorkspace')) {
    let create = (caller: C, input: Record<string, unknown>) =>
      harness
        .access()
        .createWorkspace(input as unknown as CreateWorkspaceInput, caller);
    tests['createWorkspace: a connection that may only read is refused'] =
      async (assert) => {
        let caller = await harness.userWith([], { readOnly: true });
        await refusedAs(
          assert,
          create(caller, { endpoint: 'notes', name: 'Notes' }),
          'ceiling-exceeded',
        );
      };
    tests['createWorkspace: an endpoint a URL cannot hold is invalid input'] =
      async (assert) => {
        let caller = await harness.userWith([]);
        await refusedAs(
          assert,
          create(caller, { endpoint: 'Not An Endpoint!', name: 'Notes' }),
          'invalid-input',
        );
      };
    tests['createWorkspace: a call that names no name is invalid input'] =
      async (assert) => {
        let caller = await harness.userWith([]);
        await refusedAs(
          assert,
          create(caller, { endpoint: 'notes' }),
          'invalid-input',
        );
      };
    if (harness.createsWorkspaces) {
      tests[
        'createWorkspace: makes a workspace on the caller’s list, and a retry is refused as existing'
      ] = async (assert) => {
        let caller = await harness.userWith([]);
        let endpoint = `w${Math.random().toString(36).slice(2, 10)}`;
        let made = await create(caller, { endpoint, name: 'Notes' });
        if (isRealmRefusal(made)) {
          throw new Error(`refused: ${made.refused}: ${made.message}`);
        }
        let resource = made.data as {
          type: string;
          id: string;
          attributes: Record<string, unknown>;
        };
        assert.strictEqual(resource.type, 'realm');
        assert.ok(
          resource.id.endsWith(`/${endpoint}/`),
          `${resource.id} is at the endpoint`,
        );
        assert.strictEqual(resource.attributes.name, 'Notes');
        assert.deepEqual(await listed(caller), [
          { url: resource.id, archived: false, permission: 'write' },
        ]);
        await refusedAs(
          assert,
          create(caller, { endpoint, name: 'Notes' }),
          'already-exists',
        );
        assert.deepEqual(
          (await listed(caller)).map(({ url }) => url),
          [resource.id],
          'the retry makes no second workspace',
        );
      };
    }
  }

  // A lint, where the implementation serves it. What the rules find is the
  // lint's to test; these hold the shape of the answer, an empty source
  // refused, and who may lint in a workspace. The source is one autofix
  // leaves as it is, so every implementation answers it unchanged.
  if (served.has('lint')) {
    let lintOf = (caller: C, realm: string, source: string) =>
      harness.access().lint({ realm, filename: 'answer.ts', source }, caller);
    let clean = 'export const answer = 42;\n';
    tests[
      'lint: a reader gets the report, with the source as autofix left it'
    ] = async (assert) => {
      let { url, reader } = await readWorkspace();
      let outcome = await lintOf(reader, url, clean);
      assert.ok(!isRealmRefusal(outcome), JSON.stringify(outcome));
      let report = outcome as LintReport;
      assert.strictEqual(report.output, clean);
      assert.strictEqual(report.fixed, false);
      assert.ok(Array.isArray(report.messages), 'its findings are a list');
    };
    tests['lint: an empty source is invalid input'] = async (assert) => {
      let { url, reader } = await readWorkspace();
      await refusedAs(assert, lintOf(reader, url, '  \n'), 'invalid-input');
    };
    tests["lint: a workspace this server doesn't hold is not found"] = async (
      assert,
    ) => {
      let { reader } = await readWorkspace();
      await refusedAs(
        assert,
        lintOf(reader, `${unique()}nowhere/`, clean),
        'not-found',
      );
    };
    tests['lint: a caller who may not read the workspace is refused'] = async (
      assert,
    ) => {
      let { url, stranger } = await readWorkspace();
      await refusedAs(assert, lintOf(stranger, url, clean), 'forbidden');
    };
  }

  // The module check, where the implementation serves it. The connector's
  // callers are all OAuth callers, and a module check runs code the caller
  // chose under the user's permissions, which only a tab token could hold to
  // the grant (ADR 021 §1.5): until the route has a tab-token path, a module
  // in a workspace the caller reads is refused for the render.
  if (served.has('prerenderModule')) {
    let check = (caller: C, url: string) =>
      harness.access().prerenderModule({ url }, caller);
    tests['prerenderModule: a URL that is not one is invalid input'] = async (
      assert,
    ) => {
      let { reader } = await readWorkspace();
      await refusedAs(assert, check(reader, 'not a url'), 'invalid-input');
    };
    tests['prerenderModule: a URL no workspace here holds is not found'] =
      async (assert) => {
        let { reader } = await readWorkspace();
        await refusedAs(
          assert,
          check(reader, `${unique()}nowhere/person.gts`),
          'not-found',
        );
      };
    tests[
      'prerenderModule: a module in a workspace the caller reads is refused render-credential-unavailable'
    ] = async (assert) => {
      let { url, reader } = await readWorkspace();
      await refusedAs(
        assert,
        check(reader, `${url}person.gts`),
        'render-credential-unavailable',
      );
    };
  }

  // A capture of the read workspace's card, where the implementation serves
  // it: each way it is refused before anything is drawn. Drawing it needs a
  // renderer, which the implementation's own tests bring.
  if (served.has('capture')) {
    let captureOf = (
      caller: C,
      realm: string,
      attributes: Partial<CaptureInput> = {},
    ) =>
      harness.access().capture(
        {
          realm,
          cardId: `${realm}${READ_WORKSPACE.card}`,
          format: 'isolated',
          ...attributes,
        },
        caller,
      );
    tests['capture: a realm that is not a URL is invalid input'] = async (
      assert,
    ) => {
      let { reader } = await readWorkspace();
      await refusedAs(
        assert,
        captureOf(reader, 'not a url', { cardId: 'not a url either' }),
        'invalid-input',
      );
    };
    tests['capture: a realm no workspace here holds is not found'] = async (
      assert,
    ) => {
      let { reader } = await readWorkspace();
      await refusedAs(
        assert,
        captureOf(reader, `${unique()}nowhere/`),
        'not-found',
      );
    };
    tests['capture: a caller who may not read the workspace is refused'] =
      async (assert) => {
        let { url, stranger } = await readWorkspace();
        await refusedAs(assert, captureOf(stranger, url), 'forbidden');
      };
    tests['capture: a call naming neither a card nor a file is invalid input'] =
      async (assert) => {
        let { url, reader } = await readWorkspace();
        await refusedAs(
          assert,
          captureOf(reader, url, { cardId: undefined }),
          'invalid-input',
        );
      };

    // A call that names no realm is about the workspace that holds the card
    // or file it names, and is refused as a call naming that workspace is.
    let captureAlone = (caller: C, attributes: Partial<CaptureInput>) =>
      harness.access().capture({ format: 'isolated', ...attributes }, caller);
    tests[
      'capture: a card named alone by a value that is not a URL is invalid input'
    ] = async (assert) => {
      let { reader } = await readWorkspace();
      await refusedAs(
        assert,
        captureAlone(reader, { cardId: 'not a url' }),
        'invalid-input',
      );
    };
    tests[
      'capture: a card named alone that no workspace here holds is not found'
    ] = async (assert) => {
      let { reader } = await readWorkspace();
      await refusedAs(
        assert,
        captureAlone(reader, {
          cardId: `${unique()}nowhere/${READ_WORKSPACE.card}`,
        }),
        'not-found',
      );
    };
    tests[
      'capture: a card named alone, in a workspace the caller may not read, is refused'
    ] = async (assert) => {
      let { url, stranger } = await readWorkspace();
      await refusedAs(
        assert,
        captureAlone(stranger, { cardId: `${url}${READ_WORKSPACE.card}` }),
        'forbidden',
      );
    };
    tests[
      'capture: a file named alone, in a workspace the caller may not read, is refused'
    ] = async (assert) => {
      let { url, stranger } = await readWorkspace();
      await refusedAs(
        assert,
        captureAlone(stranger, {
          fileURL: `${url}${READ_WORKSPACE.directory}/${READ_WORKSPACE.file}`,
        }),
        'forbidden',
      );
    };
    tests[
      'capture: a call naming no realm and neither a card nor a file is invalid input'
    ] = async (assert) => {
      let { reader } = await readWorkspace();
      await refusedAs(assert, captureAlone(reader, {}), 'invalid-input');
    };
  }

  // A type's definition, where the implementation serves it. The module is
  // named by its absolute URL, so a name that is no URL is invalid and one no
  // workspace here holds is not found, before any permission is asked.
  if (served.has('readDefinition')) {
    let readType = (caller: C, module: string, name: string) =>
      harness.access().readDefinition({ module, name }, caller);
    tests['readDefinition: a module that is not a URL is invalid input'] =
      async (assert) => {
        let { reader } = await readWorkspace();
        await refusedAs(
          assert,
          readType(reader, READ_WORKSPACE.typeModule, READ_WORKSPACE.typeName),
          'invalid-input',
        );
      };
    tests['readDefinition: a module no workspace here holds is not found'] =
      async (assert) => {
        let { reader } = await readWorkspace();
        await refusedAs(
          assert,
          readType(
            reader,
            `${unique()}nowhere/${READ_WORKSPACE.typeModule}`,
            READ_WORKSPACE.typeName,
          ),
          'not-found',
        );
      };
    tests[
      'readDefinition: a caller who may not read the workspace is refused'
    ] = async (assert) => {
      let { url, stranger } = await readWorkspace();
      await refusedAs(
        assert,
        readType(
          stranger,
          `${url}${READ_WORKSPACE.typeModule}`,
          READ_WORKSPACE.typeName,
        ),
        'forbidden',
      );
    };
    tests[
      "readDefinition: a type the caller may read is its definition, with the fields the workspace's card sets"
    ] = async (assert) => {
      let { url, reader } = await readWorkspace();
      let module = `${url}${READ_WORKSPACE.typeModule}`;
      let outcome = await readType(reader, module, READ_WORKSPACE.typeName);
      assert.ok(!isRealmRefusal(outcome), JSON.stringify(outcome));
      let { data } = outcome as {
        data: {
          type: string;
          attributes: {
            module: string;
            name: string;
            kind: string;
            fields: { name: string }[];
          };
        };
      };
      assert.strictEqual(data.type, 'definition');
      assert.strictEqual(data.attributes.module, module);
      assert.strictEqual(data.attributes.name, READ_WORKSPACE.typeName);
      assert.strictEqual(data.attributes.kind, 'card-def');
      assert.ok(
        data.attributes.fields.some(({ name }) => name === 'firstName'),
        'the definition has the field the card sets',
      );
    };
    tests['readDefinition: a name the module does not export is not found'] =
      async (assert) => {
        let { url, reader } = await readWorkspace();
        await refusedAs(
          assert,
          readType(reader, `${url}${READ_WORKSPACE.typeModule}`, 'NoSuchType'),
          'not-found',
        );
      };
  }

  // A file write, where the implementation serves it. The write's own
  // refusals (a size over the limit, a policy's) are the route's to test;
  // these hold for whatever a workspace stores: a write creates or replaces
  // the file, a read of it returns what was written at the version the write
  // answered, and each way a write is refused. Every write goes to a path of
  // its own, under a directory no read case lists, with a writeId of its own.
  let writeIdOf = () => `w-${Math.random().toString(36).slice(2, 10)}`;
  let writes = {
    writeSource: (caller: C, url: string) =>
      harness
        .access()
        .writeSource(
          { url, content: `written ${unique()}\n`, writeId: writeIdOf() },
          caller,
        ),
    writeBinary: (caller: C, url: string) =>
      harness.access().writeBinary(
        {
          url,
          contentType: 'application/octet-stream',
          bytes: new Uint8Array([0xff, 0xfe, 0x00, 0x01]),
          writeId: writeIdOf(),
        },
        caller,
      ),
  };
  let writer = async () => {
    let workspace = await readWorkspace();
    if (!workspace.writer) {
      throw new Error('a harness that serves writes supplies a writer');
    }
    return { ...workspace, writer: workspace.writer };
  };
  let writtenIn = (url: string, name: string) =>
    `${url}written-${Math.random().toString(36).slice(2, 10)}/${name}`;
  for (let call of ['writeSource', 'writeBinary'] as const) {
    if (!served.has(call)) {
      continue;
    }
    let write = writes[call];
    let name = call === 'writeSource' ? 'note.md' : 'blob.bin';
    tests[`${call}: a URL that is not one is invalid input`] = async (
      assert,
    ) => {
      let { writer: caller } = await writer();
      await refusedAs(assert, write(caller, 'not a url'), 'invalid-input');
    };
    tests[`${call}: a URL no workspace here holds is not found`] = async (
      assert,
    ) => {
      let { writer: caller } = await writer();
      await refusedAs(
        assert,
        write(caller, `${unique()}nowhere/${name}`),
        'not-found',
      );
    };
    tests[
      `${call}: a connection that may only read is refused at its ceiling`
    ] = async (assert) => {
      let { url, readOnlyWriter } = await writer();
      await refusedAs(
        assert,
        write(readOnlyWriter, writtenIn(url, name)),
        'ceiling-exceeded',
      );
    };
    tests[`${call}: a caller who may only read the workspace is refused`] =
      async (assert) => {
        let { url, reader } = await writer();
        await refusedAs(
          assert,
          write(reader, writtenIn(url, name)),
          'forbidden',
        );
      };
    tests[`${call}: a caller who may not read the workspace is refused`] =
      async (assert) => {
        let { url, stranger } = await writer();
        await refusedAs(
          assert,
          write(stranger, writtenIn(url, name)),
          'forbidden',
        );
      };
  }
  if (served.has('writeSource') && served.has('readFile')) {
    tests[
      'writeSource: a file the caller may write is created, and a read returns what was written at the version the write answered'
    ] = async (assert) => {
      let { url, writer: caller } = await writer();
      let target = writtenIn(url, 'note.md');
      let content = `# Written ${unique()}\n`;
      let written = await harness
        .access()
        .writeSource({ url: target, content, writeId: writeIdOf() }, caller);
      assert.ok(!isRealmRefusal(written), JSON.stringify(written));
      let { url: at, version } = written as { url: string; version?: string };
      assert.strictEqual(at, target, 'the write answers the file it wrote');
      assert.ok(version, 'the write answers the version it wrote');
      let read = await harness.access().readFile({ url: target }, caller);
      assert.ok(!isRealmRefusal(read), JSON.stringify(read));
      let file = read as SourceFile;
      assert.strictEqual(file.content, content);
      assert.strictEqual(file.version, version);
    };
    tests['writeSource: a write over a file replaces what it holds'] = async (
      assert,
    ) => {
      let { url, writer: caller } = await writer();
      let target = writtenIn(url, 'note.md');
      for (let content of ['first\n', 'second\n']) {
        let written = await harness
          .access()
          .writeSource({ url: target, content, writeId: writeIdOf() }, caller);
        assert.ok(!isRealmRefusal(written), JSON.stringify(written));
      }
      let read = await harness.access().readFile({ url: target }, caller);
      assert.strictEqual((read as SourceFile).content, 'second\n');
    };
  }
  if (served.has('writeBinary') && served.has('readFile')) {
    tests[
      'writeBinary: bytes that are no text are stored as sent, and a read returns them at the version the write answered'
    ] = async (assert) => {
      let { url, writer: caller } = await writer();
      let target = writtenIn(url, 'blob.bin');
      let bytes = new Uint8Array([0xff, 0xfe, 0x00, 0x01, 0x80]);
      let written = await harness.access().writeBinary(
        {
          url: target,
          contentType: 'application/octet-stream',
          bytes,
          writeId: writeIdOf(),
        },
        caller,
      );
      assert.ok(!isRealmRefusal(written), JSON.stringify(written));
      let { url: at, version } = written as { url: string; version?: string };
      assert.strictEqual(at, target, 'the write answers the file it wrote');
      assert.ok(version, 'the write answers the version it wrote');
      let read = await harness.access().readFile({ url: target }, caller);
      assert.ok(!isRealmRefusal(read), JSON.stringify(read));
      let file = read as SourceFile;
      assert.strictEqual(file.encoding, 'base64');
      assert.strictEqual(file.content, Buffer.from(bytes).toString('base64'));
      assert.strictEqual(file.version, version);
    };
    // A body to open, in two chunks, that counts how often it is opened; or
    // one refused at opening or after its first chunk.
    let opening = (
      chunks: Uint8Array[],
      refusal?: { at: 'open' | 'read'; refused: RealmRefusal },
    ) => {
      let opened = { count: 0 };
      let open = async () => {
        opened.count++;
        if (refusal?.at === 'open') {
          return refusal.refused;
        }
        let sent = 0;
        return new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent > 0 && refusal?.at === 'read') {
              controller.error(new BodyRefused(refusal.refused));
            } else if (sent < chunks.length) {
              controller.enqueue(chunks[sent++]);
            } else {
              controller.close();
            }
          },
        });
      };
      return { opened, open };
    };
    let binaryFrom = (
      caller: C,
      url: string,
      open: () => Promise<Outcome<ReadableStream<Uint8Array>>>,
    ) =>
      harness.access().writeBinary(
        {
          url,
          contentType: 'application/octet-stream',
          open,
          writeId: writeIdOf(),
        },
        caller,
      );
    tests['writeBinary: a body opened for the write is stored as it was read'] =
      async (assert) => {
        let { url, writer: caller } = await writer();
        let target = writtenIn(url, 'blob.bin');
        let { opened, open } = opening([
          new Uint8Array([0xff, 0x00]),
          new Uint8Array([0x01, 0x80]),
        ]);
        let written = await binaryFrom(caller, target, open);
        assert.ok(!isRealmRefusal(written), JSON.stringify(written));
        assert.strictEqual(opened.count, 1);
        let read = await harness.access().readFile({ url: target }, caller);
        assert.ok(!isRealmRefusal(read), JSON.stringify(read));
        assert.strictEqual(
          (read as SourceFile).content,
          Buffer.from([0xff, 0x00, 0x01, 0x80]).toString('base64'),
        );
      };
    tests[
      'writeBinary: a caller who may not write the file never opens its body'
    ] = async (assert) => {
      let { url, reader, stranger, readOnlyWriter } = await writer();
      for (let [caller, code] of [
        [readOnlyWriter, 'ceiling-exceeded'],
        [reader, 'forbidden'],
        [stranger, 'forbidden'],
      ] as const) {
        let { opened, open } = opening([new Uint8Array([1])]);
        await refusedAs(
          assert,
          binaryFrom(caller, writtenIn(url, 'blob.bin'), open),
          code,
        );
        assert.strictEqual(opened.count, 0, `${code}: the body was not opened`);
      }
    };
    tests[
      'writeBinary: a body refused at opening or partway through is the answer, and nothing is stored'
    ] = async (assert) => {
      let { url, writer: caller } = await writer();
      for (let at of ['open', 'read'] as const) {
        let target = writtenIn(url, 'blob.bin');
        let refused: RealmRefusal = {
          refused: at === 'open' ? 'invalid-input' : 'unavailable',
          message: `the body was refused at ${at}`,
          next: 'Nothing was written.',
        };
        let { open } = opening([new Uint8Array([1]), new Uint8Array([2])], {
          at,
          refused,
        });
        let answered = await binaryFrom(caller, target, open);
        assert.deepEqual(answered, refused, `refused at ${at}`);
        await refusedAs(
          assert,
          harness.access().readFile({ url: target }, caller),
          'not-found',
        );
      }
    };
  }

  // A removal, where the implementation serves it: each way a removal is
  // refused, a removal at a stale version that removes nothing, and a
  // removal of what a write made, after which a read finds nothing. Every
  // removal names a path of its own, under a directory no read case lists.
  let removals = {
    deleteCard: (caller: C, url: string, ifMatch?: string) =>
      harness
        .access()
        .deleteCard(
          { url, writeId: writeIdOf(), ...(ifMatch ? { ifMatch } : {}) },
          caller,
        ),
    deleteFile: (caller: C, url: string, ifMatch?: string) =>
      harness
        .access()
        .deleteFile(
          { url, writeId: writeIdOf(), ...(ifMatch ? { ifMatch } : {}) },
          caller,
        ),
  };
  for (let call of ['deleteCard', 'deleteFile'] as const) {
    if (!served.has(call)) {
      continue;
    }
    let remove = removals[call];
    let name = call === 'deleteCard' ? 'card' : 'note.md';
    tests[`${call}: a URL that is not one is invalid input`] = async (
      assert,
    ) => {
      let { writer: caller } = await writer();
      await refusedAs(assert, remove(caller, 'not a url'), 'invalid-input');
    };
    tests[`${call}: a URL no workspace here holds is not found`] = async (
      assert,
    ) => {
      let { writer: caller } = await writer();
      await refusedAs(
        assert,
        remove(caller, `${unique()}nowhere/${name}`),
        'not-found',
      );
    };
    tests[
      `${call}: a connection that may only read is refused at its ceiling`
    ] = async (assert) => {
      let { url, readOnlyWriter } = await writer();
      await refusedAs(
        assert,
        remove(readOnlyWriter, writtenIn(url, name)),
        'ceiling-exceeded',
      );
    };
    tests[`${call}: a caller who may only read the workspace is refused`] =
      async (assert) => {
        let { url, reader } = await writer();
        await refusedAs(
          assert,
          remove(reader, writtenIn(url, name)),
          'forbidden',
        );
      };
    tests[`${call}: a caller who may not read the workspace is refused`] =
      async (assert) => {
        let { url, stranger } = await writer();
        await refusedAs(
          assert,
          remove(stranger, writtenIn(url, name)),
          'forbidden',
        );
      };
  }
  if (served.has('deleteFile') && served.has('writeSource')) {
    tests[
      'deleteFile: a file at a stale version is kept, and at its version is removed'
    ] = async (assert) => {
      let { url, writer: caller } = await writer();
      let target = writtenIn(url, 'note.md');
      let written = await harness
        .access()
        .writeSource(
          { url: target, content: `first ${unique()}\n`, writeId: writeIdOf() },
          caller,
        );
      assert.ok(!isRealmRefusal(written), JSON.stringify(written));
      let { version } = written as { version?: string };
      let stale = await harness.access().writeSource(
        {
          url: target,
          content: `second ${unique()}\n`,
          writeId: writeIdOf(),
        },
        caller,
      );
      assert.ok(!isRealmRefusal(stale), JSON.stringify(stale));
      await refusedAs(
        assert,
        removals.deleteFile(caller, target, version),
        'version-conflict',
      );
      let kept = await harness.access().readFile({ url: target }, caller);
      assert.ok(!isRealmRefusal(kept), 'a conflicting removal removes nothing');
      let removed = await removals.deleteFile(
        caller,
        target,
        (stale as { version?: string }).version,
      );
      assert.deepEqual(removed, { url: target }, 'answers the file it removed');
      await refusedAs(
        assert,
        harness.access().readFile({ url: target }, caller),
        'not-found',
      );
    };
  }
  if (served.has('deleteCard') && served.has('writeSource')) {
    // A card of the workspace's type, written for a removal case to remove.
    let writeCard = async (caller: C, url: string, card: string) =>
      await harness.access().writeSource(
        {
          url: `${card}.json`,
          content: JSON.stringify({
            data: {
              type: 'card',
              attributes: { firstName: 'Removed' },
              meta: {
                adoptsFrom: {
                  module: `${url}${READ_WORKSPACE.typeModule}`,
                  name: READ_WORKSPACE.typeName,
                },
              },
            },
          }),
          writeId: writeIdOf(),
        },
        caller,
      );
    tests[
      'deleteCard: a card at a stale validator is kept, and without one is removed'
    ] = async (assert) => {
      let { url, writer: caller } = await writer();
      let card = writtenIn(url, 'card');
      let written = await writeCard(caller, url, card);
      assert.ok(!isRealmRefusal(written), JSON.stringify(written));
      await refusedAs(
        assert,
        removals.deleteCard(caller, card, 'W/"stale"'),
        'version-conflict',
      );
      let kept = await harness
        .access()
        .readFile({ url: `${card}.json` }, caller);
      assert.ok(!isRealmRefusal(kept), 'a conflicting removal removes nothing');
      let removed = await removals.deleteCard(caller, card);
      assert.ok(!isRealmRefusal(removed), JSON.stringify(removed));
      await refusedAs(
        assert,
        harness.access().readFile({ url: `${card}.json` }, caller),
        'not-found',
      );
    };
    // A URL ending in `/` names a folder. The realm's fallbacks would
    // resolve `card/` to the `card.json` beside it, so the case writes that
    // file and finds it kept.
    for (let call of ['deleteCard', 'deleteFile'] as const) {
      if (!served.has(call)) {
        continue;
      }
      tests[
        `${call}: a folder's URL is invalid input, and the file beside it is kept`
      ] = async (assert) => {
        let { url, writer: caller } = await writer();
        let card = writtenIn(url, 'card');
        let written = await writeCard(caller, url, card);
        assert.ok(!isRealmRefusal(written), JSON.stringify(written));
        await refusedAs(
          assert,
          removals[call](caller, `${card}/`),
          'invalid-input',
        );
        let kept = await harness
          .access()
          .readFile({ url: `${card}.json` }, caller);
        assert.ok(!isRealmRefusal(kept), 'a folder removal removes nothing');
      };
    }
    if (served.has('deleteFile')) {
      tests[
        'deleteFile: a URL without an extension answers the file it resolved to'
      ] = async (assert) => {
        let { url, writer: caller } = await writer();
        let card = writtenIn(url, 'card');
        let written = await writeCard(caller, url, card);
        assert.ok(!isRealmRefusal(written), JSON.stringify(written));
        let removed = await removals.deleteFile(caller, card);
        assert.deepEqual(removed, { url: `${card}.json` });
        await refusedAs(
          assert,
          harness.access().readFile({ url: `${card}.json` }, caller),
          'not-found',
        );
      };
    }
    if (served.has('readCard')) {
      tests[
        'deleteCard: a card at the validator readCard answered is removed'
      ] = async (assert) => {
        let { url, writer: caller } = await writer();
        let card = writtenIn(url, 'card');
        let written = await writeCard(caller, url, card);
        assert.ok(!isRealmRefusal(written), JSON.stringify(written));
        let read = await harness.access().readCard({ url: card }, caller);
        assert.ok(!isRealmRefusal(read), JSON.stringify(read));
        let { etag } = read as CardDocument;
        assert.ok(etag, 'the read answers a validator');
        let removed = await removals.deleteCard(caller, card, etag);
        assert.ok(!isRealmRefusal(removed), JSON.stringify(removed));
        await refusedAs(
          assert,
          harness.access().readCard({ url: card }, caller),
          'not-found',
        );
      };
    }
  }

  // An atomic batch, where the implementation serves it: each file in the
  // batch added or replaced, all or nothing, and read back through
  // `readFile`. Every case writes a directory of its own.
  if (served.has('atomicWrite')) {
    let writeWorkspace = async () => {
      if (!harness.writeWorkspace || !served.has('readFile')) {
        throw new Error(
          'a harness that serves atomicWrite supplies writeWorkspace and serves readFile',
        );
      }
      return await harness.writeWorkspace();
    };
    let source = (content: string) => ({
      type: 'source',
      attributes: { content },
    });
    // A directory no other case writes.
    let batchDirectory = () => `batch-${unique().slice(-9, -1)}`;
    let stored = async (caller: C, url: string) => {
      let read = await harness.access().readFile({ url }, caller);
      return isRealmRefusal(read) ? read.refused : read.content;
    };
    tests['atomicWrite: adds each file and answers where it now is'] = async (
      assert,
    ) => {
      let { url, writer } = await writeWorkspace();
      let dir = batchDirectory();
      let outcome = await harness.access().atomicWrite(
        {
          realm: url,
          writeId: writeIdOf(),
          operations: [
            { op: 'add', href: `${dir}/one.md`, data: source('# One\n') },
            { op: 'add', href: `${dir}/two.md`, data: source('# Two\n') },
          ],
        },
        writer,
      );
      assert.ok(!isRealmRefusal(outcome), JSON.stringify(outcome));
      let results = (
        outcome as { 'atomic:results': { data: { id: string } }[] }
      )['atomic:results'];
      assert.deepEqual(
        results.map(({ data }) => data.id),
        [`${url}${dir}/one.md`, `${url}${dir}/two.md`],
      );
      assert.strictEqual(
        await stored(writer, `${url}${dir}/one.md`),
        '# One\n',
      );
      assert.strictEqual(
        await stored(writer, `${url}${dir}/two.md`),
        '# Two\n',
      );
    };
    tests[
      'atomicWrite: an add of a path that holds a file is refused already-exists, and nothing is written'
    ] = async (assert) => {
      let { url, writer } = await writeWorkspace();
      let dir = batchDirectory();
      let first = await harness.access().atomicWrite(
        {
          realm: url,
          writeId: writeIdOf(),
          operations: [
            { op: 'add', href: `${dir}/kept.md`, data: source('# Kept\n') },
          ],
        },
        writer,
      );
      assert.ok(!isRealmRefusal(first), JSON.stringify(first));
      await refusedAs(
        assert,
        harness.access().atomicWrite(
          {
            realm: url,
            writeId: writeIdOf(),
            operations: [
              { op: 'add', href: `${dir}/new.md`, data: source('# New\n') },
              { op: 'add', href: `${dir}/kept.md`, data: source('# Over\n') },
            ],
          },
          writer,
        ),
        'already-exists',
      );
      assert.strictEqual(
        await stored(writer, `${url}${dir}/kept.md`),
        '# Kept\n',
        'the stored file is as it was',
      );
      assert.strictEqual(
        await stored(writer, `${url}${dir}/new.md`),
        'not-found',
        'the rest of the batch was not written',
      );
    };
    tests[
      'atomicWrite: an add of what the path already holds changes nothing, and succeeds'
    ] = async (assert) => {
      let { url, writer } = await writeWorkspace();
      let dir = batchDirectory();
      let add = () =>
        harness.access().atomicWrite(
          {
            realm: url,
            writeId: writeIdOf(),
            operations: [
              { op: 'add', href: `${dir}/again.md`, data: source('# Again\n') },
            ],
          },
          writer,
        );
      let first = await add();
      assert.ok(!isRealmRefusal(first), JSON.stringify(first));
      let retried = await add();
      assert.ok(!isRealmRefusal(retried), JSON.stringify(retried));
      assert.deepEqual(
        (retried as { 'atomic:results': { data: { id: string } }[] })[
          'atomic:results'
        ].map(({ data }) => data.id),
        [`${url}${dir}/again.md`],
        'the retry answers where the file is',
      );
      assert.strictEqual(
        await stored(writer, `${url}${dir}/again.md`),
        '# Again\n',
      );
    };
    tests[
      'atomicWrite: an update replaces a stored file, and an update of a missing one is refused not-found'
    ] = async (assert) => {
      let { url, writer } = await writeWorkspace();
      let dir = batchDirectory();
      let added = await harness.access().atomicWrite(
        {
          realm: url,
          writeId: writeIdOf(),
          operations: [
            { op: 'add', href: `${dir}/page.md`, data: source('# Before\n') },
          ],
        },
        writer,
      );
      assert.ok(!isRealmRefusal(added), JSON.stringify(added));
      let updated = await harness.access().atomicWrite(
        {
          realm: url,
          writeId: writeIdOf(),
          operations: [
            {
              op: 'update',
              href: `${dir}/page.md`,
              data: source('# After\n'),
            },
          ],
        },
        writer,
      );
      assert.ok(!isRealmRefusal(updated), JSON.stringify(updated));
      assert.strictEqual(
        await stored(writer, `${url}${dir}/page.md`),
        '# After\n',
      );
      await refusedAs(
        assert,
        harness.access().atomicWrite(
          {
            realm: url,
            writeId: writeIdOf(),
            operations: [
              {
                op: 'update',
                href: `${dir}/missing.md`,
                data: source('# Nothing\n'),
              },
            ],
          },
          writer,
        ),
        'not-found',
      );
    };
    tests[
      'atomicWrite: a user who may only read is refused, and a connection that may only read is refused ceiling-exceeded'
    ] = async (assert) => {
      let { url, writer, reader, readOnlyWriter } = await writeWorkspace();
      let dir = batchDirectory();
      let batch = {
        realm: url,
        writeId: writeIdOf(),
        operations: [
          { op: 'add' as const, href: `${dir}/no.md`, data: source('# No\n') },
        ],
      };
      await refusedAs(
        assert,
        harness.access().atomicWrite(batch, reader),
        'forbidden',
      );
      await refusedAs(
        assert,
        harness.access().atomicWrite(batch, readOnlyWriter),
        'ceiling-exceeded',
      );
      assert.strictEqual(
        await stored(writer, `${url}${dir}/no.md`),
        'not-found',
        'nothing was written',
      );
    };
    tests["atomicWrite: a workspace this server doesn't hold is not found"] =
      async (assert) => {
        let { writer } = await writeWorkspace();
        await refusedAs(
          assert,
          harness.access().atomicWrite(
            {
              realm: `${unique()}nowhere/`,
              writeId: writeIdOf(),
              operations: [{ op: 'add', href: 'a.md', data: source('# A\n') }],
            },
            writer,
          ),
          'not-found',
        );
      };
  }

  // A batch of operations, where the implementation serves it. The batch's
  // own semantics (merges, local ids, policies, staging) are the route's to
  // test; these hold for whatever a workspace stores: a read batch answers
  // each entry's document, a write batch's create lands where it says and a
  // read batch then reads it, a read batch refuses an entry that writes, and
  // each way a batch is refused before it runs.
  if (served.has('runOperations')) {
    let batch = (
      caller: C,
      realm: string,
      mode: 'read' | 'write',
      ...operations: Record<string, unknown>[]
    ) =>
      harness.access().runOperations(
        {
          realm,
          mode,
          body: { 'boxel:operations': operations },
          writeId: writeIdOf(),
        },
        caller,
      );
    let readEntry = (href: string) => ({
      op: 'invoke',
      'boxel:name': 'read',
      href,
    });
    let createEntry = (
      url: string,
      creationPath: string,
      firstName: string,
    ) => ({
      op: 'invoke',
      'boxel:name': 'create',
      'boxel:creationPath': creationPath,
      data: {
        type: 'card',
        attributes: { firstName },
        meta: {
          adoptsFrom: {
            module: `${url}${READ_WORKSPACE.typeModule}`,
            name: READ_WORKSPACE.typeName,
          },
        },
      },
    });
    let firstNameIn = (results: OperationsResults, index: number) =>
      (
        results['atomic:results'][index] as {
          data?: { attributes?: { firstName?: unknown } };
        }
      ).data?.attributes?.firstName;
    tests[
      'runOperations: a read batch answers each entry’s document, with an id for the batch'
    ] = async (assert) => {
      let { url, reader } = await readWorkspace();
      let answer = await batch(
        reader,
        url,
        'read',
        readEntry(`${url}${READ_WORKSPACE.card}`),
      );
      assert.ok(!isRealmRefusal(answer), JSON.stringify(answer));
      let results = answer as OperationsResults;
      assert.strictEqual(results['atomic:results'].length, 1);
      assert.strictEqual(firstNameIn(results, 0), READ_WORKSPACE.firstName);
      assert.strictEqual(typeof results.writeId, 'string');
      assert.strictEqual(results.realm, url, 'names the workspace that ran it');
    };
    tests[
      'runOperations: a batch sent on a card’s URL runs in the workspace holding it, and names that workspace'
    ] = async (assert) => {
      let { url, reader } = await readWorkspace();
      let card = `${url}${READ_WORKSPACE.card}`;
      let answer = await batch(reader, card, 'read', readEntry(card));
      assert.ok(!isRealmRefusal(answer), JSON.stringify(answer));
      let results = answer as OperationsResults;
      assert.strictEqual(firstNameIn(results, 0), READ_WORKSPACE.firstName);
      assert.strictEqual(results.realm, url);
    };
    tests['runOperations: a realm that is not a URL is invalid input'] = async (
      assert,
    ) => {
      let { reader } = await readWorkspace();
      await refusedAs(
        assert,
        batch(reader, 'not a url', 'read'),
        'invalid-input',
      );
    };
    tests['runOperations: a realm no workspace here holds is not found'] =
      async (assert) => {
        let { reader } = await readWorkspace();
        await refusedAs(
          assert,
          batch(reader, `${unique()}nowhere/`, 'read'),
          'not-found',
        );
      };
    tests[
      'runOperations: a caller who may not read the workspace is refused a read batch'
    ] = async (assert) => {
      let { url, stranger } = await readWorkspace();
      await refusedAs(
        assert,
        batch(stranger, url, 'read', readEntry(`${url}${READ_WORKSPACE.card}`)),
        'forbidden',
      );
    };
    tests[
      'runOperations: a connection that may only read is refused a write batch at its ceiling'
    ] = async (assert) => {
      let { url, readOnlyWriter } = await readWorkspace();
      await refusedAs(
        assert,
        batch(
          readOnlyWriter,
          url,
          'write',
          createEntry(url, writtenIn(url, 'person').slice(url.length), 'Van'),
        ),
        'ceiling-exceeded',
      );
    };
    tests[
      'runOperations: a caller who may only read the workspace is refused a write batch'
    ] = async (assert) => {
      let { url, reader } = await readWorkspace();
      await refusedAs(
        assert,
        batch(
          reader,
          url,
          'write',
          createEntry(url, writtenIn(url, 'person').slice(url.length), 'Van'),
        ),
        'forbidden',
      );
    };
    tests[
      'runOperations: a read batch refuses an entry that writes, and writes nothing'
    ] = async (assert) => {
      let { url, writer: caller } = await writer();
      let path = writtenIn(url, 'person').slice(url.length);
      await refusedAs(
        assert,
        batch(caller, url, 'read', createEntry(url, path, 'Van')),
        'invalid-input',
      );
      await refusedAs(
        assert,
        batch(caller, url, 'read', readEntry(`${url}${path}`)),
        'not-found',
      );
    };
    tests[
      'runOperations: a write batch’s create lands at its path, and a read batch then reads it'
    ] = async (assert) => {
      let { url, writer: caller } = await writer();
      let path = writtenIn(url, 'person').slice(url.length);
      let firstName = `Van ${Math.random().toString(36).slice(2, 8)}`;
      let written = await batch(
        caller,
        url,
        'write',
        createEntry(url, path, firstName),
      );
      assert.ok(!isRealmRefusal(written), JSON.stringify(written));
      let created = (written as OperationsResults)['atomic:results'][0] as {
        data?: { id?: unknown };
      };
      assert.strictEqual(created.data?.id, `${url}${path}`);
      assert.strictEqual(
        typeof (written as OperationsResults).writeId,
        'string',
      );
      let read = await batch(caller, url, 'read', readEntry(`${url}${path}`));
      assert.ok(!isRealmRefusal(read), JSON.stringify(read));
      assert.strictEqual(firstNameIn(read as OperationsResults, 0), firstName);
    };
    if (served.has('readCard')) {
      tests[
        'runOperations: a batch that enforces its base versions writes nothing when a card moved, and names it in stale with the version a read reports'
      ] = async (assert) => {
        let { url, writer: caller } = await writer();
        let path = writtenIn(url, 'person').slice(url.length);
        let card = `${url}${path}`;
        let created = await batch(
          caller,
          url,
          'write',
          createEntry(url, path, 'Van'),
        );
        assert.ok(!isRealmRefusal(created), JSON.stringify(created));
        let before = await harness.access().readCard({ url: card }, caller);
        assert.ok(!isRealmRefusal(before), JSON.stringify(before));
        let stored = (before as CardDocument).document.data as unknown as {
          meta: { adoptsFrom: unknown; version: string };
        };
        let refused = await harness.access().runOperations(
          {
            realm: url,
            mode: 'write',
            body: {
              'boxel:enforceBaseVersions': true,
              'boxel:operations': [
                {
                  op: 'invoke',
                  'boxel:name': 'update',
                  href: card,
                  data: {
                    type: 'card',
                    attributes: { firstName: 'Changed' },
                    meta: {
                      adoptsFrom: stored.meta.adoptsFrom,
                      baseVersion: 'a-version-the-card-never-had',
                    },
                  },
                },
              ],
            },
            writeId: writeIdOf(),
          },
          caller,
        );
        assert.ok(isRealmRefusal(refused), JSON.stringify(refused));
        assert.strictEqual(
          (refused as RealmRefusal).refused,
          'version-conflict',
        );
        assert.deepEqual((refused as RealmRefusal).stale, [
          { url: card, contentVersion: stored.meta.version },
        ]);
        let after = await batch(caller, url, 'read', readEntry(card));
        assert.strictEqual(
          firstNameIn(after as OperationsResults, 0),
          'Van',
          'nothing was written',
        );
      };
    }
  }
  return tests;
}
