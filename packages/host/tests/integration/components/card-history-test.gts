import { click, settled, waitFor, waitUntil } from '@ember/test-helpers';
import GlimmerComponent from '@glimmer/component';

import { getService } from '@universal-ember/test-support';

import { module, test } from 'qunit';

import { baseRealm, isCardInstance, rri } from '@cardstack/runtime-common';
import type { Loader } from '@cardstack/runtime-common/loader';

import OperatorMode from '@cardstack/host/components/operator-mode/container';

import {
  setupCardLogs,
  setupIntegrationTestRealm,
  setupLocalIndexing,
  setupOnSave,
  setupOperatorModeStateCleanup,
  realmConfigCardJSON,
  testRealmURL,
} from '../../helpers';
import { setupCatalogTestSubset } from '../../helpers/catalog-test-subset';
import { HistoryFixture } from '../../helpers/history-fixture';
import { setupMockMatrix } from '../../helpers/mock-matrix';
import { recordWrites } from '../../helpers/record-writes';
import { renderComponent } from '../../helpers/render-component';
import { setupRenderingTest } from '../../helpers/setup';

const ALICE = '@alice:localhost';
const BOB = '@bob:localhost';
const MANGO = `${testRealmURL}Pet/mango`;
const AGENT = '@aibot:localhost';
const ROOM = '!room:localhost';

function petJSON(name: string, friend?: string) {
  return JSON.stringify(
    {
      data: {
        type: 'card',
        attributes: { name },
        relationships: {
          friend: { links: { self: friend ?? null } },
        },
        meta: { adoptsFrom: { module: '../pet', name: 'Pet' } },
      },
    },
    null,
    2,
  );
}

// The card's history, oldest first: Alice creates it in the app, a gap
// revision records what changed while recording was off, the AI assistant
// edits it for Alice, Bob's edit is superseded before it was captured, and
// the AI assistant's next edit holds Bob's change too.
function mangoHistory() {
  let fixture = new HistoryFixture({
    displayNames: { [ALICE]: 'Alice', [BOB]: 'Bob' },
  });
  fixture.commit({
    author: ALICE,
    timestamp: '2026-12-01T10:00:00.000Z',
    message: 'Add Pet/mango.json',
    files: { 'Pet/mango.json': petJSON('Mango the First', './jackie') },
    trailers: { 'Boxel-Channel': ['host'] },
  });
  fixture.commit({
    author: 'boxel-system',
    timestamp: '2026-12-02T10:00:00.000Z',
    message: 'Unattributed changes',
    files: { 'Pet/mango.json': petJSON('Mango the Gap', './ghost') },
    gap: true,
    trailers: { 'Boxel-Channel': ['system'] },
  });
  fixture.commit({
    author: ALICE,
    timestamp: '2026-12-03T10:00:00.000Z',
    message: 'Update Pet/mango.json',
    files: { 'Pet/mango.json': petJSON('Mango by AI') },
    trailers: {
      'Boxel-Channel': ['ai-assistant'],
      'Boxel-Agent': [AGENT],
      'Boxel-Room': [ROOM],
    },
  });
  let superseded = fixture.commit({
    author: BOB,
    timestamp: '2026-12-04T10:00:00.000Z',
    message: 'Update Pet/mango.json (content not kept)',
    trailers: {
      'Boxel-Channel': ['host'],
      'Boxel-Superseded': ['Pet/mango.json'],
    },
  });
  fixture.commit({
    author: ALICE,
    timestamp: '2026-12-04T10:00:01.000Z',
    message: 'Update Pet/mango.json',
    files: { 'Pet/mango.json': petJSON('Mango') },
    trailers: {
      'Boxel-Channel': ['ai-assistant'],
      'Boxel-Includes-Superseded': [`${superseded} Pet/mango.json`],
    },
  });
  return fixture;
}

let loader: Loader;

