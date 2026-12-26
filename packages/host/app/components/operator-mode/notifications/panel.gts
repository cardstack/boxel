import type { TemplateOnlyComponent } from '@ember/component/template-only';
import { array } from '@ember/helper';
import { on } from '@ember/modifier';
import { guidFor } from '@ember/object/internals';
import { service } from '@ember/service';
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';

import ChevronDown from '@cardstack/boxel-icons/chevron-down';
import ChevronUp from '@cardstack/boxel-icons/chevron-up';
import Clock from '@cardstack/boxel-icons/clock';
import Ellipsis from '@cardstack/boxel-icons/ellipsis';
import Eye from '@cardstack/boxel-icons/eye';
import Search from '@cardstack/boxel-icons/search';
import TriangleAlert from '@cardstack/boxel-icons/triangle-alert';
import X from '@cardstack/boxel-icons/x';

import { Button } from '@cardstack/pretui/components/button';
import { IconButton } from '@cardstack/pretui/components/icon-button';
import { Menu } from '@cardstack/pretui/components/menu';
import { SearchInput } from '@cardstack/pretui/components/search-input';
import { Tabs, tabIdFor } from '@cardstack/pretui/components/tabs';
import { eq } from '@cardstack/pretui/helpers';

import { modifier } from 'ember-modifier';
import { motion } from 'glimmer-motion';

import ENV from '@cardstack/host/config/environment';

import type DesktopNotificationsService from '@cardstack/host/services/desktop-notifications';
import { pressing } from '@cardstack/host/services/notifications';
import type NotificationsService from '@cardstack/host/services/notifications';
import type {
  NotificationItem,
  NotificationTab,
} from '@cardstack/host/services/notifications';

import { usesEscape } from '@cardstack/host/utils/stack-item-focus';

import { NotificationListMotion } from '../motion/notification-motion';

import NotificationRow from './row';
import NotificationSurface from './surface';

interface Signature {
  Element: HTMLElement;
}

// What each group asks of the user, least pressing first.
const GROUPS = ['Worth a look', 'Waiting for your OK', 'Stopped'];

const EMPTY: Record<NotificationTab, string> = {
  needs: 'Nothing needs you.',
  snoozed: 'Nothing snoozed.',
  resolved: 'Nothing resolved yet.',
};

// How many updates show before the rest wait behind a button.
const FIRST_UPDATES = 10;

const isQuiet = (name: string) => name === GROUPS[0];

