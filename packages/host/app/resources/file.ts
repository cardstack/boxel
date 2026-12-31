import { registerDestructor } from '@ember/destroyable';
import type Owner from '@ember/owner';
import { service } from '@ember/service';

import { tracked } from '@glimmer/tracking';

import { parse } from 'date-fns';
import { didCancel, keepLatestTask, task } from 'ember-concurrency';
import { Resource } from 'ember-modify-based-class-resource';

import {
  SupportedMimeType,
  decodedLastSegmentOfIdentifier,
  hasExecutableExtension,
  logger,
  rri,
  type RealmResourceIdentifier,
} from '@cardstack/runtime-common';

import type CardService from '@cardstack/host/services/card-service';
import type { SaveType } from '@cardstack/host/services/card-service';

import type {
  FileVersion,
  default as OpenFileSavesService,
} from '@cardstack/host/services/open-file-saves';
import type OperatorModeStateService from '@cardstack/host/services/operator-mode-state-service';
import type RealmService from '@cardstack/host/services/realm';
import type RecentFilesService from '@cardstack/host/services/recent-files-service';
import type StoreService from '@cardstack/host/services/store';

import type LoaderService from '../services/loader-service';
import type MessageService from '../services/message-service';
import type NetworkService from '../services/network';
import type { RealmEventContent } from '@cardstack/base/matrix-event';

const log = logger('resource:file');
const realmEventsLogger = logger('realm:events');

type TextDecoderCtor = typeof TextDecoder;
type TextEncoderCtor = typeof TextEncoder;
type BufferLike = {
  from(
    input: ArrayBuffer | ArrayBufferView | string,
    encoding?: string,
  ): { toString(encoding?: string): string; length: number };
  byteLength?(input: string, encoding?: string): number;
};

const TextDecoderImpl = (
  globalThis as typeof globalThis & { TextDecoder?: TextDecoderCtor }
).TextDecoder;
const TextEncoderImpl = (
  globalThis as typeof globalThis & { TextEncoder?: TextEncoderCtor }
).TextEncoder;
const BufferImpl = (
  globalThis as typeof globalThis & {
    Buffer?: BufferLike;
  }
).Buffer;

const utf8Decoder = TextDecoderImpl ? new TextDecoderImpl() : undefined;
const utf8Encoder = TextEncoderImpl ? new TextEncoderImpl() : undefined;

function decodeUtf8(buffer: ArrayBuffer): string {
  if (utf8Decoder) {
    return utf8Decoder.decode(buffer);
  }
  if (BufferImpl) {
    // Buffer handles ArrayBuffer and ArrayBufferView inputs in Node environments
    return BufferImpl.from(buffer).toString('utf8');
  }
  throw new Error('No UTF-8 decoder available in this environment');
}

function utf8ByteLength(content: string): number {
  if (utf8Encoder) {
    return utf8Encoder.encode(content).byteLength;
  }
  if (BufferImpl) {
    if (typeof BufferImpl.byteLength === 'function') {
      return BufferImpl.byteLength(content, 'utf8');
    }
    return BufferImpl.from(content, 'utf8').length;
  }
  return content.length;
}

interface Args {
  named: {
    url: string;
    onStateChange?: (state: FileResource['state']) => void;
    onRedirect?: (url: string) => void;
  };
}

interface WriteOptions {
  flushLoader?: boolean;
  saveType?: SaveType;
  clientRequestId?: string;
  // The version the content is based on, when the file may have been read
  // again since. Defaults to the version loaded now.
  version?: FileVersion;
  // Saves over a newer version of the file.
  overwrite?: boolean;
}

export interface Loading {
  state: 'loading';
}

export interface ServerError {
  state: 'server-error';
  url: RealmResourceIdentifier;
}

export interface NotFound {
  state: 'not-found';
  url: RealmResourceIdentifier;
}

