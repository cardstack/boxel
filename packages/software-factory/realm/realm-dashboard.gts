import type { TemplateOnlyComponent } from '@ember/component/template-only';
import { guidFor } from '@ember/object/internals';
import { tracked } from '@glimmer/tracking';

import {
  CardDef,
  Component,
  type CardOrFieldTypeIcon,
  field,
  contains,
  linksTo,
  linksToMany,
  StringField,
} from '@cardstack/base/card-api';
import { CardsGrid } from '@cardstack/base/cards-grid';
import { RealmConfig } from '@cardstack/base/realm-config';
import setBackgroundImage from '@cardstack/base/helpers/set-background-image';

import { eq } from '@cardstack/boxel-ui/helpers';
import { Tabs, tabIdFor } from '@cardstack/pretui/components/tabs';

import LayoutGridPlus from '@cardstack/boxel-icons/layout-grid-plus';
import SquareKanban from '@cardstack/boxel-icons/square-kanban';
import SquareStack from '@cardstack/boxel-icons/square-stack';

import { Overview } from './overview.gts';
import { EmptyState } from './empty-state.gts';
import {
  Issue,
  IssueTracker,
  Project,
  helper_openBlockers,
} from './issue-tracker.gts';
import { bxl, jq } from '@cardstack/bxl';

interface TabEmptyStateSignature {
  Element: HTMLDivElement;
  Args: {
    icon: CardOrFieldTypeIcon;
    title: string;
    // The lede paragraph; the "watch setup progress" hint is shared.
    lede: string;
  };
}

// Shown on a tab before the factory's bootstrap populates it, so the realm
// doesn't open onto a blank panel. Owns the scrollable shell and the spacing
// that keeps the hero aligned with the Overview tab — defined once here so the
// Board and Artifacts tabs can't drift apart.
const TabEmptyState: TemplateOnlyComponent<TabEmptyStateSignature> = <template>
  <div class='tab-empty' ...attributes>
    <EmptyState @icon={{@icon}} @title={{@title}} @badgeLabel='Bootstrapping'>
      <p class='tab-empty-lede'>{{@lede}}</p>
      <p class='tab-empty-hint'>
        Head to the
        <strong>Overview</strong>
        tab to watch setup progress.
      </p>
    </EmptyState>
  </div>
  <style scoped>
    .tab-empty {
      height: 100%;
      overflow-y: auto;
      padding: calc(var(--boxel-sp-lg) * 2) var(--boxel-sp-lg)
        var(--boxel-sp-lg);
    }
    .tab-empty-lede {
      margin: 0;
      font-size: 0.875rem;
      line-height: 1.5;
      color: var(--muted-foreground, var(--boxel-500));
    }
    .tab-empty-hint {
      margin: 0;
      font-size: 0.75rem;
      line-height: 1.5;
      color: var(--card-foreground, var(--boxel-700));
    }
  </style>
</template>;

class RealmDashboardIsolated extends Component<typeof RealmDashboard> {
  @tracked activeTabId = 'overview';

  panelId = `${guidFor(this)}-panel`;

  // The run tabs appear once the run's cards exist. A dashboard that doesn't
  // link them has the other three tabs.
  get tabs() {
    let { runLog, runTelemetry } = this.args.model;
    return [
      { label: 'Overview', value: 'overview' },
      { label: 'Board', value: 'board' },
      ...(runLog ? [{ label: 'Run Log', value: 'run-log' }] : []),
      ...(runTelemetry ? [{ label: 'Telemetry', value: 'telemetry' }] : []),
      { label: 'Artifacts', value: 'artifacts' },
    ];
  }

  // On these tabs the run card scrolls, so it takes the panel's tab stop.
  get panelIsTabStop(): boolean {
    return !['run-log', 'telemetry'].includes(this.activeTabId);
  }

  setActiveTab = (tabId: string): void => {
    this.activeTabId = tabId;
  };

