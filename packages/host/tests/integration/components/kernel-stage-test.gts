import { fn } from '@ember/helper';
import { on } from '@ember/modifier';
import { getOwner } from '@ember/owner';
import {
  type RenderingTestContext,
  click,
  fillIn,
  render,
  settled,
  waitFor,
} from '@ember/test-helpers';

import {
  CardDef,
  Component,
  contains,
  field,
  linksTo,
} from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';
import { getService } from '@universal-ember/test-support';

import { module, test } from 'qunit';

import {
  KERNEL_SAVE_REQUEST_EVENT,
  type KernelSaveRequestEventDetail,
} from '@cardstack/host/kernel/components/card-view';
import KernelStage from '@cardstack/host/kernel/components/stage';
import KernelStack from '@cardstack/host/kernel/services/kernel-stack';
import KernelStore, {
  KERNEL_DIRTY_EVENT,
  type KernelDirtyEventDetail,
} from '@cardstack/host/kernel/services/kernel-store';

import {
  setupIntegrationTestRealm,
  setupLocalIndexing,
  setupRealmCacheTeardown,
  testRealmURL,
  withCachedRealmSetup,
} from '../../helpers';
import { setupMockMatrix } from '../../helpers/mock-matrix';
import { recordWrites } from '../../helpers/record-writes';
import { setupRenderingTest } from '../../helpers/setup';

const MANGO = `${testRealmURL}Pet/mango`;
const VAN_GOGH = `${testRealmURL}Pet/van-gogh`;
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function listen<T>(name: string) {
  let details: T[] = [];
  let handler = (event: Event) =>
    details.push((event as CustomEvent<T>).detail);
  document.addEventListener(name, handler);
  return {
    details,
    stop: () => document.removeEventListener(name, handler),
  };
}

