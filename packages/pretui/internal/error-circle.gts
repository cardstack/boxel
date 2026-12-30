// Pretui — the error mark: a filled circle with the exclamation cut out of it,
// so the surface shows through and it reads on any background. The caller sets
// its color and hides it from assistive technology.
import type { TemplateOnlyComponent } from '@ember/component/template-only';

export const ErrorCircle: TemplateOnlyComponent<{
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
      fill-rule='evenodd'
      d='M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zM12 6.4a1.2 1.2 0 0 1 1.2 1.2v4.8a1.2 1.2 0 0 1-2.4 0V7.6a1.2 1.2 0 0 1 1.2-1.2zM12 15a1.35 1.35 0 1 0 0 2.7 1.35 1.35 0 0 0 0-2.7z'
    />
  </svg>
</template>;
