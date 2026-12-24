// The contract suite (`src/realm-access-contract.ts`) run against an
// in-memory reference implementation of `RealmAccess`, which holds each
// user's workspace list and permissions in a map, and one workspace's files. This proves the suite
// itself, and is the one implementation the package can test without a realm
// server. The realm server runs the same suite against its in-process
// implementation.

import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { McpCaller } from '../src/types.ts';
import {
  BodyRefused,
  isRealmRefusal,
  realmAccessWith,
  type JsonApiDocument,
  type JsonApiResource,
  type Outcome,
  type RealmAccess,
  type DeleteInput,
  type DeleteFileResult,
  type RealmRefusal,
  type Workspace,
  type WriteResult,
} from '../src/realm-access.ts';
import {
  READ_WORKSPACE,
  realmAccessContract,
  type RealmAccessHarness,
  type WorkspaceSeed,
} from '../src/realm-access-contract.ts';

const BASE = 'https://memory.example/';

// What the reference implementation knows of a caller: the user, beside the
// scopes every caller carries.
interface MemoryCaller extends McpCaller {
  user: string;
}

interface Stored {
  url: string;
  archived: boolean;
  actions: Set<'read' | 'write'>;
}

// The workspaces whose files the reference holds, by URL: each file's path in
// the workspace, and what it holds, as text or as bytes.
type Files = Map<string, Map<string, string | Uint8Array>>;

