import { getOwner } from '@ember/application';
import type Owner from '@ember/owner';
import type RouterService from '@ember/routing/router-service';
import { schedule, scheduleOnce } from '@ember/runloop';
import Service, { service } from '@ember/service';

import { isTesting } from '@embroider/macros';

import { tracked, cached } from '@glimmer/tracking';

import { task, restartableTask } from 'ember-concurrency';
import window from 'ember-window-mock';
import stringify from 'safe-stable-stringify';
import { TrackedArray, TrackedMap, TrackedObject } from 'tracked-built-ins';

import type {
  CodeRef,
  Permissions,
  RealmIdentifier,
  RealmResourceIdentifier,
} from '@cardstack/runtime-common';
import {
  ri,
  rri,
  RealmPaths,
  type LocalPath,
  codeRefWithAbsoluteIdentifier,
  isResolvedCodeRef,
  isCardDocumentString,
  isCardInstance,
  isRealmIndexCardId,
  isAutomationRunCardPath,
  isLocalId,
  localId as localIdSymbol,
  logger,
  Deferred,
  ensureTrailingSlash,
  SupportedMimeType,
  internalKeyFor,
  realmURL as realmURLSymbol,
  realmPolicyCardNamed,
  trimJsonExtension,
  MAX_MATRIX_EVENT_CONTENT_BYTES,
  parsePathSpecifier,
  pathLimitOf,
  pathPrefixesOverlap,
  type PathPrefix,
} from '@cardstack/runtime-common';

import type { Submode } from '@cardstack/host/components/submode-switcher';
import { Submodes } from '@cardstack/host/components/submode-switcher';
import {
  StackItem,
  StackItemOpening,
  takesFileDeleteRoute,
  type StackItemType,
} from '@cardstack/host/lib/stack-item';

import {
  file,
  isReady,
  type FileResource,
} from '@cardstack/host/resources/file';
import { maybe } from '@cardstack/host/resources/maybe';
import type CapabilitiesService from '@cardstack/host/services/capabilities';
import type LoaderService from '@cardstack/host/services/loader-service';
import type MessageService from '@cardstack/host/services/message-service';
import type MonacoService from '@cardstack/host/services/monaco-service';
import type PlaygroundPanelService from '@cardstack/host/services/playground-panel-service';
import type { PlaygroundSelection } from '@cardstack/host/services/playground-panel-service';
import type Realm from '@cardstack/host/services/realm';
import type RealmHistoryService from '@cardstack/host/services/realm-history';
import type RealmServer from '@cardstack/host/services/realm-server';
import type RecentCardsService from '@cardstack/host/services/recent-cards-service';
import type RecentFilesService from '@cardstack/host/services/recent-files-service';

import {
  AiAssistantOpen,
  ModuleInspectorSelections,
} from '../utils/local-storage-keys';

import { normalizeDirPath } from '../utils/normalized-dir-path';
import { removeCardJsonExtension } from '../utils/search/types';

import type { Stack } from '../components/operator-mode/interact-submode';
import type IndexController from '../controllers';
import type CardService from './card-service';
import type CodeSemanticsService from './code-semantics-service';
import type ErrorDisplayService from './error-display';
import type MatrixService from './matrix-service';
import type NetworkService from './network';
import type { RecentFile } from './recent-files-service';
import type SessionService from './session';
import type SpecPanelService from './spec-panel-service';
import type StoreService from './store';

import type { CardDef, Format } from '@cardstack/base/card-api';
import type {
  BoxelContext,
  RealmPolicyForContext,
} from '@cardstack/base/matrix-event';

// The most the AI context may take, serialized, with a realm policy's rules in
// it. The context rides inline in every message and tool-result event sent
// from the realm, beside the message's body and attachments, and Matrix
// refuses an event whose content passes MAX_MATRIX_EVENT_CONTENT_BYTES. So a
// policy whose rules would take the context past a quarter of that is named
// without them, and the rules never take the context past that quarter. A
// policy of a dozen grants takes about 1 KB.
const MAX_CONTEXT_BYTES_WITH_POLICY_RULES = MAX_MATRIX_EVENT_CONTENT_BYTES / 4;

const log = logger('service:operator-mode-state-service');

// The fields the AI context reads from a realm's config card and from the
// policy card it names, a `RealmPolicy`, whose definition is in the catalog.
type RealmConfigCard = CardDef & { policy?: string | null };
type RealmPolicyCard = CardDef & {
  rules?:
    | ({
        targetType?: CodeRef | null;
        paths?: string[] | null;
        grants?:
          | ({
              operation?: string | null;
              where?: { source: string } | null;
              paths?: string[] | null;
            } | null)[]
          | null;
      } | null)[]
    | null;
};

// A rule's or a grant's `paths` as the policy compile reads them: undefined
// for no path limit (absent, empty, or naming the realm's root), and
// `'invalid'` for a value holding a prefix the realm can't read, which leaves
// the whole rule or grant out of the compiled policy (ADR 038 §1.2).
function pathLimit(
  value: string[] | null | undefined,
): PathPrefix[] | undefined | 'invalid' {
  if (value == null) {
    return undefined;
  }
  let parsed = parsePathSpecifier(value);
  if (!parsed.ok) {
    return 'invalid';
  }
  let limit = pathLimitOf(parsed.specifier);
  return limit ? [...limit.prefixes] : undefined;
}

// The prefixes, as written, a grant admits targets under: those under both its
// rule's paths and its own (ADR 038 §1.1). Two prefixes share paths only
// where one contains the other, and then they share exactly the inner one,
// the one with more segments. Undefined for no path limit, and `'none'` for a
// grant whose paths share none with its rule's, or that the realm leaves out.
function pathsUnderBoth(
  rule: PathPrefix[] | undefined,
  grant: PathPrefix[] | undefined | 'invalid',
): string[] | undefined | 'none' {
  if (grant === 'invalid') {
    return 'none';
  }
  if (!rule || !grant) {
    return (rule ?? grant)?.map((prefix) => prefix.source);
  }
  let inner = new Set<string>();
  for (let a of rule) {
    for (let b of grant) {
      if (pathPrefixesOverlap(a, b)) {
        inner.add(a.segments.length >= b.segments.length ? a.source : b.source);
      }
    }
  }
  return inner.size > 0 ? [...inner] : 'none';
}

export interface CreateListingModalPayload {
  codeRef: CodeRef;
  targetRealm: string;
  openCardIds?: RealmResourceIdentifier[];
  supportingCardIds?: RealmResourceIdentifier[];
  declarationKind: 'card' | 'field';
}

// The card whose version history panel is open.
export interface CardHistoryPayload {
  cardId: RealmResourceIdentifier;
}

// Below types form a raw POJO representation of operator mode state.
// This state differs from OperatorModeState in that it only contains cards that have been saved (i.e. have an ID).
// This is because we don't have a way to serialize a stack configuration of linked cards that have not been saved yet.

export interface OperatorModeState {
  stacks: Stack[];
  submode: Submode;
  // The open file's identifier, with its extension: the prefix form for a
  // module in a realm with a registered prefix (`@cardstack/base/card-api.gts`),
  // otherwise the URL. A reader that fetches or displays the file converts it
  // with `virtualNetwork.toURL`.
  codePath: RealmResourceIdentifier | null;
  hostModePrimaryCard: string | null;
  hostModeStack: string[];
  aiAssistantOpen: boolean;
  fileView?: FileView;
  openDirs: Map<string, string[]>;
  codeSelection?: string;
  fieldSelection?: string;
  moduleInspector?: ModuleInspectorView;
  newFileDropdownOpen?: boolean;
  cardPreviewFormat: Format;
  workspaceChooserOpened?: boolean;
}

interface CardItem {
  id: string;
  format: 'isolated' | 'edit' | 'head';
  type?: StackItemType;
  useBaseTemplate?: boolean;
}

interface SerializedExpandedStackItem {
  id: string;
  stackIndex: number;
}

export type FileView = 'inspector' | 'browser';

export type ProfileSettingsSection = 'subscription';

type SerializedItem = CardItem;
type SerializedStack = SerializedItem[];

export type SerializedState = {
  stacks: SerializedStack[];
  submode?: Submode;
  codePath?: string;
  trail?: string[];
  fileView?: FileView;
  openDirs?: Record<string, string[]>;
  codeSelection?: string;
  fieldSelection?: string;
  aiAssistantOpen?: boolean;
  moduleInspector?: ModuleInspectorView;
  cardPreviewFormat?: Format;
  workspaceChooserOpened?: boolean;
  expandedStackItem?: SerializedExpandedStackItem;
};

interface OpenFileSubscriber {
  onStateChange: (state: FileResource['state']) => void;
}

export type ModuleInspectorView = 'schema' | 'spec' | 'preview';
export const DEFAULT_MODULE_INSPECTOR_VIEW: ModuleInspectorView = 'schema';

// What a tool that would open code mode answers where it is not offered (see
// `OperatorModeStateService#codeSubmodeOffered`).
export function codeSubmodeUnavailable(url: string | null | undefined): string {
  return `Code mode is not available${url ? ` for ${url}` : ''}: it needs read permission on the realm, which serves its modules and file tree only to a user who may read it`;
}

// Read the user's persisted AI Assistant open/closed preference. Defaults to
// `false` for first-ever visits, so the panel is closed unless the URL state
// (which takes precedence) or a remembered preference opens it.
function readPersistedAiAssistantOpen(): boolean {
  let raw = window.localStorage.getItem(AiAssistantOpen);
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return false;
}

