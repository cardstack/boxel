import { logger } from '@cardstack/runtime-common';
import {
  APP_BOXEL_CODE_PATCH_CORRECTNESS_MSGTYPE,
  APP_BOXEL_RESPONSE_STREAM_EVENT_TYPE,
  type AppBoxelResponseStreamContent,
} from '@cardstack/runtime-common/matrix-constants';
import { isToolResult } from '@cardstack/runtime-common/ai';

import { errorReporter } from './sentry.ts';
import type { OpenAIError } from 'openai/error';
import { throttle } from 'lodash-es';
import type { ISendEventResponse } from 'matrix-js-sdk/lib/matrix.js';
import type { ChatCompletionMessageFunctionToolCall } from 'openai/resources/chat/completions';
import type { FunctionToolCall } from '@cardstack/runtime-common/helpers/ai';
import type OpenAI from 'openai';
import type { ChatCompletion } from 'openai/resources';
import { parseLenientJson } from './lenient-json.ts';
import type { ChatCompletionSnapshot } from 'openai/lib/ChatCompletionStream';
import type { MatrixEvent as DiscreteMatrixEvent } from 'matrix-js-sdk';
import MatrixResponsePublisher, {
  toCommandRequest,
} from './matrix/response-publisher.ts';
import ResponseState from './response-state.ts';
import { classifyToolCalls, type BotToolTurn } from './bot-tools/index.ts';
import { scriptSyntaxRetryMessages } from './script-syntax-check.ts';
import type { MatrixClient } from 'matrix-js-sdk';
import type { TokenUsage } from '@cardstack/base/matrix-event';

let log = logger('ai-bot');

// The usage of two replies of one turn: the counts and the cost summed, and
// the provider and generation of the later one.
function addUsage(
  earlier: TokenUsage | undefined,
  later: TokenUsage,
): TokenUsage {
  if (!earlier) {
    return later;
  }
  let sum = (
    key:
      | 'promptTokens'
      | 'completionTokens'
      | 'cachedTokens'
      | 'cacheWriteTokens'
      | 'costUsd',
  ) =>
    earlier[key] === undefined && later[key] === undefined
      ? {}
      : { [key]: (earlier[key] ?? 0) + (later[key] ?? 0) };
  return {
    ...later,
    ...sum('promptTokens'),
    ...sum('completionTokens'),
    ...sum('cachedTokens'),
    ...sum('cacheWriteTokens'),
    ...sum('costUsd'),
  };
}

export class Responder {
  matrixResponsePublisher: MatrixResponsePublisher;
  private _lastSentTotal = 0;
  private _lastSentContentLen = 0;
  private _lastSentReasoningLen = 0;
  private _lastSentToolCallsJson: string | undefined;

  static eventMayTriggerResponse(event: DiscreteMatrixEvent) {
    // If it's a message, we should respond unless it's a card fragment
    if (event.getType() === 'm.room.message') {
      let content = event.getContent?.();
      if (content?.msgtype === APP_BOXEL_CODE_PATCH_CORRECTNESS_MSGTYPE) {
        return false;
      }
      return true;
    }

    // If it's a tool result, we might respond
    if (isToolResult(event)) {
      return true;
    }

    // If it's a different type
    return false;
  }

  static eventWillDefinitelyTriggerResponse(event: DiscreteMatrixEvent) {
    return this.eventMayTriggerResponse(event) && !isToolResult(event);
  }

  private client: MatrixClient;
  private streamPreviewTarget: { userId: string; deviceId: string } | undefined;
  private _streamPreviewSequence = 0;

  // Per-turn telemetry, logged once per turn to compare streaming modes.
  // startedAt is the turn boundary as the Responder sees it (construction, i.e.
  // before prompt construction and the per-user cost-lock wait); streamStartedAt
  // marks the first chunk, so streamMs isolates the generation+streaming+finalize
  // window from that mode-independent pre-generation time. Room-event count lives
  // on the publisher; to-device previews and token usage are tallied here.
  private startedAt = Date.now();
  private streamStartedAt: number | undefined;
  private toDeviceEventsEmitted = 0;
  private promptTokens: number | undefined;
  private completionTokens: number | undefined;
  private telemetryLogged = false;

