import {
  click,
  fillIn,
  find,
  render,
  settled,
  triggerEvent,
  waitFor,
  waitUntil,
} from '@ember/test-helpers';
import { setupRenderingTest } from 'ember-qunit';
import { module, test } from 'qunit';

import {
  INVALID_EMAIL,
  USERNAME_REFUSED,
} from '../../src/security/registration.ts';
import { navigation } from '../../src/shell/navigation.js';
import Register from '../../src/shell/register/register.gts';
import VerifyEmail from '../../src/shell/register/verify-email.gts';
import {
  interactiveAuth,
  secureSession,
  setupFormSubmits,
  setupMockServers,
  setupPageAddress,
  type Answer,
  type MockServers,
} from '../helpers/mock-servers.ts';
import { leaveField } from '../helpers/leave-field.ts';
import { fieldNames } from '../helpers/field-names.ts';
import { assertEnterSubmits } from '../helpers/implicit-submission.ts';
import {
  setupTelemetrySecretsCheck,
  stringsIn,
} from '../helpers/telemetry-secrets.ts';

const STORAGE_KEY = 'boxel-secure-session';
const PASSWORD = 'mypassword1!';
const OPEN_FLOWS = [{ stages: ['m.login.email.identity', 'm.login.dummy'] }];
const CLI = {
  url: 'http://127.0.0.1:4567/callback',
  state: 'cli-state-0123456789abcdef',
};

const field = (name: string) => `[data-test-secure-field="${name}"]`;
const error = (name: string) =>
  `${field(name)} :is([data-test-pretui-text-control-error], [data-test-boxel-input-group-error-message])`;

// A Matrix server that lets anyone register once their email is validated,
// which it is once `validated()` is called.
function openServer(servers: MockServers) {
  let emailValidated = false;
  servers.realmServer('GET _secure-origin', () => ({
    data: { attributes: { matrixServerName: 'localhost' } },
  }));
  servers.matrix('GET register/available', () => ({ available: true }));
  servers.matrix('POST register/email/requestToken', () => ({ sid: 'sid-1' }));
  servers.matrix('POST register', (body) => {
    let auth = body.auth;
    if (!auth) {
      return interactiveAuth([], OPEN_FLOWS);
    }
    if (auth.type === 'm.login.email.identity' && emailValidated) {
      return { user_id: '@new-user:localhost', access_token: 'reg-token' };
    }
    return interactiveAuth([], OPEN_FLOWS);
  });
  servers.matrix(
    `PUT profile/${encodeURIComponent('@new-user:localhost')}/displayname`,
    () => ({}),
  );
  servers.matrix('POST logout', () => ({}));
  return {
    validated() {
      emailValidated = true;
    },
  };
}

async function fillRegistration(password = PASSWORD) {
  await fillIn('[data-test-name-field]', 'New User');
  await fillIn('[data-test-email-field]', 'new-user@example.com');
  await fillIn('[data-test-username-field] input', 'new-user');
  await leaveField(
    '[data-test-username-field] input',
    '[data-test-password-field]',
  );
  await waitFor('[data-test-username-available]');
  await fillIn('[data-test-password-field]', password);
  await fillIn('[data-test-confirm-password-field]', password);
}

