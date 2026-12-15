import { on } from '@ember/modifier';
import { service } from '@ember/service';
import Component from '@glimmer/component';

import { Button } from '@cardstack/pretui/components/button';

import { getMatrixUsername } from '@cardstack/runtime-common/matrix-client';

import type BoxelConnectService from '@cardstack/host/services/boxel-connect';

// The Boxel bar on a site that lets visitors connect their Boxel account:
// Sign in, or who is connected and Disconnect. Drawn only on a site, never
// inside Boxel itself.
export default class BoxelConnectBar extends Component {
  @service('boxel-connect') declare private boxelConnect: BoxelConnectService;

  private get shown() {
    return (
      this.boxelConnect.isEnabled && this.boxelConnect.status !== 'unavailable'
    );
  }

  private get connected() {
    return this.boxelConnect.status === 'connected';
  }

  private get username() {
    let user = this.boxelConnect.user;
    return user ? getMatrixUsername(user) : undefined;
  }

  private get signInLabel() {
    return this.boxelConnect.status === 'sign-in-again'
      ? 'Sign in again'
      : 'Sign in with Boxel';
  }

  private signIn = () => this.boxelConnect.signIn();
  private disconnect = () => this.boxelConnect.disconnect();

  <template>
    {{#if this.shown}}
      <aside
        class='boxel-connect-bar'
        aria-label='Boxel account'
        data-test-boxel-connect-bar
      >
        {{#if this.connected}}
          <span
            class='user'
            title={{this.username}}
            data-test-boxel-connect-user
          >{{this.username}}</span>
          <span class='separator' aria-hidden='true'>·</span>
          <Button
            @tone='neutral'
            @appearance='outlined'
            @size='s'
            aria-label='Disconnect Boxel account'
            {{on 'click' this.disconnect}}
            data-test-boxel-connect-disconnect
          >Disconnect</Button>
        {{else}}
          {{#if this.boxelConnect.error}}
            <span class='error' role='alert' data-test-boxel-connect-error>
              {{this.boxelConnect.error}}
            </span>
          {{/if}}
          <Button
            @tone='primary'
            @appearance='accent'
            @size='s'
            {{on 'click' this.signIn}}
            data-test-boxel-connect-sign-in
          >{{this.signInLabel}}</Button>
        {{/if}}
      </aside>
    {{/if}}
    <style scoped>
      .boxel-connect-bar {
        position: fixed;
        top: var(--boxel-sp-xs);
        right: var(--boxel-sp-xs);
        z-index: var(--boxel-layer-floating-button);
        display: flex;
        align-items: center;
        gap: var(--boxel-sp-xs);
        max-width: calc(100% - 2 * var(--boxel-sp-xs));
        padding: var(--boxel-sp-4xs) var(--boxel-sp-4xs) var(--boxel-sp-4xs)
          var(--boxel-sp-sm);
        background-color: var(--card);
        color: var(--card-foreground);
        border: 1px solid var(--border);
        border-radius: var(--boxel-border-radius-pill);
        box-shadow: var(--boxel-box-shadow);
        font: var(--boxel-font-sm);
      }
      .user {
        font-weight: 600;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .separator {
        color: var(--muted-foreground);
      }
      .error {
        color: var(--destructive-ink);
        font: var(--boxel-font-xs);
      }
    </style>
  </template>
}
