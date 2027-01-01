// Pretui — Alert: an inline message with a tone, a title and an optional action.
import Component from '@glimmer/component';
import CheckIcon from '@cardstack/boxel-icons/check';
import InfoIcon from '@cardstack/boxel-icons/info-circle';
import XIcon from '@cardstack/boxel-icons/x';
import { keepStyle, type KeptProperty } from '../internal/keep-style';
import { WarningTriangle } from '../internal/warning-triangle';
import { resolveTone } from '../pretui-primitives';
import type { PretuiToneArg } from '../pretui-primitives';
import { VisuallyHidden } from './visually-hidden';

type AlertTone = 'info' | 'success' | 'warning' | 'danger';
const ALERT_TONES: readonly AlertTone[] = [
  'info',
  'success',
  'warning',
  'danger',
];
// shadcn's Alert has one `variant` enum rather than a tone. Both of its
// values map onto tones this component already paints.
const ALERT_VARIANTS: Record<string, AlertTone> = {
  default: 'info',
  destructive: 'danger',
};
// Each tone names its fill and the fill's paired foreground (the ink that
// reads on the disc). The text is `--foreground`: the `-ink` tokens are only
// guaranteed on `--background`, `--card` and `--muted`, not on the tint.
// The secure origin's policy test (`secure-origin-policy-test.ts`) measures each
// tone's text on its tint from these hues; keep its list in step with them.
const ALERT_COLORS: Record<AlertTone, { hue: string; onHue: string }> = {
  info: {
    hue: 'var(--info)',
    onHue: 'var(--info-foreground)',
  },
  success: {
    hue: 'var(--success)',
    onHue: 'var(--success-foreground)',
  },
  warning: {
    hue: 'var(--warning)',
    onHue: 'var(--warning-foreground)',
  },
  danger: {
    hue: 'var(--destructive)',
    onHue: 'var(--destructive-foreground)',
  },
};
const ALERT_ICONS = {
  info: InfoIcon,
  success: CheckIcon,
  warning: WarningTriangle,
  danger: XIcon,
};
// The glyph is hidden from assistive technology, so the tone is spoken as a
// word instead. Without it, `info`, `success` and `warning` all share
// `role="status"` and are announced identically.
const ALERT_TONE_LABELS: Record<AlertTone, string> = {
  info: 'Info',
  success: 'Success',
  warning: 'Warning',
  danger: 'Error',
};

export interface AlertSignature {
  Args: {
    /** accepts the React tone spellings — `destructive`/`error` → danger,
     * `positive` → success, `notice` → warning. Tones outside the four an
     * Alert paints fall back to `info` rather than emitting a dead
     * `data-tone`. */
    tone?: AlertTone | PretuiToneArg;
    title?: string;
    /** alias — shadcn's one-enum Alert API (`default` | `destructive`) */
    variant?: 'default' | 'destructive';
    /** the tone word a screen reader hears before the title, in place of the
     * hidden glyph. Defaults by tone: Info, Success, Warning, Error. */
    toneLabel?: string;
  };
  Blocks: { default: []; action: [] };
  Element: HTMLDivElement;
}

export class Alert extends Component<AlertSignature> {
  get tone(): AlertTone {
    let fromVariant = this.args.variant
      ? ALERT_VARIANTS[this.args.variant]
      : undefined;
    return resolveTone(this.args.tone, ALERT_TONES, fromVariant ?? 'info');
  }
  get role() {
    return this.tone === 'danger' ? 'alert' : 'status';
  }
  // The tint, hairline and glyph disc all read these properties. They are
  // written through the CSSOM, on top of any `style` a caller passes, rather
  // than in a `style` attribute, which a strict Content Security Policy
  // refuses.
  get keptStyle(): KeptProperty[] {
    let { hue, onHue } = ALERT_COLORS[this.tone];
    return [
      { property: '--pretui-alert-hue', value: hue, strength: 'arg' },
      { property: '--pretui-alert-on-hue', value: onHue, strength: 'arg' },
    ];
  }
  get Glyph() {
    return ALERT_ICONS[this.tone];
  }
  get spokenTone(): string {
    return `${this.args.toneLabel ?? ALERT_TONE_LABELS[this.tone]}:`;
  }
  <template>
    <div class='pretui-alert' role={{this.role}} {{keepStyle this.keptStyle}} data-test-pretui-alert ...attributes>
      <span class='pretui-alert-mark'>
        <span class='pretui-alert-glyph' data-tone={{this.tone}} aria-hidden='true'>
          <this.Glyph class='pretui-alert-icon' width='12' height='12' />
        </span>
      </span>
      <VisuallyHidden>{{this.spokenTone}}</VisuallyHidden>
      {{#if @title}}<p class='pretui-alert-title'>{{@title}}</p>{{/if}}
      {{#if (has-block)}}<div class='pretui-alert-body'>{{yield}}</div>{{/if}}
      {{#if (has-block 'action')}}<div class='pretui-alert-action'>{{yield to='action'}}</div>{{/if}}
    </div>
    <style scoped>
      @layer PretComponent {
        .pretui-alert {
          --pretui-alert-mix: 20%;
          /* tells controls inside that they sit on a tint; see RadioGroup */
          --pretui-surface: tinted;
          /* the glyph sits in line with the title, and the message and action
             go under both; with no title the message takes its place */
          display: grid;
          grid-template-columns: auto minmax(0, 1fr);
          align-items: start;
          gap: var(--boxel-sp-6xs) var(--boxel-sp-3xs);
          padding: var(--boxel-sp-2xs) var(--boxel-sp-xs);
          border-radius: var(--boxel-border-radius);
          background-color: color-mix(in oklch, var(--pretui-alert-hue) var(--pretui-alert-mix), var(--card));
          color: var(--foreground);
          box-shadow: 0 0 0 1px color-mix(in oklch, var(--pretui-alert-hue) 25%, var(--border));
          font-size: var(--boxel-font-size-xs);
          overflow-wrap: break-word;
        }
        /* one line tall, so the glyph centers on the first line of a wrapped
           title */
        .pretui-alert-mark {
          display: flex;
          align-items: center;
          block-size: 1lh;
        }
        .pretui-alert-glyph {
          width: 1rem;
          height: 1rem;
          border-radius: 50%;
          flex: none;
          display: grid;
          place-items: center;
          background-color: var(--pretui-alert-hue);
          color: var(--pretui-alert-on-hue);
        }
        /* the triangle is its own shape, so no disc behind it */
        .pretui-alert-glyph[data-tone='warning'] {
          background-color: transparent;
          color: var(--pretui-alert-hue);
        }
        .pretui-alert-glyph[data-tone='warning'] .pretui-alert-icon {
          inline-size: 100%;
          block-size: 100%;
        }
        .pretui-alert-title {
          margin: 0;
          font-weight: 600;
        }
        .pretui-alert-body,
        .pretui-alert-action {
          grid-column: 2;
          min-width: 0;
        }
        .pretui-alert-title ~ :is(.pretui-alert-body, .pretui-alert-action) {
          grid-column: 1 / -1;
        }
        .pretui-alert-action {
          margin-top: var(--boxel-sp-3xs);
        }
      }
    </style>
  </template>
}