// The reference implementation. It answers as the realm server's does: the
// list in order; a workspace only where the user may do something there,
// an archived one only where they may write it; each workspace's actions
// held to the ceiling the caller's scopes give; and a workspace the
// connection may do nothing in left out.
function memoryRealmAccess(
  store: Map<string, Stored[]>,
  files: Files,
): RealmAccess<MemoryCaller> {
  return realmAccessWith<MemoryCaller>({
    async readCard({ url }, caller) {
      let found = workspaceOf(store, files, url, caller);
      if ('refused' in found) {
        return found;
      }
      let stored = found.files.get(`${found.path}.json`);
      if (typeof stored !== 'string') {
        // A path that holds a file is answered with its metadata.
        let file = found.files.get(found.path);
        if (file !== undefined) {
          return {
            document: {
              data: {
                id: url,
                type: 'file-meta',
                attributes: {
                  name: found.path.split('/').pop(),
                  contentHash: createHash('md5').update(file).digest('hex'),
                },
              },
            },
            file: true,
          };
        }
        return { refused: 'not-found', message: `there is no card at ${url}` };
      }
      let { data } = JSON.parse(stored) as { data: JsonApiResource };
      // The version is the stored file's, as `readFile` answers it; the
      // validator is whatever this store derives, here from the same bytes.
      let version = createHash('md5').update(stored).digest('hex');
      return {
        document: {
          data: { ...data, id: url, meta: { ...data.meta, version } },
        },
        etag: `W/"${version}"`,
      };
    },
    async readFile({ url, maxBytes, offset = 0 }, caller) {
      if (
        maxBytes !== undefined &&
        !(Number.isSafeInteger(maxBytes) && maxBytes > 0)
      ) {
        return {
          refused: 'invalid-input',
          message: `maxBytes must be a positive whole number, not ${maxBytes}`,
        };
      }
      if (!(Number.isSafeInteger(offset) && offset >= 0)) {
        return {
          refused: 'invalid-input',
          message: `offset must be a whole number of bytes, not ${offset}`,
        };
      }
      let found = workspaceOf(store, files, url, caller);
      if ('refused' in found) {
        return found;
      }
      // A name with no extension resolves as the realm resolves it; this
      // workspace holds only a card's document to resolve one to.
      let { path } = found;
      let resolved = found.files.has(path)
        ? path
        : !path.includes('.') && found.files.has(`${path}.json`)
          ? `${path}.json`
          : undefined;
      if (resolved === undefined) {
        return { refused: 'not-found', message: `there is no file at ${url}` };
      }
      let content = found.files.get(resolved)!;
      let bytes = Buffer.from(content);
      let version = createHash('md5').update(bytes).digest('hex');
      let file = {
        url: `${url.slice(0, url.length - path.length)}${resolved}`,
        contentType: resolved.endsWith('.md')
          ? 'text/markdown'
          : resolved.endsWith('.json')
            ? 'application/json'
            : 'application/octet-stream',
      };
      // Bytes that are no text are read as base64.
      if (typeof content !== 'string') {
        return {
          ...file,
          content: bytes.toString('base64'),
          encoding: 'base64' as const,
          version,
        };
      }
      // This workspace holds only ASCII text, so a cut is a whole character.
      let end = maxBytes === undefined ? bytes.byteLength : offset + maxBytes;
      if (offset > 0 || bytes.byteLength > end) {
        return {
          ...file,
          content: bytes.subarray(offset, end).toString('utf8'),
          version,
          ...(bytes.byteLength > end
            ? { truncated: true as const, size: bytes.byteLength }
            : {}),
        };
      }
      return { ...file, content, version };
    },
    async writeSource({ url, content }, caller) {
      return await memoryWrite(store, files, url, caller, content);
    },
    async writeBinary(input, caller) {
      return await memoryWrite(
        store,
        files,
        input.url,
        caller,
        'bytes' in input ? input.bytes : input.open,
      );
    },
    async deleteCard(input, caller) {
      let removed = memoryDelete(store, files, input, caller, 'card');
      return 'refused' in removed ? removed : {};
    },
    async deleteFile(input, caller) {
      return memoryDelete(store, files, input, caller, 'file');
    },
    // Its entries carry no dates, so `omitDates` changes nothing here.
    async listDirectory({ url, page, omitNames }, caller) {
      let found = workspaceOf(store, files, url, caller);
      if ('refused' in found) {
        return found;
      }
      let prefix = found.path === '' ? '' : `${found.path.replace(/\/$/, '')}/`;
      let relationships: Record<string, unknown> = {};
      for (let path of [...found.files.keys()].sort()) {
        if (!path.startsWith(prefix)) {
          continue;
        }
        let [name, ...rest] = path.slice(prefix.length).split('/');
        let kind = rest.length > 0 ? 'directory' : 'file';
        relationships[kind === 'directory' ? `${name}/` : name] = {
          links: { related: `${url}${name}${kind === 'directory' ? '/' : ''}` },
          meta: { kind },
        };
      }
      if (Object.keys(relationships).length === 0) {
        return {
          refused: 'not-found',
          message: `there is no directory at ${url}`,
        };
      }
      let entries = Object.entries(relationships).filter(
        ([key]) => !omitNames?.includes(key.replace(/\/$/, '')),
      );
      let start = page ? page.number * page.size : 0;
      let listed = page ? entries.slice(start, start + page.size) : entries;
      return {
        data: {
          id: url,
          type: 'directory',
          relationships: Object.fromEntries(listed),
        },
        ...(page ? { meta: { total: entries.length } } : {}),
      };
    },
    // A workspace at the caller's own prefix, as the realm server makes one;
    // an endpoint that holds one already is refused as existing.
    async createWorkspace(input, caller) {
      if (!caller.scopes.includes('boxel:write')) {
        return {
          refused: 'ceiling-exceeded',
          message: 'requires write, scopes allow read',
        };
      }
      let { endpoint, name } = input as Partial<typeof input>;
      if (typeof endpoint !== 'string' || typeof name !== 'string') {
        return {
          refused: 'invalid-input',
          message: 'endpoint and name are required and must be strings',
        };
      }
      if (!/^[a-z0-9-]+$/.test(endpoint)) {
        return {
          refused: 'invalid-input',
          message: `realm endpoint '${endpoint}' contains invalid characters`,
        };
      }
      let owner = caller.user.slice(1).split(':')[0];
      let url = `${BASE}${owner}/${endpoint}/`;
      if (files.has(url)) {
        return {
          refused: 'already-exists',
          message: `realm '${url}' already exists on this server`,
        };
      }
      files.set(url, new Map());
      store.get(caller.user)?.push({
        url,
        archived: false,
        actions: new Set(['read', 'write'] as const),
      });
      return {
        data: {
          type: 'realm',
          id: url,
          attributes: { ...input, status: 'pending' },
        },
      };
    },
    async listWorkspaces(_input, caller) {
      let ceiling = caller.scopes.includes('boxel:write')
        ? 'write'
        : caller.scopes.includes('boxel:read')
          ? 'read'
          : undefined;
      if (!ceiling) {
        return {
          refused: 'ceiling-exceeded',
          message: 'requires read, scopes allow nothing',
        };
      }
      let workspaces: Workspace[] = [];
      for (let stored of store.get(caller.user) ?? []) {
        let reachable = stored.archived
          ? stored.actions.has('write')
          : stored.actions.size > 0;
        if (!reachable) {
          continue;
        }
        let permission: Workspace['permission'] | undefined =
          stored.actions.has('write') && ceiling === 'write'
            ? 'write'
            : stored.actions.has('read')
              ? 'read'
              : undefined;
        if (permission) {
          workspaces.push({
            url: stored.url,
            archived: stored.archived,
            permission,
          });
        }
      }
      return { workspaces };
    },
    // A pair reads where the user may read the workspace, and writes where
    // they may write it and the connection may write; every other operation
    // is a write. The workspace holds no policy, so that is the whole answer.
    async checkCapabilities({ realm, checks = [], grantedPaths = [] }, caller) {
      let malformed = checks.find(
        ({ target, operation }) =>
          !operation ||
          (typeof target === 'string'
            ? !target
            : !target?.module || !target?.name),
      );
      if (malformed || checks.length + grantedPaths.length > 100) {
        return {
          refused: 'invalid-input',
          message: malformed
            ? 'each pair carries a target and an operation'
            : 'a capability check carries at most 100 questions',
        };
      }
      let found = workspaceOf(store, files, realm, caller);
      if ('refused' in found) {
        return found;
      }
      let actions =
        (store.get(caller.user) ?? []).find(
          (stored) =>
            stored.url === realm.slice(0, realm.length - found.path.length),
        )?.actions ?? new Set();
      let mayWrite =
        actions.has('write') && caller.scopes.includes('boxel:write');
      return {
        checks: checks.map(({ target, operation }) => ({
          operation,
          target,
          allowed: operation === 'read' ? actions.has('read') : mayWrite,
        })),
      };
    },
    // Every caller is an OAuth caller, which a module check refuses for the
    // render once the URL names a workspace this store holds.
    async prerenderModule({ url }) {
      if (!URL.canParse(url)) {
        return { refused: 'invalid-input', message: `${url} is not a URL` };
      }
      if (![...files.keys()].some((held) => url.startsWith(held))) {
        return { refused: 'not-found', message: `no workspace holds ${url}` };
      }
      return {
        refused: 'render-credential-unavailable',
        message: 'a module check runs code you chose in a render',
      };
    },
    // A lint that leaves every source as it was, with nothing to report,
    // once the caller may read the workspace and the source isn't empty.
    async lint({ realm, source }, caller) {
      let found = workspaceOf(store, files, realm, caller);
      if ('refused' in found) {
        return found;
      }
      if (source.trim() === '') {
        return { refused: 'invalid-input', message: 'the source is empty' };
      }
      return { output: source, fixed: false, messages: [], passed: true };
    },
    // A batch writes where the connection may write and the user may write
    // the workspace, all or nothing: an `add` of a path that holds a file
    // and an `update` of one that holds none refuse it whole. Only a
    // source's text is stored as sent; a card is stored as its document.
    async atomicWrite({ realm, operations }, caller) {
      if (!caller.scopes.includes('boxel:write')) {
        return {
          refused: 'ceiling-exceeded',
          message: 'requires write, scopes allow read',
        };
      }
      let found = workspaceOf(store, files, realm, caller);
      if ('refused' in found) {
        return found;
      }
      let workspace = realm.slice(0, realm.length - found.path.length);
      let mine = (store.get(caller.user) ?? []).find(
        (stored) => stored.url === workspace,
      );
      if (!mine?.actions.has('write')) {
        return {
          refused: 'forbidden',
          message: `you may not write ${workspace}`,
        };
      }
      let paths = operations.map(({ href }) =>
        href.startsWith(workspace) ? href.slice(workspace.length) : href,
      );
      let contentOf = (data: (typeof operations)[number]['data']) =>
        data?.type === 'source'
          ? String(data.attributes?.content ?? '')
          : JSON.stringify({ data }, null, 2);
      for (let [index, { op, href, data }] of operations.entries()) {
        let held = found.files.has(paths[index]);
        // An add of what the path already holds changes nothing, so it
        // succeeds, and a caller may retry one it never heard back from.
        if (
          op === 'add' &&
          held &&
          found.files.get(paths[index]) !== contentOf(data)
        ) {
          return {
            refused: 'already-exists',
            message: `Resource ${href} already exists`,
          };
        }
        if (op === 'update' && !held) {
          return {
            refused: 'not-found',
            message: `Resource ${href} does not exist`,
          };
        }
      }
      for (let [index, { data }] of operations.entries()) {
        found.files.set(paths[index], contentOf(data));
      }
      return {
        'atomic:results': paths.map((path) => ({
          data: { id: `${workspace}${path}` },
        })),
      };
    },
    // A batch of `read`, `create` and `update` entries, all or nothing: a
    // read batch needs the user's read and refuses a create, a write batch
    // needs the connection's write and then the user's. A read answers the
    // card's document, a create stores the card at its path, and an update
    // merges its attributes over the card's.
    async runOperations({ realm, mode, body, writeId }, caller) {
      if (mode === 'write' && !caller.scopes.includes('boxel:write')) {
        if (!URL.canParse(realm)) {
          return { refused: 'invalid-input', message: `${realm} is not a URL` };
        }
        return {
          refused: 'ceiling-exceeded',
          message: 'requires write, scopes allow read',
        };
      }
      let found = workspaceOf(store, files, realm, caller);
      if ('refused' in found) {
        return found;
      }
      let workspace = realm.slice(0, realm.length - found.path.length);
      if (mode === 'write') {
        let mine = (store.get(caller.user) ?? []).find(
          (stored) => stored.url === workspace,
        );
        if (!mine?.actions.has('write')) {
          return {
            refused: 'forbidden',
            message: `you may not write ${workspace}`,
          };
        }
      }
      let entries = (body['boxel:operations'] ?? []) as Record<
        string,
        unknown
      >[];
      if (
        mode === 'read' &&
        entries.some((entry) => entry['boxel:name'] !== 'read')
      ) {
        return {
          refused: 'invalid-input',
          message: 'a read batch may only read',
        };
      }
      let results: unknown[] = [];
      let created = new Map<string, string>();
      let stale: { url: string; contentVersion?: string }[] = [];
      for (let entry of entries) {
        if (entry['boxel:name'] === 'update') {
          // An update merges its attributes over the card's; with base
          // versions enforced, a card whose stored version isn't the one
          // named is stale, and the batch writes nothing.
          let href = entry.href as string;
          let path = `${href.slice(workspace.length)}.json`;
          let stored = found.files.get(path);
          if (typeof stored !== 'string') {
            return {
              refused: 'not-found',
              message: `there is no card at ${href}`,
            };
          }
          let version = createHash('md5').update(stored).digest('hex');
          let { data: patch } = entry as {
            data: JsonApiResource & { meta: { baseVersion?: string } };
          };
          if (
            body['boxel:enforceBaseVersions'] === true &&
            patch.meta.baseVersion !== undefined &&
            patch.meta.baseVersion !== version
          ) {
            stale.push({ url: href, contentVersion: version });
            continue;
          }
          let { data } = JSON.parse(stored) as { data: JsonApiResource };
          let merged = {
            data: {
              ...data,
              attributes: { ...data.attributes, ...patch.attributes },
            },
          };
          created.set(path, JSON.stringify(merged));
          results.push({ data: { id: href } });
          continue;
        }
        if (entry['boxel:name'] === 'create') {
          let path = entry['boxel:creationPath'] as string;
          let { data } = entry as { data: JsonApiResource };
          created.set(`${path}.json`, JSON.stringify({ data }));
          results.push({ data: { type: 'card', id: `${workspace}${path}` } });
          continue;
        }
        let href = entry.href as string;
        let stored = found.files.get(`${href.slice(workspace.length)}.json`);
        if (typeof stored !== 'string') {
          return {
            refused: 'not-found',
            message: `there is no card at ${href}`,
          };
        }
        let { data } = JSON.parse(stored) as { data: JsonApiResource };
        results.push({ data: { ...data, id: href } });
      }
      if (stale.length > 0) {
        return {
          refused: 'version-conflict',
          message: 'a card moved from the version its entry names',
          stale,
        };
      }
      for (let [path, content] of created) {
        found.files.set(path, content);
      }
      return { 'atomic:results': results, writeId, realm: workspace };
    },
    searchCards: async (input) =>
      memorySearch(store, input.query, input.realms),
    searchEntries: async (input) =>
      memorySearch(store, input.query, input.realms),
  });
}

