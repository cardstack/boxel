// The steps a tool call the assistant asked for takes in this tab, recorded as
// `tool-call` client telemetry events: received, waiting (and on what),
// validating, started, answered or skipped (and why), and one `still-waiting`
// event once a call has waited 30 s without starting. A tab that closes in the
// middle of a wait leaves its last step on the server, so a call that never ran
// can be traced to the step it stopped at and the tab it stopped in.
//
// A step names the call, its room and message, the tool and the agent (tab)
// the call was addressed to. It never holds the call's arguments, its result
// or any message text.
//
// Telemetry must never change what happens to a call, so every method here
// swallows its own failures.

import type {
  TelemetryEventInput,
  ToolCallSkipReason,
  ToolCallStep,
  ToolCallWait,
} from '../services/client-telemetry';

// A call in an event older than this when the tab first saw it is a replay of
// room history (a reload, or a room opened again), not a call arriving now.
// The age is the one the Matrix server stamps on an event it delivers
// (`unsigned.age`), so a tab whose clock is off still tells the two apart.
// Most replayed calls were answered long ago, so their steps are recorded only
// once one proves to still need this tab: when it is validated, started or
// answered. Without this, opening a room would record a step or two for every
// call in its history.
const REPLAY_AGE_MS = 2 * 60_000;
// Calls that never reach an answer or a skip (a tab that loses the room, say)
// must not hold memory for the tab's lifetime.
const MAX_TRACKED_CALLS = 500;
// ai-bot edits a message after it is final (to add its token counts, say), and
// each edit queues the message again. The calls this tab already answered or
// skipped are remembered so the edit records nothing for them, and so a later
// step (a manual Run, a Retry, an approval's answer) still names the call's
// message and its time since received.
const MAX_FINISHED_CALLS = 1_000;

interface Trace {
  roomId: string;
  eventId: string | null;
  toolName: string | null;
  callAgentId: string | null;
  // Date.now() when this tab first saw the call, or null when it first heard
  // of it as it ran or was answered (one evicted, or from before a reload).
  receivedAt: number | null;
  replayed: boolean;
  // A replay that has not yet proved it needs this tab: its steps are held
  // back (see REPLAY_AGE_MS).
  quiet: boolean;
  // Validating or started: carried to its own answer, so a skip of the whole
  // event passes it by.
  active: boolean;
  waitingOn: ToolCallWait | null;
  // The waits already recorded, so a wait that is checked again and again
  // (the drain requeues a message every 100 ms until it is final) is one step.
  recordedWaits: Set<ToolCallWait>;
  timer?: ReturnType<typeof setTimeout>;
}

interface Call {
  id?: string;
  name?: string;
}

export default class ToolCallTelemetry {
  #traces = new Map<string, Trace>();
  #finished = new Map<
    string,
    Pick<
      Trace,
      'eventId' | 'toolName' | 'callAgentId' | 'receivedAt' | 'replayed'
    >
  >();

  constructor(
    private record: (event: TelemetryEventInput) => void,
    private isEnabled: () => boolean,
    private stillWaitingMs: number,
  ) {}

