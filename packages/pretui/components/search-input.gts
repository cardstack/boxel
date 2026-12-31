// Pretui — SearchInput: a search field with a clear button.
import Component from '@glimmer/component';
import type { TemplateOnlyComponent } from '@ember/component/template-only';
import { tracked } from '@glimmer/tracking';
import { on } from '@ember/modifier';
import { modifier } from 'ember-modifier';
import SearchIcon from '@cardstack/boxel-icons/search';
import XIcon from '@cardstack/boxel-icons/x';
import { htmlSafe } from '@ember/template';
import { emit, firstDefined } from '../pretui-primitives';
import type { ControlAliasArgs } from '../pretui-primitives';
import { SearchGlyph } from '../internal/search-glyph';
import { Popup } from './popup';
import { FieldDress, type FieldState } from '../internal/field-dress';
import { TextControl } from '../internal/text-control';
import { IconButton } from './icon-button';

// A TextControl @type='search' with the kit's own magnifier, plus a clear
// IconButton that appears once the field holds text and resets it through
// @onInput(''). Wave-0 adaptation (documented): no debounce knob — realm code
// takes no timers; debounce belongs to the consumer's data layer.

interface SearchFieldSignature {
  Args: {
    value: string;
    placeholder?: string;
    disabled?: boolean;
    controlId?: string;
    field: FieldState;
    onInput: (value: string) => void;
    onClear: (event: Event) => void;
  };
  Element: HTMLInputElement;
}