// A search, as the reference holds it: no workspace stores a card, so every
// search answers no rows. The realms it names must each be a workspace this
// store holds, and with none named it searches the caller's own.
// The members a card query's filter is built from.
const FILTER_MEMBERS = new Set([
  'type',
  'on',
  'eq',
  'contains',
  'range',
  'any',
  'every',
  'not',
  'matches',
]);

function memorySearch(
  store: Map<string, Stored[]>,
  query: Record<string, unknown>,
  realms: readonly string[] | undefined,
): JsonApiDocument | RealmRefusal {
  if (realms !== undefined) {
    if (realms.length === 0) {
      return {
        refused: 'invalid-input',
        message: 'realms must be supplied in request body',
      };
    }
    let held = new Set(
      [...store.values()].flatMap((stored) => stored.map(({ url }) => url)),
    );
    let unknown = realms.filter((url) => !held.has(url));
    if (unknown.length > 0) {
      return {
        refused: 'not-found',
        message: `Realms not found: ${unknown.join(', ')}`,
      };
    }
  }
  let { filter } = query;
  if (
    filter !== undefined &&
    (typeof filter !== 'object' ||
      filter === null ||
      Object.keys(filter).some((member) => !FILTER_MEMBERS.has(member)))
  ) {
    return {
      refused: 'invalid-input',
      message: 'Invalid query: unknown filter member',
    };
  }
  return { data: [], meta: { page: { total: 0 } } };
}

