import { array, fn } from '@ember/helper';
import { on } from '@ember/modifier';
import { action } from '@ember/object';
import { htmlSafe } from '@ember/template';
import Component from '@glimmer/component';
import type { TemplateOnlyComponent } from '@ember/component/template-only';

import { isEqual } from 'lodash-es';
import { consume } from 'ember-provide-consume-context';
import { modifier } from 'ember-modifier';
import { motion } from 'glimmer-motion';

import { Choreo } from '@cardstack/choreo';
import { LoadingIndicator } from '@cardstack/boxel-ui/components';
import CardContainer from '@cardstack/boxel-host/components/card-container';
import {
  DURATION,
  EASE,
  MAX_FRAME_STEP,
  RISE,
  motionEnabled,
} from '@cardstack/boxel-host/lib/motion-tokens';

import FileIcon from '@cardstack/boxel-icons/file';
import TriangleAlert from '@cardstack/boxel-icons/triangle-alert';

import { cn, eq } from '@cardstack/boxel-ui/helpers';

import { Pagination } from '@cardstack/pretui/components/pagination';

import { Tooltip } from './tooltip';
import {
  dateTimeLabel,
  shortDateTimeLabel,
  toMs,
} from '../helpers/date-labels';

import {
  isValidPrerenderedHtmlFormat,
  lastSegmentOfIdentifier,
  removeFileExtension,
  rri,
  searchEntryWireQueryFromQuery,
  CardCrudFunctionsContextName,
  CardContextName,
  type Query,
  type RenderableSearchEntryLike,
  type SearchEntryWireQuery,
  type SearchResultsYield,
} from '@cardstack/runtime-common';

import type {
  CardContext,
  BoxComponent,
  Format,
  CardCrudFunctions,
} from '../card-api';

interface Signature {
  Args: {
    context?: CardContext;
    query?: Query;
    realms: string[];
    isLive?: boolean;
    // Names the list the query is for, such as the chosen filter. A new name
    // is a new list: it starts out loading, with none of the last one's rows.
    // A query that changes under the same name updates the list in place.
    listId?: string;
    format: Format;
    cards?: BoxComponent[];
    viewOption?: string;
    // Page controls, 1-based, for a query that names a `page.size`. The
    // controls render only when `onPageChange` is passed and the results span
    // more than one page; the caller owns the page and puts it on the query.
    page?: number;
    onPageChange?: (page: number) => void;
  };
  Element: HTMLElement;
}

const VIEW_CLASSES = new Set(['grid', 'strip', 'card']);

// A list sorted by one of these dates captions each result with it, read from
// the result's `meta`.
const DATE_SORTS: Record<
  string,
  { meta: 'resourceCreatedAt' | 'lastModified'; verb: string }
> = {
  createdAt: { meta: 'resourceCreatedAt', verb: 'Created' },
  lastModified: { meta: 'lastModified', verb: 'Updated' },
};

