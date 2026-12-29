import { registerDestructor } from '@ember/destroyable';
import { getOwner } from '@ember/owner';
import { service } from '@ember/service';
import { buildWaiter } from '@ember/test-waiters';
import { isTesting } from '@embroider/macros';
import { tracked, cached } from '@glimmer/tracking';

import { restartableTask, timeout } from 'ember-concurrency';
import { Resource } from 'ember-modify-based-class-resource';

import { difference } from 'lodash-es';

import { TrackedMap } from 'tracked-built-ins';

import {
  isCardInstance,
  logger,
  rri,
  stringifyErrorForLog,
  type LooseSingleCardDocument,
} from '@cardstack/runtime-common';

import { approvalReaction } from '@cardstack/runtime-common/ai/approval-reaction';
import {
  readStopState,
  type StopState,
} from '@cardstack/runtime-common/ai/stop';
import type { ToolRequest } from '@cardstack/runtime-common/commands';
import {
  APP_BOXEL_TOOL_RESULT_EVENT_TYPE,
  LEGACY_APP_BOXEL_COMMAND_RESULT_EVENT_TYPE,
  getToolRequests,
  isToolResultRelType,
  APP_BOXEL_COMPACTION_EVENT_TYPE,
  APP_BOXEL_DEBUG_MESSAGE_EVENT_TYPE,
  APP_BOXEL_MESSAGE_MSGTYPE,
  APP_BOXEL_REALM_SERVER_EVENT_MSGTYPE,
  APP_BOXEL_REASONING_CONTENT_KEY,
  APP_BOXEL_TOOL_REQUESTS_KEY,
  APP_BOXEL_ACTIVE_LLM,
  APP_BOXEL_LLM_MODE,
  DEFAULT_FALLBACK_MODEL_ID,
  type AppBoxelResponseStreamContent,
  type LLMMode,
} from '@cardstack/runtime-common/matrix-constants';

import {
  RoomMember,
  type RoomMemberInterface,
} from '../lib/matrix-classes/member';

import MessageBuilder from '../lib/matrix-classes/message-builder';
import { decodeWireData } from '../lib/matrix-classes/room';
import { usedLLMsFromEvents } from '../lib/pickable-models';

import {
  getSkillSourceTools,
  isMarkdownSkillId,
  loadSkillSource,
  peekSkillSource,
} from '../lib/skill-tools';

import type { Message, MessageCompaction } from '../lib/matrix-classes/message';

import type Room from '../lib/matrix-classes/room';

import type MatrixService from '../services/matrix-service';
import type OperatorModeStateService from '../services/operator-mode-state-service';
import type RealmService from '../services/realm';
import type StoreService from '../services/store';
import type ToolService from '../services/tool-service';
import type { SerializedFile } from '@cardstack/base/file-api';
import type {
  MatrixEvent as DiscreteMatrixEvent,
  RoomCreateEvent,
  RoomNameEvent,
  InviteEvent,
  JoinEvent,
  LeaveEvent,
  CardMessageContent,
  CardMessageEvent,
  DebugMessageEvent,
  MessageEvent,
  ToolResultEvent,
  RealmServerEvent,
} from '@cardstack/base/matrix-event';
import type { Skill } from '@cardstack/base/skill';
import type { TaskInstance } from 'ember-concurrency';
import type { IRoomEvent } from 'matrix-js-sdk';

// Statuses of a send that failed: the server never got it, so nothing it
// holds answers it. It goes after every confirmed item, where its Retry
// shows; above a later reply, it would block the composer with nothing on
// screen to say why.
const FAILED_SEND_STATUSES: ReadonlySet<string> = new Set([
  'not_sent',
  'cancelled',
]);

// Statuses of an event the server hasn't confirmed: one this client is still
// sending, whose origin_server_ts is this client's clock, not the server's,
// and one that failed to send.
const UNCONFIRMED_EVENT_STATUSES: ReadonlySet<string> = new Set([
  'encrypting',
  'queued',
  'sending',
  'sent',
  ...FAILED_SEND_STATUSES,
]);

// Statuses of a message the transcript shows as still sending. 'sent' is not
// one: the server has the message, and the UI shows it as delivered.
const PENDING_MESSAGE_STATUSES: ReadonlySet<string> = new Set([
  'queued',
  'sending',
]);

export function isPendingMessage(message: Pick<Message, 'status'>): boolean {
  return message.status != null && PENDING_MESSAGE_STATUSES.has(message.status);
}

function isUnconfirmedMessage(message: Pick<Message, 'status'>): boolean {
  return (
    isPendingMessage(message) ||
    (message.status != null && FAILED_SEND_STATUSES.has(message.status))
  );
}

// Sorts items the server hasn't confirmed after every confirmed item, in the
// order they were sent, and confirmed items by time.
function inFlightLast<T>(
  isInFlight: (item: T) => boolean,
  time: (item: T) => number,
): (a: T, b: T) => number {
  return (a, b) => {
    let aInFlight = isInFlight(a);
    let bInFlight = isInFlight(b);
    if (aInFlight !== bInFlight) {
      return aInFlight ? 1 : -1;
    }
    if (aInFlight) {
      return 0;
    }
    return time(a) - time(b);
  };
}

interface CompactionEvent {
  type: typeof APP_BOXEL_COMPACTION_EVENT_TYPE;
  sender: string;
  content?: {
    status?: MessageCompaction['status'];
    responseEventId?: string;
    summary?: unknown;
  };
}

export type RoomSkill = {
  cardId: string;
  realmURL: string | undefined;
  fileDef: SerializedFile;
  isActive: boolean;
};

// A room setting the server has stored. `olderEventIds` are the state events
// known to come before it: while sync shows one of them, the setting is still on
// its way. Any other event is this one or, normally, a newer one.
interface SavedSetting<T> {
  value: T;
  olderEventIds: ReadonlySet<string | undefined>;
}

// How long an Ask/Act switch the server accepted holds back messages while it
// waits for sync to deliver the event.
const LLM_MODE_SYNC_TIMEOUT_MS = 10_000;

