import { on } from '@ember/modifier';
import { service } from '@ember/service';
import { htmlSafe } from '@ember/template';
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';

import { Alert } from '@cardstack/pretui/components/alert';
import { Button } from '@cardstack/pretui/components/button';
import { LoadingOverlay } from '@cardstack/pretui/components/loading-overlay';
import { modifier } from 'ember-modifier';

import { VISITOR_PREVIEW_FRAME_NAME } from '@cardstack/host/lib/visitor-preview';

import {
  HOST_MODE_TRAIL_MESSAGE,
  type HostModeTrailMessage,
} from '@cardstack/host/services/host-mode-state-service';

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
// the app render the page as host mode does rather than operator mode, and
// `?hostModeStack=` the cards stacked over it.
export function devicePreviewURL(
  cardURL: URL,
  appOrigin: string,
  stack: string[] = [],
): string | undefined {
  if (!/^https?:$/.test(cardURL.protocol)) {
    return undefined;
  }
  let path = cardURL.pathname.replace(/\.json$/, '');
  let params = new URLSearchParams({ hostModeOrigin: cardURL.origin });
  if (stack.length > 0) {
    params.set('hostModeStack', JSON.stringify(stack));
  }
  return `${appOrigin}${path}?${params}`;
}

interface Signature {
  Element: HTMLElement;
  Args: {
    primaryCardId: string | null;
    stack: string[];
    // `fill` draws the frame across the whole pane.
    device: Device | 'fill';
    // A change draws the page in a new frame, which opens on the cards the
    // last one had open.
    reloadKey?: number;
    // Called with the cards the page in the frame has open, when a person
    // opens or closes one there.
    onNavigate: (primaryCardId: string | null, stack: string[]) => void;
    // Shows the page as a visitor who isn't signed in sees it.
    visitor?: boolean;
    // Changes when what a visitor may see could have changed, which draws
    // the visitor's frame again.
    visitorAccessKey?: string;
    // Offered when there is no card to preview.
    openInteractSubmode: () => void;
  };
}

// Room around the device inside the pane, in rem.
const STAGE_PADDING_REM = 1.5;

// How often, and for how long, to look for the page's card after the frame
// loads. The app boots before it renders the card, so the load event alone
// would lift the overlay over a blank page.
const READY_POLL_MS = 100;
const READY_TIMEOUT_MS = 30_000;

// The events a click in the frame passes to the frame element, so a menu or
// popover open over the pane closes as it does on a click anywhere else: a
// click inside a frame never reaches this document.
const FORWARDED_EVENTS = ['pointerdown', 'mousedown', 'click'] as const;

// Shows the open card's page as the site shows it, across the pane or as a
// phone, tablet or desktop shows it. The page loads in an iframe at the
// device's true width, so its media queries and container queries both read
// that width, and the frame is scaled down to fit the pane, as Chrome's
// device toolbar does. One frame serves every size, so a change of size keeps
// the page where it was. A visitor's frame is named so that the app inside
// holds no session (`isVisitorPreview`).
export default class DevicePreview extends Component<Signature> {
  @service declare private network: NetworkService;

  @tracked private scale = 1;
  // The `loadKey` whose page has drawn its card. While it differs from
  // `loadKey`, the frame is still booting the app and the overlay covers it.
  @tracked private readyKey: string | undefined;
  // The `loadKey` whose page never drew a card before READY_TIMEOUT_MS.
  @tracked private failedKey: string | undefined;
  // Bumped by Try again, to draw a new frame.
  @tracked private attempt = 0;
  // The cards the page in a frame last said it has open, as a src, and the
  // src that frame was given then. A new frame starts from the current
  // cards, not from the src an earlier frame was given.
  @tracked private reported:
    | { frameKey: string; src: string; frameSrc: string }
    | undefined;

  // Each frame is drawn under its own key. A frame keeps the session it
  // booted with, so a change of viewer draws a new one, and so does a change
  // to what a visitor may see that the realm sends no event for.
  private get frameKey() {
    let viewer = this.args.visitor
      ? `visitor ${this.args.visitorAccessKey ?? ''}`
      : 'author';
    return `${this.attempt} ${this.args.reloadKey ?? 0} ${viewer}`;
  }

  private get frameKeys() {
    return [this.frameKey];
  }

  private get loadKey() {
    return `${this.frameKey} ${this.frameSrc}`;
  }

  private get isLoading() {
    return this.readyKey !== this.loadKey && !this.didFail;
  }

  private get frameName() {
    return this.args.visitor ? VISITOR_PREVIEW_FRAME_NAME : undefined;
  }

  private get didFail() {
    return this.failedKey === this.loadKey;
  }