// One mark for a whole group, so its rows need none.
const GroupMark: TemplateOnlyComponent<{ Args: { name: string } }> = <template>
  {{#if (eq @name 'Stopped')}}
    <TriangleAlert class='stopped' width='18' height='18' aria-hidden='true' />
  {{else if (eq @name 'Waiting for your OK')}}
    <Clock class='waiting' width='18' height='18' aria-hidden='true' />
  {{else}}
    <Eye width='18' height='18' aria-hidden='true' />
  {{/if}}
  <style scoped>
    .stopped {
      color: var(--boxel-danger);
    }
    .waiting {
      color: var(--notification-waiting);
    }
  </style>
</template>;

export default class NotificationPanel extends Component<Signature> {
  @service declare private notifications: NotificationsService;
  @service('desktop-notifications')
  declare private desktop: DesktopNotificationsService;

  @tracked private showsSearch = false;
  @tracked private showsUpdates = false;
  @tracked private showsAllUpdates = false;
  // Set once the user has turned desktop banners on from here, so the
  // browser's answer is confirmed.
  @tracked private hasAskedForBanners = false;

  private panelId = `${guidFor(this)}-panel`;

  // Snoozed ones come back by themselves, so how many there are is worth
  // saying. Resolved ones only pile up.
  private get tabs() {
    let snoozed = this.notifications.countIn('snoozed');
    return [
      { value: 'needs', label: 'Alerts' },
      { value: 'snoozed', label: snoozed ? `Snoozed ${snoozed}` : 'Snoozed' },
      { value: 'resolved', label: 'Resolved' },
    ];
  }

  private showTab = (tab: string) =>
    this.notifications.showTab(tab as NotificationTab);

  private get tabId() {
    return tabIdFor(this.panelId, this.notifications.tab);
  }

  private search = (query: string) => {
    this.notifications.query = query;
  };

  private toggleSearch = () => {
    this.showsSearch = !this.showsSearch;
    this.notifications.query = '';
  };

  private focusField = modifier((element: HTMLElement) => {
    element.focus({ preventScroll: true });
  });

  private get isSearching() {
    return this.notifications.query.trim() !== '';
  }

  private get found() {
    let { length } = this.notifications.lines;
    if (length === 0) {
      return 'No matches';
    }
    return `${length} ${length === 1 ? 'result' : 'results'}, snoozed and resolved included`;
  }

  // The decisions, under what they ask of the user.
  private get groups(): { name: string; items: NotificationItem[] }[] {
    let { items, sortedAs } = this.notifications;
    let groups = new Map<string, NotificationItem[]>();
    for (let item of items) {
      let name = GROUPS[pressing(sortedAs(item.threads[0]!))]!;
      groups.set(name, [...(groups.get(name) ?? []), item]);
    }
    return [...groups].map(([name, items]) => ({ name, items }));
  }

  private get updates() {
    let { tab, updateItems } = this.notifications;
    let { length } = updateItems;
    if (this.isSearching || tab !== 'needs' || length === 0) {
      return undefined;
    }
    let shown = !this.showsUpdates
      ? []
      : this.showsAllUpdates
        ? updateItems
        : updateItems.slice(0, FIRST_UPDATES);
    return {
      title: `${length} ${length === 1 ? 'update' : 'updates'}, nothing to do`,
      shown,
      more: this.showsUpdates ? length - shown.length : 0,
    };
  }

  private toggleUpdates = () => {
    this.showsUpdates = !this.showsUpdates;
    this.showsAllUpdates = false;
  };

  // The updates are last, so what unfolds would otherwise be below the edge.
  private showUnfolded = modifier(
    (element: HTMLElement, [isUnfolded]: [boolean]) => {
      if (isUnfolded) {
        element.scrollIntoView({ block: 'nearest' });
      }
    },
  );

  private showAllUpdates = () => {
    this.showsAllUpdates = true;
  };

  private get menu() {
    let { notifications } = this;
    let cleared = 0;
    let clears = (
      [
        ['Clear updates', 'info'],
        ['Clear all but Stopped', 'needs-you'],
        ['Clear everything', 'urgent'],
      ] as const
    ).flatMap(([label, level]) => {
      let threads = notifications.upTo(level);
      // A choice that would do no more than the one before it isn't one.
      if (threads.length === cleared) {
        return [];
      }
      cleared = threads.length;
      return {
        label: `${label} (${notifications.rowsIn(threads)})`,
        onSelect: () => notifications.clear(threads),
      };
    });
    return [
      ...(clears.length
        ? [
            { label: 'Mark all read', onSelect: notifications.markAllRead },
            '---' as const,
            ...clears,
            ...(notifications.hasApprovals
              ? [{ label: 'Approvals come back tomorrow', disabled: true }]
              : []),
          ]
        : []),
      ...(this.canAskForBanners
        ? [
            ...(clears.length ? ['---' as const] : []),
            { label: 'Turn on desktop banners', onSelect: this.askForBanners },
          ]
        : []),
    ];
  }

  private get canAskForBanners() {
    return (
      ENV.featureFlags?.oneToastArea && this.desktop.permission === 'default'
    );
  }

  private askForBanners = async () => {
    await this.desktop.enable();
    this.hasAskedForBanners = true;
  };

  private get bannersAnswer() {
    if (!this.hasAskedForBanners) {
      return undefined;
    }
    switch (this.desktop.permission) {
      case 'granted':
        return 'Desktop banners are on for this browser.';
      case 'denied':
        return 'This browser blocks notifications from Boxel. Allow them in its site settings.';
      default:
        return undefined;
    }
  }

  // Undoing a clear is with the rest of what is resolved, not over the panel.
  private get cleared() {
    let { lastCleared, tab } = this.notifications;
    if (!lastCleared || tab !== 'resolved') {
      return undefined;
    }
    let { rows, approvals } = lastCleared;
    return [
      rows && `Cleared ${rows}.`,
      approvals &&
        `${approvals} ${approvals === 1 ? 'approval waits' : 'approvals wait'} until tomorrow.`,
    ]
      .filter(Boolean)
      .join(' ');
  }

  private get listKey() {
    return this.isSearching ? 'search' : this.notifications.tab;
  }

  private get empty() {
    let { items, lines, tab } = this.notifications;
    return this.isSearching || items.length || lines.length
      ? undefined
      : EMPTY[tab];
  }

  // The keyboard goes where the panel is: in when it opens, on to what is left
  // when the thing it was on goes away.
  private keepFocus = modifier((element: HTMLElement) => {
    element.focus({ preventScroll: true });
    let last: Element | null = null;
    let onFocus = ({ target }: FocusEvent) => (last = target as Element);
    let observer = new MutationObserver(() => {
      if (
        last &&
        !last.isConnected &&
        document.activeElement === document.body
      ) {
        last = null;
        element.focus({ preventScroll: true });
      }
    });
    element.addEventListener('focusin', onFocus);
    observer.observe(element, { childList: true, subtree: true });
    return () => {
      element.removeEventListener('focusin', onFocus);
      observer.disconnect();
    };
  });

  // Escape closes the panel before anything under it, wherever focus is,
  // unless what has focus uses Escape itself. It listens ahead of the card's
  // own shortcut, which would close the card.
  private closeOnEscape = modifier((element: HTMLElement) => {
    let onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) {
        return;
      }
      let target = event.target instanceof Element ? event.target : null;
      let isTaken =
        document.body.classList.contains('has-modal') ||
        document.querySelector('dialog:modal') ||
        target?.closest('[role="menu"]') ||
        element.querySelector('[aria-haspopup][aria-expanded="true"]') ||
        (usesEscape(target) && !element.contains(target));
      if (isTaken) {
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      this.notifications.close();
      document.querySelector<HTMLElement>('[data-notification-bell]')?.focus();
    };
    window.addEventListener('keydown', onKey, { capture: true });
    return () =>
      window.removeEventListener('keydown', onKey, { capture: true });
  });

  // A click anywhere else closes the panel, and still does what it was for.
  // It is judged on the way down, before what was clicked can leave the page.
  private closeOnClickOutside = modifier((element: HTMLElement) => {
    let isInside = (event: Event) =>
      event
        .composedPath()
        .some(
          (target) =>
            target === element ||
            (target instanceof Element &&
              target.matches('[data-notification-bell], [data-toast-area]')),
        );
    // Text selected from the panel outward ends in a click outside it.
    let startedInside = false;
    let onPress = (event: MouseEvent) => (startedInside = isInside(event));
    let onClick = (event: MouseEvent) => {
      if (!startedInside && !isInside(event)) {
        this.notifications.close();
      }
      startedInside = false;
    };
    window.addEventListener('mousedown', onPress, { capture: true });
    window.addEventListener('click', onClick, { capture: true });
    return () => {
      window.removeEventListener('mousedown', onPress, { capture: true });
      window.removeEventListener('click', onClick, { capture: true });
    };
  });

  <template>
    <NotificationSurface
      class='panel'
      {{motion id='panel' role='notification-panel'}}
      role='region'
      aria-label='Alerts'
      tabindex='-1'
      {{this.keepFocus}}
      {{this.closeOnEscape}}
      {{this.closeOnClickOutside}}
      data-test-notification-panel
      ...attributes
    >
      <header>
        {{#if this.showsSearch}}
          <div class='field'>
            <SearchInput
              @value={{this.notifications.query}}
              @placeholder='Search alerts'
              @onInput={{this.search}}
              {{this.focusField}}
              data-test-notification-search
            />
          </div>
          <IconButton
            @icon={{X}}
            @size='sm'
            @tone='neutral'
            @appearance='plain'
            @label='Close search'
            {{on 'click' this.toggleSearch}}
            data-test-notification-search-toggle
          />
        {{else}}
          <Tabs
            class='tabs'
            @label='Alerts'
            @options={{this.tabs}}
            @value={{this.notifications.tab}}
            @onValueChange={{this.showTab}}
            @panelId={{this.panelId}}
            data-test-notification-tabs
          />
          <IconButton
            @icon={{Search}}
            @size='sm'
            @tone='neutral'
            @appearance='plain'
            @label='Search alerts'
            {{on 'click' this.toggleSearch}}
            data-test-notification-search-toggle
          />
        {{/if}}
        {{#if this.menu.length}}
          <Menu @items={{this.menu}} @label='More' @align='end'>
            <:trigger as |_open toggle|>
              <IconButton
                @icon={{Ellipsis}}
                @size='sm'
                @tone='neutral'
                @appearance='plain'
                @label='More'
                {{on 'click' toggle}}
                data-test-notifications-menu
              />
            </:trigger>
          </Menu>
        {{/if}}
      </header>
      {{#if this.notifications.isOffline}}
        <p class='say' role='status' data-test-notifications-offline>
          Offline. Showing what arrived before.
        </p>
      {{/if}}
      {{#if this.bannersAnswer}}
        <p class='say' role='status' data-test-notifications-banners>
          {{this.bannersAnswer}}
        </p>
      {{/if}}
      {{#if this.isSearching}}
        <p class='say' role='status' data-test-notifications-found>
          {{this.found}}
        </p>
      {{/if}}
      {{#if this.cleared}}
        <p class='say cleared' data-test-notifications-cleared>
          {{this.cleared}}
          <Button
            @size='sm'
            @tone='neutral'
            @appearance='outlined'
            {{on 'click' this.notifications.undoClear}}
            data-test-notifications-undo
          >Undo all</Button>
        </p>
      {{/if}}
      <div
        class='scroller'
        role='tabpanel'
        id={{this.panelId}}
        aria-labelledby={{this.tabId}}
      >
        {{! One list for each tab and for a search, so changing between them
            shows it at once: only what changes in a list moves. }}
        {{#each (array this.listKey) key='@identity'}}
          <NotificationListMotion class='list'>
            {{#each this.groups key='name' as |group|}}
              <section
                aria-label={{group.name}}
                data-test-notification-section={{group.name}}
              >
                <h3 {{motion id=group.name role='notification-item'}}>
                  <GroupMark @name={{group.name}} />
                  {{group.name}}
                </h3>
                {{#each group.items key='id' as |item|}}
                  <NotificationRow
                    class='in-group'
                    @item={{item}}
                    @canToggle={{true}}
                    @isQuiet={{isQuiet group.name}}
                  />
                {{/each}}
              </section>
            {{/each}}
            {{#if this.notifications.lines.length}}
              <section>
                {{#each this.notifications.lines key='id' as |item|}}
                  <NotificationRow
                    @item={{item}}
                    @canToggle={{true}}
                    @isFound={{this.isSearching}}
                  />
                {{/each}}
              </section>
            {{/if}}
            {{#if this.empty}}
              <p class='empty' data-test-notifications-empty>{{this.empty}}</p>
            {{/if}}
            {{#if this.updates}}
              <section
                class='updates'
                {{this.showUnfolded this.showsUpdates}}
                data-test-notification-updates
              >
                <button
                  type='button'
                  aria-expanded={{if this.showsUpdates 'true' 'false'}}
                  {{motion id='updates' role='notification-item'}}
                  {{on 'click' this.toggleUpdates}}
                  data-test-notification-updates-toggle
                >
                  {{this.updates.title}}
                  {{#if this.showsUpdates}}
                    <ChevronUp width='16' height='16' aria-hidden='true' />
                  {{else}}
                    <ChevronDown width='16' height='16' aria-hidden='true' />
                  {{/if}}
                </button>
                {{#each this.updates.shown key='id' as |item|}}
                  <NotificationRow
                    class='in-group'
                    @item={{item}}
                    @canToggle={{true}}
                    @isQuiet={{true}}
                  />
                {{/each}}
                {{#if this.updates.more}}
                  <Button
                    @size='sm'
                    @tone='neutral'
                    @appearance='plain'
                    {{on 'click' this.showAllUpdates}}
                    data-test-notification-updates-more
                  >Show {{this.updates.more}} more</Button>
                {{/if}}
              </section>
            {{/if}}
          </NotificationListMotion>
        {{/each}}
      </div>
    </NotificationSurface>
    <style scoped>
      .panel {
        display: flex;
        flex-direction: column;
        width: var(--host-notification-panel-width);
        max-width: calc(100% - 1.5rem);
        box-sizing: border-box;
        overflow: hidden;
        /* a group's mark and the gap after it, which its rows stand clear of */
        --group-indent: calc(18px + var(--step-8));
      }
      .panel:focus {
        outline: none;
      }
      /* The tabs stand on its lower edge, which is their rail. */
      header {
        display: flex;
        flex: none;
        align-items: center;
        gap: var(--step-4);
        padding: var(--step-4) var(--step-8) 0;
        box-shadow: inset 0 -1px var(--border);
      }
      .tabs {
        flex: 1;
        align-self: flex-end;
        min-width: 0;
        --border: transparent;
      }
      .field {
        flex: 1;
        min-width: 0;
      }
      h3,
      p {
        margin: 0;
      }
      h3 {
        display: flex;
        align-items: center;
        gap: var(--step-8);
        padding: var(--step-4) var(--step-8);
        color: var(--ink-2);
        font-size: var(--type-ui);
        line-height: 1.25rem;
        font-weight: 600;
      }
      /* A row's words begin under its group's name. */
      .in-group {
        margin-left: var(--group-indent);
      }
      .say {
        padding: var(--step-8) 1rem 0;
        color: var(--ink-2);
      }
      .scroller {
        min-height: 0;
        padding: var(--step-8);
        overflow-y: auto;
      }
      .list {
        display: flex;
        flex-direction: column;
        gap: var(--step-8);
        position: relative;
      }
      section {
        display: flex;
        flex-direction: column;
        gap: 1px;
      }
      /* Groups stand apart; the rows of one stand together. */
      section + section {
        padding-top: var(--step-8);
        border-top: 1px solid var(--border);
      }
      .updates > button[aria-expanded] {
        display: flex;
        align-items: center;
        justify-content: space-between;
        min-height: var(--notification-row-height);
        padding: 0 var(--step-8) 0 calc(var(--step-8) + var(--group-indent));
        border: 0;
        border-radius: var(--round-row);
        background: none;
        color: var(--ink-2);
        font: inherit;
        cursor: pointer;
      }
      .updates > button[aria-expanded]:hover {
        background-color: var(--hover);
      }
      .updates > button[aria-expanded]:focus-visible {
        outline: 2px solid var(--boxel-highlight);
        outline-offset: -2px;
      }
      .empty {
        padding: var(--step-8) var(--step-8) var(--step-12);
        font-size: var(--type-read);
      }
      .cleared {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--step-8);
        padding-right: var(--step-8);
      }
    </style>
  </template>
}
