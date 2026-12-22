import { service } from '@ember/service';
import Component from '@glimmer/component';
import { cached } from '@glimmer/tracking';

import { Avatar } from '@cardstack/pretui/components/avatar';

import { eq } from '@cardstack/pretui/helpers';

import { Picker, type PickerOption } from '@cardstack/boxel-ui/components';

import type NetworkService from '@cardstack/host/services/network';
import type OperatorModeStateService from '@cardstack/host/services/operator-mode-state-service';
import type RealmService from '@cardstack/host/services/realm';
import type RealmServerService from '@cardstack/host/services/realm-server';

import {
  canonicalRealmIdentifier,
  realmIdentifierSegments,
  realmURLDisplayText,
  resolvedRealmURLHref,
} from '../../lib/realm-utils';
import RealmURLTooltip from '../realm-url-tooltip';
import WithKnownRealmsLoaded from '../with-known-realms-loaded';

export interface RealmFilter {
  selected: URL[];
  onChange: (selected: URL[]) => void;
  /** Resolved realm URL strings (handles select-all → all available realms) */
  selectedURLs: string[];
  /** When true, the realm scope is locked and shows as a fixed label. */
  locked?: boolean;
  /** A URL in the realm to list first as current. Defaults to the realm
      operator mode has open. */
  currentRealm?: string;
}

interface Signature {
  Args: {
    filter: RealmFilter;
    label?: string;
    placeholder?: string;
    destination?: string;
  };
  Blocks: {};
}

export default class RealmPicker extends Component<Signature> {
  @service declare private network: NetworkService;
  @service declare private operatorModeStateService: OperatorModeStateService;
  @service declare realm: RealmService;
  @service declare realmServer: RealmServerService;

  // Provide a default selection so Picker's ensureDefaultSelection() never
  // fires onChange to the parent. Without this, Picker sees an empty @selected
  // on first render and calls onChange([select-all]), which the parent
  // interprets as a user-initiated filter change (expanding the search sheet).
  @cached
  get selectAllOption(): PickerOption {
    const urls = this.realmServer.availableRealmIdentifiers;
    return {
      id: 'select-all',
      label: `Select All (${urls.length})`,
      shortLabel: `All`,
      type: 'select-all',
    };
  }

  private get pickerSelected(): PickerOption[] {
    const selected = this.args.filter.selected;
    if (selected.length === 0) {
      return [this.selectAllOption];
    }
    return selected.map((url) => {
      let realmURL = url.href;
      let info = this.realm.info(realmURL);
      let name = info?.name ?? this.realmDisplayNameFromURL(realmURL);
      let icon = info?.iconURL ?? undefined;
      return {
        id: realmURL,
        icon,
        ...this.labels(name, this.isCurrent(realmURL)),
        tooltip: realmURLDisplayText(this.network.virtualNetwork, realmURL),
        type: 'option' as const,
      };
    });
  }

  // The available realm that holds the current location, matched across
  // every spelling of a realm; the longest wins, so a realm nested in another
  // is still found, as the results' "Current workspace" finds it.
  @cached
  private get currentRealm(): string | undefined {
    const vn = this.network.virtualNetwork;
    const location =
      this.args.filter.currentRealm ??
      this.operatorModeStateService.openRealmURL;
    if (!location) {
      return undefined;
    }
    const target = canonicalRealmIdentifier(vn, location);
    let best: string | undefined;
    for (const identifier of this.realmServer.availableRealmIdentifiers) {
      const realm = canonicalRealmIdentifier(vn, identifier);
      if (target.startsWith(realm) && realm.length > (best?.length ?? 0)) {
        best = realm;
      }
    }
    return best;
  }

  private isCurrent(realm: string): boolean {
    return (
      canonicalRealmIdentifier(this.network.virtualNetwork, realm) ===
      this.currentRealm
    );
  }

  // The selected rows and the option list share one label, and the trigger
  // chip shows the plain name through `shortLabel`.
  private labels(name: string, isCurrent: boolean) {
    return {
      label: isCurrent ? `${name} (current)` : name,
      shortLabel: name,
    };
  }

