import { click, waitFor } from '@ember/test-helpers';

import { getService } from '@universal-ember/test-support';
import { module, test } from 'qunit';

import { realmPolicyRef, rri } from '@cardstack/runtime-common';
import type { VisitorAccessRule } from '@cardstack/runtime-common/realm-operations';

import { realmConfigCardJSON, testRealmURL } from '../helpers';
import { setupCatalogTestSubset } from '../helpers/catalog-test-subset';
import {
  LINKED_RULES,
  SPACE_URL,
  VIEWABLE,
  type FakeHostURLs,
} from '../helpers/fake-host-urls';
import { openManager, setupHostURLManager } from '../helpers/host-url-manager';

// The Host URLs dialog's choice of what visitors who aren't signed in can see.
// The realm server's report of what each choice opens is faked
// (`FakeHostURLs`), and the policy rules the dialog writes are written to the
// test realm itself.
// Reads a file of the test realm as the dialog wrote it.
async function readRealmJSON(path: string) {
  let { status, content } = await getService('card-service').getSource(
    new URL(path, testRealmURL),
  );
  return status === 200 ? JSON.parse(content) : undefined;
}

// Rules written by hand, which the dialog leaves alone. One carries a rate
// limit. The other has exactly the form of a rule the dialog writes, but not
// its mark.
const PLAIN_RULE = {
  targetType: { module: `${testRealmURL}person`, name: 'Person' },
  paths: ['Drafts/'],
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
  });

  test('recommends the home card and the cards it leads to, and shows what each choice opens before it is saved', async function (assert) {
    await openManager();
    await waitFor('[data-test-visitor-access-current]');
    assert
      .dom('[data-test-visitor-access-current]')
      .hasAttribute('data-test-visitor-access-current', 'private');
    assert
      .dom('[data-test-pretui-radio-option="linked"] input')
      .isChecked('the recommended choice is selected');
    assert
      .dom('[data-test-visitor-access-opened-count]')
      .containsText('Visitors will see 2 cards.');
    assert
      .dom(`[data-test-visitor-access-opened-card="${testRealmURL}Person/1"]`)
      .containsText('A (Person/1)');
    assert
      .dom(`[data-test-visitor-access-private-card="${testRealmURL}Drafts/1"]`)
      .exists();
    assert.dom('[data-test-visitor-access-found]').doesNotExist();
    assert.dom('[data-test-visitor-access-refused-links]').doesNotExist();
    assert.dom('[data-test-visitor-access-unjudged]').doesNotExist();
    assert
      .dom('[data-test-pretui-radio-option="home"]')
      .doesNotExist('opening only the home card is not offered');

    await click('[data-test-pretui-radio-option="everyone"] input');
    assert.dom('[data-test-visitor-access-preview]').doesNotExist();
    assert.dom('[data-test-visitor-access-everyone-warning]').exists();

    assert.strictEqual(
      await readRealmJSON('policy.json'),
      undefined,
      'nothing is written before Save',
    );
    assert.deepEqual(fake.calls, []);
  });

  test('saving the recommended choice creates a policy card with its rules, points the realm at it, and checks the home page again', async function (assert) {
    await openManager();
    await waitFor('[data-test-visitor-access-current]');
    let checksBefore = fake.homePageChecks;

    await click('[data-test-visitor-access-save]');
    await waitFor('[data-test-visitor-access-current="linked"]');

    let policy = await readRealmJSON('policy.json');
    assert.deepEqual(policy.data.attributes.rules, LINKED_RULES);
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
    assert.true(fake.homePageChecks > checksBefore);
    assert.dom('[data-test-visitor-access-make-private]').exists();
  });

  test('after the save, Mount is enabled once the realm takes in the new policy', async function (assert) {
    let notViewable = {
      ...VIEWABLE,
      homeCardReadable: false,
      homeCardStatus: 401,
      anonymousCanView: false,
    };
    // The home page check keeps answering for the old rules for two checks
    // after the save, as it does while the realm indexes the policy card.
    let checksAtSave: number | undefined;
    Object.defineProperty(fake, 'homePage', {
      configurable: true,
      get: () =>
        checksAtSave !== undefined && fake.homePageChecks > checksAtSave + 2
          ? VIEWABLE
          : notViewable,
    });

    await openManager();
    await waitFor('[data-test-visitor-access-current]');
    assert.dom('[data-test-home-page-not-viewable]').exists();
    assert.dom('[data-test-mount="boxel-space"]').isDisabled();

    checksAtSave = fake.homePageChecks;
    await click('[data-test-visitor-access-save]');
    await waitFor('[data-test-home-page-viewable]');

    assert.dom('[data-test-home-page-not-viewable]').doesNotExist();
    assert.dom('[data-test-mount="boxel-space"]').isNotDisabled();
  });

  test('a type only a search on a page shows is opened when it is checked', async function (assert) {
    let linked = fake.visitorAccessOptions.linked!;
    let pet = {
      targetType: { module: rri(`${testRealmURL}pet`), name: 'Pet' },
      included: false,
      cards: [{ id: `${testRealmURL}Pet/mango`, title: 'Mango' }],
      count: 1,
      paths: ['Pet/'],
    };
    let petRule: VisitorAccessRule = {
      targetType: pet.targetType,
      paths: ['Pet/'],
      grants: [
        { operation: 'read', where: 'actor() == "anonymous"' },
        { operation: 'read' },
        { operation: 'query', where: 'actor() == "anonymous"' },
        { operation: 'query' },
      ],
      source: 'host-urls-dialog',
    };
    let featured = {
      targetType: { module: rri(`${testRealmURL}person`), name: 'Person' },
      included: true,
      cards: [{ id: `${testRealmURL}Person/hassan`, title: 'Hassan' }],
      count: 1,
      paths: ['Person/'],
    };
    linked.foundTypes = [pet];
    linked.foundInOpenFolders = [featured];
    fake.visitorAccessFor = (found) =>
      found.includes(`${testRealmURL}pet/Pet`)
        ? {
            linked: {
              rules: [...LINKED_RULES, petRule],
              preview: {
                ...linked.preview,
                opened: [...linked.preview.opened, pet.cards[0]],
                openedCount: 3,
              },
              foundTypes: [{ ...pet, included: true }],
              foundInOpenFolders: [featured],
            },
          }
        : fake.visitorAccessOptions;
    await openManager();
    await waitFor('[data-test-visitor-access-found]');

    assert
      .dom('[data-test-visitor-access-found]')
      .containsText(
        'Pet in Pet/: Mango (Pet/mango). If checked, every Pet in Pet/ is shown, including ones added later.',
      );
    assert
      .dom('[data-test-visitor-access-found-open="Person"]')
      .hasText(
        'Person in Person/: Hassan (Person/hassan). Visitors see these anyway, because linked Person cards open the same folder.',
        'a found card in a folder the linked cards open is listed with no checkbox',
      );
    assert
      .dom('[data-test-visitor-access-found-type="Pet"]')
      .isNotChecked('a found type is not opened unless it is checked');
    assert
      .dom(`[data-test-visitor-access-opened-card="${testRealmURL}Pet/mango"]`)
      .doesNotExist();

    await click('[data-test-visitor-access-found-type="Pet"]');
    await waitFor(
      `[data-test-visitor-access-opened-card="${testRealmURL}Pet/mango"]`,
    );
    assert.deepEqual(fake.foundRequests.at(-1), [`${testRealmURL}pet/Pet`]);
    assert.dom('[data-test-visitor-access-found-type="Pet"]').isChecked();

    await click('[data-test-visitor-access-save]');
    await waitFor(
      '[data-test-visitor-access-current]:not([data-test-visitor-access-current="private"])',
    );
    let policy = await readRealmJSON('policy.json');
    assert.deepEqual(policy.data.attributes.rules, [...LINKED_RULES, petRule]);
  });

  test('the preview names linked cards left out for visitors, and rules it can not judge', async function (assert) {
    let { preview } = fake.visitorAccessOptions.linked!;
    preview.refusedLinks = [
      { from: `${testRealmURL}Person/1`, to: `${testRealmURL}Drafts/1` },
    ];
    preview.unjudgedGrants = 1;
    await openManager();
    await waitFor('[data-test-visitor-access-preview]');

    assert
      .dom(`[data-test-visitor-access-refused-link="${testRealmURL}Drafts/1"]`)
      .containsText('Person/1 → Drafts/1');
    assert
      .dom('[data-test-visitor-access-refused-links]')
      .containsText('Visitors may not read these linked cards');
    assert
      .dom('[data-test-visitor-access-unjudged]')
      .containsText('Other rules in this workspace’s policy may also let');
  });

  test('switching from every card to the recommended choice writes its rules, then stops everyone reading the realm', async function (assert) {
    fake.everyoneCanRead = true;
    await openManager();
    await waitFor('[data-test-visitor-access-current="everyone"]');
    assert
      .dom('[data-test-pretui-radio-option="everyone"] input')
      .isChecked('what is open now is selected');
    assert.dom('[data-test-visitor-access-save]').isDisabled();

    await click('[data-test-pretui-radio-option="linked"] input');
    await click('[data-test-visitor-access-save]');
    await waitFor('[data-test-visitor-access-current="linked"]');

    let policy = await readRealmJSON('policy.json');
    assert.deepEqual(policy.data.attributes.rules, LINKED_RULES);
    assert.deepEqual(fake.calls, ['everyone can not read']);
  });

  test('the custom choice explains policy rules and saves nothing', async function (assert) {
    await openManager();
    await waitFor('[data-test-visitor-access-current]');

    await click('[data-test-pretui-radio-option="custom"] input');
    assert.dom('[data-test-visitor-access-preview]').doesNotExist();
    assert.dom('[data-test-visitor-access-save]').doesNotExist();
    assert
      .dom('[data-test-visitor-access-custom]')
      .containsText('This workspace has no policy card yet');
    assert.dom('[data-test-visitor-access-open-policy]').doesNotExist();
    assert.strictEqual(await readRealmJSON('policy.json'), undefined);
    assert.deepEqual(fake.calls, []);
  });

  test('a realm whose policy card is in another realm can only be opened whole', async function (assert) {
    fake.policyCardOverride = 'http://elsewhere.test/org/policies/shared';
    await openManager();
    await waitFor('[data-test-visitor-access-foreign-policy]');
    assert
      .dom('[data-test-visitor-access-foreign-policy]')
      .containsText('http://elsewhere.test/org/policies/shared');
    assert.dom('[data-test-pretui-radio-option="linked"] input').isDisabled();
    assert.dom('[data-test-pretui-radio-option="everyone"] input').isChecked();
    assert
      .dom('[data-test-pretui-radio-option="custom"] input')
      .isNotDisabled('the policy card can still be changed by hand');
  });
});

