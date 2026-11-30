import { click, fillIn, render, settled, waitFor } from '@ember/test-helpers';
import { module, test } from 'qunit';
import { setupRenderingTest } from 'ember-qunit';

import AccountList from '../../src/accounts/account-list.gts';
import { Changes } from '../../src/credentials/changes.ts';
import { AccountFrame } from '../../src/security/account-frame.js';

// The account list the app's account menu frames, drawn from an
// `AccountFrame` whose accounts and sessions are stand-ins: a row per other
// account, and each row's states as a switch goes.

const EMERY = '@emery.clark:example.test';
const MINA = '@mina.rowe:example.test';

module('Integration | account list', function (hooks) {
  setupRenderingTest(hooks);

  function setup({
    mint = async () => ({ loginToken: 'a-login-token' }),
  }: { mint?: () => Promise<{ loginToken: string }> } = {}) {
    let sent: any[] = [];
    let changes = new Changes();
    let frame = new AccountFrame({
      appOrigin: 'https://app.example.test',
      parent: {},
      send: (message: object) => sent.push(message),
      config: {},
      accounts: {
        otherAccounts: () => [
          { user: EMERY, displayName: 'Emery Clark', needsPassword: false },
          { user: MINA, displayName: 'Mina Rowe', needsPassword: true },
        ],
        switchToKept: async (_config: unknown, user: string) => ({
          token: `${user}-token`,
          user,
        }),
        adoptSession: () => undefined,
        rememberDisplayName: () => undefined,
      },
      session: {
        signInWithPassword: async () => ({ token: 'new', user: MINA }),
        loginToken: mint,
      },
      onChange: changes.bump,
      slowMs: 0,
    });
    frame.ready();
    return { frame, changes, sent };
  }

  test('it draws a row for each other account, and an account that needs its password says so', async function (assert) {
    let { frame, changes } = setup();
    await render(
      <template>
        <AccountList @frame={{frame}} @changes={{changes}} />
      </template>,
    );
    assert
      .dom(`[data-test-secure-account-row="${EMERY}"]`)
      .includesText('Emery Clark');
    assert.dom(`[data-test-secure-account-row="${EMERY}"]`).includesText(EMERY);
    assert
      .dom(
        `[data-test-secure-account-row="${MINA}"] [data-test-secure-account-needs-password]`,
      )
      .hasText('Password needed');
    assert
      .dom('[data-test-secure-account-remove]')
      .doesNotExist('the menu offers no Remove');
  });

  test('a row being switched to shows a spinner, then that it can take a minute', async function (assert) {
    let release!: () => void;
    let { frame, changes, sent } = setup({
      mint: () =>
        new Promise((resolve) => {
          release = () => resolve({ loginToken: 'a-login-token' });
        }),
    });
    await render(
      <template>
        <AccountList @frame={{frame}} @changes={{changes}} />
      </template>,
    );
    let switching = click(`[data-test-secure-account="${EMERY}"]`);
    await waitFor('[data-test-secure-account-switching]');
    assert.dom('[data-test-secure-account-switching]').hasText('Switching…');
    await waitFor('[data-test-secure-account-slow]');
    assert
      .dom('[data-test-secure-account-slow]')
      .hasText('This can take up to a minute');
    release();
    await switching;
    await settled();
    assert.deepEqual(sent.at(-1).type, 'handoff');
  });

  test('a password-needed row opens in place to a password field and Sign in', async function (assert) {
    let { frame, changes, sent } = setup();
    await render(
      <template>
        <AccountList @frame={{frame}} @changes={{changes}} />
      </template>,
    );
    await click(`[data-test-secure-account="${MINA}"]`);
    assert
      .dom(`[data-test-secure-account-row="${MINA}"]`)
      .hasAttribute('data-state', 'password');
    assert
      .dom(`[data-test-secure-account="${MINA}"]`)
      .hasAttribute('aria-expanded', 'true');
    assert.dom(`[data-test-secure-account-sign-in="${MINA}"]`).isDisabled();
    await fillIn(`[data-test-secure-account-password="${MINA}"]`, 'a-password');
    await click(`[data-test-secure-account-sign-in="${MINA}"]`);
    assert.strictEqual(sent.at(-1).type, 'handoff');
  });
});
