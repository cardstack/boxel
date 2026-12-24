import { on } from '@ember/modifier';
import { action } from '@ember/object';
import { guidFor } from '@ember/object/internals';
import { renderSettled } from '@ember/renderer';
import { service } from '@ember/service';
import { isTesting } from '@embroider/macros';
import Component from '@glimmer/component';
import { cached, tracked } from '@glimmer/tracking';

import ArchiveIcon from '@cardstack/boxel-icons/archive';
import Bot from '@cardstack/boxel-icons/bot';
import LayoutGrid from '@cardstack/boxel-icons/layout-grid';
import Lock from '@cardstack/boxel-icons/lock';
import Star from '@cardstack/boxel-icons/star';
import Store from '@cardstack/boxel-icons/store';
import { Button } from '@cardstack/pretui/components/button';
import { Collapsible } from '@cardstack/pretui/components/collapsible';
import { SegmentedControl } from '@cardstack/pretui/components/segmented-control';
import { Spinner } from '@cardstack/pretui/components/spinner';
import { add, and, eq, gt, not, or } from '@cardstack/pretui/helpers';
import { didCancel, dropTask, task } from 'ember-concurrency';
import { modifier } from 'ember-modifier';

import { cn } from '@cardstack/boxel-ui/helpers';
import {
  FailureBordered as FailureIcon,
  WarningTriangleFilled as WarningIcon,
} from '@cardstack/boxel-ui/icons';
import type { Icon } from '@cardstack/boxel-ui/icons';

import {
  baseRRI,
  logger,
  nowDate,
  ri,
  type RealmIdentifier,
} from '@cardstack/runtime-common';

import {
  isHostedRealm,
  listedFavoriteRealmIdentifiers,
  orderedCatalogRealmURLs,
  scrollNavItemIntoView,
  unreachableRealmServersMessage,
} from '@cardstack/host/lib/workspace-list';
import type LoaderService from '@cardstack/host/services/loader-service';
import type MatrixService from '@cardstack/host/services/matrix-service';
import type NetworkService from '@cardstack/host/services/network';
import type OperatorModeStateService from '@cardstack/host/services/operator-mode-state-service';
import type RealmService from '@cardstack/host/services/realm';
import type RealmServerService from '@cardstack/host/services/realm-server';
import { gridColumnCount } from '@cardstack/host/utils/grid-column-count';

import AddWorkspace from './add-workspace';
import Agents from './agents';
import AgentsFlyout from './agents-flyout';
import ArchivedWorkspace from './archived-workspace';
import CatalogSection from './catalog-section';
import { CatalogShelfStories } from './catalog-shelf';
import GetStarted, { showsStepsOnLoad } from './get-started';
import { greetingFor } from './greeting';
import KeyboardCursor from './keyboard-cursor';
import { realmListFlyout } from './realm-list-flyout';
import SectionHead from './section-head';
import Workspace from './workspace';
import {
  COLLAPSED_WORKSPACE_ROWS,
  recentWorkspaceCount,
  sortByUpdatedAtDesc,
} from './workspace-layout';

import type DashboardSections from './sections';
import type { DashboardSection } from './sections';

type Scope = 'all' | 'hosted';

interface Signature {
  Element: HTMLElement;
  Args: {
    // Each section registers its entry in the section rail here.
    sections: DashboardSections;
    // The catalog realm whose index card curates the catalog shelf. Without
    // one there is no shelf.
    catalogRealmURL: string | null;
  };
}

const log = logger('component:dashboard');

// A workspace tile's or row's key in the keyboard cursor's walk.
function workspaceWalkKey(realmIdentifier: string) {
  return `workspace:${realmIdentifier}`;
}

const SCOPE_OPTIONS: { value: Scope; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'hosted', label: 'Hosted' },
];

// What a section says when Hosted hides everything in it.
function hostedEmptyMessage(what: string) {
  return `None of your ${what} are hosted. Switch to All to see them.`;
}

export default class Dashboard extends Component<Signature> {
  @service declare private loaderService: LoaderService;
  @service declare private matrixService: MatrixService;
  @service declare private network: NetworkService;
  @service declare private operatorModeStateService: OperatorModeStateService;
  @service declare private realmServer: RealmServerService;
  @service declare private realm: RealmService;

  // The workspace the dashboard opened over, read once: the cursor starts on
  // it, so Enter goes straight back to where the user was. With nothing open
  // there is none, rather than a default workspace the user may never have
  // opened.
  private returnRealmURL = this.readReturnRealmURL();

  private readReturnRealmURL(): string | undefined {
    try {
      return this.operatorModeStateService.openRealmURL || undefined;
    } catch {
      return undefined;
    }
  }

  // Warm @cardstack/base/workspace (and its transitive icons/commands) on idle
  // so clicking a workspace from the dashboard skips the cold module waterfall.
  private prewarmWorkspaceModule = modifier(() => {
    if (isTesting()) {
      return;
    }
    let run = () => {
      void this.loaderService.loader.import(baseRRI('workspace')).catch(() => {
        // Best-effort warmup; clicking a workspace will load normally.
      });
    };
    if (typeof requestIdleCallback === 'function') {
      let id = requestIdleCallback(run, { timeout: 3000 });
      return () => cancelIdleCallback(id);
    }
    let timer = setTimeout(run, 1500);
    return () => clearTimeout(timer);
  });

  // Read through the clock seam: tests pin it, so a visual comparison of the
  // dashboard doesn't depend on the hour the suite ran at.
  @tracked private hour = nowDate().getHours();

  private get greeting() {
    return greetingFor(this.hour, this.matrixService.profile.displayName);
  }

