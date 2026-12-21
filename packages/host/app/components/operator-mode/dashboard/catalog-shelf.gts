import { associateDestroyableChild } from '@ember/destroyable';
import { concat, fn } from '@ember/helper';
import { on } from '@ember/modifier';
import { action } from '@ember/object';
import { guidFor } from '@ember/object/internals';
import { getOwner, setOwner } from '@ember/owner';
import { service } from '@ember/service';
import { buildWaiter } from '@ember/test-waiters';
import Component from '@glimmer/component';
import { cached, tracked } from '@glimmer/tracking';

import { Button } from '@cardstack/pretui/components/button';
import { add, and, eq } from '@cardstack/pretui/helpers';
import { modifier } from 'ember-modifier';

import { cn } from '@cardstack/boxel-ui/helpers';

import {
  resolveRRIReference,
  rri,
  trimJsonExtension,
  type RenderableSearchEntryLike,
  type SearchEntryWireQuery,
} from '@cardstack/runtime-common';

import SearchResults from '@cardstack/host/components/search/search-results';
import focusWhenSelected from '@cardstack/host/modifiers/focus-when-selected';
import {
  getSearchEntriesResource,
  type SearchEntriesResource,
} from '@cardstack/host/resources/search-entries';
import type NetworkService from '@cardstack/host/services/network';
import type OperatorModeStateService from '@cardstack/host/services/operator-mode-state-service';

import {
  LISTING_FIELDS,
  STORY_COUNT,
  linkedIds,
  storiesFrom,
  type ListingEntry,
  type Story,
} from './catalog-stories';
import fitPage from './fit-page';

import type KeyboardCursor from './keyboard-cursor';

// A story's art is the listing's example card, laid out as a page this many
// design pixels wide and zoomed into the frame.
const ART_PAGE_WIDTH_PX = 1000;

// Listings fetched to follow the featured ones: enough to fill the shelf once
// any without a thumbnail drop out.
const OTHER_LISTINGS_FETCHED = 12;

// One stand-in per story the shelf holds a place for.
const PENDING_STORIES = Array.from({ length: STORY_COUNT }, (_, i) => i);

const LISTING_TYPE = {
  module: rri('@cardstack/catalog/catalog-app/listing/listing'),
  name: 'Listing',
};

// Each catalog's last answered stories, kept while a changed query is out and
// across shelves, so the shelf doesn't blink, and a shelf shown again (as when
// Hosted is switched off) starts from them. Untracked: it only remembers.
const lastAnswers = new Map<string, Story[]>();

// Held from when a shelf starts watching its distance from the screen until
// the first report, so tests settle knowing whether the art is asked for.
const nearScreenWaiter = buildWaiter('catalog-shelf:near-screen');

// The shelf's stories. The catalog's index card names the listings that lead
// (`featured`); other listings follow. The dashboard loads them, not the
// shelf: its keyboard cursor steps through the stories, so it has to know them
// in the same render the shelf draws them in. Nothing is searched while
// there's no catalog to show, as when Hosted hides the shelf.
export class CatalogShelfStories {
  @service declare private network: NetworkService;

  private index: SearchEntriesResource;
  private featured: SearchEntriesResource;
  private others: SearchEntriesResource;