// Wraps a card cell in the exact-date tooltip when it has one, opened by
// keyboard focus only: a pointer gets it from the date caption instead, so
// sweeping across the cards doesn't flash a tip on each one.
const DateTip: TemplateOnlyComponent<{
  Args: { content?: string };
  Blocks: { default: [] };
}> = <template>
  {{#if @content}}
    <Tooltip
      class='date-tip'
      @content={{@content}}
      @side='bottom'
      @hover={{false}}
    >
      {{yield}}
    </Tooltip>
  {{else}}
    {{yield}}
  {{/if}}
  <style scoped>
    .date-tip {
      display: block;
      width: 100%;
      height: 100%;
    }
  </style>
</template>;

type CardComponentModifier = NonNullable<CardContext['cardComponentModifier']>;

// Cast: a function-based no-op stands in for the class-based tracking
// modifier so applying it is always type-safe even when no context provides
// a real one.
const noopCardModifier = modifier(
  () => undefined,
) as unknown as CardComponentModifier;

export default class CardList extends Component<Signature> {
  @consume(CardCrudFunctionsContextName)
  declare cardCrudFunctions: CardCrudFunctions | undefined;

  @consume(CardContextName)
  declare cardContext: CardContext | undefined;

  // Motion off: the region renders the same DOM and plays nothing. A prerender
  // would otherwise capture cards partway through their fade.
  private still =
    !motionEnabled('boxel-card-list-motion') ||
    Boolean((globalThis as any).__boxelRenderContext);

  // The `entry`-rooted query, adapted from the incoming `Query`.
  // The default fieldset (no `fields` member) resolves to "html, falling back
  // to the `item` serialization where no rendering matched" — exactly what the
  // grid wants (prerendered HTML for cards; an `item`/`icon` fallback for file
  // rows). `@format` binds the prerendered format through the query's
  // `htmlQuery` (the way to select it); CardsGrid passes `fitted`, which
  // matches the default, so this is behavior-preserving there while keeping a
  // non-`fitted` caller working. Only read under `{{#if @query}}`.
  private get searchResultsQuery(): SearchEntryWireQuery {
    let query = searchEntryWireQueryFromQuery(
      this.args.query!,
      // Prerendered HTML carries no dates; a sparse `item` brings the `meta`.
      this.dateSort ? { fields: ['html', 'item.cardTitle'] } : undefined,
    );
    if (!isValidPrerenderedHtmlFormat(this.args.format)) {
      return { ...query, realms: this.args.realms };
    }
    return {
      ...query,
      realms: this.args.realms,
      filter: {
        ...query.filter,
        eq: {
          ...query.filter?.eq,
          htmlQuery: { eq: { format: this.args.format } },
        },
      },
    };
  }

  private get dateSort() {
    let by = this.args.query?.sort?.[0]?.by;
    return by && Object.hasOwn(DATE_SORTS, by) ? DATE_SORTS[by] : undefined;
  }

  private entryDate = (
    entry: RenderableSearchEntryLike,
  ): number | undefined => {
    let key = this.dateSort?.meta;
    return key ? toMs(entry.item?.meta?.[key]) : undefined;
  };

  private exactDate = (ms: number): string =>
    `${this.dateSort?.verb} ${dateTimeLabel(ms)}`;

  private isoDate = (ms: number): string => new Date(ms).toISOString();

  private get listClass(): string {
    let view = this.args.viewOption;
    let names = ['boxel-card-list'];
    if (view && VIEW_CLASSES.has(view)) {
      names.push(`${view}-view`);
    }
    if (this.dateSort) {
      names.push('dated');
    }
    return names.join(' ');
  }

  // The last page the results reach (1 when there are none), or undefined when
  // the list is not paged.
  private lastPage = (total: number | undefined): number | undefined => {
    let size = this.args.query?.page?.size;
    if (!this.args.onPageChange || !size) {
      return undefined;
    }
    return Math.max(1, Math.ceil((total ?? 0) / size));
  };

  // The page count when the results span more than one page, else undefined.
  private pageCount = (total: number | undefined): number | undefined => {
    let pages = this.lastPage(total);
    return pages !== undefined && pages > 1 ? pages : undefined;
  };

  // Settled on the answer to the current query, not a failed fetch — an error
  // says nothing about how many pages there are.
  private isSettled = (results: SearchResultsYield): boolean =>
    !results.isLoading && !results.errors?.length;

  // Deletions can leave the chosen page past the last one, where the query
  // returns nothing and, once a single page remains, no controls render to
  // leave it by. Once the results settle there, move the page owner to the
  // last page. Out of the render that observed it, since the owner's page is
  // tracked state this render already read.
  private followLastPage = modifier(
    (
      _element: Element,
      [lastPage, settled, page]: [
        number | undefined,
        boolean,
        number | undefined,
      ],
    ) => {
      if (!settled || lastPage === undefined || (page ?? 1) <= lastPage) {
        return;
      }
      let onPageChange = this.args.onPageChange;
      void Promise.resolve().then(() => onPageChange?.(lastPage));
    },
  );

  // The rows to show: none while another page loads, so the loading state
  // stands in for rows from the page the controls just left. Only a page turn
  // does this — a query that differs in more than its page (a sort or
  // search-term change, which also sends the page back to 1) keeps its rows up
  // meanwhile, as the term changes on every keystroke. Another filter is
  // another list (`@listId`), which holds no earlier rows.
  private visibleEntries = (
    results: SearchResultsYield,
  ): RenderableSearchEntryLike[] => {
    let shown = results.entriesQuery;
    let current = this.searchResultsQuery;
    let turningPage =
      results.isLoading &&
      shown !== undefined &&
      (shown.page?.number ?? 0) !== (current.page?.number ?? 0) &&
      isEqual({ ...shown, page: undefined }, { ...current, page: undefined });
    return turningPage ? [] : results.entries;
  };

  // Clamped, so the controls point at a real page in the moment before
  // `followLastPage` moves a page left past the end back onto one.
  private currentPage = (pages: number): number =>
    Math.min(Math.max(this.args.page ?? 1, 1), pages);

  // Tracks the fallback row with the overlay system. Falls back to a no-op
  // when no context provides one (e.g. CardList used outside operator mode),
  // so applying the modifier is always safe.
  private get cardComponentModifier(): CardComponentModifier {
    return this.cardContext?.cardComponentModifier ?? noopCardModifier;
  }

  // Fallback rows and error tiles are tracked on the <li> (their visible card
  // is the <li> itself — they don't render `<entry.component />`). HTML / live
  // rows render through `<entry.component />` (`HydratableCard`), which tracks
  // its own element with the overlay, so tracking the <li> too would
  // double-register them — hence the no-op there.
  private trackerFor = (
    entry: RenderableSearchEntryLike,
  ): CardComponentModifier =>
    this.shouldRenderFallback(entry) || this.shouldRenderErrorTile(entry)
      ? this.cardComponentModifier
      : noopCardModifier;

  @action
  handleCardClick(cardUrl: string, event?: Event) {
    if (this.cardCrudFunctions?.viewCard) {
      event?.preventDefault();
      this.cardCrudFunctions.viewCard(rri(cardUrl));
    }
  }

  // The card cell is a button, so Enter and Space open the card as a click does.
  @action
  handleCardKey(cardUrl: string, event: KeyboardEvent) {
    if (
      event.target === event.currentTarget &&
      [' ', 'Enter'].includes(event.key)
    ) {
      this.handleCardClick(cardUrl, event);
    }
  }

  // Last URL segment, used as a visible label for a file row the prerender
  // pipeline produced no HTML for (`.gts`/`.ts` FileDef rows skip the
  // FileRender pass, so they carry no `html` rendering and fall back to a
  // `file-meta` `item`).
  fileNameFromUrl(url: string): string {
    return lastSegmentOfIdentifier(url) || url;
  }

  // Render the cheap icon + filename placeholder for a file row that has no
  // prerendered HTML — it fell back to a `file-meta` `item`. Rendering
  // `<entry.component />` for such a row would eagerly load the live `FileDef`
  // instance; the placeholder shows the type icon + name (resolved from the
  // deduped `icon` resource on the entry) without that load. Error rows and
  // no-HTML *card* rows are excluded: the former render their error affordance,
  // the latter resolve live (self-healing) through `<entry.component />`.
  shouldRenderFallback(entry: RenderableSearchEntryLike): boolean {
    return !entry.html && entry.item?.type === 'file-meta' && !entry.isError;
  }

  // Render the full-cell error tile for an error row with no renderable HTML —
  // no good rendering, no last-known-good rendering, and no live item to fall
  // back to. `<entry.component />` would route these to `SearchResultError`,
  // whose compact row layout doesn't fill a grid cell; the grid wants the
  // centered icon + name tile instead. An error row that still carries
  // last-known-good HTML (`entry.html.html` present) is excluded — it renders
  // that HTML inert through `<entry.component />`.
  shouldRenderErrorTile(entry: RenderableSearchEntryLike): boolean {
    return entry.isError && !entry.html?.html;
  }

  <template>
    <Choreo
      class='boxel-card-list-container'
      @idle={{this.still}}
      @inView={{true}}
      @maxFrameStep={{MAX_FRAME_STEP}}
      ...attributes
      as |c|
    >
      {{#if @query}}
        {{#each (array @listId) key='@identity'}}
          <@context.searchResultsComponent
            @query={{this.searchResultsQuery}}
            @mode='none'
            as |results|
          >
            <ul
              class={{this.listClass}}
              {{this.followLastPage
                (this.lastPage results.meta.page.total)
                (this.isSettled results)
                @page
              }}
              data-test-card-list
            >
              {{#each (this.visibleEntries results) key='id' as |entry|}}
                {{! The click is delegated from the card cell inside, which is the
                button; the cell sits in the date tooltip so keyboard focus
                opens it, and the date caption opens it on hover. }}
                {{! template-lint-disable no-invalid-interactive }}
                <li
                  class={{cn
                    'boxel-card-list-item'
                    instance-error=entry.isError
                    clickable=(if this.cardCrudFunctions.viewCard true false)
                    fallback=(this.shouldRenderFallback entry)
                    strip-item=(eq @viewOption 'strip')
                  }}
                  data-test-instance-error={{entry.isError}}
                  data-test-cards-grid-item={{removeFileExtension entry.id}}
                  {{! In order to support scrolling cards into view we use a selector that is not pruned out in production builds }}
                  data-cards-grid-item={{removeFileExtension entry.id}}
                  data-card-type-display-name={{if
                    (this.shouldRenderFallback entry)
                    entry.displayName
                  }}
                  data-card-type-icon-html={{if
                    (this.shouldRenderFallback entry)
                    entry.iconHtml
                  }}
                  {{on 'click' (fn this.handleCardClick entry.id)}}
                  {{motion role='card'}}
                  {{(this.trackerFor entry)
                    cardId=entry.id
                    format='data'
                    fieldType=undefined
                    fieldName=undefined
                  }}
                >
                  {{! template-lint-enable no-invalid-interactive }}
                  {{#let (this.entryDate entry) as |date|}}
                    <DateTip @content={{if date (this.exactDate date)}}>
                      <div
                        class='card-cell'
                        role={{if this.cardCrudFunctions.viewCard 'button'}}
                        tabindex={{if this.cardCrudFunctions.viewCard '0'}}
                        {{on 'keydown' (fn this.handleCardKey entry.id)}}
                      >
                        {{#if (this.shouldRenderErrorTile entry)}}
                          {{! An error row with no renderable HTML (no good rendering, no
                        last-known-good rendering, no live item). Render the
                        full-cell error tile — centered alert icon + the result's
                        realm-local name — so the grid cell reads as a card-shaped
                        error, matching the rest of the grid. The <li> carries the
                        tracking modifier (see trackerFor) so the operator-mode
                        overlay can still select/label it. Routing these through
                        `<entry.component />` would render the compact
                        `SearchResultError` row, which doesn't fill a grid cell. }}
                          <CardContainer
                            class='error-tile'
                            @displayBoundaries={{true}}
                            data-test-card-error
                          >
                            <div class='error'>
                              <div class='thumbnail'>
                                <TriangleAlert />
                              </div>
                              <div
                                class='name'
                                data-test-instance-error-name
                              >{{entry.name}}</div>
                            </div>
                          </CardContainer>
                        {{else if (this.shouldRenderFallback entry)}}
                          {{! A file row with no prerendered HTML (currently `.gts`/`.ts`
                        FileDef rows) — render the type icon + name so the row is
                        visible and the click handler on this `<li>` can still route
                        into interact-mode (and from there into Code Mode), without
                        eagerly loading the live FileDef. The icon + name come from
                        the entry's deduped `icon` resource. The <li> carries the
                        tracking modifier + type attributes (see trackerFor) so the
                        overlay labels and acts on these rows, aligned to the card.
                        Error-no-HTML rows render the tile above; no-HTML card rows
                        render live (self-healing) through `<entry.component />`. }}
                          <div class='card-fallback' data-test-card-fallback>
                            {{#if entry.iconHtml}}
                              <span
                                class='card-fallback__icon card-fallback__icon--svg'
                              >{{htmlSafe entry.iconHtml}}</span>
                            {{else}}
                              <FileIcon
                                class='card-fallback__icon'
                                role='presentation'
                              />
                            {{/if}}
                            <div class='card-fallback__name'>
                              {{this.fileNameFromUrl entry.id}}
                            </div>
                          </div>
                        {{else}}
                          <entry.component />
                        {{/if}}
                      </div>
                    </DateTip>
                    {{#if date}}
                      <Tooltip
                        class='card-date'
                        @content={{this.exactDate date}}
                        @side='bottom'
                        data-test-card-date-tip
                      >
                        <time
                          datetime={{this.isoDate date}}
                          data-test-card-date
                        >{{shortDateTimeLabel date}}</time>
                      </Tooltip>
                    {{/if}}
                  {{/let}}
                </li>
              {{else}}
                {{#if results.isLoading}}
                  <div class='loading-container' data-test-card-list-loading>
                    <LoadingIndicator />
                  </div>
                {{else}}
                  <p>No results were found</p>
                {{/if}}
              {{/each}}
            </ul>
            {{#let (this.pageCount results.meta.page.total) as |pages|}}
              {{#if pages}}
                <Pagination
                  class='card-list-pagination'
                  @pages={{pages}}
                  @page={{this.currentPage pages}}
                  @onPageChange={{@onPageChange}}
                  data-test-card-list-pagination
                />
              {{/if}}
            {{/let}}
          </@context.searchResultsComponent>
        {{/each}}
      {{else if @cards}}
        <ul class={{this.listClass}}>
          {{#each @cards key='id' as |Card|}}
            <li class='boxel-card-list-item'>
              <Card
                @format={{@format}}
                class='card-item {{@format}}-card-item'
              />
            </li>
          {{/each}}
        </ul>
      {{/if}}
      {{! Cards that leave fade where they stood, the ones that arrive fade
        and rise in, and the ones a sort or a live update moved glide to
        their new place. Leavers ease out, not in, so the last filter's cards
        are nearly gone by the time a quick search answers. }}
      <c.Parallel>
        <c.Tween
          @of={{c.removed 'card'}}
          @opacity={{0}}
          @duration={{DURATION.feedback}}
          @ease={{EASE}}
        />
        <c.Tween
          @of={{c.inserted 'card'}}
          @opacity={{array 0 1}}
          @y={{array RISE 0}}
          @duration={{DURATION.enter}}
          @ease={{EASE}}
        />
        <c.Move
          @of={{c.moved 'card'}}
          @size={{false}}
          @duration={{DURATION.move}}
          @ease={{EASE}}
        />
      </c.Parallel>
    </Choreo>

    <style scoped>
      .boxel-card-list-container {
        display: flex;
        flex-direction: column;
        min-width: 0;
      }
      .card-list-pagination {
        align-self: center;
        padding: 0 var(--boxel-sp) var(--boxel-sp-lg);
      }
      .boxel-card-list {
        --padding: var(--boxel-card-list-padding, var(--boxel-sp));
        --gap: var(--boxel-card-list-gap, var(--boxel-sp));

        display: grid;
        align-content: start;
        gap: var(--gap);
        list-style-type: none;
        margin-block: 0;
        padding: var(--padding);
      }
      .grid-view {
        --item-width: 10.625rem; /* 170px */
        --item-height: 15.625rem; /* 250px */
        grid-template-columns: repeat(auto-fill, var(--item-width));
      }
      .strip-view {
        --item-height: 6.563rem; /* 105px; */
        grid-template-columns: repeat(
          auto-fill,
          minmax(calc(50% - var(--gap) / 2), 1fr)
        );
      }
      .card-view {
        --item-height: auto;
      }
      .boxel-card-list-item {
        position: relative;
        list-style: none;
        max-width: 100%;
        width: var(--item-width);
        height: var(--item-height);
      }
      .card-cell {
        display: flex;
        flex-wrap: wrap;
        gap: var(--boxel-sp) var(--boxel-sp-lg);
        width: 100%;
        height: 100%;
      }
      /* The sort's date sits in the row gap under each card, so every cell
         keeps its size; the gap never drops below the caption's own height,
         whatever gap the caller sets. */
      .boxel-card-list.dated {
        row-gap: max(
          calc(var(--gap) + var(--boxel-sp-xs)),
          calc(
            var(--boxel-sp-5xs) + var(--boxel-font-size-xs) *
              var(--boxel-line-height-xs) + var(--boxel-sp-3xs)
          )
        );
      }
      /* At the end edge: the type label a hovered card shows in the gap above
         it starts at the start edge, so it leaves the date above readable.
         Hovering the caption opens its exact-date tooltip. */
      .card-date {
        display: block;
        position: absolute;
        inset-block-start: calc(100% + var(--boxel-sp-5xs));
        inset-inline-end: 0;
        max-width: 100%;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        font-size: var(--boxel-font-size-xs);
        line-height: var(--boxel-line-height-xs);
        color: var(--muted-foreground);
      }
      .boxel-card-list-item.clickable {
        cursor: pointer;
      }

      .card-cell > :deep(.field-component-card.embedded-format) {
        width: 100%;
        height: auto;
        max-width: var(--embedded-card-max-width);
        min-height: var(--embedded-card-min-height);
      }
      .boxel-card-list-item.fallback {
        background-color: var(--boxel-100);
        border: 1px solid var(--boxel-200);
        border-radius: var(--boxel-border-radius);
        padding: var(--boxel-sp-xs);
      }
      .card-fallback {
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: var(--boxel-sp-xs);
        width: 100%;
        height: 100%;
        overflow: hidden;
        text-align: center;
      }
      .card-fallback__icon {
        width: 2rem;
        height: 2rem;
        color: var(--boxel-500);
        flex-shrink: 0;
      }
      .card-fallback__icon--svg {
        display: inline-flex;
      }
      .card-fallback__icon--svg > svg {
        width: 100%;
        height: 100%;
      }
      .card-fallback__name {
        font: 500 var(--boxel-font-sm);
        color: var(--boxel-dark);
        word-break: break-word;
        overflow: hidden;
        display: -webkit-box;
        -webkit-line-clamp: 3;
        -webkit-box-orient: vertical;
      }
      /* On the row, not the list: a row that leaves fades out in Choreo's own
         layer, outside the list. */
      .strip-item .card-fallback {
        flex-direction: row;
        justify-content: flex-start;
        text-align: left;
      }
      .strip-item .card-fallback__icon {
        width: 1.5rem;
        height: 1.5rem;
      }
      /* The default error tile, matching the v1 prerendered error component:
         a bounded card with a centered alert icon + the result's realm-local
         name. Identical markup + styles, so it renders the same. */
      .error-tile {
        width: 100%;
        height: 100%;
      }
      .error {
        display: flex;
        align-content: flex-start;
        justify-content: center;
        padding: var(--boxel-sp-xs);
        flex-wrap: wrap;
        width: 100%;
        height: 100%;
        overflow: hidden;
      }
      .thumbnail {
        display: flex;
        justify-content: center;
        align-items: center;
        height: calc(100% - 64.35px);
      }
      .name {
        width: 100%;
        text-align: center;
        font: 500 var(--boxel-font-sm);
        line-height: 1.23;
        letter-spacing: 0.13px;
        text-overflow: ellipsis;
      }
      .error svg {
        width: 50px;
        height: 50px;
      }
      .instance-error {
        position: relative;
      }
      .instance-error::after {
        content: '';
        position: absolute;
        top: 0;
        left: 0;
        width: 100%;
        height: 100%;
        background-color: rgba(255, 0, 0, 0.1);
      }
      .instance-error .boundaries {
        box-shadow: 0 0 0 1px var(--boxel-error-300);
      }
      .instance-error:hover .boundaries {
        box-shadow: 0 0 0 1px var(--boxel-dark);
      }
      .loading-container {
        grid-column: 1 / -1;
        display: flex;
        justify-content: center;
        align-items: center;
        min-height: 50vh;
        /* Hidden for its first 0.2 seconds, so a quick answer goes straight to
           the cards with no flash of it. In CSS, as Choreo plays nothing on a
           list's first render. */
        animation: card-list-loading-in 140ms ease-out 200ms backwards;
      }
      @keyframes card-list-loading-in {
        from {
          opacity: 0;
        }
      }
    </style>
  </template>
}