  // usedToolCallIds: every tool-call id the room has used, so this turn's calls
  // are posted with ids unique in the room (see tool-call-ids.ts).
  constructor(
    client: MatrixClient,
    roomId: string,
    agentId: string,
    usedToolCallIds: Iterable<string>,
    streamPreviewTarget?: { userId: string; deviceId: string },
  ) {
    this.responseState = new ResponseState(usedToolCallIds);
    this.client = client;
    this.streamPreviewTarget = streamPreviewTarget;
    this.matrixResponsePublisher = new MatrixResponsePublisher(
      client,
      roomId,
      agentId,
      this.responseState,
    );
  }

  messagePromises: Promise<
    ISendEventResponse | void | { errorMessage: string }
  >[] = [];

  responseState: ResponseState;

  // This turn's state for each offered bot tool, used to label calls and
  // hold those that wait for the user's approval.
  setBotToolTurns(turns: ReadonlyMap<string, BotToolTurn>) {
    this.matrixResponsePublisher.botToolTurns = turns;
  }

  needsMessageSend = false;

  // The event id of the bot message this turn streamed into. ai-bot relates the
  // command-result events for its own readRealmFile calls back to it, so they
  // pair with the requests carried on that message.
  get responseEventId(): string | undefined {
    return this.matrixResponsePublisher.originalResponseEventId;
  }

  // to-device is the default: mid-turn previews stream over the ephemeral
  // to-device channel and only one consolidated room edit lands per turn,
  // keeping Synapse's room-event load flat. `room-edits` (the legacy per-edit
  // behavior) and `off` (no mid-turn previews at all) remain available as
  // explicit AI_BOT_STREAMING_MODE overrides.
  private get streamingMode(): 'room-edits' | 'off' | 'to-device' {
    const mode = process.env.AI_BOT_STREAMING_MODE;
    if (mode === 'off' || mode === 'room-edits') {
      return mode;
    }
    return 'to-device';
  }

  // Whether mid-turn state changes should trigger a throttled preview send.
  // In `off` mode we never send mid-turn events. In `to-device` mode without a
  // preview target (older client that didn't stamp its device id on the prompt)
  // we also skip mid-turn — the sensible fallback since we can't target a
  // preview at anyone in particular. The final consolidated room edit still
  // lands from `finalize`/`flush`.
  private get shouldStreamMidTurn(): boolean {
    const mode = this.streamingMode;
    if (mode === 'off') return false;
    if (mode === 'to-device' && !this.streamPreviewTarget) return false;
    return true;
  }

  async ensureThinkingMessageSent() {
    await this.matrixResponsePublisher.ensureThinkingMessageSent();
  }

  sendMessageEventWithThrottling = () => {
    if (this.needsMessageSend) {
      return; // already scheduled
    }
    this.needsMessageSend = true;
    this.sendMessageEventWithThrottlingInternal();
  };

  sendMessageEventWithThrottlingInternal: () => unknown = throttle(
    () => {
      this.needsMessageSend = false;
      // The final consolidated event always lands as a room edit — never a
      // to-device preview — because to-device is ephemeral and durable state
      // must be in the room. Intermediate previews in to-device mode go over
      // sendToDevice targeted at the originating device only.
      if (
        this.streamingMode === 'to-device' &&
        this.streamPreviewTarget &&
        !this.responseState.isStreamingFinished
      ) {
        this.sendToDevicePreview();
      } else {
        this.sendMessageEvent();
      }
    },
    Number(process.env.AI_BOT_STREAM_THROTTLE_MS ?? 250),
  );

