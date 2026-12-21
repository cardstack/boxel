import type Owner from '@ember/owner';
import { setOwner } from '@ember/owner';
import { service } from '@ember/service';

import {
  APP_BOXEL_CODE_PATCH_CORRECTNESS_MSGTYPE,
  APP_BOXEL_MESSAGE_MSGTYPE,
  APP_BOXEL_ROOM_SKILLS_EVENT_TYPE,
  codeRefWithAbsoluteIdentifier,
  computeContentHash,
  isSampledContentHash,
  getClass,
  getToolDefinitions,
  inferContentType,
  relativeTo,
  SupportedMimeType,
  type LooseSingleCardDocument,
  type ResolvedCodeRef,
} from '@cardstack/runtime-common';

import {
  canonicalizeMatrixMediaKey,
  fetchMatrixMedia,
  matrixMediaKey,
} from '@cardstack/runtime-common/ai/matrix-utils';
import {
  basicMappings,
  TOOL_CALL_DESCRIPTION_SCHEMA,
  TOOL_CALL_REQUIRED_PROPERTIES,
} from '@cardstack/runtime-common/helpers/ai';
import { LOCAL_SOURCE_URL_PREFIX } from '@cardstack/runtime-common/matrix-constants';

import type CardService from '../services/card-service';
import type LoaderService from '../services/loader-service';
import type { ExtendedClient } from '../services/matrix-sdk-loader';
import type NetworkService from '../services/network';
import type ToolService from '../services/tool-service';
import type { default as Base64ImageFieldType } from '@cardstack/base/base64-image';
import type { CardDef } from '@cardstack/base/card-api';
import type * as CardAPI from '@cardstack/base/card-api';
import type * as FileAPI from '@cardstack/base/file-api';
import type { FileDef, SerializedFile } from '@cardstack/base/file-api';
import type { ToolDefinitionSchema, Tool } from '@cardstack/base/matrix-event';

import type { MatrixEvent } from '@cardstack/base/matrix-event';
import type * as SkillModule from '@cardstack/base/skill';

export const isSkillCard = Symbol.for('is-skill-card');

interface CacheEntry {
  content: string;
  timestamp: number;
}

const CACHE_EXPIRATION_MS = 30 * 60 * 1000; // 30 minutes

export interface FileDefManager {
  /**
   * Uploads cards and returns their file definitions
   * @param cards Array of cards to upload
   * @returns Promise resolving to array of file definitions
   */
  uploadCards(cards: CardDef[]): Promise<FileDef[]>;

  /**
   * Uploads command definitions and returns their file definitions
   * @param toolDefinitionFileDefs Array of command definitions to upload
   * @returns Promise resolving to array of file definitions
   */
  uploadToolDefinitions(
    toolDefinitionFileDefs: SkillModule.ToolField[],
  ): Promise<FileDef[]>;

  /**
   * Uploads files (text or binary) and returns their file definitions with
   * content-hash-based deduplication.
   * @param files Array of file definitions to upload
   * @returns Promise resolving to array of uploaded file definitions
   */
  uploadFiles(files: FileDef[]): Promise<FileDef[]>;

  /**
   * Pre-fetches file content at attach time so the bytes are captured
   * before the user sends the message (guards against file modifications
   * between attach and send).
   */
  prefetchFileContent(file: FileDef): Promise<void>;
  prefetchLocalFileContent(
    file: FileDef,
    bytes: Uint8Array,
    contentType: string,
  ): Promise<void>;
  clearPrefetchedContent(): void;

  /**
   * Downloads content from a file definition
   * @param fileDef File definition to download from
   * @returns Promise resolving to the downloaded content
   */
  downloadCardFileDef(
    serializedFileDef: SerializedFile,
  ): Promise<LooseSingleCardDocument>;

  cacheContentHashIfNeeded(event: MatrixEvent): Promise<void>;
  recacheContentHash(contentHash: string, url: string): Promise<void>;

  /**
   * Downloads content from a file definition as a file in the browser
   * @param serializedFile File definition to download from
   * @returns Promise resolving to the downloaded file in the browser
   */
  downloadAsFileInBrowser(serializedFile: SerializedFile): Promise<void>;

  /**
   * Downloads a file's content with the Matrix session, which room media
   * requires: a browser request without it is refused.
   * @param serializedFile File definition to download from
   * @returns Promise resolving to the file's content
   */
  downloadContentAsBlob(serializedFile: SerializedFile): Promise<Blob>;
}

