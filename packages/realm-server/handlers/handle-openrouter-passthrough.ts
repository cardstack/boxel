import type Koa from 'koa';
import type { DBAdapter } from '@cardstack/runtime-common';
import {
  logger,
  sanitizeLoggingCorrelationId,
  X_BOXEL_LOGGING_CORRELATION_ID_HEADER,
} from '@cardstack/runtime-common';
import * as Sentry from '@sentry/node';

import {
  AllowedProxyDestinations,
  systemKeyName,
} from '../lib/allowed-proxy-destinations.ts';
import {
  forwardJsonResponse,
  handleStreamingRequest,
  isClientDisconnectError,
  outboundFailureResponse,
  outboundLogContext,
  upstreamCallSignal,
} from '../lib/proxy-forward.ts';
import {
  outboundFetch,
  sendContext,
  type OutboundCredential,
  type OutboundErrorContext,
} from '../lib/outbound/client.ts';
import { scrubError } from '../lib/outbound/scrub-error.ts';
import { CredentialScrubber } from '../lib/outbound/scrubber.ts';
import { withBillableCall } from '../lib/billable-call.ts';
import { koaAnswerSink } from '../lib/answer-sink.ts';
import {
  fetchRequestFromContext,
  sendResponseForBadRequest,
  sendResponseForError,
  sendResponseForForbiddenRequest,
  sendResponseForSystemError,
  requestUser,
} from '../middleware/index.ts';

const log = logger('openrouter-passthrough');

const OPENROUTER_CHAT_URL = 'https://openrouter.ai/api/v1/chat/completions';

/**
 * OpenAI-compatible passthrough to OpenRouter chat completions.
 *
 * Unlike `/_request-forward` (which expects a `{ url, method, requestBody }`
 * envelope and exists to proxy arbitrary whitelisted destinations), this
 * endpoint accepts a verbatim OpenAI chat-completions body and pins the
 * upstream destination to `OPENROUTER_CHAT_URL` server-side, so an
 * OpenAI-compatible client (e.g. software-factory's opencode backend)
 * can point its `baseURL` straight at the realm server.
 *
 * Auth: the realm-server JWT, or a Boxel API OAuth token holding
 * `boxel:spend-credit` (both via `jwtMiddleware`). The static
 * `Authorization` header AI-SDK clients stamp onto every request goes
 * here; we never expose the OpenRouter API key to the caller.
 *
 * Streaming: driven by `stream: true` inside the OpenAI body — the caller
 * does not pass it as a query string.
 *
 * Credit accounting / streaming framing is shared with `_request-forward`
 * via `lib/proxy-forward`, so per-user cost-deduction ordering is preserved
 * across both endpoints.
 */
