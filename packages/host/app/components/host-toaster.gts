import { service } from '@ember/service';
import Component from '@glimmer/component';

import { Toaster, type ToastStore } from '@cardstack/pretui/components/toaster';

import { cssVar } from '@cardstack/boxel-ui/helpers';

import type AiAssistantPanelService from '../services/ai-assistant-panel-service';

interface Signature {
  Args: {
    store: ToastStore;
    label?: string;
  };
  Element: HTMLElement;
}

// With the Toaster's own padding (--boxel-sp) below its toasts, this puts a
// toast's bottom edge where the AI Assistant's toast puts its own. Keep the two
// in step with that toast's `bottom`.
const CHAT_BUTTON_CLEARANCE = 'var(--boxel-sp) + var(--container-button-size)';

// The AI Assistant panel's red, which reads on its purple.
const AI_PANEL_RED =
  'color-mix(in oklch, var(--boxel-danger) 55%, var(--boxel-light))';

// The least room beside the open AI Assistant panel the toasts sit in. With
// less, they sit over the panel instead of shrinking to nothing.
const MIN_ROOM_BESIDE_PANEL = '20rem';

// A card's title can be any length. Past this many lines it is cut off on
// screen, so a toast never outgrows the window and its dismiss control.
const TITLE_LINES = '3';

// The host app's toasts, in the AI Assistant toast's colors: bottom-right
// above the chat button, above the AI Assistant's toast while that shows, and
// left of the AI Assistant panel while that is open and leaves them room, so
// none of them overlap.
export default class HostToaster extends Component<Signature> {
  @service declare private aiAssistantPanelService: AiAssistantPanelService;

  private get offset() {
    let aiToastHeight = this.aiAssistantPanelService.toastHeight;
    return aiToastHeight > 0
      ? `calc(${CHAT_BUTTON_CLEARANCE} + ${aiToastHeight}px + var(--boxel-sp-xs))`
      : `calc(${CHAT_BUTTON_CLEARANCE})`;
  }

  private get inlineEndOffset() {
    let panelWidth = this.aiAssistantPanelService.panelWidth;
    if (panelWidth <= 0) {
      return undefined;
    }
    // The panel's width while the room beside it (100% is the viewport) is at
    // least MIN_ROOM_BESIDE_PANEL, else 0. Scaling the room's shortfall by
    // 1000 turns its sign into that step.
    return `max(0px, min(${panelWidth}px, (100% - ${panelWidth}px - ${MIN_ROOM_BESIDE_PANEL}) * 1000))`;
  }

  <template>
    <Toaster
      @store={{@store}}
      @label={{@label}}
      style={{cssVar
        background='var(--boxel-ai-purple)'
        foreground='var(--boxel-light)'
        destructive-ink=AI_PANEL_RED
        pretui-toaster-offset-block-end=this.offset
        pretui-toaster-offset-inline-end=this.inlineEndOffset
        pretui-toast-title-lines=TITLE_LINES
      }}
      data-theme='dark'
      ...attributes
    />
  </template>
}
