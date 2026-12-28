// The realm server's `Downloads` for the MCP connector: a file the model names
// by URL (`boxel_upload_file`), fetched through the outbound client and
// opened by the realm's write once it has admitted the caller, which streams
// the body to disk. The client refuses any destination that isn't a public
// https address, before connecting and on every redirect, and reads the body
// only up to its cap, so nothing past the cap is ever read. The fetch sends no
// credential and nothing from the request that led to it.
//
// The answers name the destination's host only: an attached file's URL lets
// anyone holding it read the file, so neither its path nor its query goes
// back to the model. The outbound client's own log lines record only its
// origin for these downloads.

import type {
  Download,
  DownloadInput,
  Downloads,
} from '@cardstack/mcp-server/src/types';
import {
  BodyRefused,
  type Outcome,
  type RealmRefusal,
} from '@cardstack/mcp-server/src/realm-access';
import {
  outboundFetch,
  outboundSettings,
  OutboundRefusedError,
  OutboundResponseTooLargeError,
  OutboundTimeoutError,
} from './outbound/client.ts';

// How many downloads this process holds open at once. Each streams into the
// realm's write, which stages it to disk, but a `.json` file is read whole
// into memory to be checked, so the bound is what keeps parallel uploads
// from holding more than this many files' worth: a download past it is
// refused `unavailable` before anything is fetched.
export const MCP_DOWNLOADS_AT_ONCE = 8;

let openDownloads = 0;

export const mcpDownloads: Downloads = {
  async open({ url, maxBytes, timeoutMs }: DownloadInput) {
    if (openDownloads >= MCP_DOWNLOADS_AT_ONCE) {
      return unavailable(
        'Too many uploads are in progress; try again shortly.',
      );
    }
    openDownloads++;
    let released = false;
    // A download holds its place until its body is read to the end, fails,
    // is cancelled, or runs out of time, whichever is first.
    let release = () => {
      if (!released) {
        released = true;
        openDownloads--;
      }
    };
    let opened = await download(url, maxBytes, timeoutMs, release);
    if (!('stream' in opened)) {
      release();
    }
    return opened;
  },
};

async function download(
  url: string,
  maxBytes: number,
  timeoutMs: number,
  release: () => void,
): Promise<Outcome<Download>> {
  let host = hostOf(url);
  let signal = AbortSignal.timeout(timeoutMs);
  signal.addEventListener('abort', release, { once: true });
  // The call's cap is the lower of what the tool asks and the path's own,
  // which an operator may lower.
  let cap = Math.min(
    maxBytes,
    outboundSettings().responseSizeCaps['mcp-upload'],
  );
  let refusalOf = (error: unknown) =>
    refusalOfError(error, { host, cap, signal, timeoutMs });
  let response: Response;
  try {
    response = await outboundFetch({
      url,
      method: 'GET',
      headers: {},
      signal,
      sizePath: 'mcp-upload',
      responseSizeCap: cap,
      destinationSetBy: 'user',
    });
  } catch (error) {
    return refusalOf(error);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return invalid(`${host} answered ${response.status}.`);
  }
  let contentType = response.headers.get('content-type') ?? undefined;
  let reader = response.body?.getReader();
  return {
    ...(contentType ? { contentType } : {}),
    stream: new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (!reader) {
          release();
          controller.close();
          return;
        }
        try {
          let { done, value } = await reader.read();
          if (done) {
            release();
            controller.close();
          } else {
            controller.enqueue(value);
          }
        } catch (error) {
          release();
          controller.error(new BodyRefused(refusalOf(error)));
        }
      },
      async cancel(reason) {
        release();
        await reader?.cancel(reason).catch(() => undefined);
      },
    }),
  };
}

// The refusal for a download that failed, at opening or partway through its
// body.
function refusalOfError(
  error: unknown,
  {
    host,
    cap,
    signal,
    timeoutMs,
  }: { host: string; cap: number; signal: AbortSignal; timeoutMs: number },
): RealmRefusal {
  let tooLarge = inChain(error, OutboundResponseTooLargeError);
  if (tooLarge) {
    return invalid(`The file at ${host} is larger than ${cap} bytes.`);
  }
  let refused = inChain(error, OutboundRefusedError);
  if (refused) {
    return invalid(
      refused.reason === 'address'
        ? `${host} is not a public address, or redirects to one that isn't.`
        : refused.reason === 'scheme'
          ? 'Only https URLs are fetched.'
          : refused.reason === 'too-many-redirects'
            ? `${host} redirected too many times.`
            : 'The URL is not valid.',
    );
  }
  if (signal.aborted || inChain(error, OutboundTimeoutError)) {
    return unavailable(
      `${host} did not send the file within ${Math.round(timeoutMs / 1000)} seconds.`,
    );
  }
  return unavailable(`The file could not be fetched from ${host}.`);
}
function invalid(message: string): RealmRefusal {
  return { refused: 'invalid-input', message };
}

function unavailable(message: string): RealmRefusal {
  return { refused: 'unavailable', message };
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'the URL';
  }
}

// The error of class `type` in `error`'s cause chain: a body read that the
// size cap ended rejects with the cap's error, which a stream may wrap.
function inChain<T extends Error>(
  error: unknown,
  type: abstract new (...args: any[]) => T,
): T | undefined {
  let cursor: unknown = error;
  for (let depth = 0; cursor != null && depth < 8; depth++) {
    if (cursor instanceof type) {
      return cursor;
    }
    cursor = (cursor as { cause?: unknown }).cause;
  }
  return undefined;
}
