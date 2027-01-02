import { registerDestructor } from '@ember/destroyable';
import { action } from '@ember/object';
import type Owner from '@ember/owner';
import type RouterService from '@ember/routing/router-service';
import { service } from '@ember/service';

import { buildWaiter } from '@ember/test-waiters';
import { isTesting } from '@embroider/macros';
import Component from '@glimmer/component';
import { cached } from '@glimmer/tracking';

import { not } from '@cardstack/pretui/helpers';
import { task } from 'ember-concurrency';
import perform from 'ember-concurrency/helpers/perform';

import FromElseWhere from 'ember-elsewhere/components/from-elsewhere';

import { modifier } from 'ember-modifier';
import { provide } from 'ember-provide-consume-context';

import stringify from 'safe-stable-stringify';

import {
  CardContextName,
  CardSearchDefaultRealmContextName,
  GetCardContextName,
  GetCardsContextName,
  GetCardCollectionContextName,
  CommandContextName,
  type getCard as GetCardType,
  type Query,
  type RealmResourceIdentifier,
} from '@cardstack/runtime-common';

import AccountSwitchFailed from '@cardstack/host/components/matrix/account-switch-failed';
import ConfirmSignIn from '@cardstack/host/components/matrix/confirm-sign-in';
import SecureSignIn from '@cardstack/host/components/matrix/secure-sign-in';

import CodeSubmode from '@cardstack/host/components/operator-mode/code-submode';
import HostSubmode from '@cardstack/host/components/operator-mode/host-submode';
import InteractSubmode from '@cardstack/host/components/operator-mode/interact-submode';
import config from '@cardstack/host/config/environment';
import { getCardCollection } from '@cardstack/host/resources/card-collection';
import { getCard } from '@cardstack/host/resources/card-resource';

import type ActionFailuresService from '@cardstack/host/services/action-failures';
import type MarkdownEmbedChooserService from '@cardstack/host/services/markdown-embed-chooser';
import type MessageService from '@cardstack/host/services/message-service';

import { SourceChangedError } from '../../services/open-file-saves';
import CardChooserModal from '../card-chooser/modal';
import FileChooserModal from '../file-chooser/modal';
import HostToaster from '../host-toaster';
import MarkdownEmbedChooserModal from '../markdown-embed-chooser/modal';
import CardContextSearchResults from '../search/card-context-search-results';
import { Submodes } from '../submode-switcher';
import ToastArea from '../toast-area';

import CardHistory from './card-history';
import CreateListingModal from './create-listing-modal';
import LegacyWorkspaceNotice from './legacy-workspace-notice';
import OtherTabSwitched from './other-tab-switched';
import PolicyAuditConfirmationModal from './policy-audit-confirmation-modal';

import type CapabilitiesService from '../../services/capabilities';
import type CardService from '../../services/card-service';
import type MatrixService from '../../services/matrix-service';

import type {
  FileVersion,
  default as OpenFileSavesService,
} from '../../services/open-file-saves';
import type OperatorModeStateService from '../../services/operator-mode-state-service';
import type { SerializedState as OperatorModeSerializedState } from '../../services/operator-mode-state-service';
import type RealmServerService from '../../services/realm-server';
import type StoreService from '../../services/store';
import type ToolService from '../../services/tool-service';
import type { CardContext } from '@cardstack/base/card-api';
const waiter = buildWaiter('operator-mode-container:saveCard-waiter');

// Host chrome takes the theme contract from this stamp, not from :root, where
// a card's page-wide style can reach. <body> also holds the dropdown and
// tooltip containers (ADR 059 §1.1). Counted across containers, because a
// remount installs the new stamp before the old one tears down.
let chromeStampCount = 0;
let unstampedTheme: string | null = null;
const stampChromeTheme = modifier(() => {
  if (chromeStampCount++ === 0) {
    unstampedTheme = document.body.getAttribute('data-theme');
  }
  document.body.setAttribute('data-theme', 'light');
  return () => {
    if (--chromeStampCount > 0) {
      return;
    }
    if (unstampedTheme === null) {
      document.body.removeAttribute('data-theme');
    } else {
      document.body.setAttribute('data-theme', unstampedTheme);
    }
  };
});