// The workspace a write names, as the reference checks one: a URL that is
// not one is invalid, one no workspace holds is not found, a connection that
// may only read is refused at its ceiling before the user's permission is
// asked, and a user who may not write the workspace is refused.
function writableWorkspace(
  store: Map<string, Stored[]>,
  files: Files,
  url: string,
  caller: MemoryCaller,
): { files: Map<string, string | Uint8Array>; path: string } | RealmRefusal {
  if (!URL.canParse(url)) {
    return { refused: 'invalid-input', message: `${url} is not a URL` };
  }
  let workspace = [...files.keys()].find((held) => url.startsWith(held));
  if (!workspace) {
    return { refused: 'not-found', message: `no workspace holds ${url}` };
  }
  if (!caller.scopes.includes('boxel:write')) {
    return {
      refused: 'ceiling-exceeded',
      message: 'requires write, scopes allow read',
    };
  }
  let mine = (store.get(caller.user) ?? []).find(
    (stored) => stored.url === workspace,
  );
  if (!mine?.actions.has('write')) {
    return {
      refused: 'forbidden',
      message: `you may not write ${workspace}`,
    };
  }
  return { files: files.get(workspace)!, path: url.slice(workspace.length) };
}

// A file write, as the reference holds one: refused as `writableWorkspace`
// refuses it, and otherwise the file's bytes are replaced, or the file
// created, and its version is the reference's read version. A body to open
// is opened only once the write is admitted, and read whole; its refusal, at
// opening or partway through, is the write's, and stores nothing.
async function memoryWrite(
  store: Map<string, Stored[]>,
  files: Files,
  url: string,
  caller: MemoryCaller,
  body:
    | string
    | Uint8Array
    | (() => Promise<Outcome<ReadableStream<Uint8Array>>>),
): Promise<WriteResult | RealmRefusal> {
  let found = writableWorkspace(store, files, url, caller);
  if ('refused' in found) {
    return found;
  }
  let content: string | Uint8Array;
  if (typeof body === 'function') {
    let opened = await body();
    if (isRealmRefusal(opened)) {
      return opened;
    }
    try {
      let chunks: Uint8Array[] = [];
      let reader = opened.getReader();
      for (
        let read = await reader.read();
        !read.done;
        read = await reader.read()
      ) {
        chunks.push(read.value);
      }
      content = new Uint8Array(Buffer.concat(chunks));
    } catch (error) {
      if (error instanceof BodyRefused) {
        return error.refusal;
      }
      throw error;
    }
  } else {
    content = body;
  }
  found.files.set(found.path, content);
  return {
    url,
    version: createHash('md5').update(Buffer.from(content)).digest('hex'),
  };
}