export default class OperatorModeStateService extends Service {
  @tracked private _state: OperatorModeState = new TrackedObject({
    stacks: new TrackedArray<Stack>([]),
    submode: Submodes.Interact,
    codePath: null,
    hostModePrimaryCard: null,
    // TrackedArray like the ones restoreState installs, so mutations before the
    // first restore are reactive too
    hostModeStack: new TrackedArray<string>([]),
    openDirs: new TrackedMap<string, string[]>(),
    aiAssistantOpen: readPersistedAiAssistantOpen(),
    newFileDropdownOpen: false,
    cardPreviewFormat: 'isolated' as Format,
    workspaceChooserOpened: false,
  });
  private cachedRealmURL: URL | null = null;
  private openFileSubscribers: OpenFileSubscriber[] = [];
  private cardTitles = new TrackedMap<string, string>();
  // Stack items, top card ids, the host trail and the code path at the last
  // record, so only a newly opened card reaches Recents.
  private recordedStackItems = new WeakSet<StackItem>();
  private topCardIds = new Set<string>();
  private hostTrailIds = new Set<string>();
  private recordedCodePath: string | undefined;

  private moduleInspectorHistory: Record<string, ModuleInspectorView>;

  @tracked profileSettingsOpen = false;
  @tracked profileSettingsSection: ProfileSettingsSection | undefined;
  @tracked createListingModalPayload?: CreateListingModalPayload;
  @tracked cardHistoryPayload?: CardHistoryPayload;

  // Per-card expanded-mode intent. Keyed by stack-item instance id so the
  // user's expand intent survives bury/pop cycles within a stack:
  // when a card is pushed deeper, stack-item reads isTopCard=false
  // and renders normally; when it pops back to the top, the stored
  // intent re-applies and the card re-expands.
  private expandedStackItems: TrackedMap<string, boolean> = new TrackedMap();
  @tracked isMobileViewport = false;
  private mobileViewportQuery: MediaQueryList | undefined;

  // On a phone-width viewport only the first stack is shown, and its
  // cards are always expanded in interact mode. Membership is read from
  // the tracked stack rather than the untracked `item.stackIndex`,
  // which is renumbered in place.
  isStackItemExpanded(item: StackItem): boolean {
    if (this.isMobileViewport) {
      return (
        this._state.submode === Submodes.Interact &&
        Boolean(this._state.stacks[0]?.includes(item))
      );
    }
    return this.expandedStackItems.get(item.instanceId) ?? false;
  }
  setStackItemExpanded(item: StackItem, value: boolean) {
    if (value) {
      // Only one card can be expanded at a time — clear all others so
      // the same card open in two stacks can't leave both expanded.
      this.expandedStackItems.clear();
      this.expandedStackItems.set(item.instanceId, true);
    } else {
      this.expandedStackItems.delete(item.instanceId);
    }
    this.schedulePersist();
  }
  private onMobileViewportChange = (event: MediaQueryListEvent) => {
    this.isMobileViewport = event.matches;
  };
  // True when at least one stack's TOP card has expand intent — used
  // to drive the bar's glass-morphism + .has-expanded-card class. Only
  // top cards count: when a card with expand intent gets buried under
  // a new stack item, the intent is retained (so it auto-re-expands
  // on return) but the bar should drop its frost so the new top card
  // stacks normally without a frosted scrim. Same per-level: A
  // expanded → push B → A buried + intent kept, frost off → B top
  // (no intent yet) → expand B → frost on → push C → B buried +
  // intent kept, frost off; close C → B top again, intent fires,
  // frost back on; close B → A top again, intent fires, frost on.
  get hasAnyStackItemExpanded(): boolean {
    return this._state.stacks.some((stack) => {
      const top = stack[stack.length - 1];
      return top && this.isStackItemExpanded(top);
    });
  }

  // Slot in submode-layout's top bar where an EXPANDED stack item's
  // CardHeader portals itself. Captured by submode-layout via
  // captureElement modifier on insert. Stack-item reads this and uses
  // {{#in-element}} to project its header pill into the bar when
  // isExpanded — replacing the inline card header for the expanded
  // mode only. When collapsed, the inline header reappears.
  @tracked expandedCardHeaderElement: HTMLElement | null = null;

  @service declare private capabilities: CapabilitiesService;
  @service declare private cardService: CardService;
  @service declare private codeSemanticsService: CodeSemanticsService;
  @service declare private errorDisplay: ErrorDisplayService;
  @service declare private loaderService: LoaderService;
  @service declare private messageService: MessageService;
  @service declare private monacoService: MonacoService;
  @service declare private realm: Realm;
  @service declare private realmServer: RealmServer;
  @service declare private realmHistory: RealmHistoryService;
  @service declare private recentCardsService: RecentCardsService;
  @service declare private recentFilesService: RecentFilesService;
  @service declare private router: RouterService;
  @service declare private session: SessionService;
  @service declare private network: NetworkService;
  @service declare private matrixService: MatrixService;
  @service declare private store: StoreService;
  @service declare private playgroundPanelService: PlaygroundPanelService;
  @service declare private specPanelService: SpecPanelService;

  constructor(owner: Owner) {
    super(owner);
    this.session.register(this);

    let moduleInspectorHistory = window.localStorage.getItem(
      ModuleInspectorSelections,
    );
    this.moduleInspectorHistory = new TrackedObject(
      moduleInspectorHistory ? JSON.parse(moduleInspectorHistory) : {},
    );

    // Same breakpoint as the operator-mode container's phone layout. Tests
    // don't read the window, so its size never decides their layout; they
    // set isMobileViewport themselves.
    this.mobileViewportQuery = isTesting()
      ? undefined
      : globalThis.matchMedia?.('(max-width: 30rem)');
    if (this.mobileViewportQuery) {
      this.isMobileViewport = this.mobileViewportQuery.matches;
      this.mobileViewportQuery.addEventListener(
        'change',
        this.onMobileViewportChange,
      );
    }
  }

  willDestroy() {
    super.willDestroy();
    this.mobileViewportQuery?.removeEventListener(
      'change',
      this.onMobileViewportChange,
    );
  }

  toggleProfileSettings = () => {
    this.profileSettingsOpen = !this.profileSettingsOpen;
    if (!this.profileSettingsOpen) {
      this.profileSettingsSection = undefined;
    }
  };

  openProfileSettings = (section?: ProfileSettingsSection) => {
    this.profileSettingsSection = section;
    this.profileSettingsOpen = true;
  };

  get state() {
    return {
      stacks: this._state.stacks,
      submode: this._state.submode,
      codePath: this._state.codePath,
      hostModeStack: this._state.hostModeStack,
      hostModePrimaryCard: this._state.hostModePrimaryCard,
      fileView: this._state.fileView,
      openDirs: this._state.openDirs,
      codeSelection: this._state.codeSelection,
      fieldSelection: this._state.fieldSelection,
      aiAssistantOpen: this._state.aiAssistantOpen,
      moduleInspector: this._state.moduleInspector,
      newFileDropdownOpen: this._state.newFileDropdownOpen,
      cardPreviewFormat: this._state.cardPreviewFormat,
      workspaceChooserOpened: this._state.workspaceChooserOpened,
    } as const;
  }

  get aiAssistantOpen() {
    return this._state.aiAssistantOpen;
  }

  openAiAssistant = () => {
    this._state.aiAssistantOpen = true;
    window.localStorage.setItem(AiAssistantOpen, 'true');
    this.schedulePersist();
  };

  closeAiAssistant = () => {
    this._state.aiAssistantOpen = false;
    window.localStorage.setItem(AiAssistantOpen, 'false');
    this.schedulePersist();
  };

  showCreateListingModal = (payload: CreateListingModalPayload) => {
    this.createListingModalPayload = payload;
  };

  dismissCreateListingModal = () => {
    this.createListingModalPayload = undefined;
  };

  // Neither switches nor closes the history while a restore runs: that would
  // tear down the dialog waiting to report it.
  showCardHistory = (payload: CardHistoryPayload): boolean => {
    if (this.realmHistory.isReverting) {
      return false;
    }
    this.cardHistoryPayload = payload;
    return true;
  };

  dismissCardHistory = () => {
    if (!this.realmHistory.isReverting) {
      this.cardHistoryPayload = undefined;
    }
  };

  setNewFileDropdownOpen = () => {
    this._state.newFileDropdownOpen = true;
    this.schedulePersist();
  };
  setNewFileDropdownClosed = () => {
    this._state.newFileDropdownOpen = false;
    this.schedulePersist();
  };

  resetState() {
    this.getOpenCards.cancelAll();
    this.setCardTitleTask.cancelAll();
    this._state = new TrackedObject({
      stacks: new TrackedArray([]),
      submode: Submodes.Interact,
      codePath: null,
      hostModePrimaryCard: null,
      hostModeStack: new TrackedArray([]),
      openDirs: new TrackedMap<string, string[]>(),
      aiAssistantOpen: readPersistedAiAssistantOpen(),
      moduleInspector: DEFAULT_MODULE_INSPECTOR_VIEW,
      newFileDropdownOpen: false,
      cardPreviewFormat: 'isolated' as Format,
      workspaceChooserOpened: true,
    });
    this.cachedRealmURL = null;
    this.openFileSubscribers = [];
    this.cardTitles = new TrackedMap();
    this.moduleInspectorHistory = {};
    this.profileSettingsOpen = false;
    this.profileSettingsSection = undefined;
    this.createListingModalPayload = undefined;
    this.cardHistoryPayload = undefined;
    this.expandedStackItems.clear();
    this.recordedStackItems = new WeakSet();
    this.topCardIds = new Set();
    this.hostTrailIds = new Set();
    this.recordedCodePath = undefined;
    window.localStorage.removeItem(ModuleInspectorSelections);
    this.schedulePersist();
  }