const responseStreamLog = logger('matrix:response-stream');

// ember-concurrency carries no test-waiter integration, so a room's processing
// pass (loading its skills and folding its events into messages and tool
// results) would be invisible to `settled()`. Each pass holds this waiter and
// releases it in a `finally`, which also runs when a newer pass restarts it.
const roomProcessingWaiter = buildWaiter('room-resource:processing');

interface Args {
  named: {
    roomId: string | undefined;
    // Reactivity hook only — RoomResource never reads this. Returning whatever
    // tracked deps the caller wants the resource to invalidate on (e.g. events
    // alone, or [events, hasRoomState]) is sufficient. See CS-6987.
    deps: unknown;
  };
}

export class RoomResource extends Resource<Args> {
  #skillIds = new Set<string>();
  #hasRegisteredDestructor = false;
  #responseStreamPreviewDisposer: (() => void) | undefined;
  // Highest to-device preview `sequence` applied per streaming message
  // (keyed by parentEventId). Previews carry full accumulated state, so an
  // out-of-order or duplicate delivery is simply dropped rather than regressing
  // the message to older content. Pruned when a message finalizes (see
  // hydrateResponseStreamPreview) and cleared in teardown().
  #lastPreviewSequence = new Map<string, number>();
  private _messageCache: TrackedMap<string, Message> = new TrackedMap();
  private _nameEventsCache: TrackedMap<string, RoomNameEvent> =
    new TrackedMap();
  @tracked private _createEvent: RoomCreateEvent | undefined;
  private _memberCache: TrackedMap<string, RoomMember> = new TrackedMap();
  private _isDisplayingViewCodeMap: TrackedMap<string, boolean> =
    new TrackedMap();
  @tracked matrixRoom: Room | undefined;
  @tracked processing: TaskInstance<void> | undefined;
  @tracked roomId: string | undefined;

  // To avoid delay, instead of using `roomResource.activeLLM`, we use a tracked property
  // that updates immediately after the user selects the LLM.
  @tracked private llmBeingActivated: string | undefined;
  @tracked private llmModeBeingActivated: LLMMode | undefined;
  // A model write may still change the room, so `activeLLM` can be out of date.
  private hasUnconfirmedLLMWrite = false;
  @tracked private failedLLM: string | undefined;
  // Saved on the server, but sync may not have delivered the event yet.
  @tracked private savedLLM: SavedSetting<string> | undefined;
  @tracked private savedLLMMode: SavedSetting<LLMMode> | undefined;
  @tracked private failedLLMMode:
    | { mode: LLMMode; isRoomModeKnown: boolean }
    | undefined;
  @service declare private matrixService: MatrixService;
  @service declare private operatorModeStateService: OperatorModeStateService;
  @service declare private toolService: ToolService;
  @service declare private store: StoreService;
  @service declare private realm: RealmService;

  modify(_positional: never[], named: Args['named']) {
    if (!named.roomId) {
      return;
    }
    this.roomId = named.roomId;
    this.processing = this.processRoomTask.perform(named.roomId);
    if (!this.#hasRegisteredDestructor) {
      this.#hasRegisteredDestructor = true;
      this.#responseStreamPreviewDisposer =
        this.matrixService.onResponseStreamPreview((payload) =>
          this.hydrateResponseStreamPreview(payload),
        );
      registerDestructor(this, () => this.teardown());
    }
  }

  teardown() {
    this.processRoomTask.cancelAll();
    this.activateLLMTask.cancelAll();
    this.activateLLMModeTask.cancelAll();
    this.#responseStreamPreviewDisposer?.();
    this.#responseStreamPreviewDisposer = undefined;
    this.#lastPreviewSequence.clear();
    for (let id of this.#skillIds ?? []) {
      this.store.dropReference(id);
    }
    this.#skillIds.clear();
    this._messageCache.clear();
    this._nameEventsCache.clear();
    this._memberCache.clear();
    this._isDisplayingViewCodeMap.clear();
    this._createEvent = undefined;
    this.matrixRoom = undefined;
    this.processing = undefined;
    this.roomId = undefined;
    this.llmBeingActivated = undefined;
    this.llmModeBeingActivated = undefined;
    this.savedLLM = undefined;
    this.savedLLMMode = undefined;
  }

  get isProcessing() {
    return this.processRoomTask.isRunning;
  }

  processingLastStartedAt = 0;

  // `modify` restarts `processRoomTask` on every timeline/room-state
  // invalidation. A restart storm — processing whose own effects re-invalidate
  // the deps thunk — keeps the runloop occupied so `settled()` never resolves,
  // hanging any awaited test helper with no console output at all. Track the
  // restart rate (testing only) so a silent test hang can be attributed to (or
  // cleared of) a processing loop from CI output alone.
  private processingRestartWindowStartedAt = 0;
  private processingRestartsInWindow = 0;

  private notePerformForRestartTrace(roomId: string) {
    if (!isTesting()) {
      return;
    }
    let now = Date.now();
    if (now - this.processingRestartWindowStartedAt > 1_000) {
      if (this.processingRestartsInWindow > 20) {
        console.log(
          `[room-processing-trace] processRoomTask restarted ${this.processingRestartsInWindow} times in the last second for room ${roomId}`,
        );
      }
      this.processingRestartWindowStartedAt = now;
      this.processingRestartsInWindow = 0;
    }
    this.processingRestartsInWindow++;
  }

