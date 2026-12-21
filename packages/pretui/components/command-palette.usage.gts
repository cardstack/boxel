// Pretui — CommandPalette usage page.
import { tracked } from '@glimmer/tracking';
import { on } from '@ember/modifier';
import { FreestyleUsage } from './freestyle-usage';
import { Button } from './button';
import { CommandPalette } from './command-palette';
import { IconButton } from './icon-button';
import { LayoutControl } from './layout-control';
import type { LayoutControlChoice, LayoutControlForm } from './layout-control';
import { Kbd } from './kbd';
import { MenuState } from '../demo-menu';
import CartIcon from '@cardstack/boxel-icons/shopping-cart';

// rem; one form each, so the row only sizes its controls
const SEARCH_FORMS: LayoutControlForm[] = [{ name: 'field', minWidth: 9 }];
// the account and cart controls give way to ⋯ when the row runs out of room;
// the search trigger has one form, so it stays pinned
const ACCOUNT_FORMS: LayoutControlForm[] = [
  { name: 'label', minWidth: 7 },
  { name: 'menu', minWidth: 0 },
];
const CART_FORMS: LayoutControlForm[] = [
  { name: 'icon', minWidth: 2.5 },
  { name: 'menu', minWidth: 0 },
];
const ACCOUNT_ITEMS: LayoutControlChoice[] = [
  { label: 'My account', value: 'account' },
];
const CART_ITEMS: LayoutControlChoice[] = [{ label: 'Cart', value: 'cart' }];

const SOURCE =
  '<CommandPalette @items={{this.items}} @open={{this.paletteOpen}} @onOpen={{this.openPalette}} @onClose={{this.closePalette}} @hotkey="Mod+K" />';

// ── CommandPalette ───────────────────────────────────────────────────────
class CommandPaletteUsage extends MenuState {
  @tracked signsOpen = false;
  openSigns = () => (this.signsOpen = true);
  closeSigns = () => (this.signsOpen = false);

