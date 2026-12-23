import { action } from '@ember/object';
import { getOwner } from '@ember/owner';
import type RouterService from '@ember/routing/router-service';

import { service } from '@ember/service';
import { waitForPromise } from '@ember/test-waiters';
import { isDevelopingApp } from '@embroider/macros';
import Component from '@glimmer/component';
import { cached } from '@glimmer/tracking';

import { modifier } from 'ember-modifier';
import { pageTitle } from 'ember-page-title';

import { provide } from 'ember-provide-consume-context';
import RouteTemplate from 'ember-route-template';
import window from 'ember-window-mock';

import {
  type CardErrorJSONAPI,
  CardSearchDefaultRealmContextName,
  GetCardContextName,
  GetCardsContextName,
  GetCardCollectionContextName,
  isCardErrorJSONAPI,
  isCardInstance,
  CardContextName,
  CommandContextName,
  type getCard as GetCardType,
  type Query,
} from '@cardstack/runtime-common';

import BoxelConnectBar from '@cardstack/host/components/boxel-connect-bar';
import HostModeContent from '@cardstack/host/components/host-mode/content';
import OperatorModeContainer from '@cardstack/host/components/operator-mode/container';
import CardContextSearchResults from '@cardstack/host/components/search/card-context-search-results';
import SecureWindowFallback from '@cardstack/host/components/secure-window-fallback';

import config from '@cardstack/host/config/environment';

import type IndexController from '@cardstack/host/controllers/index';

import { getCardCollection } from '@cardstack/host/resources/card-collection';
import { getCard } from '@cardstack/host/resources/card-resource';

import type CapabilitiesService from '@cardstack/host/services/capabilities';
import { focusPage } from '@cardstack/host/services/host-link-navigation';
import type HostLinkNavigationService from '@cardstack/host/services/host-link-navigation';
import type HostModeStateService from '@cardstack/host/services/host-mode-state-service';
import type MatrixService from '@cardstack/host/services/matrix-service';
import type NetworkService from '@cardstack/host/services/network';
import type StoreService from '@cardstack/host/services/store';
import type ToolService from '@cardstack/host/services/tool-service';

import { idFromCardOrURL } from '@cardstack/host/utils/id-from-card-or-url';
import { isTrustedMessageOrigin } from '@cardstack/host/utils/trusted-message-origin';

import type HostModeService from '../services/host-mode-service';
import type OperatorModeStateService from '../services/operator-mode-state-service';
import type {
  CardContext,
  CardDef,
  ViewCardFn,
} from '@cardstack/base/card-api';

export interface IndexComponentComponentSignature {
  Args: {
    model: CardDef | CardErrorJSONAPI | undefined;
  };
}

export class IndexComponent extends Component<IndexComponentComponentSignature> {
  @service declare private capabilities: CapabilitiesService;
  @service declare private toolService: ToolService;
  @service('host-link-navigation')
  declare private hostLinkNavigation: HostLinkNavigationService;
  @service declare private hostModeService: HostModeService;
  @service declare private hostModeStateService: HostModeStateService;
  @service declare private matrixService: MatrixService;
  @service declare private network: NetworkService;
  @service declare private operatorModeStateService: OperatorModeStateService;
  @service declare private router: RouterService;
  @service declare private store: StoreService;

  @provide(GetCardContextName)
  private get getCard(): GetCardType {
    return getCard as unknown as GetCardType;
  }

  // The realm a card's no-realm search targets — the current realm.
  private get currentRealm(): string | undefined {
    return this.operatorModeStateService.realmURL;
  }

  @cached
  private get cardStore() {
    return this.store.cardFacingStore(() => this.currentRealm);
  }