  private processRoomTask = restartableTask(async (roomId: string) => {
    this.notePerformForRestartTrace(roomId);
    this.processingLastStartedAt = Date.now();
    let waiterToken = roomProcessingWaiter.beginAsync();
    try {
      this.matrixRoom = roomId
        ? await this.matrixService.getRoomData(roomId)
        : undefined; //look at the note in the EventSendingContext interface for why this is awaited
      if (!this.matrixRoom) {
        return;
      }
      let memberIds = this.matrixRoom.memberIds;
      // If the AI bot is not in the room, don't process the events
      if (!memberIds || !memberIds.includes(this.matrixService.aiBotUserId)) {
        return;
      }
      try {
        await this.loadSkills(this.matrixRoom.skillsConfig.enabledSkillCards);
      } catch (e) {
        console.warn(`Failed to load skills: ${e}`);
      }

      let index = this._messageCache.size;
      // This is brought up to this level so if the
      // load task is rerun we can stop processing
      for (let event of this.events) {
        // Not a member of the matrix-event union, so handled before the
        // switch narrows on it.
        if ((event.type as string) === APP_BOXEL_COMPACTION_EVENT_TYPE) {
          this.updateMessageCompaction(event as unknown as CompactionEvent);
          continue;
        }
        if ((event.type as string) === 'm.reaction') {
          this.updateMessageApproval(roomId, event);
          continue;
        }
        switch (event.type) {
          case 'm.room.member':
            await this.loadRoomMemberEvent(roomId, event);
            break;
          case 'm.room.message':
            if (this.isRealmServerEvent(event)) {
              break;
            } else {
              this.loadRoomMessage({
                roomId,
                event,
                index,
              });
            }
            break;
          case APP_BOXEL_DEBUG_MESSAGE_EVENT_TYPE:
            this.loadRoomMessage({ roomId, event, index });
            break;
          case APP_BOXEL_TOOL_RESULT_EVENT_TYPE:
          case LEGACY_APP_BOXEL_COMMAND_RESULT_EVENT_TYPE:
            this.updateMessageCommandResult({ roomId, event, index });
            break;
          case 'm.room.create':
            await this.loadRoomCreateEvent(event);
            break;
          case 'm.room.name':
            await this.loadRoomNameEvent(event);
            break;
        }
        this.matrixService.cacheContentHashIfNeeded(event);
      }
    } catch (e) {
      throw new Error(`Error loading room ${e}`, { cause: e });
    } finally {
      roomProcessingWaiter.endAsync(waiterToken);
    }
  });

  // note that the arrays below recreated as they are recomputed and hence
  // different when the values change. downstream components that consume these
  // messages directly as args are unnecessarily re-created since they are
  // triple equals different when the values change. components should consume
  // something stable like this resource and not these ever changing arrays
  @cached
  get messages() {
    if (this.roomId == undefined) {
      return [];
    }
    // A message the server hasn't confirmed, still sending or failed, comes
    // after every message it has, as in `events`: until its server copy
    // arrives its time is provisional, and a confirmed message can arrive
    // with a later one.
    return [...this._messageCache.values()]
      .filter((m) => m.roomId === this.roomId)
      .filter((m) => !m.continuationOf)
      .sort(
        inFlightLast<Message>(isUnconfirmedMessage, (m) => m.created.getTime()),
      );
  }

  /**
   * The message an event belongs to, which for an answer long enough to have
   * been split across continuation events is the head of that chain — the one
   * `messages` exposes, and the only one whose `body` is the whole answer. A
   * caller holding a raw event id cannot use `messages.find` for this: the
   * continuations are filtered out of that list, so every id but the first
   * looks like an event with no message.
   */
  messageForEventId(eventId: string): Message | undefined {
    let message = this._messageCache.get(eventId);
    if (!message) {
      return undefined;
    }
    let seen = new Set<string>();
    while (message?.continuationOf && !seen.has(message.continuationOf)) {
      seen.add(message.continuationOf);
      let parent = this._messageCache.get(message.continuationOf);
      if (!parent) {
        // The head has not arrived yet. Returning nothing lets the caller wait
        // for a later event in the chain rather than act on a partial answer.
        return undefined;
      }
      message = parent;
    }
    return message;
  }

  /**
   * Whether the user has stopped the assistant's loop, and which answers that
   * stop hit (see `readStopState`). Read from the room's events rather than
   * kept per tab, so every client and every reload agrees. The rule reads
   * `events`, which puts a stop still being sent after every confirmed event:
   * a stop's local echo carries this client's clock, which can disagree with
   * the server's.
   */
  @cached
  get stopState(): StopState<DiscreteMatrixEvent> {
    return readStopState(this.events, this.matrixService.aiBotUserId);
  }

  /**
   * Whether the answer carrying this event is stopped now: Stop is not
   * offered for it, and its results start no new turn. A click that asks for
   * one of its calls to go ahead lifts this.
   */
  isStopped(eventId: string): boolean {
    return this.stopState.stoppedMessageIds.has(eventId);
  }

  /**
   * Whether a stop ever hit the answer carrying this event. Its tools that
   * never got a result must not start on their own, however the loop was
   * resumed since.
   */
  wasEverStopped(eventId: string): boolean {
    return this.stopState.everStoppedMessageIds.has(eventId);
  }

  @cached
  get members() {
    if (this.roomId == undefined) {
      return [];
    }
    return (
      Array.from(this._memberCache.values()).filter(
        (m) => m.roomId === this.roomId,
      ) ?? []
    );
  }

  @cached
  get invitedMembers() {
    if (this.roomId == undefined) {
      return [];
    }
    return this.members.filter(
      (m) => m.membership === 'invite' && m.roomId === this.roomId,
    );
  }

  @cached
  get joinedMembers() {
    if (this.roomId == undefined) {
      return [];
    }
    return this.members.filter(
      (m) => m.membership === 'join' && m.roomId === this.roomId,
    );
  }

  get indexOfLastNonDebugMessage() {
    // We want to find the last message that is not a debug message
    for (let i = this.messages.length - 1; i >= 0; i--) {
      if (this.messages[i].isDebugMessage !== true) {
        return i;
      }
    }
    return -1;
  }

  // The room's events as the Matrix room holds them: the order they arrived
  // in, which puts events loaded from history after newer ones.
  private get rawEvents() {
    return this.matrixRoom?.events ?? [];
  }

