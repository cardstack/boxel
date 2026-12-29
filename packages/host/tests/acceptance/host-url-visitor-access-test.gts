import { click, waitFor } from '@ember/test-helpers';

import { getService } from '@universal-ember/test-support';
import { module, test } from 'qunit';

import { realmPolicyRef } from '@cardstack/runtime-common';

import { realmConfigCardJSON, testRealmURL } from '../helpers';
import { setupCatalogTestSubset } from '../helpers/catalog-test-subset';
import {
  rulesFor,
  SPACE_URL,
  VIEWABLE,
  type FakeHostURLs,
} from '../helpers/fake-host-urls';
import { openManager, setupHostURLManager } from '../helpers/host-url-manager';

// The wizard that puts a workspace on the web, up to the address: how it
// works, and which cards visitors who aren't signed in can see. The realm
// server's answers and the AI model's are faked (`FakeHostURLs`), and the
// policy rules the wizard writes are written to the test realm itself.

const HOME = `${testRealmURL}index`;
const PERSON = `${testRealmURL}Person/1`;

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

async function openGroup(key: string) {
  await click(`[data-test-visitor-group="${key}"] button`);
}

// Rules written by hand, which the wizard leaves alone. One carries a rate
// limit. The other has exactly the form of a rule the wizard writes, but not
// its mark.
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
    fake.publicIds = [];
  });

  test('a private workspace starts at how it works, and asks for a choice before the address', async function (assert) {
    await openManager();
    assert
      .dom('[data-test-host-url-manager]')
      .containsText('Put Test Workspace B on the web');
    assert.dom('[data-test-host-url-how-it-works]').exists();
    assert.dom('[data-test-wizard-back]').doesNotExist();

    await click('[data-test-wizard-next]');
    assert
      .dom('[data-test-visitor-access-current]')
      .containsText('Right now Test Workspace B is private.');
    await click('[data-test-wizard-next]');
    assert
      .dom('[data-test-pretui-wizard-refusal]')
      .containsText('Choose which cards visitors can see to go on.');
    assert.dom('[data-test-host-url-address-step]').doesNotExist();
    assert.deepEqual(fake.modelRequests, [], 'nothing is sent unasked');
  });

  test('the AI model’s choice is reviewed, then saved as rules that name exactly those cards', async function (assert) {
    await openAccessStep();
    await click('[data-test-suggest-public-cards]');
    await waitFor('[data-test-visitor-access-review="suggested"]');

    let sent = JSON.parse(fake.modelRequests[0].messages[1].content);
    assert.deepEqual(
      sent.cards,
      [
        {
          number: 1,
          type: 'Person',
          folder: 'Person/',
          title: 'A',
          reachedBy: 'link',
          text: 'Makes candles',
        },
        {
          number: 2,
          type: 'Person',
          folder: 'Person/',
          title: 'Supplier',
          reachedBy: 'link',
          text: 'Internal contact',
        },
      ],
      'the model gets only the cards the site leads to',
    );

    assert
      .dom('[data-test-visitor-side="public"]')
      .containsText('Anyone can see 2 cards');
    assert
      .dom('[data-test-visitor-side="hidden"]')
      .containsText('Only you and your team: 2 cards');
    await openGroup('public:Person');
    assert.dom('[data-test-visitor-card="Person/1"]').containsText('A');
    assert.strictEqual(
      await readRealmJSON('policy.json'),
      undefined,
      'nothing is written before the user saves',
    );
    await click('[data-test-wizard-next]');
    assert
      .dom('[data-test-pretui-wizard-refusal]')
      .containsText('Make the cards public to go on.');

    assert
      .dom('[data-test-visitor-access-save]')
      .hasText('Make 2 cards public');
    await click('[data-test-visitor-access-save]');
    await waitFor('[data-test-visitor-access-saved]');

    let policy = await readRealmJSON('policy.json');
    assert.deepEqual(policy.data.attributes.rules, rulesFor([HOME, PERSON]));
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
    assert.dom('[data-test-host-url-wizard]').doesNotExist();
  });

  test('numbers the AI model made up are ignored', async function (assert) {
    fake.modelAnswer = JSON.stringify({ public: [0, 2, 99] });
    await openAccessStep();
    await click('[data-test-suggest-public-cards]');
    await waitFor('[data-test-visitor-access-review="suggested"]');
    assert
      .dom('[data-test-visitor-side="public"]')
      .containsText('Anyone can see 2 cards');
    await openGroup('public:Person');
    assert.dom('[data-test-visitor-card="Person/2"]').containsText('Supplier');
  });

  test('cards can be moved before the save, and a later save replaces the wizard’s rules', async function (assert) {
    await openAccessStep();
    await click('[data-test-suggest-public-cards]');
    await waitFor('[data-test-visitor-access-review]');

    await openGroup('hidden:Person');
    await click('[data-test-show-card="Drafts/1"]');
    assert
      .dom('[data-test-visitor-group="hidden:Person"] button')
      .isFocused('focus stays in the group the card left');
    await openGroup('public:Person');
    await click('[data-test-hide-card="Person/1"]');
    await openGroup('public:Home page');
    assert
      .dom('[data-test-visitor-card="index"] button')
      .doesNotExist('the home page can’t be hidden');

    await click('[data-test-visitor-access-save]');
    await waitFor('[data-test-visitor-access-saved]');
    assert.deepEqual(
      (await readRealmJSON('policy.json')).data.attributes.rules,
      rulesFor([`${testRealmURL}Drafts/1`]),
    );

    await openGroup('public:Person');
    await click('[data-test-hide-card="Drafts/1"]');
    assert.dom('[data-test-visitor-access-saved]').doesNotExist();
    await click('[data-test-visitor-access-save]');
    await waitFor('[data-test-visitor-access-saved]');
    assert.deepEqual(
      (await readRealmJSON('policy.json')).data.attributes.rules,
      rulesFor([]),
    );
  });

  test('without enough credits, says so, and the basic setup makes only the home page public', async function (assert) {
    fake.modelAnswer = new Error(
      'Request forward failed: 403 - {"errors":["You need a minimum of 10 credits to continue. Please upgrade to a larger plan, or top up your account."]}',
    );
    await openAccessStep();
    await click('[data-test-suggest-public-cards]');
    await waitFor('[data-test-suggestion-error]');
    assert
      .dom('[data-test-suggestion-error]')
      .containsText('You don’t have enough credits for this.');
    assert.dom('[data-test-visitor-access-review]').doesNotExist();

    await click('[data-test-basic-setup]');
    assert
      .dom('[data-test-visitor-access-review="basic"]')
      .containsText('Only your home page.');
    assert.dom('[data-test-visitor-access-save]').hasText('Make 1 card public');
    await click('[data-test-visitor-access-save]');
    await waitFor('[data-test-visitor-access-saved]');
    assert.deepEqual(
      (await readRealmJSON('policy.json')).data.attributes.rules,
      rulesFor([]),
    );
  });

  test('an answer that isn’t in the asked form changes nothing, and can be asked for again', async function (assert) {
    fake.modelAnswer = 'Sure! Show everything.';
    await openAccessStep();
    await click('[data-test-suggest-public-cards]');
    await waitFor('[data-test-suggestion-error]');
    assert
      .dom('[data-test-suggestion-error]')
      .containsText('The AI model gave an answer we can’t use.');
    assert.strictEqual(await readRealmJSON('policy.json'), undefined);

    fake.modelAnswer = JSON.stringify({ public: [1] });
    await click('[data-test-suggest-again]');
    await waitFor('[data-test-visitor-access-review="suggested"]');
    assert.dom('[data-test-suggestion-error]').doesNotExist();
  });

  test('shows why a choice could not be saved, and writes nothing', async function (assert) {
    fake.refusal = 'Person/1 can’t be shown exactly as chosen';
    await openAccessStep();
    await click('[data-test-suggest-public-cards]');
    await waitFor('[data-test-visitor-access-review]');
    await click('[data-test-visitor-access-save]');
    await waitFor('[data-test-visitor-access-save-error]');
    assert
      .dom('[data-test-visitor-access-save-error]')
      .containsText(fake.refusal);
    assert.strictEqual(await readRealmJSON('policy.json'), undefined);
    assert.dom('[data-test-visitor-access-saved]').doesNotExist();
  });

  test('closing keeps a saved choice, and drops an unsaved one', async function (assert) {
    let reopen = async () => {
      await click('[data-test-host-url-manager] [data-test-close-modal]');
      await click('[data-test-publish-realm-button]');
      await waitFor('[data-test-host-url-wizard]');
    };
    await openAccessStep();
    await click('[data-test-suggest-public-cards]');
    await waitFor('[data-test-visitor-access-review]');
    await reopen();
    assert
      .dom('[data-test-host-url-how-it-works]')
      .exists('nothing was saved, so the wizard starts again');

    await click('[data-test-wizard-next]');
    await click('[data-test-suggest-public-cards]');
    await waitFor('[data-test-visitor-access-review]');
    await click('[data-test-visitor-access-save]');
    await waitFor('[data-test-visitor-access-saved]');
    await reopen();
    assert
      .dom('[data-test-host-url-address-step]')
      .exists('only the address is left to choose');

    await click('[data-test-wizard-back]');
    assert
      .dom('[data-test-visitor-access-review="saved"]')
      .containsText('This is what visitors can see now.');
    assert
      .dom('[data-test-visitor-side="public"]')
      .containsText('Anyone can see 2 cards');
  });

  test('after the save, the address step opens once the realm takes in the new policy', async function (assert) {
    // The home page check keeps answering for the old rules for two checks
    // after the save, as it does while the realm indexes the policy card.
    let checksAtSave: number | undefined;
    let notViewable = {
      ...VIEWABLE,
      homeCardReadable: false,
      homeCardStatus: 401,
      anonymousCanView: false,
    };
    Object.defineProperty(fake, 'homePage', {
      configurable: true,
      get: () =>
        checksAtSave !== undefined && fake.homePageChecks > checksAtSave + 2
          ? VIEWABLE
          : notViewable,
    });

    await openAccessStep();
    await click('[data-test-suggest-public-cards]');
    await waitFor('[data-test-visitor-access-review]');
    checksAtSave = fake.homePageChecks;
    await click('[data-test-visitor-access-save]');
    await waitFor('[data-test-visitor-access-saved]');

    assert.dom('[data-test-home-page-not-viewable]').doesNotExist();
    await click('[data-test-wizard-next]');
    assert.dom('[data-test-host-url-address-step]').exists();
  });

  test('a workspace everyone can read says so, and a saved choice stops that after its rules are written', async function (assert) {
    fake.everyoneCanRead = true;
    await openAccessStep();
    assert
      .dom('[data-test-visitor-access-current]')
      .containsText('Right now anyone can see every card in Test Workspace B.');

    await click('[data-test-suggest-public-cards]');
    await waitFor('[data-test-visitor-access-review]');
    await click('[data-test-visitor-access-save]');
    await waitFor('[data-test-visitor-access-saved]');
    assert.deepEqual(fake.calls, [
      'propose Person/1,index',
      'everyone can not read',
    ]);
    assert.deepEqual(
      (await readRealmJSON('policy.json')).data.attributes.rules,
      rulesFor([PERSON]),
    );
  });

  test('a card another rule makes public is listed as public and can’t be hidden', async function (assert) {
    fake.cards = fake.cards.map((card) =>
      card.id === `${testRealmURL}Drafts/1`
        ? { ...card, openedByOtherRule: true }
        : card,
    );
    fake.modelAnswer = JSON.stringify({ public: [] });
    await openAccessStep();
    await click('[data-test-suggest-public-cards]');
    await waitFor('[data-test-visitor-access-review]');
    await openGroup('public:Person');
    assert
      .dom('[data-test-visitor-card="Drafts/1"]')
      .containsText('Public by another rule');
    assert.dom('[data-test-hide-card="Drafts/1"]').doesNotExist();

    await click('[data-test-visitor-access-save]');
    await waitFor('[data-test-visitor-access-saved]');
    assert.deepEqual(
      fake.calls,
      ['propose index'],
      'the wizard writes no rule of its own for it',
    );
  });

  test('a policy card in another realm is not changed', async function (assert) {
    fake.policyCardOverride = 'http://elsewhere.test/org/policies/shared';
    await openAccessStep();
    assert
      .dom('[data-test-visitor-access-foreign-policy]')
      .containsText('http://elsewhere.test/org/policies/shared');
    assert.dom('[data-test-suggest-public-cards]').doesNotExist();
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
      .dom('[data-test-suggest-public-cards]')
      .doesNotExist('public cards would not stop the redirect');
    await click('[data-test-wizard-next]');
    assert.dom('[data-test-host-url-address-step]').doesNotExist();
  });
});

