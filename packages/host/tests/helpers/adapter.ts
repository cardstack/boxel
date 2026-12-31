import type Owner from '@ember/owner';

import type {
  DBAdapter,
  Loader,
  LocalPath,
  RealmAdapter,
  SplicedSource,
} from '@cardstack/runtime-common';
import {
  RealmPaths,
  createResponse,
  hasExecutableExtension,
  Deferred,
  streamSpliced,
  unixTime,
  type LintArgs,
  type LintResult,
} from '@cardstack/runtime-common';
import { computeContentHash } from '@cardstack/runtime-common/content-hash';
import { CardError } from '@cardstack/runtime-common/error';

import type { MatrixClient } from '@cardstack/runtime-common/matrix-client';
import { APP_BOXEL_REALM_EVENT_TYPE } from '@cardstack/runtime-common/matrix-constants';

import type {
  FileRef,
  Kind,
  RequestContext,
  AdapterAppendResult,
  AdapterWriteResult,
  TokenClaims,
} from '@cardstack/runtime-common/realm';
import { StagedFile } from '@cardstack/runtime-common/staged-file';

import { WebMessageStream, messageCloseHandler } from './stream';
import { createFixtureMtimeSequence } from './test-clock';

import { createJWT, testRealmURL } from '.';

import type { MockUtils } from './mock-matrix/_utils';
import type {
  FileWatcherEventContent,
  RealmEventContent,
} from '@cardstack/base/matrix-event';
import type ms from 'ms';

interface Dir {
  kind: 'directory';
  contents: { [name: string]: File | Dir };
}

interface File {
  kind: 'file';
  content: string | object | Uint8Array;
}

type CardAPI = typeof import('@cardstack/base/card-api');

class TokenExpiredError extends Error {}
class JsonWebTokenError extends Error {}

interface TestAdapterContents {
  [path: string]: string | object | Uint8Array;
}

let shimmedModuleIndicator = '// this file is shimmed';

export class TestRealmAdapter implements RealmAdapter {
  #files: Dir = { kind: 'directory', contents: {} };
  #lastModified: Map<string, number> = new Map();
  #paths: RealmPaths;
  #subscriber: ((message: FileWatcherEventContent) => void) | undefined;
  #loader: Loader | undefined; // Will be set in the realm's constructor - needed for openFile for shimming purposes
  #ready = new Deferred<void>();
  // Per adapter, so each realm's files stay inside the just-now window.
  #nextMtime = createFixtureMtimeSequence();
  #potentialModulesAndInstances: { content: any; url: URL }[] = [];
  #mockMatrixUtils: MockUtils;

  owner?: Owner;

  constructor(
    contents: TestAdapterContents,
    realmURL = new URL(testRealmURL),
    mockMatrixUtils: MockUtils,
    owner?: Owner,
  ) {
    this.owner = owner;
    this.#paths = new RealmPaths(realmURL);
    this.#mockMatrixUtils = mockMatrixUtils;

    let now = this.#nextMtime();

    for (let [path, content] of Object.entries(contents)) {
      let segments = path.split('/');
      let last = segments.pop()!;
      let dir = this.#traverse(segments, 'directory');
      if (dir.kind === 'file') {
        throw new Error(`tried to use file as directory`);
      }
      let url = this.#paths.fileURL(path);
      this.#lastModified.set(url.href, now);
      dir.contents[last] = { kind: 'file', content };
      if (typeof content === 'object') {
        this.#potentialModulesAndInstances.push({ content, url });
      }
    }
  }

  get realmPath() {
    return this.#paths;
  }

  get ready() {
    return this.#ready.promise;
  }

  async broadcastRealmEvent(
    event: RealmEventContent,
    realmUrl: string,
    matrixClient: MatrixClient,
    _dbAdapter: DBAdapter,
  ) {
    if (!this.owner) {
      return;
    }

    let { getRoomIds, simulateRemoteMessage } = this.#mockMatrixUtils;

    let realmMatrixUsername = matrixClient.username;

    let targetRoomIds = getRoomIds().filter((rid: string) =>
      rid.replace('test-session-room-realm-', '').startsWith(realmUrl),
    );

    const eventWithRealmURL: RealmEventContent = {
      ...event,
      realmURL: realmUrl,
    };

    for (let roomId of targetRoomIds) {
      simulateRemoteMessage(roomId, realmMatrixUsername, eventWithRealmURL, {
        type: APP_BOXEL_REALM_EVENT_TYPE,
      });
    }
  }

