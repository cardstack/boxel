import { getOwner, setOwner } from '@ember/owner';

import type Owner from '@ember/owner';

import { debounce } from '@ember/runloop';
import Service, { service } from '@ember/service';
import { buildWaiter } from '@ember/test-waiters';
import { isTesting } from '@embroider/macros';

import Ajv from 'ajv';

import { task, timeout, all } from 'ember-concurrency';

import { TrackedMap, TrackedSet } from 'tracked-built-ins';
import { v4 as uuidv4 } from 'uuid';

import type { Command, ToolContext } from '@cardstack/runtime-common';
import {
  Deferred,
  ToolContextStamp,
  delay,
  getClass,
  identifyCard,
  localId,
  rri,
  stringifyErrorForLog,
  type PatchData,
  type ResolvedCodeRef,
} from '@cardstack/runtime-common';

import {
  APPROVE_REACTION_KEY,
  DECLINE_REACTION_KEY,
} from '@cardstack/runtime-common/ai/approval-reaction';
import { STOPPED_TOOL_CALL_REASON } from '@cardstack/runtime-common/ai/stop';
import { AI_BOT_EXECUTOR } from '@cardstack/runtime-common/commands';
import {
  basicMappings,
  TOOL_CALL_DESCRIPTION_SCHEMA,
} from '@cardstack/runtime-common/helpers/ai';
import { getToolRequests } from '@cardstack/runtime-common/matrix-constants';

import ENV from '@cardstack/host/config/environment';
import type { ChangedFile } from '@cardstack/host/lib/turn-summary';
import type MatrixService from '@cardstack/host/services/matrix-service';
import type Realm from '@cardstack/host/services/realm';
import CheckCorrectnessTool from '@cardstack/host/tools/check-correctness';
import SendAiAssistantMessageTool from '@cardstack/host/tools/send-ai-assistant-message';

import HostBaseTool, { aiToolContext } from '../lib/host-base-tool';
import LimitedSet from '../lib/limited-set';
import {
  isAutomationStartCall,
  type AutomationConfirmation,
} from '../lib/realm-runner/automations';
import { runDeliveryId } from '../lib/run-delivery';
import {
  CHECK_CORRECTNESS_COMMAND_NAME,
  isAutoExecutableTool,
} from '../lib/tool-auto-execute';
import { isHostURLCall } from '../utils/host-urls';

import type MessageTool from '../lib/matrix-classes/message-tool';
import type { RealmFileEdit } from '../lib/realm-runner/edits';
import type ToolCallTelemetry from '../lib/tool-call-telemetry';
import type { RoomResource } from '../resources/room';
import type { ScriptAsk } from '../tools/run-realm-code';
import type { EntrySummary } from '../tools/search-entries';
import type ClientTelemetryService from './client-telemetry';
import type { ToolCallSkipReason } from './client-telemetry';
import type LoaderService from './loader-service';
import type MessageService from './message-service';
import type NetworkService from './network';
import type OperatorModeStateService from './operator-mode-state-service';
import type RealmServerService from './realm-server';
import type SessionService from './session';
import type StoreService from './store';
import type * as CardAPI from '@cardstack/base/card-api';
import type { CardDef } from '@cardstack/base/card-api';
import type { FileDef } from '@cardstack/base/file-api';
import type { IEvent } from 'matrix-js-sdk';

const DELAY_FOR_APPLYING_UI = isTesting() ? 50 : 500;
// How long drainToolProcessingQueue waits
// for a room resource that's still processing before giving up on the event.
// In tests we shorten this so the stuck-timeout invalidation path can be
// exercised in a single test without holding a real test open for a minute.
const STUCK_PROCESSING_TIMEOUT_MS = isTesting() ? 1000 : 60_000;
// How many times drainToolProcessingQueue requeues an event whose finalized
// content the room resource hasn't folded into its Message yet, before
// giving up and validating whatever state is there (guaranteeing a terminal
// result either way). Requeues are ~100ms apart (the drain debounce), so
// this allows well over the normal sub-second catch-up.
const MAX_TOOL_FINALIZATION_RETRIES = isTesting() ? 10 : 100;
// Upper bound on a single tool execution. A tool awaiting a card that never
// becomes loadable would otherwise hang forever, and the result event —
// which is what un-sticks both the UI spinner and the waiting ai-bot — is
// only sent once execute settles.
//
// In tests the bound sits under the 10s budget of the tests' tool-chain waits
// (such as the `waitForToolResult` mock-matrix helper). That window also holds
// the steps before execution (waiting out in-flight room processing and
// validating the request), which take well under a second in a typical run,
// and the result event's delivery after it. So a tool slowed by a contended CI
// runner gets most of the window to finish rather than failing partway, and a
// tool that genuinely hangs typically still reaches its failed result inside a
// test's wait. When the earlier steps run long, a hang can surface as the
// test's wait timing out instead; the timeout is then in the tool service's
// error log.
const TOOL_EXECUTE_TIMEOUT_MS = isTesting() ? 8_000 : 120_000;
// Upper bound on validating one tool request in the drain. Validation loads
// the tool's module and input schema; a load that never settles would hold
// the drain pass, and with it every later drain pass in the tab.
const VALIDATE_TIMEOUT_MS = isTesting() ? 3_000 : 60_000;
// When a validation is still running after this long, log the step it is on
// and what the loader and store are waiting for.
const VALIDATE_WATCHDOG_MS = isTesting() ? 1_000 : 20_000;
// Upper bound on waiting for a tool input's linked cards to load. A link load
// that has not settled by then is a hung fetch, so the call fails naming the
// fields still loading instead of running into the tool timeout.
const LINKED_INPUT_SETTLE_MS = isTesting() ? 3_000 : 30_000;

// A tool call whose arguments the model must correct (a linked card that does
// not exist, a required link left out). The call ends as `invalid` rather than
// `failed`, since running it again unchanged cannot succeed.
class ToolInputError extends Error {}

// Why the host passes over a call ai-bot runs itself: one ai-bot holds for
// the user's approval waits on the user, the rest are ai-bot's to run.
function botToolSkipReason(messageTool: MessageTool): ToolCallSkipReason {
  return messageTool.awaitsApproval ? 'needs-approval' : 'run-by-ai-bot';
}

// Promise.race with a cleared timer: the losing execute keeps running (we
// cannot cancel it), but the run task settles and reports. That means a
// timed-out execute may still commit its side effects later, and the Retry
// the failure UI offers can then double-apply — idempotent for a re-write
// of the same attributes, a genuine duplicate for a tool that creates
// something. Real cancellation needs an abort signal threaded through
// Command.execute.
async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  return await withExtendableTimeout(() => promise, ms, label);
}

// The same, for work that may learn it needs longer once it has started:
// `extend` pushes the end out by that many ms.
async function withExtendableTimeout<T>(
  run: (extend: (ms: number) => void) => Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  let total = ms;
  let reject: (error: Error) => void;
  let arm = (delay: number) => {
    clearTimeout(timer);
    timer = setTimeout(
      () => reject(new Error(`${label} did not complete within ${total}ms`)),
      delay,
    );
  };
  let started = Date.now();
  let timedOut = new Promise<never>((_, r) => {
    reject = r;
  });
  arm(ms);
  try {
    return await Promise.race([
      run((extra) => {
        if (extra > 0) {
          total += extra;
          arm(total - (Date.now() - started));
        }
      }),
      timedOut,
    ]);
  } finally {
    clearTimeout(timer!);
  }
}

// A step of a tool validation, and when the validation entered it.
interface ValidationStep {
  step: string;
  at: number;
}

// The outcome of validating one tool call. `validate()` only decides; the
// drain sends the result. A validation that times out keeps running, and
// because it sends nothing itself, its late verdict cannot add a second
// result to the failed one the drain sent for the timeout. A call that is
// invalid has a `reason`; one skipped without a result (ai-bot runs it, or it
// has no name) has none.
type ValidationVerdict = { valid: true } | { valid: false; reason?: string };

// e.g. "resolve tool foo at +0ms (2950ms); load tool module bar at +2950ms
// (still running at +3000ms)"
function describeValidationSteps(
  steps: ValidationStep[],
  lastStep: 'threw' | 'still running',
): string {
  if (!steps.length) {
    return 'none started';
  }
  let start = steps[0].at;
  let now = performance.now();
  return steps
    .map(({ step, at }, i) => {
      let next = steps[i + 1];
      let span = next
        ? `${Math.round(next.at - at)}ms`
        : `${lastStep} at +${Math.round(now - start)}ms`;
      return `${step} at +${Math.round(at - start)}ms (${span})`;
    })
    .join('; ');
}

// Every tool module the host provides is registered under this specifier.
const HOST_TOOL_MODULE_PREFIX = '@cardstack/boxel-host/';

type GenericCommand = Command<
  typeof CardDef | undefined,
  typeof CardDef | undefined
>;

const toolProcessingWaiter = buildWaiter('tool-service:command-processing');
// The drain starts a tool's run without awaiting it, and ember-concurrency
// carries no test-waiter integration, so a run is held by its own waiter from
// claiming the request to sending its result. The tool's execution inside the
// run is bounded by its execute timeout, and the waiter ends in the run's
// `finally`, on success, failure or cancellation alike.
const toolRunWaiter = buildWaiter('tool-service:tool-run');

// Converts, where the schema asks for an object, an array or a number, a
// string value that parses to one. Nothing else changes.
function coerceToSchema(
  value: unknown,
  schema: any,
): { value: unknown; changed: boolean } {
  if (!schema || typeof schema !== 'object') {
    return { value, changed: false };
  }
  let type = schema.type;
  if (typeof value === 'string') {
    if (type === 'object' || type === 'array') {
      try {
        let parsed = JSON.parse(value);
        let fits =
          type === 'array'
            ? Array.isArray(parsed)
            : parsed && typeof parsed === 'object' && !Array.isArray(parsed);
        if (fits) {
          return { value: coerceToSchema(parsed, schema).value, changed: true };
        }
      } catch {
        // not JSON; leave it for validation to report
      }
    } else if (
      (type === 'number' || type === 'integer') &&
      value.trim() !== '' &&
      !Number.isNaN(Number(value))
    ) {
      return { value: Number(value), changed: true };
    }
    return { value, changed: false };
  }
  if (Array.isArray(value) && schema.items) {
    let changed = false;
    let items = value.map((item) => {
      let result = coerceToSchema(item, schema.items);
      changed ||= result.changed;
      return result.value;
    });
    return { value: changed ? items : value, changed };
  }
  if (value && typeof value === 'object' && schema.properties) {
    let changed = false;
    let out: Record<string, unknown> = {
      ...(value as Record<string, unknown>),
    };
    for (let [key, propertySchema] of Object.entries(schema.properties)) {
      if (key in out) {
        let result = coerceToSchema(out[key], propertySchema);
        if (result.changed) {
          out[key] = result.value;
          changed = true;
        }
      }
    }
    return { value: changed ? out : value, changed };
  }
  return { value, changed: false };
}

