import { logger } from '@cardstack/runtime-common';
import type { Refusal } from '@cardstack/runtime-common/realm-procedures/refusal';
import type {
  RunRequester,
  UserRequester,
} from '@cardstack/runtime-common/realm-procedures/requester';
import {
  defineProcedure,
  ProcedureFailure,
} from '@cardstack/runtime-common/realm-procedures/contract';
import { AllowedProxyDestinations } from '../../lib/allowed-proxy-destinations.ts';
import type { AnswerSink } from '../../lib/answer-sink.ts';
import {
  forwardJsonResponse,
  handleStreamingRequest,
  isClientDisconnectError,
  outboundFailureResponse,
  outboundLogContext,
  systemKeyCredential,
  upstreamCallSignal,
} from '../../lib/proxy-forward.ts';
import {
  forbiddenOutboundHeaders,
  outboundFetch,
  sendContext,
  type OutboundErrorContext,
} from '../../lib/outbound/client.ts';
import { scrubError } from '../../lib/outbound/scrub-error.ts';
import { CredentialScrubber } from '../../lib/outbound/scrubber.ts';
import { withBillableCall } from '../../lib/billable-call.ts';
import {
  admitRunForward,
  type AdmittedRunForward,
} from '../../lib/run-token-forward.ts';
import {
  AI_BATCHES_PATH,
  isOpenRouterBatchURL,
} from '../../lib/openrouter-batches.ts';
import * as Sentry from '@sentry/node';
import {
  logRunPlatformLine,
  type RunLogLine,
} from '@cardstack/runtime-common/automation-run-log';
import type { ServerClearance } from '../clearance.ts';
import type { ServerDescriptor, ServerProcedure } from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';
import { realmServerAutomationChangeReporter } from '../../lib/run-change-reporter.ts';
import {
  forbidden,
  invalidInput,
  refuseOrFail,
  refusalOrFailure,
} from '../work-refusals.ts';

const log = logger('request-forward');

// `_request-forward`: a user's, or an automation run's, request to an
// allowed outside endpoint, sent with the platform's key for it and billed
// to the person (`requestForward`). Its route's codec is in
// `handlers/handle-request-forward.ts`.
//
// The realm server's Clear (`clear.ts`) admits the caller: a user, whose
// session or OAuth token reaches no realm here, so no OAuth ceiling holds it;
// or an automation run that is running, owned by its token's attempt, and
// acting as a direct writer of its realm. A run's request is then held to the
// run's caps before it is sent (`admitRunForward`, `lib/run-token-forward.ts`),
// and its ledger entry is an AI charge naming the run and its realm.
//
// The upstream's answer is written to the call's answer sink as it arrives
// (`lib/answer-sink.ts`), streamed or whole, so the work's own output is
// nothing; a refusal before anything is written is returned as one.

// What the forward reads: the database, the definitions and the virtual
// network a run's caps are read with, and whoever is told when a run's
// request ends the run at a cap.
export type RequestForwardHost = Pick<
  RealmServerDeps,
  'dbAdapter' | 'definitionLookup' | 'virtualNetwork' | 'reportRunChange'
> &
  // Mounts a run's realm to tell its direct writers when ending the run for
  // credits moves its automation to waiting for credits.
  Partial<Pick<RealmServerDeps, 'reconciler'>>;

export const requestForwardDescriptor = {
  name: 'requestForward',
  level: 'write',
  target: 'caller',
  posture: {
    callers: 'user-or-run',
    // A forward reaches an outside endpoint, never a realm.
    reachesNoRealm: true,
    // It spends the user's credits on a system key's endpoint, which no
    // `/mcp` scope covers.
    refusesConnector: true,
    messages: { run: { mismatch: 'Invalid token' } },
  },
} as const satisfies ServerDescriptor<'user-or-run'>;

