import { click, waitFor } from '@ember/test-helpers';

import { getService } from '@universal-ember/test-support';
import { module, test } from 'qunit';

import { insertPermissions, realmPolicyRef } from '@cardstack/runtime-common';
import {
  ANONYMOUS_VISITOR,
  VISITOR_RULE_SOURCE,
} from '@cardstack/runtime-common/visitor-rules';

import { getDbAdapter, realmConfigCardJSON, testRealmURL } from '../helpers';
import { setupCatalogTestSubset } from '../helpers/catalog-test-subset';
import {
  HOME_PAGE_RULES,
  SPACE_URL,
  VIEWABLE,
  type FakeHostURLs,
} from '../helpers/fake-host-urls';
import { openManager, setupHostURLManager } from '../helpers/host-url-manager';

// The wizard that puts a workspace on the web, up to the address: how it
// works, and whether visitors who aren't signed in can see the home page. The
// realm server's answers are faked (`FakeHostURLs`), and the policy rules the
// wizard writes are written to the test realm itself.

const NOT_VIEWABLE = {
  ...VIEWABLE,
  homeCardReadable: false,
  homeCardStatus: 401,
  anonymousCanView: false,
};

// Reads a file of the test realm as the wizard wrote it.
async function readRealmJSON(path: string) {
  let { status, content } = await getService('card-service').getSource(
    new URL(path, testRealmURL),
  );
  return status === 200 ? JSON.parse(content) : undefined;
}

async function openAccessStep() {
  await openManager();
  await click('[data-test-wizard-next]');
  await waitFor('[data-test-visitor-access]');
}

// The test realm's user reads it by the same permission as everyone until they
// have their own.
async function giveUserTheirOwnPermissions() {
  await insertPermissions(await getDbAdapter(), new URL(testRealmURL), {
    '@testuser:localhost': ['read', 'write', 'realm-owner'],
  });
}

// Rules written by hand, which the wizard leaves alone. One carries a rate
// limit and the wizard's mark, as one of its rules does once someone changes
// it. The other has exactly the form of a rule the wizard writes, but not its
// mark.
const PLAIN_RULE = {
  targetType: { module: `${testRealmURL}person`, name: 'Person' },
  paths: ['Notes/'],
  grants: [{ operation: 'read', where: 'actor() == "anonymous"' }],
};
const HAND_WRITTEN_RULE = {
  targetType: { module: `${testRealmURL}person`, name: 'Person' },
  paths: ['Person/'],
  grants: [
    {
      operation: 'read',
      where: 'actor() == "anonymous"',
      rateLimitRequests: '5',
    },
  ],
  source: VISITOR_RULE_SOURCE,
};