  <template>
    <FreestyleUsage
      @name='CommandPalette'
      @source={{SOURCE}}
      @description='The same MenuNode tree Menu renders in place, seen flattened and filtered. Typing searches every command beneath the current scope — including the ones nested inside submenus, with their path shown — and the matched characters are highlighted by a dependency-free fuzzy matcher that prefers word-boundary initials, so "cs" finds Copy lot link before it finds an "s" in the middle of a word. Descending into a submenu pushes a breadcrumb scope (kbar’s model) so nesting survives the flattening; Backspace or ← on an empty query pops back out, and Esc leaves one scope at a time before closing. Checkmark state travels with the node, so a toggle is a toggle in both surfaces. It is a combobox, not a menu: the input keeps focus and aria-activedescendant points at the active row, which is the pattern assistive tech actually handles for a filtered list.'
    >
      <:example>
        <div class='pal-row'>
          <Button
            @tone='neutral'
            @appearance='outlined'
            {{on 'click' this.openPalette}}
          >Open palette
            <Kbd @value='Mod+K' @platform={{this.platformValue}} /></Button>
          <span class='menu-log'>last action:
            <strong>{{this.log}}</strong></span>
        </div>
        <CommandPalette
          @items={{this.items}}
          @open={{this.paletteOpen}}
          @onOpen={{this.openPalette}}
          @onClose={{this.closePalette}}
          @platform={{this.platformValue}}
          @label='Sourcing desk commands'
          @placeholder='Search lot commands…'
        />
        <LayoutControl
          class='pal-bar'
          @label='Shop'
          @controlHeight='2.5rem'
          as |lc|
        >
          <lc.Slot @id='search' @forms={{SEARCH_FORMS}} @pinned={{true}}>
            <CommandPalette
              @items={{this.items}}
              @open={{this.signsOpen}}
              @onOpen={{this.openSigns}}
              @onClose={{this.closeSigns}}
              @platform={{this.platformValue}}
              @label='Search signs'
              @placeholder='Search signs…'
              @triggerLabel='Search signs…'
              @hotkey='Mod+Shift+K'
              @resultNoun='sign'
              @match='words'
            />
          </lc.Slot>
          <lc.Slot
            @id='account'
            @forms={{ACCOUNT_FORMS}}
            @label='Account'
            @menuItems={{ACCOUNT_ITEMS}}
          >
            <Button @tone='neutral' @appearance='outlined'>My account</Button>
          </lc.Slot>
          <lc.Slot
            @id='cart'
            @forms={{CART_FORMS}}
            @label='Cart'
            @menuItems={{CART_ITEMS}}
          >
            <IconButton @label='Cart' @icon={{CartIcon}} />
          </lc.Slot>
        </LayoutControl>
        <p class='menu-hint'>The second palette uses
          <code>@triggerLabel</code>
          for a field-look trigger, which takes the 2.5rem height the row’s
          <code>@controlHeight</code>
          sets, like the buttons beside it,
          <code>@resultNoun='sign'</code>
          for the announced count (“4 signs”, “No signs”) and
          <code>@match='words'</code>
          so “ar” lists “Arrival date” but no longer “Share”.</p>
        <p class='menu-hint'>Try
          <em>“export”</em>
          — it is two submenus deep and still one keystroke away. Then open
          <em>Share</em>
          to see the breadcrumb, and press Backspace on an empty query to come
          back.</p>
      </:example>
      <:api as |Args|>
        <Args.Object
          @name='items'
          @description='The same MenuNode tree Menu takes — nothing is redefined for the palette. Sections flatten into group headers; submenus become enterable scopes AND searchable branches; description and keywords widen what a node matches on without widening what it highlights.'
          @value={{this.items}}
        />
        <Args.Base
          @name='open / onClose / onOpen'
          @description='Controlled visibility over a native <dialog>, so the top layer, the focus trap, the backdrop and Escape come from the platform rather than a z-index and a scroll lock.'
          @hideControls={{true}}
        />
        <Args.String
          @name='hotkey'
          @description='Global shortcut that opens the palette (default Mod+K); needs @onOpen. The listener is owned by an ember-modifier and removed on teardown.'
          @value='Mod+K'
          @defaultValue='Mod+K'
        />
        <Args.String
          @name='resultNoun / resultNounPlural'
          @description='Singular noun for what the palette lists (default command); the polite status reads “4 signs”, “1 sign”, “No signs”, and the empty message follows it. Give @resultNounPlural when the plural is not the noun plus s.'
          @value='sign'
          @defaultValue='command'
        />
        <Args.String
          @name='match'
          @description='How strict matching is: fuzzy (default) any in-order subsequence; words every query word starts a word of the text; prefix the text starts with the query. Stricter modes drop weak matches from the list and the announced count.'
          @value='fuzzy'
          @defaultValue='fuzzy'
        />
        <Args.String
          @name='triggerLabel'
          @description='Renders a button that looks like a search field and opens the palette through @onOpen. Its text is its accessible name.'
          @value='Search signs…'
        />
        <Args.Base
          @name='placeholder / label / emptyMessage / platform'
          @description='Copy knobs. Everything visual is a token; --pretui-palette-hit re-tints the match highlight on its own.'
          @hideControls={{true}}
        />
      </:api>
      <:cssVars as |Css|>
        <Css.Basic
          @name='pretui-palette-trigger-h'
          @type='length'
          @description='Height of the @triggerLabel trigger (1.75rem by default). A LayoutControl’s @controlHeight, through --pretui-row-h, is read before it.'
        />
        <Css.Basic
          @name='pretui-palette-trigger-width'
          @type='length'
          @description='Width of the @triggerLabel trigger (auto by default); it never grows past its container.'
        />
        <Css.Basic
          @name='pretui-palette-hit'
          @type='color'
          @description='Tint of the matched characters in a row (--primary by default).'
        />
      </:cssVars>
    </FreestyleUsage>
    <style scoped>
      .pal-bar {
        margin-block-start: var(--boxel-sp-xs);
      }
      .pal-row {
        display: flex;
        align-items: center;
        gap: var(--space-4, 11px);
        flex-wrap: wrap;
      }
      .menu-log {
        font-size: var(--text-ui-sm, 11.5px);
        color: var(--muted-foreground);
      }
      .menu-log strong {
        color: var(--foreground);
        font-weight: 600;
      }
      .menu-hint {
        margin: var(--space-4, 11px) 0 0;
        max-width: 62ch;
        font-size: var(--text-ui-sm, 11.5px);
        line-height: 1.6;
        color: var(--muted-foreground);
      }
    </style>
  </template>
}

export const DEMOS_COMMAND_PALETTE: Record<string, unknown> = {
  CommandPalette: CommandPaletteUsage,
};
