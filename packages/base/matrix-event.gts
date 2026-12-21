import type { EventStatus, MatrixError } from 'matrix-js-sdk';
import type {
  AttributesSchema,
  ToolChoice,
} from '@cardstack/runtime-common/helpers/ai';
import type { CommandRequest } from '@cardstack/runtime-common/commands';
import type {
  APP_BOXEL_ACTIVE_LLM,
  APP_BOXEL_CODE_PATCH_CORRECTNESS_MSGTYPE,
  APP_BOXEL_TOOL_REQUESTS_KEY,
  LEGACY_APP_BOXEL_COMMAND_REQUESTS_KEY,
  ToolResultEventType,
  ToolResultRelType,
  ToolResultWithNoOutputMsgtype,
  ToolResultWithOutputMsgtype,
  APP_BOXEL_DEBUG_MESSAGE_EVENT_TYPE,
  APP_BOXEL_CONTINUATION_OF_CONTENT_KEY,
  APP_BOXEL_HAS_CONTINUATION_CONTENT_KEY,
  APP_BOXEL_MESSAGE_MSGTYPE,
  APP_BOXEL_ORIGINATING_DEVICE_ID_KEY,
  APP_BOXEL_REALM_EVENT_TYPE,
  APP_BOXEL_REALM_SERVER_EVENT_MSGTYPE,
  APP_BOXEL_REASONING_CONTENT_KEY,
  APP_BOXEL_ROOM_SKILLS_EVENT_TYPE,
  APP_BOXEL_STOP_GENERATING_EVENT_TYPE,
  CodeRef,
  APP_BOXEL_LLM_MODE,
} from '@cardstack/runtime-common';
import type {
  LLMMode,
  RealmResourceIdentifier,
  ResolvedCodeRef,
} from '@cardstack/runtime-common';
import type { SerializedFile } from './file-api';

interface BaseMatrixEvent {
  sender: string;
  origin_server_ts: number;
  event_id: string;
  room_id: string;
  unsigned: {
    age: number;
    prev_content?: any;
    prev_sender?: string;
  };
  status: EventStatus | null;
  error?: MatrixError;
}

interface RoomStateEvent extends BaseMatrixEvent {
  state_key: string;
  unsigned: {
    age: number;
    prev_content?: any;
    prev_sender?: string;
    replaces_state?: string;
  };
}

export interface RoomCreateEvent extends RoomStateEvent {
  type: 'm.room.create';
  content: {
    creator: string;
    room_version: string;
  };
}

interface RoomJoinRules extends RoomStateEvent {
  type: 'm.room.join_rules';
  content: {
    // TODO
  };
}

interface RoomPowerLevels extends RoomStateEvent {
  type: 'm.room.power_levels';
  content: {
    // TODO
  };
}

export interface RoomNameEvent extends RoomStateEvent {
  type: 'm.room.name';
  content: {
    name: string;
  };
}

interface RoomTopicEvent extends RoomStateEvent {
  type: 'm.room.topic';
  content: {
    topic: string;
  };
}

export interface InviteEvent extends RoomStateEvent {
  type: 'm.room.member';
  content: {
    membership: 'invite';
    displayname: string;
  };
}

export interface JoinEvent extends RoomStateEvent {
  type: 'm.room.member';
  content: {
    membership: 'join';
    displayname: string;
  };
}

export interface LeaveEvent extends RoomStateEvent {
  type: 'm.room.member';
  content: {
    membership: 'leave';
    displayname: string;
  };
}

export interface MessageEvent extends BaseMatrixEvent {
  type: 'm.room.message';
  content: {
    'm.relates_to'?: {
      rel_type: string;
      event_id: string;
    };
    msgtype: 'm.text';
    format: 'org.matrix.custom.html';
    body: string;
    isStreamingFinished: boolean;
    isCanceled?: boolean;
    errorMessage?: string;
  };
  unsigned: {
    age: number;
    transaction_id: string;
    prev_content?: any;
    prev_sender?: string;
  };
}

