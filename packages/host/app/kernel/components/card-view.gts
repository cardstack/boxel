import { service } from '@ember/service';
import Component from '@glimmer/component';
import { cached } from '@glimmer/tracking';

import { eq } from '@cardstack/pretui/helpers';
import { modifier } from 'ember-modifier';
import { provide } from 'ember-provide-consume-context';

import {
  CardContextName,
  CardCrudFunctionsContextName,
  CardSearchDefaultRealmContextName,
  GetCardCollectionContextName,
  GetCardContextName,
  GetCardsContextName,
  PermissionsContextName,
  RealmURLContextName,
  isCardInstance,
  realmURL,
  type getCard as GetCardType,
  type Permissions,
  type Query,
} from '@cardstack/runtime-common';

import CardRenderer from '@cardstack/host/components/card-renderer';
import CardContextSearchResults from '@cardstack/host/components/search/card-context-search-results';
import { getCardCollection } from '@cardstack/host/resources/card-collection';
import { getCard } from '@cardstack/host/resources/card-resource';

import { isKernelFormat } from '../formats';
import OpenLinkedCard from '../modifiers/open-linked-card';

import type KernelStack from '../services/kernel-stack';
import type { KernelScreen } from '../services/kernel-stack';
import type KernelStore from '../services/kernel-store';

import type {
  CardContext,
  CardCrudFunctions,
  CardDef,
  EditCardFn,
  SaveCardFn,
  ViewCardFn,
} from '@cardstack/base/card-api';

// A failed read's message carries the server's whole response body, so the
// page names the cause from the status instead.
function loadErrorMessage(e: unknown): string {
  let status = (e as { status?: unknown } | undefined)?.status;
  if (status === 404) {
    return 'There is no card at this URL. Check that the card URL is right.';
  }
  if (status === 401 || status === 403) {
    return "This card's realm is not public, so the kernel cannot read it. Use a card from a public realm.";
  }
  if (typeof status === 'number') {
    return `The realm server answered ${status}. Try again, or check the card URL.`;
  }
  return 'Check that the card URL is right and that its realm server is running.';
}

export const KERNEL_SAVE_REQUEST_EVENT = 'boxel-kernel-save-request';

export interface KernelSaveRequestEventDetail {
  card: string;
}

interface Signature {
  Element: HTMLElement;
  Args: {
    screen: KernelScreen;
    isTop: boolean;
  };
}

// One screen of the kernel: the screen's card through an unchanged
// `CardRenderer`, with the card context a card expects, filled in for the
// kernel. Opening a linked card pushes a screen, editing switches format,
// saving asks whoever embeds the kernel, and creating or deleting a card is
// not offered, so their controls do not render.
export default class KernelCardView extends Component<Signature> {
  @service declare private store: KernelStore;
  @service('kernel-stack') declare private stack: KernelStack;

  @cached
  private get cardResource() {
    return getCard(this, () => this.args.screen.cardId);
  }

  private get card(): CardDef | undefined {
    let card = this.cardResource.card;
    return isCardInstance(card) ? card : undefined;
  }

  private get cardError() {
    return this.cardResource.cardError;
  }

  private get loadError(): string | undefined {
    return this.cardError ? loadErrorMessage(this.cardError) : undefined;
  }

  // Marks the card unsaved whenever it changes itself, for as long as it is
  // rendered here.
  private watchCard = modifier(
    (_element: HTMLElement, [card]: [CardDef | undefined]) => {
      if (!card) {
        return;
      }
      let unwatch: (() => void) | undefined;
      let done = false;
      void this.store.watch(card).then((stop) => {
        if (done) {
          stop();
        } else {
          unwatch = stop;
        }
      });
      return () => {
        done = true;
        unwatch?.();
      };
    },
  );

  private hasBeenTop = false;

  // Opening a linked card or going back hides the screen that held focus,
  // so the screen that comes to the top takes it. The first screen leaves
  // focus where the embedding page put it.
  private focusWhenTop = modifier(
    (element: HTMLElement, [isTop]: [boolean]) => {
      if (!isTop) {
        return;
      }
      let isFirstShow = !this.hasBeenTop && this.stack.depth === 1;
      this.hasBeenTop = true;
      let active = document.activeElement;
      let focusIsLost =
        !active || active === document.body || !!active.closest('[hidden]');
      if (!isFirstShow && focusIsLost) {
        element.focus({ preventScroll: true });
      }
    },
  );

