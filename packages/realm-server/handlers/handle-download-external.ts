import type Koa from 'koa';
import { logger } from '@cardstack/runtime-common';
import {
  fetchRequestFromContext,
  sendResponseForBadRequest,
  sendResponseForError,
} from '../middleware/index.ts';
import {
  clientDisconnectSignal,
  isClientDisconnectError,
} from '../lib/proxy-forward.ts';
import {
  describeOutboundError,
  OutboundRefusedError,
  OutboundResponseTooLargeError,
  OutboundTimeoutError,
  outboundFetch,
  sendContext,
} from '../lib/outbound/client.ts';

import { DOWNLOAD_EXTERNAL_PATH } from '../lib/request-telemetry.ts';

const log = logger('download-external');

export { DOWNLOAD_EXTERNAL_PATH };

const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const HARD_MAX_BYTES = 25 * 1024 * 1024;

interface DownloadExternalBody {
  url?: unknown;
  maxBytes?: unknown;
}

/**
 * Authenticated, SSRF-guarded binary file downloader for external URLs.
 *
 * Used by host tools (`realm.fs.download`, `DownloadFileToRealmTool`) when a
 * direct browser fetch is blocked by CORS (for example signed storage URLs on
 * Cloudflare R2, S3, or third-party media CDNs). Every outbound request passes
 * through `outboundFetch` with `destinationSetBy: 'user'` so private networks,
 * loopback addresses, metadata endpoints, DNS rebinding, and oversized bodies
 * are refused server-side.
 */
export default function handleDownloadExternal(): (
  ctxt: Koa.Context,
  next: Koa.Next,
) => Promise<void> {
  return async function (ctxt: Koa.Context) {
    let request = await fetchRequestFromContext(ctxt);
    let body: DownloadExternalBody;
    try {
      body = (await request.json()) as DownloadExternalBody;
    } catch {
      await sendResponseForBadRequest(ctxt, 'Request body must be valid JSON');
      return;
    }

    if (typeof body?.url !== 'string' || !body.url.trim()) {
      await sendResponseForBadRequest(ctxt, 'url must be a non-empty string');
      return;
    }

    let parsed: URL;
    try {
      parsed = new URL(body.url);
    } catch {
      await sendResponseForBadRequest(ctxt, 'url is not a valid URL');
      return;
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      await sendResponseForBadRequest(
        ctxt,
        'url must use the http: or https: protocol',
      );
      return;
    }

    let maxBytes = DEFAULT_MAX_BYTES;
    if (body.maxBytes !== undefined) {
      if (
        typeof body.maxBytes !== 'number' ||
        !Number.isFinite(body.maxBytes) ||
        body.maxBytes <= 0
      ) {
        await sendResponseForBadRequest(
          ctxt,
          'maxBytes must be a positive number',
        );
        return;
      }
      maxBytes = Math.min(Math.floor(body.maxBytes), HARD_MAX_BYTES);
    }

    let clientGone = clientDisconnectSignal(ctxt);
    let errorContext = sendContext(undefined, parsed.href);

    let response: Response;
    try {
      response = await outboundFetch({
        url: parsed.href,
        method: 'GET',
        headers: {},
        sizePath: 'call-api',
        responseSizeCap: maxBytes,
        destinationSetBy: 'user',
        signal: clientGone,
      });
    } catch (error) {
      if (isClientDisconnectError(error, clientGone)) {
        return;
      }
      if (error instanceof OutboundResponseTooLargeError) {
        await sendResponseForError(
          ctxt,
          413,
          'Payload Too Large',
          `Download exceeded the ${maxBytes}-byte size limit`,
        );
        return;
      }
      if (error instanceof OutboundRefusedError) {
        await sendResponseForError(
          ctxt,
          400,
          'Bad Request',
          `Destination refused: ${error.message}`,
        );
        return;
      }
      if (error instanceof OutboundTimeoutError) {
        await sendResponseForError(
          ctxt,
          504,
          'Gateway Timeout',
          `Upstream download timed out (${describeOutboundError(error, errorContext)})`,
        );
        return;
      }
      log.warn(
        `external download failed: ${describeOutboundError(error, errorContext)}`,
      );
      await sendResponseForError(
        ctxt,
        502,
        'Bad Gateway',
        `Upstream download failed: ${describeOutboundError(error, errorContext)}`,
      );
      return;
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      let status =
        response.status >= 400 && response.status < 600 ? response.status : 502;
      await sendResponseForError(
        ctxt,
        status,
        response.statusText || 'Bad Gateway',
        `Upstream returned ${response.status} ${response.statusText}`,
      );
      return;
    }

    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await response.arrayBuffer());
    } catch (error) {
      if (isClientDisconnectError(error, clientGone)) {
        return;
      }
      if (error instanceof OutboundResponseTooLargeError) {
        await sendResponseForError(
          ctxt,
          413,
          'Payload Too Large',
          `Download exceeded the ${maxBytes}-byte size limit`,
        );
        return;
      }
      if (error instanceof OutboundTimeoutError) {
        await sendResponseForError(
          ctxt,
          504,
          'Gateway Timeout',
          `Upstream download timed out while reading body`,
        );
        return;
      }
      log.warn(
        `external download body read failed: ${describeOutboundError(error, errorContext)}`,
      );
      await sendResponseForError(
        ctxt,
        502,
        'Bad Gateway',
        `Upstream download failed while reading body`,
      );
      return;
    }

    let contentType =
      response.headers.get('content-type') || 'application/octet-stream';
    ctxt.status = 200;
    ctxt.set('Content-Type', contentType);
    ctxt.set('Content-Length', String(bytes.byteLength));
    ctxt.set('X-Content-Type-Options', 'nosniff');
    ctxt.set('Cache-Control', 'no-store');
    ctxt.body = Buffer.from(bytes);
  };
}
