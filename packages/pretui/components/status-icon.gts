// Pretui — StatusIcon: the icon for a status, in a filled or an outline set.
// Warning is a triangle in both, never inside a circle.
import Component from '@glimmer/component';
import AlertCircleIcon from '@cardstack/boxel-icons/alert-circle';
import AlertTriangleIcon from '@cardstack/boxel-icons/alert-triangle';
import CheckIcon from '@cardstack/boxel-icons/check';
import CircleCheckIcon from '@cardstack/boxel-icons/circle-check';
import InfoCircleIcon from '@cardstack/boxel-icons/info-circle';
import { ErrorCircle } from '../internal/error-circle';
import { WarningTriangle } from '../internal/warning-triangle';
import { resolveTone } from '../pretui-primitives';
import type { PretuiToneArg } from '../pretui-primitives';

export type StatusIconTone = 'info' | 'success' | 'warning' | 'danger';
export type StatusIconStyle = 'filled' | 'outline';
export const STATUS_ICON_TONES: readonly StatusIconTone[] = [
  'info',
  'success',
  'warning',
  'danger',
];

// a filled i is text, since boxel-icons draws it too faint in a disc
const ICONS = {
  info: undefined,
  success: CheckIcon,
  warning: WarningTriangle,
  danger: ErrorCircle,
};
// each cropped to its drawing, so an outline icon is about as large as a filled
// one, with strokes that come out the same width
const OUTLINE = {
  info: { icon: InfoCircleIcon, viewBox: '2 2 20 20', stroke: '1.8' },
  success: { icon: CircleCheckIcon, viewBox: '1 1 22 22', stroke: '2' },
  warning: { icon: AlertTriangleIcon, viewBox: '1 1 22 22', stroke: '2' },
  danger: { icon: AlertCircleIcon, viewBox: '1 1 22 22', stroke: '2' },
};

export interface StatusIconSignature {
  Args: {
    /** accepts the React tone spellings: `destructive`/`error` → danger,
     * `positive` → success, `notice` → warning. Default 'info' */
    tone?: StatusIconTone | PretuiToneArg;
    /** `filled` (default) draws the icon on a background in the tone;
     * `outline` draws it with none */
    style?: StatusIconStyle;
    /** the status in words, for an icon with no text beside it. Without it the
     * icon is hidden from assistive technology */
    label?: string;
  };
  Element: HTMLSpanElement;
}

export class StatusIcon extends Component<StatusIconSignature> {
  get tone(): StatusIconTone {
    return resolveTone(this.args.tone, STATUS_ICON_TONES, 'info');
  }
  get style() {
    return this.args.style ?? 'filled';
  }
  get outline() {
    return this.style === 'outline' ? OUTLINE[this.tone] : undefined;
  }
  get icon() {
    return ICONS[this.tone];
  }
  get role() {
    return this.args.label ? 'img' : undefined;
  }
  <template>
    {{! the name and aria-hidden go after the splat, so they always agree }}
    <span
      class='pretui-statusicon'
      data-tone={{this.tone}}
      data-style={{this.style}}
      data-test-pretui-status-icon
      ...attributes
      role={{this.role}}
      aria-label={{@label}}
      aria-hidden={{unless @label 'true'}}
    >{{#if this.outline}}<this.outline.icon
          class='pretui-statusicon-icon'
          width='16'
          height='16'
          viewBox={{this.outline.viewBox}}
          stroke-width={{this.outline.stroke}}
        />{{else if this.icon}}<this.icon
          class='pretui-statusicon-icon'
          width='12'
          height='12'
          stroke-width='3.5'
        />{{else}}i{{/if}}</span>
    <style scoped>
      @layer PretComponent {
        .pretui-statusicon {
          display: inline-grid;
          flex: none;
          place-items: center;
          inline-size: var(--pretui-status-icon-size, 1rem);
          block-size: var(--pretui-status-icon-size, 1rem);
          border-radius: 50%;
          /* the i, scaled with the icon */
          font-size: var(
            --pretui-status-icon-font-size,
            calc(var(--pretui-status-icon-size, 1rem) * 0.6875)
          );
          font-weight: var(--pretui-status-icon-font-weight, 700);
          /* an inherited line height would overflow the disc */
          line-height: 1;
        }
        .pretui-statusicon[data-style='filled'][data-tone='info'] {
          background-color: var(--info);
          color: var(--info-foreground);
        }
        .pretui-statusicon[data-style='filled'][data-tone='success'] {
          background-color: var(--success);
          color: var(--success-foreground);
        }
        .pretui-statusicon[data-style='filled'][data-tone='warning'] {
          color: var(--warning);
        }
        /* the red of the error's text and the field's edge */
        .pretui-statusicon[data-style='filled'][data-tone='danger'] {
          color: var(--destructive-ink);
        }
        /* thin lines, so the tone's ink rather than its fill */
        .pretui-statusicon[data-style='outline'][data-tone='info'] {
          color: var(--info-ink);
        }
        .pretui-statusicon[data-style='outline'][data-tone='success'] {
          color: var(--success-ink);
        }
        .pretui-statusicon[data-style='outline'][data-tone='warning'] {
          color: var(--warning-ink);
        }
        .pretui-statusicon[data-style='outline'][data-tone='danger'] {
          color: var(--destructive-ink);
        }
        /* the icon's width/height attributes hold it before this CSS applies;
           here it scales with the span */
        .pretui-statusicon-icon {
          inline-size: 62.5%;
          block-size: 62.5%;
        }
        .pretui-statusicon:is([data-style='outline'], [data-tone='warning'], [data-tone='danger'])
          .pretui-statusicon-icon {
          inline-size: 100%;
          block-size: 100%;
        }
      }
    </style>
  </template>
}