  private sendToDevicePreview = async (): Promise<void> => {
    if (!this.streamPreviewTarget) return;
    const parentEventId = this.matrixResponsePublisher.originalResponseEventId;
    if (!parentEventId) {
      // Haven't sent the thinking placeholder yet — the client would have
      // nothing to attach the preview to.
      return;
    }
    const payload: AppBoxelResponseStreamContent = {
      roomId: this.matrixResponsePublisher.roomId,
      parentEventId,
      sequence: this._streamPreviewSequence++,
      body: this.responseState.latestContent ?? '',
      reasoning: this.responseState.latestReasoning ?? '',
      // Normalize to the same shape the room event carries (see
      // toCommandRequest) so a client reads toolRequests identically on both
      // channels. Arguments still streaming also carry their raw text, so the
      // preview shows them as they are written.
      toolRequests: (this.responseState.toolCalls ?? [])
        .filter(Boolean)
        .map((toolCall) =>
          toCommandRequest(toolCall as ChatCompletionMessageFunctionToolCall, {
            argumentsText: true,
            botToolTurns: this.matrixResponsePublisher.botToolTurns,
          }),
        ),
    };
    // matrix-js-sdk's sendToDevice takes a Map<userId, Map<deviceId, content>>
    // and iterates it internally — a plain nested object throws
    // `TypeError: contentMap is not iterable` at runtime.
    const contentMap = new Map([
      [
        this.streamPreviewTarget.userId,
        new Map([[this.streamPreviewTarget.deviceId, payload]]),
      ],
    ]);
    try {
      await this.client.sendToDevice(
        APP_BOXEL_RESPONSE_STREAM_EVENT_TYPE,
        contentMap,
      );
      this.toDeviceEventsEmitted++;
    } catch (e) {
      // Preview loss is non-fatal; the final room edit still lands. Log at
      // debug so a wedged homeserver doesn't spam sentry.
      log.debug('to-device response-stream preview send failed', e);
    }
  };

  sendMessageEvent = async () => {
    // Only send if the delta is meaningful, unless we are finalizing.
    const minDelta = Number(process.env.AI_BOT_STREAM_MIN_DELTA ?? 0);
    const latestContentLen = (this.responseState.latestContent || '').length;
    const reasoningText = this.responseState.latestReasoning || '';
    const latestReasoningLen = reasoningText.length;
    const toolCallsJson = JSON.stringify(this.responseState.toolCalls || []);
    const currentTotal = latestContentLen + latestReasoningLen;
    // Track last-sent size on the instance
    const lastSent = this._lastSentTotal;
    const contentDelta = latestContentLen - this._lastSentContentLen;
    const reasoningDelta = latestReasoningLen - this._lastSentReasoningLen;
    const toolCallsChanged = toolCallsJson !== this._lastSentToolCallsJson;

    const isFinal = this.responseState.isStreamingFinished;
    const isFirstContent = lastSent === 0 && currentTotal > 0;
    const shouldSend =
      isFinal ||
      isFirstContent ||
      reasoningDelta > 0 ||
      toolCallsChanged ||
      contentDelta >= minDelta;
    if (!shouldSend) {
      return;
    }

    const messagePromise = this.matrixResponsePublisher
      .sendMessage()
      .catch((e) => {
        return {
          errorMessage: e.message,
        };
      });
    // Update last-sent size only when we actually send
    this._lastSentTotal = currentTotal;
    this._lastSentContentLen = latestContentLen;
    this._lastSentReasoningLen = latestReasoningLen;
    this._lastSentToolCallsJson = toolCallsJson;
    this.messagePromises.push(messagePromise);
    await messagePromise;
  };

