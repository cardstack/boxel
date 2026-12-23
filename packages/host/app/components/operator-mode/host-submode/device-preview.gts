import { service } from '@ember/service';
import { htmlSafe } from '@ember/template';
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';

import { LoadingOverlay } from '@cardstack/pretui/components/loading-overlay';
import { modifier } from 'ember-modifier';

import { VISITOR_PREVIEW_FRAME_NAME } from '@cardstack/host/lib/visitor-preview';
import type NetworkService from '@cardstack/host/services/network';

// Sizes in CSS pixels, the unit devices report their viewports in: an
// iPhone 15, an iPad Air and a common laptop window.
export const DEVICES = {
  phone: { label: 'Phone', width: 390, height: 844 },
  tablet: { label: 'Tablet', width: 820, height: 1180 },
  desktop: { label: 'Desktop', width: 1440, height: 900 },
} as const;

export type Device = keyof typeof DEVICES;

// The URL the frame loads: the card's own address on this origin, with
// `?hostModeOrigin=` naming the origin the card is served from, which makes
// the app render the page as host mode does rather than operator mode.
export function devicePreviewURL(
  cardURL: URL,
  appOrigin: string,
): string | undefined {
  if (!/^https?:$/.test(cardURL.protocol)) {
    return undefined;
  }
  let path = cardURL.pathname.replace(/\.json$/, '');
  return `${appOrigin}${path}?hostModeOrigin=${encodeURIComponent(
    cardURL.origin,
  )}`;
}

interface Signature {
  Element: HTMLElement;
  Args: {
    cardId: string | null;
    // `fill` draws the frame across the whole pane.
    device: Device | 'fill';
    // Shows the page as a visitor who isn't signed in sees it.
    visitor?: boolean;
  };
}

// Room around the device inside the pane, in rem.
const STAGE_PADDING_REM = 1.5;

// How often, and for how long, to look for the page's card after the frame
// loads. The app boots before it renders the card, so the load event alone
// would lift the overlay over a blank page.
const READY_POLL_MS = 100;
const READY_TIMEOUT_MS = 30_000;

// Shows the open card's page as a phone, tablet or desktop shows it. The
// page loads in an iframe at the device's true width, so its media queries
// and container queries both read that width, and the frame is scaled down
// to fit the pane, as Chrome's device toolbar does. A visitor's frame is
// named so that the app inside holds no session (`isVisitorPreview`).
export default class DevicePreview extends Component<Signature> {
  @service declare private network: NetworkService;

  @tracked private scale = 1;
  // The frame and src whose page has drawn its card. While it differs from
  // `loadKey`, the frame is still booting the app and the overlay covers it.
  @tracked private readyKey: string | undefined;

  private get loadKey() {
    return `${this.viewer} ${this.src}`;
  }

  private get isLoading() {
    return this.readyKey !== this.loadKey;
  }

  private get size() {
    let { device } = this.args;
    return device === 'fill' ? undefined : DEVICES[device];
  }

  private get width() {
    return this.size?.width ?? 0;
  }

  private get height() {
    return this.size?.height ?? 0;
  }

  private get label() {
    return this.size?.label ?? 'Full width';
  }

  private get frameName() {
    return this.args.visitor ? VISITOR_PREVIEW_FRAME_NAME : undefined;
  }

  private get viewer() {
    return this.args.visitor ? 'visitor' : 'author';
  }

  // A frame keeps the session it booted with, so a change of viewer draws
  // a new one.
  private get frameKeys() {
    return [this.viewer];
  }

  private get src(): string | undefined {
    let { cardId } = this.args;
    if (!cardId) {
      return undefined;
    }
    try {
      return devicePreviewURL(
        this.network.virtualNetwork.toURL(cardId),
        window.location.origin,
      );
    } catch {
      return undefined;
    }
  }

  private fit = modifier((stage: HTMLElement, [width, height]: number[]) => {
    if (!width || !height) {
      this.scale = 1;
      return;
    }
    let measure = () => {
      let rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
      let room = 2 * STAGE_PADDING_REM * rem;
      let caption =
        stage.querySelector<HTMLElement>('.caption')?.offsetHeight ?? 0;
      let scale = Math.min(
        1,
        (stage.clientWidth - room) / width,
        (stage.clientHeight - room - caption) / height,
      );
      this.scale = Math.max(0.1, Math.round(scale * 1000) / 1000);
    };
    measure();
    let observer = new ResizeObserver(measure);
    observer.observe(stage);
    return () => observer.disconnect();
  });