interface Signature {
  Args: {
    onClose: () => void;
  };
  Element: HTMLElement;
}

export default class OperatorModeContainer extends Component<Signature> {
  @service declare private actionFailures: ActionFailuresService;
  @service declare private capabilities: CapabilitiesService;
  @service declare private cardService: CardService;
  @service declare matrixService: MatrixService;
  @service declare private openFileSaves: OpenFileSavesService;
  @service declare private operatorModeStateService: OperatorModeStateService;
  @service declare private messageService: MessageService;
  @service declare private markdownEmbedChooser: MarkdownEmbedChooserService;
  @service declare realmServer: RealmServerService;
  @service declare private toolService: ToolService;
  @service declare private store: StoreService;
  @service declare private router: RouterService;

  constructor(owner: Owner, args: Signature['Args']) {
    super(owner, args);
    this.messageService.register();

    registerDestructor(this, () => {
      this.operatorModeStateService.clearStacks();
    });
  }

  // Leave the "couldn't switch accounts" page: navigate to the workspace
  // chooser, which re-runs the index model hook and boots the still-intact
  // current account (it was never torn down on a redeem failure). The model hook
  // clears `accountSwitchFailed` once booted — clearing it here instead would
  // flash the login form while the boot is still in flight.
  @action
  private backToHome() {
    this.router.transitionTo('index-root', {
      queryParams: {
        operatorModeState: stringify({
          stacks: [],
          submode: Submodes.Interact,
          workspaceChooserOpened: true,
        } as OperatorModeSerializedState),
      },
    });
  }
  // Agree to the account a link's login token signs in as: the index model
  // hook runs again and switches to it. It clears `pendingSignIn` once it is
  // past the switch, so the page stays up meanwhile.
  @action
  private switchToPendingSignIn() {
    let controller = this.operatorModeStateService.operatorModeController;
    controller.confirmedSignIn = controller.pendingSignIn;
    this.router.refresh();
  }

  // Keep the current account: end the session redeemed to name the other
  // one, and run the index model hook again, which boots the current account,
  // never torn down, and clears `pendingSignIn`.
  @action
  private declinePendingSignIn() {
    let controller = this.operatorModeStateService.operatorModeController;
    let pending = controller.pendingSignIn;
    if (pending) {
      this.matrixService.discardLogin(pending.auth);
    }
    this.router.refresh();
  }

  @provide(GetCardContextName)
  // @ts-ignore "getCard" is declared but not used
  private get getCard(): GetCardType {
    return getCard as unknown as GetCardType;
  }

  // The realm a card's no-realm search targets — the operator-mode current
  // realm. Read lazily by the card search surfaces below.
  private get currentRealm(): string | undefined {
    return this.operatorModeStateService.realmURL;
  }

  // The store handed to cards as `@context.store`: bound to the current realm
  // and the card caps (see StoreService.cardFacingStore).
  @cached
  private get cardStore() {
    return this.store.cardFacingStore(() => this.currentRealm);
  }

  @provide(GetCardsContextName)
  // @ts-ignore "getCards" is declared but not used
  private get getCards() {
    let store = this.store;
    let getDefaultRealm = () => this.currentRealm;
    // Card `getCards`: run under the card caps and default a no-realm search to
    // the current realm.
    return (
      parent: object,
      getQuery: () => Query | undefined,
      getRealms?: () => string[] | undefined,
      opts?: { isLive?: boolean; doWhileRefreshing?: () => void },
    ) =>
      store.getSearchResource(parent, getQuery, getRealms, {
        ...opts,
        cardInitiated: true,
        getDefaultRealm,
      });
  }