  async onChunk(
    chunk: OpenAI.Chat.Completions.ChatCompletionChunk,
    snapshot: ChatCompletionSnapshot,
  ) {
    // Mark the start of the streaming window on the first chunk so streamMs
    // measures generation+streaming+finalize, not the pre-generation wait.
    this.streamStartedAt ??= Date.now();

    this.recordToolCallDeltas(chunk);

    // reasoning does not support snapshots, so we need to handle the delta
    const newReasoningContent = (
      chunk.choices?.[0]?.delta as { reasoning?: string }
    )?.reasoning;

    let toolCalls = snapshot.choices?.[0]?.message?.tool_calls?.filter((call) =>
      Boolean(call),
    );

    // Record the finish_reason regardless of streaming mode: the final
    // consolidated edit surfaces an error to the user when the provider cut
    // the generation at its output-token limit ('length').
    this.responseState.updateFinishReason(
      chunk.choices?.[0]?.finish_reason,
      (chunk.choices?.[0] as { native_finish_reason?: string | null })
        ?.native_finish_reason,
    );

    // When we're not sending mid-turn, `finalize()` owns the
    // `isStreamingFinished` transition — otherwise the flag would flip here,
    // the mid-turn send would be gated off, and `finalize()` would see no
    // transition and skip the final send too, leaving only the thinking
    // placeholder in the room.
    //
    // Once true the flag must stay true for the rest of the turn: the
    // provider's usage report arrives on a chunk AFTER the one carrying
    // finish_reason 'stop' (with empty choices, or a choice with no
    // finish_reason — the shape varies by provider). Recomputing from that
    // chunk alone would flip the flag back off and mark the already-complete
    // answer as still streaming, and nothing would ever finish it.
    const isStreamingFinished =
      this.responseState.isStreamingFinished ||
      (this.shouldStreamMidTurn &&
        chunk.choices?.[0]?.finish_reason === 'stop');
    const responseStateChanged = this.responseState.update(
      newReasoningContent,
      snapshot.choices?.[0]?.message?.content,
      toolCalls,
      isStreamingFinished,
    );
    log.debug('onChunk', {
      reasoning: this.responseState.latestReasoning,
      content: this.responseState.latestContent,
      toolCalls: this.responseState.toolCalls,
      isStreamingFinished: this.responseState.isStreamingFinished,
      responseStateChanged,
    });
    if (responseStateChanged && this.shouldStreamMidTurn) {
      await this.sendMessageEventWithThrottling();
    }

    // This usage value is set *once* and *only once* at the end of the conversation
    // It will be null at all other times.
    if (chunk.usage) {
      // OpenRouter extensions on the same payload: the prompt-cache split and
      // the inline cost (see the `usage: { include: true }` request option).
      let cachedTokens = (chunk.usage as any).prompt_tokens_details
        ?.cached_tokens;
      let cacheWriteTokens = (chunk.usage as any).prompt_tokens_details
        ?.cache_write_tokens;
      let costUsd = (chunk.usage as any).cost;
      // OpenRouter also stamps each chunk with the provider that served the
      // request and the generation id. Recording them alongside the counts
      // makes a cache miss attributable: a cachedTokens collapse with a
      // provider change is a routing miss, not a prompt-shape bug.
      let provider = (chunk as any).provider;
      let generationId = chunk.id;
      // Hand the counts to the publisher so they ride on the final room
      // event. When the final edit has already gone out (the usage chunk
      // trails the finish chunk), finalize() sends one more edit to carry
      // them.
      let usage = addUsage(this.earlierUsage, {
        promptTokens: chunk.usage.prompt_tokens,
        completionTokens: chunk.usage.completion_tokens,
        ...(typeof cachedTokens === 'number' ? { cachedTokens } : {}),
        ...(typeof cacheWriteTokens === 'number' ? { cacheWriteTokens } : {}),
        ...(typeof costUsd === 'number' ? { costUsd } : {}),
        ...(typeof provider === 'string' ? { provider } : {}),
        ...(typeof generationId === 'string' ? { generationId } : {}),
      });
      this.matrixResponsePublisher.usage = usage;
      this.promptTokens = usage.promptTokens;
      this.completionTokens = usage.completionTokens;
      log.info(
        `Request in room ${this.matrixResponsePublisher.roomId} used ${chunk.usage.prompt_tokens} prompt tokens (${
          typeof cachedTokens === 'number' ? cachedTokens : 'unknown'
        } cached, ${
          typeof cacheWriteTokens === 'number' ? cacheWriteTokens : 'unknown'
        } written to the cache) and ${chunk.usage.completion_tokens} completion tokens`,
      );
    }

    return await Promise.all(this.messagePromises);
  }

  // The messages that hand the finished reply's unparseable run-realm-code
  // scripts back to the model, or undefined when the reply goes out as it is.
  // Only while nothing has marked the answer finished: the host runs an
  // answer's calls once it is, so a call it may already have can't be
  // withdrawn.
  scriptSyntaxRetryMessages(message: ChatCompletion.Choice['message']) {
    if (this.responseState.isStreamingFinished) {
      return undefined;
    }
    return scriptSyntaxRetryMessages(
      message.content,
      this.responseState.withPostedIds(message.tool_calls),
    );
  }

