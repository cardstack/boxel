import { hash } from '@ember/helper';
import { on } from '@ember/modifier';
import { action } from '@ember/object';
import { guidFor } from '@ember/object/internals';
import type Owner from '@ember/owner';

import { service } from '@ember/service';

import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';

import { Badge } from '@cardstack/pretui/components/badge';
import { ResizeHandle } from '@cardstack/pretui/components/resize-handle';
import { bool, eq, not } from '@cardstack/pretui/helpers';
import onClickOutside from 'ember-click-outside/modifiers/on-click-outside';
import { restartableTask, timeout } from 'ember-concurrency';

import { modifier } from 'ember-modifier';
import window from 'ember-window-mock';

import { Avatar, IconButton } from '@cardstack/boxel-ui/components';
import { cn, cssVar } from '@cardstack/boxel-ui/helpers';

import { BoxelIconWithText } from '@cardstack/boxel-ui/icons';

import { rri } from '@cardstack/runtime-common';
import type { ResolvedCodeRef } from '@cardstack/runtime-common';

import AiAssistantButton from '@cardstack/host/components/ai-assistant/button';

import AiAssistantPanel from '@cardstack/host/components/ai-assistant/panel';
import AiAssistantToast from '@cardstack/host/components/ai-assistant/toast';
import AccountMenu from '@cardstack/host/components/operator-mode/account-menu/account-menu';
import ProfileSettingsModal from '@cardstack/host/components/operator-mode/profile/profile-settings-modal';
import ProfileInfoPopover from '@cardstack/host/components/operator-mode/profile-info-popover';
import ENV from '@cardstack/host/config/environment';

import type IndexController from '@cardstack/host/controllers';
import { catalogRealmURL } from '@cardstack/host/lib/utils';

import { assertNever } from '@cardstack/host/utils/assert-never';
import {
  AiAssistantPanelWidth,
  LegacyAiAssistantPanelWidth,
} from '@cardstack/host/utils/local-storage-keys';
import type { SearchResultKind } from '@cardstack/host/utils/search/types';

import QuickLookMotion from '../ai-assistant/motion/quick-look-motion';
import AssistantQuickLook from '../ai-assistant/quick-look';

import SearchSheet, { SearchSheetModes } from '../search-sheet';

import SubmodeSwitcher, { Submodes } from '../submode-switcher';

import ChooseSubscriptionPlanModal from './choose-subscription-plan-modal';
import Dashboard from './dashboard';
import SectionRail from './dashboard/section-rail';
import DashboardSections from './dashboard/sections';

import { NotificationLayer } from './motion/notification-motion';
import NewFileButton, { type NewFileOptions } from './new-file-button';
import NotificationBell from './notifications/bell';
import NotificationPanel from './notifications/panel';
import OtherTabSwitched from './other-tab-switched';
import { focusTopCardIfFocusLost } from './stack-focus';

import type AccountMenuService from '../../services/account-menu';
import type AiAssistantPanelService from '../../services/ai-assistant-panel-service';
import type AssistantQuickLookService from '../../services/assistant-quick-look';
import type KeyNoticesService from '../../services/key-notices';
import type MatrixService from '../../services/matrix-service';
import type NotificationsService from '../../services/notifications';
import type OAuthProviderService from '../../services/oauth-provider';
import type OperatorModeStateService from '../../services/operator-mode-state-service';
import type RecentCardsService from '../../services/recent-cards-service';
import type SearchSheetStateService from '../../services/search-sheet-state';
import type StoreService from '../../services/store';
import type { SearchSheetMode } from '../search-sheet';
import type { Submode } from '../submode-switcher';

interface Signature {
  Element: HTMLDivElement;
  Args: {
    onSearchSheetOpened?: () => void;
    onSearchSheetClosed?: () => void;
    onCardSelectFromSearch?: (cardId: string, kind?: SearchResultKind) => void;
    selectedCardRef?: ResolvedCodeRef | undefined;
    newFileOptions?: NewFileOptions;
  };
  Blocks: {
    default: [
      {
        openSearchToPrompt: () => void;
        openSearchToResults: (term: string, typeRef?: ResolvedCodeRef) => void;
        updateSubmode: (submode: Submode) => void;
      },
    ];
    topBar: [];
  };
}

let handleWindowResizeModifier = modifier(
  (
    element: HTMLElement,
    [onWindowResize]: [(width: number, layoutWidth: number) => void],
  ) => {
    let updateWindowWidth = () => {
      let boundingClient = element.getBoundingClientRect();
      onWindowResize(boundingClient.width, element.offsetWidth);
    };
    updateWindowWidth();
    window.addEventListener('resize', updateWindowWidth);

    return () => {
      window.removeEventListener('resize', updateWindowWidth);
    };
  },
);

let captureElement = modifier(
  (element, [onInsert]: [(element: Element) => void]) => {
    onInsert(element);
  },
);

