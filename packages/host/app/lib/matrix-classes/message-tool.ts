import { getOwner, setOwner } from '@ember/owner';
import type Owner from '@ember/owner';
import { service } from '@ember/service';

import { waitForPromise } from '@ember/test-waiters';
import { isTesting } from '@embroider/macros';

import { cached, tracked } from '@glimmer/tracking';

import {
  isCardInstance,
  type LooseSingleCardDocument,
  type ResolvedCodeRef,
} from '@cardstack/runtime-common';
import type { ApprovalVerdict } from '@cardstack/runtime-common/ai/approval-reaction';
import {
  AI_BOT_EXECUTOR,
  type ToolRequest,
} from '@cardstack/runtime-common/commands';

import type MatrixService from '@cardstack/host/services/matrix-service';
import type StoreService from '@cardstack/host/services/store';
import type ToolService from '@cardstack/host/services/tool-service';

import type { ClickReason } from '../host-base-tool';

import type { Message } from './message';
import type { CardDef } from '@cardstack/base/card-api';
import type { SerializedFile } from '@cardstack/base/file-api';

const SLOW_RESULT_CARD_LOAD_MS = 500;

// A tool class's per-call click rule (HostBaseTool.neverAutoExecutesFor).
export type NeverAutoExecutesFor = (
  attributes: Record<string, unknown> | undefined,
) => boolean;

// Why a call waits for the user's click (HostBaseTool.clickReasonsFor).
export type ClickReasonsFor = (
  attributes: Record<string, unknown> | undefined,
) => ClickReason[];

// 'approved' is the user's approval of a call ai-bot holds for approval; the
// call is then running (see `status`) until ai-bot's result lands.
type ToolCallStatus =
  | 'applied'
  | 'ready'
  | 'applying'
  | 'invalid'
  | 'failed'
  | 'canceled'
  | 'approved';

