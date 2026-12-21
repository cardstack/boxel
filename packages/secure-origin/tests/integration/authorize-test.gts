import {
  click,
  fillIn,
  find,
  render,
  settled,
  waitFor,
} from '@ember/test-helpers';
import { module, test } from 'qunit';
import { setupRenderingTest } from 'ember-qunit';

import { navigation } from '../../src/shell/navigation.js';
import AuthorizePage from '../../src/shell/authorize/authorize-page.gts';
import GoogleCallback from '../../src/shell/sign-in/google-callback.gts';
import {
  REALM_SERVER_URL,
  secureSession,
  setupMockServers,
  setupPageAddress,
  type Answer,
} from '../helpers/mock-servers.ts';
import {
  setupTelemetrySecretsCheck,
  stringsIn,
} from '../helpers/telemetry-secrets.ts';

const STORAGE_KEY = 'boxel-secure-session';
const GOOGLE_SIGN_IN_KEY = 'boxel-secure-google-sign-in';
const INTERACTION = 'flow-interaction-1';
const CONSENT = `_oauth-provider/consent/${INTERACTION}`;
const FINISH = `${REALM_SERVER_URL}_oauth-provider/interaction/${INTERACTION}/finish`;
const TICKET = 'single-use-consent-ticket';
// An error reference as the realm server issues one: 43 base64url characters.
const REF = 'Rf0-ended-flow-reference' + 'x'.repeat(19);
const ERROR_DETAILS = `_oauth-provider/error/${REF}`;
const ERROR_RETURN = `${REALM_SERVER_URL}${ERROR_DETAILS}/return`;
// What the error page shows for each refusal that ends a flow at consent,
// when the provider stored no error for it.
const ENDED_STATES: [number, string, string][] = [
  [400, 'bad-request', 'cant-continue'],
  [403, 'forbidden', 'cant-continue'],
  [404, 'expired', 'expired'],
  [409, 'decided', 'answered'],
];
const SESSION = {
  token: 'window-session-token',
  user: '@person:example.test',
  expiresAt: '2099-01-01T00:00:00.000Z',
};
const EMAIL = 'person@example.test';
// Allow takes a click only once the page has been in view a moment.
const ALLOW_READY = '[data-test-authorize-allow]:not([disabled])';
const CLAIMED_NAME = 'Example AI app';

const READ = {
  name: 'boxel:read',
  description: 'See the cards and files in your workspaces.',
  label: 'Read',
  caution: false,
};
const WRITE = {
  name: 'boxel:write',
  description:
    'Create, change and delete cards and files, upload files, and create workspaces.',
  label: 'Change',
  caution: true,
};
const WORKSPACES = {
  id: 'https://realm-server.example.test/mcp',
  name: 'Boxel workspaces',
  description:
    'Lets the app find, read and change cards and files in your workspaces.',
  coverage:
    'This covers every workspace you can open, including shared ones and ones you create later.',
  scopes: [READ, WRITE],
};

// A client identified by its metadata document, which Boxel names by its
// domain.
function cimdDetails(overrides: Record<string, unknown> = {}) {
  return {
    app: { kind: 'metadata-document', shown: 'example.com', verified: true },
    outsideApp: true,
    resources: [WORKSPACES],
    account: { email: EMAIL },
    renewalOffered: true,
    ...overrides,
  };
}

// A client that registered itself, with a loopback redirect.
function dcrDetails(overrides: Record<string, unknown> = {}) {
  return cimdDetails({
    app: {
      kind: 'dynamic',
      shown: 'an app on this computer',
      verified: false,
      claimedName: CLAIMED_NAME,
    },
    ...overrides,
  });
}