  // The realm the card-facing `searchResultsComponent` scopes a no-realm search
  // to — the same current realm `getCards` defaults to, so both card-search
  // surfaces target one realm rather than fanning out across the whole server.
  @provide(CardSearchDefaultRealmContextName)
  // @ts-ignore "cardSearchDefaultRealm" is declared but not used
  private get cardSearchDefaultRealm(): () => string | undefined {
    return () => this.currentRealm;
  }

  @provide(GetCardCollectionContextName)
  // @ts-ignore "getCardCollection" is declared but not used
  private get getCardCollection() {
    return getCardCollection;
  }

  @provide(CommandContextName)
  private get toolContext() {
    return this.toolService.toolContext;
  }

  @provide(CardContextName)
  // @ts-ignore "context" is declared but not used
  private get context(): CardContext {
    return {
      getCard: this.getCard,
      getCards: this.getCards,
      getCardCollection: this.getCardCollection,
      canInvoke: this.capabilities.canInvoke,
      keyReadiness: this.capabilities.keyReadiness,
      store: this.cardStore,
      toolContext: this.toolContext,
      // populated alongside toolContext for content still reading the
      // pre-rename spelling
      commandContext: this.toolContext,
      searchResultsComponent: CardContextSearchResults,
      markdownEmbedChooser: this.markdownEmbedChooser,
      mode: 'operator',
      submode: this.operatorModeStateService.state?.submode,
      hostModeV2: Boolean(config.featureFlags?.hostModeV2),
    };
  }

  private saveSource = task(
    async (
      id: RealmResourceIdentifier,
      content: string,
      version: FileVersion,
    ) => {
      await this.withTestWaiters(async () => {
        try {
          await this.openFileSaves.save(id, content, version);
        } catch (error) {
          // The service keeps the text and tells the person.
          if (!(error instanceof SourceChangedError)) {
            throw error;
          }
        }
      });
    },
  );

  private async withTestWaiters<T>(cb: () => Promise<T>) {
    let token = waiter.beginAsync();
    try {
      let result = await cb();
      // only do this in test env--this makes sure that we also wait for any
      // interior card instance async as part of our ember-test-waiters
      if (isTesting()) {
        await this.cardService.cardsSettled();
      }
      return result;
    } finally {
      waiter.endAsync(token);
    }
  }

  private get hasOneToastArea() {
    return Boolean(config.featureFlags?.oneToastArea);
  }

  private get isCodeMode() {
    return this.operatorModeStateService.state?.submode === Submodes.Code;
  }

  private get isHostMode() {
    return this.operatorModeStateService.state?.submode === Submodes.Host;
  }

  // A published copy the user edits, on screen: the dashboard covers it.
  private get isLegacyWorkspaceOpen() {
    if (
      !this.matrixService.isLoggedIn ||
      this.operatorModeStateService.workspaceChooserOpened
    ) {
      return false;
    }
    let { openRealmURL } = this.operatorModeStateService;
    return openRealmURL
      ? this.realmServer.isLegacyPublishedRealm(openRealmURL)
      : false;
  }