module('Integration | kernel | stage', function (hooks) {
  setupRenderingTest(hooks);
  setupLocalIndexing(hooks);
  setupRealmCacheTeardown(hooks);

  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: '@testuser:localhost',
    activeRealms: [testRealmURL],
    autostart: true,
  });

  let stack: KernelStack;
  let store: KernelStore;

  hooks.beforeEach(async function (this: RenderingTestContext) {
    let owner = getOwner(this)!;
    owner.register('service:store', KernelStore);
    owner.register('service:kernel-stack', KernelStack);

    class Pet extends CardDef {
      static displayName = 'Pet';
      @field name = contains(StringField);
      @field friend = linksTo(() => Pet);

      static isolated = class Isolated extends Component<typeof this> {
        setName = () => {
          this.args.model.name = 'Set by the card';
        };
        patchName = () => {
          void this.args.context?.store.patch(this.args.model.id!, {
            attributes: { name: 'Patched by the card' },
          });
        };
        storeSave = () => {
          this.args.context?.store.save(this.args.model.id!);
        };
        <template>
          <p data-test-pet-name>{{@model.name}}</p>
          <button type='button' {{on 'click' this.setName}} data-test-set-name>
            Set name
          </button>
          <button
            type='button'
            {{on 'click' this.patchName}}
            data-test-patch-name
          >
            Patch name
          </button>
          <button
            type='button'
            {{on 'click' this.storeSave}}
            data-test-store-save
          >
            Store save
          </button>
          <button
            type='button'
            {{on 'click' (fn @saveCard @model.id)}}
            data-test-save-card
          >
            Save
          </button>
          <div data-test-friend-field><@fields.friend
              @format='embedded'
            /></div>
          {{#if @model.friend}}
            <button
              type='button'
              {{on 'click' (fn @viewCard @model.friend)}}
              data-test-view-friend
            >
              Open friend
            </button>
          {{/if}}
          <button
            type='button'
            {{on 'click' (fn @editCard @model)}}
            data-test-edit-card
          >
            Edit
          </button>
        </template>
      };
    }

    await withCachedRealmSetup(() =>
      setupIntegrationTestRealm({
        mockMatrixUtils,
        contents: {
          'pet.gts': { Pet },
          'Pet/van-gogh.json': new Pet({ name: 'Van Gogh' }),
          'Pet/mango.json': {
            data: {
              attributes: { name: 'Mango' },
              relationships: { friend: { links: { self: './van-gogh' } } },
              meta: {
                adoptsFrom: { module: `${testRealmURL}pet`, name: 'Pet' },
              },
            },
          },
        },
      }),
    );

    stack = getService('kernel-stack');
    store = getService('store') as unknown as KernelStore;
  });

  async function renderStage(cardId: string) {
    stack.open(cardId, 'isolated');
    await render(<template><KernelStage /></template>);
    await waitFor(`[data-test-kernel-screen="${cardId}"] [data-test-pet-name]`);
  }

  test('the store defaults to the widget settings', function (assert) {
    assert.deepEqual(store.settings, {
      autosave: false,
      persistence: false,
      liveRealmEvents: false,
      queryFields: true,
    });
  });

  test('a push and Back keep the lower card mounted with its unsaved change', async function (assert) {
    await renderStage(MANGO);
    await click('[data-test-set-name]');
    let lower = document.querySelector(`[data-test-kernel-screen="${MANGO}"]`);

    await click(
      `[data-test-kernel-screen="${MANGO}"] [data-test-friend-field] [data-boxel-card-id]`,
    );
    assert.strictEqual(stack.depth, 2);
    assert.strictEqual(
      stack.top?.cardId,
      VAN_GOGH,
      'the linked card is pushed',
    );
    await waitFor(
      `[data-test-kernel-screen="${VAN_GOGH}"] [data-test-pet-name]`,
    );
    assert
      .dom(`[data-test-kernel-screen="${MANGO}"]`)
      .exists('the lower screen stays rendered')
      .hasAttribute('hidden');
    assert
      .dom(`[data-test-kernel-screen="${VAN_GOGH}"] [data-test-pet-name]`)
      .hasText('Van Gogh');
    assert
      .dom(`[data-test-kernel-screen="${VAN_GOGH}"]`)
      .isFocused('the pushed screen takes focus from the hidden one');

    stack.back();
    await settled();
    assert.strictEqual(
      document.querySelector(`[data-test-kernel-screen="${MANGO}"]`),
      lower,
      'Back shows the same element, not a new render',
    );
    assert
      .dom(`[data-test-kernel-screen="${MANGO}"]`)
      .doesNotHaveAttribute('hidden')
      .isFocused('Back returns focus to the lower screen');
    assert
      .dom(`[data-test-kernel-screen="${MANGO}"] [data-test-pet-name]`)
      .hasText('Set by the card');
    assert.dom(`[data-test-kernel-screen="${VAN_GOGH}"]`).doesNotExist();
  });

  test('viewCard pushes a screen, isolated when the format it gets is not one', async function (assert) {
    await renderStage(MANGO);
    // The card passes the click event where the format goes.
    await click('[data-test-view-friend]');
    assert.strictEqual(stack.depth, 2);
    assert.strictEqual(stack.top?.cardId, VAN_GOGH);
    assert.strictEqual(stack.top?.format, 'isolated');
  });

  test('a click on a control inside a linked card opens nothing', async function (assert) {
    await renderStage(MANGO);
    let friend = document.querySelector(
      `[data-test-kernel-screen="${MANGO}"] [data-test-friend-field] [data-boxel-card-id]`,
    )!;
    let button = document.createElement('button');
    button.type = 'button';
    friend.appendChild(button);
    await click(button);
    assert.strictEqual(stack.depth, 1);
  });

  test('switching format keeps an unsaved change, and editCard switches to edit', async function (assert) {
    await renderStage(MANGO);
    await click('[data-test-set-name]');
    await click('[data-test-edit-card]');
    assert.strictEqual(stack.top?.format, 'edit');
    assert.strictEqual(
      stack.depth,
      1,
      'editing the card on screen pushes nothing',
    );
    assert
      .dom(
        `[data-test-kernel-screen="${MANGO}"] [data-test-field="name"] input`,
      )
      .hasValue('Set by the card');

    stack.setFormat('isolated');
    await settled();
    assert
      .dom(`[data-test-kernel-screen="${MANGO}"] [data-test-pet-name]`)
      .hasText('Set by the card');
  });

  test("a card's store.patch changes it on screen and fires boxel-kernel-dirty", async function (assert) {
    await renderStage(MANGO);
    let dirty = listen<KernelDirtyEventDetail>(KERNEL_DIRTY_EVENT);
    try {
      await click('[data-test-patch-name]');

      assert
        .dom(`[data-test-kernel-screen="${MANGO}"] [data-test-pet-name]`)
        .hasText('Patched by the card');
      assert.ok(dirty.details.length > 0, 'boxel-kernel-dirty fired');
      assert.true(
        dirty.details.every((detail) => detail.card === MANGO),
        'the event names the card',
      );
      let card = store.peek(MANGO) as CardDef;
      assert.true(store.isUnsaved(card), 'the card is marked unsaved');
    } finally {
      dirty.stop();
    }
  });

  test('a field the card sets fires boxel-kernel-dirty', async function (assert) {
    await renderStage(MANGO);
    let dirty = listen<KernelDirtyEventDetail>(KERNEL_DIRTY_EVENT);
    try {
      await click('[data-test-set-name]');

      assert.deepEqual(dirty.details[0], { card: MANGO });
    } finally {
      dirty.stop();
    }
  });

  test('saveCard fires boxel-kernel-save-request', async function (assert) {
    await renderStage(MANGO);
    let saves = listen<KernelSaveRequestEventDetail>(KERNEL_SAVE_REQUEST_EVENT);
    try {
      await click('[data-test-save-card]');
      assert.deepEqual(saves.details, [{ card: MANGO }]);
    } finally {
      saves.stop();
    }
  });

  test('no write request leaves the page', async function (assert) {
    let recorder = recordWrites();
    stack.writable = [testRealmURL];
    try {
      await renderStage(MANGO);
      await click('[data-test-set-name]');
      await click('[data-test-patch-name]');
      await click('[data-test-store-save]');
      await click('[data-test-save-card]');
      await click('[data-test-edit-card]');
      await fillIn(
        `[data-test-kernel-screen="${MANGO}"] [data-test-field="name"] input`,
        'Typed by the user',
      );
      await store.flushSaves();
      await assert.rejects(store.delete(MANGO), /does not delete cards/);
      await settled();
      let writes = recorder.writes.filter(
        (write) =>
          WRITE_METHODS.has(write.method) && write.url.startsWith(testRealmURL),
      );
      assert.deepEqual(
        writes.map((write) => `${write.method} ${write.url}`),
        [],
      );
    } finally {
      recorder.stop();
    }
  });
});