  private get currentRealm(): string | undefined {
    return this.card?.[realmURL]?.href;
  }

  @cached
  private get cardStore() {
    return this.store.cardFacingStore(() => this.currentRealm);
  }

  @provide(GetCardContextName)
  private get getCard(): GetCardType {
    return getCard as unknown as GetCardType;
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

  @provide(CardSearchDefaultRealmContextName)
  // @ts-ignore "cardSearchDefaultRealm" is declared but not used
  private get cardSearchDefaultRealm(): () => string | undefined {
    return () => this.currentRealm;
  }

  @provide(GetCardCollectionContextName)
  private get getCardCollection() {
    return getCardCollection;
  }

  @provide(CardContextName)
  // @ts-ignore "context" is declared but not used
  private get context(): CardContext {
    return {
      getCard: this.getCard,
      getCards: this.getCards,
      getCardCollection: this.getCardCollection,
      store: this.cardStore,
      searchResultsComponent: CardContextSearchResults,
      cardComponentModifier: OpenLinkedCard,
      mode: 'host',
    };
  }

  // A card may pass anything as the format (a click event, through `fn`),
  // so anything that isn't a format the kernel renders opens isolated.
  private viewCard: ViewCardFn = (cardOrURL, format) => {
    let id = isCardInstance(cardOrURL) ? cardOrURL.id : String(cardOrURL);
    if (id) {
      this.stack.push(id, isKernelFormat(format) ? format : 'isolated');
    }
  };

  private editCard: EditCardFn = (card) => {
    if (card.id === this.args.screen.cardId) {
      this.args.screen.format = 'edit';
    } else if (card.id) {
      this.stack.push(card.id, 'edit');
    }
  };

  private saveCard: SaveCardFn = (id) => {
    document.dispatchEvent(
      new CustomEvent<KernelSaveRequestEventDetail>(KERNEL_SAVE_REQUEST_EVENT, {
        detail: { card: String(id) },
      }),
    );
  };

  @provide(CardCrudFunctionsContextName)
  // @ts-ignore "cardCrudFunctions" is declared but not used
  private get cardCrudFunctions(): Partial<CardCrudFunctions> {
    return {
      viewCard: this.viewCard,
      editCard: this.editCard,
      saveCard: this.saveCard,
    };
  }

  @provide(PermissionsContextName)
  // @ts-ignore "permissions" is declared but not used
  private get permissions(): Permissions {
    return {
      canRead: true,
      canWrite: this.stack.canWrite(this.currentRealm),
    };
  }

  @provide(RealmURLContextName)
  // @ts-ignore "realmURL" is declared but not used
  private get realmURL() {
    return this.card?.[realmURL];
  }

  <template>
    <section
      class='kernel-card-view'
      hidden={{unless @isTop true}}
      tabindex='-1'
      {{this.watchCard this.card}}
      {{this.focusWhenTop @isTop}}
      data-test-kernel-screen={{@screen.cardId}}
      data-test-kernel-screen-top={{@isTop}}
      ...attributes
    >
      {{#if this.card}}
        {{#if (eq @screen.format 'fitted')}}
          <div class='kernel-fitted' data-test-kernel-fitted>
            <CardRenderer @card={{this.card}} @format={{@screen.format}} />
          </div>
        {{else}}
          <CardRenderer @card={{this.card}} @format={{@screen.format}} />
        {{/if}}
      {{else if this.loadError}}
        <p class='kernel-card-message' role='alert' data-test-kernel-error>
          The card could not be loaded.
          {{this.loadError}}
        </p>
      {{else}}
        <p class='kernel-card-message' role='status' data-test-kernel-loading>
          Loading the card…
        </p>
      {{/if}}
    </section>

    <style scoped>
      .kernel-card-view {
        /* A fitted card fills the box it is given, so the kernel gives it the
           size of a typical fitted tile. */
        --_kernel-fitted-w: 15.625rem;
        --_kernel-fitted-h: 10.625rem;
        height: 100%;
        overflow: auto;
      }
      .kernel-fitted {
        width: var(--_kernel-fitted-w);
        height: var(--_kernel-fitted-h);
      }
      /* The kernel renders outside any CardContainer, so nothing else
         zeroes a paragraph's margins. */
      .kernel-card-message {
        margin: 0;
        color: var(--muted-foreground);
        font: var(--boxel-font-sm);
      }
    </style>
  </template>
}
