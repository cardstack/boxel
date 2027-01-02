import Component from '@glimmer/component';

import { modifier } from 'ember-modifier';

import { FilterList, SortDropdown } from '@cardstack/boxel-ui/components';
import { eq } from '@cardstack/boxel-ui/helpers';
import {
  SegmentedControl,
  type SegmentOption,
} from '@cardstack/pretui/components/segmented-control';
import {
  Card as CardViewIcon,
  Grid3x3 as GridViewIcon,
  Rows4 as StripViewIcon,
  type Icon,
} from '@cardstack/boxel-ui/icons';

import {
  baseRealmRRI,
  type Format,
  type Query,
  type RealmResourceIdentifier,
  type Sort,
} from '@cardstack/runtime-common';

import type { BoxComponent, CardContext } from '../card-api';

import CardList from './card-list';
import { htmlSafe } from '@ember/template';

export interface ViewOption {
  id: string;
  // Names the option: shown as its tooltip and read as its accessible name.
  // Falls back to the id when omitted.
  label?: string;
  icon: Icon;
}

export interface SortOption {
  displayName: string;
  sort: Sort;
}

export interface FilterOption {
  // Stable identity for selecting a filter and looking up its count. Prefer
  // this over displayName for those comparisons so a user-defined type whose
  // name happens to match a built-in group (e.g. "Cards") can't collide.
  id?: string;
  displayName: string;
  icon?: Icon | string;
  query?: Query;
  cards?: BoxComponent[];
  filters?: FilterOption[];
  isExpanded?: boolean;
}

export const SORT_OPTIONS: SortOption[] = [
  {
    displayName: 'A-Z',
    sort: [
      {
        on: {
          module: `${baseRealmRRI}card-api` as RealmResourceIdentifier,
          name: 'CardDef',
        },
        by: 'cardTitle',
        direction: 'asc',
      },
    ],
  },
  {
    displayName: 'Last Updated · Newest first',
    sort: [
      {
        by: 'lastModified',
        direction: 'desc',
      },
    ],
  },
  {
    displayName: 'Date Created · Newest first',
    sort: [
      {
        by: 'createdAt',
        direction: 'desc',
      },
    ],
  },
];

export const VIEW_OPTIONS: ViewOption[] = [
  { id: 'card', label: 'Card', icon: CardViewIcon },
  { id: 'strip', label: 'Strip', icon: StripViewIcon },
  { id: 'grid', label: 'Grid', icon: GridViewIcon },
];

interface Signature {
  Args: {
    context?: CardContext;
    format: Format;
    icon?: string | Icon;
    query?: Query;
    realms: string[];
    isLive?: boolean;
    filterOptions: FilterOption[];
    sortOptions: SortOption[];
    viewOptions: ViewOption[];
    activeFilter: FilterOption;
    activeSort: SortOption;
    activeViewId: ViewOption['id'];
    onChangeFilter: (filter: FilterOption) => void;
    onChangeSort: (sort: SortOption) => void;
    onChangeView: (viewId: ViewOption['id']) => void;
    displaySidebar?: boolean;
    // Takes everything but the contentHeaderStart block out of interaction,
    // for when something else covers the pane, such as a sliding sidebar.
    isContentInert?: boolean;
    // Page controls under the list, 1-based. See CardList.
    page?: number;
    onPageChange?: (page: number) => void;
  };
  Blocks: {
    content: [];
    contentHeader: [];
    // Rendered ahead of the title, for a control that belongs to the whole
    // pane rather than to the list, such as a sidebar toggle.
    contentHeaderStart: [];
    sidebar: [];
  };
  Element: HTMLElement;
}

export default class CardsGridLayout extends Component<Signature> {
  private contentElement: HTMLElement | undefined;

  private registerContent = modifier((element: HTMLElement) => {
    this.contentElement = element;
    return () => {
      this.contentElement = undefined;
    };
  });

  // A new page starts at the top of the list, not wherever the last one was
  // scrolled to.
  private changePage = (page: number) => {
    this.args.onPageChange?.(page);
    this.contentElement?.scrollTo({ top: 0 });
  };

