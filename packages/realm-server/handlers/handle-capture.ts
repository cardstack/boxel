import type Koa from 'koa';

import {
  sanitizeLoggingCorrelationId,
  X_BOXEL_LOGGING_CORRELATION_ID_HEADER,
} from '@cardstack/runtime-common';
import type { Refusal } from '@cardstack/runtime-common/realm-procedures/refusal';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';

import {
  fetchRequestFromContext,
  setContextResponse,
} from '../middleware/index.ts';
import {
  realmTarget,
  targetRefusal,
  type ServeCodec,
} from '../realm-procedures/http.ts';
import {
  decodeCapture,
  type CaptureInput,
  type CaptureOutcome,
} from '../realm-procedures/procedures/capture.ts';
import { normalizeRealmURL } from '../utils/realm-url.ts';

/**
 * `POST /_capture`, also answered at its former names `/_capture-card` and
 * `/_screenshot-card`: the codec `serve` runs the `capture` procedure with
 * (`realm-procedures/procedures/capture.ts`, which says what a capture is,
 * where it is stored, and who is served it).
 *
 * The realm the body names is the call's target, read before Clear: a body
 * that isn't JSON, has no `data.attributes` or no `realmURL` is a 400, a
 * `realmURL` that is no URL a 400, and a realm this server doesn't register a
 * 404. Clear then admits the caller at `read` on that realm, by its ACL. The
 * rest of the body is decoded only for a caller Clear admitted, each
 * malformed field a 400 naming it.
 *
 * Response (201): `data.attributes` carries the raw capture fields
 * (`status`, `base64`, `width`, `height`, `contentType`) for
 * byte-compatibility with current-shape callers, plus `captures:
 * [{name, url, width, height, deviceScaleFactor, base64?}]` on every ready
 * response. `url` is the durable served URL when the capture persisted under
 * its identity, and null when nothing persists (a batch, a `target` capture,
 * a non-capture format such as fitted, a card or file the index doesn't
 * know, a server without a MediaCache store, or an OAuth caller): embed the
 * `base64` then. A render that fails is a 201 whose `status` says so. A
 * render still running when the wait budget runs out is a 503 with
 * `Retry-After`; the retry answers from the store.
 *
 * Request body (JSON:API):
 * ```json
 * {
 *   "data": {
 *     "type": "capture",
 *     "attributes": {
 *       "realmURL": "https://realm.example/user/workspace/",
 *       "cardId": "https://realm.example/user/workspace/Person/fadhlan",
       // or, for a file: "fileURL": "https://realm.example/user/workspace/brand.html"
 *       "format": "isolated",
 *       "includeBase64": true,
 *       "captureSpec": {
 *         "viewport": { "width": 1280, "height": 800 },
 *         "deviceScaleFactor": 2,
 *         "fullPage": true,
 *         "clip": { "x": 0, "y": 0, "width": 400, "height": 300 }
 *       }
 *     }
 *   }
 * }
 * ```
 *
 * `captureSpec` is optional; every field within it is optional. It is
 * validated by the shared strict parse in `capture-spec.ts` (viewport ≤
 * 4096×16384, deviceScaleFactor ≤ 3, clip bounded by the same caps as the
 * viewport and within the viewport when one is given, physical pixels per
 * edge ≤ the Chromium texture cap, `fullPage` and `clip` mutually exclusive
 * — the prerender server's capture route and the GET `_capture/` URL
 * DSL run the identical parse), so the worker downstream can treat it as
 * trusted. The parse is strict: a field the engine cannot honor is refused
 * by name — never ignored — and default-valued fields (`fullPage: false`,
 * `deviceScaleFactor: 1`, the engine's 800×600 viewport) are elided so
 * equal capture intents classify identically. Invalid specs return a 400
 * naming the offending field. The one bound no request-time parse can
 * enforce — a fullPage capture's document extent — is checked against the
 * same physical-pixel cap at capture time.
 * A singular spec is part of the canonical capture identity — its hash keys
 * the MediaCache ledger — so a custom capture persists and serves on its own
 * GET `_capture/` URL (`?viewport=…&dsf=…`) exactly like a format-only
 * one: ledger fast path, coalescing, and `captures[].url` all apply.
 * `format` may be `isolated`, `embedded`, or `fitted`. The `fitted` format
 * renders into a parent-owned box, so it requires an `envelope`
 * (`{ width, height }` in CSS px) on the captureSpec — or on every batch
 * entry; requesting it without one returns a 400. Conversely
 * `isolated`/`embedded` fill the viewport and reject an envelope. `fitted`
 * sits outside the canonical (ledger/GET-DSL) serving contract, so fitted
 * captures are always capture-only.
 *
 * A batch of captures may be requested via `captureSpec.captures`, an array
 * of named `{ name, ...overrides }` entries (bounded by
 * `CAPTURE_MAX_BATCH_ENTRIES`). Each entry's overrides win over the singular
 * `captureSpec` fields, which act as batch-wide defaults; the shared parse
 * normalizes each entry to its fully-merged spec so the capture path iterates
 * them directly — viewport-filling entries against one settled render, while
 * each distinct fitted envelope re-lays-out the same hydrated card (see
 * `CAPTURE_MAX_BATCH_ENTRIES` for the cost contract). The response's `captures`
 * then carries one `{ name, url, width, height, deviceScaleFactor, base64? }`
 * entry per capture — the same shape the canonical path emits, with `url: null`
 * since a batch is never persisted — and the top-level `base64`/`width`/`height`
 * mirror `captures[0]` for byte-compatibility with singular-shape callers.
 *
 * A batch is capture-only: the ledger's capture identity names one capture,
 * not a set, so a batch always renders fresh and returns raw bytes — no
 * ledger fast path, no MediaCache persist, and every `captures` entry's
 * `url` is null.
 *
 * The `runAs` user is derived from the authenticated JWT, or from the grant
 * of the Boxel API OAuth token the request was admitted with. An OAuth
 * caller's capture renders with tab tokens its grant bounds, is kept under a
 * reader of its own, and is answered with its bytes and no `url`.
 */