export interface Ready {
  state: 'ready';
  content: string;
  name: string;
  url: RealmResourceIdentifier;
  lastModified: string | undefined;
  realmURL: string;
  size: number; // size in bytes
  version: FileVersion;
  write(content: string, opts?: WriteOptions): Promise<void>;
  // Replaces edits whose save was refused with the file as it is now. Throws,
  // keeping the edits, when the file can't be read.
  loadNewerVersion(): Promise<void>;
  lastModifiedAsDate?: Date;
  isBinary?: boolean;
  // There is no file: `content` is edits kept after the file was deleted.
  isDeleted?: boolean;
  writing?: Promise<void>;
}

export type FileResource = Loading | ServerError | NotFound | Ready;

class _FileResource extends Resource<Args> {
  declare private _url: string;
  private onStateChange?: ((state: FileResource['state']) => void) | undefined;
  private onRedirect?: ((url: string) => void) | undefined;
  private subscription: { url: string; unsubscribe: () => void } | undefined;
  writing: Promise<void> | undefined;
  // Set while the next completed read is to replace edits whose save was
  // refused.
  private discardRefusedText = false;

  @tracked private innerState: FileResource = {
    state: 'loading',
  };

  @service declare private loaderService: LoaderService;
  @service declare private network: NetworkService;
  @service declare private messageService: MessageService;
  @service declare private cardService: CardService;
  @service declare private openFileSaves: OpenFileSavesService;
  @service declare private recentFilesService: RecentFilesService;
  @service declare private operatorModeStateService: OperatorModeStateService;
  @service declare private realm: RealmService;
  @service declare private store: StoreService;

  constructor(owner: Owner) {
    super(owner);
    registerDestructor(this, () => {
      if (this.subscription) {
        this.subscription.unsubscribe();
        this.subscription = undefined;
      }
    });
  }

  private setSubscription(
    realmURL: string,
    callback: (ev: RealmEventContent) => void,
  ) {
    if (this.subscription && this.subscription.url !== realmURL) {
      this.subscription.unsubscribe();
      this.subscription = undefined;
    }

    if (!this.subscription) {
      this.subscription = {
        url: realmURL,
        unsubscribe: this.messageService.subscribe(realmURL, callback),
      };
    }
  }

  modify(_positional: never[], named: Args['named']) {
    let { url, onStateChange, onRedirect } = named;

    if (url !== this._url) {
      this.discardRefusedText = false;
    }
    this._url = url;
    this.onStateChange = onStateChange;
    this.onRedirect = onRedirect;

    // Subscribe to realm events BEFORE the first fetch so a 404 result
    // (e.g. the AI assistant navigates code-submode to a file it just
    // created, before realm indexing has caught up) can still be recovered
    // when the realm subsequently broadcasts an `index/incremental` event
    // for this URL. Without this, the success-branch `setSubscription`
    // below at the end of `read` is never reached on the 404 path, leaving
    // the resource permanently in `not-found` despite the realm having
    // since delivered the file.
    let realmId = this.realm.realmOf(rri(url));
    if (realmId) {
      this.setSubscription(realmId, this.onRealmInvalidation);
    } else {
      // No early subscription possible — the realm service hasn't yet
      // discovered the realm that owns this URL. Recovery from an initial
      // 404 then depends on the success-branch `setSubscription` inside
      // `read`, which only fires if the fetch eventually succeeds.
      log.debug(
        `FileResource: no known realm for ${url} at modify-time; deferring subscription to read-success branch`,
      );
    }

    this.read.perform();
  }

  private updateState(newState: FileResource): void {
    let prevState = this.innerState;
    this.innerState = newState;
    if (this.onStateChange && this.innerState.state !== prevState.state) {
      this.onStateChange(this.innerState.state);
    }
    if (this.innerState.state === 'ready') {
      this.recentFilesService.addRecentFileUrl(this.innerState.url);
      if (this.onRedirect && this._url != this.innerState.url) {
        // code below handles redirect returned by the realm server
        // this updates code path to be in-sync with the file.url
        // For example, when inputting `experiments/author` will redirect to `experiments/author.gts`
        this.onRedirect(this.innerState.url);
      }
    }
  }

