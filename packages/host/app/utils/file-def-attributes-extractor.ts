import { isEqual } from 'lodash-es';

import {
  baseRef,
  CardError,
  identifyLineage,
  internalKeyFor,
  isCardError,
  SupportedMimeType,
  unixTime,
  type CodeRef,
  type QueryFieldMeta,
  type RenderError,
  type ResolvedCodeRef,
  type ToolContext,
} from '@cardstack/runtime-common';
import { getFieldDefinitions } from '@cardstack/runtime-common/definitions';
import {
  runExtractChain,
  type FileDefExtractResult,
} from '@cardstack/runtime-common/file-extract/extract-chain';

import { scheduleNativeTimeout } from './render-timer-stub';

import type LoaderService from '../services/loader-service';
import type NetworkService from '../services/network';
import type { createAuthErrorGuard } from './auth-error-guard';
import type { BaseDef } from '@cardstack/base/card-api';
import type * as CardAPI from '@cardstack/base/card-api';

// The waits between tries of a read that failed. They cover a failure that is
// over in a moment. One that lasts longer is an error of the extract, and the
// indexer reads the file again minutes later (`fileReadFailure`).
const READ_RETRY_DELAYS_MS = [250, 1000];

// A try that took longer than this to fail isn't followed by another. A server
// that answers a database timeout with a 500 takes 10 s to do it, and the
// extract shares the render's timeout with the card it belongs to, so waiting
// that out again could cost the card its finished result too.
const READ_RETRY_MAX_TRY_MS = 2000;

export type FileDefExport = {
  extractAttributes: (
    url: string,
    getStream: () => Promise<unknown>,
    options?: {
      contentHash?: string;
      contentSize?: number;
      toolContext?: ToolContext;
      fileSizeLimitBytes?: number;
    },
  ) => Promise<any>;
};
export type FileDefModule = Record<string, FileDefExport | undefined>;
export type FileDefConstructor = {
  extractAttributes?: FileDefExport['extractAttributes'];
};
export { buildFileResource } from '@cardstack/runtime-common/file-extract/extract-chain';
export type { FileDefExtractResult };

export class FileDefAttributesExtractor {
  #loaderService: LoaderService;
  #network: NetworkService;
  #authGuard?: ReturnType<typeof createAuthErrorGuard>;
  #fileURL: string;
  #fileDefCodeRef: ResolvedCodeRef;
  #baseFileDefCodeRef: ResolvedCodeRef;
  #contentHash: string | undefined;
  #contentSize: number | undefined;
  #lastModified: number | undefined;
  #createdAt: number | undefined;
  // Timestamps read off the file response when this extractor fetched the
  // bytes itself; the fallback for a caller that supplied none.
  #headerLastModified: number | undefined;
  #headerCreatedAt: number | undefined;
  #fileSizeLimitBytes: number | undefined;
  #fileBytes: Uint8Array | undefined;
  #buildError: (url: string, error: unknown) => RenderError;
  #toolContext: ToolContext | undefined;
  #cancelAttempt: (() => Promise<void>) | undefined;
  // Why a read of the file failed, once one has.
  #readError: CardError | undefined;