  // The room's events in timeline order: by origin_server_ts, except that an
  // event the server hasn't confirmed, still sending or failed, comes after
  // every event it has. It is newer than all of them, whatever this client's
  // clock says. A copy, so the room's own list keeps its order.
  @cached
  get events(): DiscreteMatrixEvent[] {
    return [...this.rawEvents].sort(
      inFlightLast(
        (event) =>
          event.status != null && UNCONFIRMED_EVENT_STATUSES.has(event.status),
        (event) => event.origin_server_ts,
      ),
    );
  }

  async waitForNextEvent() {
    return this.matrixRoom?.waitForNextEvent();
  }

  private get allSkillFileDefs(): SerializedFile[] {
    let skillConfig = this.matrixRoom?.skillsConfig;
    if (
      !skillConfig ||
      !skillConfig.enabledSkillCards ||
      !skillConfig.disabledSkillCards
    ) {
      return [];
    }

    const enabledSkillCards = skillConfig.enabledSkillCards || [];
    const disabledSkillCards = skillConfig.disabledSkillCards || [];
    const uniqueCardsMap = new Map();

    for (const card of enabledSkillCards) {
      uniqueCardsMap.set(card.sourceUrl, card);
    }

    for (const card of disabledSkillCards) {
      if (!uniqueCardsMap.has(card.sourceUrl)) {
        uniqueCardsMap.set(card.sourceUrl, card);
      }
    }

    return Array.from(uniqueCardsMap.values());
  }

  get skills(): RoomSkill[] {
    let result: RoomSkill[] = [];

    for (let skillCard of this.allSkillFileDefs) {
      result.push({
        cardId: skillCard.sourceUrl,
        realmURL: this.realm.realmOf(rri(skillCard.sourceUrl)),
        fileDef: skillCard,
        isActive:
          this.matrixRoom?.skillsConfig.enabledSkillCards
            .map((enabledCard) => enabledCard.sourceUrl)
            .includes(skillCard.sourceUrl) ?? false,
      });
    }
    return result;
  }

  get tools() {
    // Usable tools are all tools on *active* skills, whether the skill is
    // a Skill card or a skill-bearing markdown file.
    let commands = [];
    for (let skill of this.skills) {
      if (!skill.isActive) {
        continue;
      }
      let skillSource = peekSkillSource(this.store, skill.cardId);
      if (skillSource) {
        commands.push(...getSkillSourceTools(skillSource));
      }
    }
    return commands;
  }

  @cached
  get created() {
    if (this._createEvent) {
      let d = new Date(this._createEvent.origin_server_ts);
      if (!isNaN(d.getTime())) {
        return d;
      }
    }
    // there is a race condition in the matrix SDK where newly created
    // rooms don't immediately have a created date
    return new Date();
  }

  get name() {
    return this.matrixRoom?.name;
  }

  @cached
  get lastActiveTimestamp() {
    let eventsWithTime = this.events.filter((t) => t.origin_server_ts);
    let maybeLastActive =
      eventsWithTime[eventsWithTime.length - 1]?.origin_server_ts;
    return maybeLastActive ?? this.created.getTime();
  }

  get activeLLM(): string {
    return (
      this.llmBeingActivated ??
      this.undelivered(APP_BOXEL_ACTIVE_LLM, this.savedLLM) ??
      this.resolveActiveLLMKey() ??
      this.defaultLLM
    );
  }

  // `before` is the state event sync had delivered when the save started, and
  // `eventId` the saved event, unknown when its response never came.
  private savedSetting<T>(
    value: T,
    before: string | undefined,
    eventId?: string,
  ): SavedSetting<T> {
    let ids = this.matrixRoom?.savedStateEventIds ?? [];
    let olderEventIds = new Set([
      before,
      ...(eventId ? ids.slice(0, ids.lastIndexOf(eventId)) : ids),
    ]);
    // The server answers a save that changes nothing with the event it has.
    if (eventId) {
      olderEventIds.delete(eventId);
    }
    return { value, olderEventIds };
  }

  // The saved value, until sync delivers its event or a newer one.
  private undelivered<T>(
    eventType: string,
    saved: SavedSetting<T> | undefined,
  ) {
    return saved?.olderEventIds.has(this.matrixRoom?.stateEventId(eventType))
      ? saved.value
      : undefined;
  }

  get activeInputModalities(): string[] | undefined {
    return this.matrixRoom?.activeInputModalities;
  }

  private resolveActiveLLMKey(): string | undefined {
    let eventContent = this.matrixRoom?.activeLLMEventContent;
    if (!eventContent?.model) {
      return undefined;
    }
    let systemCard = this.matrixService.systemCard;
    if (systemCard?.modelConfigurations) {
      let match = systemCard.modelConfigurations.find(
        (config) =>
          config.modelId === eventContent.model &&
          (config.reasoningEffort ?? undefined) ===
            (eventContent.reasoningEffort ?? undefined),
      );
      if (match?.id) {
        return match.id;
      }
      // Fall back to first config with matching modelId
      let fallbackMatch = systemCard.modelConfigurations.find(
        (config) => config.modelId === eventContent.model,
      );
      if (fallbackMatch?.id) {
        return fallbackMatch.id;
      }
    }
    return eventContent.model;
  }

  private get defaultLLM(): string {
    let systemCard = this.matrixService.systemCard;
    return (
      systemCard?.defaultModelConfiguration?.id ??
      systemCard?.modelConfigurations?.[0]?.id ??
      DEFAULT_FALLBACK_MODEL_ID
    );
  }

  @cached
  get usedLLMs(): string[] {
    return usedLLMsFromEvents(this.events);
  }

  // A save that failed here can still land later, and then there is no error.
  get llmSwitchError(): string | undefined {
    let errors: string[] = [];
    if (this.failedLLM && this.failedLLM !== this.activeLLM) {
      errors.push("Couldn't switch models. Try again.");
    }
    if (this.failedLLMMode && this.failedLLMMode.mode !== this.activeLLMMode) {
      let [wanted, other] =
        this.failedLLMMode.mode === 'ask' ? ['Ask', 'Act'] : ['Act', 'Ask'];
      errors.push(
        this.failedLLMMode.isRoomModeKnown
          ? `Couldn't switch to ${wanted}. This chat is still in ${other}. Try again.`
          : `Couldn't confirm the switch to ${wanted}. This chat may be in Act. Try again.`,
      );
    }
    return errors.join(' ') || undefined;
  }