  // `keepLatestTask`, not `restartableTask`: when an invalidation event
  // arrives while a read is in flight, we want the in-flight read to
  // complete and the event-driven reload to run AFTER it. Restarting
  // here would cancel the in-flight task, and the cancelled task's
  // awaited fetch would later throw TaskCancelation at the `await` —
  // catching that as a real fetch failure would overwrite the fresh
  // task's `state: 'ready'` with `state: 'not-found'` whenever the
  // cancelled response happened to land after the restart's response.
  // Queuing the latest extra perform keeps state writes sequential.
  private read = keepLatestTask(async (opts?: { force?: boolean }) => {
    let url = this._url;
    let id = this.network.virtualNetwork.unresolveURL(url);
    let response: Response;
    let buffer: ArrayBuffer;
    try {
      // A read that overlaps a save of the same file can answer with the text
      // from before it, so it waits for the save, and one a save started
      // during is made again.
      let lastSave: Promise<void> | undefined;
      do {
        lastSave = this.openFileSaves.lastSave(id);
        await lastSave;
        response = await this.network.authedFetch(url, {
          headers: { Accept: SupportedMimeType.CardSource },
        });
        buffer = response.ok
          ? await response.arrayBuffer()
          : new ArrayBuffer(0);
      } while (this.openFileSaves.lastSave(id) !== lastSave);

      if (!response.ok) {
        log.error(
          `Could not get file ${this._url}, status ${response.status}: ${
            response.statusText
          } - ${await response.text()}`,
        );
        if (response.status === 404 && this.discardRefusedText) {
          this.endRefusal(id, true);
        }
        if (this.showRefusedText(id, response.status === 404)) {
          return;
        }
        if (response.status === 404) {
          this.updateState({ state: 'not-found', url: rri(this._url) });
        } else {
          this.updateState({ state: 'server-error', url: rri(this._url) });
        }
        return;
      }
    } catch (err: any) {
      if (didCancel(err)) {
        throw err;
      }
      log.error(`Could not get file ${this._url}, err: ${err.message}`);
      if (this.showRefusedText(id, false)) {
        return;
      }
      this.updateState({ state: 'not-found', url: rri(this._url) });
      return;
    }

    let lastModified = response.headers.get('last-modified') || undefined;
    let etag = response.headers.get('etag') || undefined;

    // The short-circuit skips a no-op state update when nothing has changed.
    // Three guards all have to hold:
    //   1. Same URL as the prior state. Last-Modified is only unix-second
    //      precision (formatRFC7231(fileRef.lastModified * 1000) where
    //      fileRef.lastModified is unixTime(Date.now()) in both the
    //      node-realm and in-memory test adapters), so two DIFFERENT files
    //      written within the same wall-clock second carry identical
    //      headers — without the URL guard, navigating between such files
    //      would leave innerState pointing at the prior file.
    //   2. Same version as the prior state, for the same reason: a rewrite
    //      of one file within the second keeps its Last-Modified.
    //   3. force !== true. An invalidation-driven read passes force: true
    //      because the realm has authoritatively told us the file changed,
    //      which outranks our cached timestamp — same reason same-second
    //      rewrites of the SAME file would otherwise be skipped.
    if (
      !opts?.force &&
      lastModified &&
      this.innerState.state === 'ready' &&
      this.innerState.url === rri(response.url) &&
      this.innerState.version.etag === etag &&
      this.innerState.lastModified === lastModified
    ) {
      return;
    }

    let realmURL = response.headers.get('x-boxel-realm-url');

    if (!realmURL) {
      throw new Error('Missing x-boxel-realm-url header in response.');
    }

    let size = buffer.byteLength;
    let content = decodeUtf8(buffer);

    let rawName = response.url.split('/').pop();

    this.updateState(
      this.readyState({
        lastModified,
        realmURL,
        content,
        name: rawName ? decodeURIComponent(rawName) : rawName!,
        size,
        url: rri(response.url),
        version: { etag },
      }),
    );
    if (this.discardRefusedText) {
      this.endRefusal(id, false);
    }

    this.setSubscription(realmURL, this.onRealmInvalidation);
  });

  private readyState(
    file: Omit<Ready, 'state' | 'write' | 'loadNewerVersion'>,
  ): Ready {
    let self = this;
    return {
      ...file,
      state: 'ready',
      write(content: string, opts?: WriteOptions) {
        self.writing = self.writeTask
          .unlinked() // If the component which performs this task from within another task is destroyed, for example the "add field" modal, we want this task to continue running
          .perform(this, content, opts);
        return self.writing;
      },
      loadNewerVersion: () => this.replaceRefusedText(),
    };
  }