export interface CardMessageEvent extends BaseMatrixEvent {
  type: 'm.room.message';
  content: CardMessageContent;
  unsigned: {
    age: number;
    transaction_id: string;
    prev_content?: any;
    prev_sender?: string;
  };
}

export interface Tool {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: AttributesSchema;
  };
}

export interface DebugMessageEvent extends BaseMatrixEvent {
  type: typeof APP_BOXEL_DEBUG_MESSAGE_EVENT_TYPE;
  content: CardMessageContent;
  unsigned: {
    age: number;
    transaction_id: string;
    prev_content?: any;
    prev_sender?: string;
  };
}

// Synapse JSON does not support decimals, so we encode all arguments as stringified JSON
export type EncodedToolRequest = Omit<CommandRequest, 'arguments'> & {
  arguments: string;
};

export interface BoxelErrorForContext {
  message: string;
  stack?: string;
  sourceUrl?: string;
  // CS-10977: optional structured payload carried alongside the message/stack
  // so consumers (CopyButton, AI assistant, error context) can include the
  // captured browser console errors and prerender diagnostics that the
  // render runner attached to the error doc.
  additionalErrors?: Array<{
    message?: string;
    stack?: string;
    status?: number;
    title?: string;
  }> | null;
  diagnostics?: Record<string, unknown>;
}

// A realm's policy as the user can read it: the card the realm's config names,
// and the rules that card holds. Each rule grants operations on cards of its
// `targetType` and of the types that extend it; a grant with a `where` admits
// only when that BXL condition holds for the caller and the card. The realm
// decides each invocation itself, so this says what the policy offers, not
// what any one call will be allowed.
export interface RealmPolicyForContext {
  // Absent when the user can't read the realm's config card, which names it.
  card?: RealmResourceIdentifier;
  // Absent when the policy card can't be read, and when `tooLarge` is set.
  rules?: {
    targetType: ResolvedCodeRef;
    // `paths` are the path prefixes, as the policy writes them, under both
    // the grant's paths and its rule's: the grant admits only a target under
    // one of them. Absent when neither the grant nor its rule limits paths.
    grants: { operation: string; where?: string; paths?: string[] }[];
  }[];
  // Set in place of `rules` when they would take the context past what it may
  // carry: the context rides inline in every message and tool-result event
  // sent from the realm.
  tooLarge?: true;
}

export interface BoxelContext {
  agentId?: string;
  openCardIds?: RealmResourceIdentifier[];
  // The registered realm prefixes (`@cardstack/base/`), each mapped to the URL
  // its realm is served from. Identifiers elsewhere in the context are in
  // prefix form for a file in one of these realms.
  realmPrefixes?: Record<string, string>;
  realmUrl?: string;
  realmPermissions?: {
    canRead: boolean;
    canWrite: boolean;
  };
  // The policy of the realm at `realmUrl`, sent when the user can't write that
  // realm and the host knows it names one: its grants are what let the user
  // run operations there anyway. Absent when the realm names no policy, and
  // when the host can't tell whether it names one. A user whose
  // `realmPermissions` don't let them read the realm is refused its config
  // card, so for them it is sent without a `card`, and only where the realm
  // answered them its info, which it does for such a user only when a policy
  // judges them.
  realmPolicy?: RealmPolicyForContext;
  errorsDisplayed?: BoxelErrorForContext[];
  tools?: Tool[];
  toolChoice?: ToolChoice;
  submode?: string;
  workspaces?: {
    url: string;
    name: string;
    type: 'user-workspace' | 'catalog-workspace';
  }[];
  codeMode?: {
    currentFile?: string;
    moduleInspectorPanel?: string;
    previewPanelSelection?: {
      cardId: RealmResourceIdentifier;
      format: string;
    };
    selectedCodeRef?: CodeRef;
    inheritanceChain?: {
      codeRef: CodeRef;
      fields: string[];
    }[];
    selectionRange?: {
      startLine: number;
      startColumn: number;
      endLine: number;
      endColumn: number;
    };
    activeSpecId?: string;
  };
  debug?: boolean;
  // Set by the chat composer on a message the user typed. Messages the app
  // composes and posts as the user (an error report, a prompt a tool sends)
  // never carry it, so readers can tell what the user actually wrote.
  typedByUser?: boolean;
  requireToolCall?: boolean;
  functions?: Tool['function'][];
}

