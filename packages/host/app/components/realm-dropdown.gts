import { fn } from '@ember/helper';
import { on } from '@ember/modifier';
import { action } from '@ember/object';
import { cancel, later } from '@ember/runloop';
import { service } from '@ember/service';
import Component from '@glimmer/component';
import { cached, tracked } from '@glimmer/tracking';

import { and, not } from '@cardstack/pretui/helpers';
import { ignoredByPasswordManagers } from '@cardstack/pretui/password-managers';
import { modifier } from 'ember-modifier';
import { trackedFunction } from 'reactiveweb/function';

import {
  BoxelDropdown,
  BoxelInput,
  Button,
  Menu,
} from '@cardstack/boxel-ui/components';

import { MenuItem } from '@cardstack/boxel-ui/helpers';
import { DropdownArrowDown } from '@cardstack/boxel-ui/icons';

import { RealmPaths, ri } from '@cardstack/runtime-common';

import RealmIcon from '@cardstack/host/components/realm-icon';

import type { EnhancedRealmInfo } from '@cardstack/host/services/realm';

import RealmURLTooltip from './realm-url-tooltip';

import type RealmService from '../services/realm';

export interface RealmDropdownItem extends EnhancedRealmInfo {
  path: string;
  canWrite?: boolean;
}

interface Signature {
  Args: {
    onSelect: (item: RealmDropdownItem) => void;
    selectedRealmURL: string | undefined;
    disabled?: boolean;
    contentClass?: string;
    selectedRealmPrefix?: string;
    displayReadOnlyTag?: boolean;
    // Lists a realm this session may not write when this answers true, such
    // as one whose policy lets it create the card being created
    includeRealm?: (url: string) => boolean;
    // Shows a text input above the realm list that filters it by name
    searchable?: boolean;
  };
  Element: HTMLElement;
}

// BoxelDropdown's focus trap moves focus to its trigger on a zero-delay timer
// once the content renders, so focusing the input synchronously is undone.
// Queue the focus behind the trap's timer instead.
const focusAfterDropdownOpens = modifier((element: HTMLElement) => {
  let timer = later(() => element.focus(), 0);
  return () => cancel(timer);
});