  private resetLoaderForNewerModule(url: string) {
    if (
      hasExecutableExtension(url) &&
      this.loaderService.loader.isModuleLoaded(url)
    ) {
      this.loaderService.resetLoader({
        clearFetchCache: true,
        reason: 'file-resource-external-invalidation',
        codeChange: true,
      });
    }
  }

  // Keeps, or puts, refused edits in the editor when their file can't be read,
  // so they can still be saved. Answers whether there are any.
  private showRefusedText(
    id: RealmResourceIdentifier,
    isDeleted: boolean,
  ): boolean {
    let content = this.openFileSaves.refusedText(id);
    if (content === undefined) {
      return false;
    }
    let url = rri(this._url);
    if (this.innerState.state === 'ready' && this.innerState.url === url) {
      if (isDeleted && !this.innerState.isDeleted) {
        this.updateState({ ...this.innerState, isDeleted });
      }
      return true;
    }
    let realmId = this.realm.realmOf(url);
    if (!realmId) {
      return false;
    }
    this.updateState(
      this.readyState({
        content,
        isDeleted,
        lastModified: undefined,
        name: decodedLastSegmentOfIdentifier(url),
        realmURL: this.network.virtualNetwork.toURL(realmId).href,
        size: utf8ByteLength(content),
        url,
        version: { etag: undefined },
      }),
    );
    return true;
  }

  private endRefusal(id: RealmResourceIdentifier, isDeleted: boolean) {
    let url = this._url;
    this.discardRefusedText = false;
    this.openFileSaves.discardRefusedText(id, isDeleted, () => {
      // The edits of a deleted file left no editor to show them in.
      if (this._url === url && this.innerState.state !== 'ready') {
        this.read.perform({ force: true });
      }
    });
  }

  private async replaceRefusedText() {
    let url = this._url;
    this.discardRefusedText = true;
    this.resetLoaderForNewerModule(url);
    try {
      await this.read.perform({ force: true });
    } catch (error) {
      // A read asked for by a realm event took this one's place, and discards
      // the edits instead.
      if (didCancel(error)) {
        return;
      }
      throw error;
    }
    let id = this.network.virtualNetwork.unresolveURL(url);
    if (this.openFileSaves.refusedText(id) !== undefined) {
      this.discardRefusedText = false;
      throw new Error(`Could not load the newer version of ${url}`);
    }
  }

  // Whether a write under this request id leaves this resource needing to
  // re-read its file.
  private reloadsForRequest(
    clientRequestId: string | null | undefined,
    normalizedURL: string,
  ): boolean {
    let reloadFile = false;
    if (!clientRequestId || clientRequestId.startsWith('instance:')) {
      reloadFile = true;
      realmEventsLogger.debug(
        `reloading file resource ${normalizedURL} because realm event has ${!clientRequestId ? 'no clientRequestId' : 'clientRequestId from instance editor'}`,
      );
    } else if (
      clientRequestId.startsWith('editor:') ||
      clientRequestId.startsWith('editor-with-instance:')
    ) {
      if (this.cardService.clientRequestIds.has(clientRequestId)) {
        realmEventsLogger.debug(
          `ignoring because request id is contained in known clientRequestIds`,
          clientRequestId,
        );
      } else {
        reloadFile = true;
        realmEventsLogger.debug(
          `reloading file resource ${normalizedURL} because request id is ${clientRequestId}, not contained within known clientRequestIds`,
          Object.keys(this.cardService.clientRequestIds),
        );
      }
    } else if (
      clientRequestId.startsWith('bot-patch:') ||
      // create-file writes originate from this host (cardService.saveSource
      // with saveType 'create-file' — the path WriteTextFileTool uses)
      // but the FileResource may not yet have any content because its first
      // fetch raced indexing and 404'd. The clientRequestId being in
      // cardService.clientRequestIds does NOT imply we already have the
      // content (unlike the editor: case), so we still need to reload.
      clientRequestId.startsWith('create-file:')
    ) {
      reloadFile = true;
      realmEventsLogger.debug(
        `reloading file resource ${normalizedURL} because request id is ${clientRequestId}`,
      );
    } else if (!this.cardService.clientRequestIds.has(clientRequestId)) {
      // A write this host didn't make, from a client that names its writes
      // (boxel-cli, the connector), is as external as one that names none.
      reloadFile = true;
      realmEventsLogger.debug(
        `reloading file resource ${normalizedURL} because request id ${clientRequestId} is not one this host sent`,
      );
    }
    return reloadFile;
  }