  restore(rawState: SerializedState) {
    // Back and Forward rebuild every stack item, so a card that was already on
    // a stack is revealed, not opened
    let stackCardIds = new Set(
      this._state.stacks.flat().flatMap((item) => (item.id ? [item.id] : [])),
    );
    this._state = this.deserialize(rawState);
    for (let item of this._state.stacks.flat()) {
      if (item.id && stackCardIds.has(item.id)) {
        this.recordedStackItems.add(item);
      }
    }
    this.recordViewedCards();
  }

  // The one place opened cards reach Recents. Every state change persists, so
  // calling this from `persist`, `restore` and file loads covers each way a
  // card can be opened. A card revealed by closing the one above it, or shown
  // again on returning to a submode, keeps its place.
  recordViewedCards() {
    if (this.isDestroyed) {
      return;
    }
    if (this._state.submode === Submodes.Interact) {
      // a revealed card is an item already recorded, and a moved stack or a
      // format change keeps its card on top
      let topItems = this.topMostStackItems();
      for (let item of topItems) {
        if (
          item.id &&
          !this.recordedStackItems.has(item) &&
          !this.topCardIds.has(item.id)
        ) {
          this.recentCardsService.add(item.id);
        }
      }
      for (let item of this._state.stacks.flat()) {
        this.recordedStackItems.add(item);
      }
      this.topCardIds = new Set(
        topItems.flatMap((item) => (item.id ? [item.id] : [])),
      );
    } else if (this._state.submode === Submodes.Host) {
      // going back to a card already on the trail reveals it
      let { hostModePrimaryCard, hostModeStack } = this._state;
      let topId =
        hostModeStack[hostModeStack.length - 1] ?? hostModePrimaryCard;
      if (topId && !this.hostTrailIds.has(topId)) {
        this.recentCardsService.add(topId);
      }
      this.hostTrailIds = new Set(hostModeStack);
      if (hostModePrimaryCard) {
        this.hostTrailIds.add(hostModePrimaryCard);
      }
    } else if (this._state.submode === Submodes.Code) {
      let codePath = this._state.codePath;
      if (!codePath || codePath === this.recordedCodePath) {
        return;
      }
      if (!this.isViewingCardInCodeMode) {
        this.recordedCodePath = codePath;
        return;
      }
      // only once loaded, since not every .json file is a card
      if (!this.openFileIsReady) {
        return;
      }
      this.recordedCodePath = codePath;
      if (isCardDocumentString(this.readyFile.content)) {
        this.recentCardsService.add(trimJsonExtension(codePath));
      }
    }
  }

  // A card picked in the playground, not a saved selection shown again
  recordPlaygroundCard(cardId: string) {
    // a pick can happen while the playground renders, and Recents is read in
    // that same render
    schedule('afterRender', () => {
      if (!this.isDestroyed) {
        this.recentCardsService.add(cardId);
      }
    });
  }

  addItemToStack(item: StackItem) {
    let stackIndex = item.stackIndex;
    if (!this._state.stacks[stackIndex]) {
      this._state.stacks[stackIndex] = new TrackedArray([]);
    }
    if (
      item.id &&
      this._state.stacks[stackIndex].find((i: StackItem) => i.id === item.id)
    ) {
      // this card is already in the stack, do nothing (maybe we could hoist
      // this card to the top instead?)
      return;
    }
    // Note: expand intent is retained on the buried card so that
    // when the topping card closes and the previously-expanded card
    // returns to top, it auto-re-expands. The visual collapse is
    // already handled by isExpanded = isTopCard && isExpandedIntent
    // — a buried card never renders as expanded.
    this._state.stacks[stackIndex].push(item);
    this.schedulePersist();
  }

  replaceCardOnStack(
    oldId: string,
    newId: string,
    stackIndex: number,
    format: Format = 'edit',
  ): StackItem {
    let stack = this._state.stacks[stackIndex];
    if (!stack) {
      throw new Error(`Stack ${stackIndex} does not exist`);
    }
    let normalizedOldId = oldId.replace(/\.json$/, '');
    let item = this.findCardInStack(normalizedOldId, stackIndex);
    let newItem = item.clone({
      id: newId,
      format,
    });
    this.replaceItemInStack(item, newItem);
    return newItem;
  }

  // Whether to offer the user `deleteCard` for this id. The realm's
  // permissions answer at once for a user who may write it. A card can also
  // be deleted on a grant in the realm's policy, which the realm alone can
  // tell, so for a card the user can't write the realm is asked, and this
  // reads `false` until it answers. A file's delete takes the source route,
  // which only the permissions admit. Advisory, like every capability answer:
  // the realm decides again when the delete is sent.
  canDeleteCard(cardId: string): boolean {
    if (this.isServedByRealm(cardId)) {
      return false;
    }
    if (this.realm.canWrite(cardId)) {
      return true;
    }
    if (takesFileDeleteRoute(undefined, cardId, this.store)) {
      return false;
    }
    return (
      this.capabilities.canInvoke('delete', cardId.replace(/\.json$/, '')) ===
      true
    );
  }

  // Whether to offer the user this card's version history.
  canReadCardHistory(cardId: RealmResourceIdentifier): boolean {
    return this.canInvokeHistory(cardId, ['readHistory']);
  }

  // Whether the user may invoke every one of these history operations on the
  // card: viewing a version takes `readAtRevision`, and restoring it takes
  // `dryRunRevert` and `revertHistory`. The realm's write permission covers
  // them all. A policy grants each by name, which only the realm can tell, so
  // for a card the user can't write the realm is asked, and this reads
  // `false` until it answers. Advisory: the realm decides again on every call.
  canInvokeHistory(
    cardId: RealmResourceIdentifier,
    operations: string[],
  ): boolean {
    if (this.realm.canWrite(cardId)) {
      return true;
    }
    if (!this.realm.namesPolicy(cardId)) {
      return false;
    }
    let target = cardId.replace(/\.json$/, '');
    return operations.every(
      (operation) => this.capabilities.canInvoke(operation, target) === true,
    );
  }

  // Whether to let the user edit this card: at once where the user may write
  // the realm, and otherwise on an `update` grant in the realm's policy,
  // reading `false` until the realm answers. Only a realm whose session says
  // it names a policy is asked. The store saves the card's edits on this same
  // answer (see `StoreService.useEphemeralState`), and the realm judges each
  // save against the grant.
  canEditCard(cardId: string): boolean {
    if (this.isServedByRealm(cardId)) {
      return false;
    }
    return this.realm.canWrite(cardId) || this.hasUpdateGrant(cardId);
  }

  // Whether the realm builds the card from its own records rather than from
  // a file, such as an automation run, which records what happened. The
  // realm refuses every write to such a card, so nobody edits or deletes it,
  // whatever they may write, and the store never saves it.
  isServedByRealm(cardId: string): boolean {
    let id = rri(cardId);
    let realm = this.realm.realmOf(id);
    if (!realm) {
      return false;
    }
    let paths = new RealmPaths(realm);
    return paths.inRealm(id) && isAutomationRunCardPath(paths.local(id));
  }

  // Whether the realm's policy grants this session an `update` on the card,
  // the half of `canEditCard` that permissions don't answer. The store reads
  // it beside its own permission check.
  hasUpdateGrant(cardId: string): boolean {
    // An unsaved card is named by its local id, which no realm can answer
    // about.
    if (!URL.canParse(cardId) || !this.realm.namesPolicy(cardId)) {
      return false;
    }
    return (
      this.capabilities.canInvoke('update', cardId.replace(/\.json$/, '')) ===
      true
    );
  }

  // `canEditCard` once the realm has answered, for a card nothing has asked
  // about yet, such as one just created.
  async canEditCardOnceAnswered(cardId: string): Promise<boolean> {
    if (!this.realm.canWrite(cardId) && this.realm.namesPolicy(cardId)) {
      await this.capabilities.answered('update', cardId.replace(/\.json$/, ''));
    }
    return this.canEditCard(cardId);
  }

  // The permissions a view of this card gives the fields it renders, which
  // render their editors disabled where `canWrite` is false: the realm's,
  // with write wherever the user may edit the card.
  cardPermissions(cardId: string): Permissions {
    let self = this;
    let realmPermissions = this.realm.permissions(cardId);
    return {
      get canRead() {
        return realmPermissions.canRead;
      },
      get canWrite() {
        return self.canEditCard(cardId);
      },
    };
  }

  // Deletes a card instance, or a file when the id names one (a FileDef row
  // in a cards grid routes its delete here too). A caller that already knows
  // which it holds calls `deleteFile` directly; this classifies for the ones
  // that don't, such as the stack-item bulk delete.
  async deleteCard(cardId: string) {
    if (takesFileDeleteRoute(undefined, cardId, this.store)) {
      await this.deleteFile(cardId);
      return;
    }
    let cardRealmUrl = (await this.network.authedFetch(cardId)).headers.get(
      'X-Boxel-Realm-Url',
    );
    if (!cardRealmUrl) {
      throw new Error(`Could not determine the realm for card "${cardId}"`);
    }

    await this.store.delete(cardId);

    // remove all stack items for the deleted card
    let items: StackItem[] = [];
    for (let stack of this._state.stacks || []) {
      items.push(
        ...(stack.filter(
          (i: StackItem) => i.id && removeCardJsonExtension(i.id) === cardId,
        ) as StackItem[]),
      );
    }
    for (let item of items) {
      this.trimItemsFromStack(item);
    }
    let realmPaths = new RealmPaths(ri(cardRealmUrl));
    let cardPath = realmPaths.local(rri(`${cardId}.json`));
    this.recentFilesService.removeRecentFile(cardPath);
    this.recentCardsService.remove(cardId);
  }