export default function handleOpenRouterPassthrough({
  dbAdapter,
}: {
  dbAdapter: DBAdapter;
}) {
  return async function (ctxt: Koa.Context, _next: Koa.Next) {
    // The billable call's timing line counts the handler's own work from here.
    let requestStartedAt = Date.now();
    // Shares the user's in-flight slots with `_request-forward`, so an
    // abandoned call here keeps one of them from that user's calls on either
    // endpoint until the upstream one finishes. Cancelling it is what gives
    // the slot back.
    let sink = koaAnswerSink(ctxt);
    let clientGone = sink.gone;
    // Holds every form of the credential the outbound client attaches. No
    // error from this call is logged, reported or answered with until it has
    // been scrubbed with it.
    let scrubber = new CredentialScrubber();
    // The key and the URL, once the call has a key.
    let call: OutboundErrorContext | undefined;

    try {
      // The user a session or an OAuth caller names (`requestUser`, since an
      // OAuth caller carries no session claims).
      const matrixUserId = requestUser(ctxt);
      if (!matrixUserId) {
        await sendResponseForForbiddenRequest(
          ctxt,
          'Token is required to forward requests',
        );
        return;
      }

      const request = await fetchRequestFromContext(ctxt);
      const rawBody = await request.text();
      let openAIBody: Record<string, unknown>;
      try {
        openAIBody = JSON.parse(rawBody);
      } catch {
        await sendResponseForBadRequest(ctxt, 'Request body is not valid JSON');
        return;
      }
      if (
        typeof openAIBody !== 'object' ||
        openAIBody === null ||
        Array.isArray(openAIBody)
      ) {
        await sendResponseForBadRequest(
          ctxt,
          'Request body must be a JSON object',
        );
        return;
      }
      const isStreaming = openAIBody.stream === true;

      const destinationsConfig =
        AllowedProxyDestinations.getInstance(dbAdapter);
      const destinationConfig =
        await destinationsConfig.getDestinationConfig(OPENROUTER_CHAT_URL);
      if (!destinationConfig) {
        // Misconfiguration on the server side — OpenRouter must be in the
        // proxy_endpoints whitelist for this endpoint to function.
        await sendResponseForSystemError(
          ctxt,
          'OpenRouter passthrough is not configured on this realm server',
        );
        return;
      }

      if (isStreaming && !destinationConfig.supportsStreaming) {
        await sendResponseForBadRequest(
          ctxt,
          'Streaming is not supported for the OpenRouter passthrough',
        );
        return;
      }

      // Admit the call against the user's credits, forward it, and charge
      // for what it cost. See withBillableCall for how one user's concurrent
      // calls are bounded.
      await withBillableCall(
        {
          dbAdapter,
          matrixUserId,
          creditStrategy: destinationConfig.creditStrategy,
          signal: clientGone,
          destination: destinationConfig.url,
          route: '_openrouter',
          requestStartedAt,
          correlationId:
            sanitizeLoggingCorrelationId(
              ctxt.get(X_BOXEL_LOGGING_CORRELATION_ID_HEADER),
            ) ?? undefined,
        },
        (errorMessage) => sendResponseForForbiddenRequest(ctxt, errorMessage),
        async () => {
          const headers: Record<string, string> = {
            'Content-Type': 'application/json',
          };
          // OpenRouter always takes its key as a bearer token, whatever the
          // endpoint's configured auth method.
          const credential: OutboundCredential = {
            name: systemKeyName(destinationConfig.url),
            value: destinationConfig.apiKey,
            placement: {
              in: 'header',
              header: 'Authorization',
              scheme: 'Bearer',
            },
          };
          const finalBody = JSON.stringify(openAIBody);
          call = sendContext(credential.name, OPENROUTER_CHAT_URL);

          if (isStreaming) {
            return await handleStreamingRequest(
              sink,
              OPENROUTER_CHAT_URL,
              'POST',
              headers,
              finalBody,
              matrixUserId,
              clientGone,
              {
                credential,
                scrubber,
                responseSizeCap: destinationConfig.responseSizeCap,
              },
            );
          }

          // Released once the response exists: cancelling after that would
          // discard the charge for tokens the provider has already generated
          // and billed us for, rather than saving anything.
          const upstreamCall = upstreamCallSignal(clientGone);
          const externalResponse = await outboundFetch({
            url: OPENROUTER_CHAT_URL,
            method: 'POST',
            headers,
            body: finalBody,
            signal: upstreamCall.signal,
            sizePath: 'system-key',
            responseSizeCap: destinationConfig.responseSizeCap,
            destinationSetBy: 'platform',
            credential,
            scrubber,
          });
          upstreamCall.release();
          return await forwardJsonResponse(sink, externalResponse, {
            chargesForUsage: destinationConfig.creditStrategy.chargesForUsage,
          });
        },
      );
    } catch (error) {
      scrubError(error, scrubber);
      if (isClientDisconnectError(error, clientGone)) {
        // Cancelling on purpose is not a fault: there is no one left to
        // answer and nothing to page anyone about.
        log.info(
          'Client disconnected during openrouter passthrough; upstream call cancelled',
        );
        return;
      }
      let failure = outboundFailureResponse(error);
      if (failure) {
        log.warn(
          `OpenRouter passthrough stopped by the outbound guard: ${failure.message}${outboundLogContext(error, call)}`,
        );
        await sendResponseForError(
          ctxt,
          failure.status,
          failure.statusText,
          failure.message,
        );
        return;
      }
      log.error(
        `Error in openrouter-passthrough handler${outboundLogContext(error, call)}:`,
        error,
      );
      Sentry.captureException(error);
      await sendResponseForSystemError(
        ctxt,
        'An error occurred while processing the request',
      );
    }
  };
}
