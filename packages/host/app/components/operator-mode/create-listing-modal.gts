import { fn } from '@ember/helper';
import { on } from '@ember/modifier';
import { action } from '@ember/object';
import { service } from '@ember/service';
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';

import { task } from 'ember-concurrency';
import perform from 'ember-concurrency/helpers/perform';
import onKeyMod from 'ember-keyboard/modifiers/on-key';

import {
  Button,
  FieldContainer,
  IconButton,
  LoadingIndicator,
} from '@cardstack/boxel-ui/components';

import { IconX, IconPlus } from '@cardstack/boxel-ui/icons';

import {
  baseCardRef,
  chooseCard,
  isResolvedCodeRef,
  rri,
  type ToolContext,
  type ResolvedCodeRef,
  type SearchEntryWireQuery,
} from '@cardstack/runtime-common';

import ModalContainer from '@cardstack/host/components/modal-container';
import { SelectedTypePill } from '@cardstack/host/components/operator-mode/create-file-modal';
import RealmIcon from '@cardstack/host/components/realm-icon';
import RealmURLTooltip from '@cardstack/host/components/realm-url-tooltip';
import SearchResults from '@cardstack/host/components/search/search-results';
import { Submodes } from '@cardstack/host/components/submode-switcher';

import type LoaderService from '@cardstack/host/services/loader-service';
import type OperatorModeStateService from '@cardstack/host/services/operator-mode-state-service';
import type RealmService from '@cardstack/host/services/realm';
import type ToolService from '@cardstack/host/services/tool-service';
import { removeCardJsonExtension } from '@cardstack/host/utils/search/types';

interface Signature {
  Args: {};
}

export default class CreateListingModal extends Component<Signature> {
  @service declare private toolService: ToolService;
  @service declare private loaderService: LoaderService;
  @service declare private operatorModeStateService: OperatorModeStateService;
  @service declare private realm: RealmService;

  @tracked private _selectedExampleURLs: string[] | null = null;
  @tracked private _selectedSupportingCardURLs: string[] | null = null;

  private get payload() {
    return this.operatorModeStateService.createListingModalPayload;
  }

  private get isModalOpen() {
    return Boolean(this.payload);
  }

  private get targetRealmURL() {
    return this.payload?.targetRealm;
  }

  private get realmInfo() {
    let payload = this.payload;
    if (!payload) {
      return undefined;
    }
    return this.realm.info(payload.targetRealm);
  }

  private get codeRef(): ResolvedCodeRef | undefined {
    let codeRef = this.payload?.codeRef;
    return codeRef && isResolvedCodeRef(codeRef) ? codeRef : undefined;
  }

  private get codeRefTitle(): string {
    return this.codeRef?.name ?? 'Unknown';
  }

  private get codeRefId(): string {
    return this.codeRef?.module ?? '';
  }

  private get selectedExampleURLs(): string[] {
    return this._selectedExampleURLs ?? this.payload?.openCardIds ?? [];
  }

  private get hasSelectedExamples(): boolean {
    return this.selectedExampleURLs.length > 0;
  }

  private get shouldShowExampleRow(): boolean {
    return (this.payload?.declarationKind ?? 'card') === 'card';
  }

  private get selectedSupportingCardURLs(): string[] {
    return (
      this._selectedSupportingCardURLs ?? this.payload?.supportingCardIds ?? []
    );
  }

  private get hasSelectedSupportingCards(): boolean {
    return this.selectedSupportingCardURLs.length > 0;
  }