type Attributes = { attributes: Record<string, unknown> } | { invalid: string };

// Each request's body, as the target read it. The target and the input both
// read the body, and a body that isn't text is streamed, not kept, so it can
// be read only once.
const readBodies = new WeakMap<Koa.Context, Promise<Attributes>>();

// The body's `data.attributes`, or why the body has none, read once a
// request.
function attributesOf(ctxt: Koa.Context): Promise<Attributes> {
  let read = readBodies.get(ctxt);
  if (!read) {
    read = readAttributes(ctxt);
    readBodies.set(ctxt, read);
  }
  return read;
}

async function readAttributes(ctxt: Koa.Context): Promise<Attributes> {
  let body: any;
  try {
    body = await (await fetchRequestFromContext(ctxt)).json();
  } catch {
    return { invalid: 'Invalid JSON body' };
  }
  let attributes = body?.data?.attributes;
  if (!attributes || typeof attributes !== 'object') {
    return { invalid: 'Missing data.attributes in request body' };
  }
  return { attributes: attributes as Record<string, unknown> };
}

function invalid(ctxt: Koa.Context, message: string): Refusal {
  return targetRefusal(ctxt, { code: 'invalid-input' }, message);
}

export const captureCodec: ServeCodec<
  CaptureInput,
  CaptureOutcome,
  UserRequester
> = {
  async target(ctxt, deps) {
    let read = await attributesOf(ctxt);
    if ('invalid' in read) {
      return invalid(ctxt, read.invalid);
    }
    let { realmURL } = read.attributes;
    if (!realmURL || typeof realmURL !== 'string') {
      return invalid(ctxt, 'realmURL is required');
    }
    return await realmTarget(() => realmURL)(ctxt, deps);
  },

  async input(ctxt) {
    let read = await attributesOf(ctxt);
    if ('invalid' in read) {
      return invalid(ctxt, read.invalid);
    }
    let { attributes } = read;
    // The target read this same `realmURL` to the realm Clear admitted.
    let realm = normalizeRealmURL(attributes.realmURL as string)!.href;
    let decoded = decodeCapture(
      attributes,
      realm,
      sanitizeLoggingCorrelationId(
        ctxt.get(X_BOXEL_LOGGING_CORRELATION_ID_HEADER) || null,
      ),
    );
    return 'invalid' in decoded ? invalid(ctxt, decoded.invalid) : decoded;
  },

  async encode(ctxt, outcome) {
    if (outcome.kind === 'pending') {
      await setContextResponse(
        ctxt,
        new Response(null, {
          status: 503,
          headers: { 'retry-after': String(outcome.retryAfterSeconds) },
        }),
      );
      return;
    }
    await setContextResponse(
      ctxt,
      new Response(
        JSON.stringify({
          data: { type: 'capture-result', attributes: outcome.attributes },
        }),
        {
          status: 201,
          headers: { 'Content-Type': 'application/vnd.api+json' },
        },
      ),
    );
  },
};