module('Integration | card history', function (hooks) {
  let noop = () => {};
  let history: HistoryFixture;

  setupRenderingTest(hooks);
  setupOperatorModeStateCleanup(hooks);
  hooks.beforeEach(async function () {
    loader = getService('loader-service').loader;
  });
  setupLocalIndexing(hooks);
  setupOnSave(hooks);
  setupCardLogs(
    hooks,
    async () => await loader.import('@cardstack/base/card-api'),
  );

  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: '@testuser:localhost',
    activeRealms: [baseRealm.url, testRealmURL],
    realmPermissions: { [testRealmURL]: ['read', 'write'] },
    autostart: true,
  });

  hooks.beforeEach(async function () {
    let cardApi: typeof import('@cardstack/base/card-api') =
      await loader.import('@cardstack/base/card-api');
    let string: typeof import('@cardstack/base/string') = await loader.import(
      '@cardstack/base/string',
    );
    let { field, contains, linksTo, CardDef, Component } = cardApi;
    let { default: StringField } = string;
    class Pet extends CardDef {
      static displayName = 'Pet';
      @field name = contains(StringField);
      @field friend = linksTo(() => Pet);
      @field cardTitle = contains(StringField, {
        computeVia: function (this: Pet) {
          return this.name;
        },
      });
      static isolated = class Isolated extends Component<typeof this> {
        <template>
          <h2 data-test-pet-name><@fields.name /></h2>
          <@fields.friend />
        </template>
      };
    }

    history = mangoHistory();
    await setupIntegrationTestRealm({
      mockMatrixUtils,
      history,
      contents: {
        'pet.gts': { Pet },
        'Pet/mango.json': petJSON('Mango'),
        'Pet/jackie.json': petJSON('Jackie'),
      },
    });
  });

  async function openHistory() {
    getService('operator-mode-state-service').restore({
      stacks: [[{ type: 'card', id: MANGO, format: 'isolated' }]],
    });
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor(`[data-test-stack-card="${MANGO}"] [data-test-pet-name]`);
    await click(
      `[data-test-stack-card="${MANGO}"] [data-test-more-options-button]`,
    );
    await click('[data-test-boxel-menu-item-text="History"]');
    await waitFor('[data-test-revision-timeline]');
  }

  test('the card menu offers History to a user who may write the card', async function (assert) {
    await openHistory();
    assert.dom('[data-test-card-history]').exists('the panel opened');
    assert.dom('[data-test-card-history-title]').hasText('Mango');
  });

  test('the timeline shows each revision with its author, and marks AI, gap, superseded and pending writes', async function (assert) {
    history.addPending({
      author: '@testuser:localhost',
      channel: 'host',
      occurredAt: '2026-12-05T10:00:00.000Z',
      paths: ['Pet/mango.json'],
    });
    await openHistory();

    let entries = [
      ...document.querySelectorAll('[data-test-history-entry]'),
    ] as HTMLElement[];
    assert.strictEqual(entries.length, 6, 'five revisions and one pending');

    let [pending, includes, contentNotKept, ai, gap, first] = entries;
    assert
      .dom(pending)
      .hasAttribute('data-test-history-pending', 'true', 'pending is first');
    assert
      .dom(pending.closest('li'))
      .containsText('Not yet recorded', 'the row says it is not recorded yet');
    assert
      .dom(pending.querySelector('[data-test-history-author]'))
      .hasText('@testuser:localhost', 'an author with no profile is their id');
    assert.dom(pending).containsText('in the app', 'its channel is named');

    // The AI badge sits beside the author, who is still the person the AI
    // acted for.
    assert
      .dom(ai.querySelector('[data-test-history-author]'))
      .containsText('Alice');
    assert
      .dom(ai.querySelector('[data-test-history-author-id]'))
      .hasText(ALICE);
    assert.dom(ai.querySelector('[data-test-history-ai-badge]')).exists();
    assert
      .dom(ai.querySelector('[data-test-history-ai-detail]'))
      .containsText(AGENT, 'the agent is shown, not hidden in a tooltip')
      .containsText(ROOM, 'and so is the room');
    assert
      .dom(first.querySelector('[data-test-history-ai-badge]'))
      .doesNotExist('a host write has no AI badge');

    assert.dom(gap).hasAttribute('data-test-history-gap', 'true');
    assert.dom(gap.querySelector('[data-test-history-gap-note]')).exists();
    assert
      .dom(first)
      .doesNotHaveAttribute('data-test-history-gap', 'only the gap is marked');

    assert
      .dom(contentNotKept.querySelector('[data-test-history-author]'))
      .containsText('Bob', 'a superseded write is still its author’s');
    assert
      .dom(contentNotKept.querySelector('[data-test-history-content-not-kept]'))
      .exists();
    assert
      .dom(contentNotKept.querySelector('[data-test-history-view]'))
      .doesNotExist('a write whose content was not kept has nothing to show');

    assert
      .dom(includes.querySelector('[data-test-history-includes-superseded]'))
      .containsText('Bob', 'names the writer whose change it also holds');
  });

  test('a write pending when History opens becomes a revision without reopening it', async function (assert) {
    history.addPending({
      author: ALICE,
      channel: 'host',
      occurredAt: '2026-12-05T10:00:00.000Z',
      paths: ['Pet/mango.json'],
    });
    await openHistory();
    assert.dom('[data-test-history-pending]').exists({ count: 1 });

    let recorded = history.recordPending({
      author: ALICE,
      timestamp: '2026-12-05T10:00:00.000Z',
      message: 'Update Pet/mango.json',
      files: { 'Pet/mango.json': petJSON('Mango, saved') },
      trailers: { 'Boxel-Channel': ['host'] },
    });
    await waitUntil(
      () =>
        !document.querySelector('[data-test-history-pending]') &&
        document.querySelector(`[data-test-history-entry="${recorded}"]`),
      { timeout: 5000, timeoutMessage: 'the pending write was never recorded' },
    );
    assert
      .dom('[data-test-history-entry]')
      .exists({ count: 6 }, 'the new revision replaced the pending write');
  });

  test('viewing a revision renders it with today’s code and leaves the live card alone', async function (assert) {
    await openHistory();
    let writes = recordWrites();
    try {
      let first = history.idOf(0);
      await click(`[data-test-history-view="${first}"]`);
      await waitFor('[data-test-card-history-snapshot] [data-test-pet-name]');

      assert
        .dom('[data-test-card-history-snapshot] [data-test-pet-name]')
        .hasText('Mango the First');
      assert
        .dom('[data-test-card-history-preview-label]')
        .hasText(
          "Historical data shown with today's code and linked cards. It may not match what was seen at the time.",
        );
      assert
        .dom('[data-test-card-history-snapshot]')
        .containsText('Jackie', 'its link resolves to the card as it is now');

      await settled();
      assert
        .dom(`[data-test-stack-card="${MANGO}"] [data-test-pet-name]`)
        .hasText('Mango', 'the open card still shows its live state');
      let live = getService('store').peek(MANGO);
      assert.true(isCardInstance(live));
      assert.strictEqual((live as any).name, 'Mango');
      assert.deepEqual(
        writes.writes
          .map(({ url }) => url)
          .filter(
            (url) =>
              !url.endsWith('/_operations') && !url.includes('/_matrix/'),
          ),
        [],
        'nothing but history reads was sent: no save of the old state',
      );
    } finally {
      writes.stop();
    }
  });

  test('a version linking to a card that no longer exists renders without crashing', async function (assert) {
    await openHistory();
    await click(`[data-test-history-view="${history.idOf(1)}"]`);
    await waitFor('[data-test-card-history-snapshot] [data-test-pet-name]');
    assert
      .dom('[data-test-card-history-snapshot] [data-test-pet-name]')
      .hasText('Mango the Gap');
    assert.dom('[data-test-card-history-preview-problem]').doesNotExist();
  });
});