export interface CardMessageContent {
  'm.relates_to'?: {
    rel_type: string;
    event_id: string;
  };
  msgtype:
    | typeof APP_BOXEL_MESSAGE_MSGTYPE
    | typeof APP_BOXEL_CODE_PATCH_CORRECTNESS_MSGTYPE;
  format: 'org.matrix.custom.html';
  body: string;
  isStreamingFinished?: boolean;
  isCanceled?: boolean;
  [APP_BOXEL_HAS_CONTINUATION_CONTENT_KEY]?: boolean;
  [APP_BOXEL_CONTINUATION_OF_CONTENT_KEY]?: string; // event_id of the message we are continuing
  [APP_BOXEL_REASONING_CONTENT_KEY]?: string;
  [APP_BOXEL_ORIGINATING_DEVICE_ID_KEY]?: string;
  [APP_BOXEL_TOOL_REQUESTS_KEY]?: Partial<EncodedToolRequest>[];
  // Replay-only: messages written before the command → tool rename carry
  // their requests under this key. Read via `getToolRequests`; never write.
  [LEGACY_APP_BOXEL_COMMAND_REQUESTS_KEY]?: Partial<EncodedToolRequest>[];
  errorMessage?: string;
  // ID from the client and can be used by client
  // to verify whether the message is already sent or not.
  clientGeneratedId?: string;
  data: {
    // we retrieve the content on the server side by downloading the file
    attachedFiles?: (SerializedFile & { content?: string; error?: string })[];
    attachedCards?: (SerializedFile & { content?: string; error?: string })[];
    context?: BoxelContext;
    // What the provider billed for the turn that produced this message. Only
    // on the bot's own messages, and only once the model has reported it —
    // the counts arrive at the end of the stream, so they land on a late
    // edit, not on the event that started the message.
    usage?: TokenUsage;
  };
}

export interface TokenUsage {
  promptTokens?: number;
  completionTokens?: number;
  // How many of promptTokens were served from the provider's prompt cache
  // (billed at a fraction of the fresh-input price). Absent when the
  // provider reports no cache detail.
  cachedTokens?: number;
  // What the provider charged for the whole request, in USD. Absent when
  // the provider reports no inline cost.
  costUsd?: number;
  // Which upstream provider served the request (the router's routing
  // target). Prompt caches live per provider, so a surprising cache miss is
  // attributable when this changes between turns. Absent when unreported.
  provider?: string;
  // The router-side generation id for the request, for post-hoc lookup of
  // routing and cache detail. Absent when unreported.
  generationId?: string;
}

export interface SkillsConfigEvent extends RoomStateEvent {
  type: typeof APP_BOXEL_ROOM_SKILLS_EVENT_TYPE;
  content: {
    enabledSkillCards: SerializedFile[];
    disabledSkillCards: SerializedFile[];
    toolDefinitions?: SerializedFile[];
    // Replay-only: state written before the command → tool rename. Read via
    // `getToolDefinitions`; never write.
    commandDefinitions?: SerializedFile[];
  };
}

export interface ActiveLLMEvent extends RoomStateEvent {
  type: typeof APP_BOXEL_ACTIVE_LLM;
  content: {
    model: string;
    toolsSupported?: boolean;
    reasoningEffort?: string;
    inputModalities?: string[];
  };
}

export interface LLMModeEvent extends RoomStateEvent {
  type: typeof APP_BOXEL_LLM_MODE;
  content: {
    mode: LLMMode;
  };
}

export interface ToolResultEvent extends BaseMatrixEvent {
  type: ToolResultEventType;
  content: ToolResultWithOutputContent | ToolResultWithNoOutputContent;
  unsigned: {
    age: number;
    transaction_id: string;
    prev_content?: any;
    prev_sender?: string;
  };
}

export const BOT_TRIGGER_EVENT_TYPE = 'app.boxel.bot-trigger';

export interface BotTriggerContent {
  type: string;
  realm: string;
  input: unknown;
  userId: string;
}