// the inside of the field both displays share, each in its own FieldDress:
// the input, which takes the caller's attributes and is named from the
// placeholder unless the caller labels it through @controlId, the
// magnifier and the clear button
const SearchField: TemplateOnlyComponent<SearchFieldSignature> = <template>
  <TextControl
    @id={{@controlId}}
    @type='search'
    @value={{@value}}
    @placeholder={{@placeholder}}
    @disabled={{@disabled}}
    @field={{@field}}
    @hasStart={{true}}
    @hasEnd={{true}}
    @onInput={{@onInput}}
    aria-label={{unless @controlId (if @placeholder @placeholder 'Search')}}
    ...attributes
  />
  <SearchGlyph @dimmed={{@field.disabled}} />
  {{#if @field.filled}}
    <IconButton
      class='pretui-searchclear'
      @label='Clear search'
      @icon={{XIcon}}
      @iconWidth='12'
      @iconHeight='12'
      @tone='neutral'
      @appearance='plain'
      @size='s'
      {{on 'click' @onClear}}
      data-test-pretui-search-clear
    />
  {{/if}}
  <style scoped>
    /* above Button's layer, so these win by layer order, not file order */
    @layer PretComponent, PretComposite;
    @layer PretComposite {
      /* inset the same on the block and inline sides, with the field's
         corner less that inset, so the button and its ring sit concentric
         in the field */
      .pretui-searchclear {
        /* the button sits inside the field, so it doesn't take the height
           of a LayoutControl row the field is in */
        --pretui-row-h: initial;
        --pretui-button-h: var(--_pretui-field-end-h);
        --pretui-button-radius: max(
          0rem,
          calc(var(--_pretui-field-radius) - var(--_pretui-field-end-inset))
        );
        position: absolute;
        top: var(--_pretui-field-end-inset);
        inset-inline-end: var(--_pretui-field-end-inset);
      }
      /* a 24px target around the button (WCAG 2.5.8), measured from inside its
         1px border */
      .pretui-searchclear::before {
        content: '';
        position: absolute;
        inset: calc((var(--_pretui-field-end-h) - 1.5rem) / 2 - 1px);
      }
      /* the kit's 2px --ring, drawn inside so it stays clear of the field's
         edge; host's and the secure origin's global button focus rules read
         their offset from --host-outline-offset */
      .pretui-searchclear:focus-visible {
        outline-offset: -2px;
        --host-outline-offset: -2px;
      }
    }
  </style>
</template>;

export interface SearchInputSignature {
  Args: ControlAliasArgs & {
    value?: string;
    placeholder?: string;
    disabled?: boolean;
    controlId?: string;
    /** show the clear button once the field holds text — true by default */
    clearable?: boolean;
    onInput?: (value: string) => void;
    /** 'field' (default) the whole field; 'collapsed' a square button
     * showing the magnifier, which opens the full field over the row on
     * click; Escape or leaving it closes it again */
    display?: 'field' | 'collapsed';
  };
  // the input; with @display='collapsed', the root around the square and
  // the field it opens
  Element: HTMLInputElement | HTMLDivElement;
}

export class SearchInput extends Component<SearchInputSignature> {
  @tracked internal = this.args.value ?? '';
  @tracked open = false;
  // where the open field lies over the square, read from the square on open
  @tracked openPlacement = 'right-start';
  @tracked openDistance = 0;
  @tracked openRoom = 0;
  @tracked openRowWidth = 0;

  get collapsed() {
    return this.args.display === 'collapsed';
  }
  get showField() {
    return !this.collapsed || this.open;
  }
  get searchName() {
    return this.args.placeholder || 'Search';
  }
  get collapsedName() {
    return this.current
      ? `${this.searchName}: ${this.current}`
      : this.searchName;
  }
  expand = (event: Event) => {
    // a second activation inside one render would write open twice, an
    // autotracking error
    if (this.open || this.disabled) {
      return;
    }
    let square = event.currentTarget as HTMLElement;
    this.openPlacement =
      getComputedStyle(square).direction === 'rtl'
        ? 'left-start'
        : 'right-start';
    this.measureOpen(square.getBoundingClientRect(), square);
    this.open = true;
  };
  // The field opens over the whole LayoutControl row when the square sits in
  // one: anchored at the row's inline start (the panel is placed beside the
  // square, pulled back to the row's edge; toward the inline end, so RTL opens
  // leftward) and as wide as the row. Outside a row it starts over the square
  // and takes --pretui-search-open-w. Popup flips the panel to the other side
  // when its end has no room.
  private measureOpen(rect: DOMRect, from: HTMLElement) {
    let row = from
      .closest('[data-pretui-layout-control]')
      ?.getBoundingClientRect();
    let rtl = this.openPlacement === 'left-start';
    if (row) {
      this.openDistance = rtl ? rect.left - row.right : row.left - rect.right;
      this.openRowWidth = row.width;
    } else {
      this.openDistance = -rect.width;
      this.openRowWidth = 0;
    }
    // the room on the roomier side, less Popup's 8px gutter: a field no wider
    // than that always fits on one side, so a narrow screen never cuts it
    this.openRoom = Math.max(window.innerWidth - rect.left, rect.right) - 8;
  }
  // while the field is open, its placement follows viewport resizes and, in a
  // LayoutControl row, the row's own resizes (a resizable pane or a sidebar
  // changes the row without a window resize); the wrapper keeps the square's
  // box, so it stands in for the swapped-out square. Popup's anchorTo
  // measures the layer in its own resize listener, so the window handler must
  // stay synchronous and on the field (registered before anchorTo's): a
  // throttle or requestAnimationFrame would cap it too late and the field
  // would be placed at its old width.
  capOnResize = modifier((field: HTMLElement) => {
    let root = field.closest<HTMLElement>('[data-pretui-search-collapse]');
    let remeasure = () => {
      if (root) {
        this.measureOpen(root.getBoundingClientRect(), root);
      }
    };
    window.addEventListener('resize', remeasure);
    let row = root?.closest('[data-pretui-layout-control]');
    let observer = row ? new ResizeObserver(remeasure) : undefined;
    if (row) {
      observer?.observe(row);
    }
    return () => {
      window.removeEventListener('resize', remeasure);
      observer?.disconnect();
    };
  });
  get openStyle() {
    // --pretui-search-open-w overrides the row width
    return this.openRowWidth
      ? htmlSafe(
          `inline-size: var(--pretui-search-open-w, ${this.openRowWidth}px); max-inline-size: none`,
        )
      : htmlSafe(`max-inline-size: ${this.openRoom}px`);
  }
  // keydown and focusout from inside the field, on the wrapper; Popup renders
  // its layer inside the anchor, so both bubble here. With no backdrop, a
  // click outside reaches what was clicked and closes the field through
  // focusout.
  closesOnLeave = modifier((root: HTMLElement) => {
    root.addEventListener('keydown', this.closeOnEscape);
    root.addEventListener('focusout', this.closeOnLeave);
    return () => {
      root.removeEventListener('keydown', this.closeOnEscape);
      root.removeEventListener('focusout', this.closeOnLeave);
    };
  });
  private closeOnEscape = (event: KeyboardEvent) => {
    if (!this.open || event.key !== 'Escape') {
      return;
    }
    event.preventDefault();
    // keep an enclosing dialog or card from also closing on this Escape
    event.stopPropagation();
    let root = event.currentTarget as HTMLElement;
    this.open = false;
    // the square renders in the same frame the field leaves
    requestAnimationFrame(() => {
      root.querySelector<HTMLElement>('[data-pretui-search-toggle]')?.focus();
    });
  };
  private closeOnLeave = (event: FocusEvent) => {
    let root = event.currentTarget as HTMLElement;
    // Deferred: unmounting the toggle fires focusout while the field is still
    // rendering, and tracked state can't change inside that render. By the
    // microtask focusOnOpen has moved focus into the field. Safari and Firefox
    // on macOS don't focus a button on mouse press, so activeElement is body
    // while the pointer is down on the clear button; :active covers that.
    queueMicrotask(() => {
      if (!root.contains(document.activeElement) && !root.matches(':active')) {
        this.open = false;
      }
    });
  };
  focusOnOpen = modifier((el: HTMLElement) => {
    el.querySelector('input')?.focus();
  });

  get current() {
    return this.args.value ?? this.internal;
  }
  get filled() {
    return (this.args.clearable ?? true) && this.current !== '';
  }
  get disabled() {
    return firstDefined(this.args.disabled, this.args.isDisabled);
  }
  private notify(value: string) {
    emit(
      [this.args.onInput, this.args.onChange, this.args.onValueChange],
      value,
    );
  }
  handleInput = (value: string) => {
    this.internal = value;
    this.notify(value);
  };
  clear = (event: Event) => {
    this.internal = '';
    this.notify('');
    // the button leaves with the text; focus stays in the field
    (event.currentTarget as HTMLElement).parentElement
      ?.querySelector('input')
      ?.focus();
  };
  <template>
    {{#if this.collapsed}}
      <div
        class='pretui-searchcollapse'
        data-pretui-search-collapse
        data-open={{if this.open 'true'}}
        {{this.closesOnLeave}}
        data-test-pretui-search-input
        ...attributes
      >
        {{! the open field is in a Popup layer (position: fixed), so the clip
            of an enclosing LayoutControl can't cut it or its clear button; the
            anchor keeps the square's size while the toggle is swapped out }}
        <Popup
          class='pretui-searchcollapse-anchor'
          @open={{this.open}}
          @placement={{this.openPlacement}}
          @distance={{this.openDistance}}
          data-test-pretui-search-anchor
        >
          <:anchor>
            {{#unless this.open}}
              {{! a raw button, not Button: the square is the field's own face
                  (--field, --input), which Button's variants don't draw }}
              <button
                type='button'
                class='pretui-searchtoggle'
                id={{@controlId}}
                aria-label={{unless @controlId this.collapsedName}}
                title={{this.collapsedName}}
                aria-expanded='false'
                disabled={{this.disabled}}
                data-pretui-search-toggle
                {{on 'click' this.expand}}
                data-test-pretui-search-toggle
              >
                <SearchIcon width='14' height='14' aria-hidden='true' />
              </button>
            {{/unless}}
          </:anchor>
          <:default>
            <FieldDress
              @disabled={{this.disabled}}
              class='pretui-searchcollapse-field'
              @filled={{this.filled}}
              style={{this.openStyle}}
              {{this.focusOnOpen}}
              {{this.capOnResize}}
              data-test-pretui-search-field
              as |field|
            >
              <SearchField
                @value={{this.current}}
                @placeholder={{@placeholder}}
                @disabled={{this.disabled}}
                @onInput={{this.handleInput}}
                @controlId={{@controlId}}
                @field={{field}}
                @onClear={{this.clear}}
              />
            </FieldDress>
          </:default>
        </Popup>
      </div>
    {{else}}
      <FieldDress
        @disabled={{this.disabled}}
        @filled={{this.filled}}
        data-test-pretui-search-input
        as |field|
      >
        <SearchField
          @value={{this.current}}
          @placeholder={{@placeholder}}
          @disabled={{this.disabled}}
          @onInput={{this.handleInput}}
          @controlId={{@controlId}}
          @field={{field}}
          @onClear={{this.clear}}
          ...attributes
        />
      </FieldDress>
    {{/if}}
    <style scoped>
      @layer PretComponent {
        /* @display 'collapsed': a square the height of the field; the open
           field lies over the square from its start, in a fixed Popup layer */
        .pretui-searchcollapse {
          --_search-h: var(
            --pretui-row-h,
            var(--pretui-field-h, var(--boxel-form-control-height-sm))
          );
          position: relative;
          inline-size: var(--_search-h);
          block-size: var(--_search-h);
          flex: none;
        }
        .pretui-searchtoggle {
          display: grid;
          place-items: center;
          inline-size: var(--_search-h);
          block-size: var(--_search-h);
          padding: 0;
          border: 1px solid var(--input);
          border-radius: calc(var(--radius) - 0.125rem);
          background-color: var(--field);
          color: var(--muted-foreground);
          cursor: pointer;
        }
        .pretui-searchtoggle:focus-visible {
          outline: 2px solid var(--ring);
          outline-offset: -1px;
        }
        @media (hover: hover) {
          .pretui-searchtoggle:hover:not(:disabled) {
            background-color: var(--hover);
            color: var(--foreground);
          }
        }
        .pretui-searchtoggle:disabled {
          opacity: var(--boxel-disabled-opacity);
          cursor: default;
        }
        /* grid, so Popup's anchor inside stretches to the square and keeps
           its size while the toggle is swapped out for the open field */
        .pretui-searchcollapse-anchor {
          display: grid;
          inline-size: 100%;
          block-size: 100%;
        }
        /* in a LayoutControl row the inline style sets the row's width; else
           capped inline, on open, to the roomier side of the square */
        .pretui-searchcollapse-field {
          inline-size: var(--pretui-search-open-w, 15rem);
        }
      }
    </style>
  </template>
}