  async deleteFile(fileId: string) {
    // Prefer the realm registry: the header lookup below GETs the file's
    // bytes, which can be large for media.
    let fileRealm: string | null | undefined = this.realm.realmOf(rri(fileId));
    if (!fileRealm) {
      fileRealm = (await this.network.authedFetch(fileId)).headers.get(
        'X-Boxel-Realm-Url',
      );
    }
    if (!fileRealm) {
      throw new Error(`Could not determine the realm for file "${fileId}"`);
    }

    await this.store.delete(fileId, { type: 'file-meta' });

    let items: StackItem[] = [];
    for (let stack of this._state.stacks || []) {
      items.push(
        ...(stack.filter((i: StackItem) => i.id === fileId) as StackItem[]),
      );
    }
    for (let item of items) {
      this.trimItemsFromStack(item);
    }
    let realmPaths = new RealmPaths(ri(fileRealm));
    this.recentFilesService.removeRecentFile(realmPaths.local(rri(fileId)));
  }

  async copySource(fromUrl: string, toUrl: string) {
    await this.cardService.copySource(new URL(fromUrl), new URL(toUrl));
  }

  trimItemsFromStack(item: StackItem) {
    let stackIndex = item.stackIndex;
    let stack = this._state.stacks[stackIndex];
    let itemIndex = stack ? stack.indexOf(item) : -1;
    if (itemIndex === -1) {
      // An item in no stack at all is a close that raced another change to
      // the stacks, and there is nothing left to close. An item standing in a
      // different stack than its index names is an index out of step with
      // the stacks, which leaves the item's close doing nothing; that is
      // logged rather than corrected here, so the step that let the index
      // drift is the one that gets fixed.
      let standingIn = this._state.stacks.findIndex((s) => s.includes(item));
      if (standingIn !== -1) {
        log.warn(
          `cannot close stack item ${item.id ?? '(no id)'}: its stackIndex is ${stackIndex} but it stands in stack ${standingIn}`,
        );
      }
      return;
    }
    stack.splice(itemIndex); // Remove anything above the item

    // If the resulting stack is now empty, remove it
    if (this.stackIsEmpty(stackIndex) && this._state.stacks.length >= 1) {
      this._state.stacks.splice(stackIndex, 1);

      // Each item carries the index of the stack it stands in, and closing an
      // item looks it up in that stack. The stacks to the right of the
      // removed one each move one place left, so their items take their
      // stack's new position; an item left pointing at its old position
      // would be looked up in a neighbor's stack and could not be closed.
      for (
        let realStackIndex = stackIndex;
        realStackIndex < this._state.stacks.length;
        realStackIndex++
      ) {
        for (let stackItem of this._state.stacks[realStackIndex]) {
          if (stackItem.stackIndex !== realStackIndex) {
            stackItem.stackIndex = realStackIndex;
          }
        }
      }
    }

    if (this._state.stacks.length === 0) {
      const realmURL = this.getRealmURLFromItemId(item.id);
      const isIndexCard = isRealmIndexCardId(
        rri(item.id),
        ri(realmURL),
        this.network.virtualNetwork,
      );
      if (isIndexCard) {
        // Only open workspace chooser if the trimmed item was an index card
        this._state.workspaceChooserOpened = true;
      } else {
        // If the trimmed item was not an index card, add an index card to the stack
        const indexCardId = `${realmURL}index`;
        const indexCardItem = this.createStackItem(indexCardId, 0);
        this.addItemToStack(indexCardItem);
      }
    }

    this.schedulePersist();
  }

  popItemFromStack(stackIndex: number) {
    let stack = this._state.stacks[stackIndex];
    if (!stack) {
      throw new Error(`No stack at index ${stackIndex}`);
    }
    let item = stack.pop();
    if (!item) {
      throw new Error(`No items in stack at index ${stackIndex}`);
    }
    this.schedulePersist();
    return item;
  }

  replaceItemInStack(item: StackItem, newItem: StackItem) {
    let stackIndex = item.stackIndex;
    let itemIndex = this._state.stacks[stackIndex].indexOf(item);

    if (newItem.stackIndex !== stackIndex) {
      // this could be a smell that the stack index should not live in the item
      throw new Error(
        'cannot move stack item to different stack--this can destabilize contained card pointers',
      );
    }

    this._state.stacks[stackIndex].splice(itemIndex, 1, newItem);
    this.schedulePersist();
  }

  findCardInStackSafe(
    card: CardDef | string,
    stackIndex: number,
  ): StackItem | undefined {
    try {
      return this.findCardInStack(card, stackIndex);
    } catch (err) {
      if (err instanceof Error && err.message.includes('Could not find card')) {
        return undefined;
      }
      throw err;
    }
  }

  findCardInStack(card: CardDef | string, stackIndex: number): StackItem {
    let stack = this._state.stacks[stackIndex];
    if (!stack) {
      throw new Error(`Stack ${stackIndex} does not exist`);
    }
    let cardId = typeof card === 'string' ? card : (card.id as string);
    let normalizedId = cardId?.replace(/\.json$/, '');
    let localId =
      typeof card === 'string' ? undefined : (card as any)[localIdSymbol];
    let item = stack.find(
      (stackItem: StackItem) =>
        stackItem.id === normalizedId ||
        stackItem.id === cardId ||
        (localId && stackItem.id === localId),
    );
    if (!item) {
      throw new Error(
        `Could not find card ${cardId ?? '(unknown id)'} in stack ${stackIndex}`,
      );
    }
    return item;
  }

  // Mutate a stack item's format in place (and any related transient
  // fields) instead of replacing the item. The StackItem class marks
  // format/request/useBaseTemplate as @tracked, so consumers re-render
  // reactively. Crucially, the item's IDENTITY is preserved — Glimmer's
  // {{#each}} keeps the same stack-item component instance, so the
  // CardRenderer (and the user's CardDef component beneath it) are NOT
  // remounted on a format swap. CardDefs whose `static isolated ===
  // static edit` keep DOM state, scroll position, and view-transition
  // continuity across the toggle.
  setItemFormat(
    item: StackItem,
    format: Format,
    opts?: { request?: Deferred<string>; useBaseTemplate?: boolean },
  ): void {
    if (item.type === 'file') {
      return;
    }
    let formatChanged = item.format !== format;
    item.format = format;
    if (opts && 'request' in opts) item.request = opts.request;
    if (opts && 'useBaseTemplate' in opts)
      item.useBaseTemplate = opts.useBaseTemplate;
    // A format flip is a deliberate user action ("edit this one") —
    // mark it as the most recently interacted item so subsequent
    // keyboard shortcuts target this card, not whatever happened to
    // be opened most recently.
    if (formatChanged) {
      item.markInteracted();
    }
    this.schedulePersist();
  }

  editCardOnStack(
    stackIndex: number,
    card: CardDef,
    opts?: { useBaseTemplate?: boolean },
  ): void {
    let item = this.findCardInStack(card, stackIndex);
    if (item.type === 'file') {
      return;
    }
    this.setItemFormat(item, 'edit', {
      request: new Deferred(),
      useBaseTemplate: opts?.useBaseTemplate,
    });
  }

  viewCardOnStack(
    stackIndex: number,
    card: CardDef,
    opts?: { useBaseTemplate?: boolean },
  ): void {
    let item = this.findCardInStack(card, stackIndex);
    if (item.type === 'file') {
      return;
    }
    this.setItemFormat(item, 'isolated', {
      request: new Deferred(),
      useBaseTemplate: opts?.useBaseTemplate,
    });
  }

  clearStackAndAdd(stackIndex: number, newItem: StackItem) {
    let itemsToPopCount = this._state.stacks[stackIndex].length;

    for (let i = 0; i < itemsToPopCount; i++) {
      this.popItemFromStack(stackIndex);
    }

    this.addItemToStack(newItem);
  }

  numberOfStacks() {
    return this._state.stacks.length;
  }

  rightMostStack() {
    if (this.numberOfStacks() > 0) {
      return this._state.stacks[this._state.stacks.length - 1];
    }
    return;
  }

  topMostStackItems() {
    return this._state.stacks
      .filter((stack) => stack.length > 0)
      .map((stack) => stack[stack.length - 1]);
  }

  // The top card the user most recently interacted with: the one keyboard
  // shortcuts such as Escape act on.
  mostRecentlyInteractedTopItem(): StackItem | undefined {
    let topItems = this.topMostStackItems();
    if (topItems.length === 0) return undefined;
    return topItems.reduce((a, b) =>
      b.lastInteractedAt > a.lastInteractedAt ? b : a,
    );
  }

  get hostModeStack(): string[] {
    return this._state.hostModeStack;
  }

  setHostModePrimaryCard(cardId?: string) {
    if (cardId && !isLocalId(cardId)) {
      this._state.hostModePrimaryCard = cardId.replace(/\.json$/, '');
    } else if (!cardId) {
      this._state.hostModePrimaryCard = null;
    }
    // reset stack when primary card is changed
    this._state.hostModeStack.splice(0, this._state.hostModeStack.length);
    this.schedulePersist();
  }

