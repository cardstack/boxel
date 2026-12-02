import { fn } from '@ember/helper';
import { on } from '@ember/modifier';
import { action } from '@ember/object';
import { service } from '@ember/service';
import Component from '@glimmer/component';
import { cached } from '@glimmer/tracking';

import {
  trimJsonExtension,
  type RealmIdentifier,
  type RealmResourceIdentifier,
  type RenderableSearchEntryLike,
  type SearchEntryWireQuery,
} from '@cardstack/runtime-common';

import SearchResults from '@cardstack/host/components/search/search-results';
import {
  htmlComponent,
  type HTMLComponent,
} from '@cardstack/host/lib/html-component';
import { StackItem } from '@cardstack/host/lib/stack-item';
import { getSearchEntriesResource } from '@cardstack/host/resources/search-entries';
import type NetworkService from '@cardstack/host/services/network';
import type OperatorModeStateService from '@cardstack/host/services/operator-mode-state-service';
import type RealmService from '@cardstack/host/services/realm';

import fitPage from './fit-page';
import { cardsReindexed } from './workspace-pins';

// A desk has room for this many pins; the rest stay on the workspace's Home.
const MAX_DESK_PINS = 4;

// Only the first pins are searched, with room for some whose cards are gone,
// so a workspace with many pins doesn't fetch them all for one desk.
const SEARCHED_PINS = MAX_DESK_PINS * 2;

// The collage is laid out on a page this many design pixels wide and zoomed
// to the desk, so each card lays itself out the way it really looks and the
// desk shows a miniature of it, not a few cards blown up to fill it.
const COLLAGE_PAGE_WIDTH_PX = 900;

interface Signature {
  Element: HTMLDivElement;
  Args: {
    // The pinned cards' ids, in the workspace's order.
    cardIds: RealmResourceIdentifier[];
    // The workspace whose desk this is. A pin opens over its Home.
    realmIdentifier: RealmIdentifier;
    workspaceName: string;
  };
}

interface DeskPin {
  id: RealmResourceIdentifier;
  title: string | undefined;
  // The card's fitted preview, when the index holds a usable one.
  preview: RenderableSearchEntryLike | undefined;
  typeIcon: HTMLComponent | undefined;
}

// A workspace's pinned cards, collaged on its desk from their prerendered
// fitted HTML, so no card code loads on the dashboard. A card with no usable
// fitted rendering, not made yet or failed, shows a placeholder with its
// title and type icon until it has one. Each pin is its own control and
// opens its card.
export default class PinnedCards extends Component<Signature> {
  @service declare private network: NetworkService;
  @service declare private operatorModeStateService: OperatorModeStateService;
  @service declare private realm: RealmService;

  // The pin URLs whose realm has been looked up. A lookup is started once
  // per pin: a pin in an unreachable realm never resolves, and the query
  // re-runs each time any realm is found.
  private lookedUp = new Set<string>();

  // Each type icon is parsed once and kept, so a re-run leaves it as it is.
  private typeIcons = new Map<string, HTMLComponent>();

  // The first pins, not just the ones a desk draws, so a pin whose card is
  // gone gives its place to the next one. A pin waits for its realm to be
  // known, which `info` looks up; the searches run again once it is.
  @cached
  private get searchedPins():
    | Pick<SearchEntryWireQuery, 'realms' | 'cardUrls'>
    | undefined {
    let { virtualNetwork } = this.network;
    let realms = new Set<string>();
    let cardUrls: string[] = [];
    for (let id of this.args.cardIds.slice(0, SEARCHED_PINS)) {
      let url: string;
      try {
        url = virtualNetwork.toURL(id).href;
      } catch {
        continue;
      }
      if (!this.lookedUp.has(url)) {
        this.lookedUp.add(url);
        this.realm.info(url);
      }
      let realmURL = this.realm.realmURLOf(url);
      if (realmURL) {
        realms.add(realmURL);
        cardUrls.push(`${url}.json`);
      }
    }
    return cardUrls.length > 0 ? { realms: [...realms], cardUrls } : undefined;
  }

  // Which pinned cards exist, with their titles. It reads only the cards'
  // data, so it finds a card whose render failed. Only a write to a pinned
  // card can change what it finds.
  private cards = getSearchEntriesResource(
    this,
    () => {
      let pins = this.searchedPins;
      return pins
        ? { ...pins, scope: 'cards', fields: { entry: ['item.cardTitle'] } }
        : undefined;
    },
    {
      // A failed search has no cards to wait on, so any change retries it.
      refreshOn: (event) =>
        this.cards.errors !== undefined ||
        cardsReindexed(event, this.searchedPins?.cardUrls ?? []),
      refreshPromptly: true,
    },
  );

