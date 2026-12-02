// What the key page says about an OAuth key, as the first rows of its
// details, from the key listing. A connection names the app it signs in through and says when it
// has stopped working: a sign-in the service expired or revoked, which its
// owner fixes by signing in again (Reconnect); a shared app a realm
// administrator replaced with another app for the same service, which its
// owner also fixes by signing in again, through the new app; or an app that
// needs an administrator, which its owner can't fix themselves. A client gives its
// client id and who signs in through it, and says when the service has
// refused its secret, which replacing the secret fixes. Each row is a Pret UI
// Item led by its icon, as the tile's other rows are.
import { fn } from '@ember/helper';
import { on } from '@ember/modifier';
import type { TemplateOnlyComponent } from '@ember/component/template-only';

import { Alert } from '@cardstack/pretui/components/alert';
import { Item } from '@cardstack/pretui/components/item';

import { Button } from '@cardstack/pretui/components/button';
import KeyRound from '@cardstack/boxel-icons/key-round';
import RectangleEllipsis from '@cardstack/boxel-icons/rectangle-ellipsis';
import RefreshCw from '@cardstack/boxel-icons/refresh-cw';
import { eq } from '@cardstack/pretui/helpers';

import type { UserKey } from './context.ts';

interface Signature {
  Args: {
    key: UserKey;
    onReconnect: (key: UserKey) => void;
  };
}

const OAuthKeyStatus: TemplateOnlyComponent<Signature> = <template>
  {{#if @key.oauth.connection}}
    <Item class='row' @size='s' @alignStart={{true}} data-test-oauth-connection>
      <:leading><KeyRound class='row-icon' aria-hidden='true' /></:leading>
      <:default>
        <p class='row-text' data-test-oauth-connection-client>Signs in with
          {{#if @key.oauth.connection.client.label}}
            <strong>{{@key.oauth.connection.client.label}}</strong>
          {{else}}
            an app that is no longer available
          {{/if}}
        </p>
      </:default>
    </Item>
    {{#if (eq @key.oauth.connection.status 'rejected')}}
      <Alert @tone='danger' role='status' data-test-oauth-status='rejected'>
        <:default>Your sign-in expired or was cancelled on the site. Sign in
          again to keep using this account.</:default>
        <:action><Button
            class='action'
            @variant='secondary'
            @size='xs'
            aria-describedby='key-name-{{@key.id}}'
            data-test-key-reconnect
            {{on 'click' (fn @onReconnect @key)}}
          ><RefreshCw
              class='action-icon'
              aria-hidden='true'
            />Reconnect</Button></:action>
      </Alert>
    {{else if (eq @key.oauth.connection.status 'app-replaced')}}
      <Alert
        @tone='warning'
        role='status'
        data-test-oauth-status='app-replaced'
      >
        <:default>A realm administrator replaced the app this account signs in
          with. Sign in again through the new app to keep using this account.</:default>
        <:action><Button
            class='action'
            @variant='secondary'
            @size='xs'
            aria-describedby='key-name-{{@key.id}}'
            data-test-key-reconnect
            {{on 'click' (fn @onReconnect @key)}}
          ><RefreshCw
              class='action-icon'
              aria-hidden='true'
            />Reconnect</Button></:action>
      </Alert>
    {{else if (eq @key.oauth.connection.status 'needs-admin')}}
      <Alert
        @tone='warning'
        role='status'
        data-test-oauth-status='needs-admin'
      >The app this account signs in with needs its owner to fix it. Ask whoever
        added the app.</Alert>
    {{/if}}
  {{else if @key.oauth.client}}
    <Item class='row' @size='s' @alignStart={{true}} data-test-oauth-client>
      <:leading><RectangleEllipsis
          class='row-icon'
          aria-hidden='true'
        /></:leading>
      <:default>
        <p class='row-text'>Client ID
          <span
            class='code'
            data-test-oauth-client-id
          >{{@key.oauth.client.clientId}}</span>
          {{#if (eq @key.oauth.client.grantType 'client_credentials')}}
            <span class='muted' data-test-oauth-client-grant>· Signs in as
              itself, with no person’s account</span>
          {{/if}}
        </p>
      </:default>
    </Item>
    {{#if (eq @key.oauth.client.state 'broken')}}
      <Alert @tone='danger' role='status' data-test-oauth-status='broken'>The
        site refused this app’s secret. Replace it with the app’s current
        secret.</Alert>
    {{/if}}
  {{/if}}
  <style scoped>
    .row {
      --pretui-item-gap: var(--boxel-sp-xs);
      font-size: inherit;
      letter-spacing: normal;
    }
    .row-icon {
      width: 0.875rem;
      height: 0.875rem;
      margin-top: 0.1875rem;
      color: var(--muted-foreground);
    }
    .row-text {
      margin: 0;
      overflow-wrap: anywhere;
    }
    .row-text strong {
      font-weight: 600;
    }
    .code {
      font-family: var(--boxel-monospace-font-family);
    }
    .muted {
      color: var(--muted-foreground);
    }
    .action {
      --pretui-button-gap: var(--boxel-sp-5xs, 0.25rem);
    }
    .action-icon {
      width: 0.75rem;
      height: 0.75rem;
    }
  </style>
</template>;

export default OAuthKeyStatus;