  // The whole trail at once, as the preview in host submode reports it. The
  // frame's own navigation already made the history entry, and Back moves
  // the frame and reports again, so the trail replaces the current entry: a
  // pushed one would send Back to the page the frame just left.
  setHostModeTrail(primaryCardId: string | null, stack: string[]) {
    let primary = primaryCardId?.replace(/\.json$/, '') ?? null;
    let current = this._state.hostModeStack;
    if (
      primary === this._state.hostModePrimaryCard &&
      stack.length === current.length &&
      stack.every((id, index) => id === current[index])
    ) {
      return;
    }
    this._state.hostModePrimaryCard = primary;
    current.splice(0, current.length, ...stack);
    this.recordViewedCards();
    // Only the query param changes: the app may be served at a path of its
    // own, and a move to another route would draw the frame again.
    this.router.replaceWith({
      queryParams: { operatorModeState: this.serialize() },
    });
  }

  get hostModePrimaryCard(): string | null {
    return this._state.hostModePrimaryCard ?? null;
  }

  private getRealmURLFromItemId(itemId: string): string {
    try {
      return this.realm.realmOf(rri(itemId)) ?? this.realmURL;
    } catch (error) {
      return this.realmURL;
    }
  }

  get isViewingCardInCodeMode() {
    return (
      this._state.submode === Submodes.Code &&
      this._state.codePath?.endsWith('.json')
    );
  }

  /**
   * Determines if we're currently viewing a card in the playground panel
   */
  get isViewingCardInPlaygroundPanel(): boolean {
    return (
      this._state.submode === Submodes.Code &&
      this.moduleInspectorPanel === 'preview' &&
      !!this.playgroundPanelSelection?.cardId
    );
  }

  /**
   * Gets the current format being viewed for focus pill display
   */
  get currentViewingFormat(): Format | undefined {
    if (this.isViewingCardInCodeMode) {
      return this._state.cardPreviewFormat ?? 'isolated';
    } else if (this.isViewingCardInPlaygroundPanel) {
      return this.playgroundPanelSelection?.format ?? 'isolated';
    }
    return undefined;
  }

  getOpenCardIds(): RealmResourceIdentifier[] {
    if (this._state.submode === Submodes.Code) {
      let openCardsInCodeMode: RealmResourceIdentifier[] = [];
      if (this.playgroundPanelSelection) {
        openCardsInCodeMode.push(this.playgroundPanelSelection.cardId);
      }
      // Alternatively we may simply be looking at a card in code mode
      if (this.isViewingCardInCodeMode) {
        let cardId = rri(this._state.codePath!.replace(/\.json$/, ''));
        if (!openCardsInCodeMode.includes(cardId)) {
          openCardsInCodeMode.push(cardId);
        }
      }
      return openCardsInCodeMode;
    } else {
      // Interact mode
      return this.topMostStackItems()
        .filter((stackItem: StackItem) => stackItem)
        .map((stackItem: StackItem) => stackItem.id)
        .filter(Boolean) as RealmResourceIdentifier[];
    }
  }

  getOpenCards = restartableTask(async () => {
    let cardIds = this.getOpenCardIds();
    if (!cardIds) {
      return;
    }
    let cards = (await Promise.all(cardIds.map((id) => this.store.get(id))))
      .filter(Boolean)
      .filter(isCardInstance);
    return cards;
  });

  stackIsEmpty(stackIndex: number) {
    return this._state.stacks[stackIndex].length === 0;
  }

  shiftStack(stack: StackItem[], destinationIndex: number) {
    let stackItemsCopy = [...stack]; // The actions in the loop are mutating the stack items, so we need to make a copy to make sure to iterate over all items from the original stack

    stackItemsCopy.forEach((item) => {
      this.popItemFromStack(item.stackIndex);
      this.addItemToStack(
        item.clone({
          stackIndex: destinationIndex,
        }),
      );
    });

    return this.schedulePersist();
  }

  updateSubmode(submode: Submode) {
    this._state.submode = submode;
    this.schedulePersist();
  }

  async updateModuleInspectorView(view: ModuleInspectorView) {
    this._state.moduleInspector = view;
    this.moduleInspectorHistory[this._state.codePath ?? ''] = view;
    window.localStorage.setItem(
      ModuleInspectorSelections,
      JSON.stringify(this.moduleInspectorHistory),
    );
    this.schedulePersist();
  }

  async updateCodePathWithSelection({
    codeRef,
    localName,
    fieldName,
    onLocalSelection,
  }: {
    codeRef: CodeRef | undefined;
    localName: string | undefined;
    fieldName: string | undefined;
    onLocalSelection?: (name: string, fieldName?: string) => void;
  }) {
    //moving from one definition to another
    if (codeRef && isResolvedCodeRef(codeRef)) {
      //(possibly) in a different module
      this._state.codeSelection = codeRef.name;
      await this.updateCodePath(codeRef.module);
    } else if (
      codeRef &&
      'type' in codeRef &&
      codeRef.type === 'fieldOf' &&
      'card' in codeRef &&
      isResolvedCodeRef(codeRef.card)
    ) {
      this._state.fieldSelection = codeRef.field;
      this._state.codeSelection = codeRef.card.name;
      await this.updateCodePath(codeRef.card.module);
    } else if (localName && onLocalSelection) {
      //in the same module
      this._state.codeSelection = localName;
      this._state.fieldSelection = fieldName;
      this.schedulePersist();
      onLocalSelection(localName, fieldName);
    }
  }

  get codePathRelativeToRealm() {
    if (this._state.codePath && this.realmURL) {
      // The realm URL is in the spelling the realm advertises, which can be a
      // virtual alias of the URL the file is served from, so both sides are
      // compared in RRI form.
      let realmPath = new RealmPaths(
        ri(this.network.virtualNetwork.unresolveURL(this.realmURL)),
      );
      let codePath = this._state.codePath;
      if (realmPath.inRealm(codePath)) {
        try {
          return realmPath.local(codePath);
        } catch (err: any) {
          if (err.status === 404) {
            return undefined;
          }
          throw err;
        }
      }
    }

    return undefined;
  }

  private get codePathURL(): URL | null {
    let codePath = this._state.codePath;
    return codePath ? this.network.virtualNetwork.toURL(codePath) : null;
  }

  private toCodePathRRI(codePath: string): RealmResourceIdentifier {
    return this.network.virtualNetwork.unresolveURL(
      this.network.virtualNetwork.toURL(codePath).href,
    );
  }

  onFileSelected = async (entryPath: LocalPath) => {
    let fileUrl = new RealmPaths(ri(this.realmURL)).fileRRI(entryPath);
    await this.updateCodePath(fileUrl);
  };

  // Opens a realm file in code mode. The file is resolved before the submode
  // changes, so code mode never shows the previous file first.
  openFileInCodeMode = async (url: string) => {
    if (this.workspaceChooserOpened) {
      this.closeWorkspaceChooser();
    }
    if (
      this._state.submode === Submodes.Code &&
      this.toCodePathRRI(url) === this._state.codePath
    ) {
      return;
    }
    await this.updateCodePath(rri(url));
    this.updateSubmode(Submodes.Code);
  };

  async updateCodePath(
    codePath: RealmResourceIdentifier | URL | null,
    moduleInspectorView?: ModuleInspectorView,
  ) {
    let codePathURL =
      typeof codePath === 'string'
        ? this.network.virtualNetwork.toURL(codePath)
        : codePath;
    let canonicalCodePath = await this.determineCanonicalCodePath(codePathURL);
    this._state.codePath = canonicalCodePath
      ? this.toCodePathRRI(canonicalCodePath.href)
      : null;
    this.updateOpenDirsForNestedPath();
    this.schedulePersist();

    moduleInspectorView =
      moduleInspectorView ??
      this.moduleInspectorHistory[this._state.codePath ?? ''] ??
      DEFAULT_MODULE_INSPECTOR_VIEW;

    this.updateModuleInspectorView(moduleInspectorView);

    this.specPanelService.setSelection(null);
  }

  persistModuleInspectorView(
    codePath: string | null,
    moduleInspector: ModuleInspectorView,
  ) {
    if (codePath) {
      this.moduleInspectorHistory[
        this.network.virtualNetwork.unresolveURL(codePath)
      ] = moduleInspector;
      window.localStorage.setItem(
        ModuleInspectorSelections,
        JSON.stringify(this.moduleInspectorHistory),
      );
    }
  }

  private async determineCanonicalCodePath(codePath: URL | null) {
    if (!codePath) {
      return codePath;
    }

    let response;
    try {
      response = await this.network.authedFetch(codePath, {
        method: 'HEAD',
        headers: { Accept: SupportedMimeType.CardSource },
      });

      if (response.ok) {
        return new URL(response.url);
      }

      return codePath;
    } catch (_e) {
      return codePath;
    }
  }

  replaceCodePath(codePath: URL | null) {
    // replace history explicitly
    // typically used when, serving a redirect in the code path
    // solve UX issues with back button referring back to request url of redirect
    // when it should refer back to the previous code path
    this._state.codePath = codePath ? this.toCodePathRRI(codePath.href) : null;
    this.recordViewedCards();
    this.router.replaceWith('index-root', {
      queryParams: {
        operatorModeState: this.serialize(),
      },
    });
  }

  setCardTitle(url: string, title: string) {
    this.setCardTitleTask.perform(url, title);
  }