export interface RequestForwardInput {
  // The request body's text, which the work reads.
  body: string;
  // The caller's logging correlation id, sanitized, when it sent one.
  correlationId: string | undefined;
  // When the route started on the call, ahead of Clear, which the billable
  // call's timing line counts from.
  startedAt: number;
  // Where the upstream's answer is written.
  sink: AnswerSink;
}

export const requestForward: ServerProcedure<
  RequestForwardInput,
  undefined,
  'user-or-run',
  RequestForwardHost
> = defineProcedure(requestForwardDescriptor, requestForwardRun);

interface MultipartFileField {
  filename: string;
  content: string;
  contentType?: string;
}

function isMultipartFileField(value: unknown): value is MultipartFileField {
  return (
    typeof value === 'object' &&
    value !== null &&
    'filename' in value &&
    'content' in value &&
    typeof (value as { filename: unknown }).filename === 'string' &&
    typeof (value as { content: unknown }).content === 'string'
  );
}

function jsonToMultipartFormData(jsonData: Record<string, unknown>): {
  body: BodyInit;
  boundary: string;
} {
  const boundary = `----WebKitFormBoundary${Math.random()
    .toString(36)
    .slice(2)}`;
  const parts: Uint8Array[] = [];
  const encoder = new TextEncoder();

  const pushString = (value: string) => {
    parts.push(encoder.encode(value));
  };

  for (const [key, value] of Object.entries(jsonData)) {
    pushString(`--${boundary}\r\n`);

    if (isMultipartFileField(value)) {
      const fileField = value;
      const contentType = fileField.contentType || 'application/octet-stream';
      pushString(
        `Content-Disposition: form-data; name="${key}"; filename="${fileField.filename}"\r\n`,
      );
      pushString(`Content-Type: ${contentType}\r\n\r\n`);
      parts.push(Buffer.from(fileField.content, 'base64'));
      pushString('\r\n');
      continue;
    }

    const normalisedValue =
      value === null || value === undefined
        ? ''
        : typeof value === 'object'
          ? JSON.stringify(value)
          : String(value);

    pushString(`Content-Disposition: form-data; name="${key}"\r\n\r\n`);
    pushString(normalisedValue);
    pushString('\r\n');
  }

  pushString(`--${boundary}--\r\n`);

  const totalLength = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const body = new Uint8Array(totalLength);
  let offset = 0;
  for (const part of parts) {
    body.set(part, offset);
    offset += part.byteLength;
  }

  return {
    body,
    boundary,
  };
}

function hasContentTypeHeader(headers: Record<string, string>): boolean {
  return Object.keys(headers).some(
    (header) => header.toLowerCase() === 'content-type',
  );
}

function setContentTypeHeader(
  headers: Record<string, string>,
  value: string,
): void {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === 'content-type') {
      delete headers[key];
    }
  }
  headers['Content-Type'] = value;
}

interface RequestForwardBody {
  url: string;
  method: string;
  requestBody: string;
  headers?: Record<string, string>;
  stream?: boolean;
  multipart?: boolean;
}