  constructor({
    loaderService,
    network,
    authGuard,
    fileURL,
    fileDefCodeRef,
    baseFileDefCodeRef,
    contentHash,
    contentSize,
    lastModified,
    createdAt,
    fileSizeLimitBytes,
    fileBytes,
    buildError,
    toolContext,
  }: {
    loaderService: LoaderService;
    network: NetworkService;
    authGuard?: ReturnType<typeof createAuthErrorGuard>;
    fileURL: string;
    fileDefCodeRef: ResolvedCodeRef;
    baseFileDefCodeRef: ResolvedCodeRef;
    contentHash: string | undefined;
    contentSize: number | undefined;
    // The file's server-side timestamps (epoch seconds), stamped onto the
    // resource's `meta` so a FileDef hydrated from it reports them the way
    // one hydrated from a served file-meta document does. The indexing path
    // supplies the values its index row carries; a caller without them gets
    // the file response's `last-modified` / `x-created` headers instead, when
    // the extract fetched the file.
    lastModified?: number;
    createdAt?: number;
    // The realm's configured file-size ceiling. Threaded through to each leaf
    // `extractAttributes` so a format that parses bytes at index time (the 3D
    // model defs) caps that work at the same limit the write path enforces,
    // rather than a hard-coded default.
    fileSizeLimitBytes?: number;
    fileBytes?: Uint8Array;
    buildError: (url: string, error: unknown) => RenderError;
    // Owner-carrying context that index-time tool schema generation
    // constructs tool classes with (see SkillFrontmatterField.fromFrontmatter).
    // Only the indexing path (the file-extract render route) provides one:
    // schema generation loads each tool's module, which the interactive
    // extract paths (room file attach, the store's direct fallback) shouldn't
    // pay for — their consumers generate schemas on demand instead.
    toolContext?: ToolContext;
  }) {
    this.#loaderService = loaderService;
    this.#network = network;
    this.#authGuard = authGuard;
    this.#fileURL = fileURL;
    this.#fileDefCodeRef = fileDefCodeRef;
    this.#baseFileDefCodeRef = baseFileDefCodeRef;
    this.#contentHash = contentHash;
    this.#contentSize = contentSize;
    this.#lastModified = lastModified;
    this.#createdAt = createdAt;
    this.#fileSizeLimitBytes = fileSizeLimitBytes;
    this.#fileBytes = fileBytes;
    this.#buildError = buildError;
    this.#toolContext = toolContext;
  }

  async extract(): Promise<FileDefExtractResult> {
    let fileDefModule = await this.#loaderService.loader.import<FileDefModule>(
      this.#fileDefCodeRef.module,
    );
    let FileDefKlass = fileDefModule[this.#fileDefCodeRef.name] as
      | FileDefConstructor
      | undefined;
    let baseFileDefModule =
      await this.#loaderService.loader.import<FileDefModule>(
        this.#baseFileDefCodeRef.module,
      );
    let BaseFileDef = baseFileDefModule[
      this.#baseFileDefCodeRef.name
    ] as FileDefConstructor;
    if (!BaseFileDef?.extractAttributes) {
      return {
        status: 'error',
        searchDoc: null,
        deps: [this.#fileDefCodeRef.module, this.#baseFileDefCodeRef.module],
        error: this.#buildError(
          this.#fileURL,
          new Error('Base FileDef module did not export extractAttributes'),
        ),
      };
    }