  // Destroyed with `parent`, which ends its searches.
  constructor(
    parent: object,
    // The catalog realm whose index card curates the shelf, while the shelf
    // is shown.
    private getRealmURL: () => string | null,
  ) {
    let owner = getOwner(parent);
    if (!owner) {
      throw new Error('CatalogShelfStories needs a parent with an owner');
    }
    setOwner(this, owner);
    associateDestroyableChild(parent, this);
    this.index = getSearchEntriesResource(
      this,
      (): SearchEntryWireQuery | undefined => {
        let realmURL = this.getRealmURL();
        return realmURL
          ? {
              realms: [realmURL],
              cardUrls: [`${realmURL}index.json`],
              scope: 'cards',
              fields: { entry: ['item.featured'] },
            }
          : undefined;
      },
    );
    this.featured = getSearchEntriesResource(
      this,
      (): SearchEntryWireQuery | undefined => {
        let realmURL = this.getRealmURL();
        return realmURL && this.featuredCardUrls.length
          ? {
              realms: [realmURL],
              cardUrls: this.featuredCardUrls,
              scope: 'cards',
              fields: { entry: LISTING_FIELDS },
            }
          : undefined;
      },
    );
    this.others = getSearchEntriesResource(
      this,
      (): SearchEntryWireQuery | undefined => {
        let realmURL = this.getRealmURL();
        return realmURL
          ? {
              realms: [realmURL],
              filter: { 'item.on': LISTING_TYPE },
              page: { number: 0, size: OTHER_LISTINGS_FETCHED },
              scope: 'cards',
              fields: { entry: LISTING_FIELDS },
            }
          : undefined;
      },
    );
  }

  // Every render of the catalogs section reads this, shelf or no shelf, so it
  // is where the searches end once there's no catalog.
  get realmURL(): string | null {
    let realmURL = this.getRealmURL();
    if (!realmURL) {
      this.endSearches();
    }
    return realmURL;
  }

  // Search results and links name cards by URL, by prefix-form identifier,
  // or relative to the card that links them; comparing them needs one form.
  private resolve = (link: string, base: string) => {
    try {
      return this.network.virtualNetwork.toURL(
        resolveRRIReference(link, rri(base)),
      ).href;
    } catch {
      return link;
    }
  };

  toListingEntry = (entry: {
    id: string;
    item?: ListingEntry['item'];
  }): ListingEntry => {
    let id = trimJsonExtension(entry.id);
    let realmURL = this.getRealmURL();
    return {
      id: realmURL ? this.resolve(id, realmURL) : id,
      item: entry.item,
    };
  };

  @cached
  private get featuredIds(): string[] {
    let index = this.index.entries[0];
    return index
      ? linkedIds(this.toListingEntry(index), 'featured', this.resolve)
      : [];
  }

  @cached
  private get featuredCardUrls(): string[] {
    return this.featuredIds.map((id) => `${id}.json`);
  }

  // Whether every search has answered for what it asks now. The featured
  // listings are asked for only once the index card answers, so without this
  // the other listings would fill the shelf first and then reshuffle.
  // A search starts when its resource is first read, so all three are read
  // before any answer is checked: otherwise each would wait for the one
  // before it.
  private get isAnswered() {
    let answered = (resource: SearchEntriesResource) =>
      resource.entriesQuery !== undefined || resource.errors !== undefined;
    let indexAnswered = answered(this.index);
    let othersAnswered = answered(this.others);
    let featuredFailed = Boolean(
      this.featured.errors && !this.featured.isLoading,
    );
    let asked = this.featured.entriesQuery?.cardUrls ?? [];
    if (!indexAnswered || !othersAnswered) {
      return false;
    }
    let wanted = this.featuredCardUrls;
    if (wanted.length === 0 || featuredFailed) {
      return true;
    }
    return (
      asked.length === wanted.length &&
      wanted.every((url, i) => asked[i] === url)
    );
  }

  // A search takes its current query only when it is read. With no catalog
  // that query is none, which cancels the search and ends its subscription
  // to the realm, so a shelf Hosted hides doesn't keep searching. This class
  // reads the catalog from `getRealmURL`; `realmURL`, which calls this, is for
  // the catalogs section.
  private endSearches() {
    for (let search of [this.index, this.featured, this.others]) {
      search.isLoading;
    }
  }

  // The stories the shelf shows, and the keyboard cursor steps through.
  @cached
  get stories(): Story[] {
    let realmURL = this.getRealmURL();
    if (!realmURL) {
      return [];
    }
    if (!this.isAnswered) {
      return lastAnswers.get(realmURL) ?? [];
    }
    let stories = storiesFrom({
      featuredIds: this.featuredIds,
      featured: this.featured.entries.map(this.toListingEntry),
      others: this.others.entries.map(this.toListingEntry),
      resolve: this.resolve,
    });
    lastAnswers.set(realmURL, stories);
    return stories;
  }