  clearLLMSwitchError() {
    this.failedLLM = undefined;
    this.failedLLMMode = undefined;
  }

  activateLLMTask = restartableTask(async (key: string) => {
    this.failedLLM = undefined;
    // The key is one of the picker's options, which come from the card that is
    // active now. The key and the model's configuration both resolve against
    // this card: a card that loads while this runs may not have the key, or
    // may configure the same model differently.
    let systemCard = this.matrixService.systemCard;
    await this.processing;
    if (!this.hasUnconfirmedLLMWrite && this.activeLLM === key) {
      return;
    }
    this.llmBeingActivated = key;
    try {
      if (!this.matrixRoom) {
        throw new Error('matrixRoom is required to activate LLM');
      }

      // Resolve the key to a modelId and config properties
      let modelId = key;
      let config:
        | {
            toolsSupported?: boolean;
            reasoningEffort?: string;
            inputModalities?: string[];
          }
        | undefined;

      if (systemCard?.modelConfigurations) {
        let modelConfig = systemCard.modelConfigurations.find(
          (c) => c.id === key,
        );
        if (modelConfig?.modelId) {
          modelId = modelConfig.modelId;
          config = {
            toolsSupported: modelConfig.toolsSupported,
            reasoningEffort: modelConfig.reasoningEffort,
            inputModalities: modelConfig.inputModalities,
          };
        }
      }

      this.hasUnconfirmedLLMWrite = true;
      let before = this.matrixRoom.stateEventId(APP_BOXEL_ACTIVE_LLM);
      let eventId = await this.matrixService.sendActiveLLMEvent(
        this.matrixRoom.roomId,
        modelId,
        config,
        { systemCard },
      );
      this.savedLLM = this.savedSetting(key, before, eventId);
      this.hasUnconfirmedLLMWrite = false;
    } catch (e) {
      // A message waiting behind this save still goes out, on the model the
      // room is on: the picker shows that model again, and a failed setting
      // must not hold back or lose what the user wrote.
      console.error(`Failed to switch models: ${stringifyErrorForLog(e)}`);
      this.failedLLM = key;
    } finally {
      this.llmBeingActivated = undefined;
    }
  });

  get activeLLMMode(): LLMMode {
    return this.llmModeBeingActivated ?? this.roomLLMMode;
  }

  // The room's mode, leaving out a switch that is still being saved.
  private get roomLLMMode(): LLMMode {
    return (
      this.undelivered(APP_BOXEL_LLM_MODE, this.savedLLMMode) ??
      this.matrixRoom?.activeLLMMode ??
      'ask'
    );
  }

  @cached
  get llmModeEvents(): DiscreteMatrixEvent[] {
    return this.events.filter((event) => event.type === APP_BOXEL_LLM_MODE);
  }

  /**
   * Get the LLM mode that was active when a given message was created.
   *
   * Matrix `origin_server_ts` has millisecond resolution, so a message and a
   * mode transition can share a timestamp; a bare timestamp comparison cannot
   * tell whether such a transition happened just before or just after the
   * message. `events` is a stable sort on `origin_server_ts`, so for
   * equal timestamps it preserves room (insertion) order. Walking it up to the
   * message and tracking the last mode transition seen yields the mode in
   * effect when the message arrived, regardless of same-millisecond ties.
   */
  getActiveLLMModeForMessage(messageEventId: string): LLMMode {
    let activeMode: LLMMode = 'ask';
    let foundMessage = false;
    for (let event of this.events) {
      if (event.event_id === messageEventId) {
        foundMessage = true;
        break;
      }
      if (event.type === APP_BOXEL_LLM_MODE) {
        activeMode = (event as any).content?.mode ?? 'ask';
      }
    }
    // If the message isn't in the timeline yet, don't infer 'act' from later
    // transitions — fall back to 'ask' so a patch is never auto-applied on
    // incomplete data.
    if (!foundMessage) {
      return 'ask';
    }
    return activeMode;
  }

  get isActivatingLLMMode() {
    return this.activateLLMModeTask.isRunning;
  }

  get isSendingMessage() {
    return Boolean(this.matrixRoom?.messageSendsInFlight);
  }

  // Resolves once no Ask/Act switch is pending, to false when the one that was
  // failed: a message that waited for it must not be sent. Not for a task to
  // await `activateLLMModeTask.last` itself, since cancelling that task would
  // cancel the switch too.
  async llmModeSwitchSettled(): Promise<boolean> {
    return (
      !this.isActivatingLLMMode || Boolean(await this.activateLLMModeTask.last)
    );
  }

  // Resolves to whether the room is in `mode`. No message may be submitted
  // while this runs: the toggle already shows `mode`, and if the save fails, a
  // message meant for Ask would run in Act, where tools don't wait for approval.
  activateLLMModeTask = restartableTask(async (mode: LLMMode) => {
    this.failedLLMMode = undefined;
    this.llmModeBeingActivated = mode;
    try {
      await this.processing;
      if (this.roomLLMMode === mode) {
        return true;
      }
      let roomId = this.roomId!;
      let before = this.matrixRoom?.stateEventId(APP_BOXEL_LLM_MODE);
      let eventId: string | undefined;
      try {
        eventId = await this.matrixService.sendLLMModeEvent(roomId, mode);
      } catch (e) {
        console.error(
          `Failed to switch to ${mode}: ${stringifyErrorForLog(e)}`,
        );
        // The server may have stored the mode even so.
        let roomMode = await this.readLLMMode(roomId);
        if (roomMode !== mode) {
          this.failedLLMMode = { mode, isRoomModeKnown: Boolean(roomMode) };
          return false;
        }
      }
      let saved = this.savedSetting(mode, before, eventId);
      this.savedLLMMode = saved;
      // The server already has the mode, so a message sent after this limit
      // still runs in it, and `savedLLMMode` keeps the toggle on it. An event
      // from another device doesn't end the wait, since it may be the older one.
      // When ours still hasn't come by the limit, sync skipped it for a newer one.
      let deadline = Date.now() + LLM_MODE_SYNC_TIMEOUT_MS;
      while (
        !this.isLLMModeDelivered(saved, eventId) &&
        Date.now() < deadline
      ) {
        await timeout(50);
      }
      return this.roomLLMMode === mode;
    } finally {
      this.llmModeBeingActivated = undefined;
    }
  });

