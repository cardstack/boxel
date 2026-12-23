import { service } from '@ember/service';
import { htmlSafe } from '@ember/template';
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';

import { LoadingOverlay } from '@cardstack/pretui/components/loading-overlay';
import { modifier } from 'ember-modifier';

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
    device: Device;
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
// to fit the pane, as Chrome's device toolbar does.
export default class DevicePreview extends Component<Signature> {
  @service declare private network: NetworkService;

  @tracked private scale = 1;
  // The src whose page has drawn its card. While it differs from `src`, the
  // frame is still booting the app and the overlay covers it.
  @tracked private readySrc: string | undefined;

  private get isLoading() {
    return this.readySrc !== this.src;
  }

  private get size() {
    return DEVICES[this.args.device];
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
  private watchReady = modifier((frame: HTMLIFrameElement, [src]: string[]) => {
    let timer: number | undefined;
    let started = 0;
    let check = () => {
      let found = frame.contentDocument?.querySelector(
        '[data-host-mode-primary-card]',
      );
      if (found || Date.now() - started > READY_TIMEOUT_MS) {
        this.readySrc = src;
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
    let { width, height } = this.size;
    return htmlSafe(
      `width: ${width * this.scale}px; height: ${height * this.scale}px;`,
    );
  }

  private get frameStyle() {
    let { width, height } = this.size;
    return htmlSafe(
      `width: ${width}px; height: ${height}px; transform: scale(${this.scale});`,
    );
  }

  private get caption() {
    let { label, width, height } = this.size;
    return `${label} · ${width} × ${height} · ${Math.round(this.scale * 100)}%`;
  }

  <template>
    <section
      class='device-preview'
      aria-label='{{this.size.label}} preview'
      {{this.fit this.size.width this.size.height}}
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
          <iframe
            src={{this.src}}
            title='The page on a {{this.size.label}}'
            style={{this.frameStyle}}
            {{this.watchReady this.src}}
            data-test-device-preview-frame
          />
        </LoadingOverlay>
        <p class='caption' data-test-device-preview-caption>{{this.caption}}</p>
      {{else}}
        <p class='empty' data-test-device-preview-empty>
          Open a card to preview its page on a
          {{this.size.label}}.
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
