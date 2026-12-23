import { action } from '@ember/object';
import Component from '@glimmer/component';

import { eq } from '@cardstack/pretui/helpers';

import { BoxelInput } from '@cardstack/boxel-ui/components';

import RealmIcon from '@cardstack/host/components/realm-icon';

import RealmURLTooltip from '@cardstack/host/components/realm-url-tooltip';
import type { RealmSectionInfo } from '@cardstack/host/utils/search/sections';

import type { ComponentLike } from '@glint/template';

interface Signature {
  Element: HTMLElement;
  Args: {
    hideCount?: boolean;
    icon?: ComponentLike<{ Element: Element }>;
    realmInfo?: RealmSectionInfo;
    // The realm's own URL. When only a card in it is at hand, pass the card's
    // URL as `urlInRealm` instead, and the realm is looked up.
    realmURL?: string;
    urlInRealm?: string;
    title: string;
    isCurrent?: boolean;
    totalCount?: number;
    showOnlyLabel?: string;
    showOnlyChecked?: boolean;
    onShowOnlyChange?: (checked: boolean) => void;
  };
  Blocks: {};
}

export default class SearchSheetSectionHeader extends Component<Signature> {
  @action
  handleShowOnlyChange(e: Event) {
    const target = e.target as HTMLInputElement;
    this.args.onShowOnlyChange?.(target.checked);
  }

  <template>
    <header
      class='search-sheet-section-header'
      data-test-search-sheet-section-header
    >
      <div class='icon'>
        {{#if @realmInfo}}
          <RealmURLTooltip
            @realmURL={{@realmURL}}
            @urlInRealm={{@urlInRealm}}
            @announce={{true}}
          >
            <RealmIcon @realmInfo={{@realmInfo}} />
          </RealmURLTooltip>
        {{else if @icon}}
          {{#let @icon as |IconComponent|}}
            <IconComponent class='icon-svg' />
          {{/let}}
        {{/if}}
      </div>
      <div class='title'>{{@title}}</div>
      {{#if @isCurrent}}
        <span class='current' data-test-search-sheet-section-current>
          Current workspace
        </span>
      {{/if}}
      {{#unless @hideCount}}
        {{! A section's result count reflects how many cards the realm holds,
        so in a Percy snapshot it changes every time someone adds a card to
        the base realm — a diff to approve on unrelated PRs, reporting a
        number no capture is the right place to verify. `.percy.js` hides
        this with `visibility: hidden`, so the row's layout is still compared;
        only the digits stop being. Note the box keeps its natural width, so a
        change in digit *count* (99 -> 100) can still shift siblings. }}
        <div
          class='count'
          data-test-search-sheet-section-count
          data-test-results-count
          data-test-percy-hide
        >
          {{#if (eq @totalCount 0)}}
            No results
          {{else}}
            {{@totalCount}}
            {{if (eq @totalCount 1) 'result' 'results'}}
          {{/if}}
        </div>
      {{/unless}}
      {{#if @showOnlyLabel}}
        <label class='show-only'>
          <span class='show-only-label'>Show only
            <strong>{{@showOnlyLabel}}</strong></span>
          <BoxelInput
            @type='checkbox'
            @value={{@showOnlyChecked}}
            @onChange={{this.handleShowOnlyChange}}
            data-test-search-sheet-show-only
          />
        </label>
      {{/if}}
    </header>
    <style scoped>
      .search-sheet-section-header {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: var(--boxel-sp-sm);
        padding: var(--boxel-sp) 0 var(--boxel-sp-xs);
        margin-bottom: var(--boxel-sp-lg);
      }
      .icon {
        --boxel-realm-icon-size: 1.5rem;
        display: flex;
        align-items: center;
        justify-content: center;
        width: 1.5rem;
        height: 1.5rem;
        flex-shrink: 0;
      }
      .icon-svg {
        width: 1.5rem;
        height: 1.5rem;
      }
      .title {
        font: 600 var(--boxel-font);
      }
      .count {
        font: 500 var(--boxel-font);
        color: var(--boxel-450);
      }
      .search-sheet-section-header:not(:has(.show-only)) .count {
        margin-left: auto;
      }
      .show-only {
        margin-left: auto;
        display: flex;
        align-items: center;
        gap: var(--boxel-sp-xxs);
        cursor: pointer;
        font: var(--boxel-font-sm);
      }
      .show-only-label {
        user-select: none;
      }
      .current {
        padding: var(--boxel-sp-5xs) var(--boxel-sp-xs);
        border-radius: var(--boxel-border-radius-sm);
        background-color: var(--boxel-highlight);
        color: var(--boxel-highlight-foreground);
        font-size: var(--boxel-font-size-xs);
        font-weight: 600;
        line-height: var(--boxel-line-height-xs);
        white-space: nowrap;
      }
    </style>
  </template>
}