  <template>
    <div class='factory-index'>
      <header class='factory-index-header'>
        <div class='factory-index-title-group'>
          {{#if @model.cardThumbnailURL}}
            <div
              class='factory-index-header-logo'
              style={{setBackgroundImage @model.cardThumbnailURL}}
            />
          {{/if}}
          <h1
            class='factory-index-title'
            data-test-dashboard-title
          >{{@model.cardTitle}}</h1>
        </div>
        <Tabs
          class='factory-index-tabs'
          @options={{this.tabs}}
          @value={{this.activeTabId}}
          @onValueChange={{this.setActiveTab}}
          @label='Realm dashboard'
          @panelId={{this.panelId}}
          @overflow='scroll'
        />
      </header>
      <div
        class='tab-panel'
        role='tabpanel'
        id={{this.panelId}}
        aria-labelledby={{tabIdFor this.panelId this.activeTabId}}
        tabindex={{if this.panelIsTabStop '0'}}
        data-test-dashboard-panel
      >
        {{#if (eq this.activeTabId 'overview')}}
          <Overview
            @model={{@model}}
            @fields={{@fields}}
            @context={{@context}}
          />
        {{else if (eq this.activeTabId 'board')}}
          <div class='content-panel board-panel'>
            {{#if @model.board}}
              <@fields.board @format='isolated' @displayContainer={{false}} />
            {{else}}
              <TabEmptyState
                @icon={{SquareKanban}}
                @title='No board yet'
                @lede='The factory sets up an issue tracker while it bootstraps this realm. Once that runs, the kanban board lands here — your backlog laid out across To Do, In Progress, Blocked, and Done, with every issue draggable between columns.'
                data-test-board-empty
              />
            {{/if}}
          </div>
        {{else if (eq this.activeTabId 'run-log')}}
          <div class='content-panel'>
            <@fields.runLog
              class='run-card'
              role='region'
              aria-label='Run Log'
              tabindex='0'
              @format='isolated'
              @displayContainer={{false}}
              data-test-dashboard-run-card
            />
          </div>
        {{else if (eq this.activeTabId 'telemetry')}}
          <div class='content-panel'>
            <@fields.runTelemetry
              class='run-card'
              role='region'
              aria-label='Telemetry'
              tabindex='0'
              @format='isolated'
              @displayContainer={{false}}
              data-test-dashboard-run-card
            />
          </div>
        {{else}}
          <div class='content-panel catalog-panel'>
            {{#if @model.cardsGrid}}
              <@fields.cardsGrid
                @format='isolated'
                @displayContainer={{false}}
              />
            {{else}}
              <TabEmptyState
                @icon={{SquareStack}}
                @title='No artifacts yet'
                @lede='As the factory implements each issue, the cards it produces land here — card definitions, instances, and other realm artifacts browsable in one place.'
                data-test-artifacts-empty
              />
            {{/if}}
          </div>
        {{/if}}
      </div>
    </div>
    <style scoped>
      .factory-index {
        height: 100%;
        overflow-y: auto;
        display: flex;
        flex-direction: column;
        background: var(--background, var(--boxel-light));
        color: var(--foreground, var(--boxel-dark));
      }
      .factory-index-header {
        padding-top: var(--boxel-sp-3xs);
        padding-inline: var(--boxel-sp-lg);
        background-color: var(--muted);
        color: var(--foreground);
        border-bottom: 1px solid var(--border);
      }
      .factory-index-title-group {
        display: flex;
        align-items: center;
        gap: var(--boxel-sp-xs);
        padding-block: var(--boxel-sp-xs);
      }
      .factory-index-title {
        font-size: var(--boxel-font-size);
        font-weight: 900;
        letter-spacing: var(--boxel-lsp-xl);
        text-transform: uppercase;
      }
      /* the header's own bottom border is the rail, full width */
      .factory-index-tabs {
        --border: transparent;
      }
      .factory-index-header-logo {
        background-position: center;
        background-repeat: no-repeat;
        background-size: contain;
        width: var(--boxel-icon-med);
        height: var(--boxel-icon-med);
        aspect-ratio: 1;
      }
      .tab-panel {
        position: relative;
        flex: 1;
        min-height: 0;
        overflow: hidden;
      }
      /* drawn over the panel, whose layout would cover its own outline; inset,
         so the card's edge doesn't clip it */
      .tab-panel:focus-visible,
      .run-card:focus-visible {
        outline: none;
      }
      .tab-panel:focus-visible::after,
      .tab-panel:has(.run-card:focus-visible)::after {
        content: '';
        position: absolute;
        inset: 0;
        z-index: 1;
        outline: 2px solid var(--ring);
        outline-offset: -2px;
        pointer-events: none;
      }
      .content-panel {
        height: 100%;
        overflow: hidden;
      }
      /* these cards don't scroll themselves, and their container clips */
      .run-card {
        overflow: auto;
      }
      .content-panel > :deep(.boxel-card-container.isolated-format) {
        border-radius: 0;
      }
    </style>
  </template>
}

// Index page for the new realm created for a factory run
export class RealmDashboard extends CardDef {
  static icon = LayoutGridPlus;
  static displayName = 'Overview';
  static prefersWideFormat = true;

  @field realmConfig = linksTo(() => RealmConfig, { ownRealm: true });
  @field cardTitle = contains(StringField, {
    computeVia: bxl(
      jq`if js_truthy(js_trim(.cardInfo.name)) then .cardInfo.name else .realmConfig.cardInfo.name // "Unnamed Workspace" end`,
    ),
  });
  @field cardsGrid = linksTo(() => CardsGrid);
  @field board = linksTo(() => IssueTracker);
  // RunLog and RunTelemetry are defined in modules the factory writes into the
  // realm it runs in, so there is no type here to link to.
  @field runLog = linksTo(() => CardDef);
  @field runTelemetry = linksTo(() => CardDef);

  // The board's project, surfaced as a direct computed link so the Overview can
  // render it as a clickable card atom via `<@fields.project>`. The nested
  // `<@fields.board.project>` path can't render it — a `linksTo` two hops down
  // isn't carried into the field graph — but reading it here (through the model)
  // loads the instance onto this card's own field.
  @field project = linksTo(() => Project, {
    computeVia: bxl(jq`.board.project`),
  });

  // Filtered/sorted projections of the board's issues, materialized as computed
  // links so the Overview widgets can render them through `<@fields>`. Reading
  // the instances here (via the model) loads them, which the nested
  // `<@fields.board.project.issues>` path can't do on its own.
  @field blockedIssues = linksToMany(() => Issue, {
    computeVia: bxl.with({ helper_openBlockers })(
      jq`(if .board.project.issues == null then [] else .board.project.issues end) as $issues | [$issues[] as $issue | if (($issue.status == "blocked") or (($issue.status != "done") and js_lt(0; js_length(helper_openBlockers($issue))))) then $issue else empty end]`,
    ),
  });

  @field recentIssues = linksToMany(() => Issue, {
    computeVia: bxl(
      jq`(if .board.project.issues == null then [] else .board.project.issues end) as $issues | js_slice(((js_spread($issues)) as $list | js_sort($list; [$list[] as $a | [if js_truthy($a.updatedAt) then js_get_time(js_date($a.updatedAt)) else 0 end]]; "b - a")); 0; 8)`,
    ),
  });

  static isolated = RealmDashboardIsolated;
}