module('Acceptance | host URL manager | visitor access', function (hooks) {
  let state = setupHostURLManager(
    hooks,
    realmConfigCardJSON({ name: 'Test Workspace B' }),
  );
  // After the helper, which sets up the app this hook reads services from.
  setupCatalogTestSubset(hooks);
  let fake: FakeHostURLs;
  hooks.beforeEach(function () {
    fake = state.fake;
    fake.isHomePagePublic = false;
  });

  test('one button makes the home page public, and only then can the address be chosen', async function (assert) {
    await openManager();
    assert
      .dom('[data-test-host-url-manager]')
      .containsText('Put Test Workspace B on the web');
    assert.dom('[data-test-host-url-how-it-works]').exists();
    assert.dom('[data-test-wizard-back]').doesNotExist();

    await click('[data-test-wizard-next]');
    assert
      .dom('[data-test-visitor-access-state]')
      .containsText('Visitors can’t see your home page yet.');
    assert
      .dom('[data-test-visitor-access-hidden-cards]')
      .doesNotExist('the home page links to no hidden card');
    assert
      .dom('[data-test-wizard-hint]')
      .hasText('Make your home page public to go on.');
    await click('[data-test-wizard-next]');
    assert.dom('[data-test-wizard-hint]').doesNotExist('the alert says it');
    assert
      .dom('[data-test-pretui-wizard-refusal]')
      .containsText('Make your home page public to go on.');
    assert.dom('[data-test-host-url-address-step]').doesNotExist();
    assert.strictEqual(
      await readRealmJSON('policy.json'),
      undefined,
      'nothing is written before the button is pressed',
    );

    await click('[data-test-visitor-access-save]');
    assert
      .dom('[data-test-visitor-access-state]')
      .containsText('Visitors can see your home page.');
    assert.dom('[data-test-visitor-access-save]').doesNotExist();
    assert
      .dom('[data-test-visitor-access]')
      .isFocused('focus stays in the step when the button is gone');

    let policy = await readRealmJSON('policy.json');
    assert.deepEqual(policy.data.attributes.rules, HOME_PAGE_RULES);
    assert.deepEqual(policy.data.meta.adoptsFrom, realmPolicyRef);
    let realmConfig = await readRealmJSON('realm.json');
    assert.strictEqual(
      realmConfig.data.attributes.policy,
      `${testRealmURL}policy`,
    );
    assert.strictEqual(
      realmConfig.data.attributes.cardInfo.name,
      'Test Workspace B',
      'the rest of the realm settings are kept',
    );

    await click('[data-test-wizard-next]');
    assert.dom('[data-test-host-url-address-step]').exists();
    await click('[data-test-mount="boxel-space"]');
    await waitFor(`[data-test-host-url="${SPACE_URL}"]`);

    await click('[data-test-wizard-back]');
    assert
      .dom('[data-test-visitor-access-state]')
      .containsText('Visitors can see your home page.');
    await click('[data-test-wizard-back]');
    assert
      .dom('[data-test-host-url-how-it-works]')
      .containsText(
        SPACE_URL.replace('https://', ''),
        'the drawing shows the address the workspace has',
      );
    await click('[data-test-wizard-next]');
    await click('[data-test-wizard-next]');
    assert.dom(`[data-test-host-url="${SPACE_URL}"]`).exists();
  });

  test('warns about private cards the home page links to, without stopping, and opens the policy card', async function (assert) {
    fake.hiddenCards = ['About us', 'Contact', 'Cedar Hearth', 'Blog', 'Shop'];
    await openAccessStep();
    assert
      .dom('[data-test-visitor-access-hidden-cards]')
      .containsText('Your home page links to 5 cards visitors can’t see')
      .containsText(
        'About us, Contact, Cedar Hearth and 2 more. No policy lets visitors see them yet. People signed in to Boxel may still be able to read them.',
      );
    assert
      .dom('[data-test-visitor-access-open-policy]')
      .doesNotExist('there may be no policy card yet');

    await click('[data-test-visitor-access-save]');
    assert.dom('[data-test-visitor-access-hidden-cards]').exists();
    await click('[data-test-wizard-next]');
    assert.dom('[data-test-host-url-address-step]').exists();

    await click('[data-test-wizard-back]');
    await click('[data-test-visitor-access-open-policy]');
    assert.dom('[data-test-host-url-manager]').doesNotExist();
    await waitFor(`[data-test-stack-card="${testRealmURL}policy"]`);
    assert.dom(`[data-test-stack-card="${testRealmURL}policy"]`).exists();
  });

  test('the warning names one or two cards in full', async function (assert) {
    fake.hiddenCards = ['About us'];
    await openAccessStep();
    assert
      .dom('[data-test-visitor-access-hidden-cards]')
      .containsText('Your home page links to 1 card visitors can’t see')
      .containsText('About us. No policy lets visitors see it yet.');

    fake.hiddenCards = ['About us', 'Contact'];
    await click('[data-test-host-url-manager] [data-test-close-modal]');
    await click('[data-test-publish-realm-button]');
    await click('[data-test-wizard-next]');
    assert
      .dom('[data-test-visitor-access-hidden-cards]')
      .containsText(
        'About us and Contact. No policy lets visitors see them yet.',
      );
  });

  test('with a public home page, the wizard opens at the address, and the step before offers no button', async function (assert) {
    fake.isHomePagePublic = true;
    await openManager();
    assert.dom('[data-test-host-url-address-step]').exists();
    await click('[data-test-wizard-back]');
    assert
      .dom('[data-test-visitor-access-state]')
      .containsText('Visitors can see your home page.');
    assert.dom('[data-test-visitor-access-save]').doesNotExist();
  });

  test('with a public home page that links to private cards, the wizard opens at the warning, before and after a mount', async function (assert) {
    fake.isHomePagePublic = true;
    fake.hiddenCards = ['About us'];
    await openManager();
    assert.dom('[data-test-visitor-access-hidden-cards]').exists();

    await click('[data-test-wizard-next]');
    await click('[data-test-mount="boxel-space"]');
    await waitFor(`[data-test-host-url="${SPACE_URL}"]`);
    await click('[data-test-host-url-manager] [data-test-close-modal]');
    await click('[data-test-publish-realm-button]');
    assert.dom('[data-test-visitor-access-hidden-cards]').exists();
    await click('[data-test-wizard-next]');
    assert.dom(`[data-test-host-url="${SPACE_URL}"]`).exists();
  });

  test('when everyone can read the workspace, hides every card but the home page once the user confirms', async function (assert) {
    fake.isHomePagePublic = true;
    await giveUserTheirOwnPermissions();
    let realmService = getService('realm') as any;
    let revokePublicRead = realmService.revokePublicRead;
    let rulesAtRevoke: unknown;
    realmService.revokePublicRead = async (realmURL: string) => {
      rulesAtRevoke = (await readRealmJSON('policy.json'))?.data.attributes
        .rules;
      fake.hiddenCards = ['About us'];
      await revokePublicRead.call(realmService, realmURL);
    };
    try {
      await openManager();
      await click('[data-test-wizard-back]');
      assert
        .dom('[data-test-visitor-access-state]')
        .containsText('Every card in the workspace is public');

      await click('[data-test-visitor-access-hide]');
      assert.dom('[data-test-visitor-access-confirm-hide]').isFocused();
      await click('[data-test-visitor-access-cancel-hide]');
      assert.dom('[data-test-visitor-access-hide]').isFocused();
      assert.strictEqual(rulesAtRevoke, undefined, 'nothing changes yet');

      await click('[data-test-visitor-access-hide]');
      await click('[data-test-visitor-access-confirm-hide-button]');
      assert.deepEqual(
        rulesAtRevoke,
        HOME_PAGE_RULES,
        'the home page has its own rules before the permission is removed',
      );
      assert
        .dom('[data-test-visitor-access-state]')
        .containsText('Visitors can see your home page.')
        .doesNotContainText('Every card');
      assert
        .dom('[data-test-visitor-access-hidden-cards]')
        .containsText('About us');
      assert.dom('[data-test-visitor-access-hide]').doesNotExist();
      assert.dom('[data-test-visitor-access]').isFocused();
    } finally {
      realmService.revokePublicRead = revokePublicRead;
    }
  });

  test('when the other cards can’t be hidden, says why and keeps the question open', async function (assert) {
    fake.isHomePagePublic = true;
    let realmService = getService('realm') as any;
    let revokePublicRead = realmService.revokePublicRead;
    realmService.revokePublicRead = async () => {
      throw new Error('Only an administrator can do this');
    };
    try {
      await openManager();
      await click('[data-test-wizard-back]');
      await click('[data-test-visitor-access-hide]');
      await click('[data-test-visitor-access-confirm-hide-button]');
      assert
        .dom('[data-test-visitor-access-save-error]')
        .containsText('Couldn’t hide your other cards. Try again.')
        .containsText('Only an administrator can do this');
      assert
        .dom('[data-test-visitor-access-confirm-hide-button]')
        .isNotDisabled()
        .isFocused();
      assert
        .dom('[data-test-visitor-access-state]')
        .containsText('Every card in the workspace is public');
    } finally {
      realmService.revokePublicRead = revokePublicRead;
    }
  });

  test('a workspace given a policy card in the meantime keeps it', async function (assert) {
    await openAccessStep();
    let realmConfig = await readRealmJSON('realm.json');
    realmConfig.data.attributes.policy = `${testRealmURL}theirs`;
    await getService('card-service').saveSource(
      new URL('realm.json', testRealmURL),
      JSON.stringify(realmConfig),
      'editor',
    );

    await click('[data-test-visitor-access-save]');
    assert
      .dom('[data-test-visitor-access-save-error]')
      .containsText('Someone gave this workspace a policy card');
    assert.strictEqual(
      (await readRealmJSON('realm.json')).data.attributes.policy,
      `${testRealmURL}theirs`,
    );
    assert.strictEqual(await readRealmJSON('policy.json'), undefined);
  });

  test('after the save, the address step opens once the realm takes in the new policy', async function (assert) {
    // The home page check keeps answering for the old rules for two checks
    // after the save, as it does while the realm indexes the policy card.
    let checksAtSave: number | undefined;
    Object.defineProperty(fake, 'homePage', {
      configurable: true,
      get: () =>
        checksAtSave !== undefined && fake.homePageChecks > checksAtSave + 2
          ? VIEWABLE
          : NOT_VIEWABLE,
    });

    await openAccessStep();
    checksAtSave = fake.homePageChecks;
    await click('[data-test-visitor-access-save]');

    assert.dom('[data-test-home-page-not-viewable]').doesNotExist();
    await click('[data-test-wizard-next]');
    assert.dom('[data-test-host-url-address-step]').exists();
  });

  test('when the save doesn’t reach visitors in time, says why and offers to check again', async function (assert) {
    fake.homePage = NOT_VIEWABLE;
    await openAccessStep();
    assert.dom('[data-test-home-page-not-viewable]').doesNotExist();
    await click('[data-test-visitor-access-save]');
    assert
      .dom('[data-test-visitor-access-state]')
      .containsText('A change can take a minute to reach them.');
    assert.dom('[data-test-home-page-not-viewable]').exists();
    assert.dom('[data-test-visitor-access-save]').doesNotExist();

    fake.homePage = VIEWABLE;
    await click('[data-test-visitor-access-recheck]');
    assert.dom('[data-test-home-page-not-viewable]').doesNotExist();
    assert
      .dom('[data-test-visitor-access]')
      .isFocused('focus stays in the step when the button is gone');
    await click('[data-test-wizard-next]');
    assert.dom('[data-test-host-url-address-step]').exists();
  });

  test('when the home page needs other rules than the ones saved, checking again offers to save those', async function (assert) {
    fake.homePage = NOT_VIEWABLE;
    await openAccessStep();
    await click('[data-test-visitor-access-save]');

    let changed = [{ ...HOME_PAGE_RULES[0], paths: ['new-home.json'] }];
    fake.homePageRules = changed;
    await click('[data-test-visitor-access-recheck]');
    assert.dom('[data-test-visitor-access-recheck]').doesNotExist();
    fake.homePage = VIEWABLE;
    await click('[data-test-visitor-access-save]');
    assert.deepEqual(
      (await readRealmJSON('policy.json')).data.attributes.rules,
      changed,
    );
  });

  test('when the home page can’t be checked after the save, says so and offers to check again', async function (assert) {
    let failing = false;
    Object.defineProperty(fake, 'homePage', {
      configurable: true,
      get: () => {
        if (failing) {
          throw new Error('The server didn’t answer');
        }
        return undefined;
      },
    });
    await openAccessStep();
    failing = true;
    await click('[data-test-visitor-access-save]');
    assert
      .dom('[data-test-visitor-access-recheck-error]')
      .containsText('The server didn’t answer');
    assert.dom('[data-test-visitor-access-save-error]').doesNotExist();

    failing = false;
    await click('[data-test-visitor-access-recheck]');
    assert.dom('[data-test-visitor-access-recheck-error]').doesNotExist();
    await click('[data-test-wizard-next]');
    assert.dom('[data-test-host-url-address-step]').exists();
  });

  test('when the linked cards can’t be loaded, says why and offers a retry', async function (assert) {
    fake.visitorAccessError = 'The policy card could not be read';
    await openAccessStep();
    assert
      .dom('[data-test-visitor-access-load-error]')
      .containsText('The policy card could not be read');
    assert.dom('[data-test-visitor-access-save]').isDisabled();

    fake.visitorAccessError = undefined;
    await click('[data-test-visitor-access-retry-load]');
    assert.dom('[data-test-visitor-access-load-error]').doesNotExist();
    assert.dom('[data-test-visitor-access-save]').isEnabled();
  });

  test('a policy card in another realm is not changed', async function (assert) {
    fake.policyCardOverride = 'http://elsewhere.test/org/policies/shared';
    await openAccessStep();
    assert
      .dom('[data-test-visitor-access-foreign-policy]')
      .containsText('http://elsewhere.test/org/policies/shared');
    assert.dom('[data-test-visitor-access-save]').doesNotExist();
  });

  test('when the realm’s root redirects, says so and goes no further', async function (assert) {
    fake.homePage = {
      ...VIEWABLE,
      anonymousCanView: false,
      redirectTo: 'https://example.test/elsewhere',
    };
    await openAccessStep();
    assert
      .dom('[data-test-home-page-not-viewable]')
      .containsText('https://example.test/elsewhere');
    assert
      .dom('[data-test-visitor-access-save]')
      .doesNotExist('a public home card would not stop the redirect');
    await click('[data-test-wizard-next]');
    assert.dom('[data-test-host-url-address-step]').doesNotExist();
  });
});