  // Re-reads the hour at the top of every hour, so a dashboard left open
  // moves from morning to afternoon to evening. Timers don't run while the
  // machine sleeps, so the hour is also re-read when the page is shown again.
  private trackHour = modifier(() => {
    let timer: ReturnType<typeof setTimeout>;
    let schedule = () => {
      let now = new Date();
      let nextHour = new Date(now);
      nextHour.setHours(now.getHours() + 1, 0, 0, 0);
      timer = setTimeout(update, nextHour.getTime() - now.getTime());
    };
    let update = () => {
      clearTimeout(timer);
      this.hour = nowDate().getHours();
      schedule();
    };
    let onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        update();
      }
    };
    schedule();
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  });

  // Each section is named by the title span in its heading, so a count shown
  // in a heading stays out of the name.
  private headingId = (section: string) => `${guidFor(this)}-${section}`;

  // What Show more and Show fewer control.
  private rowListId = `${guidFor(this)}-workspace-rows`;

  // All, or only workspaces on the web (`isHostedRealm`), in Favorites, Your
  // Workspaces and Catalogs.
  @tracked private scope: Scope = 'all';

  private scopeOptions = SCOPE_OPTIONS;

  @action private setScope(value: string) {
    let option = SCOPE_OPTIONS.find((option) => option.value === value);
    if (option) {
      this.scope = option.value;
      // A different list starts collapsed.
      this.showAllWorkspaces = false;
    }
  }

  // Archived workspaces aren't hosted workspaces, so Hosted hides the
  // section. It hides rather than unmounts, so a row's restore in flight
  // keeps its state, and a failure still shows once All is back.
  private get isArchivedHidden() {
    return this.scope === 'hosted';
  }

  @tracked private isArchivedExpanded = false;

  private get archivedRealms() {
    return this.realmServer.archivedRealms;
  }

  private get unreachableRealmServers() {
    return this.realmServer.unreachableRealmServers;
  }

  private get unreachableRealmServersMessage() {
    return unreachableRealmServersMessage(
      this.unreachableRealmServers,
      this.isRetryingUnreachableRealmServers,
    );
  }

  private get isRetryingUnreachableRealmServers() {
    return this.matrixService.isRetryingUnreachableRealmServers;
  }

  private get unreachableNoticeIcon(): Icon {
    return this.isRetryingUnreachableRealmServers ? WarningIcon : FailureIcon;
  }

  // Before the first load the count is unknown, so the row shows just
  // "Archived".
  private get showArchivedCount() {
    return (
      Boolean(this.loadArchivedRealmsTask.lastSuccessful) ||
      this.archivedRealms.length > 0
    );
  }

  private loadArchivedRealmsTask = dropTask(async () => {
    await this.realmServer.fetchArchivedRealms();
  });

  private get archivedLoadFailed() {
    return Boolean(this.loadArchivedRealmsTask.last?.isError);
  }

  @action private setArchivedExpanded(isExpanded: boolean) {
    this.isArchivedExpanded = isExpanded;
    // Fetched on first expand, and again after a failed fetch.
    if (this.isArchivedExpanded) {
      this.loadArchivedRealms();
    }
  }

  private dashboardElement: HTMLElement | undefined;

  private captureDashboard = modifier((element: HTMLElement) => {
    this.dashboardElement = element;
    return () => {
      if (this.dashboardElement === element) {
        this.dashboardElement = undefined;
      }
    };
  });

  // Restores an archived workspace for its row, answering with the error to
  // show, if any. The dashboard runs it because a restore that succeeds
  // removes the row, taking its focused Restore button with it.
  @action private async restoreWorkspace(url: string) {
    return await this.restoreTask.perform(url);
  }

  // Numbers restores as they start. Only the latest moves focus, so of two
  // quick restores the one started last wins.
  private restoreCount = 0;

  private restoreTask = task(
    async (url: string): Promise<string | undefined> => {
      let restore = ++this.restoreCount;
      try {
        await this.realmServer.unarchiveRealm(url);
      } catch (error: any) {
        return error.message;
      }
      await this.focusRestoredWorkspace(
        url,
        () => restore === this.restoreCount,
      );
      return undefined;
    },
  );

  // Focus fell to the page when the restored workspace's row left. Unless the
  // user has put it somewhere since, or a later restore has started, it goes
  // to the restored workspace once that has loaded.
  private async focusRestoredWorkspace(url: string, isLatest: () => boolean) {
    let realmIdentifier = ri(url);
    try {
      // Loads the realm as its workspace does: the recent tiles' order reads
      // its info, so the walk only places it after.
      await this.realm.login(realmIdentifier);
      await this.realm.ensureRealmMeta(realmIdentifier);
    } catch {
      // The workspace reports its own load failure.
    }
    await renderSettled();
    if (!isLatest()) {
      return;
    }
    let active = document.activeElement;
    // Focus the user has put somewhere stays. The cursor's container holds
    // focus while its item is out of view.
    if (
      !this.dashboardElement ||
      (active && active !== document.body && active !== this.dashboardElement)
    ) {
      return;
    }
    this.focusWorkspace(realmIdentifier);
  }

  // Focuses a workspace's tile or row and scrolls it into view, or the
  // Archived toggle if the workspace isn't shown.
  private focusWorkspace(realmIdentifier: RealmIdentifier) {
    let container = this.dashboardElement;
    if (!container) {
      return;
    }
    let index = this.walkKeys.indexOf(workspaceWalkKey(realmIdentifier));
    let target =
      index >= 0
        ? container.querySelector<HTMLElement>(`[data-nav-index="${index}"]`)
        : container
            .querySelector('[data-archived-section]')
            ?.querySelector<HTMLElement>('button[aria-expanded]');
    if (target) {
      target.focus({ preventScroll: true });
      scrollNavItemIntoView(target);
    }
  }

  @action private loadArchivedRealms() {
    if (
      !this.loadArchivedRealmsTask.lastSuccessful &&
      !this.loadArchivedRealmsTask.isRunning
    ) {
      // Nothing awaits the perform, and an unconsumed task error is reported
      // globally, failing whichever test happens to be running.
      this.loadArchivedRealmsTask.perform().catch((error: unknown) => {
        if (didCancel(error)) {
          return;
        }
        log.warn(`loading archived realms failed: ${error}`);
      });
    }
  }

  private isHosted = (url: string): boolean =>
    isHostedRealm(this.realm.info(url));

  private filterByScope<T extends string>(urls: T[]): T[] {
    return this.scope === 'hosted' ? urls.filter(this.isHosted) : urls;
  }

  // In list order: `_realm-auth` lists realms newest-created first.
  @cached
  private get userRealmIdentifiers() {
    return this.filterByScope(this.realmServer.userRealmIdentifiers);
  }

  @cached
  private get listedCatalogRealmIdentifiers() {
    return orderedCatalogRealmURLs(
      this.realmServer.displayedCatalogRealmIdentifiers,
      this.realm.info,
    );
  }

  @cached
  private get filteredCatalogRealmIdentifiers() {
    return this.filterByScope(this.listedCatalogRealmIdentifiers);
  }

  @cached
  private get listedFavorites() {
    return listedFavoriteRealmIdentifiers(
      this.matrixService.workspaceFavorites,
      this.realmServer.userRealmIdentifiers,
      this.realmServer.displayedCatalogRealmIdentifiers,
    );
  }

  @cached
  private get favoriteRealmIdentifiers() {
    return this.filterByScope(this.listedFavorites);
  }

  // Only desks show Cards / Files / Definitions counts, so they are
  // loaded for that set alone. `revision` is unread, but passing it re-runs
  // the modifier when a re-index marks the counts stale.
  private trackFavoriteCounts = modifier(
    (_el: HTMLElement, [urls, _revision]: [string[], number]) => {
      this.realm.loadIndexCounts(urls);
    },
  );

  // Counted before the scope filter, so a filter that hides every favorite
  // says so instead of removing the section from the top of the page.
  private get isFavoritesShown() {
    return this.listedFavorites.length > 0;
  }

  // Favorites is on the page only while there are favorites, so the list is
  // empty only when Hosted hides them all.
  private favoritesEmptyMessage = hostedEmptyMessage('favorites');

  private get userWorkspacesEmptyMessage(): string | null {
    if (this.scope === 'hosted' && this.userRealmIdentifiers.length === 0) {
      return this.realmServer.userRealmIdentifiers.length > 0
        ? hostedEmptyMessage('workspaces')
        : 'No workspaces yet. Switch to All to create one.';
    }
    return null;
  }

  // Columns in the recent tiles' grid and the rows' grid, as CSS laid them
  // out. Kept when a grid unmounts, as when Hosted empties the list.
  @tracked private recentColumns = 0;
  @tracked private rowColumns = 0;

  // Observer callbacks land after render, so these tracked writes stay out of
  // the render that read the counts. Only changes are written.
  private measureColumns = modifier(
    (grid: HTMLElement, [which]: ['recent' | 'rows']) => {
      if (typeof ResizeObserver === 'undefined') {
        return;
      }
      let observer = new ResizeObserver(() => {
        let columns = gridColumnCount(grid);
        if (which === 'recent' && columns !== this.recentColumns) {
          this.recentColumns = columns;
        } else if (which === 'rows' && columns !== this.rowColumns) {
          this.rowColumns = columns;
        }
      });
      observer.observe(grid);
      return () => observer.disconnect();
    },
  );

  // Three until the rows' grid has been measured.
  private get rowsPerGridRow() {
    return this.rowColumns || 3;
  }

  // The most recently updated workspaces, as tiles.
  @cached
  private get recentRealmIdentifiers() {
    return sortByUpdatedAtDesc(
      this.userRealmIdentifiers,
      this.realm.info,
    ).slice(0, recentWorkspaceCount(this.recentColumns));
  }

  // Everything else, in list order, as rows.
  @cached
  private get rowRealmIdentifiers() {
    let recent = new Set<string>(this.recentRealmIdentifiers);
    return this.userRealmIdentifiers.filter((url) => !recent.has(url));
  }

  // A long list shows its first rows, faded under a scrim with a way to show
  // the rest. Only the rows shown are rendered.
  // Unset until the user chooses, so the list opens expanded when the
  // workspace the dashboard opened over would otherwise be hidden.
  @tracked private showAllWorkspaces: boolean | undefined;

  private get isShowingAllWorkspaces() {
    return this.showAllWorkspaces ?? this.isReturnRowCollapsed;
  }

  @action private toggleAllWorkspaces() {
    this.showAllWorkspaces = !this.isShowingAllWorkspaces;
  }

  private get isReturnRowCollapsed() {
    let target = this.returnRealmURL;
    if (!target) {
      return false;
    }
    let index = this.rowRealmIdentifiers.findIndex(
      (url) => this.toURL(url) === target,
    );
    return index >= this.collapsedRowCount;
  }

  private get collapsedRowCount() {
    return this.rowsPerGridRow * COLLAPSED_WORKSPACE_ROWS;
  }

  private get isRowListCollapsible() {
    return this.rowRealmIdentifiers.length > this.collapsedRowCount;
  }

  @cached
  private get visibleRowRealmIdentifiers() {
    return this.isShowingAllWorkspaces
      ? this.rowRealmIdentifiers
      : this.rowRealmIdentifiers.slice(0, this.collapsedRowCount);
  }

  private get hiddenRowCount() {
    return (
      this.rowRealmIdentifiers.length - this.visibleRowRealmIdentifiers.length
    );
  }

  private get favoritesCount() {
    return this.favoriteRealmIdentifiers.length;
  }

  private get userWorkspacesCount() {
    return this.userRealmIdentifiers.length;
  }

  private get isAddWorkspaceShown() {
    return !this.userWorkspacesEmptyMessage;
  }

  private get renderedCatalogCount() {
    return this.filteredCatalogRealmIdentifiers.length;
  }

  private get catalogEmptyMessage() {
    if (this.scope !== 'hosted') {
      return 'No catalogs yet. Add public realms with the gear.';
    }
    return this.listedCatalogRealmIdentifiers.length > 0
      ? hostedEmptyMessage('catalogs')
      : 'No catalogs yet. Switch to All to add one.';
  }

  // Listings aren't hosted workspaces, so Hosted hides the shelf.
  private get isCatalogShelfShown() {
    return this.scope !== 'hosted';
  }

  private shelf = new CatalogShelfStories(this, () =>
    this.isCatalogShelfShown ? this.args.catalogRealmURL : null,
  );

  // Where each part of the keyboard cursor's walk starts, in page order:
  // Favorites, New Workspace, the recent tiles, the rows shown, the catalog
  // shelf's stories, and Catalogs.
  private get addWorkspaceNavIndex() {
    return this.favoritesCount;
  }

  private get recentNavBase() {
    return this.addWorkspaceNavIndex + (this.isAddWorkspaceShown ? 1 : 0);
  }

  private get rowsNavBase() {
    return this.recentNavBase + this.recentRealmIdentifiers.length;
  }

  private get shelfNavBase() {
    return this.rowsNavBase + this.visibleRowRealmIdentifiers.length;
  }

  private get catalogNavBase() {
    return this.shelfNavBase + this.shelf.stories.length;
  }

  // What each `[data-nav-index]` shows, in page order. A workspace that is
  // also a favorite is in the walk twice, as a desk and as a tile or row.
  @cached
  private get walkKeys(): string[] {
    return [
      ...this.favoriteRealmIdentifiers.map((url) => `desk:${url}`),
      ...(this.isAddWorkspaceShown ? ['new-workspace'] : []),
      ...this.recentRealmIdentifiers.map(workspaceWalkKey),
      ...this.visibleRowRealmIdentifiers.map(workspaceWalkKey),
      ...this.shelf.stories.map((story) => `story:${story.id}`),
      ...this.filteredCatalogRealmIdentifiers.map((url) => `catalog:${url}`),
    ];
  }

  // Where the workspace the dashboard opened over sits in the walk, when it
  // is shown.
  @cached
  private get returnNavIndex(): number | undefined {
    let target = this.returnRealmURL;
    if (!target) {
      return undefined;
    }
    let index = this.walkKeys.findIndex((key) => {
      let separator = key.indexOf(':');
      return separator >= 0 && this.toURL(key.slice(separator + 1)) === target;
    });
    return index >= 0 ? index : undefined;
  }

  private toURL(id: string) {
    try {
      return this.network.virtualNetwork.toURL(id).href;
    } catch {
      return id;
    }
  }

  // The workspace the dashboard opened over, otherwise the first favorite or
  // workspace, then the first catalog tile or story. The cursor takes focus on
  // open when it is in view, so it never starts on New Workspace while
  // anything else is shown: the first Enter would create a workspace.
  private get defaultSelectedIndex() {
    let returnIndex = this.returnNavIndex;
    if (returnIndex !== undefined) {
      return returnIndex;
    }
    if (this.favoritesCount > 0) {
      return 0;
    }
    if (this.userWorkspacesCount > 0) {
      return this.recentNavBase;
    }
    if (this.renderedCatalogCount > 0) {
      return this.catalogNavBase;
    }
    if (this.shelf.stories.length > 0) {
      return this.shelfNavBase;
    }
    return 0;
  }

  private favoritesSection: DashboardSection = {
    id: 'favorites',
    label: 'Favorites',
    icon: Star,
    flyout: realmListFlyout(
      'Favorites',
      () => this.favoriteRealmIdentifiers,
      () => this.favoritesEmptyMessage,
    ),
  };

  private workspacesSection: DashboardSection = {
    id: 'workspaces',
    label: 'Workspaces',
    icon: LayoutGrid,
    flyout: realmListFlyout(
      'Workspaces',
      () => sortByUpdatedAtDesc(this.userRealmIdentifiers, this.realm.info),
      () =>
        this.userWorkspacesEmptyMessage ??
        'No workspaces yet. Create one from the Workspaces section.',
    ),
  };

  private agentsSection: DashboardSection = {
    id: 'agents',
    label: 'Agents',
    icon: Bot,
    flyout: AgentsFlyout,
  };

  @action private showAgents() {
    this.args.sections.scrollTo(this.agentsSection.id);
  }

  private catalogsSection: DashboardSection = {
    id: 'catalogs',
    label: 'Catalogs',
    icon: Store,
    flyout: realmListFlyout(
      'Catalogs',
      () => this.filteredCatalogRealmIdentifiers,
      // The gear is on the section, not in the flyout.
      () =>
        this.scope === 'hosted'
          ? this.catalogEmptyMessage
          : 'No catalogs yet. Add one from the Catalogs section.',
    ),
  };

  @tracked private isGetStartedLoaded = false;

  @action private setGetStartedLoaded() {
    this.isGetStartedLoaded = true;
  }

  // Get started's steps, when they show on load, show once their ticks can be
  // read, which can be after the walk has rendered, and push it down.
  private get isGetStartedSettling() {
    return !this.isGetStartedLoaded && showsStepsOnLoad(this.matrixService);
  }

  private cursor = new KeyboardCursor({
    keys: () => this.walkKeys,
    defaultIndex: () => this.defaultSelectedIndex,
    isSettling: () => this.isGetStartedSettling,
  });

  <template>
    {{! template-lint-disable no-invalid-interactive }}
    <section
      class={{cn 'dashboard' is-compact=@sections.isCompact}}
      aria-label='Dashboard'
      data-theme='dark'
      data-keyboard-cursor
      {{this.captureDashboard}}
      {{on 'keydown' this.cursor.onKeydown}}
      {{on 'focusin' this.cursor.onFocusIn}}
      {{on 'pointerup' this.cursor.onPointerUp}}
      data-test-dashboard
      ...attributes
    >
      <div
        class='dashboard-scroller boxel-dark-scrollbar'
        data-dashboard-scroller
        {{@sections.trackScroller}}
        data-test-dashboard-scroller
      >
        <div class='frosted-band' aria-hidden='true'></div>
        <div class='dashboard-page'>
          {{! Rendered empty up front: a live region inserted already
            filled is often not announced. }}
          <div class='unreachable-status' role='status'>
            {{#if this.unreachableRealmServers.length}}
              <div
                class='unreachable-notice'
                data-test-unreachable-realm-servers-notice
              >
                <this.unreachableNoticeIcon
                  width='20'
                  height='20'
                  class='unreachable-notice-icon'
                  aria-hidden='true'
                />
                <span>{{this.unreachableRealmServersMessage}}</span>
                {{#if this.isRetryingUnreachableRealmServers}}
                  <Spinner
                    class='unreachable-notice-icon'
                    @size={{20}}
                    aria-hidden='true'
                  />
                {{/if}}
              </div>
            {{/if}}
          </div>

          {{! Get started's steps open right below the header. }}
          <GetStarted
            @showAgents={{this.showAgents}}
            @onLoad={{this.setGetStartedLoaded}}
          >
            <:head as |getStarted|>
              <header class='page-head'>
                <div class='greeting-line'>
                  <h1
                    class='greeting'
                    {{this.trackHour}}
                    {{this.prewarmWorkspaceModule}}
                    data-test-dashboard-greeting
                  >{{this.greeting}}</h1>
                  {{#if getStarted.isReady}}
                    {{! Light mode on the dark dashboard, so the neutral open state
                        is a dark fill rather than a light one. Once every step
                        is done, closed it's an outline in the page's own
                        theme, so it no longer calls for attention. }}
                    {{#let
                      (and getStarted.isComplete (not getStarted.isOpen))
                      as |isQuiet|
                    }}
                      <Button
                        class={{cn
                          'get-started-button'
                          is-open=getStarted.isOpen
                        }}
                        @tone={{if
                          (or getStarted.isOpen getStarted.isComplete)
                          'neutral'
                          'primary'
                        }}
                        @appearance={{if isQuiet 'outlined' 'accent'}}
                        @size='m'
                        @shape='pill'
                        aria-expanded={{if getStarted.isOpen 'true' 'false'}}
                        aria-controls={{if
                          getStarted.isOpen
                          getStarted.panelId
                        }}
                        data-theme={{unless isQuiet 'light'}}
                        {{on 'click' getStarted.toggle}}
                        data-test-get-started-button
                      >Get started</Button>
                    {{/let}}
                  {{/if}}
                </div>
                <SegmentedControl
                  class='scope-filter'
                  @options={{this.scopeOptions}}
                  @value={{this.scope}}
                  @onValueChange={{this.setScope}}
                  @label='Filter workspaces'
                  data-test-dashboard-filter
                />
              </header>
            </:head>
          </GetStarted>

          {{#if this.isFavoritesShown}}
            <section
              class='dashboard-section'
              aria-labelledby={{this.headingId 'favorites'}}
              {{@sections.register this.favoritesSection}}
              data-test-dashboard-section='favorites'
              data-test-favorites-section
            >
              <SectionHead
                @icon={{Star}}
                @title='Favorites'
                @titleId={{this.headingId 'favorites'}}
                @count={{this.favoritesCount}}
              >Workspaces you favorited, kept at the top.</SectionHead>
              {{#if this.favoritesCount}}
                {{! The role keeps the list semantics Safari drops from a list
                    with no markers; the workspace lists below carry the role
                    too. }}
                <ul
                  class='desk-list'
                  role='list'
                  data-workspace-list
                  {{this.trackFavoriteCounts
                    this.favoriteRealmIdentifiers
                    this.realm.indexCountsRevision
                  }}
                  data-test-favorites-list
                >
                  {{#each this.favoriteRealmIdentifiers as |realmIdentifier i|}}
                    <li class='list-item'>
                      <Workspace
                        @realmIdentifier={{realmIdentifier}}
                        @variant='desk'
                        @navIndex={{i}}
                        @isSelected={{eq this.cursor.currentIndex i}}
                        @selectionActive={{this.cursor.isRingShown}}
                      />
                    </li>
                  {{/each}}
                </ul>
              {{else}}
                <p
                  class='group-empty'
                  data-test-favorites-empty
                >{{this.favoritesEmptyMessage}}</p>
              {{/if}}
            </section>
          {{/if}}

          <section
            class='dashboard-section'
            aria-labelledby={{this.headingId 'workspaces'}}
            {{@sections.register this.workspacesSection}}
            data-test-dashboard-section='workspaces'
          >
            <SectionHead
              @icon={{LayoutGrid}}
              @title='Workspaces'
              @titleId={{this.headingId 'workspaces'}}
            >Where your cards live.</SectionHead>

            <div class='group' data-test-your-workspaces-section>
              <h3 class='group-head'>
                <Lock
                  class='group-icon'
                  width='14'
                  height='14'
                  aria-hidden='true'
                />
                <span class='group-title'>Your Workspaces</span>
                {{#if this.userWorkspacesCount}}
                  <span class='group-count'>{{this.userWorkspacesCount}}</span>
                {{/if}}
              </h3>
              {{#if this.userWorkspacesEmptyMessage}}
                <p
                  class='group-empty'
                  data-test-workspaces-empty
                >{{this.userWorkspacesEmptyMessage}}</p>
              {{else}}
                {{! The rows carry straight on from the tiles. }}
                <div class='your-workspaces' data-test-workspace-list>
                  <ul
                    class='recent-list'
                    role='list'
                    data-workspace-list
                    {{this.measureColumns 'recent'}}
                    data-test-workspace-recent-list
                  >
                    {{! New Workspace shares the tiles' grid, so it is an
                        item of their list. }}
                    <li class='list-item'>
                      <AddWorkspace
                        @navIndex={{this.addWorkspaceNavIndex}}
                        @isSelected={{eq
                          this.cursor.currentIndex
                          this.addWorkspaceNavIndex
                        }}
                        @selectionActive={{this.cursor.isRingShown}}
                      />
                    </li>
                    {{#each this.recentRealmIdentifiers as |realmIdentifier i|}}
                      {{#let (add this.recentNavBase i) as |navIndex|}}
                        <li class='list-item'>
                          <Workspace
                            @realmIdentifier={{realmIdentifier}}
                            @variant='tile'
                            @navIndex={{navIndex}}
                            @isSelected={{eq this.cursor.currentIndex navIndex}}
                            @selectionActive={{this.cursor.isRingShown}}
                          />
                        </li>
                      {{/let}}
                    {{/each}}
                  </ul>
                  {{#if this.rowRealmIdentifiers.length}}
                    <ul
                      id={{this.rowListId}}
                      class={{cn
                        'row-list'
                        is-clipped=(gt this.hiddenRowCount 0)
                      }}
                      role='list'
                      data-workspace-list
                      {{this.measureColumns 'rows'}}
                      data-test-workspace-rows
                    >
                      {{#each
                        this.visibleRowRealmIdentifiers
                        as |realmIdentifier i|
                      }}
                        {{#let (add this.rowsNavBase i) as |navIndex|}}
                          <li class='list-item'>
                            <Workspace
                              @realmIdentifier={{realmIdentifier}}
                              @variant='row'
                              @navIndex={{navIndex}}
                              @isSelected={{eq
                                this.cursor.currentIndex
                                navIndex
                              }}
                              @selectionActive={{this.cursor.isRingShown}}
                            />
                          </li>
                        {{/let}}
                      {{/each}}
                    </ul>
                    {{! One button for both, so focus stays on it as the
                        list grows and shrinks. }}
                    {{#if this.isRowListCollapsible}}
                      <Button
                        class={{cn
                          'list-toggle'
                          is-collapsed=(not this.isShowingAllWorkspaces)
                        }}
                        @appearance='accent'
                        @shape='pill'
                        aria-controls={{this.rowListId}}
                        aria-expanded={{if
                          this.isShowingAllWorkspaces
                          'true'
                          'false'
                        }}
                        {{on 'click' this.toggleAllWorkspaces}}
                        data-test-workspace-list-toggle
                      >
                        {{#if this.isShowingAllWorkspaces}}
                          Show fewer
                        {{else}}
                          Show
                          {{this.hiddenRowCount}}
                          more
                        {{/if}}
                      </Button>
                    {{/if}}
                  {{/if}}
                </div>
              {{/if}}
            </div>

            <div
              class='group'
              hidden={{this.isArchivedHidden}}
              data-archived-section
              data-test-archived-section
            >
              <Collapsible
                @open={{this.isArchivedExpanded}}
                @onOpenChange={{this.setArchivedExpanded}}
              >
                <:trigger>
                  <span class='group-head archived-head'>
                    <ArchiveIcon
                      class='group-icon'
                      width='14'
                      height='14'
                      aria-hidden='true'
                    />
                    <span class='group-title'>Archived</span>
                    {{#if this.showArchivedCount}}
                      <span
                        class='group-count'
                      >{{this.archivedRealms.length}}</span>
                    {{/if}}
                  </span>
                </:trigger>
                <:default>
                  <div class='archived-content'>
                    {{#if this.loadArchivedRealmsTask.isRunning}}
                      <Spinner
                        @size={{20}}
                        aria-label='Loading archived workspaces'
                        data-test-archived-loading
                      />
                    {{else if this.archivedRealms.length}}
                      <ul class='row-list' role='list' data-test-archived-list>
                        {{#each this.archivedRealms as |archivedRealm|}}
                          <li class='list-item'>
                            <ArchivedWorkspace
                              @archivedRealm={{archivedRealm}}
                              @onRestore={{this.restoreWorkspace}}
                            />
                          </li>
                        {{/each}}
                      </ul>
                    {{else if this.archivedLoadFailed}}
                      <p
                        class='group-empty'
                        role='alert'
                        data-test-archived-error
                      >
                        Couldn’t load archived workspaces.
                        <Button
                          @tone='primary'
                          @appearance='link'
                          {{on 'click' this.loadArchivedRealms}}
                          data-test-archived-retry
                        >Try again</Button>
                      </p>
                    {{else}}
                      <p class='group-empty' data-test-archived-empty>No
                        archived workspaces</p>
                    {{/if}}
                  </div>
                </:default>
              </Collapsible>
            </div>
          </section>

          <CatalogSection
            @realmIdentifiers={{this.filteredCatalogRealmIdentifiers}}
            @emptyMessage={{this.catalogEmptyMessage}}
            @shelf={{this.shelf}}
            @shelfNavBase={{this.shelfNavBase}}
            @navBase={{this.catalogNavBase}}
            @cursor={{this.cursor}}
            {{@sections.register this.catalogsSection}}
          />

          <section
            class='dashboard-section'
            aria-labelledby={{this.headingId 'agents'}}
            {{@sections.register this.agentsSection}}
            data-test-dashboard-section='agents'
          >
            <SectionHead
              @icon={{Bot}}
              @title='Agents'
              @titleId={{this.headingId 'agents'}}
            >Build with Boxel AI Assistant, or connect your own agent.</SectionHead>
            <Agents />
          </section>
        </div>
      </div>
    </section>

    <style scoped>
      @keyframes dashboard-fade-in {
        from {
          opacity: 0;
        }
        to {
          opacity: 1;
        }
      }
      /* Only takes focus in place of an item out of view; the cursor's ring
         marks where the keyboard is. */
      .dashboard:focus {
        outline: none;
      }
      .dashboard {
        /* Pret UI selection reads this undefined token and falls back to a
           light gray; remove once it reads --selected. */
        --pretui-selected: var(--selected);
        --dashboard-top-bar-clearance: calc(
          var(--operator-mode-top-bar-item-height) + 2 *
            var(--operator-mode-spacing)
        );
        --dashboard-page-padding-top: calc(
          var(--dashboard-top-bar-clearance) + var(--boxel-sp-xl)
        );
        --dashboard-band-height: calc(
          var(--dashboard-top-bar-clearance) + var(--boxel-sp-sm)
        );
        --dashboard-page-max-width: 90rem;
        --dashboard-notice-max-width: 40rem;
        --dashboard-grid-dot-size: 0.075rem;
        --dashboard-grid-size: 2rem;
        --dashboard-desk-min-width: 27.5rem;
        --dashboard-desk-gap: var(--boxel-sp-3xl);
        --dashboard-tile-min-width: 12rem;
        --dashboard-tile-height: 8rem;
        --dashboard-tile-radius: var(--boxel-border-radius-xl);
        --dashboard-row-min-width: 15.5rem;
        --dashboard-row-height: 3.75rem;
        /* A row's and its thumbnail's tints, shared by workspace and
           archived rows. */
        --dashboard-row-tint: color-mix(
          in oklch,
          var(--boxel-light) 4%,
          transparent
        );
        --dashboard-thumb-tint: color-mix(
          in oklch,
          var(--boxel-light) 6%,
          transparent
        );
        /* The keyboard cursor's ring, on New Workspace and the desks. */
        --dashboard-ring: 0 0 0 2px var(--boxel-highlight);
        --dashboard-scrim-height: 7rem;
        --dashboard-toggle-height: 2.75rem;
        --dashboard-greeting-font-size: var(--boxel-font-size-xl);
        --dashboard-greeting-font-weight: 500;
        --dashboard-section-title-font-size: var(--boxel-font-size-lg);
        --dashboard-section-hint-font-size: var(--boxel-font-size-xs);

        /* Breakpoints follow the dashboard's own width, which is less than
           the viewport's when the AI assistant panel is open. */
        container: dashboard / inline-size;
        color: var(--foreground);
        /* A faint dot grid gives the page a surface to sit on. */
        background-image: radial-gradient(
          var(--boxel-light-10) var(--dashboard-grid-dot-size),
          transparent var(--dashboard-grid-dot-size)
        );
        background-size: var(--dashboard-grid-size) var(--dashboard-grid-size);
      }
      /* Frosted band under the top bar: the page blurs out as it scrolls up
         toward the wordmark. Sticky inside the scroller, so it spans the
         scrollport and never covers the scrollbar. Negative margins pull it
         over the gutters without taking up space. The scroller has no top
         padding, since Chrome sticks below it, over the greeting. */
      .frosted-band {
        position: sticky;
        top: 0;
        height: var(--dashboard-band-height);
        margin: 0 calc(-1 * var(--dashboard-gutter))
          calc(-1 * var(--dashboard-band-height))
          calc(-1 * var(--dashboard-gutter-start));
        background-color: color-mix(
          in oklch,
          var(--host-dashboard-background) 55%,
          transparent
        );
        backdrop-filter: blur(1.125rem) saturate(140%);
        mask-image: linear-gradient(to bottom, black 65%, transparent);
        pointer-events: none;
        z-index: 1;
      }
      /* The gutter and tile widths live here, not on .dashboard, so the
         container queries below can change them. */
      .dashboard-scroller {
        --dashboard-gutter: 5rem;
        /* The section rail stands as an icon column in the wordmark's
           column, so the page starts past it. Its labels slide out over the
           page, so they need no room of their own. */
        --dashboard-gutter-start: max(
          var(--dashboard-gutter),
          calc(
            var(--container-button-size) + 2 * var(--operator-mode-spacing) +
              var(--boxel-sp-xl)
          )
        );
        /* Positioned, so a workspace's options menu follows the page's
           scroll: its button sits in an absolutely positioned wrapper, and
           the dropdown then looks for the scroll container among positioned
           ancestors only. */
        position: relative;
        height: 100%;
        overflow: auto;
        /* Tiles scrolled into view by the keyboard land below the frosted band. */
        scroll-padding-top: var(--dashboard-band-height);
        /* The bottom clears the floating AI assistant button. */
        padding: 0 var(--dashboard-gutter)
          max(
            var(--dashboard-gutter),
            calc(
              var(--container-button-size) + var(--operator-mode-spacing) +
                var(--boxel-sp)
            )
          )
          var(--dashboard-gutter-start);
        /* Only the contents fade in; the dark background paints at once, so
           the operator-mode canvas never flashes after sign-in. The transparent
           start lives only in the keyframes, so where the animation doesn't run
           (a snapshot, a renderer without animations) the contents still show. */
        animation: dashboard-fade-in 0.5s ease-in both;
      }
      .dashboard-page {
        display: flex;
        flex-direction: column;
        gap: var(--boxel-sp-4xl);
        max-width: var(--dashboard-page-max-width);
        margin-inline: auto;
        padding-top: var(--dashboard-page-padding-top);
        /* One layer, so the frosted band sits over every tile. */
        isolation: isolate;
      }

      /* Type scale: greeting, then section title, then everything inside a
         section. Nothing inside a section outranks its heading. */
      .page-head {
        /* Get started and the filter share one height. */
        --dashboard-head-control-height: 1.75rem;
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--boxel-sp);
      }
      /* The greeting and its Get started button grow to fill their line,
         which pushes the filter to the right beside them, and leaves the
         filter at the start once it wraps. */
      .greeting-line {
        display: flex;
        flex: 1 1 auto;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--boxel-sp-xl);
        min-width: 0;
      }
      .get-started-button {
        --pretui-button-h: var(--dashboard-head-control-height);
      }
      .get-started-button.is-open {
        --pretui-button-fg: var(--boxel-highlight);
      }
      .greeting {
        min-width: 0;
        margin: 0;
        overflow-wrap: break-word;
        font-size: var(--dashboard-greeting-font-size);
        font-weight: var(--dashboard-greeting-font-weight);
        letter-spacing: -0.02em;
      }
      /* The rail matches the page, and the selected pill is white on black.
         SegmentedControl has no tone arg, so this sets the tokens it reads. */
      .scope-filter {
        /* Both knobs set, so a touch screen keeps this size too. */
        --pretui-seg-h: var(--dashboard-head-control-height);
        --pretui-seg-px: var(--boxel-sp-sm);
        --inset: var(--host-dashboard-background);
        --border: var(--boxel-light-10);
        --border-strong: var(--boxel-light-25);
        --card: var(--boxel-dark);
        --card-foreground: var(--boxel-light);
      }

      .dashboard-section {
        display: flex;
        flex-direction: column;
        gap: var(--boxel-sp-xl);
      }
      .group-icon {
        --icon-color: var(--muted-foreground);
        color: var(--muted-foreground);
        flex-shrink: 0;
        align-self: center;
      }

      /* Groups inside a section are quiet labels; the tiles are the
         headline. */
      .group {
        display: flex;
        flex-direction: column;
        gap: var(--boxel-sp-lg);
      }
      .group[hidden] {
        display: none;
      }
      /* The text, not the icon, sets the head's baseline, which the
         Archived fold's caret lines up with. */
      .group-head {
        display: flex;
        align-items: baseline;
        gap: var(--boxel-sp-xs);
        margin: 0;
        font: inherit;
      }
      /* Added to the Collapsible's own gap, so the caret sits about as far
         from the icon as the icon does from the title. */
      .archived-head {
        margin-inline-start: var(--boxel-sp-4xs);
      }
      .group-title,
      .group-count {
        font-family: var(--boxel-monospace-font-family);
        font-size: var(--boxel-font-size-xs);
        font-weight: 600;
        letter-spacing: 0.16em;
        text-transform: uppercase;
        color: var(--muted-foreground);
      }
      .group-count {
        color: var(--subtle-foreground);
      }
      .group-count::before {
        content: '· ' / '';
      }
      /* Inside the fold, so the space collapses with it. */
      .archived-content {
        padding-top: var(--boxel-sp-lg);
      }
      .group-empty {
        /* A link button in the sentence matches its text. */
        --pretui-size-m: var(--boxel-font-size-sm);
        margin: 0;
        color: var(--muted-foreground);
        font: 400 var(--boxel-font-sm);
      }
      /* As many desks per row as fit at their minimum width, spanning the
         section like the lists below them. */
      .desk-list {
        display: grid;
        grid-template-columns: repeat(
          auto-fill,
          minmax(min(var(--dashboard-desk-min-width), 100%), 1fr)
        );
        gap: var(--dashboard-desk-gap);
        margin: 0;
        padding: var(--boxel-sp-xs) 0;
        list-style: none;
      }
      .your-workspaces {
        display: flex;
        flex-direction: column;
        gap: var(--boxel-sp-xs);
      }
      .recent-list {
        display: grid;
        grid-template-columns: repeat(
          auto-fill,
          minmax(min(var(--dashboard-tile-min-width), 100%), 1fr)
        );
        gap: var(--boxel-sp-lg) var(--boxel-sp);
        margin: 0;
        padding: var(--boxel-sp-xs) 0;
        list-style: none;
      }
      .row-list {
        display: grid;
        grid-template-columns: repeat(
          auto-fill,
          minmax(min(var(--dashboard-row-min-width), 100%), 1fr)
        );
        gap: var(--boxel-sp-sm);
        margin: 0;
        padding: 0;
        list-style: none;
      }
      /* A one-cell grid, so what it holds fills the list's grid cell. */
      .list-item {
        display: grid;
        grid-template-columns: minmax(0, 1fr);
        min-width: 0;
      }
      /* A clipped list fades out over its last row, where the button to show
         the rest sits. The list draws the scrim itself, since a list holds
         only its items. */
      .row-list.is-clipped {
        position: relative;
      }
      .row-list.is-clipped::after {
        content: '';
        position: absolute;
        right: 0;
        bottom: 0;
        left: 0;
        z-index: 2;
        height: var(--dashboard-scrim-height);
        background-image: linear-gradient(
          to bottom,
          transparent,
          var(--host-dashboard-background) 72%
        );
        pointer-events: none;
      }
      .list-toggle {
        --pretui-button-h: var(--dashboard-toggle-height);
        --pretui-button-px: var(--boxel-sp-lg);
        --pretui-button-bg: var(--boxel-700);
        --pretui-button-fg: var(--boxel-light);
        --pretui-size-m: var(--boxel-font-size-sm);
        /* Pret UI's neutral accent hover mixes in --background, which is this
           same shade on the dark dashboard, so the hover is set here. */
        --pretui-btn-accent-hover: var(--boxel-650);
        position: relative;
        z-index: 3;
        align-self: center;
        border-color: var(--boxel-light-25);
        font-weight: 600;
      }
      /* Collapsed, it sits on the scrim over the last row shown. */
      .list-toggle.is-collapsed {
        margin-top: calc(
          -1 * (var(--dashboard-toggle-height) + var(--boxel-sp-sm))
        );
      }

      /* Empty, it stays out of the page's flex gap. */
      .unreachable-status:not(:has(.unreachable-notice)) {
        position: absolute;
      }
      .unreachable-notice {
        display: flex;
        align-items: center;
        gap: var(--boxel-sp-2xs);
        max-width: var(--dashboard-notice-max-width);
        padding: var(--boxel-sp-xs) var(--boxel-sp-sm);
        border-radius: var(--boxel-border-radius);
        background-color: var(--muted);
        color: var(--foreground);
        font: 400 var(--boxel-font-sm);
        letter-spacing: var(--boxel-lsp-xs);
      }
      .unreachable-notice-icon {
        flex-shrink: 0;
      }

      /* The gutter narrows with the dashboard, so a tablet or phone spends
         its width on the tiles. */
      @container dashboard (max-width: 64rem) {
        .dashboard-scroller {
          --dashboard-gutter: 2.5rem;
        }
        /* Tablet and phone: less room between the page's parts. */
        .dashboard-page {
          gap: var(--boxel-sp-2xl);
        }
      }
      @container dashboard (max-width: 48rem) {
        .dashboard-scroller {
          --dashboard-gutter: 1.5rem;
        }
        /* The greeting takes its own line, with Get started, then the
           filter, under it, at opposite ends. Once the filter wraps it
           stays at the start. */
        .page-head {
          justify-content: space-between;
          column-gap: var(--boxel-sp-xl);
        }
        .greeting-line {
          display: contents;
        }
        .greeting {
          flex-basis: 100%;
        }
      }
      @container dashboard (max-width: 40rem) {
        .dashboard-scroller {
          --dashboard-gutter: 1rem;
        }
      }
      /* Compact, where the section rail stays as icons, the page tightens
         too: less room above it, and a smaller, lighter greeting. */
      /* The frosted band shrinks with the page's top, so it never covers the
         greeting. */
      .dashboard.is-compact {
        --dashboard-page-padding-top: calc(
          var(--dashboard-top-bar-clearance) + var(--boxel-sp-xs)
        );
        --dashboard-band-height: var(--dashboard-page-padding-top);
      }
      .is-compact .page-head {
        gap: var(--boxel-sp-xs);
      }
      .is-compact .greeting {
        --dashboard-greeting-font-size: var(--boxel-font-size-lg);
        --dashboard-greeting-font-weight: 400;
      }
      @media (prefers-reduced-motion: reduce) {
        .dashboard-scroller {
          animation-duration: 0.01ms;
        }
      }
    </style>
  </template>
}