  // We are eagerly establishing shims and preparing instances to be able to be
  // serialized as our test realm needs to be able to serve these via the HTTP
  // API (internally) in order to index itself at boot
  private async prepareInstances() {
    if (!this.#loader) {
      throw new Error('bug: loader needs to be set in test adapter');
    }

    let cardApi = await this.#loader.import<CardAPI>(
      '@cardstack/base/card-api',
    );
    for (let { content, url } of this.#potentialModulesAndInstances) {
      if (cardApi.isCard(content)) {
        cardApi.setCardAsSavedForTest(
          content,
          `${url.href.replace(/\.json$/, '')}`,
        );
        continue;
      }
      for (let [name, fn] of Object.entries(content)) {
        if (typeof fn === 'function' && typeof name === 'string') {
          this.#loader.shimModule(url.href, content);
          continue;
        }
      }
    }
    this.#ready.fulfill();
  }

  setLoader(loader: Loader) {
    // Should remove this once CS-6720 is finished
    this.#loader = loader;
    this.prepareInstances();
  }

  createJWT(claims: TokenClaims, expiration: ms.StringValue, secret: string) {
    return createJWT(claims, expiration, secret);
  }

  verifyJWT(
    token: string,
    secret: string,
  ): TokenClaims & { iat: number; exp: number } {
    let [_header, payload, signature] = token.split('.');
    if (signature === secret) {
      let claims = JSON.parse(atob(payload)) as {
        iat: number;
        exp: number;
      } & TokenClaims;
      let expiration = claims.exp;
      if (expiration <= unixTime(Date.now())) {
        throw new TokenExpiredError(`JWT token expired at ${expiration}`);
      }
      return claims;
    }
    throw new JsonWebTokenError(`unable to verify JWT: ${token}`);
  }

  get lastModifiedMap() {
    return this.#lastModified;
  }

  async lastModified(path: string): Promise<number | undefined> {
    return this.#lastModified.get(this.#paths.fileURL(path).href);
  }

  // this is to aid debugging since privates are actually not visible in the debugger
  get files() {
    return this.#files;
  }

  async *readdir(
    path: string,
  ): AsyncGenerator<{ name: string; path: string; kind: Kind }, void> {
    let dir =
      path === '' ? this.#files : this.#traverse(path.split('/'), 'directory');
    for (let [name, content] of Object.entries((dir as Dir).contents)) {
      yield {
        name,
        path: path === '' ? name : `${path}/${name}`,
        kind: content.kind,
      };
    }
  }

  // Nothing outside this process writes the files.
  async revalidateDirectory(_path: LocalPath): Promise<void> {}

  async exists(path: LocalPath): Promise<boolean> {
    try {
      this.#traverseExisting(path.split('/'));
      return true;
    } catch (err: any) {
      if (['NotFoundError', 'TypeMismatchError'].includes(err.name)) {
        return false;
      }
      throw err;
    }
  }

  async openFile(path: LocalPath): Promise<FileRef | undefined> {
    await this.#ready.promise;
    let content;
    try {
      content = this.#traverseExisting(path.split('/'));
    } catch (err: any) {
      if (['TypeMismatchError', 'NotFoundError'].includes(err.name)) {
        return undefined;
      }
      throw err;
    }
    if (content.kind === 'directory') {
      return undefined;
    }

    if (!this.#loader) {
      throw new Error('bug: loader needs to be set in test adapter');
    }

    let value = content.content;

    let fileRefContent: string | Uint8Array;

    if (value instanceof Uint8Array) {
      fileRefContent = value;
    } else if (path.endsWith('.json')) {
      let cardApi = await this.#loader.import<CardAPI>(
        '@cardstack/base/card-api',
      );
      if (cardApi.isCard(value)) {
        let doc = cardApi.serializeCard(value, {});
        fileRefContent = JSON.stringify(doc);
      } else {
        fileRefContent =
          typeof value === 'string' ? value : JSON.stringify(value);
      }
    } else if (hasExecutableExtension(path)) {
      if (typeof value === 'string') {
        fileRefContent = value;
      } else {
        fileRefContent = shimmedModuleIndicator;
      }
    } else {
      fileRefContent = value as string;
    }

    let fileRef: FileRef = {
      path,
      content: fileRefContent,
      lastModified: this.#lastModified.get(this.#paths.fileURL(path).href)!,
      // The content is in hand, so its size costs nothing to report — and a
      // reader that edits a file without holding it asks for the size rather
      // than for the content.
      size:
        fileRefContent instanceof Uint8Array
          ? fileRefContent.length
          : new TextEncoder().encode(fileRefContent).length,
    };

    if (fileRefContent === shimmedModuleIndicator) {
      fileRef[Symbol.for('shimmed-module')] = value as object;
    } else {
      // The realm fingerprints a file it streams through its ranges, and
      // validates on the whole second of its modification time without them.
      // A shimmed module goes without: its text is the same for every module.
      fileRef.createRangeStream = (start, end) => {
        let bytes =
          fileRefContent instanceof Uint8Array
            ? fileRefContent
            : new TextEncoder().encode(fileRefContent);
        return new Blob([bytes.slice(start, end + 1)]).stream();
      };
    }

    return fileRef;
  }

  #stagedUploads = new Map<StagedFile, Uint8Array>();

  // This adapter stores its whole fixture filesystem in memory. Production
  // adapters stage on disk; tests retain the same stream/limit contract.
  async stage(
    _path: LocalPath,
    body: ReadableStream<Uint8Array>,
    limit: number,
    contentLength?: number,
  ): Promise<StagedFile> {
    if (contentLength !== undefined && contentLength > limit) {
      throw new CardError(
        `File size (${contentLength} bytes) exceeds maximum allowed size (${limit} bytes)`,
        { status: 413 },
      );
    }
    let reader = body.getReader();
    let chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        let { done, value } = await reader.read();
        if (done || value === undefined) break;
        size += value.length;
        if (size > limit)
          throw new CardError(
            `File exceeds maximum allowed size (${limit} bytes)`,
            {
              status: 413,
            },
          );
        chunks.push(value);
      }
    } finally {
      await reader.cancel();
      reader.releaseLock();
    }
    let bytes = new Uint8Array(size);
    let offset = 0;
    for (let chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    let sha = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    let content = new StagedFile(
      crypto.randomUUID(),
      size,
      Array.from(sha, (b) => b.toString(16).padStart(2, '0')).join(''),
      computeContentHash(bytes),
    );
    this.#stagedUploads.set(content, bytes);
    return content;
  }

  async disposeStaged(content: StagedFile): Promise<void> {
    this.#stagedUploads.delete(content);
  }

  async stagedContentEquals(
    path: LocalPath,
    content: StagedFile,
  ): Promise<boolean> {
    let bytes = this.#stagedUploads.get(content)!;
    let offset = 0;
    for await (let chunk of this.readRange(path, 0, content.size)) {
      for (let byte of chunk) {
        if (bytes[offset++] !== byte) return false;
      }
    }
    return offset === bytes.length;
  }

  async commitStaged(
    path: LocalPath,
    content: StagedFile,
  ): Promise<AdapterWriteResult> {
    let bytes = this.#stagedUploads.get(content);
    if (!bytes) throw new Error('Unknown staged upload');
    return this.write(path, bytes);
  }

  async write(
    path: LocalPath,
    contents: string | object | Uint8Array,
  ): Promise<AdapterWriteResult> {
    let segments = path.split('/');
    let name = segments.pop()!;
    let dir = this.#traverse(segments, 'directory');
    await this.exists(path);
    if (dir.kind === 'file') {
      throw new Error(`treated file as a directory`);
    }
    if (dir.contents[name]?.kind === 'directory') {
      throw new Error(
        `cannot write file over an existing directory at ${path}`,
      );
    }

    let updateEvent: FileWatcherEventContent;

    let lastModified = this.#nextMtime();
    this.#lastModified.set(this.#paths.fileURL(path).href, lastModified);

    if (dir.contents[name]) {
      updateEvent = {
        eventName: 'update',
        updated: path,
      };
    } else {
      updateEvent = {
        eventName: 'update',
        added: path,
      };
    }

    dir.contents[name] = {
      kind: 'file',
      content:
        contents instanceof Uint8Array
          ? contents
          : typeof contents === 'string'
            ? contents
            : JSON.stringify(contents, null, 2),
    };

    this.postUpdateEvent(updateEvent);

    return {
      path,
      lastModified,
    };
  }

  // This adapter holds a file's bytes in memory, so there is no file system
  // position to append at: the content is joined onto what is already held and
  // written back. The bound an append promises against a real file system is
  // therefore not one this adapter keeps, which is the same trade every other
  // method here makes — an in-memory realm is the wrong place to measure the
  // cost of reaching a disk.
  async append(
    path: LocalPath,
    contents: string | Uint8Array,
  ): Promise<AdapterAppendResult> {
    let file = await this.openFile(path);
    let existing =
      file?.content instanceof Uint8Array
        ? file.content
        : new TextEncoder().encode(
            file?.content === undefined ? '' : String(file.content),
          );
    let added =
      contents instanceof Uint8Array
        ? contents
        : new TextEncoder().encode(contents);
    let bytes = new Uint8Array(existing.length + added.length);
    bytes.set(existing);
    bytes.set(added, existing.length);
    // Written back as text when that is what the file held, so a realm whose
    // files are strings keeps holding strings — an appended log read back as
    // bytes would serve differently than the same file written whole.
    let written = await this.write(
      path,
      file?.content instanceof Uint8Array
        ? bytes
        : new TextDecoder().decode(bytes),
    );
    return { ...written, size: bytes.length };
  }

  // This adapter holds a file's bytes in memory, so the aliasing a splice has
  // to resolve against a real filesystem — the write's source being its own
  // destination — is resolved by reading the content out before replacing it.
  async writeSpliced(
    path: LocalPath,
    content: SplicedSource,
  ): Promise<AdapterWriteResult> {
    let chunks: Uint8Array[] = [];
    for await (let chunk of streamSpliced(content, (start, end) =>
      this.readRange(path, start, end),
    )) {
      chunks.push(chunk);
    }
    let bytes = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
    let offset = 0;
    for (let chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    return await this.write(path, new TextDecoder().decode(bytes));
  }

  async *readRange(
    path: LocalPath,
    start: number,
    end: number,
  ): AsyncIterable<Uint8Array> {
    let file = await this.openFile(path);
    if (!file || end <= start) {
      return;
    }
    let bytes =
      file.content instanceof Uint8Array
        ? file.content
        : new TextEncoder().encode(String(file.content));
    yield bytes.subarray(start, end);
  }

  postUpdateEvent(data: FileWatcherEventContent) {
    this.#subscriber?.(data);
  }

  async remove(path: LocalPath) {
    let segments = path.split('/');
    let name = segments.pop()!;
    let dir = this.#traverse(segments, 'directory');
    if (dir.kind === 'file') {
      throw new Error(`tried to use file as directory`);
    }
    delete dir.contents[name];

    this.postUpdateEvent({
      eventName: 'update',
      removed: path,
    });
  }

  #traverse(
    segments: string[],
    targetKind: Kind,
    originalPath = segments.join('/'),
  ): File | Dir {
    let dir: Dir | File = this.#files;
    while (segments.length > 0) {
      if (dir.kind === 'file') {
        throw new Error(`tried to use file as directory`);
      }
      let name = segments.shift()!;
      if (name === '') {
        return dir;
      }
      if (dir.contents[name] === undefined) {
        if (
          segments.length > 0 ||
          (segments.length === 0 && targetKind === 'directory')
        ) {
          dir.contents[name] = { kind: 'directory', contents: {} };
        } else if (segments.length === 0 && targetKind === 'file') {
          let err = new Error(`${originalPath} not found`);
          err.name = 'NotFoundError'; // duck type to the same as what the FileSystem API looks like
          throw err;
        }
      }
      dir = dir.contents[name];
    }
    return dir;
  }

  #traverseExisting(
    segments: string[],
    originalPath = segments.join('/'),
  ): File | Dir {
    let dir: Dir | File = this.#files;
    while (segments.length > 0) {
      if (dir.kind === 'file') {
        let err = new Error(`tried to use file as directory`);
        err.name = 'TypeMismatchError';
        throw err;
      }
      let name = segments.shift()!;
      if (name === '') {
        return dir;
      }
      if (dir.contents[name] === undefined) {
        let err = new Error(`${originalPath} not found`);
        err.name = 'NotFoundError';
        throw err;
      }
      dir = dir.contents[name];
    }
    return dir;
  }

  createStreamingResponse(
    _request: Request,
    requestContext: RequestContext,
    responseInit: ResponseInit,
    cleanup: () => void,
  ) {
    let s = new WebMessageStream();
    let response = createResponse({
      body: s.readable,
      init: responseInit,
      requestContext,
    });
    messageCloseHandler(s.readable, cleanup);
    return { response, writable: s.writable };
  }

  get fileWatcherEnabled() {
    return false;
  }

  async subscribe(
    cb: (message: FileWatcherEventContent) => void,
  ): Promise<void> {
    this.#subscriber = cb;
  }

  unsubscribe(): void {
    this.#subscriber = undefined;
  }

  async lintStub({ source }: LintArgs): Promise<LintResult> {
    return {
      output: source,
      fixed: false,
      messages: [],
    };
  }
}