module(
  'Acceptance | host URL manager | visitor access with a policy',
  function (hooks) {
    // A policy card in the realm that holds two rules written by hand, one the
    // wizard wrote for an earlier home page, and a marked one that opens a
    // whole folder, to searches too.
    let state = setupHostURLManager(
      hooks,
      realmConfigCardJSON({
        name: 'Test Workspace B',
        policy: `${testRealmURL}access/policy`,
      }),
      {
        'access/policy.json': {
          data: {
            type: 'card',
            attributes: {
              rules: [
                HAND_WRITTEN_RULE,
                PLAIN_RULE,
                { ...HOME_PAGE_RULES[0], paths: ['old-home.json'] },
                {
                  ...HOME_PAGE_RULES[0],
                  paths: ['Person/'],
                  grants: [
                    { operation: 'read', where: ANONYMOUS_VISITOR },
                    { operation: 'query', where: ANONYMOUS_VISITOR },
                  ],
                },
              ],
            },
            meta: { adoptsFrom: realmPolicyRef },
          },
        },
      },
    );
    setupCatalogTestSubset(hooks);
    hooks.beforeEach(function () {
      state.fake.isHomePagePublic = false;
    });

    test('a save replaces the rules the wizard wrote and keeps the others, even one of the same form', async function (assert) {
      await openAccessStep();
      await click('[data-test-visitor-access-save]');
      assert.dom('[data-test-visitor-access-save]').doesNotExist();

      assert.deepEqual(
        (await readRealmJSON('access/policy.json')).data.attributes.rules,
        [HAND_WRITTEN_RULE, PLAIN_RULE, ...HOME_PAGE_RULES],
      );
      assert.strictEqual(
        await readRealmJSON('policy.json'),
        undefined,
        'no second policy card is made',
      );
    });

    // The workspace names its policy card already, so nothing but the hiding
    // itself makes the app read the workspace's info again.
    test('hiding every card but the home page shows at once that not everyone can read the workspace', async function (assert) {
      state.fake.isHomePagePublic = true;
      await giveUserTheirOwnPermissions();
      await openManager();
      await click('[data-test-wizard-back]');
      assert
        .dom('[data-test-visitor-access-state]')
        .containsText('Every card in the workspace is public');

      await click('[data-test-visitor-access-hide]');
      await click('[data-test-visitor-access-confirm-hide-button]');
      assert
        .dom('[data-test-visitor-access-state]')
        .containsText('Visitors can see your home page.')
        .doesNotContainText('Every card');
      assert.dom('[data-test-visitor-access-hide]').doesNotExist();
    });

    test('once the other cards are hidden, a failure to read the workspace’s info again isn’t reported as a failure to hide them', async function (assert) {
      state.fake.isHomePagePublic = true;
      await giveUserTheirOwnPermissions();
      await openManager();
      await click('[data-test-wizard-back]');

      let isPermissionRemoved = false;
      let failedReads = 0;
      getService('network').virtualNetwork.mount(
        async (request) => {
          if (
            request.method === 'PATCH' &&
            request.url === `${testRealmURL}_permissions`
          ) {
            isPermissionRemoved = true;
          }
          if (isPermissionRemoved && request.url === `${testRealmURL}_info`) {
            failedReads++;
            return new Response('Unavailable', { status: 503 });
          }
          return null;
        },
        { prepend: true },
      );

      await click('[data-test-visitor-access-hide]');
      await click('[data-test-visitor-access-confirm-hide-button]');
      assert.true(failedReads > 0, 'reading the info again failed');
      assert.dom('[data-test-visitor-access-save-error]').doesNotExist();
      assert
        .dom('[data-test-visitor-access-state]')
        .containsText('Visitors can see your home page')
        .doesNotContainText('Every card');
      assert.dom('[data-test-visitor-access-hide]').doesNotExist();
    });
  },
);