  // The turn goes on with a new reply from the model, after the last one was
  // handed back (see scriptSyntaxRetryMessages).
  startNewReply() {
    this.responseState.startNewReply();
    this.toolCallDeltaStats.clear();
    // Every reply was billed, so the answer's usage counts them all.
    this.earlierUsage = this.matrixResponsePublisher.usage;
    this.matrixResponsePublisher.usage = undefined;
    this.matrixResponsePublisher.usageSent = false;
  }

  // The usage of the replies this turn already handed back to the model.
  private earlierUsage: TokenUsage | undefined;

  // The finished reply's bot-tool calls, under the ids they were posted with,
  // so their results name the posted requests rather than the provider's ids.
  postedBotToolCalls(message: ChatCompletion.Choice['message']) {
    return classifyToolCalls({
      ...message,
      tool_calls: this.responseState.withPostedIds(message.tool_calls),
    }).botToolCalls;
  }

  deserializeToolCall(
    toolCall: ChatCompletionMessageFunctionToolCall,
  ): FunctionToolCall {
    let { id, function: f } = toolCall;
    return {
      type: 'function',
      id,
      name: f.name,
      arguments: parseLenientJson(f.arguments) as FunctionToolCall['arguments'],
    };
  }

  async onError(
    error: OpenAIError | string,
    opts?: { reloadBillingData?: boolean },
  ) {
    if (this.responseState.isStreamingFinished) {
      return;
    }
    errorReporter.captureException(error, {
      extra: {
        roomId: this.matrixResponsePublisher.roomId,
        agentId: this.matrixResponsePublisher.agentId,
      },
    });
    let result = await this.matrixResponsePublisher.sendError(error, opts);
    // An errored turn still emits room events (the placeholder + this error
    // event, plus any mid-turn edits already sent), and several error paths in
    // main.ts end the turn here without ever calling finalize(). Log telemetry
    // so that room-event volume is not missing from the comparison; the guard
    // in logTurnTelemetry keeps it to a single line when finalize() also runs.
    this.logTurnTelemetry();
    return result;
  }

  async flush() {
    if (this.needsMessageSend) {
      (
        this.sendMessageEventWithThrottlingInternal as unknown as {
          cancel: () => void;
        }
      ).cancel();
      this.sendMessageEvent();
    }

    let results = await Promise.all(this.messagePromises);

    for (let result of results) {
      if (result && 'errorMessage' in result) {
        await this.onError(result.errorMessage);
      }
    }
  }
  isFinalized = false;
  // What the provider streamed for each tool call, by delta index, kept so a
  // call that finishes with empty arguments can be explained: were argument
  // pieces streamed and lost, or did none arrive?
  private toolCallDeltaStats = new Map<
    number,
    { ids: Set<string>; names: Set<string>; pieces: number; chars: number }
  >();
  private nativeFinishReasons = new Set<string>();

  private recordToolCallDeltas(
    chunk: OpenAI.Chat.Completions.ChatCompletionChunk,
  ) {
    let choice = chunk.choices?.[0];
    let native = (choice as { native_finish_reason?: string | null })
      ?.native_finish_reason;
    if (native) {
      this.nativeFinishReasons.add(native);
    }
    for (let delta of choice?.delta?.tool_calls ?? []) {
      let stats = this.toolCallDeltaStats.get(delta.index) ?? {
        ids: new Set<string>(),
        names: new Set<string>(),
        pieces: 0,
        chars: 0,
      };
      if (delta.id) {
        stats.ids.add(delta.id);
      }
      if (delta.function?.name) {
        stats.names.add(delta.function.name);
      }
      if (delta.function?.arguments) {
        stats.pieces++;
        stats.chars += delta.function.arguments.length;
      }
      this.toolCallDeltaStats.set(delta.index, stats);
    }
  }

