import type { Command } from 'commander';
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import type { ProfileManager } from '../../lib/profile-manager.ts';
import { resolveRealmAuthenticator } from '../../lib/auth-resolver.ts';
import { resolveRealmIdentifier } from '../../lib/resolve-realm-identifier.ts';
import { resolveRealmSecretSeed } from '../../lib/prompt.ts';
import type { RealmAuthenticator } from '../../lib/realm-authenticator.ts';
import { ensureTrailingSlash } from '@cardstack/runtime-common/paths';
import { SupportedMimeType } from '@cardstack/runtime-common/supported-mime-type';
import { isBinaryFilename } from '@cardstack/runtime-common/infer-content-type';
import { FG_GREEN, FG_RED, DIM, RESET } from '../../lib/colors.ts';
import { cliLog } from '../../lib/cli-log.ts';
import { describeFetchError } from '../../lib/describe-fetch-error.ts';
import { shellWord } from '../../lib/shell-word.ts';
import {
  confirmPolicyAuditFor,
  sendConfirmingPolicyAudit,
  type ConfirmPolicyAudit,
} from '../../lib/policy-audit.ts';

export interface WriteResult {
  ok: boolean;
  error?: string;
  /**
   * The client request id the write carried (`X-Boxel-Client-Request-Id`).
   * The realm records it on the write's index job, so
   * `boxel realm indexing-errors --touched-by <id>` reports on this write.
   */
  clientRequestId?: string;
}

export interface WriteCommandOptions {
  profileManager?: ProfileManager;
  /** Pre-resolved realm secret seed for administrative (seed) auth. */
  realmSecretSeed?: string;
  /** @internal Test hook: supply an already-constructed authenticator. */
  authenticator?: RealmAuthenticator;
  /**
   * When false, the write carries `X-Boxel-Realm-Events: none`, so the realm
   * indexes it without announcing it to its subscribers. For deploys, whose
   * changes open tabs pick up on their next load. On by default.
   */
  realmEvents?: boolean;
  /**
   * Asked when the realm refuses the write because it saves a policy change
   * that lets people who aren't signed in use keys shared into a workspace;
   * agreeing sends it again with the confirmation. Without it, the refusal is
   * the answer.
   */
  confirmPolicyAudit?: ConfirmPolicyAudit;
}

interface WriteCliOptions {
  realm: string;
  file?: string;
  json?: boolean;
  realmSecretSeed?: boolean;
  realmEvents?: boolean;
  confirmSharedKeys?: boolean;
}

/**
 * Write a file to a realm. Path should include the file extension.
 *
 * Content bound for a path that is textual by extension (.gts / .json / .md
 * / etc.) is sent with the card+source MIME type. Everything else — raw
 * `Uint8Array` content, and strings bound for a path that is not textual —
 * is sent with `application/octet-stream`, which the realm-server routes to
 * `upsertBinaryFile` and writes verbatim.
 *
 * Auth is resolved via `resolveRealmAuthenticator`: a realm secret seed (when
 * supplied) mints a JWT locally as the realm-server bot; otherwise the active
 * Matrix profile's per-realm JWT is used.
 */
export async function write(
  realmUrl: string,
  path: string,
  content: string | Uint8Array,
  options?: WriteCommandOptions,
): Promise<WriteResult> {
  let resolvedRealm = await resolveRealmIdentifier(realmUrl, {
    profileManager: options?.profileManager,
  });
  if (!resolvedRealm.ok) {
    return { ok: false, error: resolvedRealm.error };
  }
  realmUrl = resolvedRealm.url;
  let resolution = resolveRealmAuthenticator({
    realmUrl,
    realmSecretSeed: options?.realmSecretSeed,
    profileManager: options?.profileManager,
    authenticator: options?.authenticator,
  });
  if (!resolution.ok) {
    return { ok: false, error: resolution.error };
  }
  let authenticator = resolution.authenticator;

  let url = new URL(path, ensureTrailingSlash(realmUrl)).href;
  let pathIsBinary = isBinaryFilename(path);

  // Defense-in-depth for programmatic callers (BoxelClient.write, tests).
  // The CLI wrapper has an earlier guard against `--file image.png` →
  // `notes.md` style misuse, but the library function is also reachable
  // without going through that branch. Raw bytes at a text extension are
  // refused: the realm would serve them back as text and the UTF-8 decode
  // would corrupt them.
  if (typeof content !== 'string' && !pathIsBinary) {
    return {
      ok: false,
      error:
        `Path ${path} is text by extension but content is bytes. ` +
        `Refusing to write to avoid silent corruption.`,
    };
  }

  // The mirror case is safe and stays allowed: a string bound for a path that
  // is binary by extension (or has no extension at all) is UTF-8 encoded and
  // sent down the byte path, which stores it verbatim. Encoding a string is
  // lossless, so nothing is corrupted by taking this route.
  let body: string | Uint8Array =
    typeof content === 'string' && pathIsBinary
      ? new TextEncoder().encode(content)
      : content;
  let isBinary = typeof body !== 'string';
  // A resend after a refused policy audit carries the same id: the refused
  // attempt wrote nothing, so only the resend's index job carries it.
  let clientRequestId = randomUUID();

  try {
    let response = await sendConfirmingPolicyAudit(
      (confirmation) =>
        authenticator.authedRealmFetch(url, {
          method: 'POST',
          headers: {
            ...confirmation,
            'X-Boxel-Client-Request-Id': clientRequestId,
            ...(isBinary
              ? { 'Content-Type': SupportedMimeType.OctetStream }
              : {
                  Accept: SupportedMimeType.CardSource,
                  'Content-Type': SupportedMimeType.CardSource,
                }),
            ...(options?.realmEvents === false
              ? { 'X-Boxel-Realm-Events': 'none' }
              : {}),
          },
          // Both branches of `body: string | Uint8Array` are valid BodyInit
          // values, but TS narrows them as a union that doesn't unify against
          // the fetch signature without a hint.
          body: body as BodyInit,
        }),
      options?.confirmPolicyAudit,
    );

    if (!response.ok) {
      let body = await response.text().catch(() => '(no body)');
      return {
        ok: false,
        error: `HTTP ${response.status}: ${body.slice(0, 300)}`,
      };
    }

    return { ok: true, clientRequestId };
  } catch (err) {
    // A request that never got a response (refused, reset, closed) surfaces
    // from fetch as a bare "fetch failed"; the reason is on its cause.
    return { ok: false, error: describeFetchError(err) };
  }
}