// Moves into `attributes` each top-level key that the tool's `attributes`
// schema declares and `attributes` doesn't already hold. A model sometimes
// sends an input field beside `attributes` instead of inside it. A key given
// in both places stays where it is, since we can't tell which value was meant.
// `nestTopLevelAttributes` in message-tool.ts covers a call with no
// `attributes` at all, and nests every field without a schema; this one
// runs only on a call that failed validation, so it moves only the fields
// the tool declares.
function nestStrayAttributes(
  value: unknown,
  schema: any,
): { value: unknown; changed: boolean } {
  let declared = schema?.properties?.attributes?.properties;
  if (
    !declared ||
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value)
  ) {
    return { value, changed: false };
  }
  let { attributes, ...rest } = value as Record<string, unknown>;
  if (
    !attributes ||
    typeof attributes !== 'object' ||
    Array.isArray(attributes)
  ) {
    return { value, changed: false };
  }
  let nested: Record<string, unknown> = {
    ...(attributes as Record<string, unknown>),
  };
  let changed = false;
  for (let key of Object.keys(rest)) {
    if (
      Object.hasOwn(schema.properties, key) ||
      !Object.hasOwn(declared, key) ||
      Object.hasOwn(nested, key)
    ) {
      continue;
    }
    nested[key] = rest[key];
    delete rest[key];
    changed = true;
  }
  return changed
    ? { value: { ...rest, attributes: nested }, changed }
    : { value, changed };
}

// Ajv's text for a top-level key the schema doesn't allow names no key, so
// the model can't tell what to change. Name every such key, and say to move
// it into `attributes` or `relationships` when that is where the tool
// declares it.
function describeValidationErrors(ajv: Ajv, schema: any, args: unknown) {
  let errors = (ajv.errors ?? []).map((error) => {
    if (
      error.keyword !== 'additionalProperties' ||
      error.instancePath !== '' ||
      !args ||
      typeof args !== 'object'
    ) {
      return error;
    }
    let where = (key: string) =>
      ['attributes', 'relationships'].find((group) =>
        Object.hasOwn(schema.properties?.[group]?.properties ?? {}, key),
      );
    let givenIn = (group: string, key: string) => {
      let value = (args as Record<string, unknown>)[group];
      return !!value && typeof value === 'object' && key in value;
    };
    let keys = Object.keys(args)
      .filter((key) => !Object.hasOwn(schema.properties, key))
      .map((key) => {
        let group = where(key);
        return !group
          ? `'${key}'`
          : givenIn(group, key)
            ? `'${key}': also given inside ${group}, send it only there`
            : `'${key}': move it into ${group}`;
      });
    return { ...error, message: `${error.message} (${keys.join(', ')})` };
  });
  return ajv.errorsText(errors);
}

// The last lines a running call recorded: enough for the transcript, never
// the whole log.
const MAX_PROGRESS_LINES = 12;

export interface ToolProgressSnapshot {
  progress?: {
    step: number;
    of: number;
    label: string;
    // the steps a script named with realm.plan
    plan?: string[];
    // progress inside the current step
    count?: number;
    countOf?: number;
  };
  lines: string[];
}
type ToolProgressListener = (entry: {
  line: string;
  progress?: ToolProgressSnapshot['progress'];
}) => void;

// How long a script's question waits for the reader.
const SCRIPT_ASK_MAX_MS = 10 * 60 * 1000;

// A wait as a person reads it: whole minutes, or milliseconds when shorter.
function describeWait(ms: number): string {
  if (ms < 60_000) {
    return `${ms} ms`;
  }
  let minutes = Math.round(ms / 60_000);
  return `${minutes} minute${minutes === 1 ? '' : 's'}`;
}

interface ScriptAnswer {
  answer: string;
  label: string;
}

// A call the reader denied at its gate, as its result says it.
export const DENIED_BY_USER = 'Denied by you';

// What the index pass of a tracked write reported: every file it reindexed,
// dependents included, spelled as an index event spells them, and the realm
// generation it committed when the event says. `realmWide` marks a pass too
// large for its event to list what it reindexed, which leaves `invalidations`
// empty: any file of the realm may be among them.
export interface IndexedWrite {
  invalidations: string[];
  realmWide?: true;
  generation?: number;
}

// How long a tracked write waits for its index event.
const TRACKED_WRITE_MS = 5 * 60 * 1000;

// How many `prerender_html` events a realm's watch keeps.
const RENDERED_HTML_LOG_SIZE = 100;

// How long a render wait gives a realm's render job by default. The job for
// a module with a handful of dependents finishes within a few seconds of its
// index pass; one with hundreds can take minutes.
const RENDER_JOB_WAIT_MS = 5_000;

// A realm's `prerender_html` events since a module write there was first
// tracked: which files each render job rendered, as file URLs, and the
// generation it rendered at. `expired` says the time the realm's last
// tracked module write gave the watch is up; it then ends with its last wait.
interface RenderedHTMLWatch {
  log: { generation: number; files: Set<string> }[];
  listeners: Set<() => void>;
  unsubscribe: () => void;
  expired: boolean;
  endTimer?: ReturnType<typeof setTimeout>;
}

export default class ToolService extends Service {
  @service declare private clientTelemetry: ClientTelemetryService;
  @service declare private loaderService: LoaderService;
  @service declare private matrixService: MatrixService;
  @service declare private messageService: MessageService;
  @service declare private network: NetworkService;
  @service declare private operatorModeStateService: OperatorModeStateService;
  @service declare private realm: Realm;
  @service declare private realmServer: RealmServerService;
  @service declare private session: SessionService;
  @service declare private store: StoreService;
  // How long a tool may run, and how long a script's question waits for the
  // reader. Only __setWaitsForTesting changes them.
  #toolExecuteTimeoutMs = TOOL_EXECUTE_TIMEOUT_MS;
  #scriptAskMaxMs = SCRIPT_ASK_MAX_MS;
  #renderedHTMLWatchMs = TRACKED_WRITE_MS;
  #renderJobWaitMs = RENDER_JOB_WAIT_MS;
  currentlyExecutingToolRequestIds = new TrackedSet<string>();
  // The room each running call runs for, by tool call id.
  private executingToolRooms = new TrackedMap<string, string>();
  // What a running call has said about itself so far, by tool call id: the
  // step it is on and the lines it recorded. Filled by tools that report
  // progress (the Realm Runner), read by the transcript while the call runs.
  // It lives only in the tab that runs the call; the result carries the
  // finished record.
  toolProgress = new TrackedMap<string, ToolProgressSnapshot>();
  // What a finished Realm Runner call changed, by tool call id: each file's
  // full text before and after. Only the tab that ran the call has it; the
  // result carries a compact diff for every other tab and after a reload.
  toolEdits = new TrackedMap<string, RealmFileEdit[]>();
  // What each run's searches found, best match first (realm.entries.search),
  // for the row to show.
  toolFound = new TrackedMap<string, EntrySummary[]>();
  // Calls the reader stopped, by tool call id. A stop is asked once.
  stoppedToolRequestIds = new TrackedSet<string>();
  // The running tools that can be stopped, by tool call id, with the room
  // each one runs for.
  private stoppableTools = new TrackedMap<
    string,
    { roomId: string; stop: () => void }
  >();
  // Calls that stand for a background run still under way, reported by
  // their rows. A turn holding one is live work, so it never folds away.
  liveRunToolIds = new TrackedSet<string>();
  // Questions a running script put to its reader (realm.ask), by tool call
  // id: the row shows the picker, and the pick settles the script's wait.
  scriptAsks = new TrackedMap<
    string,
    {
      request: ScriptAsk;
      answer: (value: string) => void;
      cancel: () => void;
    }
  >();

  // Shortens the tool deadline, the wait for a script's question, how long a
  // realm's render watch outlives a module write and how long a render wait
  // gives the render job, so a test can reach them. Refused outside tests.
  __setWaitsForTesting(waits: {
    toolExecuteTimeoutMs?: number;
    scriptAskMaxMs?: number;
    renderedHTMLWatchMs?: number;
    renderJobWaitMs?: number;
  }) {
    if (!isTesting()) {
      throw new Error('__setWaitsForTesting is only for tests');
    }
    this.#toolExecuteTimeoutMs =
      waits.toolExecuteTimeoutMs ?? this.#toolExecuteTimeoutMs;
    this.#scriptAskMaxMs = waits.scriptAskMaxMs ?? this.#scriptAskMaxMs;
    this.#renderedHTMLWatchMs =
      waits.renderedHTMLWatchMs ?? this.#renderedHTMLWatchMs;
    this.#renderJobWaitMs = waits.renderJobWaitMs ?? this.#renderJobWaitMs;
  }

