// Pretui — FieldError: the message line under a field, one per issue.
import Component from '@glimmer/component';
import { Token } from './token';
import { WarningTriangle } from '../internal/warning-triangle';
import { normalizeSeverity } from '../internal/forms-core';
import type { FormIssue, FormSeverity } from '../internal/forms-core';

// ── FieldError ───────────────────────────────────────────────────────────
// One issue, rendered. Ported from React Spectrum's <FieldError> (which is
// errors-only and unstyled by severity) and SLDS's
// `.slds-form-element__help` (one flat red line, no severity concept).
//
// Better than both: three severities on the Law 2 hue treatment (one hue in,
// a complete treatment out), fail-closed normalisation, optional rule
// provenance as a Law 3 Token, and — the part everyone gets wrong — a
// DELIBERATE live-region policy.
//
// The live-region policy, stated plainly: role='alert' interrupts. A field
// message that re-renders on every keystroke must never be a live region, or
// a screen-reader user is talked over while typing. So @announce is opt-in
// and FormField only turns it on for `record` mode, where an error appears as
// the result of one discrete commit. In `submit` mode the ErrorSummary
// announces by TAKING FOCUS; in `live` mode nothing announces, and the
// message is still read whenever the field itself is focused because
// FormField put its id in the control's aria-describedby.

// Cue's glyphs. An error has none, so it stays apart from a warning or info
// without relying on color.
const SEVERITY_GLYPHS: Record<
  FormSeverity,
  string | typeof WarningTriangle | undefined
> = {
  error: undefined,
  warning: WarningTriangle,
  info: 'i',
};

export interface FieldErrorSignature {
  Args: {
    /** The issue to render. Its message is printed verbatim — a rule author
     *  wrote it, and rewriting rule copy in a component is how enterprise
     *  forms end up lying about what failed. */
    issue: FormIssue;
    /** Add role='alert'. Default false. Only turn this on where the message
     *  appears as the result of a discrete commit — never on a control that
     *  revalidates per keystroke. */
    announce?: boolean;
    /** Show `issue.ruleId` as a mono Token after the message (Law 3). */
    showRuleId?: boolean;
  };
  Element: HTMLDivElement;
}

export class FieldError extends Component<FieldErrorSignature> {
  get severity(): FormSeverity {
    return normalizeSeverity(this.args.issue?.severity);
  }
  get glyph() {
    return SEVERITY_GLYPHS[this.severity];
  }
  get glyphText() {
    return typeof this.glyph === 'string' ? this.glyph : undefined;
  }
  get glyphIcon() {
    return typeof this.glyph === 'string' ? undefined : this.glyph;
  }
  get role(): string | undefined {
    return this.args.announce ? 'alert' : undefined;
  }
  get ruleId(): string | undefined {
    return this.args.showRuleId ? this.args.issue?.ruleId : undefined;
  }
  <template>
    <div
      class='pretui-field-error'
      role={{this.role}}
      data-severity={{this.severity}}
      data-test-pretui-field-error
      ...attributes
    >
      {{#if this.glyph}}
        <span
          class='pretui-field-error-glyph'
          aria-hidden='true'
          data-test-pretui-field-error-glyph={{this.severity}}
        >{{#if this.glyphIcon}}<this.glyphIcon width='16' height='16' />{{else}}{{this.glyphText}}{{/if}}</span>
      {{/if}}
      <span class='pretui-field-error-msg'>{{@issue.message}}</span>
      {{#if this.ruleId}}
        <Token @value={{this.ruleId}} class='pretui-field-error-rule' />
      {{/if}}
    </div>
    <style scoped>
      /* above Token's layer, so these win by layer order, not file order */
      @layer PretComponent, PretComposite;
      @layer PretComposite {
        /* The severity picks the text's ink and, where it has a glyph, the
           hue that fills it. */
        .pretui-field-error {
          /* the text is the severity's -ink, as on Input's error row */
          --_issue-ink: var(--destructive-ink);
          display: flex;
          align-items: flex-start;
          gap: var(--pretui-issue-gap, 5px);
          font-size: var(--text-ui-sm, 11.5px);
          line-height: 16px;
          font-weight: 500;
          color: var(--_issue-ink);
          min-width: 0;
        }
        .pretui-field-error[data-severity='warning'] {
          --pretui-issue-hue: var(--pretui-issue-warning, var(--warning, var(--boxel-warning)));
          --_issue-ink: var(--warning-ink);
        }
        .pretui-field-error[data-severity='info'] {
          --pretui-issue-hue: var(--pretui-issue-info, var(--pretui-info, var(--boxel-blue)));
          --_issue-ink: var(--info-ink);
        }
        .pretui-field-error-glyph {
          flex: none;
          width: 1rem;
          height: 1rem;
          border-radius: 50%;
          display: grid;
          place-items: center;
          font-size: var(--boxel-font-size-2xs);
          font-weight: 700;
          line-height: 1;
          background: var(--pretui-issue-hue);
          color: var(--pretui-on-neutral, var(--boxel-light));
        }
        /* the triangle is its own shape, so no disc behind it */
        .pretui-field-error[data-severity='warning'] .pretui-field-error-glyph {
          background: none;
          color: var(--pretui-issue-hue);
        }
        .pretui-field-error-msg {
          min-width: 0;
        }
        .pretui-field-error .pretui-field-error-rule {
          flex: none;
        }
      }
    </style>
  </template>
}