module(
  'Acceptance | host URL manager | visitor access with a policy',
  function (hooks) {
    // A policy card in the realm that holds two rules written by hand and the
    // rules the dialog wrote for "the home card and the cards it leads to".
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
              rules: [HAND_WRITTEN_RULE, PLAIN_RULE, ...LINKED_RULES],
            },
            meta: { adoptsFrom: realmPolicyRef },
          },
        },
      },
    );
    setupCatalogTestSubset(hooks);
    let fake: FakeHostURLs;
    hooks.beforeEach(function () {
      fake = state.fake;
    });

    test('finds the rules it wrote, and "Make private again" removes only those', async function (assert) {
      await openManager();
      await waitFor('[data-test-visitor-access-current="linked"]');

      await click('[data-test-visitor-access-make-private]');
      await waitFor('[data-test-visitor-access-current="policy"]');

      let policy = await readRealmJSON('access/policy.json');
      assert.deepEqual(
        policy.data.attributes.rules,
        [HAND_WRITTEN_RULE, PLAIN_RULE],
        'the rules written by hand are kept, even one of the dialog’s form',
      );
      assert.strictEqual(
        await readRealmJSON('policy.json'),
        undefined,
        'no second policy card is made',
      );
      assert.deepEqual(fake.calls, []);
      assert.dom('[data-test-visitor-access-make-private]').doesNotExist();
      assert
        .dom('[data-test-pretui-radio-option="custom"] input')
        .isChecked('only rules written by hand are a custom setup');
      assert
        .dom('[data-test-visitor-access-open-policy]')
        .hasText('Open access/policy.json');
    });

    test('"Make private again" asks first while the workspace is mounted', async function (assert) {
      fake.hostURLs = [
        { id: 'a', url: SPACE_URL, kind: 'boxel-space', isCanonical: true },
      ];
      await openManager();
      await waitFor('[data-test-visitor-access-current="linked"]');

      await click('[data-test-visitor-access-make-private]');
      assert
        .dom('[data-test-visitor-access-confirm-private]')
        .containsText('can’t open any page of this workspace’s sites');
      await click('[data-test-visitor-access-cancel-private]');
      assert.dom('[data-test-visitor-access-confirm-private]').doesNotExist();
      assert.deepEqual(
        (await readRealmJSON('access/policy.json')).data.attributes.rules,
        [HAND_WRITTEN_RULE, PLAIN_RULE, ...LINKED_RULES],
        'nothing changes until the user confirms',
      );

      await click('[data-test-visitor-access-make-private]');
      await click('[data-test-visitor-access-confirm-private-button]');
      await waitFor('[data-test-visitor-access-current="policy"]');
      assert.deepEqual(
        (await readRealmJSON('access/policy.json')).data.attributes.rules,
        [HAND_WRITTEN_RULE, PLAIN_RULE],
      );
    });

    test('the custom choice opens the policy card in code mode', async function (assert) {
      await openManager();
      await waitFor('[data-test-visitor-access-current="linked"]');

      await click('[data-test-pretui-radio-option="custom"] input');
      await click('[data-test-visitor-access-open-policy]');

      assert.dom('[data-test-host-url-manager]').doesNotExist();
      let { state } = getService('operator-mode-state-service');
      assert.strictEqual(state.submode, 'code');
      assert.strictEqual(
        String(state.codePath),
        `${testRealmURL}access/policy.json`,
      );
    });

    test('saving again after the realm changes replaces the rules it wrote and keeps the others', async function (assert) {
      let changed = LINKED_RULES.map((rule) =>
        rule.grants[0].operation === 'read'
          ? { ...rule, paths: [...rule.paths, 'People/'] }
          : rule,
      );
      fake.visitorAccessOptions.linked!.rules = changed;
      await openManager();
      await waitFor('[data-test-visitor-access-current="outdated"]');

      await click('[data-test-visitor-access-save]');
      await waitFor('[data-test-visitor-access-current="linked"]');

      let policy = await readRealmJSON('access/policy.json');
      assert.deepEqual(policy.data.attributes.rules, [
        HAND_WRITTEN_RULE,
        PLAIN_RULE,
        ...changed,
      ]);
    });
  },
);