  // we use a task to organize simultaneous updates, otherwise you may get error
  // around updating a value previously used in a computation
  private setCardTitleTask = task(async (url: string, title: string) => {
    await Promise.resolve(); // wait 1 micro task
    this.cardTitles.set(url, title);
  });

  @cached
  get title() {
    if (this._state.submode === Submodes.Code) {
      return `${this.codePathRelativeToRealm} in ${
        this.realm.info(this.realmURL).name
      }`;
    } else {
      let itemForTitle = this.topMostStackItems().pop(); // top-most card of right stack
      return (
        (itemForTitle?.id ? this.cardTitles.get(itemForTitle.id) : 'Boxel') ??
        'Boxel'
      );
    }
  }

  private updateOpenDirsForNestedPath() {
    let localPath = this.codePathRelativeToRealm;

    if (localPath) {
      let segments = localPath.split('/').slice(0, -1).filter(Boolean);
      let accumulator: string[] = [];

      for (let segment of segments) {
        accumulator.push(segment);
        let dirPath = `${accumulator.join('/')}/`;

        if (!this.currentRealmOpenDirs.includes(dirPath)) {
          this.toggleOpenDir(dirPath);
        }
      }
    }
  }

  get currentRealmOpenDirs() {
    if (this.realmURL) {
      let currentRealmOpenDirs = this.openDirs.get(this.realmURL);

      if (currentRealmOpenDirs) {
        return currentRealmOpenDirs;
      }
    }

    return new TrackedArray([]);
  }

  updateFileView(fileView: FileView) {
    this._state.fileView = fileView;
    this.schedulePersist();
  }

  updateCardPreviewFormat(format: Format) {
    this._state.cardPreviewFormat = format;
    this.schedulePersist();
  }

  clearStacks() {
    this._state.stacks.splice(0);
    this.schedulePersist();
  }

  // when a stack item's card has been saved we need to update the URL to reflect the saved card's remote ID
  // TODO make test for reloading after card has been saved
  handleCardIdAssignment(localId: string) {
    if (
      this._state.stacks.find((stack) =>
        stack.find((item) => item.id === localId),
      )
    ) {
      this.schedulePersist();
    }
  }

  private schedulePersist() {
    // When multiple stack manipulations are bunched together in a loop, for example when closing multiple cards in a loop,
    // we get into a async race condition where the change to cardController.operatorModeState will reload the route and
    // restore the state from the query param in a way that is out of sync with the state in the service. To avoid this,
    // we do the change to the query param only after all modifications to the state have been rendered.
    scheduleOnce('afterRender', this, this.persist);
  }

  private persist() {
    if (this.isDestroyed) {
      return;
    }
    this.recordViewedCards();
    this.operatorModeController.operatorModeState = this.serialize();
    // This sets the title of the document for it's appearance in the browser
    // history (which needs to happen after the history pushState)--the
    // afterRender is the perfect place for this
    document.title = this.title;
  }

  // Serialized POJO version of state, with only cards that have been saved.
  // The state can have cards that have not been saved yet, for example when
  // clicking on "Create New" in linked card editor. Here we want to draw a boundary
  // between navigable states in the query parameter
  rawStateWithSavedCardsOnly() {
    let trail = [
      this._state.hostModePrimaryCard,
      ...this._state.hostModeStack.map((item) => item),
    ].filter(Boolean) as string[];
    let state: SerializedState = {
      stacks: [],
      submode: this._state.submode,
      codePath: this._state.codePath ?? undefined,
      trail,
      fileView: this._state.fileView?.toString() as FileView,
      openDirs: Object.fromEntries(this._state.openDirs.entries()),
      codeSelection: this._state.codeSelection,
      fieldSelection: this._state.fieldSelection,
      moduleInspector: this._state.moduleInspector,
      cardPreviewFormat: this._state.cardPreviewFormat,
    };
    if (this._state.aiAssistantOpen) {
      state.aiAssistantOpen = this._state.aiAssistantOpen;
    }
    if (this._state.workspaceChooserOpened) {
      state.workspaceChooserOpened = this._state.workspaceChooserOpened;
    }

    for (let stack of this._state.stacks) {
      let serializedStack: SerializedStack = [];
      for (let item of stack) {
        if (
          item.format !== 'isolated' &&
          item.format !== 'edit' &&
          item.format !== 'head'
        ) {
          throw new Error(`Unknown format for card on stack ${item.format}`);
        }
        if (item.id) {
          let instance =
            this.store.peek(item.id) ??
            this.store.peek(item.id, { type: 'file-meta' });
          if (!isLocalId(item.id) || instance?.id) {
            serializedStack.push({
              id: instance?.id ?? item.id,
              format: item.format,
              type: item.type === 'card' ? undefined : item.type,
              useBaseTemplate: item.useBaseTemplate ?? undefined,
            });
          }
        }
      }
      state.stacks.push(serializedStack);
    }

    let expandedStackItem = this.serializedExpandedStackItem;
    if (expandedStackItem) {
      state.expandedStackItem = expandedStackItem;
    }

    return state;
  }

  // Stringified JSON version of state, with only cards that have been saved, used for the query param
  serialize(): string {
    return stringify(this.rawStateWithSavedCardsOnly())!;
  }

  createStackItem(
    id: string,
    stackIndex: number,
    format: 'isolated' | 'edit' = 'isolated',
    relationshipContext?: {
      fieldName?: string;
      fieldType?: 'linksTo' | 'linksToMany';
    },
    type?: StackItemType,
  ) {
    let stackItem = new StackItem({
      id,
      stackIndex,
      format,
      relationshipContext,
      type,
    });
    return stackItem;
  }

  // Deserialize a stringified JSON version of OperatorModeState into a Glimmer tracked object
  // so that templates can react to changes in stacks and their items
  deserialize(rawState: SerializedState): OperatorModeState {
    this.expandedStackItems.clear();

    let openDirs = new TrackedMap<string, string[]>(
      Object.entries(rawState.openDirs ?? {}).map(([realmURL, dirs]) => [
        realmURL,
        new TrackedArray(dirs),
      ]),
    );

    let newState: OperatorModeState = new TrackedObject({
      stacks: new TrackedArray([]),
      submode: rawState.submode ?? Submodes.Interact,
      codePath: rawState.codePath
        ? this.toCodePathRRI(rawState.codePath)
        : null,
      hostModePrimaryCard: rawState.trail?.[0]?.replace(/\.json$/, '') ?? null,
      hostModeStack: new TrackedArray(
        rawState.trail
          ?.slice(1, rawState.trail?.length)
          .map((item) => item.replace(/\.json$/, '')) ?? [],
      ),
      fileView: rawState.fileView ?? 'inspector',
      openDirs,
      codeSelection: rawState.codeSelection,
      fieldSelection: rawState.fieldSelection,
      aiAssistantOpen:
        rawState.aiAssistantOpen ?? readPersistedAiAssistantOpen(),
      moduleInspector:
        rawState.moduleInspector ?? DEFAULT_MODULE_INSPECTOR_VIEW,
      cardPreviewFormat: rawState.cardPreviewFormat ?? 'isolated',
      workspaceChooserOpened: rawState.workspaceChooserOpened ?? false,
    });

    if (rawState.codePath && rawState.moduleInspector) {
      this.persistModuleInspectorView(
        rawState.codePath,
        rawState.moduleInspector,
      );
    }

    let stackIndex = 0;
    for (let stack of rawState.stacks) {
      let newStack: Stack = new TrackedArray([]);
      for (let item of stack) {
        let { format } = item;
        newStack.push(
          new StackItem({
            id: item.id,
            format,
            stackIndex,
            type: item.type,
            useBaseTemplate: item.useBaseTemplate,
            opening: new StackItemOpening(true),
          }),
        );
      }
      newState.stacks.push(newStack);
      stackIndex++;
    }

    let expandedStackItem = rawState.expandedStackItem;
    if (expandedStackItem) {
      let stack = newState.stacks[expandedStackItem.stackIndex];
      let item = stack?.find(
        (candidate) => candidate.id === expandedStackItem.id,
      );
      if (item) {
        this.expandedStackItems.set(item.instanceId, true);
      }
    }

    return newState;
  }

  private get serializedExpandedStackItem():
    | SerializedExpandedStackItem
    | undefined {
    for (let [stackIndex, stack] of this._state.stacks.entries()) {
      for (let item of stack) {
        if (item.id && this.expandedStackItems.has(item.instanceId)) {
          return {
            id: item.id,
            stackIndex,
          };
        }
      }
    }

    return undefined;
  }

  get openDirs() {
    return this._state.openDirs ?? new TrackedMap();
  }

  toggleOpenDir = (entryPath: string): void => {
    if (!this.realmURL) {
      return;
    }

    let dirPath = normalizeDirPath(entryPath);
    let dirs = this.currentRealmOpenDirs.slice();
    let index = dirs.indexOf(dirPath);

    if (index !== -1) {
      dirs.splice(index, 1);
    } else {
      dirs.push(dirPath);
    }

    this.openDirs.set(this.realmURL, new TrackedArray(dirs));
    this.schedulePersist();
  };

  private get readyFile() {
    if (isReady(this.openFile.current)) {
      return this.openFile.current;
    }
    throw new Error(
      `cannot access file contents ${this._state.codePath} before file is open`,
    );
  }

  get openFileIsReady() {
    return isReady(this.openFile.current);
  }

  @cached
  get realmURL(): string {
    return this.openRealmURL ?? this.realm.defaultReadableRealm.path;
  }