  <template>
    <div class='operator-mode' {{stampChromeTheme}} ...attributes>
      <FileChooserModal />
      <PolicyAuditConfirmationModal />
      <CreateListingModal />
      <CardHistory />
      <CardChooserModal />
      <MarkdownEmbedChooserModal />
      <FromElseWhere @name='modal-elsewhere' />
      {{#if this.hasOneToastArea}}
        <ToastArea />
      {{else}}
        <HostToaster
          @store={{this.actionFailures.toasts}}
          @label='Notifications'
          data-test-action-failure-toaster
        />
      {{/if}}

      {{#if this.isLegacyWorkspaceOpen}}
        <LegacyWorkspaceNotice />
      {{/if}}
      <div class='submode-area'>
        {{#if
          this.operatorModeStateService.operatorModeController.accountSwitchFailed
        }}
          <AccountSwitchFailed @onBackToHome={{this.backToHome}} />
        {{else if
          this.operatorModeStateService.operatorModeController.pendingSignIn
        }}
          <ConfirmSignIn
            @account={{this.operatorModeStateService.operatorModeController.pendingSignIn.auth.user_id}}
            @currentAccount={{this.matrixService.persistedUserId}}
            @onConfirm={{this.switchToPendingSignIn}}
            @onCancel={{this.declinePendingSignIn}}
          />
        {{else if (not this.matrixService.isLoggedIn)}}
          {{#if this.matrixService.otherTabAccount}}
            {{! Signing in would navigate a tab that only the user may reload. }}
            <OtherTabSwitched />
          {{else}}
            <SecureSignIn />
          {{/if}}
        {{else if this.isCodeMode}}
          <CodeSubmode @saveSourceOnClose={{perform this.saveSource}} />
        {{else if this.isHostMode}}
          <HostSubmode />
        {{else}}
          <InteractSubmode />
        {{/if}}
      </div>
    </div>

    <style scoped>
      :global(:root) {
        --boxel-sp-xxl: calc(var(--boxel-sp) * 2.5); /* 40px */
        --boxel-sp-lg: calc(var(--boxel-sp) * 1.25); /* 20px */
        --boxel-sp-xs: calc(var(--boxel-sp) * 0.625); /* 10px */
        --operator-mode-bg-color: #686283;
        --boxel-modal-max-width: 100%;
        --container-button-size: 2.5rem;
        --operator-mode-left-column: 21.5rem; /* 344px */
        --operator-mode-spacing: var(--boxel-sp-xs);
        --operator-mode-top-bar-item-height: var(--container-button-size);
        --operator-mode-bottom-bar-item-height: var(--container-button-size);
      }
      :global(button:focus:not(:disabled)) {
        outline-color: var(
          --boxel-header-text-color,
          var(--ring, var(--boxel-highlight))
        );
        outline-offset: var(--host-outline-offset, 2px);
      }
      :global(button:focus:not(:focus-visible)) {
        outline-color: transparent;
      }
      :global(dialog:focus) {
        outline: none;
      }
      :global(.operator-mode .boxel-modal__inner) {
        display: block;
      }
      :global(.input-container .invalid + .validation-icon-container) {
        display: none;
      }
      /* with the icon hidden, give back the column BoxelInput reserves */
      :global(
        .input-container .boxel-input.invalid:has(+ .validation-icon-container)
      ) {
        padding-inline-end: var(--boxel-input-padding-inline-end, 0);
      }
      .operator-mode {
        background: var(--operator-mode-bg-color);
        padding: 0;
        top: 0;
        left: 0;
        right: 0;
        height: 100%;
        position: fixed;
        display: flex;
        flex-direction: column;
      }
      /* All of it, less the notice above it when there is one. */
      .submode-area {
        flex: 1;
        min-height: 0;
      }
      .operator-mode > div {
        align-items: flex-start;
      }
      .payment-setup-container {
        display: flex;
        flex-direction: column;
        justify-content: center;
        align-items: center;
        min-height: 100%;
        padding: var(--boxel-sp-lg);
      }
      .loading-spinner-container {
        display: flex;
        align-items: center;
        justify-content: center;
        height: 100vh;
      }
      .loading-spinner {
        width: 100%;
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 16px;
      }
      .loading-spinner-text {
        color: var(--boxel-light);
        font-size: 12px;
        font-weight: 600;
      }
      .loading {
        display: flex;
        justify-content: center;
        align-items: center;
        height: 100vh;
        padding: var(--boxel-sp);
        color: var(--boxel-light);
        font: 500 var(--boxel-font);

        --icon-color: var(--boxel-light);
      }
      .loading__message {
        margin-left: var(--boxel-sp-5xs);
      }
      .loading :deep(.boxel-loading-indicator) {
        display: flex;
        justify: center;
        align-items: center;
      }

      @media (max-width: 30rem) {
        :global(:root) {
          --operator-mode-spacing: var(--boxel-sp-3xs);
          --stack-padding-inline: var(--boxel-sp-xs);
        }
        :deep(.neighbor-stack-trigger),
        :deep(.operator-mode-stack ~ .operator-mode-stack) {
          display: none;
        }
      }
    </style>
  </template>
}