/** Write to stderr so hints don't pollute stdout (important when piping/--json). */
function stderr(msg: string): void {
  process.stderr.write(msg + '\n');
}

async function readStdin(): Promise<string> {
  let chunks: Buffer[] = [];
  for await (let chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf-8');
}

export function registerWriteCommand(parent: Command): void {
  parent
    .command('write')
    .description('Write a file to a realm (reads content from STDIN or --file)')
    .argument(
      '<path>',
      'Realm-relative file path (e.g., hello.gts, Cards/my-card.json)',
    )
    .requiredOption('--realm <realm-url>', 'The realm URL to write to')
    .option(
      '--file <filepath>',
      'Read content from a local file instead of STDIN',
    )
    .option(
      '--realm-secret-seed',
      'Administrative auth: prompt for a realm secret seed and mint a JWT locally instead of using the active profile (env: BOXEL_REALM_SECRET_SEED; names the paired Matrix server from MATRIX_SERVER_NAME)',
    )
    .option(
      '--no-realm-events',
      'Index the write without announcing it to open tabs, which pick it up on their next load (for deploys)',
    )
    .option(
      '--confirm-shared-keys',
      "Save a policy change that lets people who aren't signed in use keys shared into a workspace, after listing them, without asking",
    )
    .option('--json', 'Output raw JSON response')
    .action(async (filePath: string, opts: WriteCliOptions) => {
      // Resolve the seed before consuming stdin: when content arrives on stdin
      // and --realm-secret-seed prompts, both would contend for stdin. Wrapped
      // so a seed-resolution throw (e.g. non-TTY stdin) is a clean error.
      let realmSecretSeed: string | undefined;
      try {
        realmSecretSeed = await resolveRealmSecretSeed(
          opts.realmSecretSeed === true,
        );
      } catch (err) {
        stderr(
          `${FG_RED}Error:${RESET} ${err instanceof Error ? err.message : String(err)}`,
        );
        process.exit(1);
      }

      let content: string | Uint8Array;
      if (opts.file) {
        // Refuse a binary source bound for a text destination (e.g.
        // `write notes.md --file image.png`) — the realm would serve those
        // bytes back as text and the UTF-8 decode would corrupt them. The
        // mirror case (a text source at a binary destination) is lossless,
        // so it is allowed and rides the byte path.
        const srcIsBinary = isBinaryFilename(opts.file);
        const dstIsBinary = isBinaryFilename(filePath);
        if (srcIsBinary && !dstIsBinary) {
          stderr(
            `${FG_RED}Error:${RESET} source file ${opts.file} is binary but ` +
              `destination path ${filePath} is text. Refusing to write to ` +
              `avoid silent corruption — rename the destination to match.`,
          );
          process.exit(1);
        }
        try {
          // Binary source files are read as raw bytes so write() can
          // hand them to the realm unchanged; forcing utf-8 would
          // corrupt their payloads silently.
          content = srcIsBinary
            ? readFileSync(opts.file)
            : readFileSync(opts.file, 'utf-8');
        } catch (err) {
          stderr(
            `${FG_RED}Error:${RESET} Could not read file: ${err instanceof Error ? err.message : String(err)}`,
          );
          process.exit(1);
        }
      } else {
        if (process.stdin.isTTY) {
          stderr(
            `${DIM}Reading from STDIN. Type or paste content, then press Enter followed by Ctrl+D to finish.${RESET}`,
          );
        }
        content = await readStdin();
        stderr(
          `${DIM}Received ${content.length} bytes. Writing to realm...${RESET}`,
        );
      }

      let result: WriteResult;
      try {
        result = await write(opts.realm, filePath, content, {
          realmSecretSeed,
          realmEvents: opts.realmEvents,
          confirmPolicyAudit: confirmPolicyAuditFor({
            confirmed: opts.confirmSharedKeys,
          }),
        });
      } catch (err) {
        stderr(
          `${FG_RED}Error:${RESET} ${err instanceof Error ? err.message : String(err)}`,
        );
        process.exit(1);
      }

      if (opts.json) {
        cliLog.output(JSON.stringify(result, null, 2));
      } else if (result.ok) {
        console.log(
          `${FG_GREEN}Written:${RESET} ${filePath} ${DIM}→${RESET} ${opts.realm}`,
        );
        console.log(
          `Client request id: ${result.clientRequestId} ${DIM}(check its indexing: boxel realm indexing-errors --realm ${shellWord(opts.realm)} --touched-by ${result.clientRequestId})${RESET}`,
        );
      } else {
        stderr(`${FG_RED}Error:${RESET} ${result.error}`);
      }

      if (!result.ok) {
        process.exit(1);
      }
    });
}
