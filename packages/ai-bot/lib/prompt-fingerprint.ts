// A fingerprint of each model request ai-bot sends, logged as one JSON line
// on the `boxel:ai-prompt` channel once the provider reports its usage. Two
// consecutive fingerprints of a room show whether the request changed between
// them, and at which message, or whether it didn't and the provider missed
// its prompt cache anyway.
//
// A fingerprint never holds message text, tool definitions or settings: each
// is recorded only as an HMAC keyed from a secret ai-bot holds, over the room
// as well as the value (as ADR 054 §1.2 requires for MCP tool input). Nobody
// reading the logs can test a guess at a message against its hash, and the
// same message in two rooms hashes apart. Without the secret the hashes are
// left out, never computed unkeyed.

import { createHmac } from 'node:crypto';
import { logger } from '@cardstack/runtime-common';
import type { ChatCompletionMessageParam } from 'openai/resources';

const log = logger('boxel:ai-prompt');

// The fingerprint key is derived from the secret ai-bot shares with the realm
// server for delegated sessions, under a label of its own, so neither use can
// stand in for the other. A log reader who knows one message of a room can
// test guesses at that secret against its hash offline, so the secret must be
// a long random value (32 random bytes), never a chosen phrase.
const KEY_LABEL = 'boxel:ai-prompt message hash';

let cachedKey: { secret: string; key: Buffer } | undefined;

function keyFor(secret: string | undefined): Buffer | null {
  if (!secret) {
    return null;
  }
  if (cachedKey?.secret !== secret) {
    cachedKey = {
      secret,
      key: createHmac('sha256', secret).update(KEY_LABEL).digest(),
    };
  }
  return cachedKey.key;
}

// The request as sent: a turn's (see chat-completion-request.ts) or the
// compaction summary's.
export interface SentRequest {
  model: string;
  messages: ChatCompletionMessageParam[];
  tools?: unknown[];
  provider?: { order?: string[] };
}

// What a request carried, as sent.
export interface RequestFingerprint {
  model: string;
  // The providers the request asked OpenRouter to try first.
  providerOrder: string[] | null;
  messageCount: number;
  // Each message's role, by its initial: s(ystem), u(ser), a(ssistant),
  // t(ool).
  roles: string;
  // One keyed hash per message, in order, computed without its cache
  // markers so moving a marker changes no hash. Null without a key.
  messages: string[] | null;
  toolCount: number;
  // A keyed hash of the tool definitions, and of every other request
  // setting (model, reasoning effort, tool choice, provider routing...).
  tools: string | null;
  settings: string | null;
  // Where the cache markers sit: `m<message>` or `m<message>.<part>` for a
  // message or one of its content parts, `t<tool>` for a tool.
  cacheMarkers: string[];
}

// What the provider reported for the request.
export interface ResponseFingerprint {
  provider: string | null;
  generationId: string | null;
  promptTokens: number | null;
  completionTokens: number | null;
  // Prompt tokens read from the cache, and written to it.
  cachedTokens: number | null;
  cacheWriteTokens: number | null;
}

export function fingerprintRequest(
  request: SentRequest,
  roomId: string,
  secret: string | undefined,
): RequestFingerprint {
  let key = keyFor(secret);
  let hash = (kind: string, value: unknown) =>
    key
      ? createHmac('sha256', key)
          .update(JSON.stringify([roomId, kind, value], dropCacheMarkers))
          .digest('hex')
          .slice(0, 16)
      : null;
  let { messages, tools, ...settings } = request;
  let cacheMarkers: string[] = [];
  messages.forEach((message, i) => {
    if (hasCacheMarker(message)) {
      cacheMarkers.push(`m${i}`);
    }
    if (Array.isArray(message.content)) {
      message.content.forEach((part, j) => {
        if (hasCacheMarker(part)) {
          cacheMarkers.push(`m${i}.${j}`);
        }
      });
    }
  });
  (tools ?? []).forEach((tool, i) => {
    if (hasCacheMarker(tool)) {
      cacheMarkers.push(`t${i}`);
    }
  });
  return {
    model: request.model,
    providerOrder: request.provider?.order ?? null,
    messageCount: messages.length,
    roles: messages.map((m) => m.role[0]).join(''),
    messages: key ? messages.map((m) => hash('message', m)!) : null,
    toolCount: tools?.length ?? 0,
    tools: hash('tools', tools ?? []),
    settings: hash('settings', settings),
    cacheMarkers,
  };
}

// The usage fields of a streamed chunk or a completion, as OpenRouter reports
// them: the provider that served the request, its generation id, and the
// token counts, with the prompt cache's reads and writes.
export function fingerprintResponse(response: unknown): ResponseFingerprint {
  let source = (response ?? {}) as {
    id?: unknown;
    provider?: unknown;
    usage?: unknown;
  };
  let usage = (source.usage ?? {}) as {
    prompt_tokens?: unknown;
    completion_tokens?: unknown;
    prompt_tokens_details?: {
      cached_tokens?: unknown;
      cache_write_tokens?: unknown;
    };
  };
  let count = (value: unknown) => (typeof value === 'number' ? value : null);
  return {
    provider: typeof source.provider === 'string' ? source.provider : null,
    generationId: typeof source.id === 'string' ? source.id : null,
    promptTokens: count(usage.prompt_tokens),
    completionTokens: count(usage.completion_tokens),
    cachedTokens: count(usage.prompt_tokens_details?.cached_tokens),
    cacheWriteTokens: count(usage.prompt_tokens_details?.cache_write_tokens),
  };
}

// Logs one request's fingerprint with what the provider reported for it: the
// streamed chunk carrying usage, or the completion. `purpose` tells a turn's
// request from the compaction summary request; `eventId` is the event the
// turn answers. Telemetry never fails a request, so this swallows its own
// errors.
export function logPromptFingerprint(
  origin: { roomId: string; eventId?: string; purpose: 'turn' | 'compaction' },
  request: RequestFingerprint | undefined,
  response: unknown,
): void {
  if (!request) {
    return;
  }
  try {
    log.info(
      JSON.stringify({
        channel: 'boxel:ai-prompt',
        purpose: origin.purpose,
        roomId: origin.roomId,
        eventId: origin.eventId ?? null,
        ...request,
        ...fingerprintResponse(response),
      }),
    );
  } catch (e) {
    log.warn(`Could not log a prompt fingerprint: ${(e as Error).message}`);
  }
}

// The request's fingerprint, or undefined when it can't be computed: a
// failure here must not keep the request from being sent.
export function tryFingerprintRequest(
  request: SentRequest,
  roomId: string,
): RequestFingerprint | undefined {
  try {
    return fingerprintRequest(
      request,
      roomId,
      process.env.AI_BOT_DELEGATION_SECRET,
    );
  } catch (e) {
    log.warn(
      `Could not fingerprint a request for room ${roomId}: ${(e as Error).message}`,
    );
    return undefined;
  }
}

function hasCacheMarker(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    'cache_control' in value &&
    (value as { cache_control?: unknown }).cache_control != null
  );
}

function dropCacheMarkers(key: string, value: unknown): unknown {
  return key === 'cache_control' ? undefined : value;
}
