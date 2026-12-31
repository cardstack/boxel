import { registerDestructor } from '@ember/destroyable';
import { array, fn, hash } from '@ember/helper';
import { on } from '@ember/modifier';
import { action } from '@ember/object';
import { guidFor } from '@ember/object/internals';
import type Owner from '@ember/owner';
import { service } from '@ember/service';
import { buildWaiter } from '@ember/test-waiters';
import { isTesting } from '@embroider/macros';
import Component from '@glimmer/component';

import { eq, not } from '@cardstack/pretui/helpers';
import { restartableTask, task, timeout } from 'ember-concurrency';
import focusTrap from 'ember-focus-trap/modifiers/focus-trap';
import { modifier } from 'ember-modifier';

import pluralize from 'pluralize';

import { TrackedArray, TrackedObject } from 'tracked-built-ins';

import { Button } from '@cardstack/boxel-ui/components';

import type { Loader, CardChooserQuery } from '@cardstack/runtime-common';
import {
  type CodeRef,
  type CreateNewCard,
  type Filter,
  type ResolvedCodeRef,
  baseRRI,
  Deferred,
  isResolvedCodeRef,
} from '@cardstack/runtime-common';

import type { Query } from '@cardstack/runtime-common/query';

import type { OfferToCreate } from '@cardstack/host/utils/search/sections';
import { getFilterTypeRefs } from '@cardstack/host/utils/search/type-filter';
import type { NewCardArgs } from '@cardstack/host/utils/search/types';

import {
  suggestCardChooserTitle,
  getSuggestionWithLowestDepth,
} from '../../utils/text-suggestion';

import ModalContainer from '../modal-container';
import { SEARCH_KEY_DEBOUNCE_MS } from '../search/constants';
import SearchPanel from '../search/panel';

import { Submodes } from '../submode-switcher';

import type LoaderService from '../../services/loader-service';
import type OperatorModeStateService from '../../services/operator-mode-state-service';
import type RealmService from '../../services/realm';
import type RealmServerService from '../../services/realm-server';
import type StoreService from '../../services/store';
import type { CardDef } from '@cardstack/base/card-api';

interface Signature {
  Args: {};
}

type Request = {
  deferred: Deferred<string[] | undefined>;
  opts?: {
    offerToCreate?: OfferToCreate;
    createNewCard?: CreateNewCard;
  };
};

type State = {
  id: number;
  request: Request;
  selectedCards: (string | NewCardArgs)[];
  multiSelect: boolean;
  searchKey: string;
  chooseCardTitle: string;
  dismissModal: boolean;
  errorMessage?: string;
  baseFilter?: Filter;
  availableRealmUrls: string[];
  hasPreselectedCard?: boolean;
  consumingRealm?: URL;
  preselectConsumingRealm?: boolean;
  lockConsumingRealm?: boolean;
};

function isNewCardArgs(item: string | NewCardArgs): item is NewCardArgs {
  return typeof item !== 'string' && 'realmURL' in item;
}

function normalizeCardUrl(url: string): string {
  return url.replace(/\.json$/, '');
}

function selectionEquals(
  a: string | NewCardArgs,
  b: string | NewCardArgs,
): boolean {
  if (typeof a === 'string' && typeof b === 'string') {
    return normalizeCardUrl(a) === normalizeCardUrl(b);
  }
  if (isNewCardArgs(a) && isNewCardArgs(b)) {
    return a.realmURL === b.realmURL;
  }
  return false;
}

const DEFAULT_CHOOOSE_CARD_TITLE = 'Choose a Card';

const captureElement = modifier(
  (element: HTMLElement, [callback]: [(element: HTMLElement) => void]) => {
    callback(element);
  },
);

const openingWaiter = buildWaiter('card-chooser:opening');