// A removal, as the reference holds one: refused as `writableWorkspace`
// refuses it; a card is its `<card>.json`, a file its own path; what isn't
// there is not found; and an `ifMatch` the stored bytes no longer match (a
// card's validator, a file's version, as the reads answer them) is a version
// conflict that removes nothing.
function memoryDelete(
  store: Map<string, Stored[]>,
  files: Files,
  { url, ifMatch }: DeleteInput,
  caller: MemoryCaller,
  kind: 'card' | 'file',
): DeleteFileResult | RealmRefusal {
  let found = writableWorkspace(store, files, url, caller);
  if ('refused' in found) {
    return found;
  }
  if (found.path.endsWith('/')) {
    return { refused: 'invalid-input', message: `${url} names a folder` };
  }
  // A file's URL without its extension resolves as the realm's fallbacks
  // resolve it, here only to a `.json` beside it.
  let path =
    kind === 'card' || !found.files.has(found.path)
      ? `${found.path}.json`
      : found.path;
  let stored = found.files.get(path);
  if (stored === undefined) {
    return { refused: 'not-found', message: `there is nothing at ${url}` };
  }
  let version = createHash('md5').update(Buffer.from(stored)).digest('hex');
  let current = kind === 'card' ? `W/"${version}"` : version;
  if (ifMatch !== undefined && ifMatch !== current) {
    return {
      refused: 'version-conflict',
      message: `${url} is no longer at ${ifMatch}`,
    };
  }
  found.files.delete(path);
  return { url: `${url.slice(0, url.length - found.path.length)}${path}` };
}

