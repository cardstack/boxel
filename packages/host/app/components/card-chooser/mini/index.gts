import { action } from '@ember/object';
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';

import { restartableTask, timeout } from 'ember-concurrency';

import type { Filter } from '@cardstack/runtime-common';

import { SEARCH_KEY_DEBOUNCE_MS } from '@cardstack/host/components/search/constants';
import SearchPanel from '@cardstack/host/components/search/panel';
import {
  removeCardJsonExtension,
  type NewCardArgs,
} from '@cardstack/host/utils/search/types';

interface Signature {
  Element: HTMLDivElement;
  Args: {
    initialSearchKey?: string;
    baseFilter?: Filter;
    onSelect: (url: string) => void;
    // URL of the currently selected card — the matching row gets the teal
    // selection treatment + checkmark. Omit for a chooser that surfaces
    // matches but doesn't persist a pinned selection.
    selected?: string;
  };
}

export default class MiniCardChooser extends Component<Signature> {
  @tracked private searchKey: string = this.args.initialSearchKey ?? '';

  // SearchContent expects an array (it's the multi-select API plumbing).
  // Wrap the single-select `@selected` so the existing isCardSelected check
  // in SearchResultSection picks it up without any other changes.
  private get selectedCards(): string[] | undefined {
    return this.args.selected ? [this.args.selected] : undefined;
  }

  // Typing waits for a pause before searching, so a burst of keystrokes runs
  // one search instead of one per key; clearing the field applies at once.
  private debouncedSetSearchKey = restartableTask(async (value: string) => {
    if (value) {
      await timeout(SEARCH_KEY_DEBOUNCE_MS);
    }
    this.searchKey = value;
  });

  @action
  private handleSelect(selection: string | NewCardArgs) {
    if (typeof selection !== 'string') {
      return;
    }
    let normalized = removeCardJsonExtension(selection);
    if (normalized) {
      this.args.onSelect(normalized);
    }
  }

  <template>
    <div class='mini-card-chooser' data-test-mini-card-chooser ...attributes>
      <SearchPanel
        @searchKey={{this.searchKey}}
        @baseFilter={{@baseFilter}}
        @cardsOnly={{true}}
        as |Bar Content|
      >
        <header class='mini-card-chooser__header'>
          <Bar
            @onInput={{this.debouncedSetSearchKey.perform}}
            @placeholder='Search for a card'
            @hidePickers={{true}}
          />
        </header>
        <div class='mini-card-chooser__results'>
          <Content
            @isCompact={{false}}
            @cardsOnly={{true}}
            @handleSelect={{this.handleSelect}}
            @showHeader={{true}}
            @variant='mini'
            @selectedCards={{this.selectedCards}}
            @isSearchPending={{this.debouncedSetSearchKey.isRunning}}
          />
        </div>
      </SearchPanel>
    </div>
    <style scoped>
      .mini-card-chooser {
        display: flex;
        flex-direction: column;
        width: 100%;
        height: 100%;
        min-height: 0;
        background-color: var(--boxel-light);
        /* Share the file chooser's compact scale so the two lists match when
           toggling tabs in the markdown embed chooser. */
        font: var(--boxel-font-sm);
      }
      .mini-card-chooser__header {
        flex: 0 0 auto;
        /* Top padding also absorbs the spacing removed from the results scroll
           container's top (dropped so the sticky results header pins flush,
           without a transparent band above it). Bottom keeps the search bar's
           2px focus outline clear of the results list below. */
        padding: calc(var(--boxel-sp-xs) + var(--boxel-sp-xs))
          var(--boxel-sp-xs) var(--boxel-sp-4xs);
      }
      /* Pill-shaped, design-matched bar height. SearchBar's defaults are
         tuned for the full search-sheet (50px tall, generous focus ring);
         in the mini envelope we want a tighter pill. */
      .mini-card-chooser__header :deep(.search-sheet__search-bar) {
        min-height: 2.5rem;
        border-radius: 999px;
      }
      .mini-card-chooser__results {
        flex: 1 1 auto;
        min-height: 0;
        display: flex;
        flex-direction: column;
      }
    </style>
  </template>
}