async function requestForwardRun(
  { body, correlationId, startedAt, sink }: RequestForwardInput,
  clearance: ServerClearance<UserRequester | RunRequester>,
  host: RequestForwardHost,
): Promise<undefined | Refusal> {
  let { dbAdapter } = host;
  let { requester } = clearance;
  // A caller that stops waiting must take the upstream call with it. Each
  // forward occupies one of the user's limited in-flight slots until it
  // ends, so an upstream request nobody is reading any more keeps that slot
  // for as long as it runs — on a slow model call, over a minute.
  let clientGone = sink.gone;
  // Holds every form of the credential the outbound client attaches. No
  // error from this call is logged, reported or answered with until it has
  // been scrubbed with it.
  let scrubber = new CredentialScrubber();
  // The key and the recorded form of the caller's URL, once the call has a
  // key.
  let call: OutboundErrorContext | undefined;
  // An automation run's admitted request, whose AI reservation is settled
  // once however the request ends.
  let runForward: AdmittedRunForward | undefined;
  let sent = false;
  let sentAt: number | undefined;
  // The model a run's request named, for its line in the run's log.
  let runModel: string | undefined;
  let costInUsd: number | undefined;
  let tokens: { inputTokens?: number; outputTokens?: number } = {};
  // The upstream's status, once it has answered.
  let upstreamStatus: number | undefined;

  // A refusal or a failure found once the call is under way, answered
  // after the billable call has let go of what it held.
  let stopped: Refusal | ProcedureFailure | undefined;

  try {
    // 1. Parse request body
    let json: RequestForwardBody;

    try {
      json = JSON.parse(body);
    } catch (e) {
      return invalidInput(requester, 'Request body is not valid JSON');
    }

    // Validate required fields
    if (!json.url || !json.method) {
      return invalidInput(
        requester,
        'Request body must include url and method fields',
      );
    }

    // requestBody is required for non-GET requests
    if (json.method !== 'GET' && !json.requestBody) {
      return invalidInput(
        requester,
        'Request body must include requestBody field for non-GET requests',
      );
    }

    // Outgoing headers are exactly the body's `headers` plus the
    // credential; none of this request's own headers are forwarded. Boxel's
    // internal headers may not be smuggled in through the body either.
    let forbiddenHeaders = forbiddenOutboundHeaders(json.headers);
    if (forbiddenHeaders.length > 0) {
      return invalidInput(
        requester,
        `Header ${forbiddenHeaders.join(', ')} may not be forwarded`,
      );
    }

    // A batch submit answers with no cost, and a batch can't be canceled,
    // so a batch sent from here would be paid for and never billed. Batches
    // go only through the batch path, which records each one for billing.
    if (isOpenRouterBatchURL(json.url)) {
      return forbidden(
        requester,
        `Batch calls to ${json.url} are accepted only from automation runs, through ${AI_BATCHES_PATH}`,
      );
    }

    // 2. Validate proxy destination is allowed and get config
    const destinationsConfig = AllowedProxyDestinations.getInstance(dbAdapter);
    const destinationConfig = await destinationsConfig.getDestinationConfig(
      json.url,
    );

    if (!destinationConfig) {
      return invalidInput(
        requester,
        `Endpoint ${json.url} is not whitelisted.`,
      );
    }

    // 3. Forward request to external endpoint
    let parsedRequestBody: unknown;
    if (json.requestBody) {
      try {
        parsedRequestBody = JSON.parse(json.requestBody);
      } catch (e) {
        return invalidInput(requester, 'requestBody must be valid JSON');
      }
    }

    // The outbound client attaches the system key where the endpoint's
    // configuration puts it. The URL and headers built here never carry it,
    // so what is recorded about this call is the URL the caller sent.
    const headers: Record<string, string> = {
      ...(json.headers ?? {}),
    };
    const credential = systemKeyCredential(destinationConfig);
    call = sendContext(credential.name, json.url);

    let finalBody: BodyInit | undefined;
    if (json.multipart) {
      const multipartPayload = (parsedRequestBody ?? {}) as Record<
        string,
        unknown
      >;
      if (
        typeof multipartPayload !== 'object' ||
        multipartPayload === null ||
        Array.isArray(multipartPayload)
      ) {
        return invalidInput(
          requester,
          'requestBody must be a JSON object when multipart is true',
        );
      }

      try {
        const { body, boundary } = jsonToMultipartFormData(multipartPayload);
        finalBody = body;
        setContentTypeHeader(
          headers,
          `multipart/form-data; boundary=${boundary}`,
        );
      } catch (error) {
        log.error(
          'Error converting request body to multipart form-data:',
          error,
        );
        return invalidInput(
          requester,
          'Failed to convert request body to multipart form-data',
        );
      }
    } else if (parsedRequestBody !== undefined) {
      finalBody = JSON.stringify(parsedRequestBody);
      if (!hasContentTypeHeader(headers)) {
        setContentTypeHeader(headers, 'application/json');
      }
    } else if (!hasContentTypeHeader(headers)) {
      setContentTypeHeader(headers, 'application/json');
    }

    // Billed to the person calling, or the person the run acts as: the
    // requester's bearer either way.
    let matrixUserId = requester.bearer;
    if (clearance.admittedRun) {
      let admission = await admitRunForward(
        {
          ...host,
          ...(host.reconciler
            ? {
                reportAutomationChange: realmServerAutomationChangeReporter({
                  virtualNetwork: host.virtualNetwork,
                  reconciler: host.reconciler,
                }),
              }
            : {}),
        },
        {
          run: clearance.admittedRun,
          url: json.url,
          method: json.method,
          stream: Boolean(json.stream),
          multipart: Boolean(json.multipart),
          body: typeof finalBody === 'string' ? finalBody : undefined,
        },
      );
      if (!admission.ok) {
        return refuseOrFail(
          refusalOrFailure(requester, admission.status, admission.message),
        );
      }
      runForward = admission.admitted;
      let model = (parsedRequestBody as { model?: unknown } | undefined)?.model;
      runModel = typeof model === 'string' ? model : undefined;
    }

    if (
      json.stream &&
      !(await destinationsConfig.supportsStreaming(json.url))
    ) {
      return invalidInput(
        requester,
        `Streaming is not supported for endpoint ${json.url}`,
      );
    }

    // 4. Admit the call against the user's credits, forward it, and charge
    // for what it cost. See withBillableCall for how one user's concurrent
    // calls are bounded.
    await withBillableCall(
      {
        dbAdapter,
        matrixUserId,
        creditStrategy: destinationConfig.creditStrategy,
        signal: clientGone,
        destination: destinationConfig.url,
        route: '_request-forward',
        requestStartedAt: startedAt,
        correlationId,
        charge: runForward
          ? {
              kind: 'ai',
              realm: runForward.run.realm,
              runId: runForward.run.runId,
            }
          : undefined,
        onCostResolved: (cost, usage) => {
          costInUsd = cost;
          tokens = tokensOf(usage);
        },
      },
      async (errorMessage) => {
        stopped = forbidden(requester, errorMessage);
      },
      async () => {
        if (json.stream) {
          return await handleStreamingRequest(
            sink,
            json.url,
            json.method,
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

        // Cancelling the upstream call is what frees the user's in-flight
        // slot: without it the slot is held until a response the client
        // will never read finally arrives. The signal is released once that
        // response exists, so a client leaving does not stop the read of a
        // charged response or the recording of its cost — by then the
        // provider has already generated and billed for the tokens, and
        // abandoning the read only loses the charge. forwardJsonResponse
        // cancels the read only when nothing is charged.
        if (runForward) {
          // Counted just before it is sent, so a forward the person's
          // credits refused never counts against the run's cap.
          let counted = await runForward.countCall();
          if (!counted.ok) {
            stopped = refusalOrFailure(
              requester,
              counted.status,
              counted.message,
            );
            return undefined;
          }
        }
        const upstreamCall = upstreamCallSignal(clientGone);
        sent = true;
        sentAt = Date.now();
        const externalResponse = await outboundFetch({
          url: json.url,
          method: json.method,
          headers,
          // Only non-GET requests carry a body
          body: json.method !== 'GET' ? finalBody : undefined,
          signal: upstreamCall.signal,
          sizePath: 'system-key',
          responseSizeCap: destinationConfig.responseSizeCap,
          destinationSetBy: 'platform',
          credential,
          scrubber,
        });
        upstreamCall.release();
        upstreamStatus = externalResponse.status;

        return await forwardJsonResponse(sink, externalResponse, {
          chargesForUsage: destinationConfig.creditStrategy.chargesForUsage,
        });
      },
    );
    return stopped && refuseOrFail(stopped);
  } catch (error) {
    if (error instanceof ProcedureFailure) {
      throw error;
    }
    scrubError(error, scrubber);
    if (isClientDisconnectError(error, clientGone)) {
      // Cancelling on purpose is not a fault: there is no one left to
      // answer and nothing an on-call engineer could act on, so this stays
      // out of the error channel.
      log.info(
        'Client disconnected during request forward; upstream call cancelled',
      );
      return undefined;
    }
    let failure = outboundFailureResponse(error);
    if (failure) {
      log.warn(
        `Request forward stopped by the outbound guard: ${failure.message}${outboundLogContext(error, call)}`,
      );
      return refuseOrFail(
        refusalOrFailure(requester, failure.status, failure.message),
      );
    }
    log.error(
      `Error in request forward handler${outboundLogContext(error, call)}:`,
      error,
    );
    Sentry.captureException(error);
    throw new ProcedureFailure(
      500,
      'An error occurred while processing the request',
    );
  } finally {
    // A request never sent cost nothing, and neither did one the upstream
    // answered with an error and no cost. One sent whose cost couldn't be
    // learned otherwise spends its whole reservation, the most it could
    // have cost.
    let settledCost =
      !sent ||
      (costInUsd === undefined &&
        upstreamStatus !== undefined &&
        upstreamStatus >= 400)
        ? 0
        : costInUsd;
    await runForward
      ?.settle(settledCost)
      .catch((error) =>
        log.error(
          `Could not settle run ${runForward!.run.runId}'s AI reservation:`,
          error,
        ),
      );
    if (runForward && sent) {
      await logRunPlatformLine(
        dbAdapter,
        runForward.run.runId,
        resolveLogLine({
          model: runModel,
          status: upstreamStatus,
          ms: sentAt !== undefined ? Date.now() - sentAt : undefined,
          ...tokens,
        }),
      );
    }
  }
}

// The token counts a provider's answer reports, as OpenRouter's `usage`
// gives them (`prompt_tokens`, `completion_tokens`), when it gives them.
export function tokensOf(answer: unknown): {
  inputTokens?: number;
  outputTokens?: number;
} {
  let usage = (answer as { usage?: Record<string, unknown> } | undefined)
    ?.usage;
  let count = (value: unknown) =>
    typeof value === 'number' && Number.isInteger(value) && value >= 0
      ? value
      : undefined;
  let inputTokens = count(usage?.prompt_tokens);
  let outputTokens = count(usage?.completion_tokens);
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
  };
}

// A run's `resolve` call as its line in the run's log: the model, the
// provider's status and time, and the tokens the request read and wrote.
// The line records no cost, in its message or its data: a run's log is
// served to the automation's writers, who see what AI cost only as the
// credits charged (ADR 049 §1.2, §1.4).
export function resolveLogLine({
  model,
  status,
  ms,
  inputTokens,
  outputTokens,
}: {
  model?: string;
  status?: number;
  ms?: number;
  inputTokens?: number;
  outputTokens?: number;
}): Omit<RunLogLine, 'source' | 'at'> {
  let measured = [
    ...(ms !== undefined ? [`${ms} ms`] : []),
    ...(inputTokens !== undefined || outputTokens !== undefined
      ? [`${inputTokens ?? 0} tokens in, ${outputTokens ?? 0} out`]
      : []),
  ].join(', ');
  return {
    kind: 'resolve',
    level: status === undefined ? 'error' : status >= 400 ? 'warn' : 'info',
    message: `resolve${model ? ` ${model}` : ''}: ${status ?? 'failed'}${measured ? ` (${measured})` : ''}`,
    data: {
      ...(model ? { model } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(ms !== undefined ? { ms } : {}),
      ...(inputTokens !== undefined ? { inputTokens } : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}),
    },
  };
}
