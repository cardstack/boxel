// Pretui — Tabs usage page.
import GlimmerComponent from '@glimmer/component';
import { tracked } from '@glimmer/tracking';
import { uniqueId } from '@ember/helper';
import { FreestyleUsage } from './freestyle-usage';
import { Tabs, tabIdFor } from './tabs';

// ── Tabs ← tabbed-header/usage.gts ───────────────────────────────────────

const TAB_OPTIONS = [
  { value: 'dashboard', label: 'Dashboard' },
  { value: 'requirements', label: 'Requirements' },
  { value: 'your-apps', label: 'Your Apps' },
  { value: 'sample-apps', label: 'Sample Apps' },
  { value: 'favorites', label: 'Favorites' },
];
const OVERFLOW_OPTIONS = ['scroll', 'none'];
const TAB_IDS = [
  'dashboard',
  'requirements',
  'your-apps',
  'sample-apps',
  'favorites',
];
const PANEL_OPTIONS = [
  { value: 'overview', label: 'Overview' },
  { value: 'activity', label: 'Activity' },
  { value: 'settings', label: 'Settings' },
];
const PANEL_TITLE = 'Tabs in a header, with a panel you render';
const PANEL_USAGE = `<header>
  <h3>Project</h3>
  <Tabs @options={{this.options}} @value={{this.active}}
    @onValueChange={{this.select}} @panelId={{this.panelId}}
    @label='Project' @overflow='scroll' />
</header>
<section role='tabpanel' id={{this.panelId}}
  aria-labelledby={{tabIdFor this.panelId this.active}} tabindex='0'>
  …
</section>`;