export interface BotTriggerEvent extends BaseMatrixEvent {
  type: typeof BOT_TRIGGER_EVENT_TYPE;
  content: BotTriggerContent;
}

export interface ToolDefinitionSchema {
  codeRef: {
    module: string;
    name: string;
  };
  tool: Tool;
}

// 'approved' is not an outcome: the user approved a call ai-bot holds for
// approval (see ToolRequest.approvalRequired), and ai-bot answers it with the
// call's real result. 'canceled' is the outcome of a call that never ran
// because the user stopped the assistant first.
export type ToolResultStatus =
  | 'applied'
  | 'failed'
  | 'invalid'
  | 'approved'
  | 'canceled';

// One tool definition the bot discovered by reading a skill markdown file
// (readRealmFile): the entry from the skill's indexed frontmatter, tagged
// with the skill file it came from. Embedded on the read's result event so
// prompt assembly can offer the tool on later turns from room events alone
// (event-sourced, replay-correct), and so execution can verify a call
// against the declaring skill's indexed frontmatter via `sourceSkillUrl`.
export interface DiscoveredToolDefinition {
  // The skill markdown file the definition came from (the readRealmFile URL).
  sourceSkillUrl: string;
  codeRef?: { module?: string; name?: string };
  functionName?: string;
  requiresApproval?: boolean;
  // The ready-to-use LLM tool definition stamped on the skill's file-meta.
  definition: Tool;
}

export interface ToolResultWithOutputContent {
  'm.relates_to': {
    rel_type: ToolResultRelType;
    key: ToolResultStatus;
    event_id: string;
  };
  commandRequestId: string;
  // Present if status is 'failed' or 'invalid', or on an 'applied' result
  // where part of the work failed (e.g. a multi-file read that fetched only
  // some of its files, or a skill read whose declared tools lack usable
  // indexed definitions and so cannot be offered).
  failureReason?: string;
  // Present on a result of a call the user asked to go ahead (Run, Retry,
  // Accept All, Approve). It lifts a stop the user pressed, as a message from
  // them would (see runtime-common/ai/stop.ts). A decline or a result the
  // host sent on its own never carries it.
  resumesAssistant?: true;
  data: {
    // we retrieve the content on the server side by downloading the file
    card?: SerializedFile & { content?: string; error?: string };
    context?: BoxelContext;
    attachedFiles?: (SerializedFile & { content?: string; error?: string })[];
    attachedCards?: (SerializedFile & { content?: string; error?: string })[];
    // Tool definitions discovered by the read this result reports (present
    // only on readRealmFile results whose files carried usable definitions).
    // Timeline rendering ignores this key; prompt assembly's getTools reads
    // it.
    discoveredTools?: DiscoveredToolDefinition[];
  };
  msgtype: ToolResultWithOutputMsgtype;
}

export interface ToolResultWithNoOutputContent {
  'm.relates_to': {
    rel_type: ToolResultRelType;
    key: ToolResultStatus;
    event_id: string;
  };
  msgtype: ToolResultWithNoOutputMsgtype;
  commandRequestId: string;
  failureReason?: string; // only present if status is 'failed' or 'invalid'
  // See ToolResultWithOutputContent.resumesAssistant.
  resumesAssistant?: true;
  data: {
    context?: BoxelContext;
    attachedFiles?: (SerializedFile & { content?: string; error?: string })[];
    attachedCards?: (SerializedFile & { content?: string; error?: string })[];
  };
}

export interface RealmServerEvent extends BaseMatrixEvent {
  type: 'm.room.message';
  content: RealmServerEventContent;
}

export interface RealmServerEventContent {
  msgtype: typeof APP_BOXEL_REALM_SERVER_EVENT_MSGTYPE;
  body: string;
}

export interface RealmEvent extends BaseMatrixEvent {
  type: typeof APP_BOXEL_REALM_EVENT_TYPE;
  content: RealmEventContent;
}

export type RealmEventContent =
  | IndexRealmEventContent
  | PrerenderHtmlEventContent
  | UpdateRealmEventContent
  | JobEventContent
  | AutomationEventContent;

