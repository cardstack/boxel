import type { RealmAuthenticator } from './realm-authenticator.ts';
import * as fs from 'fs/promises';
import * as path from 'path';
import ignoreModule from 'ignore';
import pLimit from 'p-limit';
import {
  isBinaryContentType,
  isBinaryFilename,
} from '@cardstack/runtime-common/infer-content-type';
import { PUSH_FINAL_HEADER, PUSH_ID_HEADER } from './realm-fetch.ts';
import {
  sendConfirmingPolicyAudit,
  type ConfirmPolicyAudit,
} from './policy-audit.ts';

const ignore = (ignoreModule as any).default || ignoreModule;
type Ignore = ReturnType<typeof ignoreModule>;

// Files that must never be pushed, deleted, or overwritten on the server via CLI.
// The `realm.json` RealmConfig card is intentionally NOT protected — `boxel
// realm push/sync` is the supported way to manage it. The set is empty; it
// stays an exported helper so a protected file can be added without a
// fan-out edit through every command.
export const PROTECTED_FILES = new Set<string>([]);
const DELETE_TIMEOUT_MS = 10_000;
const DELETE_TIMEOUT_PROBE_MS = 3_000;

export function isProtectedFile(relativePath: string): boolean {
  const normalizedPath = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  return PROTECTED_FILES.has(normalizedPath);
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Decode an `atomic:results` `data.id` (or any href the realm echoes
 * back with URL-encoded path segments). Used so paths that contain
 * spaces or other characters that get percent-encoded on the wire
 * round-trip to the same relative path the local listing uses.
 * Falls back to the raw value on a malformed escape so a single bad
 * entry can't kill the whole sync.
 */
function decodeAtomicResultId(id: string): string {
  try {
    return decodeURIComponent(id);
  } catch {
    return id;
  }
}

// A realm refuses an OAuth caller's write whole when it would change what the
// realm's policy admits: `realm.json`'s policy or config, or a policy card.
// The CLI says what to do instead, since the same change works from the app
// or a profile signed in with Matrix.
const OAUTH_POLICY_REFUSAL =
  /An app connected with OAuth may not change (?:realm\.json's policy or config|realm\.json|a policy card)/;

export function describeOAuthPolicyRefusal(text: string): string | undefined {
  let refusal = text.match(OAUTH_POLICY_REFUSAL)?.[0];
  return refusal
    ? `${refusal}. This profile is signed in with OAuth, which can't change who a realm admits: make this change in the Boxel app.`
    : undefined;
}

// Builds a structured upload error: the message embeds the response
// status + statusText + a snippet of the response body (the realm
// returns useful detail there — size limits, missing scopes, etc.),
// and a `status` property is attached so the batch helper can route
// the failure without re-parsing the message.
async function throwUploadError(
  response: Response,
  relativePath: string,
): Promise<never> {
  const bodyText = await response.text().catch(() => '');
  const refusal = describeOAuthPolicyRefusal(bodyText);
  const message = `Failed to upload ${relativePath}: ${response.status} ${response.statusText}${
    refusal ? ` — ${refusal}` : bodyText ? ` — ${bodyText.slice(0, 200)}` : ''
  }`;
  const err = new Error(message) as Error & {
    status?: number;
    body?: string;
  };
  err.status = response.status;
  err.body = bodyText;
  throw err;
}

// Shared shape for per-file upload errors that need to bubble back to
// callers (push.ts / sync.ts) so they can format hints and decide which
// successes to persist alongside the failures. `detail` is the realm's
// account of what went wrong, when it gave one.
export type UploadFailure = {
  path: string;
  status: number;
  title: string;
  detail?: string;
};

// A failed file as push and sync print it: the file and the realm's title for
// the failure, then the realm's account of it on the next line when that says
// more than the title.
export function formatUploadFailure(failure: UploadFailure): string {
  let line = failure.path ? `${failure.path}: ${failure.title}` : failure.title;
  return failure.detail && failure.detail !== failure.title
    ? `${line}\n    ${failure.detail}`
    : line;
}

export const SupportedMimeType = {
  CardSource: 'application/vnd.card+source',
  DirectoryListing: 'application/vnd.api+json',
  Mtimes: 'application/vnd.api+json',
  OctetStream: 'application/octet-stream',
} as const;

export interface SyncOptions {
  realmUrl: string;
  localDir: string;
  dryRun?: boolean;
  /**
   * Append `?waitForIndex=true` to the `_atomic` POST so the realm-server
   * returns only after the indexer has processed the batch. The
   * `_atomic` handler hardcoded `waitForIndex: false` after CS-11003
   * PR 2 (deferred `+source` POST), so callers that read indexed state
   * (search / list) immediately after a sync race the indexer. Off by
   * default.
   */
  waitForIndex?: boolean;
  /**
   * When false, every write this sync sends carries
   * `X-Boxel-Realm-Events: none`, so the realm indexes the changes without
   * announcing them to its subscribers. Open tabs pick the new content up on
   * their next load instead of resetting mid-session. For pushes that replace
   * a realm's content wholesale, such as a deploy. On by default.
   */
  realmEvents?: boolean;
  /** Files per /_atomic request. Defaults to ATOMIC_BATCH_SIZE. */
  atomicBatchSize?: number;
  /**
   * Asked when the realm refuses a write because it saves a policy change
   * that lets people who aren't signed in use keys shared into a workspace;
   * agreeing sends that write again with the confirmation. Without it, the
   * refusal is the answer.
   */
  confirmPolicyAudit?: ConfirmPolicyAudit;
}

const REMOTE_CONCURRENCY = 10;
// Files per /_atomic request. The realm answers only once it has written the
// whole request, so one request for a whole realm (thousands of files) can
// outlast even the longer wait realmFetch allows.
export const ATOMIC_BATCH_SIZE = 500;
const MODULE_EXTENSIONS = /\.(gts|ts|gjs|js)$/;

// How an /_atomic request the realm turned away for now (a 503 with
// `Retry-After`, such as a write that waited past the realm's staging wait
// limit behind earlier module passes) is sent again: after the interval the
// realm names, capped at five seconds, at most three times. These are the
// host app's limits for a write the realm refuses the same way; the host also
// adds a random delay to spread out the many tabs it may be serving, which a
// single CLI client doesn't need. The realm can hold each send before turning
// it away: for its staging wait limit (30 seconds) when the request waits for
// indexing, and for its write-lock wait (60 seconds by default) when another
// writer holds the same files. A batch the realm keeps turning away is reported
// after four such holds and up to fifteen seconds of waiting: about four
// minutes when each send waits out the write lock.
const MAX_UNAVAILABLE_RETRIES = 3;
const MAX_UNAVAILABLE_RETRY_AFTER_SECONDS = 5;

// Sends an /_atomic request, and sends it again when the realm turns it away
// for now, within the limits above. The realm answers that way having written
// nothing, except a batch whose modules landed before its cards were refused,
// which says so in an error's `meta.modulesWritten`. That one is answered as
// it is: sending it again could overwrite a module someone changed meanwhile.
// `mayResend` is asked before each resend, and a batch it turns down is
// answered with the refusal.
async function sendRetryingUnavailable(
  send: () => Promise<Response>,
  mayResend?: () => Promise<boolean>,
): Promise<Response> {
  for (let retriesSent = 0; ; retriesSent++) {
    const response = await send();
    const retryAfter = response.headers.get('Retry-After');
    if (
      response.status !== 503 ||
      retryAfter === null ||
      retriesSent >= MAX_UNAVAILABLE_RETRIES ||
      (await wrotePartOfIt(response))
    ) {
      return response;
    }
    // An HTTP-date or otherwise unreadable `Retry-After` counts as a second.
    let seconds = Number(retryAfter);
    if (!Number.isFinite(seconds) || seconds < 0) {
      seconds = 1;
    }
    seconds = Math.min(seconds, MAX_UNAVAILABLE_RETRY_AFTER_SECONDS);
    console.log(
      `  The realm is busy (503); sending the batch again in ${seconds}s`,
    );
    await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
    if (mayResend && !(await mayResend())) {
      return response;
    }
    // Ends the response so its connection is free for the next send.
    await response.body?.cancel();
  }
}

// Whether a refused write says part of it was written (`meta.modulesWritten`
// on one of its errors), read from a copy so the caller can still read the
// response. A body that is not a JSON:API errors document says nothing.
async function wrotePartOfIt(response: Response): Promise<boolean> {
  try {
    const doc = (await response.clone().json()) as {
      errors?: { meta?: { modulesWritten?: unknown } }[];
    };
    return (
      Array.isArray(doc?.errors) &&
      doc.errors.some((error) => error?.meta?.modulesWritten === true)
    );
  } catch {
    return false;
  }
}

// Directories that should always be skipped during local file traversal,
// regardless of .gitignore / .boxelignore content.
const ALWAYS_IGNORED_DIRS = new Set(['node_modules']);

export abstract class RealmSyncBase {
  protected options: SyncOptions;
  protected authenticator: RealmAuthenticator;
  protected normalizedRealmUrl: string;
  private ignoreCache = new Map<string, Promise<Ignore>>();
  protected remoteLimit = pLimit(REMOTE_CONCURRENCY);
  // The id every write of one push carries, so the realm's history records
  // the push as one revision. Unset for a write that is not part of a push.
  protected pushId: string | undefined;
  // Set once a write of this run got no answer. The realm may still apply
  // it after the request marked final, which would start the push's history
  // a second revision, so the push then closes on the realm's timeout instead.
  private writeMayLandLate = false;

  constructor(options: SyncOptions, authenticator: RealmAuthenticator) {
    this.options = options;
    this.authenticator = authenticator;
    this.normalizedRealmUrl = this.normalizeRealmUrl(options.realmUrl);
  }

  private normalizeRealmUrl(url: string): string {
    try {
      const urlObj = new URL(url);

      const pathPart = urlObj.pathname;
      const lastSegment = pathPart.split('/').filter(Boolean).pop() || '';

      if (lastSegment.includes('.')) {
        console.warn(
          `Warning: "${url}" looks like a file URL, not a realm URL.` +
            `\n   Realm URLs should point to a directory (e.g., ${urlObj.origin}${pathPart.replace(/\/[^/]*\.[^/]*$/, '/')})`,
        );
      } else if (!url.endsWith('/')) {
        console.warn(
          `Warning: Realm URL should end with a trailing slash.` +
            `\n   Did you mean "${url}/"?`,
        );
      }

      return urlObj.href.replace(/\/+$/, '') + '/';
    } catch {
      throw new Error(`Invalid workspace URL: ${url}`);
    }
  }

  protected buildDirectoryUrl(dir = ''): string {
    if (!dir) {
      return this.normalizedRealmUrl;
    }
    const cleanDir = dir.replace(/^\/+|\/+$/g, '');
    return `${this.normalizedRealmUrl}${cleanDir}/`;
  }

  // Headers for a request that writes or removes a file, with the realm-event
  // opt-out added when this sync asked for it, and the push id when the write
  // is part of a push. `final` marks the push's last request, which closes
  // its revision.
  protected writeHeaders(
    headers: Record<string, string>,
    final = false,
  ): Record<string, string> {
    return {
      ...headers,
      ...(this.options.realmEvents === false
        ? { 'X-Boxel-Realm-Events': 'none' }
        : {}),
      ...(this.pushId ? { [PUSH_ID_HEADER]: this.pushId } : {}),
      ...(this.pushId && final && !this.writeMayLandLate
        ? { [PUSH_FINAL_HEADER]: 'true' }
        : {}),
    };
  }

  protected buildFileUrl(relativePath: string): string {
    const cleanPath = relativePath.replace(/^\/+/, '');
    return `${this.normalizedRealmUrl}${cleanPath}`;
  }

  protected async getRemoteFileList(dir = ''): Promise<Map<string, boolean>> {
    const files = new Map<string, boolean>();

    try {
      const url = this.buildDirectoryUrl(dir);

      const response = await this.remoteLimit(() =>
        this.authenticator.authedRealmFetch(url, {
          headers: {
            Accept: 'application/vnd.api+json',
          },
        }),
      );

      if (!response.ok) {
        if (response.status === 404) {
          return files;
        }
        if (response.status === 401 || response.status === 403) {
          throw new Error(
            `Authentication failed (${response.status}): Cannot access workspace. Check your Matrix credentials and workspace permissions.`,
          );
        }
        throw new Error(
          `Failed to get directory listing: ${response.status} ${response.statusText}`,
        );
      }

      const data = (await response.json()) as {
        data?: {
          relationships?: Record<string, { meta: { kind: string } }>;
        };
      };

      if (data.data && data.data.relationships) {
        const entries = Object.entries(data.data.relationships);
        const subResults = await Promise.all(
          entries.map(([name, info]) => {
            const entry = info as { meta: { kind: string } };
            const isFile = entry.meta.kind === 'file';
            const entryPath = dir ? path.posix.join(dir, name) : name;

            if (isFile) {
              if (!this.shouldIgnoreRemoteFile(entryPath)) {
                return [[entryPath, true as boolean]] as Array<
                  [string, boolean]
                >;
              }
              return [] as Array<[string, boolean]>;
            } else {
              return (async () => {
                const subdirFiles = await this.getRemoteFileList(entryPath);
                return Array.from(subdirFiles.entries());
              })();
            }
          }),
        );

        for (const pairs of subResults) {
          for (const [p, isFileEntry] of pairs) {
            files.set(p, isFileEntry);
          }
        }
      }
    } catch (error) {
      if (error instanceof Error) {
        if (
          error.message.includes('Authentication failed') ||
          error.message.includes('Cannot access workspace') ||
          error.message.includes('401') ||
          error.message.includes('403')
        ) {
          throw error;
        }
      }
      console.error(`Error reading remote directory ${dir}:`, error);
      throw error;
    }

    return files;
  }

  // Keys a realm `_mtimes` body by relative path. The realm sends URL-encoded
  // hrefs (spaces → %20) while local listings use decoded paths
  // (`Knowledge Articles/foo.json`), so a key left encoded reads as a second
  // file beside the decoded one, and a sync or watch would download a
  // duplicate. A malformed escape keeps its raw form, so one bad entry doesn't
  // fail the whole read. Files the remote listing ignores are left out.
  protected relativeMtimes(
    mtimesByUrl: Record<string, number>,
  ): Map<string, number> {
    const mtimes = new Map<string, number>();
    for (const [fileUrl, mtime] of Object.entries(mtimesByUrl)) {
      const rawRelativePath = fileUrl.replace(this.normalizedRealmUrl, '');
      let relativePath: string;
      try {
        relativePath = decodeURIComponent(rawRelativePath);
      } catch {
        relativePath = rawRelativePath;
      }
      if (!this.shouldIgnoreRemoteFile(relativePath)) {
        mtimes.set(relativePath, mtime);
      }
    }
    return mtimes;
  }

  protected async getRemoteMtimes(): Promise<Map<string, number>> {
    const mtimes = new Map<string, number>();

    try {
      const url = `${this.normalizedRealmUrl}_mtimes`;

      const response = await this.authenticator.authedRealmFetch(url, {
        headers: {
          Accept: SupportedMimeType.Mtimes,
        },
      });

      if (!response.ok) {
        if (response.status === 404) {
          console.log(
            "Note: the realm has no _mtimes endpoint, so changes made on the realm can't be detected",
          );
          return mtimes;
        }
        throw new Error(
          `Failed to get mtimes: ${response.status} ${response.statusText}`,
        );
      }

      const data = (await response.json()) as {
        data?: {
          attributes?: {
            mtimes?: Record<string, number>;
          };
        };
      };

      if (data.data?.attributes?.mtimes) {
        const remoteMtimeEntries = Object.entries(data.data.attributes.mtimes);
        if (process.env.DEBUG) {
          console.log(
            `Remote mtimes received: ${remoteMtimeEntries.length} entries`,
          );
          if (remoteMtimeEntries.length > 0) {
            console.log(
              `Sample: ${remoteMtimeEntries[0][0]} = ${remoteMtimeEntries[0][1]}`,
            );
          }
        }
        return this.relativeMtimes(data.data.attributes.mtimes);
      } else if (process.env.DEBUG) {
        console.log(
          'No mtimes in response:',
          JSON.stringify(data).slice(0, 200),
        );
      }
    } catch (error) {
      console.warn(
        "Could not fetch remote mtimes, so changes made on the realm can't be detected:",
        error,
      );
    }

    return mtimes;
  }

  protected async getLocalFileListWithMtimes(
    dir = '',
  ): Promise<Map<string, { path: string; mtime: number }>> {
    const files = new Map<string, { path: string; mtime: number }>();
    const fullDir = path.join(this.options.localDir, dir);

    let entries;
    try {
      entries = await fs.readdir(fullDir, { withFileTypes: true });
    } catch (err: any) {
      if (err.code === 'ENOENT') return files;
      throw err;
    }

    const subResults = await Promise.all(
      entries.map(async (entry) => {
        const fullPath = path.join(fullDir, entry.name);
        const relativePath = dir
          ? path.posix.join(dir, entry.name)
          : entry.name;

        if (entry.isDirectory() && ALWAYS_IGNORED_DIRS.has(entry.name)) {
          return [] as Array<[string, { path: string; mtime: number }]>;
        }

        if (await this.shouldIgnoreFile(relativePath, fullPath)) {
          return [] as Array<[string, { path: string; mtime: number }]>;
        }

        if (entry.isFile()) {
          const stats = await fs.stat(fullPath);
          return [
            [relativePath, { path: fullPath, mtime: stats.mtimeMs }],
          ] as Array<[string, { path: string; mtime: number }]>;
        } else if (entry.isDirectory()) {
          const subdirFiles =
            await this.getLocalFileListWithMtimes(relativePath);
          return Array.from(subdirFiles.entries());
        }
        return [];
      }),
    );

    for (const pairs of subResults) {
      for (const [p, info] of pairs) {
        files.set(p, info);
      }
    }

    return files;
  }

  protected async getLocalFileList(dir = ''): Promise<Map<string, string>> {
    const files = new Map<string, string>();
    const fullDir = path.join(this.options.localDir, dir);

    let entries;
    try {
      entries = await fs.readdir(fullDir, { withFileTypes: true });
    } catch (err: any) {
      if (err.code === 'ENOENT') return files;
      throw err;
    }

    const subResults = await Promise.all(
      entries.map(async (entry) => {
        const fullPath = path.join(fullDir, entry.name);
        const relativePath = dir
          ? path.posix.join(dir, entry.name)
          : entry.name;

        if (entry.isDirectory() && ALWAYS_IGNORED_DIRS.has(entry.name)) {
          return [] as Array<[string, string]>;
        }

        if (await this.shouldIgnoreFile(relativePath, fullPath)) {
          return [] as Array<[string, string]>;
        }

        if (entry.isFile()) {
          return [[relativePath, fullPath]] as Array<[string, string]>;
        } else if (entry.isDirectory()) {
          const subdirFiles = await this.getLocalFileList(relativePath);
          return Array.from(subdirFiles.entries());
        }
        return [];
      }),
    );

    for (const pairs of subResults) {
      for (const [p, fullSubPath] of pairs) {
        files.set(p, fullSubPath);
      }
    }

    return files;
  }

  protected async uploadFile(
    relativePath: string,
    localPath: string,
  ): Promise<void> {
    if (isProtectedFile(relativePath)) {
      console.log(`  Skipped (protected): ${relativePath}`);
      return;
    }

    console.log(`Uploading: ${relativePath}`);

    if (this.options.dryRun) {
      console.log(`[DRY RUN] Would upload ${relativePath}`);
      return;
    }

    if (isBinaryFilename(relativePath)) {
      await this.uploadBinaryFile(relativePath, localPath);
      console.log(`  Uploaded: ${relativePath}`);
      return;
    }

    const content = await fs.readFile(localPath, 'utf8');
    const url = this.buildFileUrl(relativePath);

    const response = await sendConfirmingPolicyAudit(
      (confirmation) =>
        this.authenticator.authedRealmFetch(url, {
          method: 'POST',
          headers: this.writeHeaders({
            ...confirmation,
            'Content-Type': 'text/plain;charset=UTF-8',
            Accept: SupportedMimeType.CardSource,
          }),
          body: content,
        }),
      this.options.confirmPolicyAudit,
    );

    if (!response.ok) {
      await throwUploadError(response, relativePath);
    }

    console.log(`  Uploaded: ${relativePath}`);
  }

  // Uploads a single binary file per the host
  // pattern: a per-file POST with Content-Type: application/octet-stream
  // and the raw bytes as the body. The realm-server routes octet-stream
  // POSTs to upsertBinaryFile, which writes the bytes verbatim without
  // any string conversion. Used by both uploadFile (single-shot) and
  // uploadFilesAtomic (mixed-batch fallback for the binary entries it
  // splits out of the atomic JSON payload).
  protected async uploadBinaryFile(
    relativePath: string,
    localPath: string,
    final = false,
  ): Promise<void> {
    const bytes = await fs.readFile(localPath);
    const url = this.buildFileUrl(relativePath);

    let response: Response;
    try {
      response = await this.authenticator.authedRealmFetch(url, {
        method: 'POST',
        headers: this.writeHeaders(
          {
            'Content-Type': SupportedMimeType.OctetStream,
          },
          final,
        ),
        body: bytes,
      });
    } catch (error) {
      this.writeMayLandLate = true;
      throw error;
    }

    if (!response.ok) {
      await throwUploadError(response, relativePath);
    }
  }

  // Batched upload via the realm's /_atomic endpoint. Text files go in
  // requests of `atomicBatchSize`, one after another. The endpoint validates
  // every operation in a request first (existence checks for add/update), so
  // a 409 on any `add` or a 404 on any `update` rejects that request with no
  // side effects; the requests before it have already been written, and the
  // ones after it are not sent. Returns the paths the server reported as
  // written, the paths of a request that got no answer (they may or may not
  // have been written), and an error payload when the upload stopped.
  //
  // `final` asks for the upload's last request to carry the push's final
  // mark. Binary uploads run concurrently with the text batches, so the
  // marked request is held back until every other request has been answered:
  // the last text batch, or the last binary file when there is no text.
  //
  // `realmMtimes` is the realm's mtimes the caller decided what to upload
  // from. With it, a batch the realm turns away for now is sent again only
  // while none of its files changed on the realm since; without it, the
  // caller means to replace the realm's copies whatever they hold.
  protected async uploadFilesAtomic(
    files: Map<string, string>,
    addPaths: Set<string>,
    opts?: { final?: boolean; realmMtimes?: Map<string, number> },
  ): Promise<{
    succeeded: string[];
    unanswered: string[];
    error?: {
      status: number;
      perFile: UploadFailure[];
      message: string;
    };
  }> {
    const entries = Array.from(files.entries()).filter(
      ([relativePath]) => !isProtectedFile(relativePath),
    );

    if (entries.length === 0) {
      return { succeeded: [], unanswered: [] };
    }

    if (this.options.dryRun) {
      for (const [relativePath] of entries) {
        console.log(`[DRY RUN] Would upload ${relativePath}`);
      }
      return { succeeded: [], unanswered: [] };
    }

    // The /_atomic endpoint embeds each file's content inside a JSON
    // `attributes.content` string, which can't carry raw binary bytes.
    // Match the host pattern: keep /_atomic for text files only, and
    // for each binary file fall back to a per-file octet-stream POST
    // (the same wire format `uploadBinaryFile` uses for a single binary).
    // The two batches run concurrently — neither helper rejects, so the
    // outer Promise.all just joins their structured results.
    const textEntries: Array<[string, string]> = [];
    const binaryEntries: Array<[string, string]> = [];
    for (const entry of entries) {
      if (isBinaryFilename(entry[0])) {
        binaryEntries.push(entry);
      } else {
        textEntries.push(entry);
      }
    }

    const final = Boolean(opts?.final);
    const heldBinary =
      final && textEntries.length === 0 ? binaryEntries.pop() : undefined;
    const binaryUploads = this.uploadBinaryBatch(binaryEntries);
    const [binaryOutcome, textOutcome] = await Promise.all([
      binaryUploads,
      this.uploadTextAtomic(
        textEntries,
        addPaths,
        final ? { finalAfter: binaryUploads } : undefined,
        opts?.realmMtimes,
      ),
    ]);
    if (heldBinary) {
      const held = await this.uploadBinaryBatch([heldBinary], true);
      binaryOutcome.succeeded.push(...held.succeeded);
      binaryOutcome.failed.push(...held.failed);
    }

    const succeeded = [...textOutcome.succeeded, ...binaryOutcome.succeeded];
    const unanswered = textOutcome.unanswered;

    if (textOutcome.fatal) {
      return {
        succeeded,
        unanswered,
        error: {
          status: textOutcome.fatal.status,
          perFile: [...textOutcome.failed, ...binaryOutcome.failed],
          message: textOutcome.fatal.message,
        },
      };
    }

    if (binaryOutcome.failed.length > 0) {
      return {
        succeeded,
        unanswered,
        error: {
          status: binaryOutcome.failed[0].status,
          perFile: binaryOutcome.failed,
          message: `Binary upload failed for ${binaryOutcome.failed.length} file(s)`,
        },
      };
    }

    return { succeeded, unanswered };
  }

  // Fan out the per-file octet-stream POSTs for the binary slice of an
  // atomic batch. Each upload is wrapped in try/catch so a single failure
  // is folded into the result instead of rejecting the fan-out;
  // Promise.allSettled is used at the boundary as defense-in-depth so a
  // future change that drops the inner catch still surfaces a structured
  // failure rather than silently aborting other in-flight uploads.
  private async uploadBinaryBatch(
    binaryEntries: Array<[string, string]>,
    final = false,
  ): Promise<{ succeeded: string[]; failed: UploadFailure[] }> {
    if (binaryEntries.length === 0) {
      return { succeeded: [], failed: [] };
    }

    const settled = await Promise.allSettled(
      binaryEntries.map(([relativePath, localPath]) =>
        this.remoteLimit(async () => {
          try {
            await this.uploadBinaryFile(relativePath, localPath, final);
            console.log(`  Uploaded: ${relativePath}`);
            return { relativePath, ok: true as const };
          } catch (err) {
            const errWithStatus = err as { status?: number };
            const status =
              typeof errWithStatus?.status === 'number'
                ? errWithStatus.status
                : 500;
            const title = err instanceof Error ? err.message : String(err);
            return {
              relativePath,
              ok: false as const,
              status,
              title,
            };
          }
        }),
      ),
    );

    const succeeded: string[] = [];
    const failed: UploadFailure[] = [];
    for (let i = 0; i < settled.length; i++) {
      const outcome = settled[i];
      if (outcome.status === 'fulfilled') {
        if (outcome.value.ok) {
          succeeded.push(outcome.value.relativePath);
        } else {
          failed.push({
            path: outcome.value.relativePath,
            status: outcome.value.status,
            title: outcome.value.title,
          });
        }
      } else {
        failed.push({
          path: binaryEntries[i][0],
          status: 500,
          title: String(outcome.reason),
        });
      }
    }

    return { succeeded, failed };
  }

  // POST the text slice of a mixed batch to /_atomic, `atomicBatchSize`
  // files per request, one request at a time. Modules go first: the realm
  // indexes each request as it lands, and an instance that lands before the
  // module it adopts from indexes as an error. A rejected or unanswered
  // request stops the upload. With `finalAfter`, the last request waits for
  // it to settle and carries the push's final mark.
  private async uploadTextAtomic(
    textEntries: Array<[string, string]>,
    addPaths: Set<string>,
    last?: { finalAfter: Promise<unknown> },
    realmMtimes?: Map<string, number>,
  ): Promise<{
    succeeded: string[];
    unanswered: string[];
    failed: UploadFailure[];
    fatal?: { status: number; message: string };
  }> {
    const batchSize = this.options.atomicBatchSize ?? ATOMIC_BATCH_SIZE;
    const ordered = [...textEntries].sort(
      ([a], [b]) =>
        Number(!MODULE_EXTENSIONS.test(a)) - Number(!MODULE_EXTENSIONS.test(b)),
    );
    const succeeded: string[] = [];
    for (let i = 0; i < ordered.length; i += batchSize) {
      const batch = ordered.slice(i, i + batchSize);
      const isLast = i + batchSize >= ordered.length;
      if (isLast && last) {
        await last.finalAfter;
      }
      const outcome = await this.postTextAtomic(
        batch,
        addPaths,
        isLast && Boolean(last),
        realmMtimes,
      );
      succeeded.push(...outcome.succeeded);
      if (outcome.fatal) {
        const notSent = ordered.length - i - batch.length;
        const fate = outcome.unanswered
          ? `${batch.length} may or may not have been written`
          : `${batch.length} rejected`;
        return {
          succeeded,
          unanswered: outcome.unanswered ? batch.map(([rel]) => rel) : [],
          failed: outcome.failed,
          fatal: {
            status: outcome.fatal.status,
            message: `${outcome.fatal.message} (${succeeded.length} of ${ordered.length} text file(s) written, ${fate}, ${notSent} not sent)`,
          },
        };
      }
    }
    return { succeeded, unanswered: [], failed: [] };
  }

  // POST one batch to /_atomic and decode the result. A batch the realm turns
  // away for now is sent again (see `sendRetryingUnavailable`). `fatal` is set
  // when the server rejected the whole batch (non-201) — callers map that to a
  // top-level error message; `failed` carries the per-operation errors the
  // server returned alongside. `unanswered` means the request got no
  // response at all, so the batch may or may not have been written.
  private async postTextAtomic(
    textEntries: Array<[string, string]>,
    addPaths: Set<string>,
    final = false,
    realmMtimes?: Map<string, number>,
  ): Promise<{
    succeeded: string[];
    failed: UploadFailure[];
    unanswered?: boolean;
    fatal?: { status: number; message: string };
  }> {
    const operations = await Promise.all(
      textEntries.map(async ([relativePath, localPath]) => {
        const content = await fs.readFile(localPath, 'utf8');
        return {
          op: addPaths.has(relativePath)
            ? ('add' as const)
            : ('update' as const),
          href: this.buildFileUrl(relativePath),
          data: {
            type: 'source' as const,
            attributes: { content },
            meta: {},
          },
        };
      }),
    );

    const url = this.options.waitForIndex
      ? `${this.normalizedRealmUrl}_atomic?waitForIndex=true`
      : `${this.normalizedRealmUrl}_atomic`;
    // A resend replaces the realm's copies of the batch's files, so it goes
    // out only while they are still the ones the caller compared against: the
    // realm can hold a turned-away request long enough for someone to save a
    // file in it. A realm whose mtimes can't be read says nothing either way,
    // so its batch isn't sent again.
    const mayResend = realmMtimes
      ? async () => {
          const now = await this.getRemoteMtimes();
          const unchanged =
            now.size > 0 &&
            textEntries.every(([rel]) => now.get(rel) === realmMtimes.get(rel));
          if (!unchanged) {
            console.log(
              '  Not sending the batch again: a file in it changed on the realm meanwhile, or its modification times could not be read',
            );
          }
          return unchanged;
        }
      : undefined;
    let response: Response;
    try {
      response = await sendConfirmingPolicyAudit(
        (confirmation) =>
          sendRetryingUnavailable(
            () =>
              this.authenticator.authedRealmFetch(url, {
                method: 'POST',
                headers: this.writeHeaders(
                  {
                    ...confirmation,
                    'Content-Type': 'application/vnd.api+json',
                    Accept: 'application/vnd.api+json',
                  },
                  final,
                ),
                body: JSON.stringify({ 'atomic:operations': operations }),
              }),
            mayResend,
          ),
        this.options.confirmPolicyAudit,
      );
    } catch (err) {
      this.writeMayLandLate = true;
      // fetch reports a timeout or a dropped connection as "fetch failed",
      // with what happened in its cause.
      const cause = err instanceof Error ? err.cause : undefined;
      const reason =
        (err instanceof Error ? err.message : String(err)) +
        (cause instanceof Error ? `: ${cause.message}` : '');
      return {
        succeeded: [],
        failed: [],
        unanswered: true,
        fatal: { status: 500, message: `Atomic upload failed: ${reason}` },
      };
    }

    const hrefToRelative = new Map(
      textEntries.map(([rel]) => [this.buildFileUrl(rel), rel]),
    );

    if (response.status === 201) {
      const body = (await response.json()) as {
        'atomic:results'?: Array<{ data?: { id?: string } }>;
      };
      const results = body['atomic:results'] ?? [];
      // atomic:results are positional: result[i] answers operations[i]. Map
      // back to relative paths by index rather than by matching the returned
      // id string — the server may express ids in forms this side cannot
      // reconstruct (URL-encoded hrefs, or resource identifiers like
      // `@cardstack/skills/...`), and a missed match used to leak raw ids
      // into `succeeded`, crashing the manifest hashing downstream.
      let atomicSucceeded: string[];
      if (results.length === textEntries.length) {
        atomicSucceeded = textEntries.map(([rel]) => rel);
      } else {
        // Unexpected shape; fall back to id matching (decoding the
        // URL-encoded href form) and drop anything unmatched.
        atomicSucceeded = results
          .map((r) => r.data?.id)
          .filter((id): id is string => typeof id === 'string')
          .map((id) => hrefToRelative.get(decodeAtomicResultId(id)))
          .filter((rel): rel is string => rel !== undefined);
      }
      for (const rel of atomicSucceeded) {
        console.log(`  Uploaded: ${rel}`);
      }
      return { succeeded: atomicSucceeded, failed: [] };
    }

    let errorBody: {
      errors?: Array<{ title?: string; detail?: string; status?: number }>;
    } = {};
    const errorText = await response.text().catch(() => '');
    try {
      errorBody = JSON.parse(errorText) as typeof errorBody;
    } catch {
      // ignore JSON parse failures — fall through to the generic message
    }

    // Matched in the body as sent: the realm answers this refusal with a
    // top-level `message`, not a JSON:API `errors` list.
    const refusal = describeOAuthPolicyRefusal(errorText);
    if (refusal) {
      // The whole batch was refused for this one reason; no file failed on
      // its own.
      return {
        succeeded: [],
        failed: [],
        fatal: {
          status: response.status,
          message: `Atomic upload failed: ${response.status} ${response.statusText}. ${refusal}`,
        },
      };
    }

    const failed: UploadFailure[] = (errorBody.errors ?? []).map((e) => {
      const detail = e.detail ?? '';
      const match = detail.match(/Resource (\S+) /);
      const href = match ? decodeAtomicResultId(match[1]) : '';
      return {
        path: hrefToRelative.get(href) ?? href,
        status: e.status ?? response.status,
        title: e.title ?? 'Error',
        ...(detail ? { detail } : {}),
      };
    });

    return {
      succeeded: [],
      failed,
      fatal: {
        status: response.status,
        message: `Atomic upload failed: ${response.status} ${response.statusText}`,
      },
    };
  }

  protected async downloadFile(
    relativePath: string,
    localPath: string,
  ): Promise<void> {
    console.log(`Downloading: ${relativePath}`);

    if (this.options.dryRun) {
      console.log(`[DRY RUN] Would download ${relativePath}`);
      return;
    }

    const url = this.buildFileUrl(relativePath);

    const response = await this.authenticator.authedRealmFetch(url, {
      headers: {
        Accept: SupportedMimeType.CardSource,
      },
    });

    if (!response.ok) {
      throw new Error(
        `Failed to download: ${response.status} ${response.statusText}`,
      );
    }

    const localDir = path.dirname(localPath);
    await fs.mkdir(localDir, { recursive: true });

    // Classify by what the realm served rather than by the requested name, so
    // this agrees with `file read` on paths whose extension is absent or does
    // not describe the bytes. Falls back to the name when the header is absent.
    const servedContentType = response.headers.get('content-type');
    const isBinary = servedContentType
      ? isBinaryContentType(servedContentType)
      : isBinaryFilename(relativePath);

    if (isBinary) {
      const buffer = Buffer.from(await response.arrayBuffer());
      await fs.writeFile(localPath, buffer);
    } else {
      const content = await response.text();
      await fs.writeFile(localPath, content, 'utf8');
    }
    console.log(`  Downloaded: ${relativePath}`);
  }

  protected async deleteFile(
    relativePath: string,
    final = false,
  ): Promise<void> {
    if (isProtectedFile(relativePath)) {
      console.log(`  Skipped (protected): ${relativePath}`);
      return;
    }

    console.log(`Deleting remote: ${relativePath}`);

    if (this.options.dryRun) {
      console.log(`[DRY RUN] Would delete ${relativePath}`);
      return;
    }

    const url = this.buildFileUrl(relativePath);
    const startedAt = Date.now();

    let response: Response;
    try {
      response = await this.authenticator.authedRealmFetch(url, {
        method: 'DELETE',
        headers: this.writeHeaders(
          {
            Accept: SupportedMimeType.CardSource,
          },
          final,
        ),
        signal: AbortSignal.timeout(DELETE_TIMEOUT_MS),
      });
    } catch (error) {
      this.writeMayLandLate = true;
      let elapsedMs = Date.now() - startedAt;
      console.error(
        `  Delete request failed after ${elapsedMs}ms: ${relativePath}`,
      );
      if (
        error instanceof Error &&
        (error.name === 'TimeoutError' || error.name === 'AbortError')
      ) {
        let deleteApplied = await this.verifyDeleteApplied(relativePath);
        if (deleteApplied === true) {
          console.warn(
            `  Delete response timed out after ${DELETE_TIMEOUT_MS}ms, but ${relativePath} is already gone on the realm; continuing`,
          );
          return;
        }
        throw new Error(
          `Timed out deleting ${relativePath} after ${DELETE_TIMEOUT_MS}ms`,
          { cause: error },
        );
      }
      throw error;
    }

    let elapsedMs = Date.now() - startedAt;
    console.log(
      `  Delete response for ${relativePath}: ${response.status} ${response.statusText} (${elapsedMs}ms)`,
    );

    if (!response.ok && response.status !== 404) {
      const refusal = describeOAuthPolicyRefusal(
        await response.text().catch(() => ''),
      );
      throw new Error(
        `Failed to delete: ${response.status} ${response.statusText}${refusal ? ` — ${refusal}` : ''}`,
      );
    }

    console.log(`  Deleted: ${relativePath}`);
  }

  private async verifyDeleteApplied(
    relativePath: string,
  ): Promise<boolean | 'unknown'> {
    const url = this.buildFileUrl(relativePath);
    try {
      const response = await this.authenticator.authedRealmFetch(url, {
        headers: {
          Accept: SupportedMimeType.CardSource,
        },
        signal: AbortSignal.timeout(DELETE_TIMEOUT_PROBE_MS),
      });
      console.warn(
        `  Delete-timeout probe for ${relativePath}: ${response.status} ${response.statusText}`,
      );
      return response.status === 404 ? true : false;
    } catch (probeError) {
      console.warn(
        `  Delete-timeout probe failed for ${relativePath}:`,
        probeError,
      );
      return 'unknown';
    }
  }

  protected async deleteLocalFile(localPath: string): Promise<void> {
    console.log(`Deleting local: ${localPath}`);

    if (this.options.dryRun) {
      console.log(`[DRY RUN] Would delete local file ${localPath}`);
      return;
    }

    try {
      await fs.unlink(localPath);
      console.log(`  Deleted: ${localPath}`);
    } catch (err: any) {
      if (err.code !== 'ENOENT') throw err;
    }
  }

  private getIgnoreInstance(dirPath: string): Promise<Ignore> {
    const cached = this.ignoreCache.get(dirPath);
    if (cached) return cached;

    const build = (async () => {
      const ig = ignore();
      let currentPath = dirPath;
      const rootPath = this.options.localDir;

      while (currentPath.startsWith(rootPath)) {
        const gitignorePath = path.join(currentPath, '.gitignore');
        if (await pathExists(gitignorePath)) {
          try {
            const gitignoreContent = await fs.readFile(gitignorePath, 'utf8');
            ig.add(gitignoreContent);
          } catch (error) {
            console.warn(
              `Warning: Could not read .gitignore file at ${gitignorePath}:`,
              error,
            );
          }
        }

        const boxelignorePath = path.join(currentPath, '.boxelignore');
        if (await pathExists(boxelignorePath)) {
          try {
            const boxelignoreContent = await fs.readFile(
              boxelignorePath,
              'utf8',
            );
            ig.add(boxelignoreContent);
          } catch (error) {
            console.warn(
              `Warning: Could not read .boxelignore file at ${boxelignorePath}:`,
              error,
            );
          }
        }

        const parentPath = path.dirname(currentPath);
        if (parentPath === currentPath) break;
        currentPath = parentPath;
      }

      return ig;
    })();

    this.ignoreCache.set(dirPath, build);
    return build;
  }

  private async shouldIgnoreFile(
    relativePath: string,
    fullPath: string,
  ): Promise<boolean> {
    const fileName = path.basename(relativePath);

    if (fileName === '.boxel-sync.json') {
      return true;
    }

    if (fileName.startsWith('.')) {
      return true;
    }

    const dirPath = path.dirname(fullPath);
    const ig = await this.getIgnoreInstance(dirPath);
    const normalizedPath = relativePath.replace(/\\/g, '/');

    return ig.ignores(normalizedPath);
  }

  private shouldIgnoreRemoteFile(relativePath: string): boolean {
    const fileName = path.basename(relativePath);
    if (fileName.startsWith('.')) {
      return true;
    }
    return false;
  }

  abstract sync(): Promise<void>;
}
