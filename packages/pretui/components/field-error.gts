// Pretui — FieldError: the message line under a field, one per issue.
import Component from '@glimmer/component';
import { Token } from './token';
import { StatusIcon } from './status-icon';
import type { StatusIconTone } from './status-icon';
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

// Cue's icons. An error has none, so it stays apart from a warning or info
// without relying on color.
const SEVERITY_ICONS: Record<FormSeverity, StatusIconTone | undefined> = {
  error: undefined,
  warning: 'warning',
  info: 'info',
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
  get iconTone() {
    return SEVERITY_ICONS[this.severity];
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
      {{#if this.iconTone}}
        <StatusIcon
          @tone={{this.iconTone}}
          data-test-pretui-field-error-glyph={{this.severity}}
        />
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
          --_issue-ink: var(--warning-ink);
        }
        .pretui-field-error[data-severity='info'] {
          --_issue-ink: var(--info-ink);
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