  // The realm currently open: that of the open file, stack or host card, or
  // else of the workspace last opened. Undefined when there is none, where
  // `realmURL` falls back to a default realm.
  @cached
  get openRealmURL(): string | undefined {
    let { submode } = this._state;
    if (submode === Submodes.Code) {
      if (isReady(this.openFile.current)) {
        return this.readyFile.realmURL;
      }
    }

    // For interact mode, the idea of "current realm" is a bit abstract. the
    // realm background that you see in interact mode is the realm of the
    // bottom-most card in the stack. however you can have cards of differing
    // realms in the same stack and keep in mind you can have multiple stacks...
    if (submode === Submodes.Interact) {
      // Precedence rules for determining "current realm" for READ purposes:
      // 1. cardURL of the index card to determine current realm
      // 2. If no index card available, the realm of the top-most card
      let stack = this.rightMostStack(); // using right-most stack
      if (stack) {
        let cardId =
          stack[0]?.id &&
          this.realmServer.availableRealmIndexCardIds.includes(stack[0]?.id)
            ? stack[0].id
            : stack[stack.length - 1]?.id;
        if (cardId) {
          let realm = this.realm.url(cardId);
          if (realm) {
            return realm;
          }
        }
      }
    }

    // For host mode, determine realm from hostModePrimaryCard using availableRealmIndexCardIds
    if (submode === Submodes.Host) {
      // Check if hostModePrimaryCard is an available realm index card
      // If hostModePrimaryCard is not an index card, try to find the realm from the card's realm
      if (this._state.hostModePrimaryCard) {
        let cardId = this._state.hostModePrimaryCard.replace(/\.json$/, '');
        let realm = this.realm.url(cardId);
        if (realm) {
          return realm;
        }
      }
    }

    return this.cachedRealmURL?.href;
  }

  get currentRealmInfo() {
    return this.realm.info(this.realmURL);
  }

  // Whether to offer code mode on `url`, or on the current realm when there is
  // no `url` or it is the local id of a card that has no URL yet. Code mode
  // edits a realm's modules and browses its file tree, and a realm serves
  // those only to a caller its own permissions let read it: no policy grant
  // reaches them. A user who reaches the realm only through grants would find
  // its file tree and modules refused, so code mode is not offered to them.
  codeSubmodeOffered = (url: string | undefined): boolean => {
    return this.realm.canRead(url && !isLocalId(url) ? url : this.realmURL);
  };

  // The realm a card lands in when it is created without naming one: the open
  // workspace when this session can write to it, and otherwise the realm the
  // session writes to by default. The store's create, a class-scoped
  // operation and the capability check for that operation all read this, so
  // the three agree on where such a card lands. Unlike `getWritableRealmURL`,
  // an open workspace this session can't write to does not fall back to the
  // workspace opened before it. Where nothing on screen names a realm, the
  // open workspace is the one last opened, as `openRealmURL` reads it; where
  // none has been opened, as on a published site, this is the default.
  get defaultCreateRealmURL(): string | undefined {
    let open = this.openRealmURL;
    if (open && this.realm.canWrite(open)) {
      return open;
    }
    return this.realm.defaultWritableRealm?.path;
  }

  getWritableRealmURL = (preferredURLs: string[] = []) => {
    // Optional `preferredURLs` argument with highest priority with fallback options below
    // Precedence rules for determining "current realm" for WRITE purposes:
    // 1. cardURL of the index card to determine current realm
    // 2. If no index card available, the realm of the top-most card if the realm is writable.
    // 3. Otherwise, fallback to the last opened writable realm, especially if the opening click is from dashboard.
    let urlsToCheck = [
      ...preferredURLs,
      this.realmURL,
      this.cachedRealmURL?.href,
    ].filter(Boolean) as string[];

    let foundURL = urlsToCheck.find((url) => this.realm.canWrite(url));

    if (foundURL) {
      return new URL(this.realm.url(foundURL)!);
    }

    if (this.realm.defaultWritableRealm) {
      return new URL(this.realm.defaultWritableRealm.path);
    }

    return undefined; // no writable realm found
  };

  subscribeToOpenFileStateChanges(subscriber: OpenFileSubscriber) {
    this.openFileSubscribers.push(subscriber);
  }

  unsubscribeFromOpenFileStateChanges(subscriber: OpenFileSubscriber) {
    let subscriberIndex = this.openFileSubscribers.indexOf(subscriber);

    if (subscriberIndex > -1) {
      this.openFileSubscribers.splice(subscriberIndex, 1);
    }
  }

  openFile = maybe(this, (context: object) => {
    let codePath = this.codePathURL;

    if (!codePath) {
      return undefined;
    }

    return file(context, () => ({
      url: codePath!.href,
      onStateChange: (state: FileResource['state']) => {
        if (state === 'ready') {
          this.cachedRealmURL = new URL(this.readyFile.realmURL);
          this.updateOpenDirsForNestedPath();
          // the file can finish loading mid-render, and Recents is read in
          // that same render
          schedule('afterRender', () => this.recordViewedCards());
        }

        this.openFileSubscribers.forEach((subscriber) =>
          subscriber.onStateChange(state),
        );
      },
      onRedirect: (url: string) => {
        if (!url) {
          return;
        }
        this.replaceCodePath(new URL(url));
      },
    }));
  });

  openCardInInteractMode(
    id: string,
    format: Format = 'isolated',
    type: StackItemType = 'card',
  ) {
    this.clearStacks();
    // Determine realm URL. If id is a localId, look up the instance in the store to read its realm.
    let realmHref: string | undefined;
    if (isLocalId(id)) {
      let instance = this.store.peek(id);
      if (instance && isCardInstance(instance)) {
        realmHref = (instance as any)[realmURLSymbol]?.href;
      }
    } else {
      realmHref = this.realm.url(id) ?? undefined;
    }
    if (!realmHref) {
      // Fallback to default readable realm so UI still opens; this should be unusual.
      realmHref = this.realm.defaultReadableRealm.path;
    }
    if (!realmHref.endsWith('/')) {
      realmHref = realmHref + '/';
    }
    let indexItem = new StackItem({
      id: `${realmHref}index`,
      stackIndex: 0,
      format: 'isolated',
      type: 'card',
    });
    let newItem = new StackItem({
      id, // keep provided id (may be localId) so later replacement on save works
      stackIndex: 0,
      format,
      type,
    });
    this.addItemToStack(indexItem);
    this.addItemToStack(newItem);
    this.updateSubmode(Submodes.Interact);
  }

  openWorkspaceChooser() {
    this._state.workspaceChooserOpened = true;
    this.schedulePersist();
  }

  // Leaves a workspace that was removed while on screen, for the dashboard,
  // in interact mode as opening a workspace does. With nothing open, the
  // current realm falls back to the workspace last opened, so that is
  // forgotten too. It is cleared first: `openRealmURL` doesn't track it, and
  // recomputes only when the stacks, code path or submode change.
  async leaveRemovedWorkspace() {
    this.cachedRealmURL = null;
    this.clearStacks();
    await this.updateCodePath(null);
    this.updateSubmode(Submodes.Interact);
    this.openWorkspaceChooser();
  }

  // Forgets a removed workspace as the one last opened, whether or not it was
  // on screen, so the current realm can't fall back to it once nothing else
  // is open. Off screen, `openRealmURL` reads another source and reads this
  // again on its next recompute.
  forgetRemovedWorkspace(realmIdentifier: RealmIdentifier) {
    let removedHref = ensureTrailingSlash(
      this.network.virtualNetwork.toURL(realmIdentifier).href,
    );
    if (this.cachedRealmURL?.href === removedHref) {
      this.cachedRealmURL = null;
    }
  }

  closeWorkspaceChooser() {
    this._state.workspaceChooserOpened = false;
    this.schedulePersist();
  }

  openWorkspace = async (realmUrl: string) => {
    // Ensure realmUrl has a trailing slash
    if (!realmUrl.endsWith('/')) {
      realmUrl = realmUrl + '/';
    }
    let id = rri(`${realmUrl}index`);
    let stackItem = new StackItem({
      id,
      format: 'isolated',
      stackIndex: 0,
      type: 'card',
    });
    this.clearStacks();
    this.addItemToStack(stackItem);

    let lastOpenedFile = this.recentFilesService.recentFiles.find(
      (file: RecentFile) => file.realmURL.href === realmUrl,
    );
    await this.updateCodePath(
      lastOpenedFile
        ? new URL(`${lastOpenedFile.realmURL}${lastOpenedFile.filePath}`)
        : id,
    );
    this.updateSubmode(Submodes.Interact);

    this._state.workspaceChooserOpened = false;
    this.cachedRealmURL = new URL(realmUrl);
  };

  get workspaceChooserOpened() {
    return this.state.workspaceChooserOpened ?? false;
  }

  set workspaceChooserOpened(workspaceChooserOpened: boolean) {
    this._state.workspaceChooserOpened = workspaceChooserOpened;
    this.schedulePersist();
  }

  // Opens the workspace chooser in this page's state without writing it to
  // the URL, for a page the index route is about to open it on: the route
  // writes the same state once it has booted the session. Until then the page
  // shows the chooser rather than an empty interact submode.
  showWorkspaceChooserBeforeBoot() {
    this._state.workspaceChooserOpened = true;
  }

  // Operator mode state is persisted in a query param, which lives in the index controller
  get operatorModeController(): IndexController {
    let controller = getOwner(this)!.lookup(
      'controller:index',
    ) as IndexController;

    return controller;
  }