module('Integration | authorize', function (hooks) {
  setupRenderingTest(hooks);
  setupPageAddress(hooks);
  let servers = setupMockServers(hooks);
  let moves: { how: 'assign' | 'replace'; url: string }[] = [];
  let original = { ...navigation };

  hooks.beforeEach(function () {
    moves = [];
    navigation.assign = (url: string) => {
      moves.push({ how: 'assign', url });
    };
    navigation.replace = (url: string) => {
      moves.push({ how: 'replace', url });
    };
    localStorage.removeItem(STORAGE_KEY);
    sessionStorage.removeItem(GOOGLE_SIGN_IN_KEY);
  });

  hooks.afterEach(function () {
    Object.assign(navigation, original);
    localStorage.removeItem(STORAGE_KEY);
    sessionStorage.removeItem(GOOGLE_SIGN_IN_KEY);
  });

  setupTelemetrySecretsCheck(hooks, () => [
    // What the page sent and was answered: bodies and credentials, not the
    // method and path a label is made from.
    ...stringsIn(
      servers.requests('realm-server').map((r) => [r.body, r.authorization]),
    ),
    INTERACTION,
    TICKET,
    REF,
    SESSION.token,
    'another-window-session',
    'renewed-window-session',
    EMAIL,
    CLAIMED_NAME,
    'a-password',
  ]);

  function at(query: string, path = '/secure/authorize') {
    history.replaceState(null, '', `${path}${query}`);
  }

  function signedIn() {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(SESSION));
    servers.realmServer('GET _secure-session', () => ({}));
  }

  function shows(details: Record<string, unknown>) {
    servers.realmServer(`GET ${CONSENT}`, () => details);
  }

  async function open(query = `?interaction=${INTERACTION}`) {
    at(query);
    await render(AuthorizePage);
    await settled();
  }

  function consentRequests() {
    return servers.requests('realm-server', `GET ${CONSENT}`);
  }

  function decisions() {
    return servers.requests('realm-server', `POST ${CONSENT}`);
  }

  async function allow() {
    await waitFor(ALLOW_READY);
    await click('[data-test-authorize-allow]');
  }

  module('sign-in', function () {
    test('without a session, signs in on the page without naming the app', async function (assert) {
      await open();
      assert
        .dom('[data-test-secure-sign-in-title]')
        .hasText('Sign in to Boxel to connect an app');
      assert
        .dom('[data-test-authorize-sign-in-intro]')
        .hasText('You’ll see which app and what it can do on the next step.');
      assert.dom('[data-test-secure-username]').exists();
      assert.dom('[data-test-secure-sign-in-cancel]').hasText('Cancel');
      assert
        .dom('[data-test-secure-forgot-password]')
        .doesNotExist('nothing that leaves the flow is offered');
      assert.dom('[data-test-secure-register]').doesNotExist();
      assert.strictEqual(consentRequests().length, 0, 'no details are read');
    });

    test('Cancel ends the flow as denied, with no session to answer with', async function (assert) {
      await open();
      await click('[data-test-secure-sign-in-cancel]');
      assert.deepEqual(moves, [{ how: 'replace', url: `${FINISH}?cancel=1` }]);
    });

    test('signing in goes on to the consent of the same flow', async function (assert) {
      servers.realmServer('POST _secure-session', () =>
        secureSession(SESSION.user, SESSION.token),
      );
      shows(cimdDetails());
      await open();
      await fillIn('[data-test-secure-username]', 'person');
      await fillIn('[data-test-secure-password]', 'a-password');
      await click('[data-test-secure-password-submit]');
      await waitFor('[data-test-authorize-consent]');
      assert
        .dom('[data-test-authorize-heading]')
        .hasText('Connect example.com to Boxel workspaces?');
      assert.dom('[data-test-authorize-heading]').isFocused();
      assert.strictEqual(
        consentRequests()[0]?.authorization,
        `Bearer ${SESSION.token}`,
        'the details are read under the session just signed in',
      );
    });

    test('a Google sign-in started here comes back to the same flow', async function (assert) {
      servers.realmServer('GET _secure-session/google', () => ({
        data: {
          attributes: {
            authorizationEndpoint: 'https://accounts.google.test/o/oauth2/auth',
            clientId: 'google-client-id',
            redirectURI: 'https://secure.test/google-callback',
          },
        },
      }));
      await open();
      await click('[data-test-secure-google]');
      assert.strictEqual(moves[0]?.how, 'assign', 'goes to Google');
      let pending = JSON.parse(sessionStorage.getItem(GOOGLE_SIGN_IN_KEY)!);
      assert.strictEqual(pending.resume.interaction, INTERACTION);

      servers.realmServer('POST _secure-session/google', () =>
        secureSession(SESSION.user, SESSION.token),
      );
      moves.length = 0;
      at(`?state=${pending.state}&code=a-code`, '/secure/google-callback');
      await render(GoogleCallback);
      await settled();
      assert.deepEqual(moves, [
        {
          how: 'replace',
          url: `/secure/authorize?interaction=${INTERACTION}`,
        },
      ]);
      assert.strictEqual(
        JSON.parse(localStorage.getItem(STORAGE_KEY)!).token,
        SESSION.token,
        'the window keeps the session',
      );
    });

    test('a Google sign-in started here comes back to the same flow when a switch this tab left is still noted', async function (assert) {
      let meta = document.createElement('meta');
      meta.name = 'boxel-account-switcher';
      meta.content = 'on';
      document.head.append(meta);
      try {
        // A switch left with Back rather than Cancel.
        sessionStorage.setItem('boxel-secure-switch', '1');
        sessionStorage.setItem(
          'boxel-secure-switch-from',
          '@other:example.test',
        );
        servers.realmServer('GET _secure-session/google', () => ({
          data: {
            attributes: {
              authorizationEndpoint:
                'https://accounts.google.test/o/oauth2/auth',
              clientId: 'google-client-id',
              redirectURI: 'https://secure.test/google-callback',
            },
          },
        }));
        await open();
        await click('[data-test-secure-google]');
        let pending = JSON.parse(sessionStorage.getItem(GOOGLE_SIGN_IN_KEY)!);

        servers.realmServer('POST _secure-session/google', () =>
          secureSession(SESSION.user, SESSION.token),
        );
        moves.length = 0;
        at(`?state=${pending.state}&code=a-code`, '/secure/google-callback');
        await render(GoogleCallback);
        await settled();
        assert.deepEqual(moves, [
          {
            how: 'replace',
            url: `/secure/authorize?interaction=${INTERACTION}`,
          },
        ]);
        assert.strictEqual(
          sessionStorage.getItem('boxel-secure-switch'),
          null,
          'the switch is forgotten',
        );
      } finally {
        meta.remove();
      }
    });
  });

  module('consent', function () {
    test('an app with a metadata document is named by its domain', async function (assert) {
      signedIn();
      shows(cimdDetails());
      await open();
      assert
        .dom('[data-test-authorize-heading]')
        .hasText('Connect example.com to Boxel workspaces?');
      assert.dom('[data-test-authorize-heading]').isFocused();
      assert.dom('[data-test-authorize-account]').hasText(EMAIL);
      assert.dom('[data-test-authorize-sign-out]').hasText('Not you? Sign out');
      assert.dom('[data-test-authorize-app-icon]').exists();
      assert.dom('[data-test-authorize-unverified]').doesNotExist();
      assert
        .dom('[data-test-authorize-scope="boxel:read"]')
        .hasText('See the cards and files in your workspaces.')
        .hasAttribute('data-test-authorize-caution', 'false');
      assert
        .dom('[data-test-authorize-scope="boxel:write"]')
        .hasText(`Caution: ${WRITE.description}`)
        .hasAttribute('data-test-authorize-caution', 'true');
      assert.dom('[data-test-authorize-coverage]').hasText(WORKSPACES.coverage);
      assert
        .dom('[data-test-authorize-terms]')
        .hasText(
          'Once shared, example.com’s use of your data is governed by its own terms and privacy policy, not Boxel’s.',
        );
      assert
        .dom('[data-test-authorize-renew] input')
        .isChecked('keeping the connection for 30 days is the default');
      assert.dom('[data-test-authorize-expiry]').doesNotExist();
      assert
        .dom('[data-test-authorize-connected-apps]')
        .hasText('You can disconnect it any time in Connected apps.');
    });

    test('an app that registered itself is shown as unverified', async function (assert) {
      signedIn();
      shows(dcrDetails());
      await open();
      assert
        .dom('[data-test-authorize-heading]')
        .hasText(`Connect “${CLAIMED_NAME}” to Boxel workspaces?`);
      assert
        .dom('[data-test-authorize-unverified]')
        .hasText(
          `Unverified This app named itself “${CLAIMED_NAME}”. Boxel can’t confirm who made it. It will return to: an app on this computer`,
        );
      assert
        .dom('[data-test-authorize-terms]')
        .includesText(`“${CLAIMED_NAME}”’s use of your data`);
    });

    test('an app that registered itself without a name is named by where it returns', async function (assert) {
      signedIn();
      shows(
        dcrDetails({
          app: {
            kind: 'dynamic',
            shown: 'an app on this computer',
            verified: false,
          },
        }),
      );
      await open();
      assert
        .dom('[data-test-authorize-heading]')
        .hasText('Connect an app on this computer to Boxel workspaces?');
      assert
        .dom('[data-test-authorize-unverified]')
        .includesText(
          'Boxel can’t confirm who made this app. It will return to: an app on this computer',
        );
    });

    test("Boxel's own app has no app icon and no line about another's terms", async function (assert) {
      signedIn();
      shows(
        cimdDetails({
          app: { kind: 'pre-registered', shown: 'Boxel CLI', verified: true },
          outsideApp: false,
        }),
      );
      await open();
      assert
        .dom('[data-test-authorize-heading]')
        .hasText('Connect Boxel CLI to Boxel workspaces?');
      assert.dom('[data-test-authorize-own-app]').hasText('Boxel’s own app.');
      assert.dom('[data-test-authorize-app-icon]').doesNotExist();
      assert.dom('[data-test-authorize-terms]').doesNotExist();
      assert.dom('[data-test-authorize-confirmation]').doesNotExist();
    });

    test("Boxel's own app on this computer shows its confirmation code, and says to allow only a sign-in the user started", async function (assert) {
      signedIn();
      shows(
        cimdDetails({
          app: {
            kind: 'pre-registered',
            shown: 'Boxel CLI',
            verified: true,
            place: 'this-computer',
          },
          outsideApp: false,
          confirmationCode: 'WDJB-MJHT',
        }),
      );
      await open();
      assert
        .dom('[data-test-authorize-heading]')
        .hasText('Connect Boxel CLI to Boxel workspaces?');
      // The app, not where this request came from: someone else may have
      // started it and sent the link.
      assert.dom('[data-test-authorize-own-app]').hasText('Boxel’s own app.');
      assert.dom('[data-test-authorize-unverified]').doesNotExist();
      assert.dom('[data-test-authorize-app-icon]').doesNotExist();
      assert.dom('[data-test-authorize-terms]').doesNotExist();
      assert
        .dom('[data-test-authorize-confirmation]')
        .includesText('Check that Boxel CLI shows this code:');
      assert
        .dom('[data-test-authorize-confirmation-code]')
        .hasText('WDJB-MJHT');
      assert.dom('[data-test-authorize-confirmation-warning]').hasText(
        // The alert speaks its tone first, for those who can't see it.
        'Warning: Only allow this if you just started signing in from Boxel CLI and it shows this code. If someone sent you this link, or asks you to copy the address you land on, choose Deny.',
      );
    });

    test('unchecking renewal says the connection ends after 60 minutes', async function (assert) {
      signedIn();
      shows(cimdDetails());
      servers.realmServer(`POST ${CONSENT}`, () => ({
        status: 201,
        body: { ticket: TICKET },
      }));
      await open();
      await click('[data-test-authorize-renew] input');
      assert
        .dom('[data-test-authorize-expiry]')
        .hasText(
          'The connection ends 60 minutes after you allow it. You’ll need to connect again after that.',
        );
      assert
        .dom('[data-test-authorize-connected-apps]')
        .hasText('You can disconnect it any time in Connected apps.');
      await allow();
      assert.deepEqual(decisions()[0]?.body, {
        decision: 'allow',
        renew: false,
      });
    });

    test('an app that may not renew gets no checkbox, and is told the connection ends', async function (assert) {
      signedIn();
      shows(cimdDetails({ renewalOffered: false }));
      await open();
      assert.dom('[data-test-authorize-renew]').doesNotExist();
      assert
        .dom('[data-test-authorize-expiry]')
        .includesText('ends 60 minutes after you allow it');
      assert
        .dom('[data-test-authorize-connected-apps]')
        .hasText('You can disconnect it any time in Connected apps.');
    });

    test('a flow naming two resources lists each', async function (assert) {
      signedIn();
      shows(
        cimdDetails({
          resources: [
            WORKSPACES,
            {
              id: 'https://realm-server.example.test/billing',
              name: 'Boxel billing',
              description: "Lets the app read your account's usage.",
              coverage: 'This covers your account.',
              scopes: [
                {
                  name: 'billing:read',
                  description: "Read your account's usage.",
                  label: 'Read',
                  caution: false,
                },
              ],
            },
          ],
        }),
      );
      await open();
      assert
        .dom('[data-test-authorize-heading]')
        .hasText('Connect example.com to Boxel?');
      assert.dom('[data-test-authorize-resource]').exists({ count: 2 });
      assert
        .dom(
          '[data-test-authorize-resource="https://realm-server.example.test/billing"] h2',
        )
        .hasText('Boxel billing');
      assert
        .dom('[data-test-authorize-scope="billing:read"]')
        .hasText("Read your account's usage.");
    });

    test('shows only the details the provider answers, whatever else the response carries', async function (assert) {
      signedIn();
      shows({
        ...cimdDetails(),
        logo_uri: 'https://logo.example.test/a.png',
        client_uri: 'https://client-site.example.test/',
        app: {
          kind: 'metadata-document',
          shown: 'example.com',
          verified: true,
          logo_uri: 'https://logo.example.test/a.png',
          client_name: 'A name the client chose',
        },
      });
      await open();
      let page = find('[data-test-authorize-consent]')!;
      assert.notOk(page.textContent!.includes('logo.example.test'));
      assert.notOk(page.textContent!.includes('client-site.example.test'));
      assert.notOk(page.textContent!.includes('A name the client chose'));
      assert.dom('img', page).doesNotExist('no image is loaded');
    });

    test('Allow takes no click until the page has been in view a moment, and waits again when the window loses focus', async function (assert) {
      signedIn();
      shows(cimdDetails());
      await open();
      assert
        .dom('[data-test-authorize-allow]')
        .isDisabled('Allow waits as consent appears');
      assert
        .dom('[data-test-authorize-deny]')
        .isNotDisabled('Deny never waits');
      await waitFor(ALLOW_READY);
      window.dispatchEvent(new Event('blur'));
      await settled();
      assert
        .dom('[data-test-authorize-allow]')
        .isDisabled('Allow waits again once the window loses focus');
      window.dispatchEvent(new Event('focus'));
      await waitFor(ALLOW_READY);
      assert.dom('[data-test-authorize-allow]').isNotDisabled();
    });

    test('focus never starts on Allow, and Enter anywhere can submit nothing', async function (assert) {
      signedIn();
      shows(cimdDetails());
      await open();
      assert.dom('[data-test-authorize-heading]').isFocused();
      let allow = find('[data-test-authorize-allow]') as HTMLButtonElement;
      assert.strictEqual(allow.type, 'button', 'Allow is not a submit button');
      assert.strictEqual(allow.form, null, 'Allow is in no form');
      assert.dom('[data-test-authorize-consent] form').doesNotExist();
    });
  });

  module('the answer', function () {
    test('Allow records the answer, then finishes the flow with its ticket', async function (assert) {
      signedIn();
      shows(cimdDetails());
      servers.realmServer(`POST ${CONSENT}`, () => ({
        status: 201,
        body: { ticket: TICKET },
      }));
      await open();
      await allow();
      let [decision] = decisions();
      assert.deepEqual(decision?.body, { decision: 'allow', renew: true });
      assert.strictEqual(decision?.authorization, `Bearer ${SESSION.token}`);
      assert.deepEqual(moves, [
        { how: 'replace', url: `${FINISH}?ticket=${TICKET}` },
      ]);
      assert
        .dom('[data-test-authorize-outcome="allowed"]')
        .hasText(
          'Returning you to example.com… You can see and disconnect your apps in Connected apps.',
        );
    });

    test('Deny records the answer, and the app is told no', async function (assert) {
      signedIn();
      shows(dcrDetails());
      servers.realmServer(`POST ${CONSENT}`, () => ({
        status: 201,
        body: { ticket: TICKET },
      }));
      await open();
      await click('[data-test-authorize-deny]');
      assert.deepEqual(decisions()[0]?.body, {
        decision: 'deny',
        renew: false,
      });
      assert.deepEqual(moves, [
        { how: 'replace', url: `${FINISH}?ticket=${TICKET}` },
      ]);
      assert
        .dom('[data-test-authorize-outcome="denied"]')
        .hasText(
          `“${CLAIMED_NAME}” was not connected Nothing was shared. Returning you to an app on this computer…`,
        );
    });

    test('a second click while the answer is recorded sends nothing more', async function (assert) {
      signedIn();
      shows(cimdDetails());
      let answer!: (value: Answer) => void;
      servers.realmServer(
        `POST ${CONSENT}`,
        () => new Promise<Answer>((resolve) => (answer = resolve)),
      );
      await open();
      await waitFor(ALLOW_READY);
      click('[data-test-authorize-allow]');
      await waitFor('[data-test-authorize-deny][disabled]');
      assert.dom('[data-test-authorize-deny]').isDisabled();
      answer({ status: 201, body: { ticket: TICKET } });
      await settled();
      assert.strictEqual(decisions().length, 1);
    });

    test("an answer that isn't confirmed can be given again, and then finishes the flow", async function (assert) {
      signedIn();
      shows(cimdDetails());
      let sent = 0;
      servers.realmServer(`POST ${CONSENT}`, () =>
        sent++ === 0
          ? { status: 500, body: { error: 'whatever' } }
          : { status: 201, body: { ticket: TICKET } },
      );
      await open();
      await allow();
      assert
        .dom('[data-test-authorize-error]')
        .includesText('Boxel couldn’t confirm your answer. Try again.');
      assert.dom('[data-test-authorize-allow]').isNotDisabled();
      assert.deepEqual(moves, []);
      await allow();
      assert.strictEqual(decisions().length, 2);
      assert.deepEqual(moves, [
        { how: 'replace', url: `${FINISH}?ticket=${TICKET}` },
      ]);
    });

    test('a flow answered meanwhile ends without finishing or cancelling', async function (assert) {
      signedIn();
      shows(cimdDetails());
      servers.realmServer(`POST ${CONSENT}`, () => ({
        status: 409,
        body: { error: 'decided' },
      }));
      await open();
      await allow();
      assert
        .dom('[data-test-oauth-error="answered"] [data-test-secure-title]')
        .hasText('This request was already answered')
        .isFocused('what replaced consent takes focus, so it is read');
      assert.dom('[data-test-oauth-error-return]').doesNotExist();
      assert.deepEqual(moves, [], 'never sent to the cancel route');
    });

    test('each refusal that ends the flow shows its error page state, from Allow and from Deny', async function (assert) {
      for (let button of ['allow', 'deny']) {
        for (let [status, error, state] of ENDED_STATES) {
          let label = `${button}: ${status}`;
          signedIn();
          shows(cimdDetails());
          servers.realmServer(`POST ${CONSENT}`, () => ({
            status,
            body: { error },
          }));
          await open();
          if (button === 'allow') {
            await allow();
          } else {
            await click('[data-test-authorize-deny]');
          }
          assert.dom(`[data-test-oauth-error="${state}"]`).exists(label);
          assert.dom('[data-test-authorize-consent]').doesNotExist(label);
          assert.dom('[data-test-oauth-error-return]').doesNotExist(label);
          assert.deepEqual(moves, [], label);
        }
      }
      assert.strictEqual(
        servers.requests('realm-server', `GET ${ERROR_DETAILS}`).length,
        0,
        'with no reference, nothing is looked up',
      );
    });

    test('an answer the provider ended the flow for offers "Return" where the provider does', async function (assert) {
      signedIn();
      shows(cimdDetails());
      servers.realmServer(`POST ${CONSENT}`, () => ({
        status: 400,
        body: { error: 'bad-request', reference: REF },
      }));
      servers.realmServer(`GET ${ERROR_DETAILS}`, () => ({
        error: 'server_error',
        reason: 'unreadable-decision',
        app: {
          kind: 'metadata-document',
          shown: 'example.com',
          verified: true,
        },
        returnOffered: true,
      }));
      await open();
      await allow();
      await waitFor('[data-test-oauth-error="cant-continue"]');
      assert
        .dom('[data-test-oauth-error-return]')
        .hasText('Return to example.com')
        .hasAttribute('href', ERROR_RETURN);
      assert.deepEqual(moves, [], 'the page sends the browser nowhere itself');
      assert.strictEqual(
        window.location.search,
        `?error=${REF}`,
        "the error's reference replaces the flow in the address",
      );

      // A reload reads the error from the address, with its "Return".
      await render(AuthorizePage);
      await settled();
      assert
        .dom(
          '[data-test-oauth-error="cant-continue"] [data-test-oauth-error-return]',
        )
        .hasAttribute('href', ERROR_RETURN);
      assert.strictEqual(
        servers.requests('realm-server', `GET ${CONSENT}`).length,
        1,
        'without asking for the flow again',
      );
    });

    test('an ended flow brought back from the browser cache looks its error up again, not the flow', async function (assert) {
      signedIn();
      shows(cimdDetails());
      servers.realmServer(`POST ${CONSENT}`, () => ({
        status: 400,
        body: { error: 'bad-request', reference: REF },
      }));
      let stored = {
        error: 'server_error',
        reason: 'unreadable-decision',
        app: {
          kind: 'metadata-document',
          shown: 'example.com',
          verified: true,
        },
        returnOffered: true,
      };
      servers.realmServer(`GET ${ERROR_DETAILS}`, () => stored);
      await open();
      await allow();
      await waitFor('[data-test-oauth-error="cant-continue"]');
      let restore = async () => {
        window.dispatchEvent(
          new PageTransitionEvent('pageshow', { persisted: true }),
        );
        await settled();
      };

      await restore();
      assert
        .dom(
          '[data-test-oauth-error="cant-continue"] [data-test-oauth-error-return]',
        )
        .hasAttribute('href', ERROR_RETURN);
      assert.strictEqual(
        servers.requests('realm-server', `GET ${CONSENT}`).length,
        1,
        'the flow is not asked for again',
      );
      assert.strictEqual(
        servers.requests('realm-server', `GET ${ERROR_DETAILS}`).length,
        2,
        'the error is looked up again',
      );

      // "Return" spends the reference.
      servers.realmServer(`GET ${ERROR_DETAILS}`, () => ({
        status: 404,
        body: { error: 'expired' },
      }));
      await restore();
      assert.dom('[data-test-oauth-error="expired"]').exists();
      assert.dom('[data-test-oauth-error-return]').doesNotExist();
      assert.strictEqual(
        servers.requests('realm-server', `GET ${CONSENT}`).length,
        1,
      );
    });

    test('an ended flow whose return the provider doesn\'t offer has no "Return"', async function (assert) {
      signedIn();
      shows(cimdDetails());
      servers.realmServer(`POST ${CONSENT}`, () => ({
        status: 400,
        body: { error: 'bad-request', reference: REF },
      }));
      servers.realmServer(`GET ${ERROR_DETAILS}`, () => ({
        error: 'server_error',
        reason: 'unreadable-decision',
        app: {
          kind: 'metadata-document',
          shown: 'example.com',
          verified: true,
        },
        returnOffered: false,
      }));
      await open();
      await allow();
      await waitFor('[data-test-oauth-error="cant-continue"]');
      assert.dom('[data-test-oauth-error-return]').doesNotExist();
    });

    test('a reference sent with a 403 is never followed', async function (assert) {
      signedIn();
      shows(cimdDetails());
      servers.realmServer(`POST ${CONSENT}`, () => ({
        status: 403,
        body: { error: 'forbidden', reference: REF },
      }));
      await open();
      await allow();
      assert.dom('[data-test-oauth-error="cant-continue"]').exists();
      assert.dom('[data-test-oauth-error-return]').doesNotExist();
      assert.strictEqual(
        servers.requests('realm-server', `GET ${ERROR_DETAILS}`).length,
        0,
      );
      assert.notStrictEqual(window.location.search, `?error=${REF}`);
    });

    test('a reference not of the shape the provider issues is never looked up', async function (assert) {
      signedIn();
      shows(cimdDetails());
      servers.realmServer(`POST ${CONSENT}`, () => ({
        status: 400,
        body: { error: 'bad-request', reference: '../_secure-session' },
      }));
      await open();
      await allow();
      assert.dom('[data-test-oauth-error="cant-continue"]').exists();
      assert.dom('[data-test-oauth-error-return]').doesNotExist();
      assert.deepEqual(
        servers
          .requests('realm-server')
          .filter((r) => r.path.startsWith('_oauth-provider/error')),
        [],
      );
    });

    test('the answer is given under the session that loaded consent, even when another is stored since', async function (assert) {
      signedIn();
      shows(cimdDetails());
      servers.realmServer(`POST ${CONSENT}`, () => ({
        status: 201,
        body: { ticket: TICKET },
      }));
      await open();
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          ...SESSION,
          token: 'another-window-session',
          user: '@someone-else:example.test',
        }),
      );
      await allow();
      assert.strictEqual(
        decisions()[0]?.authorization,
        `Bearer ${SESSION.token}`,
      );
    });

    test('an answer refused as signed out asks for a sign-in, says why, and finishes nothing', async function (assert) {
      signedIn();
      shows(cimdDetails());
      servers.realmServer(`POST ${CONSENT}`, () => ({
        status: 401,
        body: { error: 'signed-out' },
      }));
      await open();
      await allow();
      assert
        .dom('[data-test-secure-sign-in-title]')
        .hasText('Sign in to Boxel to connect an app')
        .isFocused('the heading of what replaced consent takes focus');
      assert
        .dom('[data-test-authorize-session-ended]')
        .hasText(
          'Your sign-in ended before your answer was recorded. Sign in again to answer.',
        );
      assert.deepEqual(moves, []);
    });

    test('an answer refused under a session the server ended is sent again under its renewal', async function (assert) {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(SESSION));
      let checks = 0;
      servers.realmServer('GET _secure-session', () =>
        checks++ === 0 ? {} : { status: 401, body: {} },
      );
      servers.realmServer('POST _secure-session/renewal', () => ({
        data: {
          attributes: {
            token: 'renewed-window-session',
            user: SESSION.user,
            expiresAt: SESSION.expiresAt,
          },
        },
      }));
      shows(cimdDetails());
      let sent = 0;
      servers.realmServer(`POST ${CONSENT}`, () =>
        sent++ === 0
          ? { status: 401, body: { error: 'signed-out' } }
          : { status: 201, body: { ticket: TICKET } },
      );
      await open();
      await allow();
      assert.deepEqual(
        decisions().map((r) => r.authorization),
        [`Bearer ${SESSION.token}`, 'Bearer renewed-window-session'],
      );
      assert.deepEqual(moves, [
        { how: 'replace', url: `${FINISH}?ticket=${TICKET}` },
      ]);
    });

    test('"Not you?" waits while an answer is being recorded', async function (assert) {
      signedIn();
      shows(cimdDetails());
      let answer!: (value: Answer) => void;
      servers.realmServer(
        `POST ${CONSENT}`,
        () => new Promise<Answer>((resolve) => (answer = resolve)),
      );
      await open();
      await waitFor(ALLOW_READY);
      click('[data-test-authorize-allow]');
      await waitFor('[data-test-authorize-sign-out][disabled]');
      assert.dom('[data-test-authorize-sign-out]').isDisabled();
      answer({ status: 201, body: { ticket: TICKET } });
      await settled();
    });

    test('"Not you?" signs out and asks for a sign-in in the same flow', async function (assert) {
      signedIn();
      shows(cimdDetails());
      servers.realmServer('DELETE _secure-session', () => ({
        network: 'down',
      }));
      await open();
      await click('[data-test-authorize-sign-out]');
      assert
        .dom('[data-test-secure-sign-in-title]')
        .hasText('Sign in to Boxel to connect an app')
        .isFocused('the heading of what replaced consent takes focus');
      assert.strictEqual(
        localStorage.getItem(STORAGE_KEY),
        null,
        'the session is forgotten even when the server cannot be reached',
      );
      assert.strictEqual(
        servers.requests('realm-server', 'DELETE _secure-session').length,
        1,
      );
    });

    test('"Not you?" ends the session consent was shown under, not one another window stored since', async function (assert) {
      signedIn();
      shows(cimdDetails());
      servers.realmServer('DELETE _secure-session', () => ({}));
      await open();
      let another = {
        ...SESSION,
        token: 'another-window-session',
        user: '@someone-else:example.test',
      };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(another));
      await click('[data-test-authorize-sign-out]');
      await settled();
      assert.deepEqual(
        servers
          .requests('realm-server', 'DELETE _secure-session')
          .map((r) => r.authorization),
        [`Bearer ${SESSION.token}`],
      );
      assert.deepEqual(
        JSON.parse(localStorage.getItem(STORAGE_KEY)!),
        another,
        "the other window's session is kept",
      );
    });
  });

  module("a request that can't go on", function () {
    test('an error from the provider shows no consent, and asks nothing', async function (assert) {
      signedIn();
      await open(`?interaction=${INTERACTION}&error=expired`);
      assert.dom('[data-test-oauth-error="expired"]').exists();
      assert.dom('[data-test-authorize-consent]').doesNotExist();
      assert.strictEqual(servers.requests('realm-server').length, 0);
    });

    test("an interaction ID that isn't one asks nothing", async function (assert) {
      signedIn();
      await open('?interaction=..%2F_secure-session');
      assert
        .dom('[data-test-oauth-error="cant-continue"] [data-test-secure-title]')
        .hasText('This request can’t continue');
      assert.strictEqual(servers.requests('realm-server').length, 0);
    });

    test('each refusal that ends the flow shows its error page state, without consent', async function (assert) {
      for (let [status, error, state] of ENDED_STATES) {
        signedIn();
        servers.realmServer(`GET ${CONSENT}`, () => ({
          status,
          body: { error },
        }));
        await open();
        assert.dom(`[data-test-oauth-error="${state}"]`).exists(`${status}`);
        assert.dom('[data-test-authorize-consent]').doesNotExist(`${status}`);
        assert.dom('[data-test-oauth-error-return]').doesNotExist(`${status}`);
        assert.deepEqual(moves, [], `${status} sends the browser nowhere`);
      }
    });

    test('Boxel not answering offers to try again', async function (assert) {
      signedIn();
      servers.realmServer(`GET ${CONSENT}`, () => ({
        status: 503,
        body: { error: 'unavailable' },
      }));
      await open();
      assert.dom('[data-test-authorize-unavailable]').exists();
      shows(cimdDetails());
      await click('[data-test-authorize-retry]');
      await waitFor('[data-test-authorize-consent]');
      assert.dom('[data-test-authorize-heading]').isFocused();
    });

    test('consent refused under a session the server ended is read again under its renewal', async function (assert) {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(SESSION));
      let checks = 0;
      servers.realmServer('GET _secure-session', () =>
        checks++ === 0 ? {} : { status: 401, body: {} },
      );
      servers.realmServer('POST _secure-session/renewal', () => ({
        data: {
          attributes: {
            token: 'renewed-window-session',
            user: SESSION.user,
            expiresAt: SESSION.expiresAt,
          },
        },
      }));
      let reads = 0;
      servers.realmServer(`GET ${CONSENT}`, () =>
        reads++ === 0
          ? { status: 401, body: { error: 'signed-out' } }
          : cimdDetails(),
      );
      await open();
      assert.dom('[data-test-authorize-consent]').exists();
      assert.deepEqual(
        consentRequests().map((r) => r.authorization),
        [`Bearer ${SESSION.token}`, 'Bearer renewed-window-session'],
      );
    });

    test('a session the server has ended asks for a sign-in', async function (assert) {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(SESSION));
      let checks = 0;
      servers.realmServer('GET _secure-session', () =>
        checks++ === 0 ? {} : { status: 401, body: {} },
      );
      servers.realmServer('POST _secure-session/renewal', () => ({
        status: 401,
        body: {},
      }));
      servers.realmServer(`GET ${CONSENT}`, () => ({
        status: 401,
        body: { error: 'signed-out' },
      }));
      await open();
      assert
        .dom('[data-test-secure-sign-in-title]')
        .hasText('Sign in to Boxel to connect an app');
    });

    test('a load overtaken by a newer one changes nothing', async function (assert) {
      signedIn();
      shows(cimdDetails());
      await open();
      let slow!: (value: Answer) => void;
      let reads = 0;
      servers.realmServer(`GET ${CONSENT}`, () =>
        reads++ === 0
          ? new Promise<Answer>((resolve) => (slow = resolve))
          : { status: 409, body: { error: 'decided' } },
      );
      let restore = () =>
        window.dispatchEvent(
          new PageTransitionEvent('pageshow', { persisted: true }),
        );
      restore();
      await waitFor('[data-test-authorize-loading]');
      await new Promise((resolve) => setTimeout(resolve, 0));
      restore();
      await waitFor('[data-test-oauth-error="answered"]');
      slow(cimdDetails());
      await settled();
      assert.dom('[data-test-oauth-error="answered"]').exists();
      assert.dom('[data-test-authorize-consent]').doesNotExist();
    });

    test('a page brought back from the browser cache asks again', async function (assert) {
      signedIn();
      shows(cimdDetails());
      await open();
      assert.dom('[data-test-authorize-consent]').exists();
      servers.realmServer(`GET ${CONSENT}`, () => ({
        status: 409,
        body: { error: 'decided' },
      }));
      window.dispatchEvent(
        new PageTransitionEvent('pageshow', { persisted: true }),
      );
      await settled();
      assert.dom('[data-test-oauth-error="answered"]').exists();
    });
  });
});
