// The realm server's `Downloads` for the MCP connector: a file the model names
// by URL (`boxel_upload_file`), fetched through the outbound client. The
// client refuses any destination that isn't a public https address, before
// connecting and on every redirect, and reads the body only up to its cap, so
// nothing past the cap is ever held. The fetch sends no credential and nothing
// from the request that led to it.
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
import type {
  Outcome,
  RealmRefusal,
} from '@cardstack/mcp-server/src/realm-access';
import {
  outboundFetch,
  outboundSettings,
  OutboundRefusedError,
  OutboundResponseTooLargeError,
  OutboundTimeoutError,
} from './outbound/client.ts';

export const mcpDownloads: Downloads = {
  async fetch({ url, maxBytes, timeoutMs }: DownloadInput) {
    return await download(url, maxBytes, timeoutMs);
  },
};

async function download(
  url: string,
  maxBytes: number,
  timeoutMs: number,
): Promise<Outcome<Download>> {
  let host = hostOf(url);
  let signal = AbortSignal.timeout(timeoutMs);
  // The call's cap is the lower of what the tool asks and the path's own,
  // which an operator may lower.
  let cap = Math.min(
    maxBytes,
    outboundSettings().responseSizeCaps['mcp-upload'],
  );
  try {
    let response = await outboundFetch({
      url,
      method: 'GET',
      headers: {},
      signal,
      sizePath: 'mcp-upload',
      responseSizeCap: cap,
      destinationSetBy: 'user',
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return invalid(`${host} answered ${response.status}.`);
    }
    return { bytes: new Uint8Array(await response.arrayBuffer()) };
  } catch (error) {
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