  // The `entry` query for a row's selected cards: scoped to the chosen card
  // URLs (matched by index file URL, hence the `.json` suffixing) and their
  // realms, with the `atom` rendering bound through the filter's `htmlQuery`
  // (the way to select a prerendered format). The engine lifts the htmlQuery
  // binding out of the eq (which then dissolves). `scope: 'cards'` pins the
  // instance row, dropping each card's dual-indexed `.json` file row that
  // shares its `cardUrls` URL.
  private atomSearchQuery(cardURLs: string[]): SearchEntryWireQuery {
    let cardUrls = cardURLs.map((url) =>
      url.endsWith('.json') ? url : `${url}.json`,
    );
    let realms = cardURLs.flatMap((cardUrl) => {
      try {
        let realmURL = this.realm.realmOf(rri(cardUrl));
        return realmURL ? [realmURL] : [];
      } catch (_error) {
        return [];
      }
    });
    return {
      cardUrls,
      realms: [...new Set(realms)],
      scope: 'cards',
      filter: {
        eq: {
          htmlQuery: { eq: { format: 'atom' } },
        },
      },
    };
  }

  private get exampleSearchQuery(): SearchEntryWireQuery {
    return this.atomSearchQuery(this.selectedExampleURLs);
  }

  private get supportingCardSearchQuery(): SearchEntryWireQuery {
    return this.atomSearchQuery(this.selectedSupportingCardURLs);
  }

  private chooseExamples = task(async () => {
    let codeRef = this.codeRef;
    if (!codeRef) {
      return;
    }
    let consumingRealm = this.payload?.targetRealm
      ? new URL(this.payload.targetRealm)
      : undefined;
    let selected = await chooseCard(
      { filter: { type: codeRef } },
      {
        multiSelect: true,
        consumingRealm,
        preselectConsumingRealm: true,
        preselectedCardUrls: this.selectedExampleURLs,
      },
    );
    if (selected) {
      this._selectedExampleURLs = selected;
    }
  });

  @action private removeSelectedExample(urlToRemove: string) {
    let normalizedUrlToRemove = removeCardJsonExtension(urlToRemove);
    this._selectedExampleURLs = this.selectedExampleURLs.filter(
      (url) => removeCardJsonExtension(url) !== normalizedUrlToRemove,
    );
  }

  private chooseSupportingCards = task(async () => {
    let consumingRealm = this.payload?.targetRealm
      ? new URL(this.payload.targetRealm)
      : undefined;
    let selected = await chooseCard(
      { filter: { type: baseCardRef } },
      {
        multiSelect: true,
        consumingRealm,
        preselectConsumingRealm: true,
        preselectedCardUrls: this.selectedSupportingCardURLs,
      },
    );
    if (selected) {
      this._selectedSupportingCardURLs = selected;
    }
  });

  @action private removeSelectedSupportingCard(urlToRemove: string) {
    let normalizedUrlToRemove = removeCardJsonExtension(urlToRemove);
    this._selectedSupportingCardURLs = this.selectedSupportingCardURLs.filter(
      (url) => removeCardJsonExtension(url) !== normalizedUrlToRemove,
    );
  }