const COLLAPSED_TOP_BAR_BUTTONS_WIDTH_REM = 46;
const COLLAPSED_TOP_BAR_BUTTONS_NOT_EXPANDED_WIDTH_REM = 23;
// The assistant opens at 371px and can be dragged down to 320px: it is
// designed to read at 320 (narrow), 440 and 680 (wide).
const AI_PANEL_DEFAULT_WIDTH = 371;
const AI_PANEL_MIN_WIDTH = 320;
// The notifications' width and a card still wide enough to work in, in px.
const WIDE_ENOUGH_FOR_NOTIFICATIONS = 960;
// Beside the assistant, the main panel is at least 320px wide, so a wide
// assistant can't squeeze the dashboard or a stack past where its layout
// holds.
const MAIN_PANEL_MIN_WIDTH = 320;

function readSavedAiPanelWidth(): number | undefined {
  window.localStorage.removeItem(LegacyAiAssistantPanelWidth);
  let width = Number(window.localStorage.getItem(AiAssistantPanelWidth));
  return Number.isFinite(width) && width > 0 ? width : undefined;
}

export default class SubmodeLayout extends Component<Signature> {
  @tracked private searchSheetMode: SearchSheetMode = SearchSheetModes.Closed;
  @service declare private accountMenu: AccountMenuService;
  @tracked private currentWindowWidth = 0;
  // The layout's width in layout px, which a scaled ancestor doesn't change.
  // The assistant's width is set in these, and its resize handle reports in
  // them.
  @tracked private layoutWidth = 0;
  @tracked private savedAiPanelWidth = readSavedAiPanelWidth();
  private aiPanelId = `ai-assistant-panel-${guidFor(this)}`;

  // The redesigned account menu, which lists the other accounts this browser
  // keeps, replaces the profile popover while the account switcher is on.
  private get accountSwitcherOn(): boolean {
    return Boolean(ENV.featureFlags?.ACCOUNT_SWITCHER);
  }

  private get topBarButtonsCollapsed(): boolean {
    let rootFontSize = Number.parseFloat(
      getComputedStyle(document.documentElement).fontSize,
    );
    let threshold = this.operatorModeStateService.hasAnyStackItemExpanded
      ? COLLAPSED_TOP_BAR_BUTTONS_WIDTH_REM
      : COLLAPSED_TOP_BAR_BUTTONS_NOT_EXPANDED_WIDTH_REM;
    return this.currentWindowWidth <= threshold * rootFontSize;
  }

  private get submodeSwitcherCollapsed(): boolean {
    return (
      this.operatorModeStateService.hasAnyStackItemExpanded &&
      this.topBarButtonsCollapsed
    );
  }

  @service declare private operatorModeStateService: OperatorModeStateService;
  @service declare private matrixService: MatrixService;
  @service declare private keyNotices: KeyNoticesService;
  @service declare private notifications: NotificationsService;
  @service declare private oauthProvider: OAuthProviderService;
  @service declare private store: StoreService;
  @service declare private aiAssistantPanelService: AiAssistantPanelService;
  @service('assistant-quick-look')
  declare private quickLook: AssistantQuickLookService;
  @service declare private recentCardsService: RecentCardsService;
  @service('search-sheet-state')
  declare private searchSheetState: SearchSheetStateService;

  constructor(owner: Owner, args: Signature['Args']) {
    super(owner, args);
    // The profile menu offers Connected apps only while the realm server's
    // OAuth provider is on. Asking as the profile button renders means the
    // answer is in before the menu first opens, and the item doesn't appear
    // in a menu the user is already reading.
    void this.oauthProvider.check();
  }

  private searchElement: HTMLElement | null = null;
  private suppressSearchClose = false;
  declare private doSearch: (term: string, typeRef?: ResolvedCodeRef) => void;

  @action
  private storeExpandedCardHeaderElement(element: Element) {
    this.operatorModeStateService.expandedCardHeaderElement =
      element as HTMLElement;
  }

  onWindowResize = (windowWidth: number, layoutWidth: number) => {
    this.currentWindowWidth = windowWidth;
    this.layoutWidth = layoutWidth;
  };

  // A layout too narrow for both panels gives the assistant its minimum and
  // the main panel the rest.
  private get aiPanelMinWidth(): number {
    return this.layoutWidth
      ? Math.min(AI_PANEL_MIN_WIDTH, this.layoutWidth)
      : AI_PANEL_MIN_WIDTH;
  }

  private get aiPanelMaxWidth(): number | undefined {
    return this.layoutWidth
      ? Math.max(this.aiPanelMinWidth, this.layoutWidth - MAIN_PANEL_MIN_WIDTH)
      : undefined;
  }

  private fitAiPanelWidth(width: number): number {
    return Math.min(
      this.aiPanelMaxWidth ?? Infinity,
      Math.max(this.aiPanelMinWidth, width),
    );
  }