export default class RealmDropdown extends Component<Signature> {
  <template>
    <BoxelDropdown
      @contentClass={{@contentClass}}
      @matchTriggerWidth={{true}}
      @onClose={{this.clearSearch}}
      data-test-load-realms-loaded='true'
    >
      <:trigger as |bindings|>
        <Button
          class='realm-dropdown-trigger'
          @kind='secondary-light'
          @size='small'
          @disabled={{@disabled}}
          {{bindings}}
          data-realm-dropdown-trigger
          data-test-realm-dropdown-trigger
          data-test-realm-name={{this.selectedRealm.name}}
          ...attributes
        >
          {{#if this.selectedRealm}}
            <RealmURLTooltip
              class='selected-realm'
              @realmURL={{this.selectedRealm.path}}
              @label={{this.selectedRealm.name}}
            >
              <RealmIcon class='icon' @realmInfo={{this.selectedRealm}} />
              <div class='selected-item' data-test-selected-realm>
                {{this.selectedItemText}}
              </div>
            </RealmURLTooltip>
            {{#if (and @displayReadOnlyTag (not this.selectedRealm.canWrite))}}
              <span class='read-only-tag' data-test-realm-read-only>READ ONLY</span>
            {{/if}}
          {{else}}
            Select a workspace
          {{/if}}
          <DropdownArrowDown class='arrow-icon' width='13px' height='13px' />
        </Button>
      </:trigger>
      <:content as |dd|>
        {{! Keys pressed anywhere in the open dropdown (search or menu) belong to it, not to a host dialog's global shortcuts. }}
        {{! template-lint-disable no-invalid-interactive }}
        <div
          class='realm-dropdown-keys'
          {{on 'keydown' (fn this.handleDropdownKeydown dd.close)}}
        >
          {{#if @searchable}}
            <div class='realm-dropdown-search'>
              <BoxelInput
                class='realm-dropdown-search-input'
                @type='search'
                @value={{this.searchTerm}}
                @onInput={{this.updateSearchTerm}}
                @placeholder='Search workspaces'
                @autocomplete='off'
                aria-label='Search workspaces'
                data-test-realm-dropdown-search
                {{focusAfterDropdownOpens}}
                {{on 'keydown' (fn this.handleSearchKeydown dd.close)}}
                {{ignoredByPasswordManagers}}
              />
            </div>
          {{/if}}
          {{#if this.hasNoSearchMatches}}
            <p
              class='realm-dropdown-no-results'
              data-test-realm-dropdown-no-results
            >
              No workspaces match “{{this.searchTerm}}”
            </p>
          {{else}}
            <Menu
              class='realm-dropdown-menu'
              @items={{this.menuItems}}
              @closeMenu={{dd.close}}
              data-test-realm-dropdown-menu
            />
          {{/if}}
        </div>
      </:content>
    </BoxelDropdown>
    <style scoped>
      .realm-dropdown-keys {
        display: contents;
      }
      .realm-dropdown-trigger {
        height: 37px;
        width: 100%;
        max-width: 100%;
        display: grid;
        grid-template-columns: minmax(0, 1fr) auto auto;
        justify-items: flex-start;
        gap: var(--boxel-sp-xxs);
        padding: var(--boxel-sp-5xs) var(--boxel-sp-xxs);
        border-radius: var(--boxel-border-radius);
      }
      .realm-dropdown-trigger > * {
        flex-shrink: 0;
      }
      .arrow-icon {
        margin-left: auto;
      }
      .realm-dropdown-trigger[aria-expanded='true'] .arrow-icon {
        transform: scaleY(-1);
      }
      .selected-realm {
        display: flex;
        align-items: center;
        gap: var(--boxel-sp-2xs);
        min-width: 0;
        max-width: 100%;
      }
      .selected-item {
        max-width: 100%;
        text-overflow: ellipsis;
        overflow: hidden;
        white-space: nowrap;
      }
      .read-only-tag {
        color: #777;
        font: 500 var(--boxel-font-xs);
        overflow: hidden;
        white-space: nowrap;
        margin-left: auto;
      }
      .realm-dropdown-menu {
        --boxel-menu-item-content-padding: var(--boxel-sp-xs);
        --boxel-menu-item-gap: var(--boxel-sp-xs);
        min-width: 13rem;
        max-height: 13rem;
        overflow-y: scroll;
      }
      .realm-dropdown-search {
        --boxel-input-search-background-color: transparent;
        --boxel-input-search-color: var(--boxel-dark);
        --boxel-input-height: 2rem;
        padding: var(--boxel-sp-xxs);
        border-bottom: 1px solid var(--boxel-200);
      }
      .realm-dropdown-search-input {
        width: 100%;
      }
      /* The menu clips its items to its own rounded corners, which only
         belong at the top of the dropdown, not under the search field */
      .realm-dropdown-search + .realm-dropdown-menu {
        border-top-left-radius: 0;
        border-top-right-radius: 0;
      }
      .realm-dropdown-no-results {
        margin: 0;
        padding: var(--boxel-sp-xs);
        min-width: 13rem;
        font: var(--boxel-font-sm);
        color: var(--boxel-450);
      }
      .realm-dropdown-menu :deep(.menu-item__icon-url) {
        border-radius: var(--boxel-border-radius-xs);
      }
      .realm-dropdown-menu :deep(.menu-item .subtext) {
        margin-left: auto;
        font: 500 var(--boxel-font-xs);
        color: var(--boxel-secondary-text-color, #777);
        text-align: right;
      }
    </style>
  </template>

  defaultRealmIcon = '/default-realm-icon.png';
  @service declare realm: RealmService;
  @tracked searchTerm = '';

  @action updateSearchTerm(term: string) {
    this.searchTerm = term;
  }

  @action clearSearch() {
    this.searchTerm = '';
  }

  @action handleDropdownKeydown(close: () => void, event: KeyboardEvent) {
    // Escape closes just the dropdown, and Enter stays with the focused item;
    // neither reaches a host dialog's global shortcuts (e.g. the file chooser's
    // Cancel and Add buttons).
    if (event.key === 'Escape') {
      event.stopPropagation();
      close();
    } else if (event.key === 'Enter') {
      event.stopPropagation();
    }
  }

  @action handleSearchKeydown(close: () => void, event: KeyboardEvent) {
    if (event.key !== 'Enter') {
      return;
    }
    // Enter in the search picks the first match, whether or not there is one.
    event.preventDefault();
    let [firstMatch] = this.filteredRealms;
    if (firstMatch) {
      this.args.onSelect(firstMatch);
      close();
    }
  }

  get selectedItemText() {
    if (!this.selectedRealm) {
      return '';
    }
    if (this.args.selectedRealmPrefix) {
      return `${this.args.selectedRealmPrefix} ${this.selectedRealm.name}`;
    }
    return this.selectedRealm.name;
  }

  allRealmsInfo = trackedFunction(this, async () => {
    if (this.args.selectedRealmURL) {
      await this.realm.ensureRealmMeta(this.args.selectedRealmURL);
    }
    return this.realm.allRealmsInfoWith(this.args.selectedRealmURL);
  });

  // Cached, as is `selectedRealm`: reading a realm's `info` or `canWrite` scans
  // every known realm, and the menu asks for the selected realm once per row,
  // so rebuilding the list on each read freezes the page for a user with
  // hundreds of realms.
  @cached
  get realms(): RealmDropdownItem[] {
    if (!this.allRealmsInfo.value) {
      return [];
    }
    let items: RealmDropdownItem[] = [];
    for (let [url, realmMeta] of Object.entries(this.allRealmsInfo.value)) {
      let { canWrite } = realmMeta;
      // Skip read-only realms unless explicitly displaying read-only tags,
      // or the caller includes this one
      let included = !canWrite && this.args.includeRealm?.(url);
      if (!canWrite && !included && !this.args.displayReadOnlyTag) {
        continue;
      }
      let { info } = realmMeta;
      items.push({
        path: url,
        ...info,
        iconURL: info.iconURL ?? this.defaultRealmIcon,
        canWrite: canWrite || Boolean(included),
      });
    }
    // Realms that share a name list the newest known first.
    items.reverse();
    items.sort((a, b) => a.name.localeCompare(b.name));
    return items;
  }

  get filteredRealms(): RealmDropdownItem[] {
    let term = this.searchTerm.trim().toLowerCase();
    if (!this.args.searchable || !term) {
      return this.realms;
    }
    return this.realms.filter((realm) =>
      realm.name.toLowerCase().includes(term),
    );
  }

  get hasNoSearchMatches(): boolean {
    return (
      Boolean(this.args.searchable && this.searchTerm.trim()) &&
      this.filteredRealms.length === 0
    );
  }

  get menuItems(): MenuItem[] {
    return this.filteredRealms.map(
      (realm) =>
        new MenuItem({
          label: realm.name,
          action: () => this.args.onSelect(realm),
          checked: realm.path === this.selectedRealm?.path,
          iconURL: realm.iconURL ?? undefined,
          subtext: !realm.canWrite ? 'READ ONLY' : undefined,
        }),
    );
  }

  @cached
  get selectedRealm(): RealmDropdownItem | undefined {
    // Until the realm list has loaded there is nothing to select, and the
    // defaultWritableRealm fallback below reaches into the matrix client —
    // which throws if it's consulted before the matrix SDK is ready (e.g. while
    // this dropdown renders during app boot). The fallback would resolve to
    // undefined against an empty list anyway, so short-circuit.
    if (this.realms.length === 0) {
      return undefined;
    }
    let selectedRealm: RealmDropdownItem | undefined;
    if (this.args.selectedRealmURL) {
      let selectedPath = new RealmPaths(ri(this.args.selectedRealmURL)).url;
      selectedRealm = this.realms.find((realm) => realm.path === selectedPath);
    }
    if (selectedRealm) {
      return selectedRealm;
    }

    let defaultWritableRealm = this.realm.defaultWritableRealm;

    if (!defaultWritableRealm) {
      return undefined;
    }

    return this.realms.find(
      (realm) => realm.path === defaultWritableRealm!.path,
    );
  }
}