  // Until the first answer, the shelf holds its place, so Workspaces below
  // it doesn't move down when the stories arrive.
  get isPending() {
    return (
      Boolean(this.getRealmURL()) &&
      !this.isAnswered &&
      this.stories.length === 0
    );
  }

  // Whether the shelf shows its stories, or holds their place.
  get isShown() {
    return this.stories.length > 0 || this.isPending;
  }
}

interface Signature {
  Element: HTMLElement;
  Args: {
    stories: CatalogShelfStories;
    // Where the stories start in the keyboard cursor's walk.
    navBase: number;
    cursor: KeyboardCursor;
  };
}

// The catalog told as stories: four tinted cards, each a listing with its
// example card as art. Everything comes from the index: sparse-fieldset
// searches for the listings and prerendered HTML for the art, so no catalog
// card code loads on the dashboard.
export default class CatalogShelf extends Component<Signature> {
  @service declare private operatorModeStateService: OperatorModeStateService;

  // Whether the shelf has come within a screen of being shown. The art is
  // the heaviest part of the dashboard, so it waits for this; each story
  // shows its thumbnail until then.
  @tracked private isNearScreen = false;

  // Observed against the dashboard's scroller, since the scroller's overflow
  // would otherwise clip the shelf before a margin on the viewport could
  // reach it.
  private trackNearScreen = modifier((element: HTMLElement) => {
    if (this.isNearScreen) {
      return;
    }
    let waiting = nearScreenWaiter.beginAsync();
    let reported = false;
    let report = () => {
      if (!reported) {
        reported = true;
        nearScreenWaiter.endAsync(waiting);
      }
    };
    let observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          this.isNearScreen = true;
          observer.disconnect();
        }
        report();
      },
      {
        root: element.closest<HTMLElement>('[data-dashboard-scroller]'),
        rootMargin: '100% 0px',
      },
    );
    observer.observe(element);
    return () => {
      observer.disconnect();
      report();
    };
  });

  // One search for every story's art: the examples' prerendered isolated
  // HTML, and nothing else, so an example without HTML yet never renders
  // live.
  private get artQuery(): SearchEntryWireQuery | undefined {
    if (!this.isNearScreen) {
      return undefined;
    }
    let realmURL = this.args.stories.realmURL;
    let exampleIds = this.args.stories.stories
      .map((story) => story.exampleId)
      .filter((id): id is string => Boolean(id));
    if (!realmURL || exampleIds.length === 0) {
      return undefined;
    }
    return {
      realms: [realmURL],
      cardUrls: exampleIds.map((id) => `${id}.json`),
      scope: 'cards',
      filter: { eq: { htmlQuery: { eq: { format: 'isolated' } } } },
      fields: { entry: ['html'] },
    };
  }

  private artFor = (
    entries: RenderableSearchEntryLike[],
    exampleId: string | undefined,
  ) =>
    exampleId
      ? entries.find(
          (entry) =>
            entry.html?.html != null &&
            this.args.stories.toListingEntry(entry).id === exampleId,
        )
      : undefined;

  // Names the story's headline, which describes its actions.
  private headlineId = (index: number) => `${guidFor(this)}-story-${index}`;

  @action private open(cardId: string) {
    this.operatorModeStateService.openCardInInteractMode(cardId);
    this.operatorModeStateService.closeWorkspaceChooser();
  }

  @action private async openCatalog() {
    let realmURL = this.args.stories.realmURL;
    if (realmURL) {
      await this.operatorModeStateService.openWorkspace(realmURL);
    }
  }

  <template>
    {{#if @stories.stories.length}}
      <div
        class='catalog-shelf'
        {{this.trackNearScreen}}
        data-test-catalog-shelf
        ...attributes
      >
        <SearchResults
          @query={{this.artQuery}}
          @mode='none'
          @overlays={{false}}
          as |art|
        >
          <ul class='stories' aria-label='From the catalog'>
            {{#each @stories.stories key='id' as |story i|}}
              {{#let
                (this.artFor art.entries story.exampleId)
                (add @navBase i)
                (eq @cursor.currentIndex (add @navBase i))
                as |artEntry navIndex isSelected|
              }}
                {{! Each story is a scheme island on its own paper, so its
                    text and buttons read that scheme's tokens. }}
                <li
                  class={{cn
                    'story'
                    (concat 'tint-' story.tint)
                    is-selected=(and isSelected @cursor.isRingShown)
                  }}
                  data-theme={{story.scheme}}
                  data-nav-frame
                  data-test-catalog-story={{story.id}}
                  data-test-catalog-story-selected={{if isSelected story.name}}
                  data-test-catalog-story-ring={{if
                    (and isSelected @cursor.isRingShown)
                    story.name
                  }}
                >
                  <p class='eyebrow'>{{story.eyebrow}}</p>
                  {{! The headline's button stretches over the story, so a
                      click anywhere on it opens the listing; the actions sit
                      above it. It is the story's stop in the keyboard walk. }}
                  <h3 class='headline'>
                    <button
                      id={{this.headlineId i}}
                      type='button'
                      class='story-open'
                      data-nav-index={{navIndex}}
                      {{on 'click' (fn this.open story.id)}}
                      {{focusWhenSelected isSelected scrollOnOpen='never'}}
                      data-test-catalog-story-open
                    ><span class='headline-text'>{{story.name}}</span></button>
                  </h3>
                  <div class='art' {{fitPage ART_PAGE_WIDTH_PX}}>
                    {{#if artEntry}}
                      {{! A preview, not the card: nothing in it takes focus.
                          A card without a theme of its own shows light, not in
                          its story's scheme. }}
                      <div
                        class='art-page'
                        data-theme='light'
                        inert
                        data-test-catalog-story-example={{story.exampleId}}
                      >
                        <artEntry.component />
                      </div>
                    {{else if story.thumbnailURL}}
                      <img
                        class='thumbnail'
                        src={{story.thumbnailURL}}
                        alt=''
                        loading='lazy'
                        data-test-catalog-story-thumbnail
                      />
                    {{/if}}
                  </div>
                  <p class='copy'>{{story.copy}}</p>
                  <div class='actions'>
                    {{#if story.exampleId}}
                      <Button
                        class='action'
                        @tone='neutral'
                        @appearance='outlined'
                        @shape='pill'
                        aria-describedby={{this.headlineId i}}
                        {{on 'click' (fn this.open story.exampleId)}}
                        data-test-catalog-story-try
                      >Try it</Button>
                    {{/if}}
                    <Button
                      class='action'
                      @tone='neutral'
                      @appearance='accent'
                      @shape='pill'
                      aria-describedby={{this.headlineId i}}
                      {{on 'click' (fn this.open story.id)}}
                      data-test-catalog-story-action
                    >Details</Button>
                  </div>
                </li>
              {{/let}}
            {{/each}}
          </ul>
        </SearchResults>
        <Button
          class='see-all'
          @tone='neutral'
          @appearance='link'
          {{on 'click' this.openCatalog}}
          data-test-catalog-see-all
        >See the full catalog <span aria-hidden='true'>→</span></Button>
      </div>
    {{else if @stories.isPending}}
      {{! The stories' metrics with nothing in them. }}
      <div
        class='catalog-shelf'
        aria-hidden='true'
        inert
        data-test-catalog-shelf-pending
        ...attributes
      >
        <ul class='stories'>
          {{#each PENDING_STORIES}}
            <li class='story is-pending'>
              <p class='eyebrow'>&nbsp;</p>
              <p class='headline'>&nbsp;</p>
              <div class='art'></div>
              <p class='copy'></p>
              <div class='actions'>
                <span class='pending-action'></span>
              </div>
            </li>
          {{/each}}
        </ul>
        <Button
          class='see-all is-pending'
          @tone='neutral'
          @appearance='link'
        >See the full catalog</Button>
      </div>
    {{/if}}

    <style scoped>
      .catalog-shelf {
        --_catalog-shelf-story-min-width: 13rem;
        --_catalog-shelf-art-height: 9.5rem;
        --_catalog-shelf-action-height: 1.875rem;
        --_catalog-shelf-headline-lines: 2;
        --_catalog-shelf-headline-leading: 1.2em;
        --_catalog-shelf-copy-lines: 3;
        --_catalog-shelf-copy-leading: 1.45em;
        display: flex;
        flex-direction: column;
        gap: var(--boxel-sp);
      }
      /* One row of equal stories that share the width between them. */
      .stories {
        display: grid;
        grid-template-columns: repeat(
          auto-fit,
          minmax(min(var(--_catalog-shelf-story-min-width), 100%), 1fr)
        );
        gap: var(--boxel-sp);
        margin: 0;
        padding: 0;
        list-style: none;
      }
      .story {
        --_story-edge: color-mix(in oklch, var(--foreground) 12%, transparent);
        position: relative;
        display: flex;
        flex-direction: column;
        gap: var(--boxel-sp-xs);
        min-width: 0;
        padding: var(--boxel-sp);
        /* Keeps a gap around it, ring included, when the keyboard scrolls it
           into view. */
        scroll-margin-block: var(--boxel-sp);
        border-radius: var(--boxel-border-radius-2xl);
        background-color: var(--_story-paper);
        color: var(--foreground);
        /* Edged like the workspace tiles, just outside the card so the edge
           reads the same against the dashboard on every paper. */
        box-shadow:
          0 0 0 1px var(--boxel-light-25),
          var(--shadow-md);
      }
      /* The hover ring stands 1px off the resting edge. */
      .story::after {
        content: '';
        position: absolute;
        inset: 0;
        border-radius: inherit;
        outline: 1px solid var(--boxel-light-50);
        outline-offset: 1px;
        opacity: 0;
        transition: opacity var(--boxel-transition);
        pointer-events: none;
      }
      @media (hover: hover) {
        .story:not(.is-pending):hover::after {
          opacity: 1;
        }
      }
      /* Keeps the hover ring off the keyboard ring. The :not(.is-pending) matches
         the hover rule's specificity, so this rule wins by coming later. */
      .story:not(.is-pending).is-selected::after,
      .story:has(.story-open:focus-visible)::after {
        opacity: 0;
      }
      /* The story draws the keyboard ring around the whole card, for the
         keyboard cursor as for Tab. */
      .story.is-selected,
      .story:has(.story-open:focus-visible) {
        box-shadow: var(--dashboard-ring), var(--shadow-md);
      }
      /* The papers, in turn: warm, ink, mint, lilac. */
      .tint-warm {
        --_story-paper: color-mix(
          in oklch,
          color-mix(in oklch, var(--boxel-light) 90%, var(--boxel-orange)) 95%,
          var(--boxel-dark)
        );
        --_story-accent: color-mix(
          in oklch,
          var(--boxel-orange) 70%,
          var(--boxel-dark)
        );
      }
      .tint-ink {
        --_story-paper: color-mix(
          in oklch,
          var(--boxel-purple) 18%,
          var(--boxel-dark)
        );
        --_story-accent: var(--boxel-highlight);
      }
      .tint-mint {
        --_story-paper: color-mix(
          in oklch,
          var(--boxel-teal) 16%,
          var(--boxel-light)
        );
        --_story-accent: color-mix(
          in oklch,
          var(--boxel-teal) 45%,
          var(--boxel-dark)
        );
      }
      .tint-lilac {
        --_story-paper: color-mix(
          in oklch,
          var(--boxel-lilac) 16%,
          var(--boxel-light)
        );
        --_story-accent: color-mix(
          in oklch,
          var(--boxel-purple) 80%,
          var(--boxel-dark)
        );
      }
      /* Host chrome has no CardContainer zeroing these margins. */
      .eyebrow {
        margin: 0;
        font-family: var(--boxel-monospace-font-family);
        font-size: var(--boxel-font-size-2xs);
        font-weight: 700;
        letter-spacing: 0.16em;
        text-transform: uppercase;
        color: var(--_story-accent);
      }
      /* Always two lines tall, so the art lines up across a row and the
         stand-ins match. */
      .headline {
        min-width: 0;
        min-height: calc(
          var(--_catalog-shelf-headline-lines) *
            var(--_catalog-shelf-headline-leading)
        );
        margin: 0;
        font-size: var(--boxel-font-size);
        font-weight: 700;
        line-height: var(--_catalog-shelf-headline-leading);
        letter-spacing: -0.015em;
      }
      /* Its hit area covers the story; the actions sit above it. */
      .story-open {
        display: block;
        width: 100%;
        padding: 0;
        border: 0;
        background-color: transparent;
        color: inherit;
        font-family: inherit;
        font-size: inherit;
        font-weight: inherit;
        line-height: inherit;
        letter-spacing: inherit;
        text-align: start;
      }
      /* A button ignores line-clamp, so its inner text clamps instead. */
      .headline-text {
        display: -webkit-box;
        overflow: hidden;
        -webkit-box-orient: vertical;
        -webkit-line-clamp: var(--_catalog-shelf-headline-lines);
        overflow-wrap: break-word;
      }
      .story-open::after {
        content: '';
        position: absolute;
        inset: 0;
        z-index: 1;
        border-radius: inherit;
      }
      /* The story draws the ring; the transparent outline stands in for it
         in forced-colors mode, which drops box-shadows. */
      .story-open:focus-visible {
        outline: 2px solid transparent;
      }
      .art {
        position: relative;
        flex: none;
        height: var(--_catalog-shelf-art-height);
        overflow: hidden;
        border-radius: var(--boxel-border-radius-xl);
        background-color: var(--boxel-light);
        box-shadow: 0 0 0 1px var(--boxel-dark-10);
      }
      /* The example card, laid out as a page and zoomed into the frame. */
      .art-page {
        position: absolute;
        top: 0;
        left: 0;
        width: var(--page-width);
        height: var(--page-height);
        overflow: hidden;
        transform: scale(var(--page-zoom));
        transform-origin: 0 0;
        pointer-events: none;
      }
      /* The thumbnail is an icon, so it shows whole and centered rather than
         cropped to fill the frame. */
      .thumbnail {
        display: block;
        width: 100%;
        height: 70%;
        margin-top: calc(var(--_catalog-shelf-art-height) * 0.15);
        object-fit: contain;
      }
      .copy {
        display: -webkit-box;
        margin: 0;
        overflow: hidden;
        -webkit-box-orient: vertical;
        -webkit-line-clamp: var(--_catalog-shelf-copy-lines);
        /* Always three lines tall, so a story's height never depends on its
           copy and the stand-ins match it. */
        min-height: calc(
          var(--_catalog-shelf-copy-lines) * var(--_catalog-shelf-copy-leading)
        );
        font-size: var(--boxel-font-size-sm);
        line-height: var(--_catalog-shelf-copy-leading);
        color: var(--muted-foreground);
      }
      .actions {
        display: flex;
        justify-content: flex-end;
        gap: var(--boxel-sp-xs);
        margin-top: auto;
        padding-top: var(--boxel-sp-xs);
        border-top: 1px solid var(--_story-edge);
      }
      /* Above the headline's hit area. */
      .action {
        --pretui-button-h: var(--_catalog-shelf-action-height);
        --pretui-button-px: var(--boxel-sp-sm);
        position: relative;
        z-index: 2;
      }
      /* The theme's ring vanishes on the light papers; the accent shows on
         every paper. */
      .action:focus-visible {
        outline-color: var(--_story-accent);
      }
      .see-all {
        align-self: flex-start;
      }
      .story.is-pending {
        --_story-edge: transparent;
        background-color: var(--boxel-dark-50);
        box-shadow: none;
      }
      .is-pending .art {
        background-color: var(--boxel-dark-50);
        box-shadow: none;
      }
      .pending-action {
        display: block;
        height: var(--_catalog-shelf-action-height);
      }
      .see-all.is-pending {
        visibility: hidden;
      }
    </style>
  </template>
}