  // The pinned cards' fitted renderings and type icons. A card with no
  // rendering still answers, with an empty one.
  private get renderingsQuery(): SearchEntryWireQuery | undefined {
    let pins = this.searchedPins;
    return pins
      ? {
          ...pins,
          scope: 'cards',
          filter: { eq: { htmlQuery: { eq: { format: 'fitted' } } } },
          fields: { entry: ['html'] },
        }
      : undefined;
  }

  // The workspace's order decides the desk: the first pins whose cards
  // exist take its spots. A pin waits until both searches have answered for
  // it, so a card that has a preview doesn't flash a placeholder first, or,
  // once the title search has failed, until its preview has.
  // Entries are named by URL and pins by either form, so both are folded
  // to one before they're matched. Each pin keeps its own id, which is what
  // opens it.
  private deskPins = (renderings: RenderableSearchEntryLike[]): DeskPin[] => {
    let { virtualNetwork } = this.network;
    let byPin = <T extends { id: string }>(entries: T[]) =>
      new Map(
        entries.map((entry) => [
          virtualNetwork.unresolveURL(trimJsonExtension(entry.id)),
          entry,
        ]),
      );
    let cards = byPin(this.cards.entries);
    // A failed title search holds no cards, or only those from its last
    // answer, so until it recovers the desk also draws any pin whose
    // preview loaded.
    let cardsFailed = this.cards.errors !== undefined;
    let renderingsByPin = byPin(renderings);
    let pins: DeskPin[] = [];
    for (let id of this.args.cardIds) {
      let key = virtualNetwork.unresolveURL(id);
      let card = cards.get(key);
      let rendering = renderingsByPin.get(key);
      if (!rendering) {
        continue;
      }
      let preview =
        rendering.html?.html != null && !rendering.isError
          ? rendering
          : undefined;
      if (!card && !(cardsFailed && preview)) {
        continue;
      }
      let title = card?.item?.attributes?.cardTitle;
      pins.push({
        id,
        title: typeof title === 'string' && title ? title : undefined,
        preview,
        typeIcon: preview ? undefined : this.typeIcon(rendering.iconHtml),
      });
      if (pins.length === MAX_DESK_PINS) {
        break;
      }
    }
    return pins;
  };

  private typeIcon(iconHtml: string | undefined): HTMLComponent | undefined {
    if (!iconHtml) {
      return undefined;
    }
    let icon = this.typeIcons.get(iconHtml);
    if (!icon) {
      icon = htmlComponent(iconHtml);
      this.typeIcons.set(iconHtml, icon);
    }
    return icon;
  }

  private pinLabel = (pin: DeskPin) =>
    pin.title
      ? `Open ${pin.title}`
      : `Open pinned card in ${this.args.workspaceName}`;

  // Over the workspace's Home, as opening it from the Home does, whatever
  // realm the pinned card is in.
  @action private async openPin(cardId: RealmResourceIdentifier) {
    await this.operatorModeStateService.openWorkspace(
      this.args.realmIdentifier,
    );
    this.operatorModeStateService.addItemToStack(
      new StackItem({
        id: cardId,
        stackIndex: 0,
        format: 'isolated',
        type: 'card',
      }),
    );
  }