  private askFromScript(
    toolRequestId: string,
    request: ScriptAsk,
  ): Promise<ScriptAnswer> {
    return new Promise((resolve, reject) => {
      let timer = setTimeout(() => {
        this.scriptAsks.delete(toolRequestId);
        reject(
          new Error(
            `No answer came within ${describeWait(this.#scriptAskMaxMs)}`,
          ),
        );
      }, this.#scriptAskMaxMs);
      this.scriptAsks.set(toolRequestId, {
        request,
        answer: (value: string) => {
          clearTimeout(timer);
          this.scriptAsks.delete(toolRequestId);
          let option = request.options.find((o) => o.value === value);
          resolve({ answer: value, label: option?.label ?? value });
        },
        cancel: () => {
          clearTimeout(timer);
          this.scriptAsks.delete(toolRequestId);
          reject(new Error('The run ended before an answer came'));
        },
      });
    });
  }

  // What the reader confirmed at a script's gate for each automation call
  // the script names (the card, its triggers and its monthly cap, as Boxel
  // read them for the gate), by tool request. The run reads it once, and
  // starts or switches on only what the reader confirmed.
  private automationConfirmations = new Map<string, AutomationConfirmation[]>();

  confirmAutomations(
    toolRequestId: string,
    confirmations: AutomationConfirmation[],
  ) {
    this.automationConfirmations.set(toolRequestId, confirmations);
  }

  // The confirmations a run of the call gets, once: a later run of the same
  // call, such as a retry, gets none and is refused until the reader
  // confirms again.
  takeAutomationConfirmations(toolRequestId: string): AutomationConfirmation[] {
    let confirmations = this.automationConfirmations.get(toolRequestId) ?? [];
    this.automationConfirmations.delete(toolRequestId);
    return confirmations;
  }

  // Click-required calls the reader allowed for the rest of a session, by
  // room: "Always for this session" on a script's gate. Kept for the tab.
  private alwaysAllowed = new TrackedMap<string, Set<string>>();

  isAlwaysAllowed(roomId: string, call: string) {
    return this.alwaysAllowed.get(roomId)?.has(call) ?? false;
  }

  // A call that starts an automation run or switches one on is never
  // allowed for the session: each one spends on a card the person confirms
  // at that call's own gate. Nor is a host URL mount or unmount, which
  // changes what visitors can open at once.
  allowAlways(roomId: string, calls: string[]) {
    this.alwaysAllowed.set(
      roomId,
      new Set([
        ...(this.alwaysAllowed.get(roomId) ?? []),
        ...calls.filter(
          (call) => !isAutomationStartCall(call) && !isHostURLCall(call),
        ),
      ]),
    );
  }

  // The reader said no to a call that waited on their click: its result
  // says so, so the call has an outcome and the model reads why. A decline
  // does not resume the assistant, so it never lifts a Stop.
  async denyTool(messageTool: MessageTool) {
    let roomId = messageTool.message.roomId;
    if (!messageTool.id) {
      return;
    }
    await this.matrixService.sendToolResultEvent({
      roomId,
      invokedToolFromEventId:
        this.getCurrentEventIdForCommandRequest(roomId, messageTool.id) ??
        messageTool.eventId,
      toolCallId: messageTool.id,
      status: 'canceled',
      failureReason: DENIED_BY_USER,
      context: await this.operatorModeStateService.getSummaryForAIBot(),
    });
  }
  // What each settled call changed in source files, reported by its row:
  // the turn's footer sums them into one diff chip.
  toolDiffStats = new TrackedMap<
    string,
    {
      files: number;
      added: number;
      removed: number;
      perFile?: ChangedFile[];
    }
  >();
  // Background runs whose result this tab has posted to their room, by run
  // card id: a run is delivered once.
  private deliveredRuns = new Set<string>();
  executedToolRequestIds = new TrackedSet<string>();
  // Requests the auto-execution flow has claimed for resolution. Drain
  // passes can overlap, and the records above are written only after
  // validation's slow awaits — so two overlapping passes could resolve
  // the same request twice (a stale-snapshot 'invalid' alongside an
  // 'applied', after which the model re-issues the call). A claim is a
  // synchronous check-and-set before validation's first await: exactly
  // one pass carries a request to its terminal result. Claims are never
  // released; the manual "Try Anyway" path bypasses them.
  claimedToolRequestIds = new Set<string>();
  acceptingAllRoomIds = new TrackedSet<string>();
  private aiAssistantClientRequestIdsByRoom = new Map<
    string,
    LimitedSet<string>
  >();
  private aiAssistantInvalidations = new Map<
    string,
    {
      clientRequestId: string;
      roomId: string;
      targetHref: string;
      // Settles with what the index event reported, or with undefined when
      // the wait ends without one (replaced by a newer write, reset, timed out).
      deferred: Deferred<IndexedWrite | undefined>;
    }
  >();
  private renderedHTMLWatches = new Map<string, RenderedHTMLWatch>();
  private aiAssistantInvalidationWaiters = new Map<
    string,
    { unsubscribe: () => void; timeoutId: ReturnType<typeof setTimeout> }
  >();
  private toolProcessingEventQueue: string[] = [];
  // How many times each queued event has been requeued waiting for the room
  // resource to fold the event's finalized content into its Message.
  private toolFinalizationRetries = new Map<string, number>();
  private flushToolProcessingQueue: Promise<void> | undefined;

  constructor(owner: Owner) {
    super(owner);
    this.session.register(this);
  }

  resetState() {
    this.currentlyExecutingToolRequestIds.clear();
    this.executingToolRooms.clear();
    this.executedToolRequestIds.clear();
    this.claimedToolRequestIds.clear();
    this.acceptingAllRoomIds.clear();
    this.aiAssistantClientRequestIdsByRoom.clear();
    for (let invalidation of this.aiAssistantInvalidations.values()) {
      invalidation.deferred.fulfill(undefined);
    }
    this.aiAssistantInvalidations.clear();
    for (let key of this.aiAssistantInvalidationWaiters.keys()) {
      this.cleanupInvalidationWaiter(key);
    }
    for (let [realmURL, watch] of [...this.renderedHTMLWatches]) {
      this.endRenderedHTMLWatch(realmURL, watch);
    }
    this.toolProcessingEventQueue = [];
    this.toolFinalizationRetries.clear();
    this.flushToolProcessingQueue = undefined;
  }

  registerAiAssistantClientRequestId(action: string, roomId: string): string {
    let encodedRoom = encodeURIComponent(roomId);
    let clientRequestId = `bot-patch:${encodedRoom}:${action}:${uuidv4()}`;

    let roomSet = this.aiAssistantClientRequestIdsByRoom.get(roomId!);
    if (!roomSet) {
      roomSet = new LimitedSet<string>(250);
      this.aiAssistantClientRequestIdsByRoom.set(roomId!, roomSet);
    }
    roomSet.add(clientRequestId);

    return clientRequestId;
  }

  // The client request id for a write the host applies for the AI assistant.
  // The write goes out marked as the assistant's, with the room, the model
  // the room uses and the tool call, so the realm's history records how it
  // was made. Its author is still the signed-in user.
  aiAssistantWriteClientRequestId({
    action,
    roomId,
    toolCallId,
    clientRequestId = this.registerAiAssistantClientRequestId(action, roomId),
  }: {
    action: string;
    roomId: string;
    toolCallId?: string;
    clientRequestId?: string;
  }): string {
    let agent = this.matrixService.getRoomData(roomId)?.activeLLM;
    this.network.markAiWrite(clientRequestId, {
      room: roomId,
      ...(agent ? { agent } : {}),
      ...(toolCallId ? { toolCall: toolCallId } : {}),
    });
    return clientRequestId;
  }

  // One write request can save several files: each file then takes the same
  // `clientRequestId`, so the request's index event settles every one.
  trackAiAssistantCardRequest({
    action,
    roomId,
    fileUrl,
    toolCallId,
    clientRequestId: sharedClientRequestId,
  }: {
    action: string;
    roomId: string;
    fileUrl: string;
    toolCallId?: string;
    clientRequestId?: string;
  }): string | undefined {
    if (!action || !roomId || !fileUrl) {
      return;
    }
    let clientRequestId = this.aiAssistantWriteClientRequestId({
      action,
      roomId,
      toolCallId,
      clientRequestId: sharedClientRequestId,
    });
    // We only track invalidations for card instances and card definitions
    if (!fileUrl.endsWith('.gts') && !fileUrl.endsWith('.json')) {
      return clientRequestId;
    }
    let normalizedTarget = fileUrl.endsWith('.json')
      ? fileUrl.replace(/\.json$/, '')
      : fileUrl;
    let key = this.invalidationKey(roomId, fileUrl);

    let realmURL: string | undefined;
    try {
      realmURL = this.realm.realmOf(rri(fileUrl)) ?? undefined;
    } catch (_e) {
      return clientRequestId;
    }
    if (!realmURL) {
      return clientRequestId;
    }

    // A module write's check waits for its instances to be rendered again, and
    // the render job can announce that before the check starts waiting.
    if (fileUrl.endsWith('.gts')) {
      this.watchRenderedHTML(realmURL);
    }

    let deferred = new Deferred<IndexedWrite | undefined>();
    this.aiAssistantInvalidations.get(key)?.deferred.fulfill(undefined);
    this.cleanupInvalidationWaiter(key);
    this.aiAssistantInvalidations.set(key, {
      clientRequestId,
      roomId,
      targetHref: normalizedTarget,
      deferred,
    });

    let unsubscribe = this.messageService.subscribe(realmURL, (event) => {
      if (
        !(
          event &&
          event.eventName === 'index' &&
          event.indexType === 'incremental' &&
          // A pass shared with other writers is announced once, under one of
          // their ids, with this one listed among its coalesced writes.
          (event.clientRequestId === clientRequestId ||
            event.coalescedWrites?.some(
              (write) => write.clientRequestId === clientRequestId,
            ))
        )
      ) {
        return;
      }
      this.cleanupInvalidationWaiter(key);
      let current = this.aiAssistantInvalidations.get(key);
      current?.deferred.fulfill({
        ...('realmWide' in event
          ? { invalidations: [], realmWide: true as const }
          : { invalidations: event.invalidations }),
        ...(event.generation !== undefined
          ? { generation: event.generation }
          : {}),
      });
    });
    let timeoutId = setTimeout(() => {
      this.cleanupInvalidationWaiter(key);
      let current = this.aiAssistantInvalidations.get(key);
      current?.deferred.fulfill(undefined);
      this.aiAssistantInvalidations.delete(key);
    }, TRACKED_WRITE_MS);
    this.aiAssistantInvalidationWaiters.set(key, {
      unsubscribe,
      timeoutId,
    });
    return clientRequestId;
  }

  private invalidationKey(roomId: string, targetHref: string): string {
    let normalizedTarget = targetHref.endsWith('.json')
      ? targetHref.replace(/\.json$/, '')
      : targetHref;
    return `${roomId}::${normalizedTarget}`;
  }

  private cleanupInvalidationWaiter(key: string) {
    let waiter = this.aiAssistantInvalidationWaiters.get(key);
    if (!waiter) {
      return;
    }
    waiter.unsubscribe();
    clearTimeout(waiter.timeoutId);
    this.aiAssistantInvalidationWaiters.delete(key);
  }

  // Waits for the index event of the room's last tracked write to the target,
  // and returns what it reported. Returns undefined when there is no tracked
  // write to wait for, or when the wait ends without the event.
  async waitForInvalidationAfterAIAssistantRequest(
    roomId: string,
    targetHref: string,
    timeoutMs?: number,
  ): Promise<IndexedWrite | undefined> {
    if (!roomId || !targetHref) {
      return undefined;
    }
    let key = this.invalidationKey(roomId, targetHref);
    let existing = this.aiAssistantInvalidations.get(key);
    if (!existing) {
      return undefined;
    }

    let invalidated = existing.deferred.promise.then((indexed) => ({
      indexed,
    }));
    let settled = timeoutMs
      ? await Promise.race([
          invalidated,
          delay(timeoutMs).then(() => undefined),
        ])
      : await invalidated;
    // Only a settled wait consumes the entry, and only the entry it waited
    // on: a newer write to the target settles this wait empty and puts its
    // own entry under the same key. On timeout the deferred is still live,
    // and a later caller must still be able to wait on it.
    if (settled && this.aiAssistantInvalidations.get(key) === existing) {
      this.aiAssistantInvalidations.delete(key);
    }
    return settled?.indexed;
  }

  // A realm server's index pass leaves rendering its cards' formats to a
  // render job of its own, which announces the files it rendered in a
  // `prerender_html` event. The watch records those events for the realm from
  // the time it starts, for as long as a tracked write waits for its index
  // event after the realm's last tracked module write. That covers a check
  // that starts from the write's index event and then waits for its renders.
  private watchRenderedHTML(realmURL: string) {
    let existing = this.renderedHTMLWatches.get(realmURL);
    if (existing) {
      this.renewRenderedHTMLWatch(realmURL, existing);
      return;
    }
    let watch: RenderedHTMLWatch = {
      log: [],
      listeners: new Set(),
      unsubscribe: () => undefined,
      expired: false,
    };
    watch.unsubscribe = this.messageService.subscribe(realmURL, (event) => {
      if (event?.eventName !== 'prerender_html') {
        return;
      }
      watch.log.push({
        generation: event.generation,
        files: new Set(event.invalidations),
      });
      if (watch.log.length > RENDERED_HTML_LOG_SIZE) {
        watch.log.shift();
      }
      for (let listener of [...watch.listeners]) {
        listener();
      }
    });
    this.renderedHTMLWatches.set(realmURL, watch);
    this.renewRenderedHTMLWatch(realmURL, watch);
  }

  // Gives the watch the full time again, from now.
  private renewRenderedHTMLWatch(realmURL: string, watch: RenderedHTMLWatch) {
    clearTimeout(watch.endTimer);
    watch.expired = false;
    watch.endTimer = setTimeout(() => {
      watch.expired = true;
      if (watch.listeners.size === 0) {
        this.endRenderedHTMLWatch(realmURL, watch);
      }
    }, this.#renderedHTMLWatchMs);
  }

  // Stops recording the realm's renders, and ends any wait on the watch with
  // what it recorded.
  private endRenderedHTMLWatch(realmURL: string, watch: RenderedHTMLWatch) {
    clearTimeout(watch.endTimer);
    if (this.renderedHTMLWatches.get(realmURL) === watch) {
      this.renderedHTMLWatches.delete(realmURL);
    }
    watch.unsubscribe();
    for (let listener of [...watch.listeners]) {
      listener();
    }
  }

  // Waits until every file in `files` has been rendered by a render job at
  // the generation it maps to or later, or until `timeoutMs` passes (the
  // render job's default wait unless given), and returns the files that have. The realm's watch lasts at least as long as
  // the wait. A realm with no recent tracked module write has no watch, so
  // nothing is known to be rendered there.
  async waitForRenderedHTML(
    realmURL: string,
    files: Map<string, number>,
    timeoutMs = this.#renderJobWaitMs,
  ): Promise<Set<string>> {
    let watch = this.renderedHTMLWatches.get(realmURL);
    if (!watch) {
      return new Set();
    }
    let rendered = () => {
      let found = new Set<string>();
      for (let entry of watch.log) {
        for (let [href, generation] of files) {
          if (entry.generation >= generation && entry.files.has(href)) {
            found.add(href);
          }
        }
      }
      return found;
    };
    if (rendered().size < files.size) {
      await new Promise<void>((resolve) => {
        let finish = () => {
          clearTimeout(timeoutId);
          watch.listeners.delete(listener);
          if (
            watch.expired &&
            watch.listeners.size === 0 &&
            this.renderedHTMLWatches.get(realmURL) === watch
          ) {
            this.endRenderedHTMLWatch(realmURL, watch);
          }
          resolve();
        };
        let listener = () => {
          if (
            this.renderedHTMLWatches.get(realmURL) !== watch ||
            rendered().size === files.size
          ) {
            finish();
          }
        };
        let timeoutId = setTimeout(finish, timeoutMs);
        watch.listeners.add(listener);
      });
    }
    return rendered();
  }

  public queueEventForToolProcessing(event: Partial<IEvent>) {
    let eventId = event.event_id;
    if (event.content?.['m.relates_to']?.rel_type === 'm.replace') {
      eventId = event.content?.['m.relates_to']!.event_id;
    }
    if (!eventId) {
      throw new Error(
        'No event id found for event with commands, this should not happen',
      );
    }
    let roomId = event.room_id;
    if (!roomId) {
      throw new Error(
        'No room id found for event with commands, this should not happen',
      );
    }
    this.toolCallTelemetry?.received(
      roomId,
      eventId,
      getToolRequests(event.content),
      event.unsigned?.age,
    );
    let compoundKey = `${roomId}|${eventId}`;
    if (this.toolProcessingEventQueue.includes(compoundKey)) {
      return;
    }

    this.toolProcessingEventQueue.push(compoundKey);

    debounce(this, this.drainToolProcessingQueue, 100);
  }

  // The tool-call step recorder, or undefined when the telemetry service
  // can't be reached (an app being torn down): recording a step must never
  // throw into the path that handles the call.
  private get toolCallTelemetry(): ToolCallTelemetry | undefined {
    try {
      return this.clientTelemetry.toolCalls;
    } catch {
      return undefined;
    }
  }

  private async drainToolProcessingQueue() {
    let waiterToken = toolProcessingWaiter.beginAsync();
    let finishedProcessingTools: (() => void) | undefined;
    try {
      await this.flushToolProcessingQueue;

      this.flushToolProcessingQueue = new Promise(
        (res) => (finishedProcessingTools = res),
      );

      let toolSpecs = [...this.toolProcessingEventQueue];
      this.toolProcessingEventQueue = [];

      while (toolSpecs.length > 0) {
        let [roomId, eventId] = toolSpecs.shift()!.split('|');

        let roomResource = this.matrixService.roomResources.get(roomId!);
        if (!roomResource) {
          throw new Error(
            `Room resource not found for room id ${roomId}, this should not happen`,
          );
        }
        let timeout = Date.now() + STUCK_PROCESSING_TIMEOUT_MS; // reset the timer to avoid a long wait if the room resource is processing
        let currentRoomProcessingTimestamp =
          roomResource.processingLastStartedAt;
        if (roomResource.isProcessing) {
          this.toolCallTelemetry?.waiting(roomId!, eventId!, 'room-processing');
        }
        while (
          roomResource.isProcessing &&
          currentRoomProcessingTimestamp ===
            roomResource.processingLastStartedAt &&
          Date.now() < timeout
        ) {
          // wait for the room resource to finish processing
          await delay(100);
        }
        if (
          roomResource.isProcessing &&
          currentRoomProcessingTimestamp ===
            roomResource.processingLastStartedAt
        ) {
          // Room processing is wedged. The synthetic 'applying' state in
          // room-message-tool.gts shows the spinner the moment an
          // auto-executable command lands and only clears when we dispatch
          // a terminal commandResult ('applied' or 'invalid'). If we just
          // logged and continued, the spinner would hang indefinitely with
          // no manual Run fallback. Mark each auto-executable command on
          // this message invalid so the UI falls through to the
          // invalidToolCallState "Try Anyway" branch; manual-approval
          // commands are left in 'ready' so the action bar's Run button
          // remains the user's fallback.
          console.error(
            `Room resource for room ${roomId} seems to be stuck processing, invalidating auto-executable commands on event ${eventId}`,
          );
          await this.invalidateAutoExecutableToolsForStuckProcessing(
            roomResource,
            roomId!,
            eventId!,
          );
          // The calls it invalidated are answered. Of the rest, a call for
          // another tab or one ai-bot runs was never this tab's to run; the
          // others were left for the user.
          let stuckMessage = roomResource.messageForEventId(eventId!);
          for (let messageTool of stuckMessage?.tools ?? []) {
            if (stuckMessage!.agentId !== this.matrixService.agentId) {
              this.toolCallTelemetry?.skipped(
                messageTool,
                'another-tab',
                stuckMessage!.agentId,
              );
            } else if (messageTool.executedBy === AI_BOT_EXECUTOR) {
              this.toolCallTelemetry?.skipped(
                messageTool,
                botToolSkipReason(messageTool),
              );
            }
          }
          this.toolCallTelemetry?.skippedEvent(
            roomId!,
            eventId!,
            'room-processing-stuck',
          );
          continue;
        }

        // Resolve through the continuation chain: an answer long enough to
        // be split arrives as several events, its tool requests can ride any
        // of them, and only the head of the chain is exposed in
        // roomResource.messages (a plain messages.find on a continuation's
        // event id never matches, so its tools were dropped without ever
        // getting a terminal result — a spinner that never clears).
        // Message.tools on the head chases the chain, so the head carries
        // every request downstream code needs.
        let message = roomResource.messageForEventId(eventId!);
        // Events are only queued once their content is finalized
        // (isStreamingFinished), but the room resource folds that content
        // into its Message asynchronously — at drain time the Message may
        // not exist yet, or may still hold a streaming snapshot whose tool
        // arguments are partial or unparsed. Validating that snapshot posts
        // a spurious 'invalid' result for a request that is actually fine
        // (CS-12103). Requeue until the Message reports the finalized state
        // — chain-aware, so a head whose continuation is still streaming
        // keeps waiting; bounded so a message that never catches up still
        // falls through and resolves with a real (terminal) validation
        // result.
        if (
          !message ||
          (message.isStreamingFinished !== true && !message.isCanceled)
        ) {
          let compoundKey = `${roomId}|${eventId}`;
          let retries = this.toolFinalizationRetries.get(compoundKey) ?? 0;
          if (retries < MAX_TOOL_FINALIZATION_RETRIES) {
            this.toolCallTelemetry?.waiting(roomId!, eventId!, 'message');
            this.toolFinalizationRetries.set(compoundKey, retries + 1);
            if (!this.toolProcessingEventQueue.includes(compoundKey)) {
              this.toolProcessingEventQueue.push(compoundKey);
            }
            debounce(this, this.drainToolProcessingQueue, 100);
            continue;
          }
          this.toolFinalizationRetries.delete(compoundKey);
          if (!message) {
            // Nothing addressable to validate or invalidate.
            console.error(
              `Tool processing gave up waiting for message ${eventId} in room ${roomId} to appear in the room resource`,
            );
            this.toolCallTelemetry?.skippedEvent(
              roomId!,
              eventId!,
              'message-missing',
            );
            continue;
          }
        } else {
          this.toolFinalizationRetries.delete(`${roomId}|${eventId}`);
        }
        if (message.agentId !== this.matrixService.agentId) {
          // This command was sent by another agent, so we will not auto-execute it
          for (let messageTool of message.tools) {
            this.toolCallTelemetry?.skipped(
              messageTool,
              'another-tab',
              message.agentId,
            );
          }
          continue;
        }

        // Collect all ready commands for this message
        let readyTools: any[] = [];
        for (let messageTool of message.tools) {
          let skip = (reason: ToolCallSkipReason) =>
            this.toolCallTelemetry?.skipped(messageTool, reason);
          // ai-bot ran this one itself (e.g. readRealmFile). The host neither
          // validates nor runs it — it has no command class to resolve, and the
          // bot posts its own result. Must come before validate(), which would
          // otherwise mark it "No command found".
          if (messageTool.executedBy === AI_BOT_EXECUTOR) {
            skip(botToolSkipReason(messageTool));
            continue;
          }
          if (this.currentlyExecutingToolRequestIds.has(messageTool.id!)) {
            skip('already-running');
            continue;
          }
          if (this.executedToolRequestIds.has(messageTool.id!)) {
            skip('already-run');
            continue;
          }
          // 'failed' is terminal for auto-execution too: the model has been
          // told the call failed, so re-running it unattended (e.g. on a
          // reload that replays room history) would produce a second,
          // contradictory result. The Retry affordance is the user's path.
          if (
            messageTool.status === 'applied' ||
            messageTool.status === 'invalid' ||
            messageTool.status === 'failed' ||
            messageTool.status === 'canceled'
          ) {
            skip('already-answered');
            continue;
          }
          if (!messageTool.name) {
            skip('no-name');
            continue;
          }
          // Claim before validate's first await — the guards above are
          // checked here but recorded only after validation resolves, so
          // without this synchronous check-and-set an overlapping drain
          // pass could also carry this request to a terminal result.
          if (messageTool.id) {
            if (this.claimedToolRequestIds.has(messageTool.id)) {
              skip('already-claimed');
              continue;
            }
            this.claimedToolRequestIds.add(messageTool.id);
          }
          this.toolCallTelemetry?.validating(
            roomId!,
            messageTool,
            message.agentId,
          );

          // validate() loads the tool's module and input schema over the
          // loader; against a realm that is busy (e.g. indexing files this
          // same message just created) that can throw. Without this catch a
          // single throw killed the whole drain pass silently: the request
          // stayed claimed forever, its spinner never cleared, and the bot
          // waited forever. Report it as a failed result instead.
          //
          // The same holds for a validate() that never settles, and there the
          // cost is larger: every later drain pass awaits this one, so every
          // tool in the tab stops. Bound it like execute, and log what it is
          // waiting on if it is slow, so the stuck step can be named.
          let verdict: ValidationVerdict = { valid: false };
          // This run's own timeline. A validation that times out keeps
          // running, so it writes only to this array and never to the map
          // entry of a later validation of the same request.
          let steps: ValidationStep[] = [];
          if (messageTool.id) {
            this.validationSteps.set(messageTool.id, steps);
          }
          let validationSettled = false;
          let validationStartedAt = performance.now();
          let watchdog = setTimeout(
            () => this.logSlowValidation(messageTool, steps),
            VALIDATE_WATCHDOG_MS,
          );
          let validation = this.trackValidation(
            this.validate(messageTool, steps),
          ).finally(() => {
            validationSettled = true;
          });
          try {
            verdict = await withTimeout(
              validation,
              this.validateTimeoutMs,
              `Validating tool "${messageTool.name}"`,
            );
          } catch (e) {
            let error = e instanceof Error ? e : new Error(String(e));
            if (!validationSettled) {
              // The drain stops waiting here and reports the timeout. Log
              // what the validation that keeps running decides, so a slow
              // step and a hang read differently; its verdict sends nothing.
              validation.then(
                (late) =>
                  console.warn(
                    `[tool-validate] "${messageTool.name}" (${messageTool.id}) finished ${Math.round(
                      performance.now() - validationStartedAt,
                    )}ms after it started, after its timeout: ${
                      late.valid
                        ? 'valid'
                        : `invalid (${late.reason ?? 'skipped'})`
                    }; nothing is sent for it`,
                  ),
                (late) =>
                  console.warn(
                    `[tool-validate] "${messageTool.name}" (${messageTool.id}) threw ${Math.round(
                      performance.now() - validationStartedAt,
                    )}ms after it started, after its timeout; nothing is sent for it`,
                    late,
                  ),
              );
            }
            // The message and step timeline go in the text itself: a test
            // runner's console capture can render an Error argument as
            // "[object Object]". The error argument is still passed for its
            // stack.
            console.error(
              `Tool processing failed for "${messageTool.name}" (${messageTool.id}): ${error.message} [validation steps: ${describeValidationSteps(
                steps,
                validationSettled ? 'threw' : 'still running',
              )}]`,
              e,
            );
            await this.sendFailedValidationResult(roomId!, messageTool, error);
            continue;
          } finally {
            clearTimeout(watchdog);
            if (
              messageTool.id &&
              this.validationSteps.get(messageTool.id) === steps
            ) {
              this.validationSteps.delete(messageTool.id);
            }
          }
          if (!verdict.valid) {
            if (verdict.reason) {
              await this.sendInvalidValidationResult(
                roomId!,
                messageTool,
                verdict.reason,
              );
            }
            continue;
          }

          let activeModeAtMessageTime = roomResource.getActiveLLMModeForMessage(
            message.eventId,
          );

          // The outer `message.agentId !== this.matrixService.agentId`
          // gate above already short-circuited the not-our-agent case, so
          // every command reaching this point is owned by the current
          // agent.
          if (
            isAutoExecutableTool(messageTool, activeModeAtMessageTime, true)
          ) {
            readyTools.push(messageTool);
          } else {
            skip('needs-approval');
          }
        }

        // Nothing has started yet, so this is the one place a stop is read,
        // after validation, which can take a while. A tool of an answer the
        // user ever stopped must not start on its own: not now, not on a
        // replay after a reload, and not because the user asked for one of
        // the answer's other calls to go ahead.
        if (
          readyTools.length > 0 &&
          roomResource.wasEverStopped(message.eventId)
        ) {
          await this.sendCanceledToolResults(roomId!, readyTools);
          readyTools = [];
        }

        // Execute ready commands, tracking accept-all state if multiple commands
        if (readyTools.length > 0) {
          // This is an "accept all" operation - multiple commands ready for execution
          this.acceptingAllRoomIds.add(roomId!);
          try {
            for (let command of readyTools) {
              this.run.perform(command, { auto: true });
            }
          } finally {
            this.acceptingAllRoomIds.delete(roomId!);
          }
        }
      }
    } catch (e) {
      console.error('A tool processing pass failed', e);
    } finally {
      // Every pass awaits the one before it, so a pass that throws must
      // still release the next: otherwise no tool in the tab runs again, and
      // each one that arrives shows its spinner forever.
      finishedProcessingTools?.();
      toolProcessingWaiter.endAsync(waiterToken);
    }
  }

  // Answers tools the user's stop kept from running, so each call still has
  // an outcome in the room and the model reads on the next turn why it never
  // ran. A result that never reaches the room would leave the tool claimed
  // with a spinner nothing clears, so that tool gets the local failed state
  // instead, which offers Retry.
  private async sendCanceledToolResults(
    roomId: string,
    messageTools: MessageTool[],
  ) {
    let context = await this.operatorModeStateService.getSummaryForAIBot();
    for (let messageTool of messageTools) {
      try {
        await this.matrixService.sendToolResultEvent({
          roomId,
          invokedToolFromEventId:
            this.getCurrentEventIdForCommandRequest(roomId, messageTool.id) ??
            messageTool.eventId,
          toolCallId: messageTool.id!,
          status: 'canceled',
          failureReason: STOPPED_TOOL_CALL_REASON,
          context,
        });
      } catch (e) {
        console.error(
          'could not send canceled tool result event to the room',
          e,
        );
        if (messageTool.id) {
          this.matrixService.failedToolState.set(
            messageTool.id,
            e instanceof Error ? e : new Error(String(e)),
          );
        }
      }
    }
  }

  private async invalidateAutoExecutableToolsForStuckProcessing(
    roomResource: RoomResource,
    roomId: string,
    eventId: string,
  ) {
    // Chain-aware for the same reason as the drain's lookup: the queued
    // event may be a continuation, and only the head is in messages.
    let message = roomResource.messageForEventId(eventId);
    if (!message) {
      return;
    }
    if (message.agentId !== this.matrixService.agentId) {
      return;
    }
    let activeModeAtMessageTime = roomResource.getActiveLLMModeForMessage(
      message.eventId,
    );
    for (let messageTool of message.tools) {
      // ai-bot ran this one itself (e.g. readRealmFile): not the host's to run,
      // so not the host's to invalidate when processing wedges.
      if (messageTool.executedBy === AI_BOT_EXECUTOR) {
        continue;
      }
      let commandRequestId = messageTool.toolRequest.id;
      // Without a tool call id we can't address a command result event, so
      // there's nothing to invalidate.
      if (!commandRequestId) {
        continue;
      }
      if (this.currentlyExecutingToolRequestIds.has(commandRequestId)) {
        continue;
      }
      if (this.executedToolRequestIds.has(commandRequestId)) {
        continue;
      }
      // A drain pass that already claimed this request is carrying it to
      // its own terminal result; don't also resolve it invalid here.
      if (this.claimedToolRequestIds.has(commandRequestId)) {
        continue;
      }
      if (
        messageTool.status === 'applied' ||
        messageTool.status === 'invalid' ||
        messageTool.status === 'failed' ||
        messageTool.status === 'canceled'
      ) {
        continue;
      }
      if (!messageTool.name) {
        continue;
      }
      // The outer agentId gate already verified ownership, so this command
      // is owned by the current agent.
      if (!isAutoExecutableTool(messageTool, activeModeAtMessageTime, true)) {
        // Manual-approval commands stay 'ready' — the action bar's Run
        // button is still the user's fallback for those.
        continue;
      }
      // Terminal for auto-execution: a later drain pass must not execute a
      // request the model has been told was not started.
      this.claimedToolRequestIds.add(commandRequestId);
      let invokedToolFromEventId =
        this.getCurrentEventIdForCommandRequest(roomId, commandRequestId) ??
        messageTool.eventId;
      await this.matrixService.sendToolResultEvent({
        roomId,
        invokedToolFromEventId,
        toolCallId: commandRequestId,
        status: 'invalid',
        failureReason: `Room processing did not finish within ${Math.round(
          STUCK_PROCESSING_TIMEOUT_MS / 1000,
        )}s; command was not started`,
        context: await this.operatorModeStateService.getSummaryForAIBot(),
      });
    }
  }

  // Pre-rename spelling of `toolContext`: realm content constructs tools with
  // `getService('tool-service').commandContext` (and via the command-service
  // registration alias). Stays until no deployed content references it.
  get commandContext(): ToolContext {
    return this.toolContext;
  }

  get toolContext(): ToolContext {
    let result = {
      [ToolContextStamp]: true,
    };
    setOwner(result, getOwner(this)!);

    return result;
  }

  // CS-11045: Find the bot message in current room state that currently owns
  // the given commandRequestId. Walks events newest-first so the latest event
  // wins (handles the streaming → m.replace shape: the original streaming
  // event and later replace events both carry the toolRequests array; the
  // latest replace is the one ai-bot's /messages view agrees on).
  private recordToolProgress(
    toolRequestId: string,
    entry: { line: string; progress?: ToolProgressSnapshot['progress'] },
  ) {
    let previous = this.toolProgress.get(toolRequestId);
    let progress = entry.progress ?? previous?.progress;
    // a plan named mid-run keeps the step the run is already on
    if (entry.progress?.step === 0 && previous?.progress?.step) {
      progress = {
        ...previous.progress,
        plan: entry.progress.plan,
        of: entry.progress.of,
      };
    }
    this.toolProgress.set(toolRequestId, {
      progress,
      lines: [...(previous?.lines ?? []), entry.line].slice(
        -MAX_PROGRESS_LINES,
      ),
    });
  }

  // Asks a running call to stop. Only a tool that knows how to stop (the
  // Realm Runner) can; what it already did stays and its result says so.
  stopTool(toolRequestId: string) {
    let tool = this.stoppableTools.get(toolRequestId);
    if (!tool || this.stoppedToolRequestIds.has(toolRequestId)) {
      return;
    }
    this.stoppedToolRequestIds.add(toolRequestId);
    // A question the run put to its reader is withdrawn with it.
    this.scriptAsks.get(toolRequestId)?.cancel();
    tool.stop();
  }

  // The calls running in this tab for one room.
  executingToolIdsInRoom(roomId: string): string[] {
    return [...this.executingToolRooms]
      .filter(([, room]) => room === roomId)
      .map(([id]) => id);
  }

  // Stops every running call of one room: Stop in a room ends its own work
  // only.
  stopToolsInRoom(roomId: string) {
    for (let [id, tool] of [...this.stoppableTools]) {
      if (tool.roomId === roomId) {
        this.stopTool(id);
      }
    }
  }

  canStopTool(toolRequestId: string) {
    return (
      this.stoppableTools.has(toolRequestId) &&
      !this.stoppedToolRequestIds.has(toolRequestId)
    );
  }

  // Posts a finished background run into its room, so the assistant gets a
  // turn with the result: "I'll tell you when it's done" then happens. The
  // message carries the run card and a client id derived from it, which
  // both marks it as a delivery in the transcript and lets every tab see it
  // has been sent.
  async deliverRunResult(roomId: string, run: CardDef, title: string) {
    if (!run.id || this.deliveredRuns.has(run.id)) {
      return;
    }
    this.deliveredRuns.add(run.id);
    try {
      await new SendAiAssistantMessageTool(this.toolContext).execute({
        roomId,
        prompt: `The background run "${title}" finished. Summarize the attached result for me. Do not repeat the work.`,
        clientGeneratedId: runDeliveryId(run.id),
        attachedCards: [run],
      });
    } catch (e) {
      // a delivery that did not land may be tried again
      this.deliveredRuns.delete(run.id);
      console.error(`could not deliver background run ${run.id}`, e);
    }
  }

  private getCurrentEventIdForCommandRequest(
    roomId: string | undefined,
    commandRequestId: string | undefined,
  ): string | undefined {
    if (!roomId || !commandRequestId) {
      return undefined;
    }
    let roomResource = this.matrixService.roomResources.get(roomId);
    if (!roomResource) {
      return undefined;
    }
    let events = roomResource.events;
    for (let i = events.length - 1; i >= 0; i--) {
      let e = events[i] as any;
      if (e?.type !== 'm.room.message') {
        continue;
      }
      let requests = getToolRequests(e.content);
      if (
        Array.isArray(requests) &&
        requests.some((r: any) => r?.id === commandRequestId)
      ) {
        return e.event_id;
      }
    }
    return undefined;
  }

  // Answers a call ai-bot holds for the user's approval (see
  // MessageTool.awaitsApproval). Approving sends an 'approved' result, which
  // releases the call: ai-bot runs it and publishes its real result.
  // Declining sends an 'invalid' result saying so, which settles the call;
  // the model reads the reason on its next turn. A call already answered is
  // left alone.
  // The held calls this client has answered. A call stops awaiting approval
  // the moment it is answered, before the answer's event comes back, so a
  // second click can't send a second answer; a send that fails offers the
  // choice again.
  answeredApprovalIds = new TrackedSet<string>();

  answerApproval = task(
    async (command: MessageTool, answer: 'approve' | 'decline') => {
      let callId = command.toolRequest.id;
      if (!command.awaitsApproval || !callId) {
        return;
      }
      this.answeredApprovalIds.add(callId);
      try {
        await this.sendApprovalAnswer(command, callId, answer);
      } catch (e) {
        // The answer never reached the room: offer the choice again.
        this.answeredApprovalIds.delete(callId);
        console.error(
          `could not send the answer to held tool call ${callId}`,
          e,
        );
      }
    },
  );

  // An answer goes out twice. The result event is the answer ai-bot acts
  // on, whatever its version; the 👍 or 👎 on the bot message is the answer
  // people see (see runtime-common/ai/approval-reaction.ts), so every
  // member's client shows who answered. ai-bot runs a call once however many
  // answers it sees. A reaction answers every held call on its message, so a
  // call that shares its message with another one still waiting gets no
  // reaction of its own.
  private async sendApprovalAnswer(
    command: MessageTool,
    callId: string,
    answer: 'approve' | 'decline',
  ) {
    let roomId = command.message.roomId;
    let invokedToolFromEventId =
      this.getCurrentEventIdForCommandRequest(roomId, command.toolRequest.id) ??
      command.eventId;
    let othersWaiting = command.message.tools.some(
      (tool) => tool !== command && tool.awaitsApproval,
    );
    await this.matrixService.sendToolResultEvent({
      roomId,
      invokedToolFromEventId,
      toolCallId: callId,
      // Approving asks for the call to go ahead, which lifts a stop; declining
      // settles it quietly.
      ...(answer === 'approve'
        ? { status: 'approved' as const, resumesAssistant: true }
        : {
            status: 'invalid' as const,
            failureReason: `The user declined this call (${
              command.description ?? command.name ?? 'a tool call'
            }). Do not request it again unless the user asks you to.`,
          }),
      context: await this.operatorModeStateService.getSummaryForAIBot(),
    });
    if (othersWaiting) {
      return;
    }
    try {
      await this.matrixService.sendReactionEvent(
        roomId,
        this.originalEventId(roomId, invokedToolFromEventId),
        answer === 'approve' ? APPROVE_REACTION_KEY : DECLINE_REACTION_KEY,
      );
    } catch (e) {
      // the answer is in; only the reaction people see is missing
      console.warn(`could not react to held tool call ${callId}`, e);
    }
  }

  // A reaction annotates the message itself, never one of its edits: ai-bot
  // reads the room without edits, and a client draws reactions on the
  // message.
  private originalEventId(roomId: string, eventId: string): string {
    let events = this.matrixService.roomResources.get(roomId)?.events ?? [];
    let event = events.find((e: any) => e?.event_id === eventId) as any;
    let relation = event?.content?.['m.relates_to'];
    return relation?.rel_type === 'm.replace' &&
      typeof relation.event_id === 'string'
      ? relation.event_id
      : eventId;
  }

  // Runs a host tool and posts its result. `auto` says the tool drain started
  // it because the room's mode lets the call run without a click; otherwise
  // the user asked for it (Run, Retry, Try Anyway, Accept All), and the result
  // says so, which lifts a stop they pressed.
  //TODO: Convert to non-EC async method after fixing CS-6987
  run = task(
    async (
      command: MessageTool,
      { auto = false, answer }: { auto?: boolean; answer?: string } = {},
    ) => {
      // ai-bot ran this one itself (e.g. readRealmFile): nothing for the host to
      // run. Guards the manual "Try Anyway" path as well as any auto-execution.
      if (command.executedBy === AI_BOT_EXECUTOR) {
        return;
      }
      let { arguments: payload, id: commandRequestId } = command;
      // CS-11045: Source the bot-message event_id from current room state at
      // execute time rather than the snapshot taken when the MessageTool was
      // constructed. The snapshot is the streaming/original event_id; once a
      // later m.replace event in room.events owns the toolRequest, that
      // event's id is the canonical link the rest of the system (including
      // ai-bot's view of /messages) will agree on. Fall back to the snapshot if
      // no matching event is found in current room state.
      let eventId =
        this.getCurrentEventIdForCommandRequest(
          command.message.roomId,
          commandRequestId,
        ) ?? command.eventId;
      let resultCard: CardDef | undefined;
      let toolToRun: Command<any, any> | undefined;
      // The tool input holds a store reference from creation until the call is
      // answered, so the garbage collector keeps it and the linked cards it
      // loaded resident while the tool waits and runs.
      let pinnedInputId: string | undefined;
      let answered = false;
      // Distinguishes "the tool never ran" from "the tool ran, the aftermath
      // failed" — the catch below must not tell the room a committed write
      // failed.
      let didExecute = false;
      // There may be some race conditions where the command is already being executed when this task starts
      if (
        this.currentlyExecutingToolRequestIds.has(commandRequestId!) ||
        this.executedToolRequestIds.has(commandRequestId!)
      ) {
        return; // already executing this command
      }
      let waiterToken = toolRunWaiter.beginAsync();
      this.toolCallTelemetry?.started(command.message.roomId, command);
      try {
        this.matrixService.failedToolState.delete(commandRequestId!);
        this.currentlyExecutingToolRequestIds.add(commandRequestId!);
        this.executingToolRooms.set(commandRequestId!, command.message.roomId);

        // The timeout brackets everything between claiming the request and
        // having a result in hand: module resolution and input construction
        // hang the same way a slow execute does (e.g. a loader or store.add
        // blocked on a card that never becomes loadable), and the result event
        // that un-sticks the UI and the waiting ai-bot is only sent once this
        // settles.
        let performTool = async (
          extendTimeout: (ms: number) => void,
        ): Promise<CardDef | undefined> => {
          // A manual run can start before the tool's command is resolved, or
          // after it resolved to no command while its declaring skill was still
          // loading.
          await command.resolve({ retryUnresolved: true });
          // If we don't find it in the one-offs, start searching for
          // one in the skills we can construct
          let toolCodeRef = command.codeRef;
          let runContext = commandRequestId
            ? aiToolContext(this.toolContext, {
                roomId: command.message.roomId,
                toolCallId: commandRequestId,
              })
            : this.toolContext;
          if (toolCodeRef) {
            let ToolConstructor = (await getClass(
              toolCodeRef,
              this.loaderService.loader,
            )) as { new (context: ToolContext): Command<any, any> };
            toolToRun = new ToolConstructor(runContext);
          }

          if (!toolToRun && command.name === CHECK_CORRECTNESS_COMMAND_NAME) {
            toolToRun = new CheckCorrectnessTool(runContext);
          }

          if (toolToRun) {
            let attributes = payload?.attributes;
            // The user's pick for a tool that asks them (ask-user): it comes
            // from the click, never from the model's arguments.
            if (answer !== undefined) {
              attributes = { ...attributes, answer };
            }
            if (
              (toolToRun.constructor as { bindsToInvokingRoom?: boolean })
                .bindsToInvokingRoom
            ) {
              attributes = { ...attributes, roomId: command.message.roomId };
            }
            let extraTimeFor = (
              toolToRun.constructor as {
                extraExecuteTimeMsFor?: (
                  attributes: Record<string, unknown> | undefined,
                ) => number;
              }
            ).extraExecuteTimeMsFor;
            if (typeof extraTimeFor === 'function') {
              extendTimeout(extraTimeFor(attributes));
            }
            if (
              commandRequestId &&
              (toolToRun.constructor as { reportsProgress?: boolean })
                .reportsProgress
            ) {
              let requestId = commandRequestId;
              (toolToRun as { onProgress?: ToolProgressListener }).onProgress =
                (entry) => this.recordToolProgress(requestId, entry);
              (
                toolToRun as { onEdits?: (edits: RealmFileEdit[]) => void }
              ).onEdits = (edits) => this.toolEdits.set(requestId, edits);
              (
                toolToRun as {
                  onFound?: (found: EntrySummary[]) => void;
                }
              ).onFound = (found) => this.toolFound.set(requestId, found);
              (
                toolToRun as {
                  onAsk?: (request: ScriptAsk) => Promise<ScriptAnswer>;
                }
              ).onAsk = (request) => {
                extendTimeout(this.#scriptAskMaxMs);
                return this.askFromScript(requestId, request);
              };
              (
                toolToRun as {
                  confirmedAutomations?: AutomationConfirmation[];
                }
              ).confirmedAutomations =
                this.takeAutomationConfirmations(requestId);
              let stoppable = toolToRun as { stop?: () => void };
              if (typeof stoppable.stop === 'function') {
                this.stoppableTools.set(requestId, {
                  roomId: command.message.roomId,
                  stop: stoppable.stop,
                });
              }
            }
            let typedInput = await this.instantiateToolInput(
              toolToRun,
              attributes,
              payload?.relationships,
            );
            if (typedInput) {
              // A call that timed out is already answered, and its `finally`
              // has run; a pin taken now would never be released.
              if (!answered) {
                pinnedInputId = typedInput[localId];
                this.store.addReference(pinnedInputId);
              }
              await this.settleLinkedInputs(
                toolToRun,
                typedInput,
                payload?.relationships,
              );
            }
            return (await toolToRun.execute(typedInput as any)) as
              | CardDef
              | undefined;
          } else if (command.name === 'patchCardInstance') {
            if (!hasPatchData(payload)) {
              throw new Error(
                "Patch command can't run because it doesn't have all the fields in arguments returned by open ai",
              );
            }
            let cardId = payload.attributes.cardId;

            let clientRequestId = this.trackAiAssistantCardRequest({
              action: 'patch-instance',
              roomId: command.message.roomId,
              fileUrl: `${cardId}.json`,
              toolCallId: commandRequestId,
            });

            await this.store.patch(
              cardId,
              {
                attributes: payload?.attributes?.patch?.attributes,
                relationships: payload?.attributes?.patch?.relationships,
              },
              { doNotWaitForPersist: true, clientRequestId },
            );
            return undefined;
          } else {
            // Unrecognized tool. This can happen if a programmatically-provided
            // tool is no longer available due to a browser refresh.
            throw new Error(
              `Unrecognized tool: ${command.name}. This tool may have been associated with a previous browser session.`,
            );
          }
        };

        // checkCorrectness legitimately runs three steps in a row that are
        // each bounded by the card render timeout: it waits out the write's
        // index event, prerenders the module, and waits for or renders the
        // module's instances. So it gets that much headroom on top of the
        // standard bound, which covers its reads.
        let executeTimeoutMs =
          command.name === CHECK_CORRECTNESS_COMMAND_NAME
            ? this.#toolExecuteTimeoutMs + 3 * ENV.cardRenderTimeout
            : this.#toolExecuteTimeoutMs;

        [resultCard] = await all([
          withExtendableTimeout(
            performTool,
            executeTimeoutMs,
            `Tool "${command.name}"`,
          ),
          timeout(DELAY_FOR_APPLYING_UI), // leave a beat for the "applying" state of the UI to be shown
        ]);
        didExecute = true;
        this.executedToolRequestIds.add(commandRequestId!);
        await this.matrixService.updateSkillsAndToolsIfNeeded(
          command.message.roomId,
        );
        let userContextForAiBot =
          await this.operatorModeStateService.getSummaryForAIBot();

        await this.matrixService.sendToolResultEvent({
          roomId: command.message.roomId,
          invokedToolFromEventId: eventId,
          toolCallId: commandRequestId!,
          status: 'applied',
          resultCard,
          attachedFiles: this.attachedFilesForToolResult(
            command.codeRef,
            toolToRun,
            resultCard,
          ),
          context: userContextForAiBot,
          resumesAssistant: !auto,
        });
      } catch (e) {
        // The timeout's raw setTimeout can reject after the owner is torn down
        // (e.g. a test that ends with a tool in flight); the services this
        // branch touches are gone by then.
        if (this.isDestroying || this.isDestroyed) {
          return;
        }
        let error =
          typeof e === 'string'
            ? new Error(e)
            : e instanceof Error
              ? e
              : new Error('Tool call failed.');
        if (error instanceof ToolInputError && !didExecute) {
          // The model's arguments need fixing; nothing failed in the host, so
          // this is a warning and the result is `invalid`. No failedToolState:
          // the UI offers Try Anyway on an invalid result, not Retry.
          console.warn(
            `tool call ${command.name} (${commandRequestId}) has invalid input: ${error.message}`,
          );
          await timeout(DELAY_FOR_APPLYING_UI); // leave a beat for the "applying" state of the UI to be shown
          try {
            await this.matrixService.sendToolResultEvent({
              roomId: command.message.roomId,
              invokedToolFromEventId: eventId,
              toolCallId: commandRequestId!,
              status: 'invalid',
              failureReason: error.message,
              context: await this.operatorModeStateService.getSummaryForAIBot(),
              resumesAssistant: !auto,
            });
          } catch (sendError) {
            console.error(
              'could not send invalid tool result event to the room',
              sendError,
            );
          }
          return;
        }
        // The detail goes in as a string, from what was actually thrown: test
        // runners that capture the browser console render a bare Error argument
        // as "[object Object]". The Error follows for the devtools view.
        console.error(
          `tool call ${command.name} (${commandRequestId}) failed ${
            didExecute ? 'after' : 'before'
          } executing: ${stringifyErrorForLog(e)}`,
          error,
        );
        await timeout(DELAY_FOR_APPLYING_UI); // leave a beat for the "applying" state of the UI to be shown
        if (didExecute) {
          // The tool's side effects landed; only post-execution bookkeeping
          // (skill refresh, context collection, or sending the result event)
          // failed. Publishing 'failed' would tell the model to re-issue a
          // call whose effect already exists — and the Retry it offers would
          // be inert, since the request is recorded as executed. Best-effort
          // send the truthful terminal result instead.
          try {
            await this.matrixService.sendToolResultEvent({
              roomId: command.message.roomId,
              invokedToolFromEventId: eventId,
              toolCallId: commandRequestId!,
              status: 'applied',
              resultCard,
              attachedFiles: this.attachedFilesForToolResult(
                command.codeRef,
                toolToRun,
                resultCard,
              ),
              resumesAssistant: !auto,
            });
          } catch (sendError) {
            console.error(
              'could not send applied tool result event after a post-execution failure',
              sendError,
            );
            this.matrixService.failedToolState.set(commandRequestId!, error);
          }
          return;
        }
        this.matrixService.failedToolState.set(commandRequestId!, error);
        // Report the failure to the room: the result event is what clears the
        // UI spinner in other sessions and lets ai-bot react to the failure
        // instead of waiting forever. The local failedToolState above still
        // drives this tab's immediate Retry affordance.
        try {
          await this.matrixService.sendToolResultEvent({
            roomId: command.message.roomId,
            invokedToolFromEventId: eventId,
            toolCallId: commandRequestId!,
            status: 'failed',
            failureReason: error.message,
            context: await this.operatorModeStateService.getSummaryForAIBot(),
            resumesAssistant: !auto,
          });
        } catch (sendError) {
          console.error(
            'could not send failed tool result event to the room',
            sendError,
          );
        }
      } finally {
        answered = true;
        // Resetting the store replaces its reference counts, so only drop a
        // reference the store still holds. At zero the store also drops the
        // autosave listener it attached to the input.
        if (pinnedInputId && this.store.getReferenceCount(pinnedInputId) > 0) {
          this.store.dropReference(pinnedInputId);
        }
        this.currentlyExecutingToolRequestIds.delete(commandRequestId!);
        this.executingToolRooms.delete(commandRequestId!);
        this.stoppableTools.delete(commandRequestId!);
        // A question the run left open has no one waiting for its answer.
        this.scriptAsks.get(commandRequestId!)?.cancel();
        toolRunWaiter.endAsync(waiterToken);
      }
    },
  );

  // The files a tool result attaches for the model, as the tool that ran
  // declares them. Only a tool the host itself provides is asked, so a command
  // loaded from a realm cannot attach files this way. (A command can still
  // attach a file through `FileForAttachmentCard`, which is handled
  // separately.)
  private attachedFilesForToolResult(
    codeRef: ResolvedCodeRef | undefined,
    tool: Command<any, any> | undefined,
    resultCard: CardDef | undefined,
  ): FileDef[] {
    if (
      !resultCard ||
      !(tool instanceof HostBaseTool) ||
      !codeRef?.module.startsWith(HOST_TOOL_MODULE_PREFIX)
    ) {
      return [];
    }
    return tool
      .resultAttachments(resultCard)
      .map((file) => this.matrixService.fileAPI.createFileDef(file));
  }

  // Sends the invalid result for a call the validation rejected. The drain
  // claimed this request before validating, so this result is terminal for
  // auto-execution. (The user can still run it manually: "Try Anyway"
  // bypasses the drain.) When the send fails, a failed result still tells
  // the model why its call was rejected, so it does not resend the same call.
  private async sendInvalidValidationResult(
    roomId: string,
    messageTool: MessageTool,
    reason: string,
  ) {
    try {
      // CS-11045: Same canonical-event-id resolution as the run task — emit
      // the invalid commandResult linked to the bot-message event currently
      // owning the toolRequest in room state, so ai-bot's /messages view
      // and the host's own m.replace-aware bookkeeping agree on the linkage.
      await this.matrixService.sendToolResultEvent({
        roomId,
        invokedToolFromEventId:
          this.getCurrentEventIdForCommandRequest(roomId, messageTool.id) ??
          messageTool.eventId,
        toolCallId: messageTool.id!,
        status: 'invalid',
        failureReason: reason,
        context: await this.operatorModeStateService.getSummaryForAIBot(),
      });
    } catch (sendError) {
      let message =
        sendError instanceof Error ? sendError.message : String(sendError);
      console.error(
        `[tool-validate] "${messageTool.name}" (${messageTool.id}) could not send its invalid result; sending a failed result instead`,
        sendError,
      );
      await this.sendFailedValidationResult(
        roomId,
        messageTool,
        new Error(
          `${reason} (the invalid result could not be sent: ${message})`,
        ),
      );
    }
  }

  // Sends a failed result for a validation that threw or timed out. When that
  // send fails too, the room never gets a terminal result, so nothing else
  // will clear the tool's spinner: the local failed state at least restores
  // the Retry affordance in this tab.
  private async sendFailedValidationResult(
    roomId: string,
    messageTool: MessageTool,
    error: Error,
  ) {
    try {
      await this.matrixService.sendToolResultEvent({
        roomId,
        invokedToolFromEventId:
          this.getCurrentEventIdForCommandRequest(roomId, messageTool.id) ??
          messageTool.eventId,
        toolCallId: messageTool.id!,
        status: 'failed',
        failureReason: error.message,
        context: await this.operatorModeStateService.getSummaryForAIBot(),
      });
    } catch (sendError) {
      console.error(
        'could not send failed tool result event to the room',
        sendError,
      );
      if (messageTool.id) {
        this.matrixService.failedToolState.set(messageTool.id, error);
      }
    }
  }

  // The validation timeout. Tests that deliberately hold a validation raise
  // it, so the hold does not use up the time the rest of the validation has.
  validateTimeoutMs = VALIDATE_TIMEOUT_MS;

  // The step timeline of each in-flight validation, by tool call id.
  private validationSteps = new Map<string, ValidationStep[]>();

  // Validations still running, including ones the drain stopped waiting for
  // when they timed out. The drain's test waiter ends with the drain, so
  // `settled()` does not wait for a timed-out validation; a test that needs
  // its end waits for this to reach zero.
  private runningValidations = 0;

  get validationsInFlight(): number {
    return this.runningValidations;
  }

  private async trackValidation<T>(validation: Promise<T>): Promise<T> {
    this.runningValidations++;
    try {
      return await validation;
    } finally {
      this.runningValidations--;
    }
  }

  private logSlowValidation(command: MessageTool, steps: ValidationStep[]) {
    let step = steps.at(-1)?.step;
    let moduleImports = this.loaderService.loader.inFlightModuleImports;
    let queryLoads = this.store.queryLoadsInFlight();
    console.warn(
      `Tool "${command.name}" (${command.id}) is still validating after ${VALIDATE_WATCHDOG_MS}ms, at step: ${
        step ?? 'before the first load'
      }. Tool still resolving: ${command.isResolving}. Validations in flight: ${
        this.runningValidations
      }. Loader imports in flight: ${JSON.stringify(
        moduleImports,
      )}. Store query loads in flight: ${JSON.stringify(queryLoads)}`,
    );
  }

  async validate(
    command: MessageTool,
    steps: ValidationStep[] = [],
  ): Promise<ValidationVerdict> {
    let markStep = (step: string) =>
      steps.push({ step, at: performance.now() });
    let error: string | undefined;
    // ai-bot ran this one itself (e.g. readRealmFile): the host has no command
    // class to resolve, and never runs it, so there is nothing to validate.
    if (command.executedBy === AI_BOT_EXECUTOR) {
      return { valid: false };
    }
    if (!command.name) {
      console.warn(
        `Command with id ${command.id} has no name, skipping validation`,
      );
      return { valid: false };
    }

    if (command.argumentsError) {
      error = `The arguments of this "${command.name}" call were not valid JSON (${command.argumentsError}), so the call was not run. Send the call again with complete, valid JSON arguments.`;
    } else if (command.name === 'patchCardInstance') {
      // special case for patchCardInstance command
      return { valid: true };
    }

    // The message's tool list is complete as soon as its event is applied, but
    // each tool's command is resolved separately (it loads the declaring
    // skill), so wait for the resolution of the request's current name here —
    // inside validation's own timeout. A name that resolved to no command is
    // tried again: the skill declaring it may have loaded since.
    if (!error && command.name !== CHECK_CORRECTNESS_COMMAND_NAME) {
      markStep(`resolve tool ${command.name}`);
      try {
        await command.resolve({ retryUnresolved: true });
      } catch (e) {
        error = `The tool for this "${command.name}" call could not be prepared (${
          e instanceof Error ? e.message : String(e)
        }), so the call was not run.`;
      }
    }

    let toolCodeRef = command.codeRef;
    let toolInstance: GenericCommand | undefined;

    if (error) {
      // Already invalid; there is no tool to resolve.
    } else if (command.name === CHECK_CORRECTNESS_COMMAND_NAME) {
      toolInstance = new CheckCorrectnessTool(this.toolContext);
    } else if (!toolCodeRef) {
      error = `No command for the name "${command.name}" was found`;
    } else {
      markStep(`load tool module ${toolCodeRef.module}`);
      let ToolConstructor = (await getClass(
        toolCodeRef,
        this.loaderService.loader,
      )) as { new (context: ToolContext): Command<any, any> };
      if (!ToolConstructor) {
        error = `No command for the name "${command.name}" was found`;
      } else {
        toolInstance = new ToolConstructor(this.toolContext);
      }
    }

    if (toolInstance && !error) {
      let loader = (
        getOwner(this.toolContext)!.lookup(
          'service:loader-service',
        ) as LoaderService
      ).loader;
      markStep('load basic field mappings');
      let mappings = await basicMappings(loader);
      markStep('build input JSON schema');
      // `description` is the UI label only (see TOOL_CALL_DESCRIPTION_SCHEMA),
      // so it is not required here even though the tool definition given to
      // the model lists it as required.
      let jsonSchema = {
        type: 'object',
        properties: {
          description: TOOL_CALL_DESCRIPTION_SCHEMA,
          ...(await toolInstance.getInputJsonSchema(
            this.matrixService.cardAPI,
            mappings,
          )),
        },
        required: ['attributes'],
        additionalProperties: false,
      };
      const ajv = new Ajv();
      let valid = ajv.validate(jsonSchema, command.arguments);
      if (!valid) {
        error = `Command "${command.name}" validation failed: ${describeValidationErrors(
          ajv,
          jsonSchema,
          command.arguments,
        )}`;
        // A model sometimes sends an input field beside `attributes` instead
        // of inside it, an object argument as its JSON text, or a number as a
        // string. Run the call if repairing those makes it valid.
        // Convert first so `attributes` sent as JSON text is an object to
        // nest into, then convert again for the fields just nested.
        let parsed = coerceToSchema(command.arguments, jsonSchema);
        let nested = nestStrayAttributes(parsed.value, jsonSchema);
        let coerced = coerceToSchema(nested.value, jsonSchema);
        if (
          (parsed.changed || nested.changed || coerced.changed) &&
          ajv.validate(jsonSchema, coerced.value)
        ) {
          command.setCoercedArguments(coerced.value);
          error = undefined;
        }
      }
    }
    if (error) {
      return { valid: false, reason: error };
    }

    return { valid: true };
  }

  // Builds the tool's input card from the call's arguments. The input is
  // undefined when the tool takes no input.
  private async instantiateToolInput(
    command: GenericCommand,
    attributes: Record<string, any> | undefined,
    relationships: Record<string, any> | undefined,
  ): Promise<CardDef | undefined> {
    let InputType = await command.getInputType();
    if (!InputType) {
      return undefined;
    }
    let data = {
      type: 'card' as const,
      attributes: attributes ?? {},
      relationships: relationships ?? {},
    };
    let adoptsFrom = identifyCard(InputType);
    if (adoptsFrom) {
      return await this.store.addWithoutPersisting({
        data: { ...data, meta: { adoptsFrom } },
      });
    }
    // An input class that is not exported from its module has no code ref, so
    // the call's arguments are deserialized into an instance of the class
    // itself. The document names the class's nearest identifiable ancestor,
    // which keeps it a well-formed card document; the instance's own class
    // decides how its fields deserialize.
    let ancestor = Reflect.getPrototypeOf(InputType) as typeof CardDef | null;
    let ancestorRef = undefined;
    while (ancestor && !(ancestorRef = identifyCard(ancestor))) {
      ancestor = Reflect.getPrototypeOf(ancestor) as typeof CardDef | null;
    }
    if (!ancestorRef) {
      throw new Error(
        `${command.constructor.name} has an input type that cannot be identified`,
      );
    }
    return await this.store.addWithoutPersistingFromSerialized(
      new InputType(),
      { data: { ...data, meta: { adoptsFrom: ancestorRef } } },
    );
  }

  // A tool call's linked inputs arrive as bare links, and a link to a card the
  // store doesn't hold yet reads as `undefined` while it loads. Reading each
  // linked field that has an unloaded slot starts its load, and the tool runs
  // once those loads finish. Only the input's own links are waited for: a
  // linked card's links, and its query fields, load as they would for any
  // card.
  //
  // A link to a card that does not exist, or a required link the call left
  // out, is the model's to fix and ends the call as `invalid`. A link that
  // failed to load for another reason, or did not finish loading in time,
  // ends it as `failed`. Every bad slot is named in one message.
  private async settleLinkedInputs(
    command: GenericCommand,
    input: CardDef,
    relationships: Record<string, any> | undefined,
  ) {
    let api = this.matrixService.cardAPI;
    let fields: Record<string, CardAPI.Field | undefined> = api.getFields(
      input,
      { includeComputeds: false },
    );
    // A query-backed field is skipped: reading its membership starts a search.
    let isDeclaredLink = (name: string) => {
      let field = fields[name];
      return (
        (field?.fieldType === 'linksTo' ||
          field?.fieldType === 'linksToMany') &&
        !field.queryDefinition
      );
    };
    // Relationship keys name the field, or a slot or nested path inside it
    // (`skills.0`, `cardInfo.theme`); only top-level link fields are settled.
    let required = command.requireInputFields.filter(isDeclaredLink);
    let names = [
      ...new Set([
        ...Object.keys(relationships ?? {})
          .map((key) => key.split('.')[0])
          .filter(isDeclaredLink),
        ...required,
      ]),
    ];
    let slotsOf = (name: string) =>
      api.getRelationshipMembershipState(input, name).membership ?? [];

    let loading = names.filter((name) =>
      slotsOf(name).some((slot) => slot.kind === 'not-loaded'),
    );
    for (let name of loading) {
      void (input as unknown as Record<string, unknown>)[name];
    }
    let deadline = Date.now() + LINKED_INPUT_SETTLE_MS;
    let stillLoading = () =>
      loading.filter(
        (name) => api.getRelationshipMembershipState(input, name).isLoading,
      );
    while (stillLoading().length > 0) {
      if (this.isDestroying || this.isDestroyed) {
        return;
      }
      if (Date.now() > deadline) {
        throw new Error(
          `Linked inputs did not finish loading within ${LINKED_INPUT_SETTLE_MS}ms: ${stillLoading().join(', ')}`,
        );
      }
      await delay(10);
    }

    let invalid: string[] = [];
    let failed: string[] = [];
    for (let name of names) {
      let slots = slotsOf(name);
      if (
        required.includes(name) &&
        slots.every((slot) => slot.kind === 'not-set')
      ) {
        invalid.push(
          `Missing ${name}: it is required, so pass the card's id in relationships.${name}`,
        );
        continue;
      }
      for (let slot of slots) {
        if (slot.kind === 'present' || slot.kind === 'not-set') {
          continue;
        }
        let reference =
          api.resolveInstanceURL(input, slot.reference)?.href ?? slot.reference;
        let detail =
          slot.kind === 'not-loaded'
            ? slot.kind
            : `${slot.kind}: ${[slot.errorDoc?.status, slot.errorDoc?.message]
                .filter(Boolean)
                .join(' ')}`;
        let message = `Could not load ${name} "${reference}" (${detail})`;
        (slot.kind === 'not-found' ? invalid : failed).push(message);
      }
    }
    if (invalid.length > 0) {
      throw new ToolInputError([...invalid, ...failed].join('\n'));
    }
    if (failed.length > 0) {
      throw new Error(failed.join('\n'));
    }
  }

  isPerformingAcceptAllForRoom(roomId: string): boolean {
    return this.acceptingAllRoomIds.has(roomId);
  }
}

type PatchPayload = { attributes: { cardId: string; patch: PatchData } };

function hasPatchData(payload: any): payload is PatchPayload {
  return (
    payload.attributes?.cardId &&
    (payload.attributes?.patch?.attributes ||
      payload.attributes?.patch?.relationships)
  );
}

declare module '@ember/service' {
  interface Registry {
    'tool-service': ToolService;
  }
}