  private isLLMModeDelivered(
    saved: SavedSetting<LLMMode>,
    eventId: string | undefined,
  ) {
    let current = this.matrixRoom?.stateEventId(APP_BOXEL_LLM_MODE);
    if (saved.olderEventIds.has(current)) {
      return false;
    }
    return eventId
      ? current === eventId ||
          // A newer event can replace ours within one sync.
          Boolean(this.matrixRoom?.events.some((e) => e.event_id === eventId))
      : this.matrixRoom?.activeLLMMode === saved.value;
  }

  // The mode the server has for the room, or undefined when it can't be read.
  private async readLLMMode(roomId: string): Promise<LLMMode | undefined> {
    try {
      let content = await this.matrixService.getStateEventSafe(
        roomId,
        APP_BOXEL_LLM_MODE,
      );
      return content?.mode === 'act' ? 'act' : 'ask';
    } catch (e) {
      console.error(`Failed to read the mode: ${stringifyErrorForLog(e)}`);
      return undefined;
    }
  }

  private async loadRoomMemberEvent(
    roomId: string,
    event: InviteEvent | JoinEvent | LeaveEvent,
  ) {
    let userId = event.state_key;
    let roomMemberArgs = {
      userId,
      displayName: event.content.displayname,
      membership: event.content.membership,
      membershipDateTime: new Date(event.origin_server_ts ?? Date.now()),
      membershipInitiator: event.sender,
    };
    this.upsertRoomMember({
      roomId,
      ...roomMemberArgs,
    });
  }

  private isRealmServerEvent(
    event: MessageEvent | CardMessageEvent | RealmServerEvent,
  ): event is RealmServerEvent {
    return event.content.msgtype === APP_BOXEL_REALM_SERVER_EVENT_MSGTYPE;
  }

  private async loadSkill(doc: LooseSingleCardDocument) {
    let cardId = doc.data.id;
    if (!cardId) {
      throw new Error(
        `SKill card document has no id, this should not happen: ${JSON.stringify(doc, null, 2)}`,
      );
    }
    let skillCard = await this.store.get(cardId);
    if (isCardInstance<Skill>(skillCard)) {
      return skillCard;
    } else {
      // A known reason for this is that the skill has been renamed
      return undefined;
    }
  }

  // Resolves the id of a skill the room has enabled, or `undefined` when the
  // skill no longer loads. An old room can point at a skill that has since
  // been deleted or renamed, so a skill that fails to load must not stop the
  // other skills in the room from loading.
  private async loadEnabledSkill(
    skillCardFileDef: SerializedFile,
  ): Promise<string | undefined> {
    try {
      if (isMarkdownSkillId(skillCardFileDef.sourceUrl)) {
        // A skill markdown file loads as a file-meta resource (not a card doc
        // downloaded from Matrix). Keep its instance in the store so the menu
        // pill renders and the room's usable commands resolve.
        let source = await loadSkillSource(
          this.store,
          skillCardFileDef.sourceUrl,
        );
        return source ? skillCardFileDef.sourceUrl : undefined;
      }
      let cardDoc =
        await this.matrixService.downloadCardFileDef(skillCardFileDef);
      let skill = await this.loadSkill(cardDoc);
      return skill?.id;
    } catch (e) {
      console.warn(
        `Failed to load skill ${skillCardFileDef.sourceUrl} for room ${this.roomId}: ${e}`,
      );
      return undefined;
    }
  }

