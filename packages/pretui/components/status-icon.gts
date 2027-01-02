// Pretui — StatusIcon: every status's icon, so the same status looks the same
// everywhere. An outcome comes in a filled and an outline set; warning is a
// triangle in both, never inside a circle. A state with no outcome yet has an
// outline icon alone, quieter than an outcome.
import type { TemplateOnlyComponent } from '@ember/component/template-only';
import Component from '@glimmer/component';
import AlertCircleIcon from '@cardstack/boxel-icons/alert-circle';
import AlertTriangleIcon from '@cardstack/boxel-icons/alert-triangle';
import CheckIcon from '@cardstack/boxel-icons/check';
import CircleCheckIcon from '@cardstack/boxel-icons/circle-check';
import CircleMinusIcon from '@cardstack/boxel-icons/circle-minus';
import ClockIcon from '@cardstack/boxel-icons/clock';
import HelpCircleIcon from '@cardstack/boxel-icons/help-circle';
import InfoCircleIcon from '@cardstack/boxel-icons/info-circle';
import { resolveTone } from '../pretui-primitives';
import type { PretuiToneArg } from '../pretui-primitives';

// an i, or turned over, an exclamation. A shape rather than text, so it sits in
// the middle of its disc at any size
const InfoMark: TemplateOnlyComponent<{
  Element: SVGSVGElement;
}> = <template>
  <svg
    xmlns='http://www.w3.org/2000/svg'
    viewBox='2 2 20 20'
    width='16'
    height='16'
    ...attributes
  >
    <path
      fill='currentColor'
      d='M12 6.3a1.35 1.35 0 1 0 0 2.7 1.35 1.35 0 0 0 0-2.7zM12 10.4a1.2 1.2 0 0 1 1.2 1.2v4.8a1.2 1.2 0 0 1-2.4 0v-4.8a1.2 1.2 0 0 1 1.2-1.2z'
    />
  </svg>
</template>;

// a filled triangle with its exclamation, readable at message size where
// boxel-icons' outline is too faint
const WarningTriangle: TemplateOnlyComponent<{
  Element: SVGSVGElement;
}> = <template>
  <svg
    xmlns='http://www.w3.org/2000/svg'
    viewBox='2 2 20 20'
    width='16'
    height='16'
    ...attributes
  >
    <path
      fill='currentColor'
      d='m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14a2 2 0 0 0 1.75 3h16a2 2 0 0 0 1.73-3z'
    />
    <path class='bar' d='M12 9.2v4.3' stroke-width='2.2' stroke-linecap='round' />
    <circle class='dot' cx='12' cy='16.9' r='1.2' />
  </svg>
  <style scoped>
    @layer PretComponent {
      .bar {
        fill: none;
        stroke: var(--warning-foreground);
      }
      .dot {
        fill: var(--warning-foreground);
      }
      /* the triangle takes the page's text color there, so its exclamation takes
         the page's background */
      @media (forced-colors: active) {
        .bar {
          stroke: Canvas;
        }
        .dot {
          fill: Canvas;
        }
      }
    }
  </style>
</template>;

// a faint full ring under an open one, as large as the other states' circles
const RunningRing: TemplateOnlyComponent<{
  Element: SVGSVGElement;
}> = <template>
  <svg
    xmlns='http://www.w3.org/2000/svg'
    viewBox='0 0 24 24'
    width='16'
    height='16'
    fill='none'
    stroke='currentColor'
    stroke-width='2'
    ...attributes
  >
    <circle cx='12' cy='12' r='10' stroke-opacity='0.3' />
    <path d='M22 12a10 10 0 1 1-6.91-9.51' stroke-linecap='round' />
  </svg>
</template>;

export type StatusIconTone = 'info' | 'success' | 'warning' | 'danger';
export type StatusIconState = 'running' | 'pending' | 'skipped' | 'unknown';
export type StatusIconStyle = 'filled' | 'outline';
export const STATUS_ICON_TONES: readonly (StatusIconTone | StatusIconState)[] = [
  'info',
  'success',
  'warning',
  'danger',
  'running',
  'pending',
  'skipped',
  'unknown',
];

