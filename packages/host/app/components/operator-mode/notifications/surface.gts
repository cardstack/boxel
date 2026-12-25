import type { TemplateOnlyComponent } from '@ember/component/template-only';

interface Signature {
  Blocks: { default: [] };
  Element: HTMLDivElement;
}

/** The dark face the panel and its toasts share. */
const NotificationSurface: TemplateOnlyComponent<Signature> = <template>
  <div class='surface' data-theme='dark' ...attributes>{{yield}}</div>
  <style scoped>
    .surface {
      /* The assistant panel's dark theme and scale, so the two read as one
           family (components/ai-assistant/panel.gts). */
      --foreground: var(--host-dark-ink);
      --ink-2: var(--host-dark-ink-2);
      --muted-foreground: var(--ink-2);
      --subtle-foreground: var(--host-dark-ink-3);
      --type-read: 0.875rem;
      --type-ui: 0.78125rem;
      --leading-ui: 1.125rem;
      --type-caption: 0.6875rem;
      --leading-caption: 1rem;
      --text-ui-xs: var(--type-caption);
      --text-ui-sm: var(--type-ui);
      --text-ui-md: var(--type-ui);
      --text-ui: var(--type-ui);
      --step-4: 0.25rem;
      --step-8: 0.5rem;
      --step-12: 0.75rem;
      --round-chip: 0.25rem;
      --round-row: 0.5rem;
      --background: var(--boxel-ai-purple);
      --card: var(--host-dark-card);
      --card-foreground: var(--foreground);
      --muted: var(--host-dark-inset);
      --hover: var(--host-dark-hover);
      --border: var(--host-dark-border);
      --border-strong: var(--host-dark-border-strong);
      --ring: var(--boxel-highlight);
      --primary: var(--boxel-highlight);
      --pretui-highlight-pill: var(--host-dark-pill);
      --pretui-seg-active-ink: var(--foreground);
      --notification-waiting: var(--host-waiting);
      --notification-row-height: 2.125rem;
      --notification-row-padding: 0.5rem;

      border-radius: 0.75rem;
      background-color: var(--boxel-ai-purple);
      box-shadow:
        0 0 0 1px var(--border-strong),
        var(--boxel-deep-box-shadow);
      color: var(--foreground);
      font-family: var(--boxel-font-family);
      font-size: var(--type-ui);
      line-height: var(--leading-ui);
    }
    /* a finger needs more than a pointer */
    @media (max-width: 40rem) {
      .surface {
        --pretui-button-h: 2.75rem;
        --notification-row-height: 2.75rem;
        --notification-row-padding: 0.8125rem;
      }
    }
  </style>
</template>;

export default NotificationSurface;