// 'read-file-for-ai-assistant_a831' -> 'Read file for ai assistant',
// 'patchCardInstance' -> 'Patch card instance'. Tool names are a kebab or
// camelCase slug, usually with a four-character hex hash suffix (see
// buildCommandFunctionNameFromResolvedRef).
export function labelFromToolName(name: string | undefined) {
  if (!name) {
    return undefined;
  }
  let words = name
    .replace(/_[0-9a-f]{4}$/i, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((word) => word.toLowerCase());
  if (words.length === 0) {
    return undefined;
  }
  let label = words.join(' ');
  return label.charAt(0).toUpperCase() + label.slice(1);
}

// What the host resolves a request's tool name to: the command class it runs
// and how it is presented and gated. Resolving it awaits network loads (the
// declaring skill, the command module), so a MessageTool exists — with its
// request, arguments and result status — before its resolution does.
export interface ToolResolution {
  codeRef: ResolvedCodeRef | undefined;
  requiresApproval: boolean;
  actionVerb: string;
  // The tool class declares that it must always wait for the user's click,
  // whatever the room's mode (see HostBaseTool.neverAutoExecutes).
  neverAutoExecutes: boolean;
  // The same, for one call's input (see HostBaseTool.neverAutoExecutesFor).
  neverAutoExecutesFor?: NeverAutoExecutesFor;
  // Why a call waits for the click (see HostBaseTool.clickReasonsFor).
  clickReasonsFor?: ClickReasonsFor;
}

export type ToolResolver = (
  toolRequest: Partial<ToolRequest>,
) => Promise<ToolResolution>;

export default class MessageTool {
  @tracked toolRequest: Partial<ToolRequest>;
  @tracked toolCallStatus?: ToolCallStatus;
  // A held call's answer given as a reaction on its message (see
  // runtime-common/ai/approval-reaction.ts): who gave it, and which way.
  // The first one wins; ai-bot then posts the call's real result.
  @tracked approvalAnswer?: { verdict: ApprovalVerdict; name: string };
  @tracked toolResultFileDef?: SerializedFile;
  // origin_server_ts of the event whose chunk last wrote toolRequest, so
  // builder passes finishing out of order can't regress it to stale data.
  toolRequestEventTs = 0;
  // origin_server_ts of the call's result event, once there is one: with
  // toolRequestEventTs it says how long the call took
  @tracked toolResultEventTs: number | undefined;
  // The reader's click ran the call (the result says it resumes the
  // assistant): its time is mostly the wait for that click.
  @tracked ranOnReadersClick = false;

  // Seconds from the request's last chunk to its result. A call that waited
  // on the reader (an approval, a pick) measures the wait, so it has none.
  get durationSeconds(): number | undefined {
    if (
      !this.toolResultEventTs ||
      !this.toolRequestEventTs ||
      this.ranOnReadersClick ||
      this.awaitsApproval ||
      this.clickReasons.length > 0
    ) {
      return undefined;
    }
    let seconds = (this.toolResultEventTs - this.toolRequestEventTs) / 1000;
    return seconds >= 0 && seconds < 3600 ? seconds : undefined;
  }

  constructor(
    public message: Message,
    toolRequest: Partial<ToolRequest>,
    codeRef: ResolvedCodeRef | undefined,
    public eventId: string,
    requiresApproval: boolean,
    actionVerb: string,
    toolCallStatus: ToolCallStatus,
    toolResultFileDef: SerializedFile | undefined,
    owner: Owner,
    public failureReason?: string | undefined,
    {
      neverAutoExecutes = false,
      neverAutoExecutesFor,
      clickReasonsFor,
      resolver,
    }: Partial<
      Pick<
        ToolResolution,
        'neverAutoExecutes' | 'neverAutoExecutesFor' | 'clickReasonsFor'
      >
    > & {
      // Resolves the tool from its name. Without one, the values given here
      // are the tool's fixed resolution (a call ai-bot runs has nothing to
      // resolve).
      resolver?: ToolResolver;
    } = {},
  ) {
    setOwner(this, owner);

    this.toolRequest = toolRequest;
    this.toolCallStatus = toolCallStatus;
    this.toolResultFileDef = toolResultFileDef;
    this.#fixedResolution = {
      codeRef,
      requiresApproval,
      actionVerb,
      neverAutoExecutes,
      neverAutoExecutesFor,
      clickReasonsFor,
    };
    this.#resolver = resolver;
    if (resolver) {
      this.resolve().catch(() => {
        // Recorded on `settled`; the tool drain retries when it validates.
      });
    }
  }

  #fixedResolution: ToolResolution;
  #resolver: ToolResolver | undefined;
  // The latest started resolution. Only it may settle: a request renamed
  // mid-resolve must not take the resolution of its old name.
  #inFlight:
    | { name: string | undefined; promise: Promise<ToolResolution> }
    | undefined;
  @tracked private settled:
    | { name: string | undefined; value?: ToolResolution; error?: Error }
    | undefined;

  // Resolves the tool for the request's current name, reusing a resolution
  // already made or in flight for that name. A failed one is tried again, so a
  // load that failed transiently (a realm briefly unreachable) recovers. With
  // `retryUnresolved`, a name that resolved to no command is tried again too:
  // the skill declaring it may have loaded since.
  resolve({
    retryUnresolved,
  }: { retryUnresolved?: boolean } = {}): Promise<ToolResolution> {
    let resolver = this.#resolver;
    if (!resolver) {
      return Promise.resolve(this.#fixedResolution);
    }
    let name = this.name;
    let inFlight = this.#inFlight;
    if (inFlight && inFlight.name === name) {
      return inFlight.promise;
    }
    let settled = this.settled;
    if (
      settled &&
      settled.name === name &&
      settled.value &&
      !(retryUnresolved && !settled.value.codeRef)
    ) {
      return Promise.resolve(settled.value);
    }
    let promise = waitForPromise(resolver(this.toolRequest));
    let started = { name, promise };
    this.#inFlight = started;
    promise.then(
      (value) => {
        if (this.#inFlight === started) {
          this.#inFlight = undefined;
          this.settled = { name, value };
        }
      },
      (error) => {
        if (this.#inFlight === started) {
          this.#inFlight = undefined;
          this.settled = {
            name,
            error: error instanceof Error ? error : new Error(String(error)),
          };
        }
      },
    );
    return promise;
  }

  // Whether the tool for the request's current name is still being resolved.
  // Until it is, codeRef / requiresApproval / actionVerb / neverAutoExecutes
  // read their defaults, so nothing may decide how to run or present the call.
  get isResolving(): boolean {
    if (!this.#resolver) {
      return false;
    }
    let settled = this.settled;
    return !settled || settled.name !== this.name;
  }

  private get resolution(): ToolResolution | undefined {
    if (!this.#resolver) {
      return this.#fixedResolution;
    }
    let settled = this.settled;
    return settled && settled.name === this.name ? settled.value : undefined;
  }

  get codeRef(): ResolvedCodeRef | undefined {
    return this.resolution?.codeRef;
  }

  get requiresApproval(): boolean {
    return this.resolution?.requiresApproval ?? true;
  }

  get actionVerb(): string {
    return this.resolution?.actionVerb ?? 'Apply';
  }

  @service declare toolService: ToolService;
  @service declare matrixService: MatrixService;
  @service declare store: StoreService;

  get id() {
    return this.toolRequest.id;
  }

  get name() {
    return this.toolRequest.name;
  }

  // The actor that already executed this tool call (e.g. 'ai-bot' for
  // readRealmFile). When set, the host records it in the timeline but never runs it.
  get executedBy() {
    return this.toolRequest.executedBy;
  }

  // Whether this call must wait for the user's click, whatever the room's
  // mode. Read from the current arguments, so it is right once they finish
  // streaming. False while the tool is still resolving; nothing runs a call
  // automatically until it has resolved (the tool drain validates first).
  get neverAutoExecutes(): boolean {
    let resolution = this.resolution;
    if (resolution?.neverAutoExecutes) {
      return true;
    }
    if (resolution?.neverAutoExecutesFor?.(this.#callAttributes) !== true) {
      return false;
    }
    // the reader allowed every one of these calls for this session
    let reasons = this.clickReasons;
    let tools = getOwner(this)?.lookup('service:tool-service') as
      | { isAlwaysAllowed?: (roomId: string, call: string) => boolean }
      | undefined;
    return !(
      reasons.length > 0 &&
      reasons.every((reason) =>
        tools?.isAlwaysAllowed?.(this.message.roomId, reason.call),
      )
    );
  }

  // Why this call waits for the user's click, read from the current
  // arguments like `neverAutoExecutes`. Empty for a call that needs no click.
  // Cached, as a tool may scan a long input to find them.
  @cached
  get clickReasons(): ClickReason[] {
    return this.resolution?.clickReasonsFor?.(this.#callAttributes) ?? [];
  }

  // The call's input attributes as the click rules read them.
  get #callAttributes(): Record<string, unknown> | undefined {
    let attributes = this.arguments?.attributes;
    return attributes && typeof attributes === 'object'
      ? (attributes as Record<string, unknown>)
      : undefined;
  }

  get argumentsError() {
    return this.toolRequest.argumentsError;
  }

  get argumentsText() {
    return this.toolRequest.argumentsText;
  }

  // ai-bot fulfilled this tool call itself (e.g. readRealmFile), so the host
  // shows only a status indicator for it — never an Apply button.
  get isBotExecuted() {
    return this.executedBy === AI_BOT_EXECUTOR;
  }

  // Set by validation when it had to repair the arguments to make the call
  // valid. Tracked, since the run and the approval panel both use these, and
  // the panel may have rendered from the arguments before the repair.
  @tracked private coercedArguments: ToolRequest['arguments'] | undefined;
  setCoercedArguments(args: unknown) {
    this.coercedArguments = args as ToolRequest['arguments'];
  }

  // Every host tool takes its input under `attributes`. A model can lose that
  // nesting and send the fields at the top level; nest them again rather than
  // fail the call on its shape, since the call is otherwise the one the model
  // meant. Memoized on the request's arguments so each read returns the same
  // object.
  get arguments() {
    if (this.coercedArguments) {
      return this.coercedArguments;
    }
    let raw = this.toolRequest.arguments;
    if (raw !== this.#rawArguments) {
      this.#rawArguments = raw;
      this.#arguments = nestTopLevelAttributes(raw);
    }
    return this.#arguments;
  }
  #rawArguments: ToolRequest['arguments'] | undefined;
  #arguments: ToolRequest['arguments'] | undefined;

  get description() {
    // The model does not always send the `description` label (it is optional
    // for validation). Fall back to attributes.description, then, once the
    // message has finished streaming, to a readable form of the tool name, so
    // the pill never renders empty for a call that ran. While the message is
    // still streaming a request arrives with its name first and its arguments
    // later; returning undefined then keeps the pill's own "preparing"
    // placeholder until the model's sentence lands.
    return (
      this.arguments?.description ||
      this.arguments?.attributes?.description ||
      (this.message.isStreamingFinished
        ? labelFromToolName(this.name)
        : undefined)
    );
  }

  // ai-bot runs this call itself, but only once the user approves it (the
  // bot tool marked it `approvalRequired`). Until an answer lands the call
  // shows the full request with Approve / Decline rather than a status
  // indicator.
  get awaitsApproval() {
    return (
      this.isBotExecuted &&
      this.toolRequest.approvalRequired === true &&
      this.toolCallStatus === 'applying' &&
      !this.approvalAnswer &&
      !this.toolService.answeredApprovalIds.has(this.id!)
    );
  }

  get status(): Exclude<ToolCallStatus, 'approved'> | undefined {
    if (this.toolService.currentlyExecutingToolRequestIds.has(this.id!)) {
      return 'applying';
    }
    if (this.awaitsApproval) {
      return 'ready';
    }
    let status = this.toolCallStatus;
    return status === 'approved' ? 'applying' : status;
  }

  async commandResultCardDoc() {
    if (!this.toolResultFileDef) {
      return undefined;
    }
    let roomResource = this.matrixService.roomResources.get(
      this.message.roomId,
    );
    if (!roomResource) {
      return undefined;
    }
    try {
      if (!this.toolResultFileDef) {
        return undefined;
      }
      let cardDoc = await this.matrixService.downloadCardFileDef(
        this.toolResultFileDef,
      );
      return cardDoc;
    } catch (e) {
      // the command result card fragments might not be loaded yet. The
      // download is retried only when the tool's result file changes, so
      // until then the result card stays hidden and this warning is the only
      // trace of why.
      console.warn(
        `Unable to download the result card for tool call ${this.toolRequest.id} (${this.toolResultFileDef?.url}):`,
        e,
      );
      return undefined;
    }
  }

  // The result doc stored in the room is a snapshot of the card as it was when
  // the tool ran. When that card lives in a realm (the doc carries its id), the
  // snapshot must never be installed in the store under that id: the store
  // holds one instance per id, so adding the snapshot would replace the live
  // instance everywhere it is rendered, and its autosave would then write the
  // stale state back over the newer file. Render the live instance instead,
  // and fall back to an id-less ephemeral copy only when the live card can no
  // longer be loaded (for example, it was deleted since). `isRealmCard` says
  // whether the result names a realm card, which stays true for that copy.
  async getCommandResultCard(): Promise<
    { card: CardDef; isRealmCard: boolean } | undefined
  > {
    let startedAt = performance.now();
    let cardDoc = await this.commandResultCardDoc();
    if (!cardDoc) {
      return undefined;
    }
    let downloadMs = performance.now() - startedAt;
    let id = cardDoc.data.id;
    if (id) {
      let live = await this.store.get(id);
      if (isCardInstance(live)) {
        this.logSlowResultCardLoad(startedAt, downloadMs, true);
        return { card: live, isRealmCard: true };
      }
    }
    let { id: _id, ...resource } = cardDoc.data;
    let ephemeralDoc: LooseSingleCardDocument = { ...cardDoc, data: resource };
    let card = (await this.store.addWithoutPersisting(ephemeralDoc)) as CardDef;
    this.logSlowResultCardLoad(startedAt, downloadMs, false);
    return { card, isRealmCard: !!id };
  }

  // A test waits on the result card, so a slow load is what turns into a
  // timeout. Only a slow load is logged, split into the room-file download
  // and the card load after it, so the line that explains a timeout is not
  // buried under every fast load in the suite.
  private logSlowResultCardLoad(
    startedAt: number,
    downloadMs: number,
    isLiveCard: boolean,
  ) {
    let totalMs = performance.now() - startedAt;
    if (!isTesting() || totalMs < SLOW_RESULT_CARD_LOAD_MS) {
      return;
    }
    console.log(
      `[tool-result-card] slow result card load for tool call ${this.toolRequest.id}: ${Math.round(totalMs)}ms (download ${Math.round(downloadMs)}ms, card load ${Math.round(totalMs - downloadMs)}ms, live card: ${isLiveCard})`,
    );
  }
}

const TOP_LEVEL_TOOL_ARGUMENT_KEYS = new Set([
  'attributes',
  'relationships',
  'description',
]);

export function nestTopLevelAttributes(
  args: ToolRequest['arguments'] | undefined,
): ToolRequest['arguments'] | undefined {
  if (
    !args ||
    typeof args !== 'object' ||
    Array.isArray(args) ||
    'attributes' in args
  ) {
    return args;
  }
  let attributes: Record<string, unknown> = {};
  let rest: Record<string, unknown> = {};
  for (let [key, value] of Object.entries(args)) {
    if (TOP_LEVEL_TOOL_ARGUMENT_KEYS.has(key)) {
      rest[key] = value;
    } else {
      attributes[key] = value;
    }
  }
  if (Object.keys(attributes).length === 0) {
    return args;
  }
  return { ...rest, attributes };
}
