// Pretui — the warning mark for a message line: a filled triangle with a
// dark exclamation, readable at message size where boxel-icons' outline is too
// faint. The caller sets its color and hides it from assistive technology.
import type { TemplateOnlyComponent } from '@ember/component/template-only';

export const WarningTriangle: TemplateOnlyComponent<{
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
    }
  </style>
</template>;