const ICONS = {
  info: InfoMark,
  success: CheckIcon,
  warning: WarningTriangle,
  // turned over in the CSS, into an exclamation
  danger: InfoMark,
};
// each cropped to its drawing, so an outline icon is about as large as a filled
// one, with strokes that come out the same width
const OUTLINE = {
  info: { icon: InfoCircleIcon, viewBox: '2 2 20 20', stroke: '1.8' },
  success: { icon: CircleCheckIcon, viewBox: '1 1 22 22', stroke: '2' },
  warning: { icon: AlertTriangleIcon, viewBox: '1 1 22 22', stroke: '2' },
  danger: { icon: AlertCircleIcon, viewBox: '1 1 22 22', stroke: '2' },
};
const STATES = {
  running: { icon: RunningRing, viewBox: '0 0 24 24', stroke: '2' },
  pending: { icon: ClockIcon, viewBox: '0 0 24 24', stroke: '2' },
  skipped: { icon: CircleMinusIcon, viewBox: '0 0 24 24', stroke: '2' },
  unknown: { icon: HelpCircleIcon, viewBox: '0 0 24 24', stroke: '2' },
};
function isState(
  tone: StatusIconTone | StatusIconState,
): tone is StatusIconState {
  return tone in STATES;
}

export interface StatusIconSignature {
  Args: {
    /** accepts the React tone spellings: `destructive`/`error` → danger,
     * `positive` → success, `notice` → warning. Default 'info' */
    tone?: StatusIconTone | StatusIconState | PretuiToneArg;
    /** `filled` (default) draws the icon on a background in the tone;
     * `outline` draws it with none. Running, pending, skipped and unknown are
     * always outlined */
    style?: StatusIconStyle;
    /** the status in words, for an icon with no text beside it. Without it the
     * icon is hidden from assistive technology */
    label?: string;
  };
  Element: HTMLSpanElement;
}

export class StatusIcon extends Component<StatusIconSignature> {
  get tone(): StatusIconTone | StatusIconState {
    return resolveTone(this.args.tone, STATUS_ICON_TONES, 'info');
  }
  get style(): StatusIconStyle {
    return isState(this.tone) ? 'outline' : (this.args.style ?? 'filled');
  }
  get outline() {
    if (isState(this.tone)) {
      return STATES[this.tone];
    }
    return this.style === 'outline' ? OUTLINE[this.tone] : undefined;
  }
  get icon() {
    return isState(this.tone) ? undefined : ICONS[this.tone];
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
        />{{/if}}</span>
    <style scoped>
      @layer PretComponent {
        .pretui-statusicon {
          display: inline-grid;
          flex: none;
          place-items: center;
          inline-size: var(--pretui-status-icon-size, 1rem);
          block-size: var(--pretui-status-icon-size, 1rem);
          border-radius: 50%;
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
        .pretui-statusicon[data-style='filled'][data-tone='danger'] {
          background-color: var(--destructive-mark);
          color: var(--destructive-mark-foreground);
        }
        .pretui-statusicon[data-style='filled'][data-tone='danger'] .pretui-statusicon-icon {
          rotate: 180deg;
        }
        /* the circle forced-colors mode keeps, since it drops the background */
        .pretui-statusicon[data-style='filled']:not([data-tone='warning']) {
          outline: 1px solid transparent;
          outline-offset: -1px;
        }
        /* thin lines, so the tone's ink rather than its fill */
        .pretui-statusicon[data-style='outline']:is([data-tone='info'], [data-tone='running']) {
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
        .pretui-statusicon:is([data-tone='pending'], [data-tone='skipped'], [data-tone='unknown']) {
          color: var(--muted-foreground);
        }
        /* the icon's width/height attributes hold it before this CSS applies;
           here it scales with the span */
        .pretui-statusicon-icon {
          inline-size: 62.5%;
          block-size: 62.5%;
        }
        .pretui-statusicon:is([data-style='outline'], :not([data-tone='success']))
          .pretui-statusicon-icon {
          inline-size: 100%;
          block-size: 100%;
        }
      }
    </style>
  </template>
}