  private onRealmInvalidation = (event: RealmEventContent): void => {
    if (
      event.eventName !== 'index' ||
      // we wait specifically for the index complete event ("incremental") so
      // that the subsequent index read retrieves the latest contents of the file
      event.indexType !== 'incremental'
    ) {
      return;
    }
    let normalize = (raw: string) =>
      raw.endsWith('.json') ? raw.replace(/\.json$/, '') : raw;
    // A pass too large to list what it invalidated may have changed any file
    // of the realm, so it names this resource's file — this subscription is
    // to the file's own realm — unless the file is a module and the event's
    // list of invalidated modules leaves it out.
    let invalidations: string[];
    if ('realmWide' in event) {
      let url = normalize(this._url);
      let unchangedModule =
        hasExecutableExtension(url) &&
        event.invalidatedModules !== undefined &&
        !event.invalidatedModules.includes(url);
      invalidations = unchangedModule ? [] : [url];
    } else {
      invalidations = event.invalidations;
    }
    if (!Array.isArray(invalidations)) {
      return;
    }
    // Match invalidations against both the currently-requested URL
    // (`this._url`, kept current by `modify`) and the URL the resource
    // most recently loaded into `innerState`. Both are necessary
    // because:
    //   - `innerState.url` may be a realm-canonicalized form of `_url`
    //     (e.g. `experiments/author` redirects to `experiments/author.gts`)
    //     and the realm emits invalidations for the canonical form.
    //   - During a transition (modify called with a new URL while
    //     innerState still holds a prior file), `innerState.url` is
    //     stale; only `_url` reflects what the caller is asking for —
    //     dropping the event here would orphan the new file.
    let candidates = new Set<string>([normalize(this._url)]);
    if (this.innerState.state !== 'loading') {
      candidates.add(normalize(this.innerState.url));
    }
    let normalizedURL = invalidations.find((inv) => candidates.has(inv));

    if (normalizedURL) {
      realmEventsLogger.trace(
        `file resource ${normalizedURL} processing invalidation`,
        event,
      );

      // A pass shared with other writers is announced once, under one
      // writer's id, so the writers that changed this file are found in its
      // coalesced writes instead. Any one of them that calls for a re-read
      // gets one. A file none of them changed falls back to the id the event
      // was announced under, as a single writer's event does.
      let requestIds = (event.coalescedWrites ?? [])
        .filter(
          ({ changed }) => changed === null || changed.includes(normalizedURL),
        )
        .map(({ clientRequestId }) => clientRequestId);
      if (requestIds.length === 0) {
        requestIds = [event.clientRequestId ?? null];
      }
      let reloadFile = requestIds.some((clientRequestId) =>
        this.reloadsForRequest(clientRequestId, normalizedURL),
      );

      if (reloadFile) {
        // Mirrors the store's invalidation path: only reset the loader when
        // the rewritten module has actually been imported (which includes
        // entries cached as `state: 'broken'`). Resetting unconditionally
        // would clone the whole loader on every external write — including
        // boxel-cli writes for modules the host never loaded — and drop
        // unrelated loaded modules. clearFetchCache is required because
        // the module endpoint's ETag is keyed on unix-second-granularity
        // `lastModified`; without it, a write landing in the same second
        // as the prior fetch can be served as a 304 with the old broken
        // body. The store only covers realms it subscribed to (i.e. ones
        // it loaded a card instance from), so code-mode-only browsing of
        // a .gts whose realm has no loaded instance relies on this path.
        this.resetLoaderForNewerModule(normalizedURL);
        this.read.perform({ force: true });
      }
    }
  };