  private createListing = task(async () => {
    let payload = this.payload;
    if (!payload) {
      throw new Error('Cannot create listing without a modal payload');
    }

    let codeRef = this.codeRef;
    if (!codeRef) {
      throw new Error('Cannot create listing without a resolved code ref');
    }

    let targetRealm = payload.targetRealm;
    let openCardIds = this.selectedExampleURLs;
    let supportingCardIds = this.selectedSupportingCardURLs;

    // Load listing-create from the catalog realm at runtime so we pick up
    // whatever version is shipped in the realm content, not a stale
    // host-bundled copy.
    //
    // Why runtime `loader.import` and not a static ESM `import`: the
    // `@cardstack/catalog/` prefix is resolved by the boxel virtual network
    // (registered in services/network.ts) — that mapping only exists at
    // runtime. Vite/Embroider has no equivalent alias and the host doesn't
    // depend on `@cardstack/catalog`, so a static import would fail to
    // resolve at build time. The realm content also imports things like
    // `@cardstack/boxel-host/tools/...` which are likewise loader-only
    // specifiers, so the catalog file isn't independently buildable. Going
    // through the loader is the only path that resolves both correctly.
    let module = await this.loaderService.loader.import<{
      default: new (toolContext: ToolContext) => {
        execute: (input: {
          codeRef: ResolvedCodeRef;
          targetRealm: string;
          openCardIds: string[];
          supportingCardIds: string[];
        }) => Promise<{
          listing?: { id?: string };
          backgroundWork?: Promise<unknown>;
        }>;
      };
    }>('@cardstack/catalog/commands/listing-create');
    let ListingCreateCommand = module.default;

    let result = await new ListingCreateCommand(
      this.toolService.toolContext,
    ).execute({
      codeRef,
      targetRealm,
      openCardIds,
      supportingCardIds,
    });

    // Navigate to the listing in code mode with isolated preview
    let cardUrl = result?.listing?.id;
    if (cardUrl) {
      if (this.operatorModeStateService.workspaceChooserOpened) {
        this.operatorModeStateService.closeWorkspaceChooser();
      }
      this.operatorModeStateService.updateSubmode(Submodes.Code);
      await this.operatorModeStateService.updateCodePath(
        new URL(cardUrl + '.json'),
        'preview',
      );
      this.operatorModeStateService.updateCardPreviewFormat('isolated');
    }

    // Keep modal open while background auto-patching runs
    let backgroundWork = (result as any)?.backgroundWork;
    if (backgroundWork) {
      await backgroundWork;
    }

    this._selectedExampleURLs = null;
    this._selectedSupportingCardURLs = null;
    this.operatorModeStateService.dismissCreateListingModal();
  });

  @action private onClose() {
    this._selectedExampleURLs = null;
    this._selectedSupportingCardURLs = null;
    this.operatorModeStateService.dismissCreateListingModal();
  }