module('Integration | register', function (hooks) {
  setupRenderingTest(hooks);
  setupPageAddress(hooks);
  let servers = setupMockServers(hooks);
  let submitted = setupFormSubmits(hooks);
  let assigned: string[] = [];
  let assign = navigation.assign;

  hooks.beforeEach(function () {
    localStorage.removeItem(STORAGE_KEY);
    assigned = [];
    navigation.assign = (url: string) => assigned.push(url);
  });
  hooks.afterEach(function () {
    navigation.assign = assign;
    localStorage.removeItem(STORAGE_KEY);
  });

  setupTelemetrySecretsCheck(hooks, () => [
    // What the page sent: bodies and credentials, not the method and path
    // a label is made from.
    ...stringsIn(
      [...servers.requests('matrix'), ...servers.requests('realm-server')].map(
        (r) => [r.body, r.authorization],
      ),
    ),
    PASSWORD,
    'new-user@example.com',
    'longenough1',
  ]);

  test('registers, waiting by itself for the email to be validated', async function (assert) {
    let server = openServer(servers);
    servers.realmServer('POST _secure-session', () =>
      secureSession('@new-user:localhost'),
    );
    await render(<template><Register @signInURL='sign-in' /></template>);

    assert.dom('[data-test-name-field]').isFocused();
    assert
      .dom(`${field('username')} [data-test-input-group-suffix]`)
      .hasText('localhost');
    assert.dom('[data-test-register-btn]').isEnabled();
    await fillRegistration();
    assert.dom('[data-test-password-valid]').hasText('password is valid');
    assert.dom('[data-test-passwords-match]').hasText('passwords match');
    assert.dom('[data-test-register-btn]').isNotDisabled();
    assertEnterSubmits(
      assert,
      '[data-test-register-form]',
      '[data-test-register-btn]',
    );
    await triggerEvent('[data-test-register-form]', 'submit');

    await waitFor('[data-test-email-validation]');
    assert.dom('[data-test-token-field]').doesNotExist('no invite step');
    assert
      .dom('[data-test-email-validation]')
      .hasText('Please check your email to complete registration');
    // The page polls on, and carries on once the link is followed.
    server.validated();
    await waitFor('[data-test-secure-signed-in]', { timeout: 5000 });

    let [emailRequest] = servers.requests(
      'matrix',
      'POST register/email/requestToken',
    );
    assert.strictEqual(emailRequest!.body.email, 'new-user@example.com');
    assert.strictEqual(emailRequest!.body.send_attempt, 1);
    assert.true(
      new URL(emailRequest!.body.next_link).pathname.endsWith('/verify-email'),
      'the email link lands on verify-email',
    );
    let registers = servers.requests('matrix', 'POST register');
    assert.ok(
      registers.every(({ body }) => body.password === PASSWORD),
      'every registration request carries the password',
    );
    let [named] = servers.requests(
      'matrix',
      `PUT profile/${encodeURIComponent('@new-user:localhost')}/displayname`,
    );
    assert.deepEqual(named!.body, { displayname: 'New User' });
    assert.strictEqual(named!.authorization, 'Bearer reg-token');
    assert.strictEqual(
      servers.requests('matrix', 'POST logout')[0]!.authorization,
      'Bearer reg-token',
      "the registration's own session is signed out",
    );
    let [signIn] = servers.requests('realm-server', 'POST _secure-session');
    assert.deepEqual(signIn!.body.data.attributes, {
      username: '@new-user:localhost',
      password: PASSWORD,
      client: 'window',
    });
    assert.strictEqual(
      JSON.parse(localStorage.getItem(STORAGE_KEY)!).token,
      'secure-token-1',
    );
    assert.true(window.location.pathname.endsWith('/sign-in'));
  });

  test('creates an account with no invite step when the server asks for none', async function (assert) {
    servers.realmServer('GET _secure-origin', () => ({
      data: { attributes: { matrixServerName: 'localhost' } },
    }));
    servers.matrix('GET register/available', () => ({ available: true }));
    servers.matrix('POST register/email/requestToken', () => ({
      sid: 'sid-1',
    }));
    servers.matrix('POST register', (body) => {
      if (!body.auth) {
        return interactiveAuth([], OPEN_FLOWS);
      }
      if (body.auth.type === 'm.login.email.identity') {
        return interactiveAuth(['m.login.email.identity'], OPEN_FLOWS);
      }
      return { user_id: '@new-user:localhost', access_token: 'reg-token' };
    });
    servers.matrix(
      `PUT profile/${encodeURIComponent('@new-user:localhost')}/displayname`,
      () => ({}),
    );
    servers.matrix('POST logout', () => ({}));
    servers.realmServer('POST _secure-session', () =>
      secureSession('@new-user:localhost'),
    );
    await render(<template><Register @signInURL='sign-in' /></template>);
    await fillRegistration();
    await click('[data-test-register-btn]');
    await waitFor('[data-test-secure-signed-in]', { timeout: 5000 });
    assert.dom('[data-test-token-field]').doesNotExist();
    assert.deepEqual(
      servers
        .requests('matrix', 'POST register')
        .map(({ body }) => body.auth?.type),
      [undefined, 'm.login.email.identity', 'm.login.dummy'],
    );
    assert.notOk(
      'registrationToken' in
        servers.requests('realm-server', 'POST _secure-session')[0]!.body.data
          .attributes,
      'no invite code to record',
    );
  });

  test('resends the email validation message', async function (assert) {
    openServer(servers);
    await render(<template><Register @signInURL='sign-in' /></template>);
    await fillRegistration();
    await click('[data-test-register-btn]');
    await waitFor('[data-test-resend-validation]');
    await click('[data-test-resend-validation]');
    let sends = servers.requests('matrix', 'POST register/email/requestToken');
    assert.deepEqual(
      sends.map(({ body }) => body.send_attempt),
      [1, 2],
    );
    assert.strictEqual(
      sends[0]!.body.client_secret,
      sends[1]!.body.client_secret,
      'the same validation session',
    );
    assert.dom('[data-test-email-validation]').exists('still waiting');
  });

  test('carries no hint that keeps a password manager out of its fields', async function (assert) {
    servers.realmServer('GET _secure-origin', () => ({
      data: { attributes: { matrixServerName: 'localhost' } },
    }));
    await render(<template><Register @signInURL='sign-in' /></template>);
    for (let field of [
      '[data-test-name-field]',
      '[data-test-email-field]',
      '[data-test-username-field] input',
      '[data-test-password-field]',
      '[data-test-confirm-password-field]',
    ]) {
      for (let hint of [
        'data-1p-ignore',
        'data-lpignore',
        'data-form-type',
        'data-bwignore',
      ]) {
        assert.dom(field).doesNotHaveAttribute(hint, `${field} has no ${hint}`);
      }
    }
  });

  test('checks each field as it is left', async function (assert) {
    servers.realmServer('GET _secure-origin', () => ({
      data: { attributes: { matrixServerName: 'localhost' } },
    }));
    servers.matrix('GET register/available', () => ({
      status: 400,
      body: { errcode: 'M_USER_IN_USE', error: 'User ID already taken.' },
    }));
    await render(<template><Register @signInURL='sign-in' /></template>);

    await leaveField('[data-test-name-field]', '[data-test-email-field]');
    assert.dom(error('name')).hasText('Your name is missing');
    await leaveField(
      '[data-test-email-field]',
      '[data-test-username-field] input',
    );
    assert.dom(error('email')).hasText('Email address is missing');

    for (let [value, message] of [
      ['', 'Username is missing'],
      ['_underscore', 'Username cannot start with an underscore'],
      ['realm/name', 'Username cannot start with "realm/"'],
      ['taken', 'Username is already taken'],
    ] as const) {
      await fillIn('[data-test-username-field] input', value);
      await leaveField(
        '[data-test-username-field] input',
        '[data-test-password-field]',
      );
      assert.dom(error('username')).hasText(message, value || 'empty');
      // An error the availability check shows on its own is announced, and
      // read with its field.
      let input = document.querySelector('[data-test-username-field] input')!;
      let described = input.getAttribute('aria-describedby');
      assert.ok(
        described,
        `${value || 'empty'}: the input names a description`,
      );
      let errorRow = document.getElementById(described!);
      assert.dom(errorRow).hasText(message);
      assert
        .dom(errorRow?.closest('[aria-live]') ?? null)
        .hasAttribute(
          'aria-live',
          'polite',
          'it is shown inside a live region that stays on the page',
        );
    }
    assert.deepEqual(
      servers.requests('matrix', 'GET register/available').map(() => 'checked'),
      ['checked'],
      'only a username that could be registered is checked with the server',
    );

    await fillIn('[data-test-password-field]', 'short');
    await leaveField(
      '[data-test-password-field]',
      '[data-test-confirm-password-field]',
    );
    assert
      .dom(error('password'))
      .hasText('Password must be at least 8 characters long');
    await fillIn('[data-test-password-field]', 'a'.repeat(513));
    await leaveField(
      '[data-test-password-field]',
      '[data-test-confirm-password-field]',
    );
    assert
      .dom(error('password'))
      .hasText('Password must be at most 512 characters long');
    await fillIn('[data-test-password-field]', 'longenough1');
    await fillIn('[data-test-confirm-password-field]', 'different1');
    await leaveField(
      '[data-test-confirm-password-field]',
      '[data-test-password-field]',
    );
    assert.dom(error('confirm-password')).hasText('Passwords do not match');
    assert.deepEqual(
      fieldNames(),
      {
        name: 'Your Name',
        email: 'Email',
        username: 'Username',
        password: 'Password',
        'confirm-password': 'Confirm Password',
      },
      'each field is named by its label alone, with its error showing',
    );
    await click('[data-test-register-btn]');
    assert
      .dom('[data-test-name-field]')
      .isFocused('Create Account moves to the first field that is wrong');
    await fillIn('[data-test-name-field]', 'typing clears the error');
    assert.dom(error('name')).doesNotExist();
  });

  test('a name or email of only spaces is missing when its field is left', async function (assert) {
    openServer(servers);
    await render(<template><Register @signInURL='sign-in' /></template>);
    for (let [name, message] of [
      ['name', 'Your name is missing'],
      ['email', 'Email address is missing'],
    ] as const) {
      await fillIn(`[data-test-${name}-field]`, '   ');
      await leaveField(
        `[data-test-${name}-field]`,
        '[data-test-password-field]',
      );
      assert.dom(error(name)).hasText(message);
    }
  });

  test('correcting the password clears the error of a confirmation it now matches', async function (assert) {
    openServer(servers);
    await render(<template><Register @signInURL='sign-in' /></template>);
    await fillIn('[data-test-password-field]', 'different1');
    await fillIn('[data-test-confirm-password-field]', PASSWORD);
    await leaveField(
      '[data-test-confirm-password-field]',
      '[data-test-password-field]',
    );
    assert.dom(error('confirm-password')).hasText('Passwords do not match');
    await fillIn('[data-test-password-field]', PASSWORD);
    assert.dom(error('confirm-password')).doesNotExist();
    assert.dom('[data-test-passwords-match]').exists();
  });

  test('an empty form names each missing field under it and moves to the first', async function (assert) {
    openServer(servers);
    await render(<template><Register @signInURL='sign-in' /></template>);
    await fillIn('[data-test-name-field]', '   ');
    await click('[data-test-register-btn]');
    assert.dom(error('name')).hasText('Your name is missing');
    assert.dom(error('email')).hasText('Email address is missing');
    assert.dom(error('username')).hasText('Username is missing');
    assert.dom(error('password')).hasText('Password is missing');
    assert
      .dom('[data-test-name-field]')
      .isFocused()
      .hasAttribute('aria-invalid', 'true');
    for (let [name, value] of [
      ['name', 'New User'],
      ['email', 'new-user@example.com'],
    ]) {
      await fillIn(`[data-test-${name}-field]`, value!);
    }
    await click('[data-test-register-btn]');
    assert.dom('[data-test-username-field] input').isFocused();
    assert.strictEqual(servers.requests('matrix').length, 0, 'nothing sent');
  });

  test('registers with fields filled without an input event, as an autofill fills them', async function (assert) {
    openServer(servers);
    await render(<template><Register @signInURL='sign-in' /></template>);
    for (let [selector, value] of [
      ['[data-test-name-field]', 'New User'],
      ['[data-test-email-field]', 'new-user@example.com'],
      ['[data-test-username-field] input', 'new-user'],
      ['[data-test-password-field]', PASSWORD],
      ['[data-test-confirm-password-field]', PASSWORD],
    ] as const) {
      (find(selector) as HTMLInputElement).value = value;
    }
    assert.dom('[data-test-register-btn]').isEnabled();
    await triggerEvent('[data-test-register-form]', 'submit');
    await waitFor('[data-test-email-validation]');
    assert.strictEqual(
      servers.requests('matrix', 'GET register/available').length,
      1,
      'the username that never left its field is checked first',
    );
    assert.strictEqual(
      servers.requests('matrix', 'POST register/email/requestToken')[0]!.body
        .email,
      'new-user@example.com',
    );
    let [registration] = servers.requests('matrix', 'POST register');
    assert.strictEqual(registration!.body.username, 'new-user');
    assert.strictEqual(registration!.body.password, PASSWORD);
  });

  test('checks fields filled without an input event when they lose focus', async function (assert) {
    openServer(servers);
    await render(<template><Register @signInURL='sign-in' /></template>);
    for (let [selector, value] of [
      ['[data-test-name-field]', 'New User'],
      ['[data-test-email-field]', 'new-user@example.com'],
      ['[data-test-username-field] input', 'new-user'],
    ] as const) {
      (find(selector) as HTMLInputElement).value = value;
      await leaveField(selector, '[data-test-password-field]');
    }
    await waitFor('[data-test-username-available]');
    for (let name of ['name', 'email', 'username']) {
      assert.dom(error(name)).doesNotExist();
    }
  });

  test('leaving a field for a button changes nothing, so the button stays under the press', async function (assert) {
    openServer(servers);
    await render(<template><Register @signInURL='sign-in' /></template>);
    let fields = [
      '[data-test-name-field]',
      '[data-test-email-field]',
      '[data-test-username-field] input',
      '[data-test-password-field]',
      '[data-test-confirm-password-field]',
    ];
    let form = find('[data-test-register-form]')!;
    let lines = form.textContent;
    for (let field of fields) {
      await leaveField(field, '[data-test-register-btn]');
      assert.strictEqual(form.textContent, lines, `${field}, empty`);
    }
    for (let field of fields) {
      (find(field) as HTMLInputElement).value = PASSWORD;
      await leaveField(field, '[data-test-register-btn]');
      assert.strictEqual(form.textContent, lines, `${field}, autofilled`);
    }
    assert.strictEqual(servers.requests('matrix').length, 0, 'nothing sent');
  });

  test('a confirmation filled without an input event is compared with the password in the form', async function (assert) {
    openServer(servers);
    await render(<template><Register @signInURL='sign-in' /></template>);
    for (let field of [
      '[data-test-password-field]',
      '[data-test-confirm-password-field]',
    ]) {
      (find(field) as HTMLInputElement).value = PASSWORD;
    }
    await leaveField(
      '[data-test-confirm-password-field]',
      '[data-test-password-field]',
    );
    assert.dom(error('confirm-password')).doesNotExist();
    assert.dom('[data-test-passwords-match]').exists();

    await fillIn('[data-test-password-field]', 'short');
    await leaveField(
      '[data-test-password-field]',
      '[data-test-confirm-password-field]',
    );
    await leaveField(
      '[data-test-confirm-password-field]',
      '[data-test-password-field]',
    );
    assert.dom(error('confirm-password')).hasText('Passwords do not match');
    assert
      .dom(error('password'))
      .exists('checking the confirmation keeps the password’s error');
  });

  test('an autofilled username that is taken stops the form before any email is sent', async function (assert) {
    openServer(servers);
    servers.matrix('GET register/available', () => ({
      status: 400,
      body: { errcode: 'M_USER_IN_USE', error: 'User ID already taken.' },
    }));
    await render(<template><Register @signInURL='sign-in' /></template>);
    await fillIn('[data-test-name-field]', 'New User');
    await fillIn('[data-test-email-field]', 'new-user@example.com');
    (find('[data-test-username-field] input') as HTMLInputElement).value =
      'taken';
    await fillIn('[data-test-password-field]', PASSWORD);
    await fillIn('[data-test-confirm-password-field]', PASSWORD);
    await click('[data-test-register-btn]');
    assert.dom(error('username')).hasText('Username is already taken');
    assert.dom('[data-test-username-field] input').isFocused();
    assert.dom('[data-test-register-btn]').isEnabled();
    assert.strictEqual(
      servers.requests('matrix', 'POST register/email/requestToken').length,
      0,
      'no validation email goes out',
    );
  });

  test('a malformed email shows its error on leaving the field, and stops the form before any email is sent', async function (assert) {
    openServer(servers);
    await render(<template><Register @signInURL='sign-in' /></template>);
    await fillRegistration();
    for (let email of ['abc', 'abc@', 'a b@example.com']) {
      await fillIn('[data-test-email-field]', email);
      assert.dom(error('email')).doesNotExist('typing clears the error');
      await leaveField(
        '[data-test-email-field]',
        '[data-test-username-field] input',
      );
      assert.dom(error('email')).hasText(INVALID_EMAIL, email);
      await click('[data-test-register-btn]');
      assert.dom(error('email')).hasText(INVALID_EMAIL, email);
      assert.dom('[data-test-email-field]').isFocused();
    }
    for (let email of [
      'name+tag@example.com',
      'ada@mail.example.co.uk',
      '  ada@example.com  ',
    ]) {
      await fillIn('[data-test-email-field]', email);
      await leaveField(
        '[data-test-email-field]',
        '[data-test-username-field] input',
      );
      assert.dom(error('email')).doesNotExist(email);
    }
    assert.strictEqual(
      servers.requests('matrix', 'POST register/email/requestToken').length,
      0,
      'no validation email goes out',
    );
  });

  test('a username the check refuses stops the form before any email is sent', async function (assert) {
    openServer(servers);
    servers.matrix('GET register/available', () => ({
      status: 400,
      body: { errcode: 'M_INVALID_USERNAME', error: 'User ID is too long' },
    }));
    await render(<template><Register @signInURL='sign-in' /></template>);
    await fillIn('[data-test-name-field]', 'New User');
    await fillIn('[data-test-email-field]', 'new-user@example.com');
    await fillIn('[data-test-password-field]', PASSWORD);
    await fillIn('[data-test-confirm-password-field]', PASSWORD);
    await fillIn('[data-test-username-field] input', 'too-long');
    await click('[data-test-register-btn]');
    assert.dom(error('username')).hasText(USERNAME_REFUSED);
    assert.dom('[data-test-username-field] input').isFocused();
    assert.dom('[data-test-register-btn]').isEnabled();
    assert.strictEqual(
      servers.requests('matrix', 'POST register/email/requestToken').length,
      0,
      'no validation email goes out',
    );
  });

  test('a check that fails lets the form go on, with the username as typed', async function (assert) {
    openServer(servers);
    servers.matrix('GET register/available', () => ({ network: 'down' }));
    await render(<template><Register @signInURL='sign-in' /></template>);
    await fillIn('[data-test-name-field]', 'New User');
    await fillIn('[data-test-email-field]', 'new-user@example.com');
    await fillIn('[data-test-password-field]', PASSWORD);
    await fillIn('[data-test-confirm-password-field]', PASSWORD);
    await fillIn('[data-test-username-field] input', 'NewUser');
    await click('[data-test-register-btn]');
    await waitFor('[data-test-email-validation]');
    assert.strictEqual(
      servers.requests('matrix', 'POST register')[0]!.body.username,
      'NewUser',
    );
  });

  module('while a submit checks the username', function (hooks) {
    let answer: (answer: Answer) => void;
    let username: HTMLInputElement;

    const checks = () =>
      servers.requests('matrix', 'GET register/available').length;
    const emails = () =>
      servers.requests('matrix', 'POST register/email/requestToken').length;

    // An autofilled username, submitted, with its check still unanswered. The
    // events are dispatched directly: the test helpers would wait for it.
    hooks.beforeEach(async function () {
      openServer(servers);
      let held = new Promise<Answer>((resolve) => (answer = resolve));
      servers.matrix('GET register/available', () => held);
      await render(<template><Register @signInURL='sign-in' /></template>);
      await fillIn('[data-test-name-field]', 'New User');
      await fillIn('[data-test-email-field]', 'new-user@example.com');
      await fillIn('[data-test-password-field]', PASSWORD);
      await fillIn('[data-test-confirm-password-field]', PASSWORD);
      username = find('[data-test-username-field] input') as HTMLInputElement;
      username.value = 'taken';
      (find('[data-test-register-form]') as HTMLFormElement).requestSubmit();
      await waitUntil(() => checks() === 1);
    });

    test('a taken username still stops the form before any email is sent', async function (assert) {
      username.dispatchEvent(
        new FocusEvent('blur', {
          relatedTarget: find('[data-test-password-field]'),
        }),
      );
      answer({
        status: 400,
        body: { errcode: 'M_USER_IN_USE', error: 'User ID already taken.' },
      });
      await settled();
      assert.strictEqual(emails(), 0, 'no validation email goes out');
      assert.dom(error('username')).hasText('Username is already taken');
      assert.dom(username).isFocused();
      assert.dom('[data-test-register-btn]').isEnabled();
    });

    test('a username typed over stops the form, and the next submit checks it', async function (assert) {
      username.value = 'new-user';
      username.dispatchEvent(new Event('input', { bubbles: true }));
      username.dispatchEvent(
        new FocusEvent('blur', {
          relatedTarget: find('[data-test-password-field]'),
        }),
      );
      answer({ available: true });
      await settled();
      assert.strictEqual(
        emails(),
        0,
        'nothing is sent for the name typed over',
      );
      assert.dom('[data-test-register-btn]').isEnabled();

      servers.matrix('GET register/available', () => ({ available: true }));
      await click('[data-test-register-btn]');
      await waitFor('[data-test-email-validation]');
      assert.strictEqual(checks(), 2, 'the new name is checked');
      assert.strictEqual(
        servers.requests('matrix', 'POST register')[0]!.body.username,
        'new-user',
      );
    });

    test('a refusal of a username typed over puts no error on the new one', async function (assert) {
      username.value = 'new-user';
      username.dispatchEvent(new Event('input', { bubbles: true }));
      answer({
        status: 400,
        body: { errcode: 'M_INVALID_USERNAME', error: 'User ID is too long' },
      });
      await settled();
      assert.dom(error('username')).doesNotExist();
      assert.strictEqual(emails(), 0, 'no validation email goes out');
      assert.dom('[data-test-register-btn]').isEnabled();
    });

    test('a username changed and put back stops the form, and the next submit checks it', async function (assert) {
      for (let value of ['takenx', 'taken']) {
        username.value = value;
        username.dispatchEvent(new Event('input', { bubbles: true }));
      }
      answer({
        status: 400,
        body: { errcode: 'M_USER_IN_USE', error: 'User ID already taken.' },
      });
      await settled();
      assert.strictEqual(emails(), 0, 'no validation email goes out');
      assert.dom('[data-test-register-btn]').isEnabled();

      await click('[data-test-register-btn]');
      assert.strictEqual(checks(), 2, 'the username is checked again');
      assert.dom(error('username')).hasText('Username is already taken');
      assert.strictEqual(emails(), 0, 'still no validation email');
    });

    // As an autofill changes them: no event reports the new value.
    for (let [name, selector, value] of [
      ['email', '[data-test-email-field]', 'corrected@example.com'],
      ['password', '[data-test-password-field]', 'corrected-pass-1'],
    ] as const) {
      test(`a changed ${name} stops the form, and the next submit sends it`, async function (assert) {
        (find(selector) as HTMLInputElement).value = value;
        if (name === 'password') {
          (
            find('[data-test-confirm-password-field]') as HTMLInputElement
          ).value = value;
        }
        answer({ available: true });
        await settled();
        assert.strictEqual(emails(), 0, 'nothing is sent for the old value');
        assert.dom('[data-test-register-btn]').isEnabled();

        await click('[data-test-register-btn]');
        await waitFor('[data-test-email-validation]');
        let sent = {
          email: servers.requests(
            'matrix',
            'POST register/email/requestToken',
          )[0]!.body.email,
          password: servers.requests('matrix', 'POST register')[0]!.body
            .password,
        };
        assert.strictEqual(sent[name], value);
      });
    }
  });

  test('a username taken by the time the account is made is shown on its field', async function (assert) {
    openServer(servers);
    servers.matrix('POST register', () => ({
      status: 400,
      body: { errcode: 'M_USER_IN_USE', error: 'User ID already taken.' },
    }));
    await render(<template><Register @signInURL='sign-in' /></template>);
    await fillRegistration();
    await click('[data-test-register-btn]');
    await waitFor(error('username'));
    assert.dom(error('username')).hasText('Username is already taken');
    assert.dom('[data-test-register-form]').exists();
    await settled();
    assert.dom('[data-test-username-field] input').isFocused();

    // The server's answer stands: the next submit checks the username again.
    servers.matrix('GET register/available', () => ({
      status: 400,
      body: { errcode: 'M_USER_IN_USE', error: 'User ID already taken.' },
    }));
    await click('[data-test-register-btn]');
    assert.dom(error('username')).hasText('Username is already taken');
    assert.strictEqual(
      servers.requests('matrix', 'POST register/email/requestToken').length,
      1,
      'no second validation email goes out for the refused username',
    );
  });

  test('a username taken during the wait for the email is focused in the form drawn anew', async function (assert) {
    openServer(servers);
    servers.matrix('POST register', ({ auth }) =>
      auth
        ? {
            status: 400,
            body: { errcode: 'M_USER_IN_USE', error: 'User ID already taken.' },
          }
        : interactiveAuth([], OPEN_FLOWS),
    );
    await render(<template><Register @signInURL='sign-in' /></template>);
    let first = find('[data-test-register-form]');
    await fillRegistration();
    await click('[data-test-register-btn]');
    await waitFor(error('username'));
    await settled();
    assert.notStrictEqual(find('[data-test-register-form]'), first);
    assert.dom('[data-test-username-field] input').isFocused();
  });

  test('an email address another account holds is refused on its field', async function (assert) {
    openServer(servers);
    servers.matrix('POST register/email/requestToken', () => ({
      status: 400,
      body: { errcode: 'M_THREEPID_IN_USE', error: 'Email is in use' },
    }));
    await render(<template><Register @signInURL='sign-in' /></template>);
    await fillRegistration();
    await click('[data-test-register-btn]');
    await waitFor(error('email'));
    assert
      .dom(error('email'))
      .hasText('Email address is already attached to a Boxel account');
    await settled();
    assert.dom('[data-test-email-field]').isFocused();
    await leaveField(
      '[data-test-email-field]',
      '[data-test-username-field] input',
    );
    assert
      .dom(error('email'))
      .exists('leaving the field unchanged keeps the error');
  });

  test('an error from the register request is shown on the form', async function (assert) {
    openServer(servers);
    servers.matrix('POST register', () => ({
      status: 403,
      body: { errcode: 'M_FORBIDDEN', error: 'Registration has been disabled' },
    }));
    await render(<template><Register @signInURL='sign-in' /></template>);
    await fillRegistration();
    await click('[data-test-register-btn]');
    await waitFor('[data-test-register-user-error]');
    assert
      .dom('[data-test-register-user-error]')
      .hasText(
        'There was an error registering: Registration has been disabled',
      );
    assert
      .dom('[data-test-register-btn]')
      .isNotDisabled('it can be tried again');
  });

  test('a server that still asks for an invite code is reported as closed', async function (assert) {
    openServer(servers);
    servers.matrix('POST register', () => interactiveAuth([]));
    await render(<template><Register @signInURL='sign-in' /></template>);
    await fillRegistration();
    await click('[data-test-register-btn]');
    await waitFor('[data-test-register-user-error]');
    assert
      .dom('[data-test-register-user-error]')
      .hasText('Registration is not open right now. Please try again later.');
    assert.dom('[data-test-token-field]').doesNotExist();
  });

  test('a failed first sign-in is tried again with the same password', async function (assert) {
    let server = openServer(servers);
    server.validated();
    let attempts = 0;
    servers.realmServer('POST _secure-session', () => {
      attempts++;
      return attempts === 1
        ? {
            status: 503,
            body: {
              errors: [
                {
                  status: '503',
                  code: 'unavailable',
                  detail:
                    'signing in is unavailable right now; try again later',
                },
              ],
            },
          }
        : secureSession('@new-user:localhost');
    });
    await render(<template><Register @signInURL='sign-in' /></template>);
    await fillRegistration();
    await click('[data-test-register-btn]');
    await waitFor('[data-test-secure-retry-sign-in]', { timeout: 5000 });
    assert
      .dom('[data-test-secure-error]')
      .hasText('Signing in is unavailable right now; try again later.');
    await click('[data-test-secure-retry-sign-in]');
    await waitFor('[data-test-secure-signed-in]');
    let [first, second] = servers
      .requests('realm-server', 'POST _secure-session')
      .map(({ body }) => body.data.attributes);
    assert.deepEqual(second, first, 'the same sign-in, tried again');
    assert.strictEqual(second!.password, PASSWORD);
  });

  test('a registration a CLI started hands the CLI its session, even from a browser that already holds one', async function (assert) {
    let held = { token: 'held-token', user: '@someone-else:localhost' };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(held));
    let server = openServer(servers);
    server.validated();
    servers.realmServer('POST _secure-session', () =>
      secureSession('@new-user:localhost', 'cli-token'),
    );
    await render(
      <template>
        <Register @cli={{CLI}} @username='new-user' @signInURL='cli-sign-in' />
      </template>,
    );
    assert
      .dom('[data-test-username-field] input')
      .hasValue('new-user', "the CLI's suggested username is filled in");
    await fillIn('[data-test-name-field]', 'New User');
    await fillIn('[data-test-email-field]', 'new-user@example.com');
    await leaveField(
      '[data-test-username-field] input',
      '[data-test-password-field]',
    );
    await waitFor('[data-test-username-available]');
    await fillIn('[data-test-password-field]', PASSWORD);
    await fillIn('[data-test-confirm-password-field]', PASSWORD);
    await click('[data-test-register-btn]');

    let [form] = submitted;
    assert.strictEqual(form!.method, 'post');
    assert.strictEqual(form!.action, CLI.url);
    assert.deepEqual(Object.fromEntries(new FormData(form!)), {
      state: CLI.state,
      secure_session: 'cli-token',
      user_id: '@new-user:localhost',
      expires_at: '2099-01-01T00:00:00.000Z',
    });
    assert.strictEqual(
      servers.requests('realm-server', 'POST _secure-session')[0]!.body.data
        .attributes.client,
      'cli',
    );
    assert.deepEqual(
      JSON.parse(localStorage.getItem(STORAGE_KEY)!),
      held,
      "the browser's own session is left as it was",
    );
  });

  test('"Login with an existing account" goes to the sign-in page', async function (assert) {
    servers.realmServer('GET _secure-origin', () => ({
      data: { attributes: { matrixServerName: 'localhost' } },
    }));
    await render(
      <template><Register @signInURL='cli-sign-in?port=1' /></template>,
    );
    await click('[data-test-cancel-btn]');
    assert.deepEqual(assigned, ['cli-sign-in?port=1']);
  });

  test('the new password fields state the password rule', async function (assert) {
    servers.realmServer('GET _secure-origin', () => ({
      data: { attributes: { matrixServerName: 'localhost' } },
    }));
    await render(<template><Register @signInURL='sign-in' /></template>);
    for (let field of [
      '[data-test-password-field]',
      '[data-test-confirm-password-field]',
    ]) {
      assert
        .dom(field)
        .hasAttribute('autocomplete', 'new-password')
        .hasAttribute('minlength', '8')
        .hasAttribute('passwordrules', 'minlength: 8; maxlength: 512;')
        // A browser cuts a pasted password to `maxlength` without a word.
        .doesNotHaveAttribute('maxlength');
    }
  });

  test('the email validation link lands on a page that says so', async function (assert) {
    await render(<template><VerifyEmail /></template>);
    assert
      .dom('[data-test-secure-title]')
      .hasText('Your email has now been validated');
    assert
      .dom('[data-test-email-validated]')
      .hasText(
        'Return to the window where you are creating your Boxel account to finish. You can close this one.',
      );
  });
});
