// Pretui — Dialog: a modal on the native <dialog> top layer.
import Component from '@glimmer/component';
import { guidFor } from '@ember/object/internals';
import { resolveSize } from '../pretui-primitives';
import type { PretuiSizeArg } from '../pretui-primitives';
import { provide } from 'ember-provide-consume-context';
import { POPUPS_IN_PLACE, ModalDismiss, modalBehavior } from '../internal/overlay';
import type { OpenArgs } from '../internal/overlay';

/** The three width steps a Dialog paints, and every spelling of them. */
type DialogSize = 's' | 'm' | 'l';
const DIALOG_SIZES: Record<string, DialogSize> = {
  xs: 's',
  s: 's',
  m: 'm',
  l: 'l',
  xl: 'l',
};

export interface DialogSignature {
  Args: OpenArgs & {
    /** Canonical close notify. Optional since 2026-08-13: a caller who only
     * passes `@onOpenChange` (the Radix/shadcn contract, and what an agent
     * will type) used to hit a hard `this.args.onClose is not a function`. */
    onClose?: () => void;
    /** alias — the Radix/shadcn layer notify, called with `false` on close.
     * A layer needs a two-way knob: `@onClose` alone cannot reopen it. */
    onOpenChange?: (open: boolean) => void;
    /** The accessible name. Without it, the dialog is named by its
     * `<:title>` block. */
    label?: string;
    /** the `s|m|l` width steps; `sm`/`md`/`lg`/`default` accepted */
    size?: DialogSize | PretuiSizeArg;
    dismissible?: boolean;
  };
  Blocks: { title: []; default: []; footer: [] };
  Element: HTMLDialogElement;
}

export class Dialog extends Component<DialogSignature> {
  @provide(POPUPS_IN_PLACE)
  get popupsInPlace() {
    return true;
  }
  modal = new ModalDismiss(() => this.args);
  titleId = `${guidFor(this)}-title`;
  get size(): DialogSize {
    return DIALOG_SIZES[resolveSize(this.args.size)] ?? 'm';
  }
  <template>
    {{! before ...attributes, so a caller's own aria-labelledby wins; it outranks an aria-label attribute, so name with @label }}
    <dialog
      class='pretui-dialog'
      data-size={{this.size}}
      aria-label={{@label}}
      aria-labelledby={{unless @label (if (has-block 'title') this.titleId)}}
      data-test-pretui-dialog
      {{modalBehavior
        this.modal.open
        this.modal.onCancel
        this.modal.onPress
        this.modal.onClick
      }}
      ...attributes
    >
      <div class='pretui-dialog-inner'>
        {{#if (has-block 'title')}}
          <header id={{this.titleId}} class='pretui-dialog-title'>{{yield
              to='title'
            }}</header>
        {{/if}}
        <div class='pretui-dialog-body'>{{yield}}</div>
        {{#if (has-block 'footer')}}
          <footer class='pretui-dialog-footer'>{{yield to='footer'}}</footer>
        {{/if}}
      </div>
    </dialog>
    <style scoped>
      @layer PretComponent {
        .pretui-dialog {
          border: 0;
          padding: 0;
          background: var(--card);
          color: var(--foreground);
          border-radius: var(--radius-surface, 10px);
          box-shadow: var(--pretui-shadow-overlay, 0 0 0 1px var(--border), 0 12px 40px rgb(16 24 40 / 0.18));
          width: min(560px, calc(100vw - 32px));
          max-height: calc(100dvh - 64px);
          font-family: var(--font-sans);
          font-size: var(--text-body, 15px);
        }
        .pretui-dialog[data-size='s'] {
          width: min(400px, calc(100vw - 32px));
        }
        .pretui-dialog[data-size='l'] {
          width: min(760px, calc(100vw - 32px));
        }
        .pretui-dialog::backdrop {
          background: var(--pretui-overlay-scrim, rgb(16 24 40 / 0.4));
        }
        .pretui-dialog[open] {
          opacity: 1;
          transform: none;
          transition: opacity 200ms cubic-bezier(0.23, 1, 0.32, 1),
            transform 200ms cubic-bezier(0.23, 1, 0.32, 1);
        }
        @starting-style {
          .pretui-dialog[open] {
            opacity: 0;
            transform: translateY(6px) scale(0.98);
          }
        }
        .pretui-dialog-inner {
          display: grid;
          /* an auto track would grow to the longest unbroken word, past the dialog */
          grid-template-columns: minmax(0, 1fr);
          gap: var(--space-4, 11px);
          padding: var(--space-6, 19px);
        }
        .pretui-dialog-title {
          overflow-wrap: break-word;
          font-size: var(--text-heading, 19px);
          font-weight: var(--weight-heading, 700);
          letter-spacing: var(--track-heading, -0.02em);
        }
        .pretui-dialog-body {
          color: var(--muted-foreground);
          line-height: calc(var(--leading-body, 24px) / var(--text-body, 15px));
        }
        .pretui-dialog-footer {
          display: flex;
          flex-wrap: wrap;
          justify-content: flex-end;
          gap: var(--space-3, 8px);
          border-top: 1px solid var(--border);
          padding-top: var(--space-4, 11px);
        }
        @media (prefers-reduced-motion: reduce) {
          .pretui-dialog[open] {
            transition: none;
          }
        }
      }
    </style>
  </template>
}