module('Integration | card history | read-only', function (hooks) {
  let noop = () => {};

  setupRenderingTest(hooks);
  setupOperatorModeStateCleanup(hooks);
  setupLocalIndexing(hooks);
  setupOnSave(hooks);

  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: '@testuser:localhost',
    activeRealms: [baseRealm.url, testRealmURL],
    realmPermissions: { [testRealmURL]: ['read'] },
    autostart: true,
  });

  hooks.beforeEach(async function () {
    let loader = getService('loader-service').loader;
    let cardApi: typeof import('@cardstack/base/card-api') =
      await loader.import('@cardstack/base/card-api');
    let string: typeof import('@cardstack/base/string') = await loader.import(
      '@cardstack/base/string',
    );
    let { field, contains, CardDef } = cardApi;
    let { default: StringField } = string;
    class Pet extends CardDef {
      static displayName = 'Pet';
      @field name = contains(StringField);
    }
    await setupIntegrationTestRealm({
      mockMatrixUtils,
      history: mangoHistory(),
      permissions: { '*': ['read'] },
      contents: {
        'pet.gts': { Pet },
        'Pet/mango.json': JSON.stringify({
          data: {
            type: 'card',
            attributes: { name: 'Mango' },
            meta: { adoptsFrom: { module: '../pet', name: 'Pet' } },
          },
        }),
      },
    });
  });

  test('the card menu hides History from a user who may only read the card', async function (assert) {
    getService('operator-mode-state-service').restore({
      stacks: [[{ type: 'card', id: MANGO, format: 'isolated' }]],
    });
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor(`[data-test-stack-card="${MANGO}"]`);
    await click(
      `[data-test-stack-card="${MANGO}"] [data-test-more-options-button]`,
    );
    assert.dom('[data-test-boxel-menu-item-text="Copy Card URL"]').exists();
    assert.dom('[data-test-boxel-menu-item-text="History"]').doesNotExist();
  });
});

