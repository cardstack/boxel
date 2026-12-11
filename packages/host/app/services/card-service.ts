import type Owner from '@ember/owner';
import Service, { service } from '@ember/service';

import { timeout } from 'ember-concurrency';
import { v4 as uuidv4 } from 'uuid';

import {
  formattedError,
  isJsonContentType,
  Deferred,
  POLICY_AUDIT_CONFIRMATION_HEADER,
  policyShareAuditFromErrorBody,
  REALM_EVENTS_HEADER,
  SupportedMimeType,
  X_BOXEL_UNCOMPRESSED_LENGTH_HEADER,
  type CardDocument,
  type SingleCardDocument,
  type LooseSingleCardDocument,
  type RealmInfo,
  type Loader,
  type RealmIdentifier,
  type RealmResourceIdentifier,
} from '@cardstack/runtime-common';
import type { AtomicOperation } from '@cardstack/runtime-common/atomic-document';
import { createAtomicDocument } from '@cardstack/runtime-common/atomic-document';
import {
  fileSizeLimitFor,
  validateWriteSize,
  writeSizeTypeOf,
} from '@cardstack/runtime-common/write-size-validation';

import LimitedSet from '../lib/limited-set';

// How long a card document a write's answer brought waits for the reload it
// is for.
const WRITE_DOCS_KEPT_MS = 3000;
import { unavailableReadRetryDelayMs } from '../lib/retry-after';

import type EnvironmentService from './environment-service';
import type LoaderService from './loader-service';
import type MessageService from './message-service';
import type NetworkService from './network';
import type PolicyAuditConfirmationService from './policy-audit-confirmation';
import type Realm from './realm';
import type SessionService from './session';
import type * as CardAPI from '@cardstack/base/card-api';
import type {
  BaseDef,
  CardDef,
  FieldDef,
  Field,
  SerializeOpts,
} from '@cardstack/base/card-api';
import type { RealmEventContent } from '@cardstack/base/matrix-event';
import type * as Searchable from '@cardstack/base/searchable';

export type CardSaveSubscriber = (
  url: URL,
  content: SingleCardDocument | string,
) => void;

export type SaveType =
  | 'bot-patch'
  | 'editor'
  | 'editor-with-instance'
  | 'create-file'
  | 'copy'
  | 'instance';

export interface SaveSourceOptions {
  resetLoader?: boolean;
  clientRequestId?: string;
}

type CardServiceRequestInit = RequestInit & { clientRequestId?: string };

export default class CardService extends Service {
  @service declare private loaderService: LoaderService;
  @service declare private messageService: MessageService;
  @service declare private network: NetworkService;
  @service
  declare private policyAuditConfirmation: PolicyAuditConfirmationService;
  @service declare private environmentService: EnvironmentService;
  @service declare private realm: Realm;
  @service declare private session: SessionService;

  private subscriber: CardSaveSubscriber | undefined;
  // This error will be used by check-correctness command to report size limit errors
  private sizeLimitError = new Map<string, Error>();
  // For tracking requests during the duration of this service. Used for being able to tell when to ignore an incremental indexing realm event.
  // We want to ignore it when it is a result of our own request so that we don't reload the card and overwrite any unsaved changes made during auto save request and realm event.
  declare private loaderToCardAPILoadingCache: WeakMap<
    Loader,
    Promise<typeof CardAPI>
  >;
  // The searchable-driven search-doc generator lives in its own base module so
  // it stays out of every card's dependency closure; cache it per-loader the
  // same way the card-api module is cached.
  declare private loaderToSearchableLoadingCache: WeakMap<
    Loader,
    Promise<typeof Searchable>
  >;
  declare clientRequestIds: LimitedSet<string>;

  constructor(owner: Owner) {
    super(owner);
    this.resetState();
    this.session.register(this);
  }

  async getAPI(): Promise<typeof CardAPI> {
    let loader = this.loaderService.loader;
    if (!this.loaderToCardAPILoadingCache.has(loader)) {
      let apiPromise = loader.import<typeof CardAPI>(
        '@cardstack/base/card-api',
      );
      this.loaderToCardAPILoadingCache.set(loader, apiPromise);
      return apiPromise;
    }
    return this.loaderToCardAPILoadingCache.get(loader)!;
  }