export type IndexRealmEventContent =
  | IncrementalIndexEventContent
  | RealmWideIncrementalIndexEventContent
  | FullIndexEventContent
  | IncrementalIndexInitiationContent;

// One publish an index pass indexed alongside others. See
// `IncrementalIndexEventContent.coalescedWrites`.
export interface CoalescedIndexWrite {
  clientRequestId: string | null;
  // Which of the event's `invalidations` this publish asked the pass to index
  // — the cards it wrote or removed, spelled as `invalidations` spells them.
  // Null when the realm could not say, which a subscriber has to read as "may
  // have changed any of them".
  changed: string[] | null;
  // The publish's own `clientAuthored`, narrowed to the event's invalidations.
  // Absent when the publish made no such report, in which case everything in
  // `changed` is what it wrote.
  clientAuthored?: string[];
}

export interface IncrementalIndexEventContent {
  eventName: 'index';
  indexType: 'incremental';
  invalidations: string[];
  // The deduped adoption chains of every row the pass touched, in the same
  // `internalKeyFor` spelling `boxel_index.types` stores and a type filter
  // compiles to. A live query anchored on a type that appears nowhere in here
  // cannot have gained or lost a member, so it can sit the event out. Deduped
  // across the pass rather than carried per URL: the question a subscriber
  // asks is "was anything of a type I care about touched?", never "which
  // card?", so the set is bounded by the realm's type count while
  // `invalidations` is bounded by its row count. Absent when the pass could
  // not report it (an older worker mid-deploy, a failed pass, a full
  // reindex), which means nothing can be ruled out and every subscriber
  // re-runs.
  invalidatedTypes?: string[];
  clientRequestId?: string | null;
  // Which of `invalidations` this request wrote from content its client
  // supplied verbatim, rather than from state the realm computed. A client
  // recognizing `clientRequestId` as its own already holds what these cards
  // say — and may hold something newer still, edited while the write was in
  // flight — so re-reading them is how an edit gets lost. Every other
  // invalidation in the same pass reports state only the realm has.
  //
  // Empty and absent mean different things. Empty is a writer reporting that
  // it authored none of what it wrote — a batch that only transformed cards,
  // say — so every card in the pass holds state the realm computed and every
  // one of them wants re-reading. Absent is a writer that does not report on
  // the question at all, which leaves a client with only the request id to go
  // on, as it had before this member existed.
  clientAuthored?: string[];
  // The version each card this request wrote directly now holds: URL → the
  // content hash of the bytes the commit stored. A client holding a card can
  // compare its own version against the one here and recognize an event it has
  // already applied, or one that describes state older than what it holds.
  //
  // Keyed exactly as `invalidations` keys a card — the realm href with a
  // trailing `.json` removed — so where a URL appears in both, the two join by
  // construction. That is deliberately NOT how a write *response* spells the
  // same card: response ids are canonicalized to registered-prefix form, so a
  // client that reads an id off a write and looks it up here would miss on any
  // realm reached through a prefix.
  //
  // This is not a subset of `invalidations`, and a consumer that iterates that
  // list to read this one will miss entries. What the two lists describe comes
  // apart in both directions: a card re-indexed as a dependency is invalidated
  // with no version, and a file written with the bytes it already held has a
  // version while invalidating nothing — the commit leaves such a file alone,
  // so no pass touches it. Read this map on its own terms: it names what the
  // request wrote, and `invalidations` names what the index moved.
  //
  // Only the files the request wrote. A dependent re-indexed because something
  // it depends on changed is in `invalidations` and not here, which is the
  // distinction the member exists to draw: the realm computed that card's new
  // state, so nobody holds it and everybody wants it.
  //
  // Absent means no information, and unlike `clientAuthored` an empty map
  // would say the same thing — so the member is present only when it has
  // something to report, and nothing reads emptiness as a statement. It is
  // also dropped whole rather than truncated past a size budget, for the
  // reason `invalidatedTypes` is: a client cannot tell a partial map from a
  // complete one, so a missing key would read as "this card is not one the
  // request wrote" — the opposite of true.
  versions?: Record<string, string>;
  // Every publish the pass indexed, when it indexed more than one. The realm
  // folds publishes that arrive while a pass is still queued into that pass,
  // and announces the result once, from one of its callers — so
  // `clientRequestId` and `clientAuthored` name only that caller, and a
  // subscriber looking for its own write has to look here for it.
  //
  // Includes the announcing caller itself, and callers with no request id (a
  // file-watcher echo, a removal), whose `changed` still says which cards
  // someone other than a request-id holder moved.
  //
  // Absent when the pass indexed one publish, and when the list would not fit
  // in the event — dropped whole, since a subscriber cannot tell a partial
  // list from a complete one.
  coalescedWrites?: CoalescedIndexWrite[];
  // The realm generation the indexing pass committed. Lets a consumer correlate
  // this search-doc update with the prerendered HTML that belongs to it.
  generation?: number;
  // Set on an event the realm sends when it commits index rows itself, at a
  // write or when it refreshes values it derives, and not at the end of an
  // index pass. A write's rows are announced this way before the pass that
  // renders them, whose own event follows. A live search this event may have
  // moved runs again without waiting out its refresh window: the window
  // exists to fold a pass's event and the render events after it into one
  // search, and this event comes before all of them.
  atRowCommit?: true;
  // Which of `invalidations` name cards whose index rows the commit removed,
  // on an `atRowCommit` event. A subscriber holding one lets go of it without
  // reading it: the read would answer that the card is not there, one request
  // a card. Absent when no row was removed, and dropped whole when the event
  // would not fit with it, in which case each card is read to find it gone.
  removed?: string[];
  // Sent when no index row moved and only the state of the fields the realm
  // derives did: a field became due, or stopped being behind. Each named
  // card's field states as they now stand, by card, then by field, in the
  // form of the fields' `derived` annotations. A subscriber holding such a
  // card sets those annotations and does not read it: the card it holds is
  // what the index has, and the values follow in an event of their own. A
  // card the event names that is not in the map is read as usual. Dropped
  // whole when it would not fit.
  derivedStates?: Record<string, Record<string, unknown>>;
  realmURL: string;
}

