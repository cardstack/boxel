import Component from '@glimmer/component';

import { modifier } from 'ember-modifier';

import ENV from '@cardstack/host/config/environment';
import {
  accountListURL,
  readAccountListMessage,
  type AccountListMessage,
} from '@cardstack/host/lib/account-list';
import { isTrustedMessageOrigin } from '@cardstack/host/utils/trusted-message-origin';

// Hosts the secure origin's list of the other accounts this browser can
// switch to (see `lib/account-list.ts`). The frame takes the height of its
// list, which is empty, and so takes no room, when there is no other
// account. This page tells it which account is signed in here, so the list
// leaves that one out and keeps its display name for when it is set aside;
// it hears back only what the list says, from the frame alone.

interface Signature {
  Element: HTMLDivElement;
  Args: {
    user: string;
    displayName?: string;
    onMessage: (message: AccountListMessage) => void;
  };
}

export default class AccountListFrame extends Component<Signature> {
  <template>
    <div class='account-list' data-test-account-list-frame ...attributes>
      <iframe
        class='account-list-frame'
        src={{this.src}}
        title='Other accounts'
        referrerpolicy='no-referrer'
        allow='clipboard-write'
        {{this.connect @user @displayName}}
      ></iframe>
    </div>
    <style scoped>
      .account-list {
        display: block;
        width: 100%;
        height: 0;
      }
      .account-list-frame {
        display: block;
        width: 100%;
        height: 100%;
        border: 0;
        background: transparent;
        color-scheme: dark;
      }
    </style>
  </template>

  // The list has said it is listening, so a change of account is sent at
  // once.
  private ready = false;

  private get src() {
    return accountListURL(ENV.secureOriginURL, window.location.origin);
  }

  private connect = modifier(
    (
      frame: HTMLIFrameElement,
      [user, displayName]: [string, string | undefined],
    ) => {
      let container = frame.parentElement!;
      let secureOrigin = new URL(ENV.secureOriginURL).origin;
      let sendProfile = () =>
        frame.contentWindow?.postMessage(
          { type: 'profile', user, displayName: displayName ?? '' },
          secureOrigin,
        );
      // Script in this page can dispatch a MessageEvent of its own that names
      // any origin and source; only one the browser delivered is the frame's.
      let onMessage = (event: MessageEvent) => {
        if (
          !event.isTrusted ||
          event.source !== frame.contentWindow ||
          !isTrustedMessageOrigin(event.origin, ENV.secureOriginURL)
        ) {
          return;
        }
        let message = readAccountListMessage(event.data);
        if (!message) {
          return;
        }
        if (message.type === 'ready') {
          this.ready = true;
          sendProfile();
        } else if (message.type === 'resize') {
          container.style.height = `${message.height}px`;
        }
        this.args.onMessage(message);
      };
      window.addEventListener('message', onMessage);
      // A change of account or name while the list is up.
      if (this.ready) {
        sendProfile();
      }
      return () => window.removeEventListener('message', onMessage);
    },
  );
}