  get moduleInspectorPanel() {
    return (
      JSON.parse(
        window.localStorage.getItem(ModuleInspectorSelections) ?? '{}',
      )[this._state.codePath ?? ''] ?? DEFAULT_MODULE_INSPECTOR_VIEW
    );
  }

  get playgroundPanelSelection(): PlaygroundSelection | undefined {
    if (this.moduleInspectorPanel === 'preview') {
      let playgroundSelections =
        this.playgroundPanelService.playgroundSelections ?? {};
      let selectedCodeRefUrl = this.codeSemanticsService.selectedCodeRef
        ? internalKeyFor(
            this.codeSemanticsService.selectedCodeRef!,
            undefined,
            this.network.virtualNetwork,
          )
        : null;
      if (selectedCodeRefUrl && playgroundSelections[selectedCodeRefUrl]) {
        return playgroundSelections[selectedCodeRefUrl];
      }
    }
    return undefined;
  }

  async getSummaryForAIBot(
    openCardIdsSet: Set<RealmResourceIdentifier> = new Set([
      ...this.getOpenCardIds(),
    ]),
  ): Promise<BoxelContext> {
    let codeMode: BoxelContext['codeMode'] = undefined;
    if (this._state.workspaceChooserOpened) {
      let userWorkspaces = this.realmServer.userRealmIdentifiers.map((url) => ({
        url,
        name: this.realm.info(url).name,
        type: 'user-workspace' as const,
      }));
      let catalogWorkspaces = this.realmServer.catalogRealmIdentifiers.map(
        (url) => ({
          url,
          name: this.realm.info(url).name,
          type: 'catalog-workspace' as const,
        }),
      );
      let result: BoxelContext = {
        agentId: this.matrixService.agentId,
        submode: 'workspace-chooser',
        debug: this.operatorModeController.debug,
        openCardIds: [],
        realmPrefixes: this.realmPrefixes,
        workspaces: [...userWorkspaces, ...catalogWorkspaces],
      };
      let errorsDisplayed = this.errorDisplay.getDisplayedErrors();
      if (errorsDisplayed.length) {
        result.errorsDisplayed = errorsDisplayed;
      }
      return result;
    }
    if (this._state.submode === Submodes.Code) {
      codeMode = {
        currentFile: this._state.codePath ?? undefined,
      };

      // Add selection range information when in code mode
      let selection = this.monacoService.getSelection();
      if (selection) {
        codeMode.selectionRange = {
          startLine: selection.startLineNumber,
          startColumn: selection.startColumn,
          endLine: selection.endLineNumber,
          endColumn: selection.endColumn,
        };
      }

      if (this.isViewingCardInCodeMode) {
        codeMode.moduleInspectorPanel = 'preview';
        codeMode.previewPanelSelection = {
          cardId: rri(this._state.codePath!.replace(/\.json$/, '')),
          format: this.currentViewingFormat ?? 'isolated',
        };
      } else {
        codeMode.moduleInspectorPanel = this.moduleInspectorPanel;
        codeMode.previewPanelSelection = this.playgroundPanelSelection
          ? {
              cardId: this.playgroundPanelSelection.cardId,
              format: this.currentViewingFormat!,
            }
          : undefined;
        codeMode.selectedCodeRef = this.codeSemanticsService.selectedCodeRef;
        codeMode.inheritanceChain =
          await this.codeSemanticsService.getInheritanceChain();

        // Include active spec ID when spec pane is active
        if (
          this.moduleInspectorPanel === 'spec' &&
          this.specPanelService.specSelection
        ) {
          codeMode.activeSpecId = this.specPanelService.specSelection;
        }
      }
    }

    let openCardIds = this.makeRemoteIdsList([...openCardIdsSet]);
    let realmUrl = this.realmURL;
    let realmPermissions = {
      canRead: this.realm.canRead(realmUrl),
      canWrite: this.realm.canWrite(realmUrl),
    };
    // A realm's policy decides only for a caller its permissions decline, so
    // it matters to the assistant only where the user can't write. The realm
    // refuses its config card to a caller its permissions don't let read, so
    // only a reader can learn which policy the realm names. The host can still
    // tell that a policy judges such a caller, if not which one, and the
    // Realm Runner serves them on the same sign (ADR 022 §1.8).
    let realmPolicy: RealmPolicyForContext | undefined;
    if (!realmPermissions.canWrite) {
      if (realmPermissions.canRead) {
        realmPolicy = await this.realmPolicyForAIBot(realmUrl);
      } else if (this.realm.admitsOnlyThroughPolicy(ri(realmUrl))) {
        realmPolicy = {};
      }
    }

    let result: BoxelContext = {
      agentId: this.matrixService.agentId,
      submode: this._state.submode,
      debug: this.operatorModeController.debug,
      openCardIds,
      realmPrefixes: this.realmPrefixes,
      realmUrl,
      realmPermissions,
      ...(realmPolicy ? { realmPolicy } : {}),
      codeMode,
    };
    let errorsDisplayed = this.errorDisplay.getDisplayedErrors();
    if (errorsDisplayed.length) {
      result.errorsDisplayed = errorsDisplayed;
    }
    if (
      result.realmPolicy?.rules &&
      new TextEncoder().encode(JSON.stringify(result)).length >
        MAX_CONTEXT_BYTES_WITH_POLICY_RULES
    ) {
      result.realmPolicy = { card: result.realmPolicy.card, tooLarge: true };
    }
    return result;
  }

  // The policy the realm's config names, with the rules the user can read on
  // it. Both cards are read through the store, and a read here takes no
  // reference. So a repeat read within a few minutes is served from the store,
  // while the store's sweep evicts the cards two to four minutes after they
  // were read, and the next read fetches them again. Until then the store
  // reloads a card on its realm's index event only while something else from
  // that realm is referenced, which a policy card in another realm usually
  // isn't. The rules the context carries can therefore lag an edit to the
  // policy by those few minutes, which an advisory note can bear: the realm
  // decides each invocation against the policy in force. Whatever can't be
  // read is left out rather than failing the message. A config card that
  // doesn't load leaves the context without a policy: it says nothing of
  // whether the realm names one, and the realms a user can only read mostly
  // name none, so the context claims a policy only where the host knows of
  // one. A policy card that doesn't load leaves its rules unknown.
  private async realmPolicyForAIBot(
    realmURL: string,
  ): Promise<RealmPolicyForContext | undefined> {
    let configId = new RealmPaths(ri(realmURL)).fileRRI('realm');
    let config = await this.storeGetQuietly(configId);
    // Read as the realm reads it, so a pointer the realm ignores names nothing.
    let pointer = isCardInstance(config)
      ? realmPolicyCardNamed(
          (config as RealmConfigCard).policy,
          this.network.virtualNetwork,
        )
      : undefined;
    if (!pointer) {
      return undefined;
    }
    let policyId = rri(pointer);
    let policy = await this.storeGetQuietly(policyId);
    if (!isCardInstance(policy)) {
      return { card: policyId };
    }
    let card = policy.id ? rri(policy.id) : policyId;
    // A rule whose type isn't a module and a name, and a grant that names no
    // operation, are left out: the realm compiles neither, so neither grants
    // anything.
    let policyRules: NonNullable<RealmPolicyForContext['rules']> = [];
    for (let policyRule of (policy as RealmPolicyCard).rules ?? []) {
      if (!policyRule?.targetType) {
        continue;
      }
      // A rule's type is stored as its author wrote it, so a relative module
      // is resolved against the policy card.
      let targetType = codeRefWithAbsoluteIdentifier(
        policyRule.targetType,
        card,
        undefined,
      );
      if (!isResolvedCodeRef(targetType)) {
        continue;
      }
      let rulePaths = pathLimit(policyRule.paths);
      if (rulePaths === 'invalid') {
        continue;
      }
      let grants = (policyRule.grants ?? []).flatMap((grant) => {
        if (!grant?.operation) {
          return [];
        }
        let paths = pathsUnderBoth(rulePaths, pathLimit(grant.paths));
        if (paths === 'none') {
          return [];
        }
        return [
          {
            operation: grant.operation,
            ...(grant.where?.source ? { where: grant.where.source } : {}),
            ...(paths ? { paths } : {}),
          },
        ];
      });
      if (grants.length > 0) {
        policyRules.push({ targetType, grants });
      }
    }
    return { card, rules: policyRules };
  }

  private async storeGetQuietly(id: RealmResourceIdentifier) {
    try {
      return await this.store.get(id);
    } catch {
      return undefined;
    }
  }

  // The identifiers in the AI context are RRIs, so the context carries the
  // URL each realm prefix stands for: the assistant reads files by URL.
  private get realmPrefixes(): Record<string, string> {
    let { virtualNetwork } = this.network;
    return Object.fromEntries(
      virtualNetwork
        .knownRealms()
        .map((prefix) => [prefix, virtualNetwork.toURLHref(prefix)]),
    );
  }

  private makeRemoteIdsList(
    ids: (RealmResourceIdentifier | undefined)[],
  ): RealmResourceIdentifier[] {
    return ids
      .map((id) => {
        if (!id) {
          return undefined;
        }
        if (isLocalId(id)) {
          let maybeInstance = this.store.peek(id);
          if (
            maybeInstance &&
            isCardInstance(maybeInstance) &&
            maybeInstance.id
          ) {
            return maybeInstance.id;
          } else {
            return undefined;
          }
        }
        return id;
      })
      .filter(Boolean) as RealmResourceIdentifier[];
  }
}

declare module '@ember/service' {
  interface Registry {
    'operator-mode-state-service': OperatorModeStateService;
  }
}
