import {
  click,
  currentURL,
  fillIn,
  triggerKeyEvent,
  waitFor,
  waitUntil,
} from '@ember/test-helpers';

import { triggerEvent } from '@ember/test-helpers';

import { getService } from '@universal-ember/test-support';
import window from 'ember-window-mock';
import { module, test } from 'qunit';

import type { SingleCardDocument } from '@cardstack/runtime-common';
import { baseRealm, Deferred, isLocalId } from '@cardstack/runtime-common';

import { claimsFromRawToken } from '@cardstack/host/services/realm';
import { RecentCards } from '@cardstack/host/utils/local-storage-keys';

import {
  setupRealmCacheTeardown,
  assertMessages,
  percySnapshot,
  setRealmAuthNamesPolicy,
  testRealmURL,
  visitOperatorMode,
  type TestContextWithSave,
} from '../helpers';
import {
  personalRealmURL,
  setupInteractSubmodeTests,
  testRealm2URL,
  testRealm3URL,
} from '../helpers/interact-submode-setup';

// These test realms judge no request by permissions, so they would tell a user
// who may only read one that a delete is allowed. A deployed realm with no
// policy refuses such a user every write, so the realm answers its delete
// checks here as a deployed one would.
function refuseDeleteChecksIn(realmURL: string) {
  getService('network').mount(
    async (req) => {
      if (req.method !== 'POST' || req.url !== `${realmURL}_capabilities`) {
        return null;
      }
      let { checks } = (await req.json()) as {
        checks: { operation: string }[];
      };
      return new Response(
        JSON.stringify({
          checks: checks.map((check) => ({
            ...check,
            allowed: check.operation !== 'delete',
          })),
        }),
        { headers: { 'content-type': 'application/json' } },
      );
    },
    { prepend: true },
  );
}

// Answers what `testRealmURL` tells the user about their grants as a policy
// would that grants a create of any type under each of `create`, and an update
// of any card under each of `update`. Anything else is refused.
function answerGrantsInTestRealm({
  create,
  update = [],
}: {
  create: string[];
  update?: string[];
}) {
  getService('network').mount(
    async (req) => {
      if (req.method !== 'POST' || req.url !== `${testRealmURL}_capabilities`) {
        return null;
      }
      let body = (await req.json()) as {
        checks?: { operation: string; target: unknown; directory?: string }[];
        grantedPaths?: { operation: string }[];
      };
      return new Response(
        JSON.stringify({
          checks: (body.checks ?? []).map((check) => ({
            ...check,
            allowed:
              check.operation === 'update'
                ? typeof check.target === 'string' &&
                  update.some((path) =>
                    (check.target as string).startsWith(
                      `${testRealmURL}${path}`,
                    ),
                  )
                : check.operation === 'create' &&
                  create.some((path) =>
                    (check.directory ?? '').startsWith(path),
                  ),
          })),
          grantedPaths: (body.grantedPaths ?? []).map((question) => ({
            ...question,
            paths: question.operation === 'create' ? create : update,
          })),
        }),
        { headers: { 'content-type': 'application/json' } },
      );
    },
    { prepend: true },
  );
}

