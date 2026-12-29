import type { TemplateOnlyComponent } from '@ember/component/template-only';

import { eq } from '@cardstack/pretui/helpers';

import { BoxelButton, CircleSpinner } from '@cardstack/boxel-ui/components';
import { cn } from '@cardstack/boxel-ui/helpers';
import {
  CheckMark,
  Exclamation,
  IconX,
  WarningTriangleFilled,
} from '@cardstack/boxel-ui/icons';

export type ApplyButtonState =
  | 'ready'
  | 'applying'
  | 'applied'
  | 'applied-with-error'
  | 'failed'
  | 'invalid'
  | 'canceled'
  | 'preparing';

interface Signature {
  Element: HTMLButtonElement | HTMLDivElement;
  Args: {
    state: ApplyButtonState;
    actionVerb?: string;
    isCompact?: boolean;
  };
  Blocks: {
    default: [];
  };
}

const AiAssistantApplyButton: TemplateOnlyComponent<Signature> = <template>
  <div
    class={{cn 'state-indicator' @state compact=@isCompact}}
    data-test-apply-state={{@state}}
    ...attributes
  >
    {{#if (eq @state 'ready')}}
      <BoxelButton @kind='primary' @size='auto' class='apply-button'>
        {{#if (has-block)}}
          {{yield}}
        {{else if @actionVerb}}
          {{@actionVerb}}
        {{else}}
          Run
        {{/if}}
      </BoxelButton>
    {{else if (eq @state 'applying')}}
      <CircleSpinner width='18' height='18' />
    {{else if (eq @state 'applied')}}
      <CheckMark width='16' height='16' />
    {{else if (eq @state 'applied-with-error')}}
      <WarningTriangleFilled width='20' height='20' />
    {{else if (eq @state 'failed')}}
      <Exclamation width='16' height='16' />
    {{else if (eq @state 'invalid')}}
      <WarningTriangleFilled width='20' height='20' />
    {{else if (eq @state 'canceled')}}
      <IconX width='10' height='10' />
    {{else if (eq @state 'preparing')}}
      {{#if @isCompact}}
        <CircleSpinner width='18' height='18' />
      {{else}}
        <BoxelButton
          @kind='secondary-dark'
          @size='auto'
          class='apply-button'
          tabindex='-1'
          disabled
        >
          Working…
        </BoxelButton>
      {{/if}}
    {{/if}}
  </div>
  <style scoped>
    .apply-button {
      --boxel-button-font: 600 var(--boxel-font-xs);
      padding: 3px 10px;
      min-width: inherit;
      min-height: inherit;
      height: 1.5rem;
      border-radius: inherit;
    }
    .apply-button:hover:not(:disabled),
    .apply-button:focus:not(:disabled) {
      --boxel-button-color: var(--boxel-highlight);
      filter: brightness(1.1);
    }
    .state-indicator {
      --icon-color: var(--boxel-dark);
      display: flex;
      justify-content: center;
      align-items: center;
      height: 1.5rem;
      background-color: var(--boxel-highlight);
      transition:
        width var(--boxel-transition),
        border-radius var(--boxel-transition);
    }
    .state-indicator.compact {
      flex-shrink: 0;
      order: 1;
    }
    .state-indicator.ready {
      border-radius: 100px;
      width: fit-content;
    }
    .state-indicator.applying {
      --icon-stroke-width: 5;
      width: 58px;
      border-radius: 100px;
    }
    .state-indicator.compact.applying,
    .state-indicator.compact.preparing {
      --icon-stroke-width: 5;
      width: 1rem;
      height: 1rem;
      min-width: 1rem;
      min-height: 1rem;
      padding: 0;
      border-radius: 50%;
      overflow: hidden;
    }

    /* The "Working…" pill with its animated gradient border only fits the
      full-size layout; compact mode renders a spinner instead, so keep all
      pill styling scoped to non-compact. */
    .state-indicator.preparing:not(.compact) {
      width: 78px;
      padding: 1px;
      border-radius: 100px;
    }
    .state-indicator.preparing .apply-button {
      --boxel-button-font: 600 0.625rem / calc(15 / 11) var(--boxel-font-family);
      --boxel-button-color: transparent;
      --boxel-button-text-color: var(--boxel-200);
      /* The theme's disabled-button tokens are light-theme values; on this
        always-dark pill they would paint an opaque light-gray capsule over
        the dark background and its gradient ring, so pin the disabled look
        to the pill's own transparent/dark styling. */
      --boxel-button-disabled-background: transparent;
      --boxel-button-disabled-foreground: var(--boxel-200);
      --boxel-button-disabled-border: 0;
      border: 0;
      min-width: 74px;
    }
    .state-indicator.preparing .apply-button:disabled {
      opacity: 1;
    }
    .state-indicator.preparing .apply-button:focus {
      filter: none;
      cursor: not-allowed;
    }
    .state-indicator.preparing:not(.compact)::before {
      content: '';
      position: absolute;
      top: -105px;
      left: -55px;
      width: 250px;
      height: 250px;
      background: conic-gradient(
        #ffcc8f 0deg,
        #ff3966 45deg,
        #ff309e 90deg,
        #aa1dc9 135deg,
        #d7fad6 180deg,
        #5fdfea 225deg,
        #3d83f2 270deg,
        #5145e8 315deg,
        #ffcc8f 360deg
      );
      z-index: -1;
      animation: spin 4s infinite linear;
    }

    .state-indicator.preparing:not(.compact)::after {
      content: '';
      position: absolute;
      top: 1px;
      left: 1px;
      right: 1px;
      bottom: 1px;
      background: var(--ai-bot-message-background-color);
      border-radius: inherit;
      z-index: -1;
    }

    .state-indicator.preparing:not(.compact) {
      position: relative;
      display: inline-block;
      border-radius: 3rem;
      color: white;
      background: var(--boxel-700);
      border: none;
      cursor: pointer;
      z-index: 1;
      overflow: hidden;
    }

    .state-indicator:not(.applying):not(.preparing):not(.ready):not(.compact) {
      width: 1.5rem;
      aspect-ratio: 1;
      border-radius: 50%;
    }
    .state-indicator.compact {
      width: 1rem;
      height: 1rem;
      min-width: 1rem;
      min-height: 1rem;
      padding: 0;
      aspect-ratio: 1;
      border-radius: 50%;
    }
    .state-indicator.compact.ready {
      visibility: hidden;
      pointer-events: none;
    }
    .state-indicator.compact svg {
      width: 10px;
      height: 10px;
    }
    .state-indicator.compact:is(.invalid, .applied-with-error) svg {
      width: 1rem;
      height: 1rem;
    }
    .state-indicator.failed {
      --icon-color: var(--boxel-light);
      background-color: var(--boxel-error-400);
      border-color: var(--boxel-error-400);
    }
    .state-indicator.canceled {
      --icon-color: var(--boxel-light);
      background-color: var(--boxel-450);
      border-color: var(--boxel-450);
    }
    .state-indicator.invalid,
    .state-indicator.applied-with-error {
      --icon-background-color: var(--boxel-warning-200);
      /* the triangle is its own shape, so no disc behind it */
      background-color: transparent;
    }

    @keyframes spin {
      to {
        transform: rotate(360deg);
      }
    }
  </style>
</template>;

export default AiAssistantApplyButton;