  writeTask = task(
    async (state: Ready, content: string, opts?: WriteOptions) => {
      // `state` is this resource, whose getters answer for whichever file is
      // open by the time they are read.
      let fileURL = this._url;
      let { url, name, realmURL, write, loadNewerVersion } = state;
      let version = opts?.version ?? state.version;
      // Capture before saveSource which may call resetLoader(), replacing
      // the loader with a fresh clone that has no loaded modules.
      let moduleWasLoaded =
        opts?.flushLoader && this.loaderService.loader.isModuleLoaded(fileURL);
      let onSaved = (response: Response) => {
        // A rendered card only picks up new code when the store re-establishes
        // it: a card resource reads the store, not the loader, so flushing the
        // loader alone leaves an open preview on the superseded class. The
        // realm's index event drives a second, later pass, but waiting for it
        // would hold the preview stale until indexing completes — and gating
        // this pass on the store's realm subscription would withhold it exactly
        // when a preview is on screen, since an open playground is itself what
        // subscribes the realm. The moduleWasLoaded gate is the one that
        // belongs here: a write to a module nothing imported has no rendered
        // consumers to refresh.
        if (moduleWasLoaded) {
          this.store.refreshReferencesForCodeChange('file write', {
            triggerModule: fileURL,
            realm: realmURL,
          });
        }
        if (this._url !== fileURL) {
          return;
        }
        if (this.innerState.state === 'not-found') {
          // TODO think about the "unauthorized" scenario
          throw new Error(
            'this should be impossible--we are creating the specified path',
          );
        }
        let size = utf8ByteLength(content);

        this.updateState({
          state: 'ready',
          content,
          lastModified: response.headers.get('last-modified') || undefined,
          url,
          name,
          size,
          version,
          write,
          loadNewerVersion,
          realmURL,
        });
        // The realm names no version when it may have stored something other
        // than the text it was sent.
        if (!response.headers.get('etag')) {
          this.read.perform({ force: true });
        }
      };
      let id = this.network.virtualNetwork.unresolveURL(fileURL);
      await this.openFileSaves.save(id, content, version, {
        saveType: opts?.saveType,
        resetLoader: opts?.flushLoader,
        clientRequestId: opts?.clientRequestId,
        overwrite: opts?.overwrite,
        onSaved,
      });
    },
  );

  get state() {
    return this.innerState.state;
  }

  get content() {
    return (this.innerState as Ready).content;
  }

  get name() {
    return (this.innerState as Ready).name;
  }

  get url() {
    return (this.innerState as Ready).url;
  }

  get size() {
    return (this.innerState as Ready).size;
  }

  get isBinary() {
    return isBinary(this.content);
  }

  get isDeleted() {
    return (this.innerState as Ready).isDeleted;
  }

  get lastModified() {
    return (this.innerState as Ready).lastModified;
  }

  get lastModifiedAsDate() {
    let rfc7321Date = (this.innerState as Ready).lastModified;
    if (!rfc7321Date) {
      return;
    }
    // This is RFC-7321 format which is the last modified date format used in HTTP headers
    return parse(
      rfc7321Date.replace(/ GMT$/, 'Z'),
      'EEE, dd MMM yyyy HH:mm:ssX',
      new Date(),
    );
  }

  get realmURL() {
    return (this.innerState as Ready).realmURL;
  }

  get version() {
    return (this.innerState as Ready).version;
  }

  get write() {
    return (this.innerState as Ready).write;
  }

  get loadNewerVersion() {
    return (this.innerState as Ready).loadNewerVersion;
  }
}

export function file(parent: object, args: () => Args['named']): FileResource {
  return _FileResource.from(parent, () => ({
    named: args(),
  })) as unknown as FileResource;
}

export function isReady(f: FileResource | undefined): f is Ready {
  return f?.state === 'ready';
}

// This is a neat trick to test if a binary file was decoded as a string that
// works pretty well: https://stackoverflow.com/a/49773659. \ufffd is a special
// character called a "replacement character" that will appear when you try to
// decode a binary file as a string in javascript.
function isBinary(content: string) {
  return /\ufffd/.test(content);
}