export default class CardChooserModal extends Component<Signature> {
  <template>
    {{#if this.state}}
      {{! when we "and" these two conditions, the type checks don't seem to work as you'd expect }}
      {{#if (not this.state.dismissModal)}}
        {{#each (array this.state) key='id' as |state|}}
          <SearchPanel
            @searchKey={{state.searchKey}}
            @baseFilter={{state.baseFilter}}
            @initialSelectedRealms={{this.initialSelectedRealmsForPanel}}
            @initialSelectedTypes={{this.initialSelectedTypesForPanel}}
            @lockSelectedRealms={{state.lockConsumingRealm}}
            @currentRealm={{this.currentRealmForPanel}}
            @cardsOnly={{true}}
            as |Bar Content|
          >
            <ModalContainer
              class='card-chooser-modal'
              @title={{state.chooseCardTitle}}
              @onClose={{this.cancelPick}}
              @layer='urgent'
              {{focusTrap
                isActive=(not state.dismissModal)
                additionalElements=this.focusTrapAdditionalElements
                focusTrapOptions=(hash
                  initialFocus='[data-search-field]' allowOutsideClick=true
                )
              }}
              {{on 'keydown' this.handleKeydown}}
              data-test-card-chooser-modal
            >
              <:header>
                <Bar
                  class='card-chooser-search'
                  @onInput={{fn this.debouncedSetSearchKey.perform state}}
                  @placeholder='Search for a card or enter card URL'
                  @pickerDestination={{this.pickerWormholeId}}
                />
              </:header>
              <:content>
                <Content
                  @isCompact={{false}}
                  @isSearchPending={{this.debouncedSetSearchKey.isRunning}}
                  @cardsOnly={{true}}
                  @handleSelect={{this.selectFromSearch}}
                  @onSubmit={{this.submitFromSearch}}
                  @selectedCards={{state.selectedCards}}
                  @multiSelect={{state.multiSelect}}
                  @onSelectAll={{this.selectAll}}
                  @onDeselectAll={{this.deselectAll}}
                  @offerToCreate={{this.offerToCreateArg}}
                  @adorn={{true}}
                />
              </:content>
              <:footer>
                <div class='footer'>
                  <div>
                    <Button
                      @kind='secondary-light'
                      @size='tall'
                      class='footer-button'
                      {{on 'click' this.cancelPick}}
                      data-test-card-chooser-cancel-button
                    >
                      Cancel
                    </Button>
                    <Button
                      @kind='primary'
                      @size='tall'
                      @disabled={{eq state.selectedCards.length 0}}
                      class='footer-button'
                      {{on 'click' (fn this.pickCards state)}}
                      data-test-card-chooser-go-button
                    >
                      {{this.goButtonText}}
                    </Button>
                  </div>
                </div>
              </:footer>
            </ModalContainer>
          </SearchPanel>
        {{/each}}
      {{/if}}
    {{/if}}
    {{! The realm and type pickers portal their dropdown content here, outside
        the modal so the modal's overflow can't clip it. The menus share the
        urgent modal's z-index, so this div comes after the modal: at equal
        z-index the later element paints on top, and placed before the modal
        an open menu sits hidden under it. focusTrap has to count this
        container as inside the trap, or an open picker reads as outside it and
        focus landing in the picker's search field bounces straight back into
        the modal. focusTrap reads additionalElements once, when it installs,
        and never revisits it, so every reopened chooser builds a fresh trap
        from whatever `focusTrapAdditionalElements` returns now. This div sits
        outside every conditional above so its element outlives every chooser:
        the reference captured here stays valid for all of them. The id is
        per-instance so multiple choosers on one route (e.g. /_freestyle) don't
        collide. }}
    <div
      id={{this.pickerWormholeId}}
      data-test-card-chooser-picker-wormhole
      {{captureElement this.capturePickerWormhole}}
    ></div>
    <style scoped>
      .card-chooser-modal > :deep(.boxel-modal__inner) {
        max-height: 80vh;
      }
      .card-chooser-modal.large {
        --boxel-modal-offset-top: var(--boxel-sp-xxxl);
      }
      :deep(.dialog-box__header) {
        gap: var(--boxel-sp);
      }
      :deep(.dialog-box__header),
      :deep(.dialog-box__content) {
        padding-bottom: 0;
      }
      .footer {
        display: flex;
        justify-content: space-between;
        gap: var(--boxel-sp);
        margin-left: auto;
      }
      .footer__actions-left {
        display: flex;
        gap: var(--boxel-sp);
        flex-grow: 1;
      }
      .footer-button + .footer-button {
        margin-left: var(--boxel-sp-xs);
      }
    </style>
  </template>

  private stateStack: State[] = new TrackedArray<State>();
  private stateId = 0;
  @service declare private loaderService: LoaderService;
  @service declare private operatorModeStateService: OperatorModeStateService;
  @service declare private realmServer: RealmServerService;
  @service declare private realm: RealmService;
  @service declare private store: StoreService;

  constructor(owner: Owner, args: {}) {
    super(owner, args);
    (globalThis as any)._CARDSTACK_CARD_CHOOSER = this;
    registerDestructor(this, () => {
      delete (globalThis as any)._CARDSTACK_CARD_CHOOSER;
    });
  }

  // The container is unconditional and captured directly, so this is set once
  // and holds the same element for the component's lifetime — no document-wide
  // lookup, and no dependence on when a given trap happens to read it.
  private pickerWormholeElement: HTMLElement | undefined;

  private get pickerWormholeId(): string {
    return `${guidFor(this)}-picker-wormhole`;
  }

  @action private capturePickerWormhole(element: HTMLElement) {
    this.pickerWormholeElement = element;
  }

  get focusTrapAdditionalElements() {
    return this.pickerWormholeElement ? [this.pickerWormholeElement] : [];
  }

  private get state(): State | undefined {
    return this.stateStack[this.stateStack.length - 1];
  }

  private get initialSelectedRealmsForPanel(): URL[] | undefined {
    if (!this.state?.consumingRealm) {
      return undefined;
    }
    if (!this.state.preselectConsumingRealm && !this.state.lockConsumingRealm) {
      return undefined;
    }
    return [this.state.consumingRealm];
  }

  private get initialSelectedTypesForPanel(): ResolvedCodeRef[] | undefined {
    let baseFilter = this.state?.baseFilter;
    if (!baseFilter) {
      return undefined;
    }
    let typeRefs = getFilterTypeRefs(baseFilter);
    if (!typeRefs || typeRefs.length === 0) {
      return undefined;
    }
    let refs = typeRefs
      .filter((r) => !r.negated && isResolvedCodeRef(r.ref))
      .map((r) => r.ref as ResolvedCodeRef);
    return refs.length > 0 ? refs : undefined;
  }

  private get offerToCreateArg() {
    if (!this.state) {
      return undefined;
    }
    if (this.operatorModeStateService.state.submode === Submodes.Code) {
      return undefined;
    }
    return this.state.request.opts?.offerToCreate;
  }

  // The realm the results mark "Current workspace", so the realm picker
  // marks the same one.
  private get currentRealmForPanel(): string | undefined {
    let offer = this.offerToCreateArg;
    return offer?.realmURL?.href ?? offer?.relativeTo?.href;
  }

  private get goButtonText(): string {
    if (!this.state?.multiSelect) {
      return 'Go';
    }
    const count = this.state.selectedCards.length;
    return `Choose ${count} ${pluralize('Card', count)}`;
  }

  // This is part of our public API for runtime-common to invoke the card chooser
  async chooseCard(
    query: CardChooserQuery,
    opts?: {
      offerToCreate?: {
        ref: CodeRef;
        relativeTo: URL | undefined;
        realmURL: URL | undefined;
      };
      multiSelect?: boolean;
      createNewCard?: CreateNewCard;
      preselectedCardTypeQuery?: Query;
      consumingRealm?: URL;
      preselectConsumingRealm?: boolean;
      lockConsumingRealm?: boolean;
      preselectedCardUrls?: string[];
    },
  ): Promise<undefined | string | string[]> {
    let result = await this._chooseCard.perform(
      {
        // default to cardTitle sort so that we can maintain stability in
        // the ordering of the search results (server sorts results
        // by order indexed by default)
        sort: [
          {
            on: {
              module: baseRRI('card-api'),
              name: 'CardDef',
            },
            by: 'cardTitle',
          },
        ],
        ...query,
      },
      opts,
    );
    if (opts?.multiSelect) {
      return result;
    }
    return result?.[0];
  }

  private _chooseCard = task(
    async (
      query: CardChooserQuery,
      opts: {
        offerToCreate?: {
          ref: CodeRef;
          relativeTo: URL | undefined;
          realmURL: URL | undefined;
        };
        multiSelect?: boolean;
        preselectedCardTypeQuery?: Query;
        consumingRealm?: URL;
        preselectConsumingRealm?: boolean;
        lockConsumingRealm?: boolean;
        preselectedCardUrls?: string[];
      } = {},
    ) => {
      // The task stays running until the user picks, so the waiter covers
      // only the opening: settled() then means the chooser is showing.
      let opening = openingWaiter.beginAsync();
      let request: Request;
      try {
        await this.realmServer.ready;
        // Preload realm info without blocking the modal from opening.
        let prefetchRealmInfo = Promise.all(
          this.realmServer.availableRealmIdentifiers.map(async (realmURL) => {
            let resource = this.realm.getOrCreateRealmResource(realmURL);
            try {
              await resource.fetchInfo();
            } catch (error) {
              // Keep any existing realm info if the fetch fails; non-fatal for modal.

              console.warn(
                'Failed to fetch realm info for',
                realmURL.toString?.() ?? realmURL,
                error,
              );
            }
          }),
        );
        if (isTesting()) {
          await prefetchRealmInfo;
        } else {
          void prefetchRealmInfo;
        }
        this.stateId++;
        let title = await chooseCardTitle(
          query.filter,
          this.loaderService.loader,
          opts?.multiSelect,
        );
        request = new TrackedObject<Request>({
          deferred: new Deferred(),
          opts,
        });
        let preselectedCardUrl: string | undefined;
        if (opts?.preselectedCardTypeQuery) {
          // The result is used as a card instance; store.search pins
          // `scope: 'cards'`, so the raw query resolves to card instances only.
          let instances: CardDef[] = await this.store.search(
            opts.preselectedCardTypeQuery,
            this.realmServer.availableRealmIdentifiers,
          );
          if (instances?.[0]?.id) {
            preselectedCardUrl = `${instances[0].id}.json`;
          }
        }
        let preselectedCardUrls = (
          opts?.preselectedCardUrls?.length
            ? opts.preselectedCardUrls
            : preselectedCardUrl
              ? [preselectedCardUrl]
              : []
        ).map((url) => (url.endsWith('.json') ? url : `${url}.json`));

        let cardChooserState = new TrackedObject<State>({
          id: this.stateId,
          request,
          chooseCardTitle: title,
          searchKey: '',
          dismissModal: false,
          baseFilter: query.filter,
          availableRealmUrls: this.realmServer.availableRealmIdentifiers,
          selectedCards: preselectedCardUrls,
          multiSelect: opts?.multiSelect ?? false,
          hasPreselectedCard: preselectedCardUrls.length > 0,
          consumingRealm: opts.consumingRealm,
          preselectConsumingRealm: opts.preselectConsumingRealm,
          lockConsumingRealm: opts.lockConsumingRealm,
        });
        // One task serves the whole stack, so a chooser opening on top must not
        // read as searching for text typed in the one underneath.
        this.debouncedSetSearchKey.cancelAll();
        this.stateStack.push(cardChooserState);
      } finally {
        openingWaiter.endAsync(opening);
      }
      return await request.deferred.promise;
    },
  );

  // Typing waits for a pause before searching, so a burst of keystrokes runs
  // one search instead of one per key. While it waits, `isRunning` tells the
  // results to show they are searching.
  private debouncedSetSearchKey = restartableTask(
    async (state: State, searchKey: string) => {
      // Clearing the field drops the selection at once; only text waits.
      if (searchKey) {
        await timeout(SEARCH_KEY_DEBOUNCE_MS);
      }
      state.searchKey = searchKey;
      if (!searchKey) {
        state.selectedCards = [];
        state.hasPreselectedCard = false;
      }
    },
  );

  @action private selectFromSearch(selection: string | NewCardArgs): void {
    if (!this.state || !selection) {
      return;
    }
    if (this.state.multiSelect) {
      // Toggle: add if absent, remove if present
      const idx = this.state.selectedCards.findIndex((s) =>
        selectionEquals(s, selection),
      );
      if (idx >= 0) {
        this.state.selectedCards = this.state.selectedCards.filter(
          (_, i) => i !== idx,
        );
      } else {
        this.state.selectedCards = [...this.state.selectedCards, selection];
      }
    } else {
      // Single-select: replace
      this.state.selectedCards = [selection];
    }
    this.state.hasPreselectedCard = false;
  }

  @action private submitFromSearch(selection: string | NewCardArgs): void {
    if (!this.state) {
      return;
    }
    if (this.state.multiSelect && typeof selection === 'string') {
      // In multi-select, double-click on existing cards just toggles (don't submit)
      this.selectFromSearch(selection);
      return;
    }
    this.state.selectedCards = [selection];
    this.pickCards(this.state);
  }

  @action private selectAll(cards: string[]): void {
    if (!this.state) {
      return;
    }
    this.state.selectedCards = [...cards];
  }

  @action private deselectAll(): void {
    if (!this.state) {
      return;
    }
    this.state.selectedCards = [];
  }

  @action private pickCards(state?: State) {
    this.pickCard.perform(state);
  }

  pickCard = restartableTask(async (state?: State) => {
    let currentState = state ?? this.state;
    if (!currentState) {
      return;
    }

    let cardIds: string[] = [];
    for (let selectedItem of currentState.selectedCards) {
      if (typeof selectedItem === 'string') {
        cardIds.push(selectedItem.replace(/\.json$/, ''));
      } else {
        // NewCardArgs — create the card
        let newCardId = await this.createNewTask.perform(
          selectedItem.ref,
          selectedItem.relativeTo
            ? new URL(selectedItem.relativeTo)
            : undefined,
          new URL(selectedItem.realmURL),
          selectedItem.localDir,
        );
        if (newCardId) {
          cardIds.push(newCardId.replace(/\.json$/, ''));
        }
      }
    }

    let request = currentState.request;
    if (request) {
      request.deferred.fulfill(cardIds.length > 0 ? cardIds : undefined);
    }

    // Remove state from stack
    let stateIndex = this.stateStack.findIndex(
      (s) => s.id === currentState!.id,
    );
    if (stateIndex >= 0) {
      // A create can finish after another chooser opened on top; its pending
      // search belongs to that chooser, so leave it running.
      if (this.state?.id === currentState.id) {
        this.debouncedSetSearchKey.cancelAll();
      }
      this.stateStack.splice(stateIndex, 1);
    }
  });

  @action private handleKeydown(event: Event) {
    if ((event as KeyboardEvent).key === 'Escape') {
      this.cancelPick();
    }
  }

  @action private cancelPick() {
    if (!this.state) {
      return;
    }
    let request = this.state.request;
    if (request) {
      request.deferred.fulfill(undefined);
    }
    this.debouncedSetSearchKey.cancelAll();
    this.stateStack.pop();
  }

  private createNewTask = task(
    async (
      ref: CodeRef,
      relativeTo: URL | undefined /* this should be the spec ID */,
      realmURL: URL | undefined,
      localDir: string | undefined,
    ) => {
      if (!this.state) {
        return;
      }
      let newCardId: string | undefined;
      this.state.dismissModal = true;
      if (this.state.request.opts?.createNewCard) {
        newCardId = await this.state.request.opts?.createNewCard(
          ref,
          relativeTo,
          {
            isLinkedCard: true,
            realmURL,
            ...(localDir ? { localDir } : {}),
          },
        );
      } else {
        throw new Error('createNewCard method not provided');
      }
      return newCardId;
    },
  );
}

async function chooseCardTitle(
  filter: Filter | undefined,
  loader: Loader,
  multiSelect?: boolean,
): Promise<string> {
  if (!filter) {
    return DEFAULT_CHOOOSE_CARD_TITLE;
  }
  let suggestions = await suggestCardChooserTitle(filter, 0, {
    loader,
    multiSelect,
  });
  return (
    getSuggestionWithLowestDepth(suggestions) ?? DEFAULT_CHOOOSE_CARD_TITLE
  );
}