export interface PrivilegedFileDefManager extends FileDefManager {
  contentHashCache: Map<string, string>;
  invalidUrlCache: Set<string>;
  getContentHash(content: string | Uint8Array): Promise<string>;
}

export default class FileDefManagerImpl
  implements FileDefManager, PrivilegedFileDefManager
{
  private downloadCache: Map<string, CacheEntry> = new Map();
  // In-flight fetch promises so concurrent callers share the same network request
  private inFlightTextFetches: Map<string, Promise<string>> = new Map();
  private inFlightBlobFetches: Map<string, Promise<Blob>> = new Map();
  contentHashCache: Map<string, string> = new Map(); // Maps content hash to URL
  // Media items room events name for each content hash, newest last. None is
  // downloaded until an upload of that content is about to run.
  private mediaCandidates: Map<string, string[]> = new Map();
  private inFlightVerifications: Map<string, Promise<string | null>> =
    new Map();
  // Media items found not to match a content hash, by `${key} ${contentHash}`
  invalidUrlCache: Set<string> = new Set();
  // Media items the homeserver says are gone or refuses to serve
  private unavailableMedia: Set<string> = new Set();
  // How long an upload waits on the check of a media item before it goes
  // ahead without it
  private mediaCheckTimeoutMs = 5000;
  private prefetchedContent: Map<
    string,
    { bytes: Uint8Array; contentType: string }
  > = new Map();
  private client: ExtendedClient;
  private getCardAPI: () => typeof CardAPI;
  private getFileAPI: () => typeof FileAPI;

  @service declare private cardService: CardService;
  @service declare private toolService: ToolService;
  @service declare private loaderService: LoaderService;
  @service declare private network: NetworkService;

  constructor({
    owner,
    client,
    getCardAPI,
    getFileAPI,
  }: {
    owner: Owner;
    client: ExtendedClient;
    getCardAPI: () => typeof CardAPI;
    getFileAPI: () => typeof FileAPI;
  }) {
    setOwner(this, owner);
    this.client = client;
    this.getCardAPI = getCardAPI;
    this.getFileAPI = getFileAPI;
  }

  get fileAPI() {
    return this.getFileAPI();
  }

  get cardAPI() {
    return this.getCardAPI();
  }

  private mxcToHttpUrl(mxcUrl: string): string | null {
    return this.client.mxcUrlToHttp(
      mxcUrl,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      true,
    );
  }

  async getContentHash(content: string | Uint8Array): Promise<string> {
    return computeContentHash(content);
  }

  private async getCachedUrlForContent(
    content: string | Uint8Array,
  ): Promise<string | null> {
    const hash = await this.getContentHash(content);
    // A sampled fingerprint is not a total identity of the content, so it
    // cannot answer "these are the same bytes" — and this cache acts on that
    // answer by skipping the upload and handing back the earlier file's URL.
    // A false match would therefore attach content the user never picked, with
    // nothing surfacing the substitution. A miss only costs one redundant
    // upload, so large media re-uploads rather than risk it.
    if (isSampledContentHash(hash)) {
      return null;
    }
    let cachedUrl = this.contentHashCache.get(hash);
    let cachedKey = cachedUrl ? matrixMediaKey(cachedUrl) : undefined;
    if (cachedUrl && cachedKey && !this.unavailableMedia.has(cachedKey)) {
      return cachedUrl;
    }
    if (cachedUrl) {
      // Self-heal stale/poisoned cache entries so uploads always produce
      // Matrix media URLs that the bot can fetch with Matrix auth, and drop
      // an item the homeserver has since said is gone.
      this.contentHashCache.delete(hash);
    }
    return await this.verifyMediaCandidate(hash);
  }

  async uploadContentWithCaching(
    content: string | Uint8Array,
    contentType: string,
  ): Promise<string> {
    // Check if we already have this content cached
    const cachedUrl = await this.getCachedUrlForContent(content);
    if (cachedUrl) {
      return cachedUrl;
    }
    let response = await this.client.uploadContent(
      content as XMLHttpRequestBodyInit,
      { type: contentType },
    );
    let url = this.mxcToHttpUrl(response.content_uri);
    if (!url) {
      throw new Error('Failed to convert mxcUrl to http');
    }

    // Only a whole-content fingerprint may key this cache; see
    // getCachedUrlForContent.
    const hash = await this.getContentHash(content);
    if (!isSampledContentHash(hash)) {
      this.contentHashCache.set(hash, url);
    }

    return url;
  }

  private isLocalSourceUrl(url: string): boolean {
    return url.startsWith(LOCAL_SOURCE_URL_PREFIX);
  }

  private resolveUploadContentType(
    file: FileDef,
    fetchedContentType?: string,
  ): string {
    let hinted = file.contentType?.trim() ?? '';
    let fetched = fetchedContentType?.trim() ?? '';

    // Realm source reads (`Accept: application/vnd.card+source`) currently
    // report text/plain for many files, including binaries, so prioritize a
    // known file metadata type when available.
    if (
      hinted &&
      hinted !== 'application/octet-stream' &&
      hinted !== 'application/vnd.card+source'
    ) {
      return hinted;
    }

    let fetchedBase = fetched.split(';')[0]?.trim().toLowerCase();
    if (
      !fetchedBase ||
      fetchedBase === 'application/octet-stream' ||
      fetchedBase === 'application/vnd.card+source' ||
      fetchedBase === 'text/plain'
    ) {
      let inferred = inferContentType(file.name ?? file.sourceUrl ?? '');
      if (inferred && inferred !== 'application/octet-stream') {
        return inferred;
      }
    }

    return fetched || hinted;
  }

  // Records that a room event names this media item for the content hash.
  // Nothing is downloaded here: room events reach this for every event on
  // every pass over the room, so an item is only checked when an upload of
  // its content is about to run (see verifyMediaCandidate). Only URLs that
  // name a Matrix media item are recorded: anything else has nothing on the
  // homeserver to check against, and caching it would let a realm URL poison
  // the cache.
  async recacheContentHash(contentHash: string, url: string) {
    let key = matrixMediaKey(url);
    if (
      !key ||
      // Same rule as the upload path: only a whole-content fingerprint is a
      // safe key for content-addressed reuse.
      isSampledContentHash(contentHash) ||
      // A key the client can't build a download URL for can't be checked
      !this.mxcToHttpUrl(key) ||
      this.unavailableMedia.has(key) ||
      this.invalidUrlCache.has(`${key} ${contentHash}`)
    ) {
      return;
    }
    let keys = this.mediaCandidates.get(contentHash);
    if (!keys) {
      keys = [];
      this.mediaCandidates.set(contentHash, keys);
    }
    let index = keys.indexOf(key);
    if (index === -1) {
      // A newly seen item replaces a cached one naming another item, so the
      // next upload of this content checks the newest item.
      let cachedUrl = this.contentHashCache.get(contentHash);
      if (cachedUrl && matrixMediaKey(cachedUrl) !== key) {
        this.contentHashCache.delete(contentHash);
      }
    } else {
      keys.splice(index, 1);
    }
    keys.push(key);
  }

  // Downloads the newest media item room events name for the hash, and
  // caches it when its content matches. That is at most one download, in
  // place of an upload of the same bytes. Uploads of the same content made
  // together share it.
  private async verifyMediaCandidate(hash: string): Promise<string | null> {
    let keys = this.mediaCandidates.get(hash) ?? [];
    // An item found missing under another hash is missing under this one too
    while (keys.length && this.unavailableMedia.has(keys[keys.length - 1])) {
      keys.pop();
    }
    let key = keys.at(-1);
    if (!key) {
      return null;
    }
    let inFlight = this.inFlightVerifications.get(hash);
    if (inFlight) {
      return await inFlight;
    }
    let verification = this.checkMediaCandidate(hash, key);
    this.inFlightVerifications.set(hash, verification);
    try {
      return await verification;
    } finally {
      this.inFlightVerifications.delete(hash);
    }
  }

  private async checkMediaCandidate(
    hash: string,
    key: string,
  ): Promise<string | null> {
    let content: Uint8Array;
    let timeout = new AbortController();
    let timer = setTimeout(() => timeout.abort(), this.mediaCheckTimeoutMs);
    try {
      content = await this.downloadContentAsBytes(key, timeout.signal);
    } catch (e) {
      // A failed check never blocks the upload, and a slow one holds it back
      // only until the timeout. A missing or refused item is dropped; any
      // other failure leaves it to be checked by a later upload.
      let status = (e as { status?: number }).status;
      if (status === 404 || status === 403) {
        this.unavailableMedia.add(key);
        this.dropMediaCandidate(hash, key);
      }
      console.warn(`Could not download ${key} to check its content hash`, e);
      return null;
    } finally {
      clearTimeout(timer);
    }
    if ((await this.getContentHash(content)) !== hash) {
      console.warn(`Content hash mismatch for ${key}, uploading instead`);
      this.invalidUrlCache.add(`${key} ${hash}`);
      this.dropMediaCandidate(hash, key);
      return null;
    }
    let url = this.mxcToHttpUrl(key);
    // A newer item named while this check ran is left for the next upload to
    // check, rather than replaced by this one.
    if (url && this.mediaCandidates.get(hash)?.at(-1) === key) {
      this.contentHashCache.set(hash, url);
    }
    return url;
  }

  private dropMediaCandidate(hash: string, key: string) {
    let keys = this.mediaCandidates.get(hash);
    let index = keys?.indexOf(key) ?? -1;
    if (keys && index !== -1) {
      keys.splice(index, 1);
    }
  }

  async uploadCards(cards: CardDef[]): Promise<FileDef[]> {
    if (!cards.length) {
      return [];
    }

    let cardEntries: {
      card: CardDef;
      serialization: LooseSingleCardDocument;
    }[] = await Promise.all(
      cards.map(async (card) => {
        let opts: Omit<CardAPI.SerializeOpts, 'virtualNetwork'> = {
          useAbsoluteURL: true,
          includeComputeds: true,
        };

        let { default: Base64ImageField } =
          await this.loaderService.loader.import<{
            default: typeof Base64ImageFieldType;
          }>('@cardstack/base/base64-image');
        let serialization = await this.cardService.serializeCard(card, {
          omitFields: [Base64ImageField],
          ...opts,
        });
        return { card, serialization };
      }),
    );

    return await Promise.all(
      cardEntries.map(async (entry) => {
        const content = JSON.stringify(entry.serialization);
        const contentHash = await this.getContentHash(content);
        let fileDef = this.fileAPI.createFileDef({
          sourceUrl: entry.card.id
            ? this.network.virtualNetwork.unresolveURL(entry.card.id)
            : '',
          name: entry.card.cardTitle,
          contentType: SupportedMimeType.CardJson,
          contentHash,
        });
        fileDef.url = await this.uploadContentWithCaching(
          content,
          fileDef.contentType,
        );
        return fileDef;
      }),
    );
  }

  async uploadToolDefinitions(
    toolDefinitionFileDefs: SkillModule.ToolField[],
  ): Promise<FileDef[]> {
    if (!toolDefinitionFileDefs.length) {
      return [];
    }

    // Create the command defs to get the json schema
    let toolDefinitionSchemas: ToolDefinitionSchema[] = [];
    const mappings = await basicMappings(this.loaderService.loader);

    for (let toolDef of toolDefinitionFileDefs) {
      let absoluteCodeRef = codeRefWithAbsoluteIdentifier(
        toolDef.codeRef,
        toolDef[relativeTo],
        undefined,
        this.network.virtualNetwork,
      ) as ResolvedCodeRef;
      const Command = await getClass(
        absoluteCodeRef,
        this.loaderService.loader,
      );
      const command = new Command(this.toolService.toolContext);
      const name = toolDef.functionName;
      const schema: ToolDefinitionSchema = {
        codeRef: absoluteCodeRef,
        tool: {
          type: 'function' as Tool['type'],
          function: {
            name,
            description: command.description,
            parameters: {
              type: 'object',
              properties: {
                description: TOOL_CALL_DESCRIPTION_SCHEMA,
                ...(await command.getInputJsonSchema(
                  this.getCardAPI(),
                  mappings,
                )),
              },
              required: TOOL_CALL_REQUIRED_PROPERTIES,
            },
          },
        },
      };
      toolDefinitionSchemas.push(schema);
    }

    // Upload each command definition schema as a file
    let fileDefs = await Promise.all(
      toolDefinitionSchemas.map(async (schema) => {
        const name = schema.tool.function.name;
        const content = JSON.stringify(schema);
        const contentHash = await this.getContentHash(content);
        const fileDef = this.fileAPI.createFileDef({
          sourceUrl: `${schema.codeRef.module}/${schema.codeRef.name}`,
          name: name,
          contentType: 'text/plain',
          contentHash,
        });

        fileDef.url = await this.uploadContentWithCaching(
          content,
          fileDef.contentType,
        );
        return fileDef;
      }),
    );

    return fileDefs;
  }

  async prefetchFileContent(file: FileDef): Promise<void> {
    if (!file.sourceUrl) {
      throw new Error('File needs a realm server source URL to prefetch');
    }
    let response = await this.network.authedFetch(file.sourceUrl, {
      headers: {
        Accept: 'application/vnd.card+source',
      },
    });
    let bytes = new Uint8Array(await response.arrayBuffer());
    let fetchedContentType = response.headers.get('content-type') ?? '';
    let contentType = this.resolveUploadContentType(file, fetchedContentType);
    this.prefetchedContent.set(file.sourceUrl, { bytes, contentType });
  }

  async prefetchLocalFileContent(
    file: FileDef,
    bytes: Uint8Array,
    contentType: string,
  ): Promise<void> {
    if (!file.sourceUrl) {
      throw new Error('File needs a source URL to prefetch local content');
    }
    this.prefetchedContent.set(file.sourceUrl, { bytes, contentType });
  }

  clearPrefetchedContent(): void {
    this.prefetchedContent.clear();
  }

  async uploadFiles(files: FileDef[]) {
    let uploadedFiles = await Promise.all(
      files.map(async (file) => {
        if (!file.sourceUrl) {
          throw new Error('File needs a realm server source URL to upload');
        }

        let bytes: Uint8Array;
        let contentType: string;
        let usedPrefetchedContent = false;
        let cached = this.prefetchedContent.get(file.sourceUrl);
        if (cached) {
          bytes = cached.bytes;
          contentType = this.resolveUploadContentType(file, cached.contentType);
          usedPrefetchedContent = true;
        } else if (this.isLocalSourceUrl(file.sourceUrl)) {
          throw new Error(
            `Local file content is not available for upload: ${file.sourceUrl}`,
          );
        } else {
          let response = await this.network.authedFetch(file.sourceUrl, {
            headers: {
              Accept: 'application/vnd.card+source',
            },
          });
          bytes = new Uint8Array(await response.arrayBuffer());
          let fetchedContentType = response.headers.get('content-type') ?? '';
          contentType = this.resolveUploadContentType(file, fetchedContentType);
        }

        if (!contentType) {
          throw new Error(`File has no content type: ${file.sourceUrl}`);
        }
        let uploadedUrl = await this.uploadContentWithCaching(
          bytes,
          contentType,
        );
        let contentHash = await this.getContentHash(bytes);
        let contentSize = bytes.byteLength;
        if (usedPrefetchedContent) {
          // Keep prefetched bytes around if upload throws so retry can reuse them.
          this.prefetchedContent.delete(file.sourceUrl);
        }

        return this.fileAPI.createFileDef({
          sourceUrl: file.sourceUrl,
          name: file.name,
          url: uploadedUrl,
          contentType,
          contentHash,
          contentSize,
        });
      }),
    );

    return uploadedFiles;
  }

  // Room content names the files the download methods below fetch, and each
  // request carries the user's Matrix access token. So they all fetch through
  // `fetchMatrixMedia`, which requests only the homeserver's media endpoint
  // and refuses a URL that names no Matrix media item.
  async downloadContentAsBlob(serializedFile: SerializedFile): Promise<Blob> {
    const canonicalKey =
      canonicalizeMatrixMediaKey(serializedFile.url) || serializedFile.url;
    // if there's already an in-flight blob fetch for this canonical key, await it
    const inFlight = this.inFlightBlobFetches.get(canonicalKey);
    if (inFlight) {
      return await inFlight;
    }

    const fetchPromise = (async () => {
      const response = await fetchMatrixMedia(this.client, serializedFile.url);
      return await response.blob();
    })();

    this.inFlightBlobFetches.set(canonicalKey, fetchPromise);
    try {
      return await fetchPromise;
    } finally {
      this.inFlightBlobFetches.delete(canonicalKey);
    }
  }

  async downloadContentAsText(url: string): Promise<string> {
    const canonicalKey = canonicalizeMatrixMediaKey(url) || url;

    // Check the cache first (text cache entries stored under canonicalKey)
    const cachedEntry = this.downloadCache.get(canonicalKey);
    if (
      cachedEntry &&
      Date.now() - cachedEntry.timestamp < CACHE_EXPIRATION_MS
    ) {
      return cachedEntry.content;
    }

    // if there's already an in-flight text fetch for this canonical key, await it
    const inFlight = this.inFlightTextFetches.get(canonicalKey);
    if (inFlight) {
      return await inFlight;
    }

    const fetchPromise = (async () => {
      const response = await fetchMatrixMedia(this.client, url);
      const text = await response.text();

      // store text in the cache under canonicalKey for future callers
      try {
        this.downloadCache.set(canonicalKey, {
          content: text,
          timestamp: Date.now(),
        });
        if (this.downloadCache.size > 100) {
          this.cleanupCache();
        }
      } catch (e) {
        // ignore cache set failures; we still return the text
        console.warn('downloadContentAsText: failed to cache', {
          url,
          canonicalKey,
          err: e,
        });
      }

      return text;
    })();

    this.inFlightTextFetches.set(canonicalKey, fetchPromise);
    try {
      return await fetchPromise;
    } finally {
      this.inFlightTextFetches.delete(canonicalKey);
    }
  }

  async downloadContentAsBytes(
    url: string,
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    const response = await fetchMatrixMedia(this.client, url, signal);
    return new Uint8Array(await response.arrayBuffer());
  }

  async downloadAsFileInBrowser(serializedFile: SerializedFile) {
    const blob = await this.downloadContentAsBlob(serializedFile);
    // Create a URL for the blob
    const blobUrl = URL.createObjectURL(blob);

    // Create a temporary link element
    const downloadLink = document.createElement('a');
    downloadLink.href = blobUrl;
    downloadLink.download = serializedFile.name;

    // Append the link to the body, click it, and remove it
    document.body.appendChild(downloadLink);
    downloadLink.click();
    document.body.removeChild(downloadLink);

    // Clean up the blob URL
    URL.revokeObjectURL(blobUrl);
  }

  /**
   * Downloads a card from a SerializedFile and returns it as a LooseSingleCardDocument
   * Uses caching to avoid repeated downloads of the same file
   */
  async downloadCardFileDef(
    serializedFile: SerializedFile,
  ): Promise<LooseSingleCardDocument> {
    if (
      !serializedFile?.contentType?.includes('text/') &&
      !serializedFile.contentType?.includes('application/vnd.card+json')
    ) {
      throw new Error(`Unsupported file type: ${serializedFile.contentType}`);
    }
    const content = await this.downloadContentAsText(serializedFile.url);
    return JSON.parse(content) as LooseSingleCardDocument;
  }

  /**
   * Cleans up expired entries from the download cache
   */
  private cleanupCache(): void {
    const now = Date.now();
    for (const [url, entry] of this.downloadCache.entries()) {
      if (now - entry.timestamp > CACHE_EXPIRATION_MS) {
        this.downloadCache.delete(url);
      }
    }
  }

  async cacheContentHashIfNeeded(event: MatrixEvent) {
    const recachingPromises: Promise<void>[] = [];
    if (
      event.type === 'm.room.message' &&
      (event.content.msgtype === APP_BOXEL_MESSAGE_MSGTYPE ||
        event.content.msgtype === APP_BOXEL_CODE_PATCH_CORRECTNESS_MSGTYPE)
    ) {
      // Handle attached files and cards
      let data = event.content.data;
      if (data?.attachedFiles) {
        for (const file of data.attachedFiles) {
          if (file.contentHash && file.url) {
            recachingPromises.push(
              this.client.recacheContentHash(file.contentHash, file.url),
            );
          }
        }
      }

      if (data?.attachedCards) {
        for (const card of data.attachedCards) {
          if (card.contentHash && card.url) {
            recachingPromises.push(
              this.client.recacheContentHash(card.contentHash, card.url),
            );
          }
        }
      }
    } else if (event.type === APP_BOXEL_ROOM_SKILLS_EVENT_TYPE) {
      // Handle skills config
      const skillsContent = event.content;
      const skillsAndCommands = [
        ...(skillsContent.enabledSkillCards || []),
        ...(skillsContent.disabledSkillCards || []),
        ...(getToolDefinitions<SerializedFile>(skillsContent) || []),
      ];

      for (const skillOrCommand of skillsAndCommands) {
        if (skillOrCommand.contentHash && skillOrCommand.url) {
          recachingPromises.push(
            this.client.recacheContentHash(
              skillOrCommand.contentHash,
              skillOrCommand.url,
            ),
          );
        }
      }
    }
    await Promise.all(recachingPromises);
  }
}