// Dropped knobs: headerTitle / headerIcon / sideContent (Tabs has no title
// row — pair with Toolbar for that); headerBackgroundColor (color comes from
// theme tokens); the boxel-header-title-* CSS-variable knobs (CSS knob layer
// not yet ported).
export class TabsUsage extends GlimmerComponent {
  @tracked defaultValue = 'dashboard';
  setDefault = (v: string) => (this.defaultValue = v);
  @tracked label = 'Sections';
  setLabel = (v: string) => (this.label = v);
  @tracked overflow = 'scroll';
  setOverflow = (v: string) => (this.overflow = v);
  get overflowArg(): 'scroll' | undefined {
    return this.overflow === 'scroll' ? 'scroll' : undefined;
  }
  @tracked active = 'overview';
  select = (v: string) => (this.active = v);
  get usage() {
    let overflow = this.overflowArg ? ` @overflow='${this.overflowArg}'` : '';
    return `<Tabs @options={{this.options}} @defaultValue='${this.defaultValue}' @label='${this.label}'${overflow}>
  <:default as |active|>…</:default>
</Tabs>`;
  }
  <template>
    <FreestyleUsage
      @name='Tabs'
      @description='Header row with horizontally arranged tab buttons that switch between sections — pair with content panels below for the standard tabs pattern. Pretui Tabs renders just the tab bar plus its yielded panel; pair with Toolbar when you need a title row. The accent underline composes motion-core’s SlidingHighlight (underline cut) — the same indicator SegmentedControl wears, so it travels along the rail rather than reappearing under the new tab, and parks instantly under reduced motion.'
      @source={{this.usage}}
    >
      <:example>
        <div class='tabs-host'>
          <Tabs
            @options={{TAB_OPTIONS}}
            @defaultValue={{this.defaultValue}}
            @label={{this.label}}
            @overflow={{this.overflowArg}}
          >
            <:default as |active|>
              <p class='tabs-note'>Active section: <b>{{active}}</b></p>
            </:default>
          </Tabs>
        </div>
      </:example>
      <:api as |Args|>
        <Args.Object
          @name='options'
          @description='Tabs for navigation. Each entry is { value, label } — plain data replaces the { displayName, tabId } entries.'
          @value={{TAB_OPTIONS}}
        />
        <Args.String
          @name='defaultValue'
          @description='Initial active tab value — Tabs owns its state after first render; click the tabs in the example live.'
          @value={{this.defaultValue}}
          @options={{TAB_IDS}}
          @onInput={{this.setDefault}}
        />
        <Args.String
          @name='value'
          @description='Controlled active tab value; when set, Tabs defers to it entirely and reports picks via onValueChange.'
          @hideControls={{true}}
        />
        <Args.String
          @name='label'
          @description='Accessible name for the tab list (aria-label on the tablist).'
          @value={{this.label}}
          @onInput={{this.setLabel}}
        />
        <Args.String
          @name='overflow'
          @description="'scroll' lets an overflowing list scroll sideways, keeping the selected tab in view; unset, tabs shrink to fit."
          @value={{this.overflow}}
          @options={{OVERFLOW_OPTIONS}}
          @onInput={{this.setOverflow}}
        />
        <Args.String
          @name='panelId'
          @description='Id of a tab panel you render elsewhere on the page; every tab points aria-controls at it. Label that panel from the active tab with the exported tabIdFor(panelId, value). With a block, it names the panel Tabs renders.'
          @hideControls={{true}}
        />
        <Args.Action
          @name='onValueChange'
          @description='Action to be called when a tab is clicked; receives the picked value.'
          @hideControls={{true}}
        />
        <Args.Yield
          @description='Tab panel content rendered below the rail; yields the active value.'
          @hideControls={{true}}
        />
      </:api>
    </FreestyleUsage>
    {{! FreestyleUsage leaves @name to the page header, so the second
        example's title is ours to render }}
    <h2 class='tabs-usage-title'>{{PANEL_TITLE}}</h2>
    <FreestyleUsage
      @name={{PANEL_TITLE}}
      @description='The tabs sit in a header and switch a content area rendered elsewhere. @panelId points every tab’s aria-controls at that area, and tabIdFor labels it from the active tab, so a screen reader announces which tab it belongs to. Give the panel an id unique on the page, and keep it next after the tab list in focus order.'
      @source={{PANEL_USAGE}}
    >
      <:example>
        {{! the viewport's grid and breakpoint modes render the example more
            than once, so each copy needs its own panel id }}
        {{#let (uniqueId) as |panelId|}}
          <div class='tabs-host'>
            <header class='tabs-header'>
              <h3 class='tabs-title'>Project</h3>
              <Tabs
                @options={{PANEL_OPTIONS}}
                @value={{this.active}}
                @onValueChange={{this.select}}
                @panelId={{panelId}}
                @label='Project'
                @overflow='scroll'
              />
            </header>
            <section
              role='tabpanel'
              id={{panelId}}
              aria-labelledby={{tabIdFor panelId this.active}}
              tabindex='0'
              class='tabs-panel'
            >
              <p class='tabs-note'>Showing
                <b>{{this.active}}</b>, rendered outside Tabs.</p>
            </section>
          </div>
        {{/let}}
      </:example>
    </FreestyleUsage>
    <style scoped>
      .tabs-host {
        width: 100%;
        max-width: 460px;
      }
      .tabs-note {
        margin: 0;
        font-size: var(--text-ui-md, 12.5px);
        color: var(--muted-foreground);
      }
      .tabs-usage-title {
        margin: var(--boxel-sp-xl) 0 var(--boxel-sp-xs);
        font-family: var(--boxel-section-heading-font-family);
        font-size: var(--boxel-section-heading-font-size);
        font-weight: var(--boxel-section-heading-font-weight);
        line-height: var(--boxel-section-heading-line-height);
        letter-spacing: var(--boxel-section-heading-letter-spacing);
        color: var(--foreground);
      }
      .tabs-header {
        display: flex;
        flex-direction: column;
        gap: var(--boxel-sp-xs);
      }
      .tabs-title {
        margin: 0;
        font-size: var(--boxel-font-size-sm);
        font-weight: 600;
        color: var(--foreground);
      }
      .tabs-panel {
        margin-top: var(--boxel-sp);
        padding: var(--boxel-sp);
        border: 1px solid var(--border);
        border-radius: var(--boxel-border-radius);
      }
      .tabs-note b {
        color: var(--foreground);
        font-weight: 600;
      }
    </style>
  </template>
}

export const DEMOS_TABS: Record<string, unknown> = {
  Tabs: TabsUsage,
};