// The completion of an index pass whose `IncrementalIndexEventContent` would
// not fit in a Matrix event. The specification caps an event at 65536 bytes
// and the homeserver rejects a larger one outright, so a pass that invalidated
// several hundred URLs cannot announce them by name; this form says only that
// the pass landed, and that any card or search of the realm may have moved.
//
// A subscriber answers it the way it answers a full index: the realm reads as
// done indexing, every card it holds from the realm is re-read, and every
// live search over the realm re-runs. One event in place of the list, rather
// than the list split across several, because every event a realm sends costs
// a send to each subscriber's room.
//
// Authorship rides along where it fits, with the meanings it has on the listed
// form, so a writer still recognizes its own write: a tab waiting on its
// request id hears its pass land, and a tab that sent a card's content keeps
// what it holds of that card. Each member degrades toward re-reading, never
// away from it: `clientAuthored` is emptied when the writer's list will not
// fit, which keeps the request id and re-reads every card, and every
// `coalescedWrites` entry carries `changed: null`. Only when even the ids will
// not fit does authorship go, and every subscriber re-reads as a stranger.
export interface RealmWideIncrementalIndexEventContent {
  eventName: 'index';
  indexType: 'incremental';
  realmWide: true;
  // The executable modules among what the pass invalidated, spelled as
  // `invalidations` spells them. A bulk write of instances invalidates few or
  // none, so the list nearly always fits where the whole one did not, and it
  // lets a subscriber that has loaded code from the realm tell whether that
  // code changed — a tab holding none of these modules re-reads its cards
  // rather than rebuilding everything it loaded. Absent when it would not fit
  // either, which means any module of the realm may have changed.
  invalidatedModules?: string[];
  clientRequestId?: string | null;
  clientAuthored?: string[];
  coalescedWrites?: CoalescedIndexWrite[];
  generation?: number;
  realmURL: string;
}

interface FullIndexEventContent {
  eventName: 'index';
  indexType: 'full';
  generation?: number;
  realmURL: string;
}