  private retry = () => {
    this.attempt++;
  };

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
    return this.size?.label ?? 'Fill the pane';
  }

  private srcFor(primaryCardId: string | null, stack: string[]) {
    if (!primaryCardId) {
      return undefined;
    }
    try {
      return devicePreviewURL(
        this.network.virtualNetwork.toURL(primaryCardId),
        window.location.origin,
        stack,
      );
    } catch {
      return undefined;
    }
  }

  private get src(): string | undefined {
    return this.srcFor(this.args.primaryCardId, this.args.stack);
  }

  // A card opened in the frame comes back here as `src`. The frame already
  // shows it, so it keeps the src it has: a new one would load the page again.
  private get frameSrc(): string | undefined {
    let { src, reported } = this;
    return reported?.frameKey === this.frameKey && reported.src === src
      ? reported.frameSrc
      : src;
  }

  private forwardClicks = modifier((frame: HTMLIFrameElement) => {
    let doc: Document | null = null;
    let forward = (event: Event) => {
      frame.dispatchEvent(new Event(event.type, { bubbles: true }));
    };
    let detach = () => {
      for (let type of FORWARDED_EVENTS) {
        doc?.removeEventListener(type, forward, true);
      }
      doc = null;
    };
    // Each page the frame loads has a document of its own.
    let attach = () => {
      detach();
      doc = frame.contentDocument;
      for (let type of FORWARDED_EVENTS) {
        doc?.addEventListener(type, forward, true);
      }
    };
    frame.addEventListener('load', attach);
    attach();
    return () => {
      frame.removeEventListener('load', attach);
      detach();
    };
  });

  private followFrame = modifier((frame: HTMLIFrameElement) => {
    let onMessage = (event: MessageEvent) => {
      let data = event.data as Partial<HostModeTrailMessage> | undefined;
      if (
        event.source !== frame.contentWindow ||
        event.origin !== window.location.origin ||
        data?.type !== HOST_MODE_TRAIL_MESSAGE
      ) {
        return;
      }
      // A page that holds no card, such as a not-found page, has no trail to
      // follow: the pane keeps the frame and the trail keeps its last card.
      let primaryCardId = data.primaryCardId;
      if (!primaryCardId) {
        return;
      }
      let stack = data.stack ?? [];
      let src = this.srcFor(primaryCardId, stack);
      let frameSrc = frame.getAttribute('src');
      if (src && frameSrc) {
        this.reported = { frameKey: this.frameKey, src, frameSrc };
      }
      this.args.onNavigate(primaryCardId, stack);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  });

  private fit = modifier((stage: HTMLElement, [width, height]: number[]) => {
    if (!width || !height) {
      this.scale = 1;
      return;
    }
    let measure = () => {
      let rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
      let room = 2 * STAGE_PADDING_REM * rem;
      let caption =
        stage.querySelector<HTMLElement>('[data-device-preview-caption]')
          ?.offsetHeight ?? 0;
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
  // card. A page that renders none by READY_TIMEOUT_MS, such as one whose
  // request failed, ends in a state that says so and offers to load it again.
  private watchReady = modifier((frame: HTMLIFrameElement, [key]: string[]) => {
    let timer: number | undefined;
    let started = 0;
    let check = () => {
      let found = frame.contentDocument?.querySelector(
        '[data-host-mode-primary-card]',
      );
      if (found) {
        this.readyKey = key;
        return;
      }
      if (Date.now() - started > READY_TIMEOUT_MS) {
        this.failedKey = key;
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
    // The modifier runs again whenever `loadKey` is recomputed, which can be
    // after the frame has loaded, so it starts looking without a load event.
    onLoad();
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

  // Fill has no caption of its own: the page fills the pane as host mode
  // always has.
  private get caption() {
    let parts = this.size
      ? [
          this.size.label,
          `${this.size.width} × ${this.size.height}`,
          `${Math.round(this.scale * 100)}%`,
        ]
      : [];
    if (this.args.visitor) {
      // "Fill the pane" is the picker's command; the caption describes
      // what is on screen.
      if (!this.size) {
        parts.push('Full width');
      }
      parts.push('as a visitor who isn’t signed in');
    }
    return parts.length ? parts.join(' · ') : undefined;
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
          {{#each this.frameKeys key='@identity'}}
            <iframe
              src={{this.frameSrc}}
              name={{this.frameName}}
              title='The page at {{this.label}}'
              style={{this.frameStyle}}
              {{this.watchReady this.loadKey}}
              {{this.followFrame}}
              {{this.forwardClicks}}
              data-test-device-preview-frame
            />
          {{/each}}
          {{#if this.didFail}}
            <div class='failed' data-test-device-preview-failed>
              <Alert @tone='warning' @title="This page didn't load">
                <:default>It may be offline, or slow to answer.</:default>
                <:action>
                  <Button
                    @tone='neutral'
                    @appearance='outlined'
                    {{on 'click' this.retry}}
                    data-test-device-preview-retry
                  >Try again</Button>
                </:action>
              </Alert>
            </div>
          {{/if}}
        </LoadingOverlay>
        {{#if this.caption}}
          <p
            class='caption'
            data-device-preview-caption
            data-test-device-preview-caption
          >{{this.caption}}</p>
        {{/if}}
      {{else}}
        <div class='empty' data-test-device-preview-empty>
          <p>Open a card to preview its page.</p>
          <Button
            @tone='neutral'
            @appearance='outlined'
            {{on 'click' @openInteractSubmode}}
            data-test-switch-to-interact
          >View in Interact mode</Button>
        </div>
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
      .failed {
        position: absolute;
        inset: 0;
        display: flex;
        align-items: center;
        justify-content: center;
        padding: var(--boxel-sp-lg);
        background-color: var(--boxel-light);
      }
      .fill {
        padding: 0;
      }
      .fill .device {
        flex: 1;
        align-self: stretch;
        border-radius: 0;
        box-shadow: none;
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
      .empty {
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: var(--boxel-sp-sm);
        /* The pane is dark, whatever theme the app has. */
        --background: var(--boxel-dark);
        --foreground: var(--boxel-light);
        --muted-foreground: var(--boxel-300);
        --border: var(--boxel-500);
      }
      .empty p {
        margin: 0;
      }
    </style>
  </template>
}