  async getSearchable(): Promise<typeof Searchable> {
    let loader = this.loaderService.loader;
    if (!this.loaderToSearchableLoadingCache.has(loader)) {
      let searchablePromise = loader.import<typeof Searchable>(
        '@cardstack/base/searchable',
      );
      this.loaderToSearchableLoadingCache.set(loader, searchablePromise);
      return searchablePromise;
    }
    return this.loaderToSearchableLoadingCache.get(loader)!;
  }

  resetState() {
    this.subscriber = undefined;
    this.clientRequestIds = new LimitedSet(250);
    this.loaderToCardAPILoadingCache = new WeakMap();
    this.loaderToSearchableLoadingCache = new WeakMap();
    this.sizeLimitError.clear();
  }

  // used for tests only!
  _onSave(subscriber: CardSaveSubscriber) {
    this.subscriber = subscriber;
  }

  // used for tests only!
  _unregisterSaveSubscriber() {
    this.subscriber = undefined;
  }

  getSizeLimitError(url: string): Error | undefined {
    return this.sizeLimitError.get(url);
  }

  async fetchJSON(
    url: string | URL,
    args?: CardServiceRequestInit,
  ): Promise<CardDocument | undefined> {
    let {
      headers,
      clientRequestId: providedClientRequestId,
      ...argsExceptHeaders
    } = args ?? {
      headers: {},
    };
    let isReadOperation =
      !args ||
      ['GET', 'QUERY', 'OPTIONS'].includes(
        args.method?.toUpperCase?.() ?? '',
      ) ||
      (args.method === 'POST' &&
        (headers as Record<string, string>)?.['X-HTTP-Method-Override'] ===
          'QUERY');

    let requestHeaders = new Headers(headers ?? {});
    if (!isReadOperation) {
      let clientRequestId = providedClientRequestId ?? `instance:${uuidv4()}`;
      this.clientRequestIds.add(clientRequestId);
      requestHeaders.set('X-Boxel-Client-Request-Id', clientRequestId);
    }
    if (!requestHeaders.has('Accept')) {
      requestHeaders.set('Accept', SupportedMimeType.CardJson);
    }
    let requestInit = {
      headers: requestHeaders,
      ...argsExceptHeaders,
    } as RequestInit;
    if (requestInit.method === 'QUERY') {
      requestInit.method = 'POST';
      requestHeaders.set('X-HTTP-Method-Override', 'QUERY');
    }
    let urlString = url instanceof URL ? url.href : url;
    let method = requestInit.method?.toUpperCase?.();
    if (
      !isReadOperation &&
      (method === 'POST' || method === 'PATCH') &&
      requestInit.body
    ) {
      let jsonString =
        typeof requestInit.body === 'string'
          ? requestInit.body
          : JSON.stringify(requestInit.body, null, 2);
      this.validateCardWriteSize(urlString, jsonString);
    }

    let response = isReadOperation
      ? await this.#readWithRetries(url, requestInit)
      : await this.sendWrite(url, requestInit);
    if (!response.ok) {
      let responseText = await response.text();
      let err = new Error(
        `status: ${response.status} -
          ${response.statusText}. ${responseText}`,
      ) as any;

      err.status = response.status;
      err.responseText = responseText;
      err.responseHeaders = response.headers;

      throw err;
    }
    if (response.status !== 204) {
      // A relationship link can point at a non-card URL (e.g. an image);
      // gate on Content-Type so the binary body never reaches JSON.parse.
      let contentType = response.headers.get('content-type');
      if (!isJsonContentType(contentType)) {
        let err = new Error(
          `Expected a card document from ${urlString} but the response content type was ${
            contentType ?? 'unknown'
          }. If this is a relationship link, it likely points at a non-card URL (e.g. an image) rather than a card.`,
        ) as any;
        err.status = response.status;
        err.responseHeaders = response.headers;
        throw err;
      }
      let doc = await response.json();
      // Stamp the document's size (O(1)) so the client-telemetry deserialize
      // hook can report it without re-serializing the whole document to
      // measure it. A compressed response's Content-Length is the compressed
      // length, so its uncompressed length is read instead. Non-enumerable so
      // it never reaches the wire.
      let docBytes = Number(
        response.headers.get(X_BOXEL_UNCOMPRESSED_LENGTH_HEADER) ??
          response.headers.get('content-length') ??
          '',
      );
      if (Number.isFinite(docBytes) && doc && typeof doc === 'object') {
        Object.defineProperty(doc, Symbol.for('boxel-doc-response-bytes'), {
          value: docBytes,
          enumerable: false,
          configurable: true,
        });
      }
      return doc;
    }
    return;
  }