  private reportEmptyToolArguments() {
    let empty = this.responseState.toolCalls.filter((call) => {
      let args = (call as { function?: { arguments?: string } }).function
        ?.arguments;
      return !args || args.trim() === '{}';
    });
    if (empty.length === 0) {
      return;
    }
    let deltas = [...this.toolCallDeltaStats.entries()].map(
      ([index, stats]) => ({
        index,
        ids: [...stats.ids],
        names: [...stats.names],
        argumentPieces: stats.pieces,
        argumentChars: stats.chars,
      }),
    );
    log.warn(
      `tool call(s) finished with empty arguments: ${empty
        .map((call) => `${call.id ?? '(no id)'} ${call.function?.name ?? ''}`)
        .join(', ')}. finish_reason=${
        this.responseState.finishReason ?? 'none'
      } native_finish_reason=${
        [...this.nativeFinishReasons].join(',') || 'none'
      }. Streamed deltas: ${JSON.stringify(deltas)}`,
    );
  }

  async finalize(opts?: { isCanceled?: boolean }) {
    if (this.isFinalized) {
      return;
    }
    this.isFinalized = true;
    this.reportEmptyToolArguments();

    let isStreamingFinishedChanged =
      this.responseState.updateIsStreamingFinished(true, opts?.isCanceled);
    log.debug('finalize', {
      isStreamingFinishedChanged,
    });
    if (isStreamingFinishedChanged) {
      await this.sendMessageEventWithThrottling();
    }
    await this.flush();
    // The usage chunk trails the finish chunk, so in mid-turn-streaming modes
    // the final consolidated edit can go out before the counts exist. Send
    // one more edit of the same content to carry them. Never for canceled
    // turns, and never as a first event — and a failure here only loses the
    // counts, not the answer, so it must not fail the turn.
    if (
      !opts?.isCanceled &&
      this.matrixResponsePublisher.usage &&
      !this.matrixResponsePublisher.usageSent &&
      this.matrixResponsePublisher.initialMessageSent
    ) {
      try {
        await this.matrixResponsePublisher.sendMessage();
      } catch (e) {
        log.error('Failed to send the token-usage edit', e);
      }
    }
    this.logTurnTelemetry();
  }

  // Per-turn measurements used to compare streaming modes. Exposed as a getter
  // so tests can assert the counts directly rather than parse the log line.
  // durationMs is whole-turn wall-clock (includes pre-generation queue/lock
  // wait); streamMs isolates the streaming window and is undefined for turns
  // that errored before the first chunk.
  get turnTelemetry() {
    return {
      mode: this.streamingMode,
      durationMs: Date.now() - this.startedAt,
      streamMs:
        this.streamStartedAt === undefined
          ? undefined
          : Date.now() - this.streamStartedAt,
      roomEvents: this.matrixResponsePublisher.roomEventsEmitted,
      toDeviceEvents: this.toDeviceEventsEmitted,
      promptTokens: this.promptTokens,
      completionTokens: this.completionTokens,
      canceled: this.responseState.isCanceled,
      roomId: this.matrixResponsePublisher.roomId,
      agentId: this.matrixResponsePublisher.agentId,
      responseEventId: this.responseEventId,
    };
  }

  // One structured, greppable line per turn so a scripted load run can compare
  // Matrix event volume and latency across streaming modes in Loki. Keep it
  // single-line key=value to stay consistent with the repo's other
  // request-timing channels (e.g. realm:requests `dur=`). Fires at most once
  // per turn — from finalize() on the normal/canceled paths, or from onError()
  // on the error paths that never finalize — so every turn that emitted room
  // events also emits exactly one line.
  private logTurnTelemetry() {
    if (this.telemetryLogged) {
      return;
    }
    this.telemetryLogged = true;
    let t = this.turnTelemetry;
    log.info(
      `[turn-telemetry] mode=${t.mode} durationMs=${t.durationMs} ` +
        `streamMs=${t.streamMs ?? ''} ` +
        `roomEvents=${t.roomEvents} toDeviceEvents=${t.toDeviceEvents} ` +
        `promptTokens=${t.promptTokens ?? ''} ` +
        `completionTokens=${t.completionTokens ?? ''} ` +
        `canceled=${t.canceled} roomId=${t.roomId} agentId=${t.agentId} ` +
        `responseEventId=${t.responseEventId ?? ''}`,
    );
  }
}
