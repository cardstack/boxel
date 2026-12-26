import { registerDestructor } from '@ember/destroyable';
import type Owner from '@ember/owner';
import Service from '@ember/service';
import { tracked } from '@glimmer/tracking';

import window from 'ember-window-mock';

const CHANNEL = 'boxel-notifications';
// How long a hidden tab waits for a visible one to speak up.
const ANSWER_WITHIN_MS = 200;
const SHOWN_KEY = 'boxel-notifications-shown';
const REMEMBER = 100;

export interface Banner {
  // One banner per key: a later one takes the place of an earlier one.
  key: string;
  rev: number;
  title: string;
  body: string;
  // Alert again, rather than replace the earlier banner quietly.
  again: boolean;
  onClick: () => void;
}

// The browser's own notifications, and what this browser's Boxel tabs have to
// agree on before one of them shows a banner: that none of them is on screen,
// and which one shows it.
export default class DesktopNotificationsService extends Service {
  @tracked permission: NotificationPermission | 'unsupported' =
    'Notification' in globalThis ? Notification.permission : 'unsupported';

  private channel = new BroadcastChannel(CHANNEL);
  private banners = new Map<string, Notification>();

  constructor(owner: Owner) {
    super(owner);
    this.channel.addEventListener('message', ({ data }) => {
      if (data?.ask && this.isTabVisible) {
        this.channel.postMessage({ visible: data.ask });
      }
    });
    registerDestructor(this, () => this.channel.close());
  }

  get isTabVisible(): boolean {
    return document.visibilityState === 'visible';
  }

  enable = async () => {
    this.permission = await Notification.requestPermission();
  };

  /** Whether any Boxel tab of this browser is on screen. Asked afresh each
   * time, so a tab that crashed can't be counted as visible. */
  async isAnyTabVisible(): Promise<boolean> {
    if (this.isTabVisible) {
      return true;
    }
    let ask = crypto.randomUUID();
    return await new Promise((resolve) => {
      let finish = (visible: boolean) => {
        clearTimeout(timer);
        this.channel.removeEventListener('message', onMessage);
        resolve(visible);
      };
      let onMessage = ({ data }: MessageEvent) => {
        if (data?.visible === ask) {
          finish(true);
        }
      };
      let timer = setTimeout(() => finish(false), ANSWER_WITHIN_MS);
      this.channel.addEventListener('message', onMessage);
      this.channel.postMessage({ ask });
    });
  }

  /** Shows the banner, unless another tab already has. */
  async show(banner: Banner): Promise<void> {
    if (this.permission !== 'granted') {
      return;
    }
    await navigator.locks.request(CHANNEL, async () => {
      let shown = readShown();
      if ((shown.get(banner.key) ?? 0) >= banner.rev) {
        return;
      }
      shown.delete(banner.key);
      shown.set(banner.key, banner.rev);
      window.localStorage.setItem(
        SHOWN_KEY,
        JSON.stringify([...shown].slice(-REMEMBER)),
      );
      let notification = new Notification(banner.title, {
        body: banner.body,
        tag: banner.key,
        renotify: banner.again,
      } as NotificationOptions);
      notification.onclick = () => {
        window.focus();
        notification.close();
        banner.onClick();
      };
      this.banners.set(banner.key, notification);
    });
  }

  close(key: string): void {
    this.banners.get(key)?.close();
    this.banners.delete(key);
  }
}

function readShown(): Map<string, number> {
  try {
    return new Map(JSON.parse(window.localStorage.getItem(SHOWN_KEY) ?? '[]'));
  } catch {
    return new Map();
  }
}

declare module '@ember/service' {
  interface Registry {
    'desktop-notifications': DesktopNotificationsService;
  }
}