  <template>
    <div class='pinned-cards' {{fitPage COLLAGE_PAGE_WIDTH_PX}} ...attributes>
      <SearchResults
        @query={{this.renderingsQuery}}
        @mode='none'
        @overlays={{false}}
        as |results|
      >
        {{#let (this.deskPins results.entries) as |pins|}}
          {{#if pins.length}}
            <ul
              class='collage pins-{{pins.length}}'
              aria-label='Pinned cards in {{@workspaceName}}'
              data-pinned-collage
              data-test-pinned-cards
            >
              {{#each pins key='id' as |pin|}}
                <li class='pin'>
                  <button
                    type='button'
                    class='pin-button'
                    aria-label={{this.pinLabel pin}}
                    {{on 'click' (fn this.openPin pin.id)}}
                    data-test-pinned-card={{pin.id}}
                  >
                    {{#if pin.preview}}
                      {{! A preview, not the card: nothing in it takes focus.
                          The dashboard is dark; a card shows in its own
                          theme, which defaults to light. }}
                      <span
                        class='pin-render'
                        data-theme='light'
                        inert
                        data-test-pinned-card-preview
                      >
                        <pin.preview.component class='pin-card' />
                      </span>
                    {{else}}
                      <span
                        class='pin-placeholder'
                        data-test-pinned-card-placeholder
                      >
                        <span class='pin-placeholder-body'>
                          {{#if pin.typeIcon}}
                            <pin.typeIcon
                              class='pin-placeholder-icon'
                              width='48'
                              height='48'
                              aria-hidden='true'
                              data-test-pinned-card-placeholder-icon
                            />
                          {{/if}}
                          <span
                            class='pin-placeholder-title'
                            data-test-pinned-card-placeholder-title
                          >{{pin.title}}</span>
                        </span>
                      </span>
                    {{/if}}
                  </button>
                </li>
              {{/each}}
            </ul>
          {{/if}}
        {{/let}}
      </SearchResults>
    </div>

    <style scoped>
      /* Metrics in design pixels, before the zoom. */
      .pinned-cards {
        --_pinned-cards-gap: 1.125rem;
        --_pinned-cards-radius: 1.125rem;
        --_pinned-cards-placeholder-padding: 1.5rem;
        --_pinned-cards-placeholder-blur: 0.75rem;
        position: relative;
        min-height: 0;
        /* The space between cards is wallpaper, which opens the workspace;
           only the cards take clicks. */
        pointer-events: none;
      }
      /* Everything inside is in design pixels; one zoom fits it to the desk. */
      .collage {
        position: absolute;
        top: 0;
        left: 0;
        display: grid;
        grid-template-columns: minmax(0, 1fr);
        grid-template-rows: minmax(0, 1fr);
        gap: var(--_pinned-cards-gap);
        width: var(--page-width);
        height: var(--page-height);
        margin: 0;
        padding: 0;
        list-style: none;
        transform: scale(var(--page-zoom));
        transform-origin: 0 0;
      }
      /* Each count gets an arrangement with a lead card, so the desk reads
         as a collage rather than a grid of equals. */
      .pins-2 {
        grid-template-columns: minmax(0, 1.35fr) minmax(0, 1fr);
      }
      .pins-3,
      .pins-4 {
        grid-template-columns: minmax(0, 1.35fr) minmax(0, 1fr);
        grid-template-rows: repeat(2, minmax(0, 1fr));
      }
      .pins-4 {
        grid-template-columns: minmax(0, 1.3fr) minmax(0, 1fr) minmax(0, 1fr);
      }
      .pins-3 > .pin:first-child,
      .pins-4 > .pin:first-child {
        grid-row: 1 / span 2;
      }
      .pins-4 > .pin:nth-child(2) {
        grid-column: 2 / span 2;
      }
      .pin {
        min-width: 0;
        min-height: 0;
      }
      .pin-button {
        position: relative;
        display: block;
        width: 100%;
        height: 100%;
        padding: 0;
        border: 0;
        border-radius: var(--_pinned-cards-radius);
        overflow: hidden;
        /* Clear until the card paints its own face, with a faint edge
           holding its place, so a loading pin doesn't flash over the
           wallpaper. */
        background-color: transparent;
        box-shadow: inset 0 0 0 1px var(--boxel-light-25);
        pointer-events: auto;
        transition: transform var(--boxel-transition);
      }
      @media (hover: hover) and (prefers-reduced-motion: no-preference) {
        .pin-button:hover {
          transform: translateY(-0.25rem);
        }
      }
      /* Drawn in design pixels: the zoom brings it to about the dashboard
         ring's width. */
      .pin-button:focus-visible {
        outline: 4px solid var(--boxel-highlight);
        outline-offset: 4px;
      }
      /* The frame owns the corner radius, so every card keeps the same one
         whatever its own template paints. Fitted cards size themselves to
         this box through their container queries. */
      .pin-render {
        position: absolute;
        inset: 0;
        container-name: fitted-card;
        container-type: size;
      }
      .pin-card {
        width: 100%;
        height: 100%;
      }
      /* Quiet on purpose: dark glass over the wallpaper, so it holds the
         card's spot without reading as an error, and its text stays
         readable over any wallpaper. */
      .pin-placeholder {
        position: absolute;
        inset: 0;
        container: pin-placeholder / size;
        background-color: var(--boxel-dark-50);
        backdrop-filter: blur(var(--_pinned-cards-placeholder-blur));
        color: var(--boxel-light);
      }
      .pin-placeholder-body {
        box-sizing: border-box;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: var(--boxel-sp);
        height: 100%;
        padding: var(--_pinned-cards-placeholder-padding);
        font: 600 var(--boxel-font-lg);
        text-align: center;
      }
      .pin-placeholder-icon {
        flex: none;
        color: var(--boxel-light-70);
      }
      .pin-placeholder-title {
        display: -webkit-box;
        min-width: 0;
        max-width: 100%;
        overflow: hidden;
        overflow-wrap: break-word;
        -webkit-box-orient: vertical;
        -webkit-line-clamp: 3;
        text-wrap: balance;
      }
      /* A short spot has no room to stack them. */
      @container pin-placeholder (height < 14rem) {
        .pin-placeholder-body {
          flex-direction: row;
          text-align: start;
        }
        .pin-placeholder-title {
          -webkit-line-clamp: 2;
        }
      }
    </style>
  </template>
}