// The workspace that holds `url`, and the caller's read of it: a URL that is
// not one is invalid, one no workspace holds is not found, and a caller
// whose user may not read the workspace is refused.
function workspaceOf(
  store: Map<string, Stored[]>,
  files: Files,
  url: string,
  caller: MemoryCaller,
): { files: Map<string, string | Uint8Array>; path: string } | RealmRefusal {
  if (!URL.canParse(url)) {
    return { refused: 'invalid-input', message: `${url} is not a URL` };
  }
  let workspace = [...files.keys()].find((held) => url.startsWith(held));
  if (!workspace) {
    return { refused: 'not-found', message: `no workspace holds ${url}` };
  }
  let mine = (store.get(caller.user) ?? []).find(
    (stored) => stored.url === workspace,
  );
  if (!mine?.actions.has('read')) {
    return {
      refused: 'forbidden',
      message: `you may not read ${workspace}`,
    };
  }
  return { files: files.get(workspace)!, path: url.slice(workspace.length) };
}

function harness(): RealmAccessHarness<MemoryCaller> {
  let store = new Map<string, Stored[]>();
  let files: Files = new Map();
  let access = memoryRealmAccess(store, files);
  let users = 0;
  let readWorkspaceURL = `${BASE}read/`;
  files.set(
    readWorkspaceURL,
    new Map([
      [
        `${READ_WORKSPACE.card}.json`,
        JSON.stringify({
          data: {
            type: 'card',
            attributes: { firstName: READ_WORKSPACE.firstName },
            meta: { adoptsFrom: { module: './person', name: 'Person' } },
          },
        }),
      ],
      [
        `${READ_WORKSPACE.directory}/${READ_WORKSPACE.file}`,
        READ_WORKSPACE.fileContent,
      ],
    ]),
  );
  let self: RealmAccessHarness<MemoryCaller> = {
    access: () => access,
    served: [
      'searchCards',
      'searchEntries',
      'readCard',
      'readFile',
      'listDirectory',
      'checkCapabilities',
      'lint',
      'prerenderModule',
      'createWorkspace',
      'writeSource',
      'runOperations',
      'writeBinary',
      'atomicWrite',
      'deleteCard',
      'deleteFile',
    ],
    createsWorkspaces: true,
    async writeWorkspace() {
      return {
        url: readWorkspaceURL,
        writer: await self.userWith([
          { url: readWorkspaceURL, permission: 'write' },
        ]),
        reader: await self.userWith([
          { url: readWorkspaceURL, permission: 'read' },
        ]),
        readOnlyWriter: await self.userWith(
          [{ url: readWorkspaceURL, permission: 'write' }],
          { readOnly: true },
        ),
      };
    },
    async readWorkspace() {
      return {
        url: readWorkspaceURL,
        reader: await self.userWith([
          { url: readWorkspaceURL, permission: 'read' },
        ]),
        stranger: await self.userWith([]),
        readOnlyWriter: await self.userWith(
          [{ url: readWorkspaceURL, permission: 'write' }],
          { readOnly: true },
        ),
        writer: await self.userWith([
          { url: readWorkspaceURL, permission: 'write' },
        ]),
      };
    },
    async userWith(seeds: readonly WorkspaceSeed[], { readOnly = false } = {}) {
      let user = `@user-${users++}:memory.example`;
      store.set(
        user,
        seeds.map(({ url, permission, archived = false }) => ({
          url,
          archived,
          actions: new Set(
            permission === 'write'
              ? (['read', 'write'] as const)
              : permission === 'read'
                ? (['read'] as const)
                : [],
          ),
        })),
      );
      return {
        user,
        scopes: readOnly ? ['boxel:read'] : ['boxel:read', 'boxel:write'],
      };
    },
    async removePermission(caller, url) {
      for (let stored of store.get(caller.user) ?? []) {
        if (stored.url === url) {
          stored.actions.clear();
        }
      }
    },
  };
  return self;
}

for (let [name, run] of Object.entries(realmAccessContract(harness(), BASE))) {
  test(name, () => run(assert));
}