  // The tab has a finalized message carrying these calls. `calls` is the
  // event's tool requests as they arrived; only each one's id and name are
  // read. `ageMs` is the event's age when the server delivered it, absent for
  // an event the server stamped none on, which counts as arriving now.
  received(
    roomId: string,
    eventId: string,
    calls: unknown[] | undefined,
    ageMs: number | undefined,
  ): void {
    this.#guard(() => {
      let replayed = typeof ageMs === 'number' && ageMs > REPLAY_AGE_MS;
      for (let call of calls ?? []) {
        let { id, name } = (call ?? {}) as Call;
        if (
          typeof id !== 'string' ||
          this.#traces.has(id) ||
          this.#finished.has(id)
        ) {
          continue;
        }
        let trace: Trace = {
          roomId,
          eventId,
          toolName: typeof name === 'string' ? name : null,
          callAgentId: null,
          receivedAt: Date.now(),
          replayed,
          quiet: replayed,
          active: false,
          waitingOn: null,
          recordedWaits: new Set(),
        };
        this.#track(id, trace);
        this.#step(id, trace, 'received');
        if (!replayed) {
          trace.timer = setTimeout(
            () => this.#stillWaiting(id),
            this.stillWaitingMs,
          );
        }
      }
    });
  }

  // The calls of a queued event wait for something before they can be
  // validated: the room to finish processing, or the message to reach its
  // finalized state.
  waiting(roomId: string, eventId: string, on: ToolCallWait): void {
    this.#guard(() => {
      for (let [id, trace] of this.#tracesOfEvent(roomId, eventId)) {
        this.#wait(id, trace, on);
      }
    });
  }

  // The calls of a queued event this tab gave up on before validating them.
  skippedEvent(
    roomId: string,
    eventId: string,
    reason: ToolCallSkipReason,
  ): void {
    this.#guard(() => {
      for (let [id, trace] of this.#tracesOfEvent(roomId, eventId)) {
        if (!trace.active) {
          this.#finish(id, trace, 'skipped', { reason });
        }
      }
    });
  }

  validating(roomId: string, call: Call, callAgentId: string | undefined) {
    this.#guard(() => {
      let found = this.#traceFor(roomId, call);
      if (!found) {
        return;
      }
      let [id, trace] = found;
      trace.callAgentId = callAgentId ?? trace.callAgentId;
      trace.quiet = false;
      trace.active = true;
      this.#wait(id, trace, 'validation');
      this.#step(id, trace, 'validating');
    });
  }

  skipped(call: Call, reason: ToolCallSkipReason, callAgentId?: string): void {
    this.#guard(() => {
      // Only a call this tab is following: the drain looks at every call of
      // a message each time it is queued, including ones long settled.
      let trace =
        typeof call.id === 'string' ? this.#traces.get(call.id) : undefined;
      // A call this tab is validating or running is seen again when an edit
      // queues its message while it runs; its own answer ends it. Only the
      // verdict of its own validation, that it waits for the user, skips it.
      if (!trace || (trace.active && reason !== 'needs-approval')) {
        return;
      }
      trace.callAgentId = callAgentId ?? trace.callAgentId;
      this.#finish(call.id!, trace, 'skipped', { reason });
    });
  }

  started(roomId: string, call: Call): void {
    this.#guard(() => {
      let found = this.#traceFor(roomId, call);
      if (!found) {
        return;
      }
      let [id, trace] = found;
      this.#finished.delete(id);
      clearTimeout(trace.timer);
      trace.quiet = false;
      trace.active = true;
      trace.waitingOn = null;
      this.#step(id, trace, 'started');
    });
  }

  // This tab sent the call's result to the room: `status` is the result's
  // ('applied', 'failed', 'invalid', 'canceled' or 'approved').
  answered(roomId: string, toolCallId: string, status: string): void {
    this.#guard(() => {
      let found = this.#traceFor(roomId, { id: toolCallId });
      if (!found) {
        return;
      }
      let [id, trace] = found;
      trace.quiet = false;
      this.#finish(id, trace, 'answered', { status });
    });
  }

  clear(): void {
    for (let trace of this.#traces.values()) {
      clearTimeout(trace.timer);
    }
    this.#traces.clear();
    this.#finished.clear();
  }

  #guard(body: () => void): void {
    if (!this.isEnabled()) {
      return;
    }
    try {
      body();
    } catch (e) {
      console.error('client-telemetry tool-call step failed', e);
    }
  }

  #track(id: string, trace: Trace): void {
    this.#traces.set(id, trace);
    while (this.#traces.size > MAX_TRACKED_CALLS) {
      let [oldest, evicted] = this.#traces.entries().next().value!;
      clearTimeout(evicted.timer);
      this.#traces.delete(oldest);
    }
  }

  // A call this tab finished and now runs or answers again (a manual Run, a
  // Retry, an approval's answer) is traced again from what it recorded. One
  // first heard of here is traced with no message or time since received.
  #traceFor(roomId: string, call: Call): [string, Trace] | undefined {
    if (typeof call.id !== 'string') {
      return undefined;
    }
    let trace = this.#traces.get(call.id);
    if (!trace) {
      let finished = this.#finished.get(call.id);
      trace = {
        roomId,
        eventId: finished?.eventId ?? null,
        toolName: finished?.toolName ?? null,
        callAgentId: finished?.callAgentId ?? null,
        receivedAt: finished?.receivedAt ?? null,
        replayed: finished?.replayed ?? false,
        quiet: false,
        active: false,
        waitingOn: null,
        recordedWaits: new Set(),
      };
      this.#track(call.id, trace);
    }
    if (typeof call.name === 'string') {
      trace.toolName = call.name;
    }
    return [call.id, trace];
  }

  #tracesOfEvent(roomId: string, eventId: string): [string, Trace][] {
    return [...this.#traces].filter(
      ([, trace]) => trace.roomId === roomId && trace.eventId === eventId,
    );
  }

  #wait(id: string, trace: Trace, on: ToolCallWait): void {
    trace.waitingOn = on;
    // Validation is recorded as its own step; the wait is only what a
    // still-waiting event names.
    if (on === 'validation' || trace.recordedWaits.has(on)) {
      return;
    }
    trace.recordedWaits.add(on);
    this.#step(id, trace, 'waiting');
  }

  #stillWaiting(id: string): void {
    this.#guard(() => {
      let trace = this.#traces.get(id);
      if (!trace) {
        return;
      }
      trace.timer = undefined;
      // Received but not yet looked at: the drain is still working through an
      // earlier pass, which every later call in the tab waits behind.
      trace.waitingOn ??= 'queue';
      this.#step(id, trace, 'still-waiting');
    });
  }

  #finish(
    id: string,
    trace: Trace,
    step: 'skipped' | 'answered',
    detail: { reason?: ToolCallSkipReason; status?: string },
  ): void {
    clearTimeout(trace.timer);
    this.#traces.delete(id);
    this.#finished.delete(id);
    this.#finished.set(id, {
      eventId: trace.eventId,
      toolName: trace.toolName,
      callAgentId: trace.callAgentId,
      receivedAt: trace.receivedAt,
      replayed: trace.replayed,
    });
    if (this.#finished.size > MAX_FINISHED_CALLS) {
      this.#finished.delete(this.#finished.keys().next().value!);
    }
    this.#step(id, trace, step, detail);
  }

  #step(
    id: string,
    trace: Trace,
    step: ToolCallStep,
    detail: { reason?: ToolCallSkipReason; status?: string } = {},
  ): void {
    if (trace.quiet) {
      return;
    }
    this.record({
      event_type: 'tool-call',
      step,
      tool_call_id: asLabel(id, 'invalid-id'),
      room_id: trace.roomId,
      event_id: trace.eventId,
      tool_name:
        trace.toolName === null
          ? null
          : asLabel(trace.toolName, 'invalid-name'),
      call_agent_id: trace.callAgentId,
      waiting_on:
        step === 'waiting' || step === 'still-waiting' ? trace.waitingOn : null,
      reason: detail.reason ?? null,
      status: detail.status ?? null,
      since_received_ms:
        trace.receivedAt === null ? null : Date.now() - trace.receivedAt,
      replayed: trace.replayed,
    });
  }
}

// A tool call's id and name come from the room event as the model (or any
// member of the room) wrote them, so either is recorded only when it is shaped
// like an id or a tool name, and as a fixed placeholder otherwise.
function asLabel(value: string, placeholder: string): string {
  return /^[\w.:-]{1,128}$/.test(value) ? value : placeholder;
}
