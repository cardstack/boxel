// Pretui — the inline field style for EmailInput and PhoneInput, the two
// typed inputs that still wrap boxel-ui (its email and phone validation
// engines) in BoxelInputDress. The controls built on TextControl take these
// metrics from its stylesheet instead.
//
// The `style` string wins the two spots BoxelInputDress's token channel
// cannot reach: the UA font on native controls, and variables boxel-ui
// defines on the element itself. `--boxel-input-height` is a MIN-height, and
// the inherited `normal` line-height overshoots it. Borders, padding-block
// and --boxel-form-control-line-height-sm add up to
// --boxel-form-control-height-sm (1.75rem); the line-height token assumes
// this padding-block, so change them together.
import { htmlSafe } from '@ember/template';

export const TYPED_FONT = htmlSafe(
  'font: inherit; letter-spacing: inherit; line-height: var(--boxel-form-control-line-height-sm); padding-block: 0.25rem;',
);