module(
  'Acceptance | host URL manager | visitor access with a policy',
  function (hooks) {
    // A policy card in the realm that holds two rules written by hand and the
    // wizard's rule for the home page alone.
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
              rules: [HAND_WRITTEN_RULE, PLAIN_RULE, ...rulesFor([])],
            },
            meta: { adoptsFrom: realmPolicyRef },
          },
        },
      },
    );
    setupCatalogTestSubset(hooks);
    hooks.beforeEach(function () {
      state.fake.publicIds = [];
    });

    test('a save replaces the rules the wizard wrote and keeps the others, even one of the same form', async function (assert) {
      await openManager();
      assert.dom('[data-test-host-url-address-step]').exists();
      await click('[data-test-wizard-back]');
      await openGroup('hidden:Person');
      await click('[data-test-show-card="Person/1"]');
      await click('[data-test-visitor-access-save]');
      await waitFor('[data-test-visitor-access-saved]');

      assert.deepEqual(
        (await readRealmJSON('access/policy.json')).data.attributes.rules,
        [HAND_WRITTEN_RULE, PLAIN_RULE, ...rulesFor([PERSON])],
      );
      assert.strictEqual(
        await readRealmJSON('policy.json'),
        undefined,
        'no second policy card is made',
      );
    });
  },
);
