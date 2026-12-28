// Pretui — Drawer: a slide-over panel on the native <dialog> top layer.
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';
import { guidFor } from '@ember/object/internals';
import { modifier } from 'ember-modifier';
import { provide } from 'ember-provide-consume-context';
import { POPUPS_IN_PLACE, ModalDismiss, resolveDrawerPlacement, modalBehavior } from '../internal/overlay';
import { watchContentSize } from '../internal/structure-scroll';
import { FOCUSABLE } from '../focus';
import type { PlacementArgs, DrawerPlacement, OpenArgs } from '../internal/overlay';

// An agent asking for a "Sheet" means THIS component (shadcn's Sheet is a
// slide-over; Pretui's Sheet is a spreadsheet grid). Vaul and shadcn spell
// the edge `direction='right'`, Mantine `position='right'`, Radix `side`;
// all three land on the logical `@placement` here — `right` → `end`.
export interface DrawerSignature {
  Args: OpenArgs &
    PlacementArgs & {
      /** Canonical close notify — optional, see Dialog. */
      onClose?: () => void;
      /** alias — the Radix/shadcn layer notify, called with `false` */
      onOpenChange?: (open: boolean) => void;
      /** The accessible name. Without it, the drawer is named by its
       * `<:title>` block. */
      label?: string;
      placement?: DrawerPlacement | string;
      dismissible?: boolean;
    };
  Blocks: { title: []; default: []; footer: [] };
  Element: HTMLDialogElement;
}

