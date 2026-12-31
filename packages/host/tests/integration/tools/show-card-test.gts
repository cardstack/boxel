import { getOwner } from '@ember/owner';
import Service from '@ember/service';
import type { RenderingTestContext } from '@ember/test-helpers';

import { tracked } from '@glimmer/tracking';

import { getService } from '@universal-ember/test-support';
import { setupWindowMock } from 'ember-window-mock/test-support';

import { module, test, skip } from 'qunit';

import { rri } from '@cardstack/runtime-common';
import { basicMappings } from '@cardstack/runtime-common/helpers/ai';
import type { Loader } from '@cardstack/runtime-common/loader';

import { StackItem } from '@cardstack/host/lib/stack-item';

import type { OperatorModeState } from '@cardstack/host/services/operator-mode-state-service';
import RealmService from '@cardstack/host/services/realm';
import ShowCardTool from '@cardstack/host/tools/show-card';

import {
  setupCardLogs,
  setupIntegrationTestRealm,
  setupLocalIndexing,
  setupOnSave,
  testRealmURL,
  testRealmInfo,
  setupRealmCacheTeardown,
  withCachedRealmSetup,
  realmConfigCardJSON,
} from '../../helpers';
import { setupMockMatrix } from '../../helpers/mock-matrix';
import { setupRenderingTest } from '../../helpers/setup';

import type * as CardAPI from '@cardstack/base/card-api';

class StubRealmService extends RealmService {
  get defaultReadableRealm() {
    return {
      path: testRealmURL,
      info: testRealmInfo,
    };
  }
}

class MockOperatorModeStateService extends Service {
  @tracked state: Partial<OperatorModeState> = {
    submode: 'interact' as 'interact' | 'code',
    codeSelection: undefined as string | undefined,
  };
  isMobileViewport = false;
  addedStackItems: StackItem[] = [];
  trimmedStackItems: StackItem[] = [];
  replacedStackItems: { item: StackItem; newItem: StackItem }[] = [];
  updatedCodePaths: (URL | string)[] = [];

  numberOfStacks() {
    return 2;
  }

  // Every realm here is one the user may read.
  codeSubmodeOffered() {
    return true;
  }

  async createStackItem(
    id: string,
    stackIndex: number,
    format: 'isolated' | 'edit' = 'isolated',
  ): Promise<StackItem> {
    let stackItem = new StackItem({
      id,
      stackIndex,
      format,
    });
    return stackItem;
  }

  addItemToStack(stackItem: StackItem) {
    this.addedStackItems.push(stackItem);
  }

  trimItemsFromStack(stackItem: StackItem) {
    this.trimmedStackItems.push(stackItem);
  }

  replaceItemInStack(item: StackItem, newItem: StackItem) {
    this.replacedStackItems.push({ item, newItem });
  }

  updateCodePath(url: URL | string) {
    this.updatedCodePaths.push(url);
    this.state = {
      ...this.state,
      codePath: rri(url instanceof URL ? url.href : url),
    };
  }

  reset() {
    this.addedStackItems = [];
    this.trimmedStackItems = [];
    this.replacedStackItems = [];
    this.updatedCodePaths = [];
    this.isMobileViewport = false;
    this.state = { submode: 'interact', codeSelection: undefined };
  }

  get workspaceChooserOpened() {
    return this.state.workspaceChooserOpened ?? false;
  }

  closeWorkspaceChooser() {
    this.state.workspaceChooserOpened = false;
  }
}

class MockPlaygroundPanelService extends Service {
  persistedSelections: Array<{
    cardRef: string;
    cardId: string;
    format: string;
    stack: any;
  }> = [];

  persistSelections(
    cardRef: string,
    cardId: string,
    format: string,
    stack: any,
  ) {
    this.persistedSelections.push({ cardRef, cardId, format, stack });
  }

  reset() {
    this.persistedSelections = [];
  }
}