  // `includedScope` is this method's to decide — a caller states its intent
  // with `withLocalResourcesIncluded` and the scope follows — so the parameter
  // does not accept one rather than silently discarding it in the spread below.
  async serializeCard(
    card: CardDef,
    opts?: Omit<SerializeOpts, 'includedScope'> & {
      withLocalResourcesIncluded?: true;
    },
  ): Promise<LooseSingleCardDocument> {
    let api = await this.getAPI();
    if (opts?.includeComputeds) {
      await this.settleQueryBackedFields(api, card);
    }
    // The scope pushes the realm's write-retention rule into the serializer
    // itself: the realm keeps only the primary card plus the local (unsaved,
    // `lid`-bearing) links it co-creates, and discards every already-saved
    // link in `included` — so saved link targets are never serialized here at
    // all, and a card linking into a large resident graph pays nothing for
    // it on save.
    let serialized = api.serializeCard(card, {
      ...opts,
      includedScope: opts?.withLocalResourcesIncluded ? 'local' : 'none',
    });
    if (!opts?.withLocalResourcesIncluded) {
      // includedScope 'none' builds no included; the delete guards the
      // contract against any custom serialize hook that pushes one anyway.
      delete serialized.included;
    }
    return serialized;
  }

  // Asking for computed fields is asking for a document that stands on its own,
  // and a computed reducing over a query-backed relationship cannot answer that
  // on demand: such a relationship holds nothing until its search answers, and
  // being read is what sends that search. A render is spared this because it
  // re-renders when the answer lands. A document is written once, so it would
  // record a rollup of nothing — indistinguishable from a card that genuinely
  // has none. Reading the fields first puts their searches in flight; waiting
  // on the store that owns the card is what makes the values settled by the
  // time they are written.
  private async settleQueryBackedFields(
    api: typeof CardAPI,
    card: CardDef,
  ): Promise<void> {
    let fields = api.getFields(card, { includeComputeds: true });
    let queryBacked = Object.entries(fields).filter(
      ([, field]) => field?.queryDefinition,
    );
    if (queryBacked.length === 0) {
      return;
    }
    for (let [fieldName] of queryBacked) {
      (card as unknown as Record<string, unknown>)[fieldName];
    }
    await api.getStore(card).loaded();
  }

  async getSource(
    url: RealmResourceIdentifier | URL,
    opts?: { signal?: AbortSignal },
  ) {
    let response = await this.network.authedFetch(url, {
      headers: {
        Accept: 'application/vnd.card+source',
      },
      signal: opts?.signal,
    });
    return {
      status: response.status,
      content: await response.text(),
      contentType: response.headers.get('content-type'),
    };
  }