  <template>
    <section class='boxel-cards-grid-layout' ...attributes>
      {{#unless (eq @displaySidebar false)}}
        <aside
          class='sidebar scroll-container'
          tabindex='0'
          aria-label='Filters'
        >
          <FilterList
            @filters={{@filterOptions}}
            @activeFilter={{@activeFilter}}
            @onChanged={{@onChangeFilter}}
          />
          {{yield to='sidebar'}}
        </aside>
      {{/unless}}
      <section
        class='content scroll-container'
        {{this.registerContent}}
        tabindex={{if @isContentInert '-1' '0'}}
        aria-label={{@activeFilter.displayName}}
        data-test-cards-grid-content
      >
        <header class='content-header' data-test-cards-grid-header>
          <div class='content-header-group content-header-lead'>
            {{yield to='contentHeaderStart'}}
            <div class='title-group'>
              {{#if @activeFilter.icon}}
                <div class='content-icon' data-test-cards-grid-header-icon>
                  {{#if (this.isIconString @activeFilter.icon)}}
                    {{htmlSafe @activeFilter.icon}}
                  {{else}}
                    <@activeFilter.icon
                      class='filter-list__icon'
                      role='presentation'
                    />
                  {{/if}}
                </div>
              {{/if}}
              <h2 class='content-title'>
                {{@activeFilter.displayName}}
              </h2>
            </div>
          </div>
          <div
            class='content-header-group content-header-actions'
            inert={{if @isContentInert true false}}
          >
            {{#if this.displayActions}}
              <div class='view-as'>
                <span class='view-as-label' aria-hidden='true'>View as</span>
                <SegmentedControl
                  @options={{this.viewSegments}}
                  @value={{@activeViewId}}
                  @onValueChange={{@onChangeView}}
                  @display='icon'
                  @appearance='plain'
                  @label='View as'
                />
              </div>
              <SortDropdown
                @options={{@sortOptions}}
                @onSelect={{@onChangeSort}}
                @selectedOption={{@activeSort}}
              />
              {{yield to='contentHeader'}}
            {{/if}}
          </div>
        </header>
        {{#if (eq @activeFilter.displayName 'Highlights')}}
          <div
            class='highlights-layout'
            inert={{if @isContentInert true false}}
            data-test-highlights-layout
          >
            {{#if this.aiAppGeneratorCard}}
              <div
                class='highlights-section'
                data-test-highlights-section='new-feature'
              >
                <h3
                  class='section-header'
                  data-test-section-header='new-feature'
                >New feature</h3>
                <div
                  class='highlights-card-container'
                  data-test-highlights-card-container='ai-app-generator'
                >
                  <this.aiAppGeneratorCard @format='embedded' />
                </div>

              </div>
            {{/if}}

            {{#if this.welcomeToBoxelCard}}
              <div
                class='highlights-section'
                data-test-highlights-section='getting-started'
              >
                <h3
                  class='section-header'
                  data-test-section-header='getting-started'
                >Getting started</h3>
                <div
                  class='highlights-card-container'
                  data-test-highlights-card-container='welcome-to-boxel'
                >
                  <div class='highlights-card-container'>
                    <this.welcomeToBoxelCard @format='embedded' />
                  </div>
                </div>
              </div>
            {{/if}}

            {{#if this.communityCards}}
              <div
                class='highlights-section'
                data-test-highlights-section='join-community'
              >
                <h3
                  class='section-header'
                  data-test-section-header='join-the-community'
                >Join the community</h3>
                <this.communityCards @format='embedded' />
              </div>
            {{/if}}
          </div>
        {{else}}
          <CardList
            class='cards'
            @context={{@context}}
            @query={{@query}}
            @realms={{@realms}}
            @isLive={{@isLive}}
            @listId={{this.listId}}
            @format={{@format}}
            @cards={{@activeFilter.cards}}
            @viewOption={{@activeViewId}}
            @page={{@page}}
            @onPageChange={{if @onPageChange this.changePage}}
            inert={{if @isContentInert true false}}
            data-test-cards-grid-cards
          />
        {{/if}}
        {{#if this.displayActions}}
          {{yield to='content'}}
        {{/if}}
      </section>
    </section>

    <style scoped>
      .boxel-cards-grid-layout {
        --padding: var(--boxel-cards-grid-layout-padding, var(--boxel-sp-lg));
        --boxel-card-list-padding: var(
          --boxel-cards-grid-padding,
          0 var(--padding) var(--padding)
        );
        --sidebar-min-width: var(--boxel-cards-grid-sidebar-min-width, 11rem);
        --sidebar-max-width: var(--boxel-cards-grid-sidebar-max-width, 22rem);

        position: relative;
        display: flex;
        width: 100%;
        max-width: 100%;
        height: 100%;
        max-height: 100vh;
        overflow: hidden;
        background-color: var(--background);
        color: var(--foreground);
      }
      .scroll-container {
        /* Keep the scrollbar gutter reserved and the scrollbar a fixed width in
           every state, so revealing it on hover never steals layout width and
           reflows the card grid. Only the thumb color is toggled on hover/focus;
           toggling overflow or the scrollbar width would shift the layout. */
        --scrollbar-thumb: color-mix(
          in oklab,
          var(--foreground) 15%,
          transparent
        );
        overflow-y: auto;
        scrollbar-gutter: stable;
        scrollbar-width: thin;
        scrollbar-color: var(--scrollbar-thumb) transparent;
      }
      .scroll-container:hover,
      .scroll-container:focus {
        --scrollbar-thumb: color-mix(
          in oklab,
          var(--foreground) 30%,
          transparent
        );
      }
      .scroll-container::-webkit-scrollbar {
        width: 0.5rem;
        height: 0.5rem;
      }
      .scroll-container::-webkit-scrollbar-track {
        background: transparent;
      }
      .scroll-container::-webkit-scrollbar-thumb {
        background-color: var(--scrollbar-thumb);
        border-radius: var(--boxel-border-radius-xs);
      }
      .sidebar {
        --accent: var(--sidebar-accent);
        --accent-foreground: var(--sidebar-accent-foreground);
        --primary: var(--sidebar-primary);
        --primary-foreground: var(--sidebar-primary-foreground);
        --border: var(--sidebar-border);
        --ring: var(--sidebar-ring);
        position: relative;
        max-width: 100%;
        width: var(--sidebar-max-width);
        min-width: var(--sidebar-min-width);
        padding: var(--boxel-cards-grid-layout-sidebar-padding, var(--padding));
        background-color: var(--sidebar);
        color: var(--sidebar-foreground);
      }
      .content {
        position: relative;
        flex-grow: 1;
        display: grid;
        grid-template-rows: auto 1fr;
        gap: var(--boxel-sp-lg);
        width: 100%;
        max-width: 100%;
      }
      .content-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        flex-wrap: wrap;
        column-gap: var(--boxel-sp);
        row-gap: var(--boxel-sp-xs);
        padding: var(--padding) 0;
        margin: 0 var(--padding);
        border-bottom: 1px solid var(--border);
      }
      .content-header-group {
        display: flex;
        gap: var(--boxel-sp-xs) var(--boxel-sp);
        align-items: center;
        min-width: 0;
      }
      /* the toggle and the title stay on one line; a long title wraps its own
         text instead of dropping under the toggle */
      .content-header-actions {
        flex-wrap: wrap;
      }
      .view-as {
        display: flex;
        align-items: center;
        gap: var(--boxel-sp-xs);
        white-space: nowrap;
      }
      .view-as-label {
        font-weight: 500;
      }
      .title-group {
        display: flex;
        gap: var(--boxel-sp-xs);
        align-items: center;
        min-width: 0;
      }
      .content-icon {
        display: flex;
        align-items: center;
        justify-content: center;
        width: 1.25rem;
        height: 1.25rem;
        flex-shrink: 0;
      }

      .filter-icon-svg {
        width: 1.5rem;
        height: 1.5rem;
        display: flex;
        align-items: center;
        justify-content: center;
      }

      .filter-icon-svg svg {
        width: 1.5rem;
        height: 1.5rem;
      }

      .content-title {
        flex-grow: 1;
        margin-block: 0;
        font-size: var(--boxel-heading-font-size);
        font-weight: 500;
        line-height: var(--boxel-heading-line-height);
        letter-spacing: var(--boxel-heading-letter-spacing);
      }

      .highlights-layout {
        display: flex;
        flex-direction: column;
        gap: var(--boxel-sp-lg);
        padding: 0 var(--padding) var(--padding) var(--padding);

        width: 100%;
      }

      .highlights-section {
        display: flex;
        flex-direction: column;
        gap: var(--boxel-sp-lg);
        width: 100%;
      }

      .section-header {
        margin: 0;
        font-size: var(--boxel-eyebrow-font-size);
        font-weight: var(--boxel-eyebrow-font-weight);
        line-height: var(--boxel-eyebrow-line-height);
        letter-spacing: var(--boxel-eyebrow-letter-spacing);
        color: var(--foreground);
        text-transform: uppercase;
      }

      .highlights-card-container {
        width: 100%;
      }
    </style>
  </template>

  // Names the active filter for the list. By value, not by the filter object:
  // a realm event rebuilds the filter objects while the same one stays chosen.
  private get listId(): string {
    let { id, query, displayName } = this.args.activeFilter;
    return id ?? (query ? JSON.stringify(query.filter) : displayName);
  }

  private get viewSegments(): SegmentOption[] {
    return this.args.viewOptions.map(({ id, label, icon }) => ({
      value: id,
      label: label ?? id,
      icon,
    }));
  }

  private get displayActions() {
    return this.args.activeFilter.displayName !== 'Highlights';
  }

  private get welcomeToBoxelCard() {
    return this.args.activeFilter.cards?.[0];
  }

  private get aiAppGeneratorCard() {
    return this.args.activeFilter.cards?.[1];
  }

  private get communityCards() {
    return this.args.activeFilter.cards?.[2];
  }

  private isIconString(icon: Icon | string | undefined): icon is string {
    return typeof icon === 'string';
  }
}
