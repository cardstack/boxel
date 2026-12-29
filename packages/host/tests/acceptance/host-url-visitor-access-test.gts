import { click, waitFor } from '@ember/test-helpers';

import { getService } from '@universal-ember/test-support';
import { module, test } from 'qunit';

import { realmPolicyRef } from '@cardstack/runtime-common';
import { VISITOR_RULE_SOURCE } from '@cardstack/runtime-common/visitor-rules';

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
// server's answers are faked (`FakeHostURLs`), and the policy rules the wizard
// writes are written to the test realm itself.

const HOME = `${testRealmURL}index`;
const PEOPLE = [`${testRealmURL}Person/1`, `${testRealmURL}Person/2`];
const DRAFT = `${testRealmURL}Drafts/1`;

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
    fake.publicIds = [];
  });

  test('a private workspace starts at how it works, and asks for its cards to be made public before the address', async function (assert) {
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
      .containsText('Make the cards public to go on.');
    assert.dom('[data-test-host-url-address-step]').doesNotExist();
  });

  test('while the site is still being prepared, the lists can be checked again', async function (assert) {
    let { cards } = fake;
    fake.isRendering = true;
    fake.cards = cards.map((card) =>
      PEOPLE.includes(card.id) ? { ...card, access: 'private' } : card,
    );
    await openAccessStep();
    assert
      .dom('[data-test-visitor-access-rendering]')
      .containsText('Some cards your site leads to may be missing below.');
    assert.dom('[data-test-visitor-access-save]').hasText('Make 1 card public');

    fake.isRendering = false;
    fake.cards = cards;
    await click('[data-test-visitor-access-check-cards]');
    assert.dom('[data-test-visitor-access-rendering]').doesNotExist();
    assert
      .dom('[data-test-visitor-access-save]')
      .hasText('Make 3 cards public');
    assert
      .dom('[data-test-visitor-access]')
      .isFocused('focus stays in the step when the button is gone');
  });

  test('the cards are listed by name, and one button makes the home page and what it leads to public', async function (assert) {
    fake.files = ['photos/candle.png'];
    await openAccessStep();
    assert
      .dom('[data-test-visitor-list="public"]')
      .containsText('Anyone can see 3 cards');
    assert
      .dom('[data-test-visitor-list="private"]')
      .containsText('Only you and your team: 1 card');
    assert
      .dom('[data-test-visitor-list="policy"]')
      .doesNotExist('no rule covers a card');

    await openGroup('public:Person');
    assert.dom(`[data-test-visitor-card="${PEOPLE[1]}"]`).hasText('Supplier');
    assert
      .dom('[data-test-visitor-group="public:Person"] li button')
      .doesNotExist('a card can’t be moved');
    await openGroup('public:files');
    assert
      .dom('[data-test-visitor-group="public:files"]')
      .containsText('photos/candle.png');
    assert.strictEqual(
      await readRealmJSON('policy.json'),
      undefined,
      'nothing is written before the button is pressed',
    );

    assert
      .dom('[data-test-visitor-access-save]')
      .hasText('Make 3 cards public');
    await click('[data-test-visitor-access-save]');
    await waitFor('[data-test-visitor-access-saved]');
    assert.dom('[data-test-visitor-access-save]').isDisabled();

    let policy = await readRealmJSON('policy.json');
    assert.deepEqual(policy.data.attributes.rules, rulesFor(PEOPLE));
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

  test('a card a policy rule covers is listed apart and is not made public', async function (assert) {
    fake.cards = fake.cards.map((card) =>
      card.id === PEOPLE[1] ? { ...card, access: 'policy' } : card,
    );
    await openAccessStep();
    assert
      .dom('[data-test-visitor-access-current]')
      .containsText('except cards your policy already has a rule for');
    assert
      .dom('[data-test-visitor-list="policy"]')
      .containsText('Set by your policy: 1 card');
    await openGroup('policy:Person');
    assert.dom(`[data-test-visitor-card="${PEOPLE[1]}"]`).hasText('Supplier');

    await click('[data-test-visitor-access-save]');
    await waitFor('[data-test-visitor-access-saved]');
    assert.deepEqual(fake.calls, ['propose Person/1,index']);
    assert.deepEqual(
      (await readRealmJSON('policy.json')).data.attributes.rules,
      rulesFor([PEOPLE[0]]),
    );
  });

  test('cards with the same name are told apart by where they are stored', async function (assert) {
    fake.cards = fake.cards.map((card) => ({ ...card, title: 'Untitled' }));
    await openAccessStep();
    await openGroup('public:Person');
    assert
      .dom(`[data-test-visitor-card="${PEOPLE[0]}"]`)
      .containsText('Person/1');
    assert
      .dom(`[data-test-visitor-card="${PEOPLE[1]}"]`)
      .containsText('Person/2');
    await openGroup('private:Person');
    assert.dom(`[data-test-visitor-card="${DRAFT}"]`).hasText('Untitled');
  });

  test('a refused save says why, writes nothing and lists the cards again', async function (assert) {
    fake.refusal = 'The cards your site leads to have changed';
    await openAccessStep();
    fake.cards = fake.cards.map((card) => ({ ...card, access: 'public' }));
    await click('[data-test-visitor-access-save]');
    await waitFor('[data-test-visitor-access-save-error]');
    assert
      .dom('[data-test-visitor-access-save-error]')
      .containsText(fake.refusal);
    assert.strictEqual(await readRealmJSON('policy.json'), undefined);
    assert.dom('[data-test-visitor-access-saved]').doesNotExist();
    assert
      .dom('[data-test-visitor-access-save]')
      .hasText('Make 4 cards public');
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
    await waitFor('[data-test-visitor-access-save-error]');
    assert.strictEqual(
      (await readRealmJSON('realm.json')).data.attributes.policy,
      `${testRealmURL}theirs`,
    );
    assert.strictEqual(await readRealmJSON('policy.json'), undefined);
  });

  test('reopening after the cards are public starts at the address, until the site leads to more cards', async function (assert) {
    let reopen = async () => {
      await click('[data-test-host-url-manager] [data-test-close-modal]');
      await click('[data-test-publish-realm-button]');
      await waitFor('[data-test-host-url-wizard]');
    };
    await openAccessStep();
    await reopen();
    assert
      .dom('[data-test-host-url-how-it-works]')
      .exists('nothing was made public, so the wizard starts again');

    await click('[data-test-wizard-next]');
    await click('[data-test-visitor-access-save]');
    await waitFor('[data-test-visitor-access-saved]');
    await reopen();
    assert
      .dom('[data-test-host-url-address-step]')
      .exists('only the address is left to choose');
    await click('[data-test-wizard-back]');
    assert.dom('[data-test-visitor-access-saved]').exists();

    fake.cards = fake.cards.map((card) => ({ ...card, access: 'public' }));
    await reopen();
    assert.dom('[data-test-host-url-how-it-works]').exists();
    await click('[data-test-wizard-next]');
    assert
      .dom('[data-test-visitor-access-current]')
      .containsText('Right now visitors can see 3 cards');
    assert
      .dom('[data-test-visitor-access-save]')
      .hasText('Make 4 cards public')
      .isEnabled();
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
    checksAtSave = fake.homePageChecks;
    await click('[data-test-visitor-access-save]');
    await waitFor('[data-test-visitor-access-saved]');

    assert.dom('[data-test-home-page-not-viewable]').doesNotExist();
    await click('[data-test-wizard-next]');
    assert.dom('[data-test-host-url-address-step]').exists();
  });

  test('when the home page can’t be checked after the save, says the cards are public and offers to check again', async function (assert) {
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
    await waitFor('[data-test-visitor-access-recheck-error]');
    assert
      .dom('[data-test-visitor-access-recheck-error]')
      .containsText('The server didn’t answer');
    assert.dom('[data-test-visitor-access-save-error]').doesNotExist();
    assert.dom('[data-test-visitor-access-save]').isDisabled();

    failing = false;
    await click('[data-test-visitor-access-recheck]');
    assert.dom('[data-test-visitor-access-recheck-error]').doesNotExist();
    await click('[data-test-wizard-next]');
    assert.dom('[data-test-host-url-address-step]').exists();
  });

  test('when visitors can’t see the home page although its cards are public, offers to check again', async function (assert) {
    fake.publicIds = [HOME];
    fake.homePage = {
      ...VIEWABLE,
      homeCardReadable: false,
      homeCardStatus: 401,
      anonymousCanView: false,
    };
    await openAccessStep();
    assert.dom('[data-test-home-page-not-viewable]').exists();
    assert.dom('[data-test-visitor-access-saved]').doesNotExist();

    fake.homePage = VIEWABLE;
    await click('[data-test-visitor-access-recheck]');
    assert.dom('[data-test-home-page-not-viewable]').doesNotExist();
    assert.dom('[data-test-visitor-access-saved]').exists();
    assert
      .dom('[data-test-visitor-access]')
      .isFocused('focus stays in the step when the button is gone');
    await click('[data-test-wizard-next]');
    assert.dom('[data-test-host-url-address-step]').exists();
  });

  test('a workspace everyone can read says so, and the button stops that after its rules are written', async function (assert) {
    fake.everyoneCanRead = true;
    await openAccessStep();
    assert
      .dom('[data-test-visitor-access-current]')
      .containsText('Right now anyone can see every card in Test Workspace B.');

    await click('[data-test-visitor-access-save]');
    await waitFor('[data-test-visitor-access-saved]');
    assert.deepEqual(fake.calls, [
      'propose Person/1,Person/2,index',
      'everyone can not read',
    ]);
    assert.deepEqual(
      (await readRealmJSON('policy.json')).data.attributes.rules,
      rulesFor(PEOPLE),
    );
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
      await click('[data-test-wizard-next]');
      await click('[data-test-visitor-access-save]');
      await waitFor('[data-test-visitor-access-saved]');

      assert.deepEqual(
        (await readRealmJSON('access/policy.json')).data.attributes.rules,
        [HAND_WRITTEN_RULE, PLAIN_RULE, ...rulesFor(PEOPLE)],
      );
      assert.strictEqual(
        await readRealmJSON('policy.json'),
        undefined,
        'no second policy card is made',
      );
    });
  },
);