  // Sends a read. A GET the realm turns away for now — a 503 that says when to
  // come back — is sent again after the interval it names, within the bounds
  // `unavailableReadRetryDelayMs` sets. The realm answers a card read that way
  // while the card's type definition is still being rendered, and the render
  // keeps going, so the retry usually finds the definition ready.
  //
  // A render tab does not wait. It holds a prerender slot, which the
  // definition render it would be waiting on may need, so the refusal reaches
  // it at once.
  async #readWithRetries(
    url: string | URL,
    init: RequestInit,
  ): Promise<Response> {
    let isGet = (init.method?.toUpperCase?.() ?? 'GET') === 'GET';
    let inRender =
      (globalThis as unknown as { __boxelRenderContext?: boolean })
        .__boxelRenderContext === true;
    let firstSentAt = Date.now();
    for (let retriesSent = 0; ; retriesSent++) {
      let response = await this.network.authedFetch(url, init);
      if (!isGet || inRender || response.status !== 503) {
        return response;
      }
      let delayMs = unavailableReadRetryDelayMs(
        response.headers.get('Retry-After'),
        retriesSent,
        Date.now() - firstSentAt,
      );
      if (delayMs === undefined) {
        return response;
      }
      await timeout(delayMs);
    }
  }

  // Sends a write. One the realm refuses because it saves a policy change
  // that opens shared keys to people who aren't signed in is shown to the
  // person, and sent again carrying the confirmation once they agree; one
  // they decline answers with the refusal, which the caller reports as it
  // reports any failed save.
  private async sendWrite(
    url: string | URL,
    init: RequestInit,
    opts?: { followWriteEvents?: boolean },
  ): Promise<Response> {
    // When the write left: the cards its answer brings were read after this,
    // and may not hold an edit the tab saved after it.
    let sentAt = performance.now();
    let response = await this.network.authedFetch(url, init);
    if (response.status !== 409) {
      if (opts?.followWriteEvents !== false) {
        this.#followWriteEvents(response, sentAt);
      }
      return response;
    }
    let audit = policyShareAuditFromErrorBody(
      await response
        .clone()
        .json()
        .catch(() => undefined),
    );
    if (!audit || !(await this.policyAuditConfirmation.confirm(audit))) {
      return response;
    }
    let headers = new Headers(init.headers);
    headers.set(POLICY_AUDIT_CONFIRMATION_HEADER, audit.confirmation);
    return await this.network.authedFetch(url, { ...init, headers });
  }

  // A realm with derived fields can keep the index events a write caused for
  // the tab that wrote, and says so with a header naming where to ask. Asked
  // at once, the answer comes when the write's at-once refreshes are done,
  // well before the same events arrive by the realm event stream, and its
  // events are relayed as those would be: the store and the live searches
  // take them up, and the copies that arrive later are dropped. The answer
  // carries the cards the refreshes moved, read as this tab would read them,
  // so the reloads those events start take their documents from it rather
  // than each reading its card. A write that could move no derived field
  // carries no header and costs nothing more.
  #followWriteEvents(response: Response, sentAt: number) {
    // The realm's `WRITE_EVENTS_HEADER`.
    let at = response.ok ? response.headers.get('X-Boxel-Derived-Write') : null;
    if (!at) {
      return;
    }
    let answered = new Deferred<void>();
    // The realm's own events for it wait for the answer: it is
    // `<realm>_derived-write-result?...`.
    let realmURL = at.slice(0, at.indexOf('_derived-write-result'));
    if (realmURL) {
      this.messageService.holdRowCommits(realmURL, answered.promise);
    }
    void (async () => {
      try {
        let answer = await this.network.authedFetch(at, {
          headers: { Accept: SupportedMimeType.JSONAPI },
        });
        if (!answer.ok) {
          return;
        }
        let attributes = (await answer.json())?.data?.attributes;
        let events = attributes?.events;
        if (!Array.isArray(events)) {
          return;
        }
        let until = Date.now() + WRITE_DOCS_KEPT_MS;
        for (let [url, doc] of Object.entries(attributes.cards ?? {})) {
          this.#writeDocs.set(url.replace(/\.json$/, ''), {
            doc: doc as CardDocument,
            until,
            readAt: sentAt,
          });
        }
        for (let event of events as RealmEventContent[]) {
          this.messageService.relayAheadOfHold(event);
        }
      } catch (error) {
        // The same events arrive by the realm event stream.
        console.warn('could not read the events of a write', error);
      } finally {
        answered.fulfill();
      }
    })();
  }

  // Card documents a write's answer brought, by card URL, for the reloads the
  // write's events start. Each is taken once, and only for a short while.
  // `readAt` is the `performance.now()` its write was sent at: the realm read
  // the card some time after that, so the document holds no edit the tab
  // saved after it with certainty.
  #writeDocs = new Map<
    string,
    { doc: CardDocument; until: number; readAt: number }
  >();

  // Whether a write's answer brought a document for this card that is still
  // waiting to be taken.
  hasWriteDoc(id: string): boolean {
    if (this.#writeDocs.size === 0) {
      return false;
    }
    try {
      let url = this.network.virtualNetwork
        .toURL(id)
        .href.replace(/\.json$/, '');
      let held = this.#writeDocs.get(url);
      return held !== undefined && held.until >= Date.now();
    } catch {
      return false;
    }
  }

  // The document a write's answer brought for this card, if one is waiting,
  // with the time its write was sent (see `#writeDocs`). Taken, it is gone.
  takeWriteDoc(id: string): { doc: CardDocument; readAt: number } | undefined {
    if (this.#writeDocs.size === 0) {
      return undefined;
    }
    let now = Date.now();
    for (let [url, held] of this.#writeDocs) {
      if (held.until < now) {
        this.#writeDocs.delete(url);
      }
    }
    let url: string;
    try {
      url = this.network.virtualNetwork.toURL(id).href.replace(/\.json$/, '');
    } catch {
      return undefined;
    }
    let held = this.#writeDocs.get(url);
    this.#writeDocs.delete(url);
    return held ? { doc: held.doc, readAt: held.readAt } : undefined;
  }

  // Identifiers stay in the form the caller holds them in until a request is
  // made; a prefix-form identifier resolves through the virtual network here.
  private toURL(id: RealmResourceIdentifier | RealmIdentifier | URL): URL {
    return id instanceof URL ? id : this.network.virtualNetwork.toURL(id);
  }

  async saveSource(
    id: RealmResourceIdentifier | URL,
    content: string,
    type: SaveType,
    options?: SaveSourceOptions,
  ) {
    try {
      // Resolved inside the try so an identifier that resolves nowhere is
      // reported like any other failed write.
      let url = this.toURL(id);
      this.validateSizeLimit(
        url.href,
        content,
        writeSizeTypeOf(url.href, content),
      );
      let clientRequestId = options?.clientRequestId ?? `${type}:${uuidv4()}`;
      this.clientRequestIds.add(clientRequestId);

      let response = await this.sendWrite(url, {
        method: 'POST',
        headers: {
          Accept: 'application/vnd.card+source',
          'X-Boxel-Client-Request-Id': clientRequestId,
        },
        body: content,
      });

      if (!response.ok) {
        let errorMessage = `Could not write file ${url}, status ${
          response.status
        }: ${response.statusText} - ${await response.text()}`;
        console.error(errorMessage);
        throw new Error(errorMessage);
      }
      this.subscriber?.(url, content);

      if (
        options?.resetLoader &&
        this.loaderService.loader.isModuleLoaded(url.href)
      ) {
        this.loaderService.resetLoader({
          reason: 'source-write',
          codeChange: true,
        });
      }

      return response;
    } catch (e: any) {
      let error = formattedError(undefined, e)?.errors?.[0];
      if (error) {
        throw error;
      }
      throw new Error(e);
    }
  }

  async copySource(
    from: RealmResourceIdentifier | URL,
    to: RealmResourceIdentifier | URL,
    opts?: { clientRequestId?: string },
  ) {
    let fromUrl = this.toURL(from);
    let response = await this.network.authedFetch(fromUrl, {
      method: 'GET',
      headers: {
        Accept: 'application/vnd.card+source',
      },
    });
    // Without this guard an error response's body would be written into the
    // destination as file content and the copy would appear to succeed.
    if (!response.ok) {
      throw new Error(
        `Could not read ${fromUrl.href} for copying: ${
          response.status
        } - ${(await response.text()).slice(0, 500)}`,
      );
    }

    const content = await response.text();
    return await this.saveSource(to, content, 'copy', opts);
  }

  async deleteSource(
    id: RealmResourceIdentifier | URL,
    opts?: { clientRequestId?: string },
  ) {
    let url = this.toURL(id);
    if (opts?.clientRequestId) {
      this.clientRequestIds.add(opts.clientRequestId);
    }
    let response = await this.network.authedFetch(url, {
      method: 'DELETE',
      headers: {
        Accept: 'application/vnd.card+source',
        ...(opts?.clientRequestId
          ? { 'X-Boxel-Client-Request-Id': opts.clientRequestId }
          : {}),
      },
    });

    if (!response.ok) {
      let errorMessage = `Could not delete file ${url}, status ${
        response.status
      }: ${response.statusText} - ${await response.text()}`;
      console.error(errorMessage);
      throw new Error(errorMessage);
    }
    return response;
  }

  async getFields(
    cardOrField: BaseDef,
  ): Promise<{ [fieldName: string]: Field<typeof BaseDef> }> {
    let api = await this.getAPI();
    return api.getFields(cardOrField, { includeComputeds: true });
  }

  async isPrimitive(card: typeof FieldDef): Promise<boolean> {
    let api = await this.getAPI();
    return api.primitive in card;
  }

  async getRealmInfo(card: CardDef): Promise<RealmInfo | undefined> {
    let api = await this.getAPI();
    return card[api.realmInfo];
  }

  async cardsSettled() {
    let api = await this.getAPI();
    await api.flushLogs();
  }

  async executeAtomicOperations(
    operations: AtomicOperation[],
    realm: RealmIdentifier | URL,
    opts?: {
      clientRequestId?: string;
      // False for a write the system makes on its own, such as a scheduled
      // sync of a public realm's content. The realm indexes it as usual but
      // announces nothing to its subscribers, so no open tab resets its loader
      // for a change its user did not ask for (see `REALM_EVENTS_HEADER`).
      realmEvents?: boolean;
      // Answer once the request's own index pass has landed, and not as soon
      // as its files are stored.
      waitForIndex?: boolean;
      // An `update` of a card merges into it: the fields it names replace
      // the card's, and the others are kept. Without this an `update`
      // replaces the card's document.
      mergeUpdates?: boolean;
      // False for a write whose writer takes its events from the realm event
      // stream only, though the realm offers an answer for it.
      followWriteEvents?: boolean;
    },
  ) {
    let realmURL = this.toURL(realm);
    for (let operation of operations) {
      if (operation.data?.type === 'source') {
        let content = operation.data.attributes?.content;
        if (typeof content === 'string') {
          this.validateSizeLimit(operation.href, content, 'file');
        }
      } else if (operation.data?.type === 'card') {
        let jsonString = JSON.stringify(operation.data, null, 2);
        this.validateSizeLimit(operation.href, jsonString, 'card');
      }
    }
    let doc = createAtomicDocument(operations);
    if (opts?.clientRequestId) {
      this.clientRequestIds.add(opts.clientRequestId);
    }
    let query = new URLSearchParams({
      ...(opts?.waitForIndex ? { waitForIndex: 'true' } : {}),
      ...(opts?.mergeUpdates ? { update: 'merge' } : {}),
    }).toString();
    let response = await this.sendWrite(
      `${realmURL.href}_atomic${query ? `?${query}` : ''}`,
      {
        method: 'POST',
        headers: {
          Accept: SupportedMimeType.JSONAPI,
          ...(opts?.clientRequestId
            ? { 'X-Boxel-Client-Request-Id': opts.clientRequestId }
            : {}),
          ...(opts?.realmEvents === false
            ? { [REALM_EVENTS_HEADER]: 'none' }
            : {}),
        },
        body: JSON.stringify(doc),
      },
      { followWriteEvents: opts?.followWriteEvents },
    );
    return response.json();
  }

  // The 512 KB ceiling is a per-card-*file* limit, but a card write POSTs a
  // document whose `included[]` inlines every linked card the tab happens to
  // have resident — and the realm discards every included member that has no
  // `lid` (it keeps only the primary card plus any brand-new, unsaved links it
  // is being asked to create in the same request; see the realm's card POST
  // handler). Measuring the concatenated body would therefore fail a tiny card
  // because of cards it merely links to, so validate each resource that will
  // actually become a file on its own — mirroring the realm's own per-file
  // `assertWriteSize` — rather than the whole request body.
  //
  // The client is deliberately the stricter of the two on one edge: the realm
  // additionally skips (without error) any resource whose `meta.realmURL`
  // names a different realm, so a foreign-realm `lid` side-load is measured
  // here but silently dropped there. That shape is a request defect the realm
  // currently swallows — a co-create the write will never perform — so
  // refusing it client-side over size is acceptable, and matching the skip
  // would mean reproducing a silent-drop behavior rather than a contract.
  private validateCardWriteSize(url: string, body: string) {
    let doc: LooseSingleCardDocument | undefined;
    try {
      doc = JSON.parse(body);
    } catch {
      // Not a JSON document we can split into resources; fall back to holding
      // the whole body to the limit rather than letting an unmeasured write by.
    }
    if (!doc || typeof doc !== 'object' || !doc.data) {
      this.validateSizeLimit(url, body, 'card');
      return;
    }
    // The primary card is always written; an included member is written only
    // when it carries a `lid` (an unsaved link created alongside this card).
    let resources = [
      doc.data,
      ...(doc.included ?? []).filter(
        (resource) => typeof (resource as { lid?: unknown }).lid === 'string',
      ),
    ];
    for (let resource of resources) {
      this.validateSizeLimit(
        url,
        JSON.stringify({ data: resource }, null, 2),
        'card',
      );
    }
  }

  private validateSizeLimit(
    url: string,
    content: string,
    type: 'card' | 'file',
  ) {
    let maxSizeBytes =
      type === 'card'
        ? this.environmentService.cardSizeLimitBytes
        : fileSizeLimitFor(url, {
            default: this.environmentService.fileSizeLimitBytes,
            audio: this.environmentService.audioSizeLimitBytes,
            video: this.environmentService.videoSizeLimitBytes,
          });
    try {
      this.sizeLimitError.delete(url);
      validateWriteSize(content, maxSizeBytes, type);
    } catch (e: any) {
      this.sizeLimitError.set(url, e);
      throw e;
    }
  }
}

declare module '@ember/service' {
  interface Registry {
    'card-service': CardService;
  }
}