  private async loadSkills(skillCardFileDefs: SerializedFile[]) {
    let skillIds: string[] = [];
    for (let skillCardFileDef of skillCardFileDefs) {
      let skillId = await this.loadEnabledSkill(skillCardFileDef);
      if (skillId) {
        skillIds.push(skillId);
      }
    }
    let oldReferences = [...(this.#skillIds ?? [])];
    let newReferences = [...(skillIds ?? [])];
    this.#skillIds = new Set(skillIds);
    let referencesToDrop = difference(oldReferences, newReferences);
    for (let id of referencesToDrop) {
      this.store.dropReference(id);
    }
    let referencesToAdd = difference(newReferences, oldReferences);
    for (let id of referencesToAdd) {
      this.store.addReference(
        id,
        isMarkdownSkillId(id) ? { type: 'file-meta' } : undefined,
      );
    }
  }

  private loadRoomMessage({
    roomId,
    event,
    index,
  }: {
    roomId: string;
    event: MessageEvent | CardMessageEvent | DebugMessageEvent;
    index: number;
  }) {
    let effectiveEventId = this.getEffectiveEventId(event);
    event = getAggregatedReplacement(event);

    let clientGeneratedId =
      'clientGeneratedId' in event.content
        ? event.content.clientGeneratedId
        : undefined;
    let message =
      this._messageCache.get(effectiveEventId) ??
      (clientGeneratedId
        ? this._messageCache.get(clientGeneratedId)
        : undefined);
    // Usage can arrive on an edit sent after the finishing one (the provider
    // reports it on a trailing chunk). The finished-guard below skips such
    // edits — it exists to stop stale previews from un-finishing a message —
    // so apply the late counts directly.
    if (message?.isStreamingOfEventFinished) {
      let usage = (event.content as CardMessageContent).data?.usage;
      if (usage && !message.usage) {
        message.setUsage(usage);
      }
    }
    if (!message?.isStreamingOfEventFinished) {
      let author = this.upsertRoomMember({
        roomId,
        userId: event.sender,
      });
      let messageBuilder = new MessageBuilder(event, getOwner(this)!, {
        roomId,
        effectiveEventId,
        author,
        index,
        events: this.events,
        skills: this.skills,
      });

      if (!message) {
        message = messageBuilder.buildMessage();
        this._messageCache.set(
          message.clientGeneratedId ?? effectiveEventId,
          message as any,
        );
      } else {
        messageBuilder.updateMessage(message);
      }
    }

    if (message.continuationOf) {
      let continuedFromMessage = this._messageCache.get(message.continuationOf);
      if (continuedFromMessage) {
        continuedFromMessage.continuedInMessage = message;
      }
    }
  }

  // Hydrate an in-flight `app.boxel.response-stream` to-device preview (ai-bot
  // in AI_BOT_STREAMING_MODE=to-device) into the same Message the final room
  // edit will eventually reconcile. Shaping the preview as the CardMessage edit
  // it mirrors lets us reuse MessageBuilder.updateMessage — including its tool
  // request chunk merging — and its `setUpdated(new Date())` resets the
  // streaming stall timeout so long responses don't trip the fallback.
  //
  // The gate (roomId / staleness / duplicate) and the apply both run
  // synchronously, so previews apply in sequence order and none can apply
  // after the final room edit finalized the message. updateMessage never
  // awaits: a tool's command is resolved on the MessageTool itself.
  private hydrateResponseStreamPreview(payload: AppBoxelResponseStreamContent) {
    if (!payload || payload.roomId !== this.roomId) {
      return;
    }
    let message = this._messageCache.get(payload.parentEventId);
    // Either the thinking placeholder this preview belongs to hasn't loaded
    // yet, or the turn already landed its final consolidated room edit. In both
    // cases the room-event path is authoritative and reconciles the true state,
    // so there is nothing for an ephemeral preview to add.
    if (!message || message.isStreamingOfEventFinished) {
      // Once the message is finalized its tracking entries are dead — prune
      // them opportunistically so a long-lived room doesn't accumulate one per
      // AI turn (teardown() is the backstop).
      if (message?.isStreamingOfEventFinished) {
        this.#lastPreviewSequence.delete(payload.parentEventId);
      }
      return;
    }
    let lastSequence =
      this.#lastPreviewSequence.get(payload.parentEventId) ?? -1;
    if (payload.sequence <= lastSequence) {
      return;
    }
    this.#lastPreviewSequence.set(payload.parentEventId, payload.sequence);
    this.applyResponseStreamPreview(message, payload);
  }

  private applyResponseStreamPreview(
    message: Message,
    payload: AppBoxelResponseStreamContent,
  ) {
    try {
      let author = this.upsertRoomMember({
        roomId: payload.roomId,
        userId: this.matrixService.aiBotUserId,
      });
      // origin_server_ts is pinned to the message's creation time so a preview
      // never advances past — and thus never suppresses (see
      // MessageBuilder.applyToolRequestChunk) — the real, later final room edit.
      //
      // A preview intentionally owns only body / reasoning / toolRequests. The
      // other fields updateMessage writes (attachedCards/Files, continuationOf,
      // hasContinuation, status, reloadBillingData) are reset to empty/false on
      // every apply because the synthetic event doesn't carry them; that's
      // benign for a streaming response — the final room edit restores the truth
      // — but a placeholder that legitimately carried any of those would have it
      // wiped until finalization.
      let syntheticEvent = {
        type: 'm.room.message',
        event_id: payload.parentEventId,
        room_id: payload.roomId,
        sender: this.matrixService.aiBotUserId,
        origin_server_ts: message.created.getTime(),
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          body: payload.body,
          [APP_BOXEL_REASONING_CONTENT_KEY]: payload.reasoning,
          [APP_BOXEL_TOOL_REQUESTS_KEY]: payload.toolRequests,
          isStreamingFinished: false,
        },
      } as unknown as CardMessageEvent;

      let messageBuilder = new MessageBuilder(syntheticEvent, getOwner(this)!, {
        roomId: payload.roomId,
        effectiveEventId: payload.parentEventId,
        author,
        index: message.index ?? 0,
        events: this.events,
        skills: this.skills,
      });
      messageBuilder.updateMessage(message);
    } catch (err) {
      // A dropped preview is harmless — the final room edit reconciles the true
      // state — so swallow (mirroring ai-bot's best-effort sendToDevicePreview)
      // rather than surface an exception from this to-device event handler.
      responseStreamLog.debug(
        `dropped response-stream preview (seq ${payload.sequence}) for ${payload.parentEventId}`,
        err,
      );
    }
  }

  private updateMessageCommandResult({
    roomId,
    event,
    index,
  }: {
    roomId: string;
    event: ToolResultEvent;
    index: number;
  }) {
    // Locate the owning bot message by commandRequestId. The commandResult's
    // m.relates_to.event_id points at the latest m.replace edit, but a reload
    // strips those edits and loads only the original event, so matching on
    // event_id finds nothing and the status flip is lost. commandRequestId is
    // the globally-unique LLM tool-call id, stable across edits and present on
    // every one, so it resolves the same bot message on both the live and
    // reload paths.
    let messageEventWithCommand = this.events.find(
      (e: any) =>
        e.type === 'm.room.message' &&
        getToolRequests(e.content)?.some(
          (cr: any) => cr.id === event.content.commandRequestId,
        ),
    ) as CardMessageEvent | undefined;
    if (!messageEventWithCommand) {
      return;
    }
    // _messageCache is keyed by the bot message's effective/parent event_id —
    // getEffectiveEventId resolves an m.replace event back to its parent, so
    // when an m.replace Y of original X arrives loadRoomMessage keys the cache
    // by X. Derive the cache key from the bot-message event we just located
    // (messageEventWithCommand): for the m.replace event Y, getEffectiveEventId
    // returns parent X — which is what the cache holds.
    let messageCacheKey = this.getEffectiveEventId(messageEventWithCommand);
    let message = this._messageCache.get(messageCacheKey);
    if (!message) {
      return;
    }

    let author = this.upsertRoomMember({
      roomId,
      userId: event.sender,
    });
    let messageBuilder = new MessageBuilder(
      messageEventWithCommand,
      getOwner(this)!,
      {
        roomId,
        effectiveEventId: messageCacheKey,
        author,
        index,
        events: this.events,
        skills: this.skills,
        toolResultEvent: event,
      },
    );
    messageBuilder.updateMessageCommandResult(message);
  }

  // A person's 👍 or 👎 on a bot message holding calls for approval answers
  // them (see runtime-common/ai/approval-reaction.ts). The first answer on a
  // message decides, and the bot never answers its own. A call that already
  // has a result keeps it: the host answers each call with its own result,
  // and its 👍 or 👎 follows the last one, so it speaks only for calls still
  // waiting.
  private updateMessageApproval(roomId: string, event: { sender?: string }) {
    let reaction = approvalReaction(
      event as Parameters<typeof approvalReaction>[0],
    );
    if (!reaction || reaction.sender === this.matrixService.aiBotUserId) {
      return;
    }
    let message = this._messageCache.get(reaction.targetEventId);
    let tools = (message?.tools ?? []).filter(
      (tool) => tool.toolRequest.approvalRequired === true,
    );
    if (tools.some((tool) => tool.approvalAnswer)) {
      return;
    }
    let held = tools.filter((tool) => tool.toolCallStatus === 'applying');
    if (!held.length) {
      return;
    }
    let member = this.upsertRoomMember({ roomId, userId: reaction.sender });
    for (let tool of held) {
      tool.approvalAnswer = {
        verdict: reaction.verdict,
        name: member.name ?? reaction.sender,
      };
    }
  }

  // ai-bot posts a compaction's progress as events that name the answer the
  // compaction delays; events are processed in order, so the latest wins.
  private updateMessageCompaction(event: CompactionEvent) {
    let { status, responseEventId, summary } = event.content ?? {};
    if (
      event.sender !== this.matrixService.aiBotUserId ||
      !responseEventId ||
      (status !== 'running' && status !== 'done' && status !== 'failed')
    ) {
      return;
    }
    let message = this._messageCache.get(responseEventId);
    if (message) {
      message.compaction = {
        status,
        summary: typeof summary === 'string' ? summary : undefined,
      };
    }
  }

  private getEffectiveEventId(
    event:
      | MessageEvent
      | CardMessageEvent
      | ToolResultEvent
      | DebugMessageEvent,
  ) {
    if (!('m.relates_to' in event.content)) {
      return event.event_id;
    }

    return event.content['m.relates_to']?.rel_type === 'm.replace' ||
      isToolResultRelType(event.content['m.relates_to']?.rel_type)
      ? event.content['m.relates_to'].event_id
      : event.event_id;
  }

  private async loadRoomNameEvent(event: RoomNameEvent) {
    if (!this._nameEventsCache.has(event.event_id)) {
      this._nameEventsCache.set(event.event_id, event);
    }
  }

  private async loadRoomCreateEvent(event: RoomCreateEvent) {
    this._createEvent = event;
  }

  private upsertRoomMember({
    roomId,
    userId,
    displayName,
    membership,
    membershipDateTime,
    membershipInitiator,
  }: RoomMemberInterface): RoomMember {
    let member: RoomMember | undefined;
    member = this._memberCache.get(userId);
    if (
      // Create new member if it doesn't exist or if provided data is more recent
      member?.membershipDateTime &&
      membershipDateTime &&
      member.membershipDateTime.getTime() > Number(membershipDateTime)
    ) {
      return member;
    }
    if (!member) {
      member = new RoomMember({ userId, roomId });
    }
    if (displayName) {
      member.displayName = displayName;
    }
    if (membership) {
      member.membership = membership;
    }
    if (membershipDateTime != null) {
      member.membershipDateTime = new Date(membershipDateTime);
    }
    if (membershipInitiator) {
      member.membershipInitiator = membershipInitiator;
    }

    this._memberCache.set(userId, member);
    return member;
  }

  public isDisplayingCode(toolRequest: ToolRequest) {
    return this._isDisplayingViewCodeMap.get(toolRequest.id) ?? false;
  }

  public toggleViewCode(toolRequest: ToolRequest) {
    this._isDisplayingViewCodeMap.set(
      toolRequest.id,
      !this.isDisplayingCode(toolRequest),
    );
  }
}

// Backfilled timelines exclude m.replace events (loadAllTimelineEvents
// filters them server-side), so an edited message's latest content arrives
// only as a server-side aggregation bundle under
// unsigned['m.relations']['m.replace']. Substitute the bundle's content for
// the event's own so the rest of the pipeline sees the edited message. The
// bundle comes straight off the wire, so its data is decoded here, after
// substitution — the same ordering constructHistory in
// runtime-common/ai/history.ts uses — which makes it impossible for the
// substituted event to carry an undecoded data, whatever the server nests.
// Everything read off `data` on rebuild depends on this: token usage, and
// context.agentId, which gates tool auto-run.
export function getAggregatedReplacement<T extends IRoomEvent>(event: T): T {
  let finalRawEvent;
  const originalEventId = event.event_id;
  let replacedRawEvent = event.unsigned?.['m.relations']?.['m.replace'];
  if (!event.content['m.relates_to']?.rel_type && replacedRawEvent) {
    finalRawEvent = replacedRawEvent;
    finalRawEvent.event_id = originalEventId;
    decodeWireData(finalRawEvent.content);
  } else {
    finalRawEvent = event;
  }
  return finalRawEvent;
}

export function getRoom(
  parent: object,
  roomId: () => string | undefined,
  deps: () => unknown, //TODO: This line of code is needed to get the room to react to new messages. This should be removed in CS-6987
) {
  return RoomResource.from(parent, () => ({
    named: {
      roomId: roomId(),
      deps: deps(),
    },
  }));
}