  @provide(GetCardsContextName)
  private get getCards() {
    let store = this.store;
    let getDefaultRealm = () => this.currentRealm;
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
  private get getCardCollection() {
    return getCardCollection;
  }

  @provide(CommandContextName)
  private get toolContext() {
    return this.toolService.toolContext;
  }

  // Remove this and onClose argument in OperatorModeContainer once we remove host mode and the card route, where closing operator mode will not be a thing anymore
  @action closeOperatorMode() {
    // noop
  }

  get connectUrl() {
    return `${config.realmServerURL}connect/${encodeURIComponent(
      window.location.origin,
    )}`;
  }

  get isError() {
    return this.args.model ? isCardErrorJSONAPI(this.args.model) : false;
  }

  get card() {
    if (this.isError) {
      return undefined;
    }

    return this.args.model as CardDef;
  }

  // The realm's 404 or 500 page, where it shows in place of the page's
  // card: the realm names one for how the card's read ended, and that card
  // loaded. A status page that can't be loaded does not show, and the page
  // keeps the title it has without one.
  private get shownStatusCardId() {
    let model = this.args.model;
    if (!model || !this.hostModeService.isActive) {
      return undefined;
    }
    let statusCardId = this.hostModeService.statusCardIdFor(
      model.id,
      isCardErrorJSONAPI(model) ? model : undefined,
    );
    return statusCardId && isCardInstance(this.store.peek(statusCardId))
      ? statusCardId
      : undefined;
  }

  get title() {
    // The status page's own head gives the title; these stand in while that
    // head has none.
    if (this.shownStatusCardId) {
      return this.shownStatusCardId === this.hostModeService.notFoundCardId
        ? 'Page not found'
        : 'Something went wrong';
    }
    if (this.isError) {
      let error = this.args.model as CardErrorJSONAPI;
      if (this.hostModeService.isNotFound(error)) {
        return `Card not found: ${error.id}`;
      }
      return `Error rendering ${error.id}`;
    }

    return this.card?.cardTitle ?? '';
  }

  private viewCard: ViewCardFn = (cardOrURL) => {
    let cardId = idFromCardOrURL(cardOrURL);
    if (!cardId) {
      return;
    }

    let normalizedId = cardId.replace(/\.json$/, '');
    this.hostModeStateService.pushCard(normalizedId);
  };

  @action
  removeCardFromStack(cardId: string) {
    this.hostModeStateService.removeCardFromStack(cardId);
  }

  @provide(CardContextName)
  // @ts-expect-error 'context' is declared but not used
  private get context(): CardContext {
    return {
      getCard: this.getCard,
      getCards: this.getCards,
      getCardCollection: this.getCardCollection,
      canInvoke: this.capabilities.canInvoke,
      keyReadiness: this.capabilities.keyReadiness,
      store: this.cardStore,
      toolContext: this.toolContext,
      commandContext: this.toolContext,
      searchResultsComponent: CardContextSearchResults,
      mode: this.hostModeService.isActive ? 'host' : 'operator',
      submode: this.hostModeService.isActive
        ? 'host'
        : this.operatorModeStateService.state?.submode,
    };
  }

  addMessageListener = modifier((element: HTMLElement) => {
    let messageHandler = async (event: MessageEvent) => {
      if (eventHasValidOrigin(event)) {
        console.debug(
          'received message, origin validated',
          event.data,
          event.origin,
        );
      } else {
        console.debug(
          'ignoring message from invalid origin',
          event.data,
          event.origin,
        );

        return;
      }

      if (event.data === 'ready') {
        element.classList.remove('not-loaded');
      } else if (event.data === 'login') {
        let indexController = getOwner(this)!.lookup(
          'controller:index',
        ) as IndexController;

        let transitionQueryParameters = new URLSearchParams({
          authRedirect: window.location.href,
        });

        if (indexController.hostModeOrigin) {
          transitionQueryParameters.set(
            'hostModeOrigin',
            indexController.hostModeOrigin,
          );
        }

        await this.matrixService.ready;

        let loginUrl = new URL(config.realmServerURL);
        loginUrl.search = transitionQueryParameters.toString();
        window.location.href = loginUrl.toString();
      }
    };

    window.addEventListener('message', messageHandler);

    return () => {
      window.removeEventListener('message', messageHandler);
    };
  });

  // While a page served on a host URL shows, clicks on its links to other
  // pages of the site navigate inside the app.
  followSiteLinks = modifier(() => this.hostLinkNavigation.install());

  // The app draws the page itself; it doesn't take over the stored HTML the
  // server sent.
  removeIsolatedMarkup = modifier(() => {
    removeStoredPage();
  });

  // On a page served with its stored HTML, the app draws the page out of
  // sight and keeps the stored HTML on screen until everything its draw
  // loads (the card's searches and links) has arrived. Then the two swap in
  // one frame, so a visitor never sees the app's half-loaded draw, such as a
  // list that is empty until its search returns. A visitor who follows a
  // link on the stored HTML ends the wait at once: the page they go to shows
  // its own loading state, from its top. So does one who types or picks a
  // value on the stored HTML, which can't keep it, so they go on in the app.
  replaceStoredPage = modifier((element: HTMLElement) => {
    if (!storedPageRange()) {
      return;
    }
    element.setAttribute('data-boxel-drawing-behind-stored-page', '');
    element.inert = true;
    let stop = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopCountingBodies = this.network.countResponseBodies();
    let swap = ({ keepScroll }: { keepScroll: boolean }) => {
      if (stop.signal.aborted) {
        return;
      }
      stop.abort();
      clearTimeout(timer);
      stopCountingBodies();
      this.router.off('routeWillChange', onLeave);
      document.removeEventListener('input', onInput, true);
      let hadFocus = storedPageHasFocus();
      let scrollTop = removeStoredPage();
      element.removeAttribute('data-boxel-drawing-behind-stored-page');
      element.inert = false;
      let page = element.querySelector('[data-host-mode-primary-card]');
      let scrollHost = page?.querySelector(
        '[data-host-mode-card-scroll-container]',
      );
      if (keepScroll && scrollTop && scrollHost) {
        scrollHost.scrollTop = scrollTop;
      }
      if (hadFocus && page instanceof HTMLElement) {
        focusPage(page);
      }
    };
    let onLeave = () => swap({ keepScroll: false });
    let onInput = (event: Event) => {
      if (isInStoredPage(event.target)) {
        swap({ keepScroll: true });
      }
    };
    this.router.on('routeWillChange', onLeave);
    document.addEventListener('input', onInput, true);
    void waitForPromise(
      Promise.race([
        waitForLoadsToSettle(this.store, this.network, stop.signal).then(() =>
          waitForPicturesAndFonts(element),
        ),
        new Promise((resolve) => {
          timer = setTimeout(resolve, STORED_PAGE_MAX_WAIT_MS);
        }),
      ]).finally(() => swap({ keepScroll: true })),
    );
    return () => swap({ keepScroll: false });
  });

  <template>
    {{#if this.hostModeService.isActive}}
      {{#unless this.hostModeService.headTemplateContainsTitle}}
        {{pageTitle this.title}}
      {{/unless}}

      <HostModeContent
        @primaryCardId={{this.hostModeStateService.primaryCard}}
        @stackItemCardIds={{this.hostModeStateService.stackItems}}
        @removeCardFromStack={{this.removeCardFromStack}}
        @viewCard={{this.viewCard}}
        @forceWidePrimaryCard={{true}}
        {{this.replaceStoredPage}}
        {{this.followSiteLinks}}
      />
      <BoxelConnectBar />
    {{else}}
      {{pageTitle this.operatorModeStateService.title}}
      <OperatorModeContainer
        @onClose={{this.closeOperatorMode}}
        {{this.removeIsolatedMarkup}}
      />
    {{/if}}
    {{! Both modes give cards the tool that opens the secure window, so both
        offer its button when the browser blocks the popup. }}
    <SecureWindowFallback />
  </template>
}

export default RouteTemplate(IndexComponent);

// How long the stored HTML may stay on screen while the app's draw of the
// page waits on its loads: long enough for an ordinary search to answer, and
// short, since the stored HTML's controls do nothing. A load that takes
// longer leaves the app's draw showing what it has.
const STORED_PAGE_MAX_WAIT_MS = 3_000;

// Two frames in a row with no new load, as the prerenderer waits for before
// it stores a page (`routes/render.ts`), and a cap on how many it tries.
const SETTLED_FRAMES = 2;
const MAX_SETTLE_FRAMES = 20;
const NETWORK_POLL_MS = 16;

function storedPageRange() {
  if (typeof document === 'undefined') {
    return undefined;
  }
  let start = document.getElementById('boxel-isolated-start');
  let end = document.getElementById('boxel-isolated-end');
  if (!start || !end || start.nextElementSibling === end) {
    return undefined;
  }
  return { start, end };
}

// Removes the stored HTML and returns how far the visitor had scrolled it.
function removeStoredPage(): number | undefined {
  let range = storedPageRange();
  if (!range) {
    return undefined;
  }
  let { start, end } = range;

  // Before hydration the page scrolls at window level; after hydration the
  // card container becomes the scroll host. Capture both so we cover
  // whichever is non-zero.
  let scrollTop = 0;
  let prerenderedContainer = start.nextElementSibling;
  if (
    prerenderedContainer instanceof HTMLElement &&
    prerenderedContainer !== end
  ) {
    scrollTop = Math.max(scrollTop, prerenderedContainer.scrollTop);
  }
  scrollTop = Math.max(scrollTop, window.scrollY);

  let node = start.nextSibling;
  while (node && node !== end) {
    let next = node.nextSibling;
    node.parentNode?.removeChild(node);
    node = next;
  }
  return scrollTop;
}

function storedPageHasFocus() {
  return isInStoredPage(document.activeElement);
}

function isInStoredPage(node: EventTarget | null) {
  let range = storedPageRange();
  let target = node instanceof Node ? node : undefined;
  return Boolean(
    range &&
    target &&
    range.start.compareDocumentPosition(target) &
      Node.DOCUMENT_POSITION_FOLLOWING &&
    range.end.compareDocumentPosition(target) &
      Node.DOCUMENT_POSITION_PRECEDING,
  );
}

// Settled means the store holds no load and no fetch waits on an answer, for
// two frames in a row in which nothing new started: a card's own fetches
// (such as one that counts the realm's cards) don't go through the store.
async function waitForLoadsToSettle(
  store: StoreService,
  network: NetworkService,
  signal: AbortSignal,
) {
  let activity = () =>
    `${store.loadGeneration}:${network.fetchActivity.started}`;
  let generation = activity();
  let settledFrames = 0;
  for (
    let frame = 0;
    frame < MAX_SETTLE_FRAMES &&
    settledFrames < SETTLED_FRAMES &&
    !signal.aborted;
    frame++
  ) {
    await store.loaded();
    await networkIdle(network, signal);
    // A paint frame, as the prerenderer counts them; `waitForPromise` around
    // the swap is what lets `settled()` wait for it.
    // eslint-disable-next-line @cardstack/boxel/no-raf-for-state
    await new Promise((resolve) => requestAnimationFrame(resolve));
    if (activity() === generation) {
      settledFrames++;
    } else {
      generation = activity();
      settledFrames = 0;
    }
  }
}

// The app's draw is new elements. A picture the visitor is looking at has to
// be decoded again, even from the cache, and text is drawn in another font
// until the draw's own font stylesheet and its fonts arrive. Swapped in before
// that, the page goes blank or changes type for a frame. Only pictures on
// screen count: the swap keeps the visitor's place, and a page can hold many
// more below.
async function waitForPicturesAndFonts(page: HTMLElement) {
  await Promise.all(Array.from(page.querySelectorAll('style'), importsLoaded));
  let onScreen = Array.from(page.querySelectorAll('img')).filter((image) => {
    let { top, bottom, width } = image.getBoundingClientRect();
    return width > 0 && bottom > 0 && top < window.innerHeight;
  });
  await Promise.all([
    // the measuring above laid the text out, which asks for its fonts
    document.fonts.ready,
    // a picture that is broken has nothing to wait for
    ...onScreen.map((image) => image.decode().catch(() => undefined)),
  ]);
}

// A style element that imports others (a theme's fonts) loads when they have.
function importsLoaded(style: HTMLStyleElement): Promise<void> | undefined {
  let pending = Array.from(style.sheet?.cssRules ?? []).some(
    (rule) => rule instanceof CSSImportRule && !rule.styleSheet,
  );
  if (!pending) {
    return undefined;
  }
  return new Promise((resolve) => {
    style.addEventListener('load', () => resolve(), { once: true });
    style.addEventListener('error', () => resolve(), { once: true });
  });
}

async function networkIdle(network: NetworkService, signal: AbortSignal) {
  while (network.fetchActivity.inFlight > 0 && !signal.aborted) {
    await new Promise((resolve) => setTimeout(resolve, NETWORK_POLL_MS));
  }
}

function eventHasValidOrigin(event: MessageEvent) {
  if (isDevelopingApp()) {
    // During development, allow messages from any origin
    return true;
  }

  return isTrustedMessageOrigin(event.origin, config.realmServerURL);
}