  get realmOptions(): PickerOption[] {
    const identifiers = this.realmServer.availableRealmIdentifiers;
    const vn = this.network.virtualNetwork;
    const realmOptions: PickerOption[] = [];
    for (const identifier of identifiers) {
      const info = this.realm.info(identifier);
      const name = info?.name ?? this.realmDisplayNameFromURL(identifier);
      const icon = info?.iconURL ?? undefined;
      // Minted resolved, because an option id has to survive two things a
      // realm identifier does not: `Picker` decides which option is selected
      // by comparing ids against `pickerSelected`, which mints its own from
      // `URL.href`, and `onChange` parses the id back into a `URL`. Both need
      // the two ends to spell a realm the same way, and only one of the two
      // ends gets to choose. `PickerOption.id` is a plain string, so nothing
      // downstream can tell that a prefix ever arrived.
      const id = resolvedRealmURLHref(vn, identifier);
      const isCurrent = this.isCurrent(identifier);
      const option: PickerOption = {
        id,
        icon,
        ...this.labels(name, isCurrent),
        tooltip: realmURLDisplayText(vn, identifier),
        type: 'option',
      };
      // The realm being worked in leads the list, so it needn't be hunted for.
      if (isCurrent) {
        realmOptions.unshift(option);
      } else {
        realmOptions.push(option);
      }
    }
    return [this.selectAllOption, ...realmOptions];
  }

  private onChange = (selected: PickerOption[]) => {
    const urls = selected
      .filter((opt) => opt.type !== 'select-all')
      .map((opt) => new URL(opt.id));
    this.args.filter.onChange(urls);
  };

  private realmDisplayNameFromURL(realmURL: string): string {
    const segments = realmIdentifierSegments(realmURL);
    if (segments.length === 0) {
      return 'Base';
    }
    return segments[segments.length - 1] ?? 'Base';
  }

  <template>
    {{#if @filter.locked}}
      {{! A locked scope can't change, so it reads as a plain label rather than
          a dropdown that looks clickable but never opens. }}
      <div class='static' data-test-realm-picker data-test-realm-picker-fixed>
        <span class='static-label'>{{if @label @label 'Realm'}}</span>
        {{#each this.pickerSelected as |realm|}}
          {{#if (eq realm.type 'select-all')}}
            <span
              class='fixed-name'
              data-test-realm-picker-fixed-name={{realm.id}}
            >{{realm.shortLabel}}</span>
          {{else}}
            {{! A tab stop that does nothing but reveal the URL, so keyboard
                users can read it too; the tooltip opens on keyboard focus. }}
            <RealmURLTooltip
              class='fixed-realm'
              tabindex='0'
              @realmURL={{realm.id}}
              @label={{realm.shortLabel}}
              @announce={{true}}
            >
              {{! The name is visible beside it, so the mark is decoration. }}
              <Avatar
                @name={{realm.shortLabel}}
                @src={{realm.icon}}
                @size={{16}}
                @shape='rounded'
                aria-hidden='true'
              />
              <span
                class='fixed-name'
                data-test-realm-picker-fixed-name={{realm.id}}
              >{{realm.shortLabel}}</span>
            </RealmURLTooltip>
          {{/if}}
        {{/each}}
      </div>
    {{else}}
      <WithKnownRealmsLoaded>
        <:default>
          <Picker
            @label={{if @label @label 'Realm'}}
            @options={{this.realmOptions}}
            @selected={{this.pickerSelected}}
            @onChange={{this.onChange}}
            @placeholder={{@placeholder}}
            @searchPlaceholder='Search for a realm'
            @maxSelectedDisplay={{3}}
            @renderInPlace={{false}}
            @destination={{@destination}}
            @matchTriggerWidth={{false}}
            data-test-realm-picker
          />
        </:default>
        <:loading>
          <div
            class='static loading'
            data-test-realm-picker
            data-test-realm-picker-loading
          >
            <span class='static-label'>Realm</span>
            <span class='loading-value'>Loading…</span>
          </div>
        </:loading>
      </WithKnownRealmsLoaded>
    {{/if}}
    <style scoped>
      .static {
        display: flex;
        align-items: center;
        gap: var(--boxel-sp-xs);
        min-width: 0;
        padding: 0 var(--boxel-sp-sm);
        font-size: var(--boxel-font-size-sm);
        letter-spacing: var(--boxel-lsp-sm);
      }
      .loading {
        /* The search bar is dark in either theme (its background is
           --foreground), so --muted-foreground would fail contrast here. */
        color: var(--boxel-450);
      }
      .static-label {
        font-weight: 500;
      }
      .fixed-realm {
        display: flex;
        align-items: center;
        gap: var(--boxel-sp-4xs);
        min-width: 0;
        max-width: 100%;
        border-radius: var(--boxel-border-radius-xs);
      }
      /* The search bar is always dark, so the ring uses the fixed highlight
         that its own focus border uses, not a themed token. */
      .fixed-realm:focus-visible {
        outline: 2px solid var(--boxel-highlight);
        outline-offset: 2px;
      }
      .fixed-name {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
    </style>
  </template>
}