// Prerendered HTML for the listed URLs has landed at `generation`, on its own
// channel after (or concurrently with) the indexing pass. Emitted by the
// `prerender_html` worker job through the worker-event bridge so open live
// searches re-run and pick up the fresh HTML / corrected full-text membership.
export interface PrerenderHtmlEventContent {
  eventName: 'prerender_html';
  invalidations: string[];
  generation: number;
  realmURL: string;
}

export interface IncrementalIndexInitiationContent {
  eventName: 'index';
  indexType: 'incremental-index-initiation';
  updatedFile: string;
  realmURL: string;
}

export interface UpdateRealmEventContent {
  eventName: 'update';
  added?: string[];
  updated?: string[];
  removed?: string[];
  realmURL: string;
}

// An automation run moved: its state, its step or its run milestone changed,
// or its script reported a task inside a milestone. It goes only to the
// session rooms of the realm's direct writers, never into the realm's own
// room, and it names no person: who the run acts as, who
// canceled it and why it ended are read from the realm's routes, which check
// who is asking. A subscriber treats it as a cue to read the run again, since
// a later change can overtake an earlier event.
export interface JobEventContent {
  eventName: 'job';
  // The run's `automation_runs` id.
  runId: string;
  // The automation card the run belongs to, as its identifier in RRI form
  // (ADR 002): the spelling the card's own id has.
  automation: string;
  // `waiting`: a pass ended on a batch of AI requests, and the run waits
  // for its next pass.
  state: 'pending' | 'running' | 'waiting' | 'complete' | 'error' | 'canceled';
  // Where the run is, or for an ended run where it got to: `admission`
  // checks the run may go ahead, `script` runs it, `commit` lands its writes.
  // Null for a run no attempt has started.
  step: 'admission' | 'script' | 'commit' | null;
  // The name of the run milestone the script reported last, or null before
  // its first.
  milestone: string | null;
  realmURL: string;
}

// An automation's own row changed: it was switched on, paused, resumed or
// removed, or its state moved between active, waiting for credits and done.
// A change that moves one of its runs sends a `job` event instead. Like
// `job`, it goes only to the session rooms of the realm's direct writers and
// names no person: who pays, who paused it and why are read from the realm's
// `_automation-status` route, which checks who is asking. It carries no state
// of its own, so a subscriber reads the automation again on it.
export interface AutomationEventContent {
  eventName: 'automation';
  // The automation card, as its identifier in RRI form (ADR 002): the
  // spelling the card's own id has.
  automation: string;
  realmURL: string;
}

// File watcher events are single-file and don't include realmURL
export type FileWatcherEventContent =
  | { eventName: 'update'; added: string }
  | { eventName: 'update'; updated: string }
  | { eventName: 'update'; removed: string };

export interface StopGeneratingEvent extends BaseMatrixEvent {
  type: typeof APP_BOXEL_STOP_GENERATING_EVENT_TYPE;
}

export type MatrixEventWithBoxelContext = CardMessageEvent | ToolResultEvent;

export type MatrixEvent =
  | ActiveLLMEvent
  | BotTriggerEvent
  | CardMessageEvent
  | ToolResultEvent
  | DebugMessageEvent
  | InviteEvent
  | JoinEvent
  | LeaveEvent
  | LLMModeEvent
  | MessageEvent
  | RealmEvent
  | RealmServerEvent
  | RoomCreateEvent
  | RoomJoinRules
  | RoomNameEvent
  | RoomPowerLevels
  | RoomTopicEvent
  | SkillsConfigEvent;

// Pre-rename spellings; new code imports the Tool-named types. These stay
// until the ai-bot / prompt-assembly sweep (and out-of-tree content) stops
// importing them.
export type EncodedCommandRequest = EncodedToolRequest;
export type CommandDefinitionSchema = ToolDefinitionSchema;
export type CommandResultEvent = ToolResultEvent;
export type CommandResultWithOutputContent = ToolResultWithOutputContent;
export type CommandResultWithNoOutputContent = ToolResultWithNoOutputContent;
export type CommandResultStatus = ToolResultStatus;