module(
  'Acceptance | interact submode creation & permissions',
  function (hooks) {
    let { setRealmPermissions, setActiveRealms } = setupInteractSubmodeTests(
      hooks,
      {
        setRealm() {},
      },
    );

    module('1 stack creation flows', function (hooks) {
      // The helper's realm-building beforeEach runs for these tests too, and
      // caches under this module's name, which the outer prefix cannot match.
      setupRealmCacheTeardown(hooks);

      test<TestContextWithSave>('can create a card from the index stack item', async function (assert) {
        assert.expect(7);
        await visitOperatorMode({
          stacks: [[{ id: `${testRealmURL}index`, format: 'isolated' }]],
        });
        let deferred = new Deferred<void>();
        let id: string | undefined;
        this.onSave((url, json) => {
          if (typeof json === 'string') {
            throw new Error('expected JSON save data');
          }
          if (json.data.attributes?.firstName === null) {
            // Because we create an empty card, upon choosing a catalog item, we must skip the scenario where attributes null
            // eslint-disable-next-line qunit/no-early-return
            return;
          }
          id = url.href;
          assert.strictEqual(json.data.attributes?.firstName, 'Hassan');
          assert.strictEqual(json.data.meta.realmURL, testRealmURL);
          deferred.fulfill();
        });

        await click('[data-test-boxel-filter-list-button="All Cards"]');
        await click('[data-test-create-new-card-button]');
        assert
          .dom('[data-test-item-button-selected]')
          .doesNotExist('No card is pre-selected');
        assert.dom('[data-test-item-button]').exists();
        assert
          .dom('[data-test-show-more-cards]')
          .containsText('not shown', 'Entries are paginated');
        await click(`[data-test-item-button="${testRealmURL}person-entry"]`);
        await click('[data-test-card-chooser-go-button]');

        await fillIn(`[data-test-field="firstName"] input`, 'Hassan');
        await click(
          '[data-test-stack-card-index="1"] [data-test-close-button]',
        );

        await deferred.promise;
        await waitUntil(() => id, {
          timeoutMessage: 'waiting for id to be assigned to new card',
        });
        id = id!;

        let recentCards: { cardId: string; timestamp: number }[] = JSON.parse(
          window.localStorage.getItem(RecentCards) ?? '[]',
        );
        assert.ok(
          recentCards.find((c) => c.cardId === id),
          `the newly created card's remote id is in recent cards`,
        );
        assert.notOk(
          recentCards.find((c) => isLocalId(c.cardId)),
          `no local ID's are in recent cards`,
        );
      });

      // TODO we don't yet support viewing an unsaved card in code mode since it has no URL
      test<TestContextWithSave>('can switch to submode after newly created card is saved', async function (assert) {
        await visitOperatorMode({
          stacks: [[{ id: `${testRealmURL}index`, format: 'isolated' }]],
        });

        let id: string | undefined;
        this.onSave((url) => {
          id = url.href;
        });

        await click('[data-test-boxel-filter-list-button="All Cards"]');
        await click('[data-test-create-new-card-button]');
        assert
          .dom('[data-test-item-button-selected]')
          .doesNotExist('No card is pre-selected');
        assert.dom('[data-test-item-button]').exists();
        assert
          .dom('[data-test-show-more-cards]')
          .containsText('not shown', 'Entries are paginated');
        await click(`[data-test-item-button="${testRealmURL}person-entry"]`);
        await click('[data-test-card-chooser-go-button]');

        await fillIn(`[data-test-field="firstName"] input`, 'Hassan');

        await click('[data-test-submode-switcher] button');
        await click('[data-test-boxel-menu-item-text="Code"]');
        assert.ok(id, 'new card has been assign an id');

        assert
          .dom(`[data-test-card-url-bar-input]`)
          .hasValue(
            `${id}.json`,
            "the new card's url appears in the card URL field",
          );
      });

      test<TestContextWithSave>('create a new card instance when type is seleted in CardsGrid', async function (assert) {
        await visitOperatorMode({
          stacks: [[{ id: `${testRealmURL}index`, format: 'isolated' }]],
        });

        assert.dom('[data-test-stack-card-index]').exists({ count: 1 });
        await click('[data-test-boxel-filter-list-button="All Cards"]');
        await click('[data-test-create-new-card-button]');
        assert.dom('[data-test-item-button]').exists();
        await click('[data-test-card-chooser-cancel-button]');

        await click('[data-test-boxel-filter-list-button="Person"]');
        await click('[data-test-create-new-card-button]');
        assert.dom('[data-test-item-button]').doesNotExist();
        assert.dom('[data-test-stack-card-index]').exists({ count: 2 });
        assert
          .dom(
            '[data-test-stack-card-index="1"] [data-test-boxel-card-header-title]',
          )
          .hasText('Person');
        assert
          .dom(
            '[data-test-stack-card-index="1"] [data-test-card-format="edit"]',
          )
          .exists();
      });

      test('New card is auto-attached once it is saved', async function (assert) {
        let indexCardId = `${testRealm2URL}index`;
        await visitOperatorMode({
          stacks: [
            [
              {
                id: indexCardId,
                format: 'isolated',
              },
            ],
          ],
        });
        assert.dom(`[data-test-stack-card="${indexCardId}"]`).exists();
        await click('[data-test-open-ai-assistant]');
        assert.dom('[data-test-attached-card]').doesNotExist();
        // Press the + button to create a new card instance
        await click('[data-test-boxel-filter-list-button="All Cards"]');
        await click('[data-test-create-new-card-button]');
        await fillIn('[data-test-search-field]', 'Skill');
        // Select a card from catalog entries
        await click(`[data-test-item-button="${baseRealm.url}cards/skill"]`);

        await click(`[data-test-card-chooser-go-button]`);

        await fillIn('[data-test-field="cardTitle"] input', 'new skill');
        assert.dom(`[data-test-attached-card]`).containsText('new skill');
      });

      test<TestContextWithSave>("new card's remote ID is reflected in the URL once it is saved", async function (assert) {
        let indexCardId = `${testRealm2URL}index`;
        await visitOperatorMode({
          stacks: [
            [
              {
                id: indexCardId,
                format: 'isolated',
              },
            ],
          ],
        });
        await click('[data-test-boxel-filter-list-button="All Cards"]');
        await click('[data-test-create-new-card-button]');
        await fillIn('[data-test-search-field]', 'Skill');
        await click(`[data-test-item-button="${baseRealm.url}cards/skill"]`);

        let id: string | undefined;
        this.onSave((url) => {
          id = url.href;
        });

        // intentionally not awaiting the click
        click(`[data-test-card-chooser-go-button]`);

        // new card is not serialized into the url before it is saved
        assert.operatorModeParametersMatch(currentURL(), {
          stacks: [
            [
              {
                id: indexCardId,
                format: 'isolated',
              },
            ],
          ],
        });

        await waitUntil(() => id, { timeout: 5000 });

        assert.ok(id, 'new card has been assigned a remote id');
        id = id!;

        // new card is serialized into the url after it is saved
        assert.operatorModeParametersMatch(currentURL(), {
          stacks: [
            [
              {
                id: indexCardId,
                format: 'isolated',
              },
              {
                format: 'edit',
                id,
              },
            ],
          ],
        });
      });

      test<TestContextWithSave>('new card is created in the selected realm', async function (assert) {
        assert.expect(1);
        await visitOperatorMode({
          stacks: [
            [
              {
                id: `${testRealmURL}Person/fadhlan`,
                format: 'edit',
              },
            ],
          ],
        });
        this.onSave((url) => {
          if (url.href.includes('Pet')) {
            assert.ok(
              url.href.startsWith(testRealmURL),
              `The pet card is saved in the selected realm ${testRealmURL}`,
            );
          }
        });
        await click('[data-test-add-new="friends"]');
        await click(`[data-test-item-button-create-new="${testRealmURL}"]`);
      });

      test<TestContextWithSave>('new card can enter edit mode', async function (assert) {
        await visitOperatorMode({
          stacks: [
            [
              {
                id: `${testRealmURL}index`,
                format: 'isolated',
              },
            ],
          ],
        });
        await click('[data-test-boxel-filter-list-button="All Cards"]');
        await click('[data-test-create-new-card-button]');
        await fillIn('[data-test-search-field]', 'Skill');
        await click(`[data-test-item-button="${baseRealm.url}cards/skill"]`);

        let id: string | undefined;
        this.onSave((url) => {
          id = url.href;
        });

        await click(`[data-test-card-chooser-go-button]`);
        await waitUntil(() => id);
        await click(`[data-test-edit-button]`);
        assert
          .dom(
            `[data-test-stack-card="${id}"] [data-test-card-format="isolated"]`,
          )
          .exists('new card is in isolated format');
        await click(`[data-test-edit-button]`);
        assert
          .dom(`[data-test-stack-card="${id}"] [data-test-card-format="edit"]`)
          .exists('new card is in edit format');
      });

      test<TestContextWithSave>('new linked card is created in a different realm than its consuming reference', async function (assert) {
        assert.expect(4);
        await visitOperatorMode({
          stacks: [
            [
              {
                id: `${testRealmURL}Person/fadhlan`,
                format: 'edit',
              },
            ],
          ],
        });

        let consumerSaved = new Deferred<void>();
        let consumerLinks: (string | null | undefined)[] = [];
        let consumerIncluded: unknown[] = [];
        let newLinkId: string | undefined;
        this.onSave((url, doc) => {
          doc = doc as SingleCardDocument;
          if (url.href === `${testRealmURL}Person/fadhlan`) {
            let link = (
              doc.data?.relationships?.['friends.1'] as
                | { links?: { self?: string | null } }
                | undefined
            )?.links?.self;
            consumerLinks.push(link);
            consumerIncluded.push(doc.included);
            // A consumer save that lands while the new card's create is still
            // unanswered waits for it and names its id; one that goes out
            // before that create was sent names nothing, and the consumer is
            // saved again once the other realm assigns the id. Either way the
            // consumer ends up linking to the new card.
            if (link && link === newLinkId) {
              consumerSaved.fulfill();
            }
          }
          if (url.href.includes('Pet')) {
            newLinkId = url.href;
            assert.ok(
              url.href.startsWith(testRealm3URL),
              `The pet card is saved in the selected realm ${testRealm3URL}`,
            );
          }
        });
        await click('[data-test-add-new="friends"]');
        assert
          .dom(`[data-test-realm="Test Workspace C"] header`)
          .containsText('Test Workspace C No results');
        await click(`[data-test-item-button-create-new="${testRealm3URL}"]`);
        await consumerSaved.promise;
        assert.true(
          consumerLinks.every((link) => !link || link === newLinkId),
          `every save of the consumer names either nothing or the linked card's new id (saw ${JSON.stringify(consumerLinks)})`,
        );
        assert.true(
          consumerIncluded.every((included) => !included),
          'and each save answers with the consumer alone, side-loading none of its links',
        );
      });

      test<TestContextWithSave>('open a stack item of a new card instance when the "New Card of This Type" is clicked', async function (assert) {
        await visitOperatorMode({
          stacks: [
            [
              {
                id: `${testRealm2URL}`,
                format: 'isolated',
              },
            ],
          ],
        });

        assert.dom('[data-test-operator-mode-stack]').exists({ count: 1 });
        assert.dom('[data-test-stack-card-index]').exists({ count: 1 });
        await click('[data-test-boxel-filter-list-button="All Cards"]');
        await click('[data-test-more-options-button]');
        assert
          .dom('[data-test-boxel-menu-item-text="New Card of This Type"]')
          .doesNotExist();
        await click(
          `[data-cards-grid-item="${testRealm2URL}Pet/ringo"] .field-component-card`,
        );
        assert.dom('[data-test-stack-card-index]').exists({ count: 2 });

        await click('[data-test-more-options-button]');
        assert
          .dom('[data-test-boxel-menu-item-text="New Card of This Type"]')
          .exists();

        await click('[data-test-boxel-menu-item-text="New Card of This Type"]');
        assert.dom('[data-test-stack-card-index]').exists({ count: 3 });
        assert
          .dom(
            '[data-test-stack-card-index="2"] [data-test-card-format="edit"]',
          )
          .exists();
        assert
          .dom(
            '[data-test-stack-card-index="2"] [data-test-boxel-card-header-title]',
          )
          .containsText('Pet');
      });
    });

    module('1 stack, when the user lacks write permissions', function (hooks) {
      // The helper's realm-building beforeEach runs for these tests too, and
      // caches under this module's name, which the outer prefix cannot match.
      setupRealmCacheTeardown(hooks);

      hooks.beforeEach(async function () {
        setRealmPermissions({
          [testRealmURL]: ['read'],
          [testRealm2URL]: ['read', 'write'],
        });
        refuseDeleteChecksIn(testRealmURL);
      });

      test('the edit button is hidden when the user lacks permissions', async function (assert) {
        await visitOperatorMode({
          stacks: [
            [
              {
                id: `${testRealmURL}Pet/mango`,
                format: 'isolated',
              },
            ],
          ],
        });
        assert.dom('[data-test-edit-button]').doesNotExist();
      });

      test('the card format components are informed whether it is editable', async function (assert) {
        await visitOperatorMode({
          stacks: [
            [
              {
                id: `${testRealmURL}Pet/mango`,
                format: 'isolated',
              },
            ],
          ],
        });

        assert
          .dom('[data-test-editable-meta]')
          .containsText('Mango is NOT editable');

        await visitOperatorMode({
          stacks: [
            [
              {
                id: `${testRealm2URL}Pet/ringo`,
                format: 'isolated',
              },
            ],
          ],
        });

        assert
          .dom('[data-test-editable-meta]')
          .containsText('Ringo is editable');

        await visitOperatorMode({
          stacks: [
            [
              {
                id: `${testRealmURL}Person/fadhlan`,
                format: 'isolated',
              },
            ],
          ],
        });

        assert
          .dom('[data-test-editable-meta]')
          .containsText('address is NOT editable');

        await visitOperatorMode({
          stacks: [
            [
              {
                id: `${testRealmURL}Person/fadhlan`,
                format: 'edit',
              },
            ],
          ],
        });

        assert
          .dom("[data-test-contains-many='additionalAddresses'] input:enabled")
          .doesNotExist();

        assert
          .dom(
            "[data-test-contains-many='additionalAddresses'] [data-test-remove]",
          )
          .doesNotExist();
        assert
          .dom(
            "[data-test-contains-many='additionalAddresses'] [data-test-add-new]",
          )
          .doesNotExist();

        assert
          .dom("[data-test-field='pet'] [data-test-remove-card]")
          .doesNotExist();

        assert
          .dom("[data-test-field='friends'] [data-test-add-new]")
          .doesNotExist();
        assert
          .dom("[data-test-field='friends'] [data-test-remove-card]")
          .doesNotExist();

        await visitOperatorMode({
          stacks: [
            [
              {
                id: `${testRealm2URL}Person/hassan`,
                format: 'isolated',
              },
            ],
          ],
        });

        assert
          .dom('[data-test-editable-meta]')
          .containsText('address is editable');

        await click('[data-test-operator-mode-stack] [data-test-edit-button]');
        assert
          .dom(
            "[data-test-contains-many='additionalAddresses'] [data-test-field='cardTitle'] input",
          )
          .doesNotExist();
        assert
          .dom(
            "[data-test-contains-many='additionalAddresses'] [data-test-field='cardTitle']",
          )
          .exists({ count: 1 });

        assert
          .dom(
            "[data-test-contains-many='additionalAddresses'] [data-test-remove]",
          )
          .exists();

        assert
          .dom(
            "[data-test-contains-many='additionalAddresses'] [data-test-add-new]",
          )
          .exists();

        assert.dom("[data-test-field='pet'] [data-test-remove-card]").exists();
        assert.dom("[data-test-field='friends'] [data-test-add-new]").exists();
        assert
          .dom("[data-test-field='friends'] [data-test-remove-card]")
          .exists();
      });

      test('card catalog create buttons respect realm write permissions for linksTo field', async function (assert) {
        await visitOperatorMode({
          stacks: [
            [
              {
                id: `${testRealm2URL}Person/hassan`,
                format: 'isolated',
              },
            ],
          ],
        });

        await click('[data-test-stack-card-index="0"] [data-test-edit-button]');
        await click('[data-test-add-new="friends"]');

        await waitFor('[data-test-card-chooser-modal]');
        await waitFor('[data-test-realm="Test Workspace A"]');
        await waitFor('[data-test-realm="Test Workspace B"]');

        assert
          .dom(`[data-test-item-button-create-new="${testRealm2URL}"]`)
          .exists('create button is shown for writable realm');

        assert
          .dom(`[data-test-item-button-create-new="${testRealmURL}"]`)
          .doesNotExist('create button is hidden for read-only realm');

        await triggerKeyEvent(
          '[data-test-card-chooser-modal]',
          'keydown',
          'Escape',
        );
        await waitFor('[data-test-card-chooser-modal]', { count: 0 });
      });

      test<TestContextWithSave>('a linksTo field creates a card in a read-only realm where a grant names a directory', async function (assert) {
        answerGrantsInTestRealm({ create: ['blog/'] });
        let saved: { url: string; doc: SingleCardDocument }[] = [];
        this.onSave((url, doc) => {
          if (typeof doc !== 'string') {
            saved.push({ url: url.href, doc });
          }
        });
        await visitOperatorMode({
          stacks: [
            [
              {
                id: `${testRealm2URL}Person/hassan`,
                format: 'isolated',
              },
            ],
          ],
        });

        await click('[data-test-stack-card-index="0"] [data-test-edit-button]');
        await click('[data-test-add-new="friends"]');
        await waitFor(`[data-test-item-button-create-new="${testRealmURL}"]`);
        await click(`[data-test-item-button-create-new="${testRealmURL}"]`);

        await waitUntil(() =>
          saved.some(({ url }) => url.startsWith(`${testRealmURL}blog/Pet/`)),
        );
        let petURL = saved.find(({ url }) =>
          url.startsWith(`${testRealmURL}blog/Pet/`),
        )!.url;
        assert
          .dom(
            '[data-test-stack-card-index="1"] [data-test-card-format="isolated"]',
          )
          .exists(
            'it opens to read, since no grant lets the user save edits to it',
          );
        // Hassan already has one friend, so the new card is the second.
        let friendLink = () =>
          saved
            .filter(({ url }) =>
              url.startsWith(`${testRealm2URL}Person/hassan`),
            )
            .map(
              ({ doc }) =>
                (
                  doc.data.relationships?.['friends.1'] as
                    | { links?: { self?: string | null } }
                    | undefined
                )?.links?.self,
            )
            .filter(Boolean)
            .pop();
        await waitUntil(() => friendLink());
        assert.strictEqual(
          friendLink(),
          petURL.replace(/\.json$/, ''),
          'the new card is linked from the friends field',
        );
      });

      test<TestContextWithSave>('a card a grant creates shows its save while the realm answers, and a create the realm refuses links nothing', async function (assert) {
        answerGrantsInTestRealm({ create: ['blog/'] });
        let createAnswered = new Deferred<void>();
        getService('network').mount(
          async (req) => {
            if (
              req.method !== 'POST' ||
              !req.url.startsWith(testRealmURL) ||
              req.url.includes('/_')
            ) {
              return null;
            }
            await createAnswered.promise;
            return new Response(
              JSON.stringify({
                errors: [{ status: '403', title: 'Forbidden' }],
              }),
              {
                status: 403,
                headers: { 'content-type': 'application/vnd.api+json' },
              },
            );
          },
          { prepend: true },
        );
        let saved: SingleCardDocument[] = [];
        this.onSave((url, doc) => {
          if (
            typeof doc !== 'string' &&
            url.href.startsWith(`${testRealm2URL}Person/hassan`)
          ) {
            saved.push(doc);
          }
        });
        await visitOperatorMode({
          stacks: [
            [
              {
                id: `${testRealm2URL}Person/hassan`,
                format: 'isolated',
              },
            ],
          ],
        });

        await click('[data-test-stack-card-index="0"] [data-test-edit-button]');
        await click('[data-test-add-new="friends"]');
        await waitFor(`[data-test-item-button-create-new="${testRealmURL}"]`);
        // The click settles only once the realm answers the create, which
        // this test holds back.
        let created = click(
          `[data-test-item-button-create-new="${testRealmURL}"]`,
        );

        await waitFor(
          '[data-test-stack-card-index="1"] [data-test-auto-save-indicator]',
        );
        assert
          .dom(
            '[data-test-stack-card-index="1"] [data-test-auto-save-indicator]',
          )
          .hasText('Saving…', 'the new card is on the stack while it saves');

        createAnswered.fulfill();
        await created;
        await waitFor(
          '[data-test-stack-card-index="1"] [data-test-card-error]',
        );
        assert
          .dom('[data-test-stack-card-index="1"] [data-test-card-error]')
          .exists('the new card stays open, showing the refused create');

        // Hassan already has one friend.
        assert
          .dom(
            '[data-test-stack-card-index="0"] [data-test-links-to-many="friends"] [data-test-remove-card]',
          )
          .exists({ count: 1 }, 'the friends field gains no link');
        assert.deepEqual(
          saved.filter((doc) => doc.data.relationships?.['friends.1']),
          [],
          'and no save of Hassan links a second friend',
        );
      });

      test('a card edited through an update grant links a card a grant creates, which opens to edit', async function (assert) {
        answerGrantsInTestRealm({
          create: ['blog/'],
          update: ['Person/', 'blog/'],
        });
        setRealmAuthNamesPolicy(testRealmURL, true);
        // What the host sends for each write to the realm. The realm refuses a
        // card created as a side-load of another write from a caller it admits
        // only by a grant, so no write may carry one.
        let writes: {
          method: string;
          url: string;
          doc: SingleCardDocument;
        }[] = [];
        // Holds back the realm's answer to the new card's create, then to the
        // question whether a grant lets the user edit it.
        let createAnswered = new Deferred<void>();
        let editAnswered = new Deferred<void>();
        getService('network').mount(
          async (req) => {
            if (
              req.method === 'POST' &&
              req.url === `${testRealmURL}_capabilities`
            ) {
              let { checks } = (await req.clone().json()) as {
                checks?: { operation: string; target: unknown }[];
              };
              if (
                checks?.some(
                  ({ operation, target }) =>
                    operation === 'update' &&
                    typeof target === 'string' &&
                    target.startsWith(`${testRealmURL}blog/`),
                )
              ) {
                await editAnswered.promise;
              }
            }
            return null;
          },
          { prepend: true },
        );
        getService('network').mount(
          async (req) => {
            if (
              (req.method === 'POST' || req.method === 'PATCH') &&
              req.url.startsWith(testRealmURL) &&
              !req.url.includes('/_')
            ) {
              writes.push({
                method: req.method,
                url: req.url,
                doc: (await req.clone().json()) as SingleCardDocument,
              });
              if (req.method === 'POST' && !writes.at(-1)!.doc.data.id) {
                await createAnswered.promise;
              }
            }
            return null;
          },
          { prepend: true },
        );
        await visitOperatorMode({
          stacks: [
            [{ id: `${testRealmURL}Person/fadhlan`, format: 'isolated' }],
          ],
        });

        // The edit button shows once the realm answers that the grant reaches
        // the card.
        await waitFor(
          '[data-test-stack-card-index="0"] [data-test-edit-button]',
        );
        await click('[data-test-stack-card-index="0"] [data-test-edit-button]');
        await click('[data-test-add-new="friends"]');
        await waitFor(`[data-test-item-button-create-new="${testRealmURL}"]`);
        // The click settles only once the realm has answered both questions.
        let created = click(
          `[data-test-item-button-create-new="${testRealmURL}"]`,
        );

        await waitFor(
          '[data-test-stack-card-index="1"] [data-test-auto-save-indicator]',
        );
        assert
          .dom(
            '[data-test-stack-card-index="1"] [data-test-card-format="isolated"]',
          )
          .exists('the new card opens to read while its create runs');
        assert
          .dom(
            '[data-test-stack-card-index="1"] [data-test-auto-save-indicator]',
          )
          .hasText('Saving…');

        let petCreate = () =>
          writes.find(({ method, doc }) => method === 'POST' && !doc.data.id);
        await waitUntil(() => petCreate());
        assert.ok(petCreate(), 'the new card is created on its own');
        createAnswered.fulfill();
        let fadhlanLink = () =>
          writes
            .filter(
              ({ doc }) => doc.data.id === `${testRealmURL}Person/fadhlan`,
            )
            .map(({ doc }) => doc)
            .pop();
        await waitUntil(
          () => fadhlanLink()?.data.relationships?.['friends.1'],
          {
            timeout: 5000,
          },
        );
        assert
          .dom(
            '[data-test-stack-card-index="1"] [data-test-card-format="isolated"]',
          )
          .exists(
            'the card is linked before the realm says whether a grant lets the user edit it',
          );

        editAnswered.fulfill();
        await created;
        await waitFor(
          '[data-test-stack-card-index="1"] [data-test-card-format="edit"]',
        );
        assert
          .dom(
            '[data-test-stack-card-index="1"] [data-test-card-format="edit"]',
          )
          .exists('and it switches to edit once the realm answers');

        let doc = fadhlanLink()!;
        let petId = (
          doc.data.relationships!['friends.1'] as {
            links: { self: string };
          }
        ).links.self;
        assert.true(
          petId.startsWith(`${testRealmURL}blog/Pet/`),
          `the card links the new card by its id, ${petId}`,
        );
        assert.deepEqual(
          (doc.included ?? []).filter((resource) => 'lid' in resource),
          [],
          'and sends no card to create alongside its own save',
        );
      });

      test('the delete item is not present in "..." menu of stack item', async function (assert) {
        await visitOperatorMode({
          stacks: [
            [
              {
                id: `${testRealmURL}Pet/mango`,
                format: 'isolated',
              },
            ],
          ],
        });
        await click('[data-test-more-options-button]');
        assert
          .dom('[data-test-boxel-menu-item-text="Delete"]')
          .doesNotExist('delete menu item is not rendered');
      });

      test('the "..."" menu does not exist for card overlay in index view (since delete is the only item in this menu)', async function (assert) {
        await visitOperatorMode({
          stacks: [
            [
              {
                id: `${testRealmURL}index`,
                format: 'isolated',
              },
            ],
          ],
        });
        assert
          .dom(
            `[data-test-overlay-card="${testRealmURL}Pet/mango"] [data-test-overlay-more-options]`,
          )
          .doesNotExist('"..." menu does not exist');
      });

      test('embedded card from read-only realm does not show pencil icon in edit mode', async (assert) => {
        await visitOperatorMode({
          stacks: [
            [
              {
                id: `${testRealm2URL}Person/hassan`,
                format: 'edit',
              },
            ],
          ],
        });
        await triggerEvent(
          `[data-test-stack-card="${testRealm2URL}Person/hassan"] [data-test-links-to-editor="pet"] [data-test-field-component-card]`,
          'mouseenter',
        );
        assert
          .dom(`[data-test-overlay-card="${testRealmURL}Pet/mango"]`)
          .exists();
        await click(
          `[data-test-overlay-card="${testRealmURL}Pet/mango"] [data-test-overlay-more-options]`,
        );
        assert
          .dom('[data-test-boxel-menu-item-text="Edit"]')
          .doesNotExist(
            'Edit menu item not displayed for read-only linked card',
          );
        await click(
          `[data-test-links-to-editor="pet"] [data-test-field-component-card]`,
        );
        assert
          .dom(
            `[data-test-stack-card="${testRealmURL}Pet/mango"] [data-test-card-format="isolated"]`,
          )
          .exists(
            'linked card now rendered as a stack item in isolated (non-edit) format',
          );
      });
    });

    module('2 stacks with differing permissions', function (hooks) {
      // The helper's realm-building beforeEach runs for these tests too, and
      // caches under this module's name, which the outer prefix cannot match.
      setupRealmCacheTeardown(hooks);

      hooks.beforeEach(async function () {
        setRealmPermissions({
          [testRealmURL]: ['read'],
          [testRealm2URL]: ['read', 'write'],
        });
        refuseDeleteChecksIn(testRealmURL);
      });

      test('the edit button respects the realm permissions of the cards in differing realms', async function (assert) {
        assert.expect(6);
        await visitOperatorMode({
          stacks: [
            [
              {
                id: `${testRealmURL}Pet/mango`,
                format: 'isolated',
              },
            ],
            [
              {
                id: `${testRealm2URL}Pet/ringo`,
                format: 'isolated',
              },
            ],
          ],
        });

        let didAssertAuth = false;
        getService('network').mount(
          async (req) => {
            let shouldAssertAuth =
              !didAssertAuth &&
              req.url.startsWith(testRealm2URL) &&
              ['POST', 'PATCH'].includes(req.method);
            if (shouldAssertAuth) {
              let token = req.headers.get('Authorization');
              assert.notStrictEqual(token, null);

              let claims = claimsFromRawToken(token!);
              assert.deepEqual(claims.user, '@testuser:localhost');
              assert.strictEqual(claims.realm, 'http://test-realm/test2/');
              assert.deepEqual(claims.permissions, ['read', 'write']);
              didAssertAuth = true;
            }
            return null;
          },
          { prepend: true },
        );

        assert
          .dom('[data-test-operator-mode-stack="0"] [data-test-edit-button]')
          .doesNotExist();
        assert
          .dom('[data-test-operator-mode-stack="1"] [data-test-edit-button]')
          .exists();
        await click(
          '[data-test-operator-mode-stack="1"] [data-test-edit-button]',
        );
        await fillIn(
          '[data-test-operator-mode-stack="1"] [data-test-field="name"] [data-test-string-input]',
          'Updated Ringo',
        );
        await click(
          '[data-test-operator-mode-stack="1"] [data-test-edit-button]',
        );
      });

      test('the delete item in "..." menu of stack item respects realm permissions of the cards in differing realms', async function (assert) {
        await visitOperatorMode({
          stacks: [
            [
              {
                id: `${testRealmURL}Pet/mango`,
                format: 'isolated',
              },
            ],
            [
              {
                id: `${testRealm2URL}Pet/ringo`,
                format: 'isolated',
              },
            ],
          ],
        });
        await click(
          '[data-test-operator-mode-stack="0"] [data-test-more-options-button]',
        );
        assert
          .dom('[data-test-boxel-menu-item-text="Delete"]')
          .doesNotExist('delete menu item is not rendered');

        await click(
          '[data-test-operator-mode-stack="1"] [data-test-more-options-button]',
        );
        assert
          .dom('[data-test-boxel-menu-item-text="Delete"]')
          .exists('delete menu is rendered');
      });

      test('the "..."" menu for card overlay in index view respects realm permissions of cards in differing realms', async function (assert) {
        await visitOperatorMode({
          stacks: [
            [
              {
                id: `${testRealmURL}index`,
                format: 'isolated',
              },
            ],
            [
              {
                id: `${testRealm2URL}index`,
                format: 'isolated',
              },
            ],
          ],
        });
        assert
          .dom(
            `[data-test-operator-mode-stack="0"] [data-test-overlay-card="${testRealmURL}Pet/mango"] [data-test-overlay-more-options]`,
          )
          .doesNotExist('"..." menu does not exist');

        await click(
          '[data-test-operator-mode-stack="0"] [data-test-boxel-filter-list-button="All Cards"]',
        );
        await click(
          '[data-test-operator-mode-stack="1"] [data-test-boxel-filter-list-button="All Cards"]',
        );
        await triggerEvent(
          `[data-test-operator-mode-stack="1"] [data-test-cards-grid-item="${testRealm2URL}Pet/ringo"] .field-component-card`,
          'mouseenter',
        );
        assert
          .dom(
            `[data-test-operator-mode-stack="1"] [data-test-overlay-card="${testRealm2URL}Pet/ringo"] [data-test-overlay-more-options]`,
          )
          .exists('"..." menu exists');
      });
    });

    module('workspace index card', function (hooks) {
      // The helper's realm-building beforeEach runs for these tests too, and
      // caches under this module's name, which the outer prefix cannot match.
      setupRealmCacheTeardown(hooks);

      test('cannot be deleted', async function (assert) {
        await visitOperatorMode({
          stacks: [
            [
              {
                id: `${testRealmURL}index`,
                format: 'isolated',
              },
            ],
          ],
        });
        await click('[data-test-more-options-button]');
        assert.dom('[data-test-boxel-menu-item-text="Delete"]').doesNotExist();
      });

      test('opens index card when non-index card is closed and dashboard opens when index card is closed', async function (assert) {
        // Start with a non-index card in the stack
        await visitOperatorMode({
          stacks: [
            [
              {
                id: `${testRealmURL}Person/fadhlan`,
                format: 'isolated',
              },
            ],
          ],
        });

        // Verify the non-index card is displayed
        assert.dom('[data-test-stack-card-index="0"]').includesText('Fadhlan');
        assert.dom('[data-test-dashboard]').doesNotExist();

        // Close the non-index card
        await click(
          '[data-test-stack-card-index="0"] [data-test-close-button]',
        );

        // Verify that an index card is automatically added to the stack
        assert.dom('[data-test-stack-card-index="0"]').exists();
        assert
          .dom(
            '[data-test-stack-card-index="0"] [data-test-boxel-card-header-title]',
          )
          .hasText('Workspace - Test Workspace B');
        assert.dom('[data-test-dashboard]').doesNotExist();

        // Close the index card
        await click(
          '[data-test-stack-card-index="0"] [data-test-close-button]',
        );

        // Verify that the dashboard opens
        await waitFor('[data-test-dashboard]');
        assert.dom('[data-test-dashboard]').exists();
        assert.dom('[data-test-operator-mode-stack]').doesNotExist();
      });

      test('does not display highlights filter for non-personal realms', async function (assert) {
        await visitOperatorMode({
          stacks: [[{ id: `${testRealmURL}index`, format: 'isolated' }]],
        });

        assert
          .dom('[data-test-boxel-filter-list-button="Highlights"]')
          .doesNotExist();
        assert.dom('[data-test-selected-filter="All Cards"]').exists();
        assert.dom('[data-test-highlights-layout]').doesNotExist();
      });

      test('displays highlights filter with special layout and community cards', async function (assert) {
        setActiveRealms([
          testRealmURL,
          testRealm2URL,
          testRealm3URL,
          personalRealmURL,
        ]);
        await visitOperatorMode({
          stacks: [[{ id: `${personalRealmURL}index`, format: 'isolated' }]],
          selectAllCardsFilter: false,
        });

        assert.dom('[data-test-selected-filter="Highlights"]').exists();
        assert.dom('[data-test-highlights-layout]').exists();

        // Verify the NEW FEATURE section with AI App Generator
        assert
          .dom('[data-test-section-header="new-feature"]')
          .containsText('New feature');
        assert
          .dom('[data-test-highlights-card-container="ai-app-generator"]')
          .exists();
        assert
          .dom('[data-test-card="@cardstack/base/ai-app-generator"] textarea')
          .hasValue(
            'Create a sprint-planning tool that lets users define backlogs, estimate stories, assign owners, and track burndown.',
          );
        await click('[data-test-boxel-button][title="About Me"]');
        assert
          .dom('[data-test-card="@cardstack/base/ai-app-generator"] textarea')
          .hasValue(
            'Build a personal portfolio page with your background, skills, and contact information',
          );
        await click('[data-test-create-this-for-me]');
        await waitFor('[data-test-message-idx="0"] [data-test-attached-card]');
        assertMessages(assert, [
          {
            from: 'testuser',
            message:
              'Build a personal portfolio page with your background, skills, and contact information',
            cards: [
              {
                id: `${personalRealmURL}index`,
                cardTitle: 'Test Personal Workspace',
              },
            ],
          },
        ]);
        assert
          .dom(
            '[data-test-llm-mode-toggle] [data-test-pretui-segmented-option="act"]',
          )
          .isChecked('LLM mode starts in act mode');

        // Verify the GETTING STARTED section with Welcome to Boxel
        assert
          .dom('[data-test-section-header="getting-started"]')
          .containsText('Getting started');
        assert
          .dom('[data-test-highlights-card-container="welcome-to-boxel"]')
          .exists();

        // Verify the JOIN THE COMMUNITY section
        assert.dom('[data-test-highlights-section="join-community"]').exists();

        // Verify that the specific sections are displayed
        assert.dom('[data-test-highlights-section]').exists({ count: 3 });
        assert
          .dom('[data-test-highlights-card-container]')
          .exists({ count: 2 }); // AI App Generator and Welcome to Boxel

        // Verify social media links exist
        assert.dom('[data-test-community-link]').exists({ count: 4 }); // Discord, Twitter, YouTube, Reddit

        // Take a snapshot of the highlights layout
        await click('[data-test-close-ai-assistant]');
        await percySnapshot(assert);

        // Verify the community cards have the correct content
        assert
          .dom('[data-test-community-title="Discord"]')
          .containsText('Discord');
        assert
          .dom('[data-test-community-title="Twitter"]')
          .containsText('Twitter');
        assert
          .dom('[data-test-community-title="YouTube"]')
          .containsText('YouTube');
        assert
          .dom('[data-test-community-title="Reddit"]')
          .containsText('Reddit');

        // Verify the filter icon is displayed
        assert.dom('[data-test-cards-grid-header-icon]').exists();

        // The header rules off the content below it. Its color is the theme's
        // --border, so only the presence of the rule is asserted here.
        assert.dom('[data-test-cards-grid-header]').hasStyle({
          'border-bottom-width': '1px',
          'border-bottom-style': 'solid',
        });

        // Test switching to "All Cards" filter to verify highlights layout is hidden
        await click('[data-test-boxel-filter-list-button="All Cards"]');
        assert.dom('[data-test-highlights-layout]').doesNotExist();
        assert.dom('[data-test-section-header]').doesNotExist();
        assert.dom('[data-test-community-link]').doesNotExist();

        // Switch back to Highlights filter
        await click('[data-test-boxel-filter-list-button="Highlights"]');
        assert.dom('[data-test-highlights-layout]').exists();
        assert.dom('[data-test-section-header]').exists({ count: 3 });
        assert.dom('[data-test-community-link]').exists({ count: 4 });
      });
    });
  },
);