  // Lifts the overlay once the page in the frame has rendered its primary
  // card, or gives up after READY_TIMEOUT_MS so a page that never renders one
  // (an error page, say) is not hidden forever.
  private watchReady = modifier((frame: HTMLIFrameElement, [key]: string[]) => {
    let timer: number | undefined;
    let started = 0;
    let check = () => {
      let found = frame.contentDocument?.querySelector(
        '[data-host-mode-primary-card]',
      );
      if (found || Date.now() - started > READY_TIMEOUT_MS) {
        this.readyKey = key;
        return;
      }
      timer = window.setTimeout(check, READY_POLL_MS);
    };
    let onLoad = () => {
      window.clearTimeout(timer);
      started = Date.now();
      check();
    };
    frame.addEventListener('load', onLoad);
    return () => {
      frame.removeEventListener('load', onLoad);
      window.clearTimeout(timer);
    };
  });

  // The box takes the scaled size, so the layout around it sees the frame
  // as it looks; the frame inside keeps the device's size and is scaled.
  private get boxStyle() {
    if (!this.size) {
      return undefined;
    }
    let { width, height } = this.size;
    return htmlSafe(
      `width: ${width * this.scale}px; height: ${height * this.scale}px;`,
    );
  }

  private get frameStyle() {
    if (!this.size) {
      return undefined;
    }
    let { width, height } = this.size;
    return htmlSafe(
      `width: ${width}px; height: ${height}px; transform: scale(${this.scale});`,
    );
  }

  private get caption() {
    let parts = this.size
      ? [
          this.size.label,
          `${this.size.width} × ${this.size.height}`,
          `${Math.round(this.scale * 100)}%`,
        ]
      : [this.label];
    if (this.args.visitor) {
      parts.push('as a visitor who isn’t signed in');
    }
    return parts.join(' · ');
  }

  <template>
    <section
      class='device-preview {{unless this.size "fill"}}'
      aria-label='{{this.label}} preview'
      {{this.fit this.width this.height}}
      data-test-device-preview={{@device}}
      ...attributes
    >
      {{#if this.src}}
        <LoadingOverlay
          @open={{this.isLoading}}
          @label='Loading the page'
          @showLabel={{true}}
          class='device'
          style={{this.boxStyle}}
          data-test-device-preview-loading={{this.isLoading}}
        >
          {{#each this.frameKeys as |_key|}}
            <iframe
              src={{this.src}}
              name={{this.frameName}}
              title='The page at {{this.label}}'
              style={{this.frameStyle}}
              {{this.watchReady this.loadKey}}
              data-test-device-preview-frame
            />
          {{/each}}
        </LoadingOverlay>
        <p class='caption' data-test-device-preview-caption>{{this.caption}}</p>
      {{else}}
        <p class='empty' data-test-device-preview-empty>
          Open a card to preview its page.
        </p>
      {{/if}}
    </section>
    <style scoped>
      .device-preview {
        height: 100%;
        min-height: 0;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: var(--boxel-sp-xs);
        padding: 1.5rem;
        overflow: hidden;
      }
      .device {
        flex: none;
        position: relative;
        overflow: hidden;
        border-radius: var(--boxel-border-radius-lg);
        box-shadow: var(--boxel-deep-box-shadow);
        background-color: var(--boxel-light);
        /* The overlay's ink on the light page, whatever theme the bar has. */
        --card: var(--boxel-light);
        --foreground: var(--boxel-dark);
        --muted-foreground: var(--boxel-500);
      }
      iframe {
        position: absolute;
        top: 0;
        left: 0;
        border: 0;
        transform-origin: top left;
        background-color: var(--boxel-light);
      }
      .fill {
        padding: 0 0 var(--boxel-sp-xs);
      }
      .fill .device {
        flex: 1;
        align-self: stretch;
        border-radius: 0;
      }
      .fill iframe {
        width: 100%;
        height: 100%;
      }
      .caption,
      .empty {
        margin: 0;
        color: var(--boxel-300);
        font: var(--boxel-font-sm);
        font-variant-numeric: tabular-nums;
      }
    </style>
  </template>
}