  <template>
    {{#if this.isModalOpen}}
      <ModalContainer
        class='create-listing-modal'
        @cardContainerClass='create-listing'
        @title='Create Listing'
        @size='small'
        @isOpen={{this.isModalOpen}}
        @onClose={{this.onClose}}
        data-test-create-listing-modal
      >
        <:content>
          <p class='description'>
            You need a listing to share your code with others and publish to
            catalogs.
          </p>
          <FieldContainer @label='Create In' @tag='label' class='field'>
            <div class='field-contents' data-test-create-listing-target-realm>
              {{#if this.realmInfo}}
                <RealmURLTooltip @urlInRealm={{this.targetRealmURL}}>
                  <RealmIcon class='realm-icon' @realmInfo={{this.realmInfo}} />
                </RealmURLTooltip>
                <span>{{this.realmInfo.name}}</span>
              {{/if}}
            </div>
          </FieldContainer>

          <FieldContainer @label='CodeRef' class='field'>
            <div class='field-contents' data-test-create-listing-coderef>
              <SelectedTypePill
                @title={{this.codeRefTitle}}
                @id={{this.codeRefId}}
              />
            </div>
          </FieldContainer>

          {{#if this.shouldShowExampleRow}}
            <FieldContainer
              @label='Examples'
              class='field examples-field-container'
            >
              <div
                class='field-contents examples-field'
                data-test-create-listing-examples
              >
                {{#if this.hasSelectedExamples}}
                  <div class='selected-cards-list' data-test-selected-examples>
                    <SearchResults
                      @query={{this.exampleSearchQuery}}
                      @mode='none'
                      as |results|
                    >
                      {{#if results.isLoading}}
                        <div class='selected-card-loading'>
                          <LoadingIndicator />
                        </div>
                      {{else}}
                        {{#each results.entries key='id' as |entry|}}
                          <div
                            class='selected-card-atom'
                            data-test-selected-example={{entry.id}}
                            data-test-card-format='atom'
                          >
                            <entry.component />
                            <IconButton
                              class='selected-card-remove-button'
                              @icon={{IconX}}
                              @height='10'
                              @width='10'
                              aria-label='Remove example'
                              {{on
                                'click'
                                (fn this.removeSelectedExample entry.id)
                              }}
                              data-test-selected-example-remove={{entry.id}}
                            />
                          </div>
                        {{/each}}
                      {{/if}}
                    </SearchResults>
                  </div>
                {{else}}
                  <span class='no-cards-message'>No examples selected</span>
                {{/if}}
                <Button
                  class='add-cards-button'
                  @size='small'
                  @kind='muted'
                  @loading={{this.chooseExamples.isRunning}}
                  {{on 'click' (perform this.chooseExamples)}}
                  data-test-choose-examples-button
                >
                  <IconPlus width='12px' height='12px' />
                  Add Examples
                </Button>
              </div>
            </FieldContainer>

            <FieldContainer
              @label='Supporting Cards'
              class='field examples-field-container'
            >
              <div
                class='field-contents examples-field'
                data-test-create-listing-supporting-cards
              >
                <p class='field-hint'>
                  Installed with the listing, but not shown on the listing page.
                </p>
                {{#if this.hasSelectedSupportingCards}}
                  <div
                    class='selected-cards-list'
                    data-test-selected-supporting-cards
                  >
                    <SearchResults
                      @query={{this.supportingCardSearchQuery}}
                      @mode='none'
                      as |results|
                    >
                      {{#if results.isLoading}}
                        <div class='selected-card-loading'>
                          <LoadingIndicator />
                        </div>
                      {{else}}
                        {{#each results.entries key='id' as |entry|}}
                          <div
                            class='selected-card-atom'
                            data-test-selected-supporting-card={{entry.id}}
                            data-test-card-format='atom'
                          >
                            <entry.component />
                            <IconButton
                              class='selected-card-remove-button'
                              @icon={{IconX}}
                              @height='10'
                              @width='10'
                              aria-label='Remove supporting card'
                              {{on
                                'click'
                                (fn this.removeSelectedSupportingCard entry.id)
                              }}
                              data-test-selected-supporting-card-remove={{entry.id}}
                            />
                          </div>
                        {{/each}}
                      {{/if}}
                    </SearchResults>
                  </div>
                {{else}}
                  <span class='no-cards-message'>No supporting cards selected</span>
                {{/if}}
                <Button
                  class='add-cards-button'
                  @size='small'
                  @kind='muted'
                  @loading={{this.chooseSupportingCards.isRunning}}
                  {{on 'click' (perform this.chooseSupportingCards)}}
                  data-test-choose-supporting-cards-button
                >
                  <IconPlus width='12px' height='12px' />
                  Add Supporting Cards
                </Button>
              </div>
            </FieldContainer>
          {{/if}}
        </:content>
        <:footer>
          <div class='footer-buttons'>
            {{#if this.createListing.isRunning}}
              <p
                class='footer-loading-message'
                data-test-create-listing-loading
              >
                Setting up your
                <strong>{{this.codeRefTitle}}</strong>
                listing. This may take a moment...
              </p>
            {{else}}
              <Button
                @size='tall'
                {{on 'click' this.onClose}}
                {{onKeyMod 'Escape'}}
                data-test-create-listing-cancel-button
              >
                Cancel
              </Button>
            {{/if}}
            <Button
              @kind='primary'
              @size='tall'
              @loading={{this.createListing.isRunning}}
              @disabled={{this.createListing.isRunning}}
              {{on 'click' (perform this.createListing)}}
              {{onKeyMod 'Enter'}}
              data-test-create-listing-confirm-button
            >
              Create
            </Button>
          </div>
        </:footer>
      </ModalContainer>
    {{/if}}

    <style scoped>
      .create-listing-modal {
        --horizontal-gap: var(--boxel-sp-xs);
        --stack-card-footer-height: auto;
      }
      .create-listing-modal > :deep(.boxel-modal__inner) {
        display: flex;
      }
      .create-listing-modal :deep(.dialog-box__content) {
        display: flex;
        flex-direction: column;
      }
      .field-contents {
        display: flex;
        align-items: center;
        gap: var(--horizontal-gap);
      }
      .examples-field {
        display: flex;
        flex-direction: column;
        gap: var(--boxel-sp-xs);
      }
      .field-hint {
        font: var(--boxel-font-xs);
        color: var(--boxel-450);
        margin: 0;
      }
      .add-cards-button {
        --boxel-button-padding: var(--boxel-sp-xs) var(--boxel-sp-sm);
        align-self: flex-start;
        gap: var(--boxel-sp-xxxs);
      }
      .no-cards-message {
        font: var(--boxel-font-sm);
        color: var(--boxel-500);
        display: flex;
        align-items: center;
        justify-content: center;
        padding: var(--boxel-sp-sm);
        background-color: var(--boxel-100);
        border-radius: var(--boxel-border-radius);
        min-height: 3rem;
        width: 100%;
      }
      .selected-cards-list {
        display: flex;
        flex-wrap: wrap;
        gap: var(--boxel-sp-xs);
        min-width: 0;
        padding: var(--boxel-sp-sm);
        background-color: var(--boxel-100);
        border-radius: var(--boxel-border-radius);
        width: 100%;
        align-items: start;
      }
      .selected-card-atom {
        position: relative;
        min-width: 0;
        display: inline-flex;
        align-items: center;
      }
      .selected-card-atom
        :deep(.field-component-card.atom-format.display-container-true) {
        min-width: 0;
      }
      .selected-card-atom
        :deep(.field-component-card.atom-format.display-container-true) {
        padding-right: calc(
          var(--boxel-sp-xs) + var(--boxel-icon-sm) + var(--boxel-sp-6xs)
        );
      }
      .selected-card-atom :deep(.card) {
        border: none;
        box-shadow: none;
        background: transparent;
      }
      .selected-card-remove-button {
        --icon-color: var(--boxel-700);
        --icon-bg: transparent;
        --icon-border: transparent;
        --boxel-icon-button-width: var(--boxel-icon-sm);
        --boxel-icon-button-height: var(--boxel-icon-sm);
        position: absolute;
        top: 50%;
        right: var(--boxel-sp-4xs);
        transform: translateY(-50%);
        border-radius: 999px;
        opacity: 0.72;
      }
      .selected-card-remove-button:hover,
      .selected-card-remove-button:focus-visible {
        --icon-bg: var(--boxel-200);
        --icon-border: var(--boxel-200);
        --icon-color: var(--boxel-900);
        opacity: 1;
      }
      .selected-card-loading {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        min-width: 2rem;
        min-height: 3rem;
        width: 100%;
      }
      :deep(.create-listing) {
        height: 34rem;
      }
      .footer-loading-message {
        font: var(--boxel-font-sm);
        color: var(--boxel-500);
        margin: 0 auto 0 0;
        flex: 1;
        text-align: left;
        animation: fade-in 0.3s ease-out;
      }
      @keyframes fade-in {
        from {
          opacity: 0;
        }
        to {
          opacity: 1;
        }
      }
      .description {
        font: var(--boxel-font-sm);
        color: var(--boxel-500);
        margin: 0 0 var(--boxel-sp-sm);
      }
      .field + .field {
        margin-top: var(--boxel-sp-sm);
      }
      .field {
        display: flex;
        flex-wrap: nowrap;
        align-items: start;
        gap: var(--boxel-sp-xxxs) var(--horizontal-gap);
      }
      .field :deep(.label-container) {
        width: 8rem;
        flex-shrink: 0;
      }
      .field :deep(.content) {
        flex-grow: 1;
        min-width: 0;
      }
      .examples-field-container > :deep(.content) {
        align-self: start;
      }
      .realm-icon {
        --boxel-realm-icon-size: 1rem;
      }
      .footer-buttons {
        display: flex;
        align-items: center;
        gap: var(--horizontal-gap);
        width: 100%;
        justify-content: flex-end;
      }
    </style>
  </template>
}