module('Integration | Command | show-card', function (hooks) {
  setupRenderingTest(hooks);
  setupWindowMock(hooks);

  const realmName = 'Show Card Test Realm';
  let loader: Loader;

  hooks.beforeEach(function (this: RenderingTestContext) {
    getOwner(this)!.register('service:realm', StubRealmService);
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
    activeRealms: [testRealmURL],
    autostart: true,
  });

  let command: ShowCardTool;
  let mockOperatorModeStateService: MockOperatorModeStateService;
  let mockPlaygroundPanelService: MockPlaygroundPanelService;

  setupRealmCacheTeardown(hooks);

  hooks.beforeEach(async function (this: RenderingTestContext) {
    await withCachedRealmSetup(async () =>
      setupIntegrationTestRealm({
        mockMatrixUtils,
        contents: {
          'person.gts': `
          import { CardDef, field, contains } from '@cardstack/base/card-api';
          import StringField from '@cardstack/base/string';
          import { bxl, jq } from '@cardstack/bxl';

          export class Person extends CardDef {
            static displayName = 'Person';
            @field firstName = contains(StringField);
            @field lastName = contains(StringField);
            @field cardTitle = contains(StringField, {
              computeVia: bxl(jq\`js_join([[.firstName, .lastName][] as $item | if js_truthy($item) then $item else empty end]; " ")\`),
            });
          }
        `,
          'pet.gts': `
          import { CardDef, field, contains } from '@cardstack/base/card-api';
          import StringField from '@cardstack/base/string';
          import { bxl, jq } from '@cardstack/bxl';

          export class Pet extends CardDef {
            static displayName = 'Pet';
            @field name = contains(StringField);
            @field species = contains(StringField);
            @field cardTitle = contains(StringField, {
              computeVia: bxl(jq\`.name\`),
            });
          }
        `,
          'Person/alice.json': {
            data: {
              type: 'card',
              attributes: {
                firstName: 'Alice',
                lastName: 'Johnson',
              },
              meta: {
                adoptsFrom: {
                  module: `../person`,
                  name: 'Person',
                },
              },
            },
          },
          'Person/bob.json': {
            data: {
              type: 'card',
              attributes: {
                firstName: 'Bob',
                lastName: 'Smith',
              },
              meta: {
                adoptsFrom: {
                  module: `../person`,
                  name: 'Person',
                },
              },
            },
          },
          'Pet/fluffy.json': {
            data: {
              type: 'card',
              attributes: {
                name: 'Fluffy',
                species: 'Cat',
              },
              meta: {
                adoptsFrom: {
                  module: `../pet`,
                  name: 'Pet',
                },
              },
            },
          },
          'realm.json': realmConfigCardJSON({
            name: realmName,
            iconURL: 'https://boxel-images.boxel.ai/icons/Letter-s.png',
          }),
        },
      }),
    );

    mockOperatorModeStateService = new MockOperatorModeStateService();
    mockPlaygroundPanelService = new MockPlaygroundPanelService();

    getOwner(this)!.register(
      'service:operator-mode-state-service',
      mockOperatorModeStateService,
      { instantiate: false },
    );
    getOwner(this)!.register(
      'service:playground-panel-service',
      mockPlaygroundPanelService,
      { instantiate: false },
    );

    command = new ShowCardTool(getService('tool-service').toolContext);
  });

  hooks.afterEach(function () {
    mockOperatorModeStateService.reset();
    mockPlaygroundPanelService.reset();
  });

  module('interact submode', function () {
    test('adds card to stack when in interact submode', async function (assert) {
      const cardId = `${testRealmURL}Person/alice`;
      mockOperatorModeStateService.state = {
        submode: 'interact',
        codeSelection: undefined,
      };

      await command.execute({ cardId });

      assert.strictEqual(
        mockOperatorModeStateService.addedStackItems.length,
        1,
        'One stack item was added',
      );

      const addedItem = mockOperatorModeStateService.addedStackItems[0];
      assert.strictEqual(
        addedItem.id,
        cardId,
        'Stack item contains correct card id',
      );
      assert.strictEqual(
        addedItem.stackIndex,
        1,
        'Stack item is added to stack index 1 (minimum of numberOfStacks() and 1)',
      );
      assert.strictEqual(
        addedItem.format,
        'isolated',
        'Stack item has isolated format',
      );
    });

    test('a card already in the target stack closes the cards above it and opens again on top', async function (assert) {
      const cardId = `${testRealmURL}Person/alice`;
      let buried = new StackItem({
        id: cardId,
        stackIndex: 1,
        format: 'isolated',
      });
      let above = new StackItem({
        id: `${testRealmURL}Person/bob`,
        stackIndex: 1,
        format: 'isolated',
      });
      mockOperatorModeStateService.state = {
        submode: 'interact',
        codeSelection: undefined,
        stacks: [[], [buried, above]],
      };

      await command.execute({ cardId });

      assert.deepEqual(
        mockOperatorModeStateService.trimmedStackItems,
        [above],
        'the cards above the buried card close',
      );
      assert.strictEqual(
        mockOperatorModeStateService.addedStackItems.length,
        0,
        'no second copy of the card is added',
      );
      let [replaced] = mockOperatorModeStateService.replacedStackItems;
      assert.strictEqual(replaced?.item, buried, 'the buried card is replaced');
      assert.strictEqual(replaced?.newItem.id, cardId, 'by the card');
      assert.notStrictEqual(
        replaced?.newItem,
        buried,
        'the card opens as a new item',
      );
      assert.strictEqual(replaced?.newItem.stackIndex, 1, 'in the same stack');
    });

    test('a card already on top of the target stack stays as it is', async function (assert) {
      const cardId = `${testRealmURL}Person/alice`;
      let below = new StackItem({
        id: `${testRealmURL}Person/bob`,
        stackIndex: 1,
        format: 'isolated',
      });
      let top = new StackItem({ id: cardId, stackIndex: 1, format: 'edit' });
      mockOperatorModeStateService.state = {
        submode: 'interact',
        codeSelection: undefined,
        stacks: [[], [below, top]],
      };

      await command.execute({ cardId });

      assert.deepEqual(
        mockOperatorModeStateService.trimmedStackItems,
        [],
        'nothing in the stack closes',
      );
      assert.strictEqual(
        mockOperatorModeStateService.addedStackItems.length,
        0,
        'no second copy of the card is added',
      );
      assert.strictEqual(
        mockOperatorModeStateService.replacedStackItems.length,
        0,
        'the card is not reopened',
      );
    });

    test('a card on top of the only open stack stays there instead of opening in a new stack', async function (assert) {
      const cardId = `${testRealmURL}Person/alice`;
      let top = new StackItem({ id: cardId, stackIndex: 0, format: 'edit' });
      mockOperatorModeStateService.numberOfStacks = () => 1;
      mockOperatorModeStateService.state = {
        submode: 'interact',
        codeSelection: undefined,
        stacks: [[top]],
      };

      let result = await command.execute({ cardId });

      assert.strictEqual(
        mockOperatorModeStateService.addedStackItems.length,
        0,
        'no second copy of the card is added',
      );
      assert.deepEqual(
        mockOperatorModeStateService.trimmedStackItems,
        [],
        'nothing in the stack closes',
      );
      assert.strictEqual(
        mockOperatorModeStateService.replacedStackItems.length,
        0,
        'the card is not reopened',
      );
      assert.strictEqual(result?.id, cardId, 'the card is returned');
    });

    test('a card open in both stacks is shown in the target stack', async function (assert) {
      const cardId = `${testRealmURL}Person/alice`;
      let alone = new StackItem({
        id: cardId,
        stackIndex: 0,
        format: 'isolated',
      });
      let buried = new StackItem({
        id: cardId,
        stackIndex: 1,
        format: 'isolated',
      });
      let above = new StackItem({
        id: `${testRealmURL}Person/bob`,
        stackIndex: 1,
        format: 'isolated',
      });
      mockOperatorModeStateService.numberOfStacks = () => 2;
      mockOperatorModeStateService.state = {
        submode: 'interact',
        codeSelection: undefined,
        stacks: [[alone], [buried, above]],
      };

      await command.execute({ cardId, reopen: true });

      assert.deepEqual(
        mockOperatorModeStateService.trimmedStackItems,
        [above],
        'the cards above the card in the target stack close',
      );
      let [replaced] = mockOperatorModeStateService.replacedStackItems;
      assert.strictEqual(
        replaced?.item,
        buried,
        'the copy in the target stack is replaced, not the one in the other stack',
      );
      assert.strictEqual(
        replaced?.newItem.stackIndex,
        1,
        'in the target stack',
      );
      assert.strictEqual(
        mockOperatorModeStateService.replacedStackItems.length,
        1,
        'the copy in the other stack is left as it is',
      );
    });

    test('a card buried in another stack is shown on top of that stack', async function (assert) {
      const cardId = `${testRealmURL}Person/alice`;
      let buried = new StackItem({
        id: cardId,
        stackIndex: 0,
        format: 'isolated',
      });
      let above = new StackItem({
        id: `${testRealmURL}Person/bob`,
        stackIndex: 0,
        format: 'isolated',
      });
      mockOperatorModeStateService.numberOfStacks = () => 1;
      mockOperatorModeStateService.state = {
        submode: 'interact',
        codeSelection: undefined,
        stacks: [[buried, above]],
      };

      let result = await command.execute({ cardId });

      assert.deepEqual(
        mockOperatorModeStateService.trimmedStackItems,
        [above],
        'the cards above the buried card close',
      );
      assert.strictEqual(
        mockOperatorModeStateService.addedStackItems.length,
        0,
        'no second copy of the card is added',
      );
      let [replaced] = mockOperatorModeStateService.replacedStackItems;
      assert.strictEqual(replaced?.item, buried, 'the buried card is replaced');
      assert.strictEqual(replaced?.newItem.id, cardId, 'by the card');
      assert.strictEqual(
        replaced?.newItem.stackIndex,
        0,
        'in the stack where it was found',
      );
      assert.strictEqual(result?.id, cardId, 'the card is returned');
    });

    test('a card already on top reopens when the caller asks for it to', async function (assert) {
      const cardId = `${testRealmURL}Person/alice`;
      let top = new StackItem({
        id: cardId,
        stackIndex: 1,
        format: 'isolated',
      });
      mockOperatorModeStateService.state = {
        submode: 'interact',
        codeSelection: undefined,
        stacks: [[], [top]],
      };

      await command.execute({ cardId, reopen: true });

      assert.strictEqual(
        mockOperatorModeStateService.addedStackItems.length,
        0,
        'no second copy of the card is added',
      );
      let [replaced] = mockOperatorModeStateService.replacedStackItems;
      assert.strictEqual(replaced?.item, top, 'the card on top is replaced');
      assert.strictEqual(replaced?.newItem.id, cardId, 'by the card');
      assert.notStrictEqual(
        replaced?.newItem,
        top,
        'the card opens as a new item',
      );
    });

    test('calculates correct stack index based on numberOfStacks', async function (assert) {
      const cardId = `${testRealmURL}Person/alice`;
      mockOperatorModeStateService.state = {
        submode: 'interact',
        codeSelection: undefined,
      };

      // Test when numberOfStacks returns 0
      mockOperatorModeStateService.numberOfStacks = () => 0;
      await command.execute({ cardId });

      assert.strictEqual(
        mockOperatorModeStateService.addedStackItems[0].stackIndex,
        0,
        'Stack index is 0 when numberOfStacks returns 0',
      );

      // Reset and test when numberOfStacks returns 3
      mockOperatorModeStateService.reset();
      mockOperatorModeStateService.state = {
        submode: 'interact',
        codeSelection: undefined,
      };
      mockOperatorModeStateService.numberOfStacks = () => 3;
      await command.execute({ cardId });

      assert.strictEqual(
        mockOperatorModeStateService.addedStackItems[0].stackIndex,
        1,
        'Stack index is 1 when numberOfStacks returns 3 (minimum of 3 and 1)',
      );
    });

    test('opens the card in the first stack on a phone-width viewport', async function (assert) {
      const cardId = `${testRealmURL}Person/alice`;
      mockOperatorModeStateService.isMobileViewport = true;

      await command.execute({ cardId });

      assert.strictEqual(
        mockOperatorModeStateService.addedStackItems[0].stackIndex,
        0,
        'only the first stack is shown at this width',
      );
    });

    test('on a phone-width viewport a card open only in the hidden second stack opens in the first stack', async function (assert) {
      const cardId = `${testRealmURL}Person/alice`;
      let first = new StackItem({
        id: `${testRealmURL}Person/bob`,
        stackIndex: 0,
        format: 'isolated',
      });
      let hidden = new StackItem({
        id: cardId,
        stackIndex: 1,
        format: 'isolated',
      });
      mockOperatorModeStateService.isMobileViewport = true;
      mockOperatorModeStateService.state = {
        submode: 'interact',
        codeSelection: undefined,
        stacks: [[first], [hidden]],
      };

      await command.execute({ cardId });

      assert.strictEqual(
        mockOperatorModeStateService.replacedStackItems.length,
        0,
        'the copy in the hidden stack is left alone',
      );
      let [added] = mockOperatorModeStateService.addedStackItems;
      assert.strictEqual(added?.id, cardId, 'the card is added');
      assert.strictEqual(added?.stackIndex, 0, 'to the first stack');
    });

    test('closes workspace chooser, if open', async function (assert) {
      const cardId = `${testRealmURL}Person/alice`;
      mockOperatorModeStateService.state = {
        submode: 'interact',
        codeSelection: undefined,
        workspaceChooserOpened: true,
      };

      await command.execute({ cardId });

      assert.false(
        mockOperatorModeStateService.state.workspaceChooserOpened,
        'Workspace chooser is closed after showing card',
      );
    });
  });

  module('code submode', function () {
    test('uses specified format when provided', async function (assert) {
      const cardId = `${testRealmURL}Person/alice`;
      mockOperatorModeStateService.state = {
        submode: 'code',
        codeSelection: undefined,
      };

      await command.execute({ cardId, format: 'edit' });

      // Verify that playground panel service was called with correct format
      assert.strictEqual(
        mockPlaygroundPanelService.persistedSelections.length,
        1,
        'One selection was persisted',
      );

      const persistedSelection =
        mockPlaygroundPanelService.persistedSelections[0];
      assert.strictEqual(
        persistedSelection.format,
        'edit',
        'Persisted selection has correct format',
      );
    });

    test('defaults to isolated format when format is not provided', async function (assert) {
      const cardId = `${testRealmURL}Person/alice`;
      mockOperatorModeStateService.state = {
        submode: 'code',
        codeSelection: undefined,
      };

      await command.execute({ cardId });

      // Verify that playground panel service was called with default format
      assert.strictEqual(
        mockPlaygroundPanelService.persistedSelections.length,
        1,
        'One selection was persisted',
      );

      const persistedSelection =
        mockPlaygroundPanelService.persistedSelections[0];
      assert.strictEqual(
        persistedSelection.format,
        'isolated',
        'Persisted selection has default isolated format',
      );
    });

    test('updates code path and persists selections when in code submode', async function (assert) {
      const cardId = `${testRealmURL}Person/alice`;
      mockOperatorModeStateService.state = {
        submode: 'code',
        codeSelection: undefined,
      };

      await command.execute({ cardId, format: 'isolated' });

      // Verify that playground panel service was called with correct parameters
      assert.strictEqual(
        mockPlaygroundPanelService.persistedSelections.length,
        1,
        'One selection was persisted',
      );

      const persistedSelection =
        mockPlaygroundPanelService.persistedSelections[0];
      assert.strictEqual(
        persistedSelection.cardId,
        cardId,
        'Persisted selection has correct card ID',
      );
      assert.strictEqual(
        persistedSelection.format,
        'isolated',
        'Persisted selection has isolated format',
      );
      assert.strictEqual(
        persistedSelection.stack,
        undefined,
        'Persisted selection has undefined stack',
      );

      // Verify that code path was updated
      assert.strictEqual(
        mockOperatorModeStateService.updatedCodePaths.length,
        1,
        'Code path was updated',
      );
      const updatedPath = mockOperatorModeStateService.updatedCodePaths[0];
      assert.strictEqual(
        updatedPath instanceof URL ? updatedPath.href : updatedPath,
        `${testRealmURL}person.gts`,
        'Code path points to person.gts module',
      );
    });

    // Errors thrown in test are not caught by the test framework
    skip('throws error when card is not found in store', async function (assert) {
      const cardId = `${testRealmURL}NonexistentCard/1`;
      mockOperatorModeStateService.state = {
        submode: 'code',
        codeSelection: undefined,
      };

      try {
        await command.execute({ cardId });
        assert.ok(false, 'Expected error to be thrown');
      } catch (error: any) {
        assert.ok(
          error.message.includes('Card with id') &&
            error.message.includes('not found in store'),
          'Error thrown when card not found in store',
        );
      }
    });

    test('updates code path when current path does not match card module', async function (assert) {
      const cardId = `${testRealmURL}Pet/fluffy`;
      mockOperatorModeStateService.state = {
        submode: 'code',
        codeSelection: undefined,
        codePath: rri(`${testRealmURL}person.gts`),
      };

      await command.execute({ cardId });

      // Verify that code path was updated to the pet module
      assert.strictEqual(
        mockOperatorModeStateService.updatedCodePaths.length,
        1,
        'Code path was updated',
      );
      const updatedPath = mockOperatorModeStateService.updatedCodePaths[0];
      assert.strictEqual(
        updatedPath instanceof URL ? updatedPath.href : updatedPath,
        `${testRealmURL}pet.gts`,
        'Code path was updated to pet.gts module',
      );
    });
  });

  module('unknown submode', function () {
    test('logs error for unknown submode', async function (assert) {
      const cardId = `${testRealmURL}Person/alice`;
      // @ts-expect-error - intentionally setting invalid submode for testing
      mockOperatorModeStateService.state = { submode: 'unknown' };

      // Pre-warm the base/command import that `execute()` performs via
      // `getInputType()`. Without this, a transient fetch failure loading that
      // module surfaces inside `execute()` as a `[test-fetch] ... failed:
      // TypeError: Failed to fetch` console.error from helpers/setup.ts's fetch
      // wrapper — which would race ahead of the 'Unknown submode:' call we are
      // trying to verify and trip the spy on the wrong message.
      await command.getInputType();

      // Capture every console.error call rather than asserting on the first
      // one. Other infra (notably the [test-fetch] wrapper in helpers/setup.ts)
      // can legitimately call console.error during the run; we must filter for
      // the specific 'Unknown submode:' message and forward the rest so test
      // diagnostics aren't swallowed.
      const capturedErrors: Array<{ message: unknown; args: unknown[] }> = [];
      const originalConsoleError = console.error;
      console.error = (message: unknown, ...args: unknown[]) => {
        capturedErrors.push({ message, args });
        originalConsoleError.call(console, message, ...args);
      };

      try {
        await command.execute({ cardId });

        const unknownSubmodeError = capturedErrors.find(
          (e) => e.message === 'Unknown submode:',
        );
        if (!unknownSubmodeError) {
          // Diagnostic: dump everything that was logged so a future flake
          // points at the colliding caller instead of just reporting an
          // undefined expected value.
          const summary = capturedErrors.map((e) => ({
            message: String(e.message),
            args: e.args.map((a) => String(a)),
          }));
          assert.ok(
            false,
            `'Unknown submode:' was not logged. Captured ${capturedErrors.length} console.error call(s): ${JSON.stringify(summary)}`,
          );
        } else {
          assert.strictEqual(
            unknownSubmodeError.args[0],
            'unknown',
            'Correct submode logged',
          );
        }

        assert.strictEqual(
          mockOperatorModeStateService.addedStackItems.length,
          0,
          'No stack items were added',
        );
        assert.strictEqual(
          mockPlaygroundPanelService.persistedSelections.length,
          0,
          'No selections were persisted',
        );
      } finally {
        console.error = originalConsoleError;
      }
    });
  });

  module('command metadata', function () {
    test('has correct description and action verb', function (assert) {
      assert.strictEqual(
        command.description,
        'Show a card in the UI. The cardId must be a fully qualified URL.',
        'Command has correct description',
      );
      assert.strictEqual(
        ShowCardTool.actionVerb,
        'Show Card',
        'Command has correct action verb',
      );
    });

    test('getInputType returns ShowCardInput', async function (assert) {
      const inputType = await command.getInputType();
      assert.ok(inputType, 'Input type is defined');
      // We can't easily test the exact type without mocking the command module loading
      // but we can verify that getInputType doesn't throw an error
    });

    test('getInputJsonSchema', async function (assert) {
      let loader = getService('loader-service').loader;
      let mappings = await basicMappings(loader);
      let cardAPI = await loader.import<typeof CardAPI>(
        '@cardstack/base/card-api',
      );
      const inputSchema = await command.getInputJsonSchema(cardAPI, mappings);
      assert.ok(inputSchema, 'Input JSON schema is defined');
      assert.deepEqual(
        inputSchema,
        {
          attributes: {
            properties: {
              cardId: { type: 'string' },
              format: { type: 'string' },
            },
            required: ['cardId'],
            type: 'object',
          },
        },
        'Input schema excludes cardInfo, requires cardId',
      );
    });
  });
});
