// Pretui — Notification: a persistent notification item — title, message, tone, action, dismiss.
import XIcon from '@cardstack/boxel-icons/x';
import Component from '@glimmer/component';
import { on } from '@ember/modifier';
import { Button } from './button';
import { IconButton } from './icon-button';
import { Spinner } from './spinner';
import { toastLive, toastRole, toneIcon } from './toaster';
import type { ToastTone } from './toaster';
import { resolveTone } from '../pretui-primitives';
import type { PretuiToneArg } from '../pretui-primitives';

const TONES: readonly ToastTone[] = ['neutral', 'info', 'success', 'warning', 'danger'];

export interface NotificationSignature {
  Args: {
    title: string;
    /** The second line. `<:default>` takes markup instead. */
    message?: string;
    /** Alias of `@message` — the Sonner / shadcn / Mantine name. */
    description?: string;
    /** Severity: picks the tone's glyph and, with `@live`, the politeness. Accepts the kit's tone spellings. */
    tone?: ToastTone | PretuiToneArg;
    /** false drops the tone's glyph. A toned notification shows it by default, since the glyph is where its tone shows. */
    icon?: boolean;
    /** Replace the icon with a spinner while the thing it reports is still happening. */
    busy?: boolean;
    /** Announce the notification when it appears: `alert` for warning and danger, `status` otherwise. */
    live?: boolean;
    /** A single inline action ("Undo", "View"). */
    actionLabel?: string;
    onAction?: () => void;
    /** Shows the dismiss button. Without it the notification cannot be closed from inside. */
    onDismiss?: () => void;
    /** The dismiss button's accessible name (default 'Dismiss'). */
    dismissLabel?: string;
  };
  Blocks: {
    icon: [];
    default: [];
    action: [];
  };
  Element: HTMLDivElement;
}

/**
 * The item a notification center lists and a Toaster stacks, without the
 * clock: it stays until someone dismisses it. It wears the Toaster's face —
 * the tone glyph, the title and message, the inline action, the dismiss
 * button — so a toast that ages out and the notification it leaves behind
 * read as the same object. Toast is the slimmer transient card.
 */
export class Notification extends Component<NotificationSignature> {
  get tone(): ToastTone {
    return resolveTone(this.args.tone, TONES, 'neutral');
  }
  get toneIcon() {
    return this.args.icon === false ? undefined : toneIcon(this.tone);
  }
  get message(): string | undefined {
    return this.args.message ?? this.args.description;
  }
  get role(): 'alert' | 'status' | undefined {
    return this.args.live ? toastRole(this.tone) : undefined;
  }
  get ariaLive(): 'assertive' | 'polite' | undefined {
    return this.args.live ? toastLive(this.tone) : undefined;
  }
  get dismissLabel(): string {
    return this.args.dismissLabel ?? 'Dismiss';
  }
  onAction = () => {
    this.args.onAction?.();
  };
  onDismiss = () => {
    this.args.onDismiss?.();
  };