export class Drawer extends Component<DrawerSignature> {
  @provide(POPUPS_IN_PLACE)
  get popupsInPlace() {
    return true;
  }
  modal = new ModalDismiss(() => this.args);
  titleId = `${guidFor(this)}-title`;
  get placement(): DrawerPlacement {
    return resolveDrawerPlacement(this.args);
  }
  /** The body scrolls and holds nothing Tab can reach, so it takes a tab stop
   * of its own. With a control in it, focusing that control scrolls it, and a
   * stop on the body would only add a Tab press. A focused body keeps its
   * stop until focus leaves, since losing the tabindex can drop the focus. */
  @tracked bodyTakesFocus = false;
  watchBody = modifier((body: HTMLElement) => {
    let update = () => {
      let takesFocus =
        (this.bodyTakesFocus && document.activeElement === body) ||
        (body.scrollHeight - body.clientHeight > 1 &&
          !Array.from(body.querySelectorAll<HTMLElement>(FOCUSABLE)).some(
            (el) =>
              el.tabIndex >= 0 && el.checkVisibility({ visibilityProperty: true }),
          ));
      // an equal write still redraws the tabindex, which would measure again
      if (takesFocus !== this.bodyTakesFocus) {
        this.bodyTakesFocus = takesFocus;
      }
    };
    // a frame later, because closing the drawer can blur the body mid-render
    let frame = 0;
    let onBlur = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(update);
    };
    body.addEventListener('blur', onBlur);
    let unwatch = watchContentSize(body, update);
    return () => {
      body.removeEventListener('blur', onBlur);
      cancelAnimationFrame(frame);
      unwatch();
    };
  });
  <template>
    {{! before ...attributes, so a caller's own aria-labelledby wins; it outranks an aria-label attribute, so name with @label }}
    <dialog
      class='pretui-drawer'
      data-placement={{this.placement}}
      aria-label={{@label}}
      aria-labelledby={{unless @label (if (has-block 'title') this.titleId)}}
      data-test-pretui-drawer
      {{modalBehavior
        this.modal.open
        this.modal.onCancel
        this.modal.onPress
        this.modal.onClick
      }}
      ...attributes
    >
      <div class='pretui-drawer-inner'>
        {{#if (has-block 'title')}}
          <header id={{this.titleId}} class='pretui-drawer-title'>{{yield
              to='title'
            }}</header>
        {{/if}}
        <div
          class='pretui-drawer-body'
          role={{if this.bodyTakesFocus 'region'}}
          tabindex={{if this.bodyTakesFocus '0'}}
          aria-label={{if
            this.bodyTakesFocus
            (if @label @label (unless (has-block 'title') 'Drawer content'))
          }}
          aria-labelledby={{if
            this.bodyTakesFocus
            (unless @label (if (has-block 'title') this.titleId))
          }}
          data-test-pretui-drawer-body
          {{this.watchBody}}
        >{{yield}}</div>
        {{#if (has-block 'footer')}}
          <footer class='pretui-drawer-footer'>{{yield to='footer'}}</footer>
        {{/if}}
      </div>
    </dialog>
    <style scoped>
      @layer PretComponent {
        .pretui-drawer {
          border: 0;
          padding: 0;
          background: var(--card);
          color: var(--foreground);
          box-shadow: var(--pretui-shadow-overlay, 0 0 0 1px var(--border), 0 12px 40px rgb(16 24 40 / 0.18));
          font-family: var(--font-sans);
          font-size: var(--text-body, 15px);
          max-width: none;
          max-height: none;
        }
        .pretui-drawer[data-placement='end'],
        .pretui-drawer[data-placement='start'] {
          width: min(var(--pretui-drawer-size, 360px), calc(100vw - 48px));
          height: 100dvh;
          margin-block: 0;
        }
        .pretui-drawer[data-placement='end'] {
          margin-inline: auto 0;
          border-radius: var(--radius-surface, 10px) 0 0 var(--radius-surface, 10px);
        }
        .pretui-drawer[data-placement='start'] {
          margin-inline: 0 auto;
          border-radius: 0 var(--radius-surface, 10px) var(--radius-surface, 10px) 0;
        }
        .pretui-drawer[data-placement='bottom'] {
          width: 100vw;
          margin: auto 0 0;
          max-height: min(var(--pretui-drawer-size, 420px), 80dvh);
          border-radius: var(--radius-surface, 10px) var(--radius-surface, 10px) 0 0;
        }
        .pretui-drawer::backdrop {
          background: var(--pretui-overlay-scrim, rgb(16 24 40 / 0.4));
        }
        .pretui-drawer[open] {
          opacity: 1;
          transform: none;
          transition: opacity 220ms cubic-bezier(0.23, 1, 0.32, 1),
            transform 220ms cubic-bezier(0.23, 1, 0.32, 1);
        }
        @starting-style {
          .pretui-drawer[open][data-placement='end'] {
            opacity: 0;
            transform: translateX(24px);
          }
          .pretui-drawer[open][data-placement='start'] {
            opacity: 0;
            transform: translateX(-24px);
          }
          .pretui-drawer[open][data-placement='bottom'] {
            opacity: 0;
            transform: translateY(24px);
          }
        }
        .pretui-drawer-inner {
          --_pretui-drawer-pad: var(--space-6, 19px);
          --_pretui-drawer-ring-room: var(--boxel-sp-3xs);

          display: grid;
          /* an auto track would grow to the title's longest word, past the drawer */
          grid-template-columns: minmax(0, 1fr);
          grid-template-rows: auto 1fr auto;
          gap: var(--space-4, 11px);
          padding: var(--_pretui-drawer-pad);
          height: 100%;
          /* a bottom drawer has a max-height but no height, so 100% can't bound it */
          max-height: inherit;
          box-sizing: border-box;
          align-content: start;
        }
        .pretui-drawer-title {
          overflow-wrap: break-word;
          font-size: var(--text-heading, 19px);
          font-weight: var(--weight-heading, 700);
          letter-spacing: var(--track-heading, -0.02em);
        }
        .pretui-drawer-body {
          /* The body reaches into the shell's inline-end padding, so the
             scrollbar sits at the drawer edge and the content keeps that
             padding as clearance; a stable gutter stops the width jumping
             when the body starts to scroll. The small inline-start reach
             keeps the focus ring off the text. */
          margin-inline-start: calc(-1 * var(--_pretui-drawer-ring-room));
          padding-inline-start: var(--_pretui-drawer-ring-room);
          margin-inline-end: calc(-1 * var(--_pretui-drawer-pad));
          padding-inline-end: var(--_pretui-drawer-pad);
          overflow-y: auto;
          overscroll-behavior: contain;
          scrollbar-gutter: stable;
          color: var(--muted-foreground);
          line-height: calc(var(--leading-body, 24px) / var(--text-body, 15px));
        }
        /* inset, because the drawer's edge clips a ring drawn outside */
        .pretui-drawer-body:focus-visible {
          outline: 2px solid var(--ring);
          outline-offset: -2px;
        }
        .pretui-drawer-footer {
          display: flex;
          flex-wrap: wrap;
          justify-content: flex-end;
          gap: var(--space-3, 8px);
          border-top: 1px solid var(--border);
          padding-top: var(--space-4, 11px);
        }
        /* In a very short window a pinned title and footer leave a bottom
           drawer's body almost no room, so the whole panel scrolls instead. */
        @media (max-height: 20rem) {
          .pretui-drawer[data-placement='bottom'] {
            overscroll-behavior: contain;
          }
          .pretui-drawer[data-placement='bottom'] .pretui-drawer-inner {
            max-height: none;
          }
          /* contain would keep the wheel from reaching the panel in Chrome */
          .pretui-drawer[data-placement='bottom'] .pretui-drawer-body {
            overscroll-behavior: auto;
          }
        }
        @media (prefers-reduced-motion: reduce) {
          .pretui-drawer[open] {
            transition: none;
          }
        }
      }
    </style>
  </template>
}

