// Pretui — MenuPanel: one rendered menu level, shared by Menu and Menubar.
import Component from '@glimmer/component';
import { guidFor } from '@ember/object/internals';
import { modifier } from 'ember-modifier';
import { anchorTo } from '../internal/overlay';
import { inTopLayer } from '../internal/top-layer';
import { focusWhen, rovingTabindex, safeEdgeFor } from '../focus';
import type { PopupPlacement } from '../internal/overlay';
import type { SafeEdge } from '../focus';
import type { MenuRow, Slot, MenuLevel } from '../internal/menu';

export interface MenuPanelSignature {
  Args: {
    /** the level to draw */
    level: MenuLevel;
    /** the element the panel is positioned against */
    anchor?: HTMLElement;
    placement: PopupPlacement;
    /** gap between anchor and panel, in px */
    distance: number;
    /** key of the row holding the composite's single tab stop */
    rovingKey?: string;
    /** true while the keyboard or a hover is driving — the tab-stop row takes
     * REAL focus, and `focusWhen` runs again on each redraw while it's set */
    navigating: boolean;
    /** keys of rows whose submenu is open, for `aria-expanded` */
    openKeys: string[];
    /** row element registry — called with the element on install and with
     * `undefined` on teardown. The caller stores these in a plain (untracked)
     * Map: a tracked write from inside a modifier body is a backtracking
     * re-render. */
    onItemElement?: (key: string, el: HTMLElement | undefined) => void;
    /** the row element this panel hangs off, for the safe-triangle edge */
    parentItem?: HTMLElement;
    /** receives the panel's near edge on placement and on resize */
    onEdge?: (edge: SafeEdge | undefined) => void;
    /** runs when the browser hides the panel because a list moved it; the
     * owner closes the menu */
    onHidden: () => void;
    /** draws the `footer` block below the rows */
    hasFooter?: boolean;
  };
  Blocks: {
    /** read-only text under the rows, such as when the subject last changed */
    footer: [];
  };
  Element: HTMLElement;
}

/**
 * One rendered menu level: the panel markup and its whole stylesheet, shared
 * by `Menu` and `Menubar`.
 *
 * It is deliberately dumb — no state, no keyboard, no open/close. Every
 * decision (which row is the tab stop, which submenus are open, where focus
 * goes next) belongs to the composite that owns the panel, because that is
 * the ONLY thing the two patterns disagree about. Sharing the markup means
 * the four item kinds, the ellipsis, the drawn checkmark and the mixed-state
 * dash cannot drift apart between a dropdown and an application menu bar.
 */
export class MenuPanel extends Component<MenuPanelSignature> {
  footerId = `${guidFor(this)}-footer`;
  isSeparatorSlot = (slot: Slot): boolean => slot.type === 'separator';
  isRoving = (row: MenuRow): boolean => row.key === this.args.rovingKey;
  isFocusTarget = (row: MenuRow): boolean =>
    this.args.navigating && row.key === this.args.rovingKey;
  isActive = (row: MenuRow): boolean => row.key === this.args.rovingKey;
  isExpanded = (row: MenuRow): string | undefined =>
    row.hasSubmenu
      ? this.args.openKeys.includes(row.key)
        ? 'true'
        : 'false'
      : undefined;