// A realm that judges the host's requests by its ACL and its policy, as a
// deployed realm does. The test user may only read it, and the policy grants
// them reading a pet's history and its versions, but not restoring one.
module('Integration | card history | policy grant', function (hooks) {
  let noop = () => {};
  const REALM_ADMIN = '@realm-admin:localhost';
  const TEST_USER = '@testuser:localhost';

  setupRenderingTest(hooks);
  setupOperatorModeStateCleanup(hooks);
  setupCatalogTestSubset(hooks);
  setupLocalIndexing(hooks);

  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: TEST_USER,
    activeRealms: [testRealmURL],
    autostart: true,
  });

  hooks.beforeEach(async function () {
    await setupIntegrationTestRealm({
      mockMatrixUtils,
      history: mangoHistory(),
      enforcePermissions: true,
      permissions: {
        [REALM_ADMIN]: ['read', 'write', 'realm-owner'],
        [TEST_USER]: ['read'],
      },
      contents: {
        'realm.json': realmConfigCardJSON({
          name: 'Pet Shelter',
          policy: `${testRealmURL}policies/pets`,
        }),
        'pet.gts': `
          import { contains, field, linksTo, CardDef, Component } from '@cardstack/base/card-api';
          import StringField from '@cardstack/base/string';

          export class Pet extends CardDef {
            static displayName = 'Pet';
            @field name = contains(StringField);
            @field friend = linksTo(() => Pet);
            @field cardTitle = contains(StringField, {
              computeVia: function (this: Pet) {
                return this.name;
              },
            });
            static isolated = class Isolated extends Component<typeof this> {
              <template>
                <h2 data-test-pet-name><@fields.name /></h2>
              </template>
            };
          }
        `,
        'Pet/mango.json': petJSON('Mango'),
        'Pet/jackie.json': petJSON('Jackie'),
        'policies/pets.json': {
          data: {
            type: 'card',
            attributes: {
              cardInfo: { name: 'Pets' },
              rules: [
                {
                  // History is granted on paths, not on the card's type.
                  targetType: {
                    module: rri('@cardstack/base/realm-path'),
                    name: 'RealmPath',
                  },
                  grants: [
                    { operation: 'readHistory' },
                    { operation: 'readAtRevision' },
                  ],
                },
              ],
            },
            meta: {
              adoptsFrom: {
                module: rri('@cardstack/catalog/realm-policy/realm-policy'),
                name: 'RealmPolicy',
              },
            },
          },
        },
      },
    });
    await getService('realm').login(testRealmURL);
  });

  test('a grant to read history offers each version, and restore only with a grant to restore', async function (assert) {
    getService('operator-mode-state-service').restore({
      stacks: [[{ type: 'card', id: MANGO, format: 'isolated' }]],
    });
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor(`[data-test-stack-card="${MANGO}"] [data-test-pet-name]`);
    await click(
      `[data-test-stack-card="${MANGO}"] [data-test-more-options-button]`,
    );
    await waitFor('[data-test-boxel-menu-item-text="History"]');
    await click('[data-test-boxel-menu-item-text="History"]');
    await waitFor('[data-test-revision-timeline]');

    let history = mangoHistory();
    await waitFor(`[data-test-history-view="${history.idOf(0)}"]`);
    await click(`[data-test-history-view="${history.idOf(0)}"]`);
    await waitFor('[data-test-card-history-snapshot] [data-test-pet-name]');
    assert
      .dom('[data-test-card-history-snapshot] [data-test-pet-name]')
      .hasText('Mango the First', 'the readAtRevision grant shows a version');
    assert
      .dom('[data-test-card-history-restore]')
      .doesNotExist('no grant to restore, so no Restore');
  });
});