  <template>
    <div
      class='pretui-notification'
      role={{this.role}}
      aria-live={{this.ariaLive}}
      aria-atomic={{if @live 'true'}}
      aria-busy={{if @busy 'true'}}
      data-tone={{this.tone}}
      data-test-pretui-notification
      ...attributes
    >
      <div class='pretui-notification-head'>
        {{#if @busy}}
          <span class='pretui-notification-icon'><Spinner @size='s' aria-hidden='true' role='presentation' /></span>
        {{else if (has-block 'icon')}}
          <span class='pretui-notification-icon' aria-hidden='true'>{{yield to='icon'}}</span>
        {{else if this.toneIcon}}
          {{#let this.toneIcon as |Icon|}}
            <span class='pretui-notification-icon' aria-hidden='true' data-test-pretui-notification-icon><Icon
                class='pretui-notification-glyph'
                width='1.25rem'
                height='1.25rem'
              /></span>
          {{/let}}
        {{/if}}
        <span class='pretui-notification-title' data-test-pretui-notification-title>{{@title}}</span>
      </div>
      {{#if (has-block)}}
        <div class='pretui-notification-msg'>{{yield}}</div>
      {{else if this.message}}
        <span class='pretui-notification-msg' data-test-pretui-notification-message>{{this.message}}</span>
      {{/if}}
      {{#if (has-block 'action')}}
        <div class='pretui-notification-action'>{{yield to='action'}}</div>
      {{else if @actionLabel}}
        <Button
          @tone={{this.tone}}
          @appearance='outlined'
          @shape='pill'
          @size='xs'
          class='pretui-notification-do'
          {{on 'click' this.onAction}}
          data-test-pretui-notification-action
        >{{@actionLabel}}</Button>
      {{/if}}
      {{! Last in reading and focus order; the grid places it beside the title. }}
      {{#if @onDismiss}}
        <IconButton
          @label={{this.dismissLabel}}
          @icon={{XIcon}}
          @iconWidth='1rem'
          @iconHeight='1rem'
          @tone='neutral'
          @appearance='plain'
          @size='xs'
          class='pretui-notification-x'
          {{on 'click' this.onDismiss}}
          data-test-pretui-notification-dismiss
        />
      {{/if}}
    </div>
    <style scoped>
      @layer PretComponent, PretComposite;
      @layer PretComponent {
        /* A Toaster item's face, so the two read as the same object. */
        .pretui-notification {
          /* the header row's height: the dismiss target, and the box the
             glyph and the title's first line center in */
          --_notification-row: 1.5rem;
          --_notification-action-h: 1.5rem;
          /* the hit area the dismiss control grows to on touch */
          --_notification-hit: 2.75rem;
          /* Buttons read a LayoutControl's row height ahead of their own */
          --pretui-row-h: initial;

          /* The header row is the glyph and title beside the dismiss
             control, which comes last in the DOM; the message and the
             action span the width below it. */
          display: grid;
          grid-template-columns: minmax(0, 1fr) auto;
          row-gap: var(--boxel-sp-xs);
          padding: var(--boxel-sp);
          min-inline-size: 0;
          max-inline-size: var(--pretui-notification-width, 26rem);
          background-color: var(--background);
          color: var(--foreground);
          border-radius: var(--boxel-border-radius);
          box-shadow:
            0 0 0 1px var(--border),
            var(--shadow-lg);
          /* the edge forced-colors mode keeps, since it drops box-shadow */
          outline: 1px solid transparent;
          outline-offset: -1px;
          font-family: var(--font-sans);
          font-size: var(--boxel-body-font-size);
          line-height: var(--boxel-body-line-height);
          letter-spacing: var(--boxel-body-letter-spacing);
        }
        /* The tone shows in the glyph and the action, both painted in the
           tone's ink, so a neutral notification is genuinely neutral. */
        .pretui-notification[data-tone='neutral'] {
          --_notification-ink: var(--foreground);
        }
        .pretui-notification[data-tone='info'] {
          --_notification-ink: var(--info-ink);
        }
        .pretui-notification[data-tone='success'] {
          --_notification-ink: var(--success-ink);
        }
        .pretui-notification[data-tone='warning'] {
          --_notification-ink: var(--warning-ink);
        }
        .pretui-notification[data-tone='danger'] {
          --_notification-ink: var(--destructive-ink);
        }
        .pretui-notification-head {
          grid-row: 1;
          grid-column: 1;
          display: flex;
          align-items: flex-start;
          gap: var(--boxel-sp-xs);
        }
        .pretui-notification-icon {
          flex: none;
          display: grid;
          place-items: center;
          /* the tone glyph's width, so a spinner or a narrower icon keeps
             the title where a glyph puts it */
          min-inline-size: 1.25rem;
          min-block-size: var(--_notification-row);
          color: var(--_notification-ink);
        }
        /* the filled triangle takes the tone itself, as in Alert */
        .pretui-notification[data-tone='warning'] .pretui-notification-glyph {
          color: var(--warning);
        }
        .pretui-notification-title {
          flex: 1;
          min-inline-size: 0;
          /* centers the first line on the row, however the title wraps */
          padding-block: calc((var(--_notification-row) - 1lh) / 2);
          font-weight: 600;
          overflow-wrap: break-word;
        }
        .pretui-notification-msg {
          grid-column: 1 / -1;
          overflow-wrap: break-word;
        }
        .pretui-notification-action {
          grid-column: 1 / -1;
          justify-self: end;
        }
        /* Touch: the row grows so the dismiss control does. */
        @media (any-pointer: coarse) {
          .pretui-notification {
            --_notification-row: 1.75rem;
          }
        }
      }

      /* The dismiss and action controls are Pret UI buttons, tuned through
         their own knobs. */
      @layer PretComposite {
        .pretui-notification-x {
          --pretui-button-h: var(--_notification-row);
          grid-row: 1;
          grid-column: 2;
          align-self: start;
          margin-inline-start: var(--boxel-sp-xs);
        }
        /* The label and its outline take the tone's ink, the glyph's color
           and the theme's text color for that tone, rather than Button's own
           mix. */
        .pretui-notification-do {
          --pretui-button-fg: var(--_notification-ink);
          --pretui-button-edge: var(--_notification-ink);
          --pretui-size-xs: var(--boxel-ui-label-font-size);
          --pretui-button-h: var(--_notification-action-h);
          --pretui-button-px: var(--boxel-sp-xs);
          grid-column: 1 / -1;
          justify-self: end;
        }
        /* Touch: the dismiss control, a small square, grows its hit area
           to 44px, not its ink. The action is a wide 24px pill that already
           clears the 24px target, and a grown hit area on it would overlap
           the dismiss control's when it sits right under the header. */
        @media (any-pointer: coarse) {
          .pretui-notification-x::after {
            content: '';
            position: absolute;
            inset: 50% auto auto 50%;
            translate: -50% -50%;
            min-inline-size: var(--_notification-hit);
            min-block-size: var(--_notification-hit);
          }
        }
      }
    </style>
  </template>
}