  /** Hides the footer while its block renders nothing but whitespace, so an
   * empty one draws no rule or padding. The block can change while the menu
   * is open, so its contents are watched. */
  hideWhenBlank = modifier((el: HTMLElement) => {
    let update = () => {
      el.hidden = !el.firstElementChild && !el.textContent?.trim();
    };
    let observer = new MutationObserver(update);
    observer.observe(el, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    update();
    return () => observer.disconnect();
  });

  captureItem = modifier((el: HTMLElement, [key]: [string]) => {
    this.args.onItemElement?.(key, el);
    return () => this.args.onItemElement?.(key, undefined);
  });

  /** Reports the panel's near edge for the safe triangle. Measured when the
   * panel opens and on resize — never per pointer event. */
  registerEdge = modifier(
    (el: HTMLElement, [parentItem]: [HTMLElement | undefined]) => {
      if (!parentItem || !this.args.onEdge) {
        return undefined;
      }
      let update = () => {
        let panel = el.getBoundingClientRect();
        let anchor = parentItem.getBoundingClientRect();
        this.args.onEdge?.(
          safeEdgeFor(panel, panel.left >= anchor.right - 4 ? 'right' : 'left'),
        );
      };
      update();
      window.addEventListener('resize', update);
      return () => {
        window.removeEventListener('resize', update);
        this.args.onEdge?.(undefined);
      };
    },
  );

  <template>
    <menu
      class='pretui-menu'
      data-menu-panel
      role='menu'
      aria-label={{@level.label}}
      aria-describedby={{if @hasFooter this.footerId}}
      data-depth={{@level.depth}}
      {{inTopLayer @onHidden}}
      {{anchorTo @anchor @placement @distance false}}
      {{this.registerEdge @parentItem}}
      data-test-pretui-menu-panel={{@level.depth}}
      ...attributes
    >
      {{#each @level.slots key='key' as |slot|}}
        {{#if (this.isSeparatorSlot slot)}}
          <li class='pretui-menusep' role='separator'></li>
        {{else}}
          {{!-- one item markup for all four kinds. A labelled section becomes
                role='group'; a plain run wraps in a presentational one, which
                ARIA skips — so menu still sees menuitem children either way,
                and no kind gets a second markup that could drift. --}}
          <li
            class='pretui-menugroup'
            role='none'
            data-labelled={{if slot.label 'true'}}
          >
            {{#if slot.label}}
              <span
                class='pretui-menugroup-label'
                id={{slot.labelId}}
              >{{slot.label}}</span>
            {{/if}}
            <menu role={{slot.role}} aria-labelledby={{slot.labelId}}>
              {{#each slot.rows key='key' as |row|}}
                <li
                  class='pretui-menuitem'
                  role={{row.role}}
                  data-menu-key={{row.key}}
                  data-active={{if (this.isActive row) 'true'}}
                  data-destructive={{if row.destructive 'true'}}
                  data-default={{if row.isDefault 'true'}}
                  data-check={{row.check}}
                  aria-disabled={{if row.disabled 'true'}}
                  aria-checked={{row.checked}}
                  aria-haspopup={{row.haspopup}}
                  aria-expanded={{this.isExpanded row}}
                  aria-keyshortcuts={{row.keyshortcuts}}
                  aria-labelledby={{row.labelId}}
                  aria-describedby={{row.describedBy}}
                  {{rovingTabindex (this.isRoving row)}}
                  {{focusWhen
                    (this.isFocusTarget row)
                    revealIn='[data-menu-panel]'
                  }}
                  {{this.captureItem row.key}}
                  data-test-pretui-menu-item={{row.label}}
                >
                  {{#if @level.hasIcons}}
                    <span
                      class='pretui-menuicon'
                      aria-hidden='true'
                      data-test-pretui-menu-icon
                    >
                      {{#if row.icon}}
                        <row.icon width='1rem' height='1rem' />
                      {{else if row.iconURL}}
                        <img
                          class='pretui-menuimage'
                          src={{row.iconURL}}
                          alt=''
                        />
                      {{/if}}
                    </span>
                  {{/if}}
                  <div class='pretui-menubody'>
                    <div class='pretui-menuline'>
                      <span
                        class='pretui-menulabel'
                        id={{row.labelId}}
                        data-test-pretui-menu-label
                      >{{row.label}}</span>
                      {{#if row.meta}}
                        <span
                          class='pretui-menumeta'
                          id={{row.metaId}}
                          dir='auto'
                        >{{row.meta}}</span>
                      {{/if}}
                      {{#if row.shortcut}}
                        <span
                          class='pretui-menukbd'
                          aria-hidden='true'
                        >{{row.shortcut}}</span>
                      {{/if}}
                    </div>
                    {{#if row.descriptionComponent}}
                      <div class='pretui-menudesc' id={{row.descriptionId}}>
                        <row.descriptionComponent />
                      </div>
                    {{else if row.description}}
                      <div
                        class='pretui-menudesc'
                        id={{row.descriptionId}}
                      >{{row.description}}</div>
                    {{/if}}
                  </div>
                  {{#if row.hasSubmenu}}
                    <span class='pretui-menuchevron' aria-hidden='true'></span>
                  {{else if @level.hasChecks}}
                    <span
                      class='pretui-menucheck'
                      aria-hidden='true'
                      data-test-pretui-menu-check
                    ></span>
                  {{/if}}
                </li>
              {{/each}}
            </menu>
          </li>
        {{/if}}
      {{/each}}
      {{#if @hasFooter}}
        {{! Not a row: the panel's description, which a screen reader reads
            as the menu opens, since arrow keys never reach it. }}
        <li
          class='pretui-menufooter'
          role='none'
          id={{this.footerId}}
          {{this.hideWhenBlank}}
          data-test-pretui-menu-footer
        >{{yield to='footer'}}</li>
      {{/if}}
    </menu>

    <style scoped>
      @layer PretComponent {
        .pretui-menu {
          /* inTopLayer shows it in the top layer as a manual popover, above
             every stacking context, so it takes no z-index; anchorTo writes
             top and left, measured on open only — never during prerender.
             These replace the popover's browser styles. */
          position: fixed;
          inset: 0 auto auto 0;
          border: 0;
          margin: 0;
          padding: var(--pretui-menu-padding, 5px);
          list-style: none;
          min-width: var(--pretui-menu-min-width, 200px);
          max-width: var(--pretui-menu-max-width, 320px);
          max-height: min(60vh, 520px);
          overflow-y: auto;
          overscroll-behavior: contain;
          background: var(--popover);
          color: var(--popover-foreground);
          border-radius: var(--radius-surface, 10px);
          box-shadow: var(
            --pretui-shadow-overlay,
            0 0 0 1px var(--border),
            0 8px 28px rgb(0 0 0 / 0.16)
          );
          font-family: var(--font-sans);
          font-size: var(--text-ui-md, 12.5px);
          /* the panel stays inside its caller in the DOM, so a caller's
             nowrap would reach the rows and stop them wrapping */
          white-space: normal;
          opacity: 1;
          transform: none;
          transition:
            opacity 120ms cubic-bezier(0.23, 1, 0.32, 1),
            transform 120ms cubic-bezier(0.23, 1, 0.32, 1);
        }
        @starting-style {
          .pretui-menu {
            opacity: 0;
            transform: translateY(-3px) scale(0.985);
          }
        }
        .pretui-menu menu {
          margin: 0;
          padding: 0;
          list-style: none;
        }
        .pretui-menugroup {
          display: block;
        }
        .pretui-menufooter {
          display: block;
          margin-block-start: var(--boxel-sp-3xs);
          padding-block: var(--boxel-sp-2xs) var(--boxel-sp-4xs);
          padding-inline: var(--boxel-sp-2xs);
          border-block-start: 1px solid var(--border);
          font-size: var(--boxel-font-size-2xs);
        }
        .pretui-menufooter[hidden] {
          display: none;
        }
        .pretui-menugroup[data-labelled='true'] {
          padding-block-start: 3px;
        }
        .pretui-menugroup-label {
          display: block;
          padding-block: 3px;
          padding-inline: var(--boxel-sp-2xs);
          font-size: var(--text-ui-xs, 11px);
          font-weight: 600;
          letter-spacing: var(--track-eyebrow, 0.06em);
          text-transform: uppercase;
          color: var(--muted-foreground);
        }
        .pretui-menuitem {
          position: relative;
          display: grid;
          grid-template-columns:
            [icon] auto [body] minmax(0, 1fr)
            [end] auto;
          /* centered as one block, with every column on the label's line, so
             an icon or a mark stays by the label when there is a second line */
          align-content: center;
          align-items: start;
          min-height: var(--pretui-menu-item-height, 28px);
          padding-block: 3px;
          padding-inline: var(--boxel-sp-2xs);
          border-radius: var(--radius-control, 6px);
          color: inherit;
          cursor: default;
          user-select: none;
          scroll-margin: 6px;
        }
        .pretui-menuitem:has(.pretui-menudesc) {
          padding-block: var(--boxel-sp-3xs);
        }
        .pretui-menuitem[data-default='true'] .pretui-menulabel {
          font-weight: 600;
        }
        .pretui-menuitem[data-destructive='true'] {
          color: var(--destructive-ink);
        }
        .pretui-menuitem[aria-disabled='true'] {
          /* dimmed, still focusable, still announced — HIG's "dim, don't
             remove", which the `disabled` attribute cannot express */
          opacity: 0.42;
        }
        .pretui-menuitem[data-active='true']:not([aria-disabled='true']) {
          background: var(--hover, var(--boxel-100));
        }
        .pretui-menuitem[data-active='true'][data-destructive='true'] {
          background: color-mix(
            in oklch,
            var(--destructive) 12%,
            var(--popover)
          );
        }
        .pretui-menuitem:focus-visible {
          outline: 2px solid var(--ring);
          outline-offset: -2px;
        }
        .pretui-menuicon {
          /* boxel-ui's icons paint with --icon-color, the rest with
             currentColor */
          --icon-color: currentColor;
          grid-column: icon;
          display: flex;
          align-items: center;
          justify-content: center;
          inline-size: 1rem;
          block-size: 1lh;
          margin-inline-end: var(--boxel-sp-2xs);
        }
        .pretui-menuimage {
          inline-size: 1rem;
          block-size: 1rem;
          object-fit: contain;
          border-radius: var(--boxel-border-radius-xs);
        }
        .pretui-menubody {
          grid-column: body;
          min-width: 0;
        }
        .pretui-menuline {
          display: flex;
          align-items: baseline;
          gap: var(--boxel-sp-xs);
        }
        .pretui-menulabel {
          flex: 1;
          min-width: 0;
          overflow-wrap: break-word;
        }
        .pretui-menumeta {
          flex: none;
          max-inline-size: 50%;
          overflow-wrap: break-word;
          font-size: var(--boxel-font-size-2xs);
          color: var(--muted-foreground);
        }
        .pretui-menudesc {
          font-size: var(--boxel-font-size-2xs);
          color: var(--muted-foreground);
          overflow-wrap: break-word;
        }
        .pretui-menukbd {
          flex: none;
          font-family: var(--font-mono);
          font-size: var(--text-ui-xs, 11px);
          font-variant-numeric: tabular-nums;
          color: var(--muted-foreground);
          white-space: nowrap;
        }
        .pretui-menuitem[data-active='true'] .pretui-menukbd {
          color: inherit;
        }
        .pretui-menuitem[data-active='true']
          :is(.pretui-menumeta, .pretui-menudesc) {
          color: var(--popover-foreground);
        }

        /* The checkmark is drawn, not typed: a glyph inherits whatever the
           reader's emoji font does to it and ignores currentColor. */
        .pretui-menucheck {
          position: relative;
          grid-column: end;
          --_mark-size: 15px;
          width: var(--_mark-size);
          height: var(--_mark-size);
          margin-block-start: calc((1lh - var(--_mark-size)) / 2);
          margin-inline-start: var(--boxel-sp-xs);
        }
        .pretui-menuitem[data-check='on'] .pretui-menucheck::after {
          content: '';
          position: absolute;
          inset-block-start: 2px;
          inset-inline-start: 4px;
          width: 5px;
          height: 9px;
          border: solid currentColor;
          border-width: 0 1.75px 1.75px 0;
          transform: rotate(43deg);
        }
        .pretui-menuitem[data-check='mixed'] .pretui-menucheck::after {
          /* the partial state a multi-selection produces — a dash, with
             aria-checked='mixed' carrying it to assistive tech */
          content: '';
          position: absolute;
          inset-block-start: 6px;
          inset-inline-start: 2px;
          width: 9px;
          height: 1.75px;
          background: currentColor;
          border-radius: 1px;
        }
        .pretui-menuchevron {
          position: relative;
          grid-column: end;
          --_mark-size: 10px;
          width: var(--_mark-size);
          height: var(--_mark-size);
          margin-block-start: calc((1lh - var(--_mark-size)) / 2);
          margin-inline-start: var(--boxel-sp-xs);
        }
        .pretui-menuchevron::after {
          content: '';
          position: absolute;
          inset-block-start: 2px;
          inset-inline-start: 2px;
          width: 5px;
          height: 5px;
          border: solid currentColor;
          border-width: 1.5px 1.5px 0 0;
          transform: rotate(45deg);
          opacity: 0.75;
        }
        .pretui-menusep {
          height: 1px;
          margin-block: 4px;
          margin-inline: 6px;
          background: var(--border);
        }

        /* Touch: a 28px row is a miss target on a finger. */
        @media (any-pointer: coarse) {
          .pretui-menuitem {
            min-height: 44px;
          }
        }
        /* Reduced motion lands on the end state: with no transition the
           @starting-style values are never interpolated toward. */
        @media (prefers-reduced-motion: reduce) {
          .pretui-menu {
            transition: none;
          }
        }
      }
    </style>
  </template>
}