  // The saved width, or else 371px, as much of it as fits beside the main
  // panel. It follows the layout's width, and it isn't saved.
  private get aiPanelWidth(): number {
    return this.fitAiPanelWidth(
      this.savedAiPanelWidth ?? AI_PANEL_DEFAULT_WIDTH,
    );
  }

  // The open notifications stand beside what the main panel shows, which
  // narrows to make room. Too narrow for both, they lie over it instead.
  private get makesRoomForNotifications(): boolean {
    let assistant = this.aiAssistantPanelService.isOpen ? this.aiPanelWidth : 0;
    return (
      this.notifications.isOpen &&
      this.layoutWidth - assistant >= WIDE_ENOUGH_FOR_NOTIFICATIONS
    );
  }

  private get aiPanelWidthCss(): string {
    return `${this.aiPanelWidth}px`;
  }

  // Each open reads the saved width afresh, so a width saved in another tab
  // applies. It reads no tracked state, so it runs only when the assistant
  // opens.
  private readSavedAiPanelWidthOnOpen = modifier(() => {
    this.savedAiPanelWidth = readSavedAiPanelWidth();
  });

  // The observer reports after layout, never during a render.
  private reportAiPanelWidth = modifier((element: HTMLElement) => {
    let observer = new ResizeObserver(() => {
      this.aiAssistantPanelService.panelWidth = element.offsetWidth;
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
      queueMicrotask(() => {
        this.aiAssistantPanelService.panelWidth = 0;
      });
    };
  });

  // The handle reports only the widths the user sets.
  @action
  private resizeAiPanel(width: number) {
    this.savedAiPanelWidth = width;
    window.localStorage.setItem(AiAssistantPanelWidth, String(width));
  }

  // A double-click or Enter restores 371px, or as much of it as fits beside
  // the main panel. That cap is the app's choice, so a restore clears the
  // saved width instead of keeping the capped one the handle may report.
  // Whichever of the two listeners runs last, the width ends up cleared.
  @action
  private restoreAiPanelWidth(event: Event) {
    if (
      event instanceof KeyboardEvent &&
      (event.key !== 'Enter' || event.altKey || event.ctrlKey || event.metaKey)
    ) {
      return;
    }
    this.savedAiPanelWidth = undefined;
    window.localStorage.removeItem(AiAssistantPanelWidth);
  }

  // A layout no wider than the assistant's minimum leaves the main panel 0px
  // wide, but its controls would still take focus and reach a screen reader,
  // so it is inert while it has no width.
  private get mainPanelOutOfReach(): boolean {
    return (
      this.aiAssistantPanelService.isOpen &&
      this.layoutWidth > 0 &&
      this.layoutWidth <= AI_PANEL_MIN_WIDTH
    );
  }

  get operatorModeController(): IndexController {
    return this.operatorModeStateService.operatorModeController;
  }

  private get aiAssistantVisibilityClass() {
    return this.aiAssistantPanelService.isOpen
      ? 'ai-assistant-open'
      : 'ai-assistant-closed';
  }

  // The toast's "View in chat" can't open a panel while the assistant is
  // hidden. Each submode mounts its own toast, so a reply that arrives in host
  // submode is still toasted after leaving it, while unread and recent.
  private get hasOneToastArea(): boolean {
    return Boolean(ENV.featureFlags?.oneToastArea);
  }

  // The assistant's toast says it where there is one.
  private get hasUnseenReply(): boolean {
    return (
      this.hasOneToastArea &&
      !this.aiAssistantPanelService.isOpen &&
      Boolean(this.aiAssistantPanelService.unseenReply)
    );
  }

  // A reply that waits is in one of the sessions, so that one opens.
  private openAssistant = () => {
    if (this.hasUnseenReply) {
      this.aiAssistantPanelService.openUnseenReply();
    } else {
      this.aiAssistantPanelService.openPanel();
    }
  };

  private get isAiAssistantToastHidden() {
    return (
      this.aiAssistantPanelService.isOpen ||
      this.aiAssistantPanelService.isAiAssistantHidden
    );
  }

  private get allStackItems() {
    return this.operatorModeStateService.state?.stacks.flat() ?? [];
  }

  private get lastStackItem() {
    if (this.allStackItems.length <= 0) {
      return null;
    }
    return this.allStackItems[this.allStackItems.length - 1];
  }

  private get lastCardIdInRightMostStack() {
    let stackItem = this.lastStackItem;
    if (!stackItem) {
      return null;
    }
    return this.store.peek(stackItem.id)?.id;
  }

  // Switching to code mode opens the right-most stack's last card, or the
  // current realm when no card is open (see `updateSubmode`).
  private get codeSubmodeOffered() {
    return this.operatorModeStateService.codeSubmodeOffered(
      this.lastCardIdInRightMostStack ?? this.lastStackItem?.id,
    );
  }

  private get isToggleWorkspaceChooserDisabled() {
    return this.operatorModeStateService.state.stacks.length === 0;
  }

  @action private async updateSubmode(submode: Submode) {
    switch (submode) {
      case Submodes.Interact:
        await this.operatorModeStateService.updateCodePath(null);
        break;
      case Submodes.Code: {
        let lastId = this.lastCardIdInRightMostStack;
        let codePath = lastId
          ? rri(this.lastStackItem?.type === 'file' ? lastId : lastId + '.json')
          : null;
        await this.operatorModeStateService.updateCodePath(codePath);
        break;
      }
      case Submodes.Host: {
        let currentSubmode = this.operatorModeStateService.state.submode;

        if (currentSubmode === Submodes.Code) {
          // Check if current code path is a card instance ID
          let codePath = this.operatorModeStateService.state.codePath;
          if (codePath) {
            let cardId = codePath.replace(/\.json$/, '');
            let card = this.store.peek(cardId);

            if (card && this.isCardInstance(card)) {
              // Current code path is a card instance, use it directly
              this.operatorModeStateService.setHostModePrimaryCard(codePath);
            } else {
              // Current code path is a card definition, try to get card ID from playground panel
              let playgroundSelection =
                this.operatorModeStateService.playgroundPanelSelection;
              if (playgroundSelection?.cardId) {
                this.operatorModeStateService.setHostModePrimaryCard(
                  playgroundSelection.cardId + '.json',
                );
              } else {
                // Try to find any card instance related to this definition
                let relatedCardId =
                  await this.findRelatedCardInstance(codePath);
                if (relatedCardId) {
                  this.operatorModeStateService.setHostModePrimaryCard(
                    relatedCardId + '.json',
                  );
                } else {
                  this.operatorModeStateService.setHostModePrimaryCard();
                }
              }
            }
          } else {
            this.operatorModeStateService.setHostModePrimaryCard();
          }
        } else if (currentSubmode === Submodes.Interact) {
          this.operatorModeStateService.setHostModePrimaryCard(
            this.lastCardIdInRightMostStack
              ? this.lastCardIdInRightMostStack + '.json'
              : undefined,
          );
        }

        break;
      }
      default:
        throw assertNever(submode);
    }

    this.operatorModeStateService.updateSubmode(submode);
  }

  private isCardInstance(card: any): boolean {
    return card && typeof card === 'object' && 'id' in card && card.id;
  }

  private async findRelatedCardInstance(
    definitionPath: string,
  ): Promise<string | null> {
    try {
      // Try to find any card instance that adopts from this definition
      // This is a simplified approach - in a real implementation you might want to
      // search through recent cards or use a more sophisticated lookup
      let recentCards = this.recentCardsService.recentCards;

      for (let recentCard of recentCards) {
        let card = this.store.peek(recentCard.cardId);
        if (card && this.isCardInstance(card)) {
          // Check if this card adopts from the definition we're looking at
          // This is a simplified check - you might need more sophisticated logic
          let definitionName = definitionPath
            .split('/')
            .pop()
            ?.replace('.json', '');
          if (
            definitionName &&
            card.constructor.name === definitionName &&
            card.id
          ) {
            return card.id;
          }
        }
      }

      return null;
    } catch (error) {
      console.warn('Error finding related card instance:', error);
      return null;
    }
  }

  @action private closeSearchSheet() {
    if (this.suppressSearchClose) {
      return;
    }
    this.searchSheetMode = SearchSheetModes.Closed;
    this.args.onSearchSheetClosed?.();
  }

  @action private expandSearchToShowResults(_term: string) {
    this.searchSheetMode = SearchSheetModes.SearchResults;
  }

  @action private expandSearchOnFilterChange() {
    if (this.searchSheetMode === SearchSheetModes.SearchPrompt) {
      this.searchSheetMode = SearchSheetModes.SearchResults;
    }
  }

  @action private openSearchSheetToPrompt() {
    if (this.searchSheetMode === SearchSheetModes.Closed) {
      // Reopen straight to the results view when a search is persisted, so the
      // restored results are shown immediately rather than the compact prompt.
      // Gate on the service's own `hasActiveSearch` (term OR type OR realm) —
      // the same predicate that produces `mainQuery` — so a filter-only search
      // (e.g. code mode's "Find instances", which sets a type with no term)
      // reopens to its live results rather than the recents-only compact prompt.
      this.searchSheetMode = this.searchSheetState.hasActiveSearch
        ? SearchSheetModes.SearchResults
        : SearchSheetModes.SearchPrompt;
    }

    this.searchElement?.focus();
    this.args.onSearchSheetOpened?.();
  }

  @action private async handleCardSelectFromSearch(
    cardId: string,
    kind?: SearchResultKind,
  ) {
    this.args.onCardSelectFromSearch?.(cardId, kind);
    this.closeSearchSheet();
  }

  private get workspaceChooserOpened() {
    return this.operatorModeStateService.workspaceChooserOpened;
  }

  // Whether the dashboard covered the submode as it last rendered.
  #submodeCovered = false;

  // As the dashboard uncovers the submode, focus that went with the
  // dashboard goes to the top card.
  private uncoverSubmode = modifier(
    (_element: HTMLElement, [covered]: [boolean]) => {
      if (this.#submodeCovered && !covered) {
        focusTopCardIfFocusLost(this.operatorModeStateService);
      }
      this.#submodeCovered = covered;
    },
  );

  private set workspaceChooserOpened(workspaceChooserOpened: boolean) {
    this.operatorModeStateService.workspaceChooserOpened =
      workspaceChooserOpened;
  }

  @action private toggleWorkspaceChooser() {
    this.operatorModeStateService.workspaceChooserOpened =
      !this.operatorModeStateService.workspaceChooserOpened;
  }

  // The dashboard's sections, which the section rail lists.
  private dashboardSections = new DashboardSections();

  @action private toggleProfileSettings() {
    this.operatorModeStateService.toggleProfileSettings();

    this.accountMenu.close();
  }

  @action private toggleSubscriptionPlans() {
    this.isChooseSubscriptionPlanModalOpen =
      !this.isChooseSubscriptionPlanModalOpen;

    this.accountMenu.close();
  }

  @action private toggleProfileSummary() {
    this.accountMenu.toggle();
  }

  @action
  private storeSearchElement(element: HTMLElement) {
    this.searchElement = element;
    this.searchElement.focus();
  }
  @action
  private openSearchAndShowResults(term: string, typeRef?: ResolvedCodeRef) {
    this.doOpenSearchAndShowResults.perform(term, typeRef);
  }

  @action
  private setupSearch(
    doSearch: (term: string, typeRef?: ResolvedCodeRef) => void,
  ) {
    this.doSearch = doSearch;
  }

  private doOpenSearchAndShowResults = restartableTask(
    async (term: string, typeRef?: ResolvedCodeRef) => {
      this.suppressSearchClose = true;

      let wasClosed = this.searchSheetMode === SearchSheetModes.Closed;
      this.searchSheetMode = SearchSheetModes.SearchResults;
      this.searchElement?.focus();
      if (wasClosed) {
        this.args.onSearchSheetOpened?.();
      }
      this.doSearch(term, typeRef);

      // we need to prevent the onblur of the search sheet from triggering a
      // search sheet close from the click that actually triggered the search
      // sheet to show in the first place
      await timeout(250);
      this.suppressSearchClose = false;
    },
  );

  @tracked private isChooseSubscriptionPlanModalOpen = false;

  <template>
    {{! Quick Look covers the whole viewport and is modal: the layout under
        it is inert, so a screen reader or a shortcut can't reach it }}
    <div
      {{handleWindowResizeModifier this.onWindowResize}}
      class={{cn 'submode-layout' this.aiAssistantVisibilityClass}}
      inert={{if this.quickLook.current true}}
      data-test-submode-layout
      ...attributes
    >
      <div
        class={{cn
          'main-panel'
          makes-room-for-notifications=this.makesRoomForNotifications
        }}
        inert={{if this.mainPanelOutOfReach true}}
        data-test-main-panel
      >
        <div class='submode-layout-top-bar'>
          <IconButton
            @icon={{BoxelIconWithText}}
            @width='160px'
            @height='40px'
            disabled={{this.isToggleWorkspaceChooserDisabled}}
            class={{cn
              'workspace-button'
              workspace-button--dark=(not this.workspaceChooserOpened)
              workspace-button--chooser-open=this.workspaceChooserOpened
            }}
            {{on 'click' this.toggleWorkspaceChooser}}
            data-workspace-chooser-toggle
            data-test-workspace-chooser-toggle
          />
          {{#if (not this.workspaceChooserOpened)}}
            <SubmodeSwitcher
              class='submode-switcher'
              @isCollapsed={{this.submodeSwitcherCollapsed}}
              @submode={{this.operatorModeStateService.state.submode}}
              @codeSubmodeOffered={{this.codeSubmodeOffered}}
              @onSubmodeSelect={{this.updateSubmode}}
            />
            {{#if @newFileOptions}}
              <NewFileButton
                class='new-file-button'
                @dropdownOptions={{@newFileOptions}}
                @initiallyOpened={{bool
                  this.operatorModeStateService.state.newFileDropdownOpen
                }}
                @isCollapsed={{this.topBarButtonsCollapsed}}
              />
            {{/if}}
            {{#if (eq this.operatorModeStateService.state.submode 'interact')}}
              <div
                class={{cn
                  'expanded-card-header-slot'
                  has-expanded=this.operatorModeStateService.hasAnyStackItemExpanded
                }}
                data-test-expanded-card-header-slot
                {{captureElement this.storeExpandedCardHeaderElement}}
              ></div>
            {{/if}}
            {{yield to='topBar'}}
          {{/if}}

          {{#if this.notifications.isOn}}
            <NotificationBell class='top-bar-bell' />
          {{/if}}

          {{! How many key notices the user hasn't seen, as the profile
              menu's API Keys item shows too. }}
          <Badge
            class='profile-icon-badge'
            @circular={{true}}
            @count={{this.keyNotices.unread}}
            @label='unseen key notices'
            @invisible={{not this.keyNotices.unread}}
            data-test-profile-icon-key-notices-badge={{if
              this.keyNotices.unread
              'unread'
            }}
          >
            <button
              class='profile-icon-button'
              aria-expanded={{if
                this.accountSwitcherOn
                (if this.accountMenu.isOpen 'true' 'false')
              }}
              {{on 'click' this.toggleProfileSummary}}
              data-account-menu-button
              data-test-profile-icon-button
            >
              <Avatar
                @isReady={{this.matrixService.profile.isLoaded}}
                @userId={{this.matrixService.userId}}
                @displayName={{this.matrixService.profile.displayName}}
              />
            </button>
          </Badge>
        </div>
        {{! Ahead of the page, so Tab reaches the rail right after the top
            bar, as it reads. }}
        {{#if this.workspaceChooserOpened}}
          <SectionRail @sections={{this.dashboardSections}} />
          <div class='workspace-overlay'>
            <Dashboard
              @sections={{this.dashboardSections}}
              @catalogRealmURL={{(catalogRealmURL)}}
            />
          </div>
        {{/if}}

        {{! The dashboard covers the submode, which stays rendered under it
            so closing the dashboard returns to it as it was. Meanwhile it is
            inert, so focus, the pointer and a screen reader can't reach it. }}
        <div
          class='submode-content'
          inert={{if this.workspaceChooserOpened true}}
          {{this.uncoverSubmode this.workspaceChooserOpened}}
        >
          {{yield
            (hash
              openSearchToPrompt=this.openSearchSheetToPrompt
              openSearchToResults=this.openSearchAndShowResults
              updateSubmode=this.updateSubmode
            )
          }}
        </div>
        {{#if @onCardSelectFromSearch}}
          <SearchSheet
            @mode={{this.searchSheetMode}}
            @onSetup={{this.setupSearch}}
            @onBlur={{this.closeSearchSheet}}
            @onCancel={{this.closeSearchSheet}}
            @onFocus={{this.openSearchSheetToPrompt}}
            @onSearch={{this.expandSearchToShowResults}}
            @onCardSelect={{this.handleCardSelectFromSearch}}
            @onInputInsertion={{this.storeSearchElement}}
            @onFilterChange={{this.expandSearchOnFilterChange}}
          />
        {{/if}}
        {{#unless this.hasOneToastArea}}
          <AiAssistantToast
            @hide={{this.isAiAssistantToastHidden}}
            @onViewInChatClick={{this.aiAssistantPanelService.openPanel}}
          />
        {{/unless}}
        {{#unless this.aiAssistantPanelService.isAiAssistantHidden}}
          <AiAssistantButton
            class='chat-btn'
            @isActive={{this.aiAssistantPanelService.isOpen}}
            @hasUnseenReply={{this.hasUnseenReply}}
            {{on
              'click'
              (if
                this.aiAssistantPanelService.isOpen
                this.aiAssistantPanelService.closePanel
                this.openAssistant
              )
            }}
          />
        {{/unless}}
        {{#if this.notifications.isOn}}
          <NotificationLayer>
            {{#if this.notifications.isOpen}}
              <NotificationPanel class='notification-panel' />
            {{/if}}
          </NotificationLayer>
        {{/if}}
        {{#if this.accountMenu.isOpen}}
          {{#if this.accountSwitcherOn}}
            <AccountMenu
              {{onClickOutside
                this.toggleProfileSummary
                exceptSelector='.profile-icon-button, [data-account-menu-opener]'
              }}
              @toggleProfileSettings={{this.toggleProfileSettings}}
              @toggleSubscriptionPlans={{this.toggleSubscriptionPlans}}
            />
          {{else}}
            <ProfileInfoPopover
              {{onClickOutside
                this.toggleProfileSummary
                exceptSelector='.profile-icon-button'
              }}
              @toggleProfileSettings={{this.toggleProfileSettings}}
              @toggleSubscriptionPlans={{this.toggleSubscriptionPlans}}
            />
          {{/if}}
        {{/if}}
      </div>
      {{#if this.aiAssistantPanelService.isOpen}}
        <div
          class='ai-assistant-column'
          style={{cssVar ai-assistant-column-width=this.aiPanelWidthCss}}
          data-theme='dark'
          {{this.readSavedAiPanelWidthOnOpen}}
          {{this.reportAiPanelWidth}}
        >
          <ResizeHandle
            class='ai-assistant-resize-handle'
            @size={{this.aiPanelWidth}}
            @min={{this.aiPanelMinWidth}}
            @max={{this.aiPanelMaxWidth}}
            @defaultSize={{AI_PANEL_DEFAULT_WIDTH}}
            @onSizeChange={{this.resizeAiPanel}}
            @placement='start'
            @label='Resize AI Assistant'
            @controls={{this.aiPanelId}}
            {{on 'dblclick' this.restoreAiPanelWidth}}
            {{on 'keydown' this.restoreAiPanelWidth}}
            data-test-ai-assistant-resize-handle
          />
          <AiAssistantPanel
            @onClose={{this.aiAssistantPanelService.closePanel}}
            @selectedCardRef={{@selectedCardRef}}
            id={{this.aiPanelId}}
            class={{cn
              'ai-assistant-panel'
              left-border=this.workspaceChooserOpened
            }}
          />
        </div>
      {{/if}}
    </div>
    {{! the assistant's Quick Look, over the whole viewport (motion/) }}
    <QuickLookMotion>
      <AssistantQuickLook />
    </QuickLookMotion>

    {{#if this.operatorModeStateService.profileSettingsOpen}}
      <ProfileSettingsModal
        @toggleProfileSettings={{this.toggleProfileSettings}}
      />
    {{/if}}

    <OtherTabSwitched />
    <ChooseSubscriptionPlanModal
      @isModalOpen={{this.isChooseSubscriptionPlanModalOpen}}
      @onClose={{this.toggleSubscriptionPlans}}
    />

    <style scoped>
      /* Covers the stacks with the dashboard, which fills it. */
      .workspace-overlay {
        display: grid;
        /* Tracks no bigger than the overlay, so a tall dashboard scrolls
           inside it instead of growing past it. */
        grid-template: minmax(0, 1fr) / minmax(0, 1fr);
        position: absolute;
        height: 100%;
        width: 100%;
        background-color: var(--host-dashboard-background);
        z-index: var(--host-workspace-chooser-z-index);
      }
      /* Only carries the inert state, so it lays out nothing itself. */
      .submode-content {
        display: contents;
      }
      .submode-layout {
        --submode-bar-item-border-radius: var(--boxel-border-radius);
        --boxel-icon-button-width: var(--container-button-size);
        --boxel-icon-button-height: var(--container-button-size);
        /* to the middle of the buttons in a stack card's header */
        --notification-clearance: 1.5rem;
        position: relative;
        display: flex;
        height: 100%;
        z-index: 0;
      }

      /* Takes the width the assistant leaves. */
      .main-panel {
        flex: 1;
        min-width: 0;
        overflow: hidden;
        display: flex;
        flex-direction: column;
        position: relative;
      }

      .ai-assistant-column {
        position: relative;
        flex: none;
        width: var(--ai-assistant-column-width);
        max-width: 100%;
      }

      /* On the assistant's edge, above the panel, about as wide as the
         panel's left padding. It stays inside the assistant: reaching over
         the main panel, it would cover a scrollbar. */
      .ai-assistant-resize-handle {
        --pretui-resize-handle-size: 1rem;
        position: absolute;
        inset-block: 0;
        inset-inline-start: 0;
        z-index: calc(var(--host-ai-panel-z-index) + 1);
      }

      .ai-assistant-open {
        grid-template-columns: 1.5fr 0.5fr;
      }

      .chat-btn {
        position: absolute;
        bottom: var(--operator-mode-spacing);
        right: var(--operator-mode-spacing);
        background-color: var(--boxel-ai-purple);
        box-shadow: var(--submode-bar-item-box-shadow);
        z-index: var(--host-ai-panel-button-z-index);
      }

      .ai-assistant-panel {
        z-index: var(--host-ai-panel-z-index);
      }

      .submode-layout-top-bar {
        position: relative;
        width: 100%;
        max-width: 100%;
        container-type: inline-size;
        /* Lock outer box to exactly var(--stack-padding-top) — the
           same value the stack's cards wrapper (.stack-cards in
           stack.gts) uses for its top margin. Any content the bar contains (workspace button,
           submode switcher, portaled expanded-card-header pill,
           etc.) renders WITHIN this fixed height; nothing the slot
           contents do can push the bar taller. This is what lets
           interact-expanded card positioning match host-mode pixel
           for pixel — both card-tops sit at y = stack-padding-top
           and the bar is guaranteed to occupy that exact space. */
        height: var(--stack-padding-top);
        box-sizing: border-box;
        padding: var(--operator-mode-spacing);
        z-index: var(--host-top-bar-z-index);

        display: flex;
        align-items: center;
        gap: var(--operator-mode-spacing);
      }

      /* Slot for the expanded stack-item's CardHeader pill. When a
         card is expanded, stack-item portals its CardHeader here via
         the in-element block helper. The slot grows to take available
         space (so the pill can stretch to ~800px) and centers the
         pill horizontally — same horizontal position the stack card
         would occupy below. When no card is expanded, the slot is
         empty (zero rendered children). */
      .expanded-card-header-slot {
        flex: 1;
        display: flex;
        align-items: center;
        justify-content: center;
        min-width: 0;
        max-width: 50rem; /* same as `stackItemMaxWidth` in stack-item.gts */
        margin: 0 auto;
      }

      .submode-switcher {
        border: none;
        border-radius: var(--submode-bar-item-border-radius);
        box-shadow: var(--submode-bar-item-box-shadow);
        outline: var(--submode-bar-item-outline);
      }
      .submode-switcher
        :deep(.submode-switcher-dropdown-trigger):focus:not(:focus-visible),
      .submode-switcher
        :deep(.submode-switcher-dropdown-trigger):focus:not(:disabled) {
        outline-offset: unset;
      }

      .new-file-button {
        border: none;
        border-radius: var(--submode-bar-item-border-radius);
        box-shadow: var(--submode-bar-item-box-shadow);
        flex-shrink: 0;
      }

      .profile-icon-button {
        --boxel-icon-button-width: var(--container-button-size);
        --boxel-icon-button-height: var(--container-button-size);
        /* Match the outline treatment used by the search and AI-assistant
           icon buttons (see .ai-assistant-button/search-sheet), instead of
           the Avatar component's default 2px solid white border. */
        --profile-avatar-icon-border: var(--boxel-border-flexible);

        background: none;

        padding: 0;

        border: none;
        border-radius: 50%;
        box-shadow: var(--submode-bar-item-box-shadow);
      }
      /* The badge wraps the button, so it is the top bar's item and carries
         its stacking. The button takes none of its own, which would lift the
         avatar over the badge's mark. */
      .profile-icon-badge {
        margin-left: auto;
        z-index: var(--host-profile-z-index);
      }
      .top-bar-bell {
        margin-left: auto;
      }
      .top-bar-bell ~ .profile-icon-badge {
        margin-left: 0;
      }

      /* Everything the main panel shows ends where the notifications begin. */
      .makes-room-for-notifications {
        --notification-room: calc(
          var(--host-notification-panel-width) + var(--operator-mode-spacing)
        );
      }
      .makes-room-for-notifications .workspace-overlay {
        padding-right: var(--notification-room);
        box-sizing: border-box;
      }
      /* Over the cards, it leaves the upper half of the top one's own buttons,
         so it stays close to the bell and they can still be clicked. */
      .notification-panel {
        --panel-clearance: var(--notification-clearance);
        /* the assistant's button, which stays in reach too */
        --panel-bottom-clearance: calc(
          var(--container-button-size) + var(--operator-mode-spacing)
        );
        pointer-events: auto;
        position: absolute;
        top: calc(var(--stack-padding-top) + var(--panel-clearance));
        right: var(--operator-mode-spacing);
        max-height: calc(
          100% - var(--stack-padding-top) - var(--panel-clearance) -
            var(--panel-bottom-clearance) - var(--operator-mode-spacing)
        );
        transform-origin: top right;
      }
      .makes-room-for-notifications .notification-panel {
        --panel-clearance: 0rem;
      }

      .workspace-button {
        --icon-color: var(--boxel-highlight);
        --icon-text-color: var(--boxel-light);
        --boxel-icon-button-width: 160px;
        --boxel-icon-button-height: 40px;

        border: none;
        border-radius: var(--submode-bar-item-border-radius);
        flex-shrink: 0;
        position: relative;
      }

      .workspace-button :deep(svg) {
        position: absolute;
        left: 0;
        max-width: unset;
      }

      .workspace-button:focus:not(:focus-visible) {
        outline-offset: unset;
      }
      .workspace-button:focus:not(:disabled) {
        outline-offset: 1px;
      }
      .workspace-button--dark {
        --icon-bg-opacity: 1;
        --icon-color: var(--boxel-dark);
        --icon-bg-color: var(--boxel-highlight);
        --boxel-icon-button-width: 40px;
        outline: var(--submode-bar-item-outline);
        box-shadow: var(--submode-bar-item-box-shadow);
      }
      .workspace-button--dark:focus:not(:focus-visible) {
        outline: var(--submode-bar-item-outline);
        outline-offset: 0px;
      }
      .workspace-button--dark:focus:focus-visible {
        outline-width: 2px;
        outline-offset: 0px;
      }

      :deep(.open-search-field) {
        box-shadow: var(--submode-bar-item-box-shadow);
        outline: var(--submode-bar-item-outline);
      }

      @media (max-width: 26rem) {
        .expanded-card-header-slot:not(.has-expanded) {
          display: none;
        }
      }

      @media print {
        .submode-layout-top-bar {
          display: none;
        }
      }
    </style>
  </template>
}