    let deps = [this.#fileDefCodeRef.module];
    let priorErrors: unknown[] = [];
    if (!FileDefKlass) {
      priorErrors.push(
        new Error('FileDef module did not export extractAttributes'),
      );
    }

    let chain: FileDefConstructor[] = [];
    if (FileDefKlass) {
      let current: FileDefConstructor | undefined = FileDefKlass;
      while (current && current !== BaseFileDef) {
        chain.push(current);
        let next = Object.getPrototypeOf(current) as
          | FileDefConstructor
          | undefined;
        if (!next || next === current) {
          break;
        }
        current = next;
      }
    }
    if (!chain.includes(BaseFileDef)) {
      if (
        this.#fileDefCodeRef.module !== this.#baseFileDefCodeRef.module ||
        this.#fileDefCodeRef.name !== this.#baseFileDefCodeRef.name
      ) {
        deps.push(this.#baseFileDefCodeRef.module);
      }
      chain.push(BaseFileDef);
    }

    return await runExtractChain({
      fileURL: this.#fileURL,
      fileDefCodeRef: this.#fileDefCodeRef,
      steps: chain.map((klass) => ({
        extract: klass.extractAttributes
          ? (url, getStream, options) =>
              klass.extractAttributes!(url, getStream, options)
          : undefined,
        missingMessage:
          klass === BaseFileDef
            ? 'Base FileDef module did not export extractAttributes'
            : 'FileDef module did not export extractAttributes',
        label: (klass as any).displayName ?? (klass as any).name ?? 'unknown',
        types: () => getTypes(klass),
        displayNames: () => getDisplayNames(klass),
        queryFieldDefs: () => this.extractQueryFieldDefs(klass),
      })),
      deps,
      priorErrors,
      getStream: this.#getStreamForAttempt,
      options: {
        contentHash: this.#contentHash,
        contentSize: this.#contentSize,
        fileSizeLimitBytes: this.#fileSizeLimitBytes,
        toolContext: this.#toolContext,
      },
      afterAttempt: async () => {
        await this.#cancelAttempt?.();
        this.#cancelAttempt = undefined;
      },
      stopError: () => this.#readError,
      timestamps: () => ({
        lastModified: this.#lastModified ?? this.#headerLastModified,
        createdAt: this.#createdAt ?? this.#headerCreatedAt,
      }),
      buildError: (url, error) => this.#buildError(url, error),
      typeKey: (type) =>
        internalKeyFor(type, undefined, this.#network.virtualNetwork),
    });
  }

  // Every attempt owns a fresh response. A tee or buffered retry would retain
  // unread bytes from a large file. Keep a cancellation handle independently
  // of the stream the extractor may lock, so failures also release the body.
  #getStreamForAttempt = async (): Promise<
    ReadableStream<Uint8Array> | Uint8Array
  > => {
    await this.#cancelAttempt?.();
    this.#cancelAttempt = undefined;
    if (this.#fileBytes) return this.#fileBytes;
    let response = await this.#fetch();
    if (!response.body) return new Uint8Array(await response.arrayBuffer());
    let reader = response.body.getReader();
    let released = false;
    let release = () => {
      if (!released) {
        released = true;
        reader.releaseLock();
      }
    };
    let noteReadError = (error: unknown) => this.#noteReadError(error);
    this.#cancelAttempt = async () => {
      if (released) return;
      try {
        await reader.cancel();
      } catch {
        /* The response may already have failed. */
      } finally {
        release();
      }
    };
    return new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          try {
            let { done, value } = await reader.read();
            if (done) {
              release();
              controller.close();
            } else controller.enqueue(value);
          } catch (err) {
            release();
            noteReadError(err);
            controller.error(err);
          }
        },
        cancel: async () => {
          if (released) return;
          try {
            await reader.cancel();
          } finally {
            release();
          }
        },
      },
      { highWaterMark: 0 },
    );
  };

  async #fetch(): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      let startedAt = performance.now();
      try {
        return await this.#fetchOnce();
      } catch (error) {
        let delay = READ_RETRY_DELAYS_MS[attempt];
        let failedSlowly =
          performance.now() - startedAt > READ_RETRY_MAX_TRY_MS;
        if (
          delay === undefined ||
          failedSlowly ||
          !this.#isWorthRetrying(error, attempt)
        ) {
          this.#noteReadError(error);
          throw error;
        }
        await new Promise<void>((resolve) =>
          scheduleNativeTimeout(resolve, delay),
        );
      }
    }
  }

  // Whether the same read can succeed a moment later: the server or the network
  // failed it, or it was refused. Every 401 or 403 counts, because the auth
  // guard can fail a read with a refusal that another request met before it.
  // When the refusal is the read's own, the guard throws it once more in place
  // of the second try, so the realm is asked twice. A network failure is tried
  // again once, which is enough for a dropped connection. A server that is down
  // refuses every file of the pass, and is down for longer than the waits. A
  // 404 isn't tried again: when the file is there and the server doesn't see it
  // yet, that lasts up to a minute.
  #isWorthRetrying(error: unknown, attempt: number): boolean {
    if (!isCardError(error)) {
      return attempt === 0;
    }
    return (
      !error.sessionExpired &&
      (error.status >= 500 || Boolean(this.#authGuard?.isAuthError(error)))
    );
  }

  async #fetchOnce(): Promise<Response> {
    let response: Response;
    try {
      let request = new Request(this.#fileURL, {
        method: 'GET',
        headers: {
          Accept: SupportedMimeType.CardSource,
        },
      });
      if (this.#authGuard) {
        response = await this.#authGuard.race(() =>
          this.#network.authedFetch(request),
        );
      } else {
        response = await this.#network.authedFetch(request);
      }
    } catch (error) {
      console.warn('file extract fetch failed', {
        fileURL: this.#fileURL,
        error,
      });
      throw error;
    }
    if (!response.ok) {
      console.warn('file extract fetch returned non-ok', {
        fileURL: this.#fileURL,
        status: response.status,
      });
      throw await CardError.fromFetchResponse(this.#fileURL, response);
    }
    // A file response carries the realm's `last-modified` (and, when the
    // realm knows it, `x-created`) header. Keep them as the fallback
    // timestamps for the resource, in the epoch-seconds form the index holds.
    this.#headerLastModified = headerEpochSeconds(
      response.headers.get('last-modified'),
    );
    this.#headerCreatedAt = headerEpochSeconds(
      response.headers.get('x-created'),
    );
    return response;
  }

  // Records why a read failed, so the extract ends with that error. Any failure
  // but a refusal is marked as one that may pass. A 404 is too: the indexer
  // read the file just before this, so it was removed since, or this server
  // doesn't see it yet, and reading it again tells which.
  #noteReadError(error: unknown) {
    let readError = isCardError(error)
      ? error
      : new CardError(
          `unable to fetch ${this.#fileURL}: ${(error as Error)?.message ?? error}`,
          { id: this.#fileURL, status: 502 },
        );
    if (![401, 403].includes(readError.status)) {
      readError.fileReadFailure = true;
    }
    this.#readError ??= readError;
  }

  // Extract query field definitions (linksTo/linksToMany with a query) from
  // the FileDef class so they can be stored in the index and used at serve
  // time without a runtime definition lookup.
  private async extractQueryFieldDefs(
    klass: FileDefConstructor,
  ): Promise<Record<string, QueryFieldMeta> | undefined> {
    try {
      let cardApiModule = await this.#loaderService.loader.import<
        typeof CardAPI
      >('@cardstack/base/card-api');
      let { fields, fieldDefs } = getFieldDefinitions(
        cardApiModule,
        klass as unknown as typeof BaseDef,
      );
      let result: Record<string, QueryFieldMeta> = {};
      for (let [name, defId] of Object.entries(fields)) {
        let def = fieldDefs[defId];
        if (!def) {
          continue;
        }
        if (
          def.query &&
          (def.type === 'linksTo' || def.type === 'linksToMany')
        ) {
          result[name] = {
            type: def.type,
            query: def.query,
            fieldOrCard: def.fieldOrCard,
          };
        }
      }
      return Object.keys(result).length > 0 ? result : undefined;
    } catch (err) {
      console.warn(
        `[file-extract] Failed to extract query field defs for ${this.#fileURL}:`,
        err,
      );
      return undefined;
    }
  }
}

// `BaseDef` is the final element, matching the card-side getTypes
// (routes/render/meta.ts) so a `{ type: baseRef }` filter spans file and card
// rows. getDisplayNames below intentionally leaves it out.
export function getTypes(klass: FileDefConstructor): CodeRef[] {
  return identifyLineage(klass as unknown as typeof BaseDef).map(
    ({ ref }) => ref,
  );
}

// Each level's `static displayName` in the FileDef subclass chain (e.g.
// `MarkdownDef.displayName === 'Markdown'`), or its class name without one.
// Mirrors the card-side getDisplayNames in routes/render/meta.ts so the same
// `boxel_index.display_names` semantics apply to file rows.
export function getDisplayNames(klass: FileDefConstructor): string[] {
  return identifyLineage(klass as unknown as typeof BaseDef)
    .filter(({ ref }) => !isEqual(ref, baseRef))
    .map(({ card }) => card.displayName || card.name)
    .filter(Boolean);
}

// An RFC 7231 date header as epoch seconds — the form every producer of a
// file-meta resource stamps — or undefined when absent or unparseable.
function headerEpochSeconds(value: string | null): number | undefined {
  if (!value) {
    return undefined;
  }
  let ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : unixTime(ms);
}
