import { click, findAll, waitFor, waitUntil } from '@ember/test-helpers';

import { getService } from '@universal-ember/test-support';
import { module, test } from 'qunit';

import {
  setupLocalIndexing,
  setupAcceptanceTestRealm,
  setupRealmCacheTeardown,
  testRealmURL,
  setupAuthEndpoints,
  setupUserSubscription,
  SYSTEM_CARD_FIXTURE_CONTENTS,
  visitOperatorMode,
  realmConfigCardJSON,
  withCachedRealmSetup,
} from '../helpers';
import { setupMockMatrix } from '../helpers/mock-matrix';
import { setupApplicationTest } from '../helpers/setup';

const DIALOG = '[data-test-code-ref-browse-dialog]';
const INPUT = '[data-test-code-ref-input]';
const row = (id: string) => `${DIALOG} [data-tree-id="${id}"]`;

// The source of the realm's own modules. A field def and a function sit
// beside the card types, so a list that shows them is caught.
const PET_SOURCE = `
  import { contains, field, CardDef, FieldDef } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  export class Pet extends CardDef {
    static displayName = 'Pet';
    @field name = contains(StringField);
  }
  export class Kennel extends CardDef {
    static displayName = 'Dog Kennel';
  }
  export class Collar extends FieldDef {
    @field color = contains(StringField);
  }
  export function petName(pet: Pet) {
    return pet.name;
  }
`;
const TAG_SOURCE = `
  import { contains, field, FieldDef } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  export class Tag extends FieldDef {
    @field label = contains(StringField);
  }
`;

module('Acceptance | code ref browser', function (hooks) {
  setupApplicationTest(hooks);
  setupLocalIndexing(hooks);
  setupRealmCacheTeardown(hooks);

  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: '@testuser:localhost',
    activeRealms: [testRealmURL],
  });

  hooks.beforeEach(async function () {
    mockMatrixUtils.createAndJoinRoom({
      sender: '@testuser:localhost',
      name: 'room-test',
    });
    setupUserSubscription();
    setupAuthEndpoints();

    let loader = getService('loader-service').loader;
    let { field, contains, CardDef } = await loader.import<
      typeof import('@cardstack/base/card-api')
    >('@cardstack/base/card-api');
    let { default: CodeRefField } = await loader.import<
      typeof import('@cardstack/base/code-ref')
    >('@cardstack/base/code-ref');

    class Rule extends CardDef {
      static displayName = 'Rule';
      @field target = contains(CodeRefField, {
        configuration: {
          suggestedTypes: [
            { module: '@cardstack/base/card-api', name: 'CardDef' },
          ],
        },
      });
    }

    await withCachedRealmSetup(() =>
      setupAcceptanceTestRealm({
        mockMatrixUtils,
        contents: {
          ...SYSTEM_CARD_FIXTURE_CONTENTS,
          'realm.json': realmConfigCardJSON({ name: 'Test Realm' }),
          'rule.gts': { Rule },
          // In a directory of its own, so a module picked from the realm's
          // root is named relative to it with `../`.
          'rules/rule.json': new Rule(),
          'pet.gts': PET_SOURCE,
          'tag.gts': TAG_SOURCE,
          'notes.txt': 'Not a module.',
          'models/animal.gts': TAG_SOURCE,
        },
      }),
    );
  });

  async function openBrowser() {
    await visitOperatorMode({
      stacks: [[{ id: `${testRealmURL}rules/rule`, format: 'edit' }]],
    });
    await click('[data-test-code-ref-browse]');
    await waitFor(row('pet.gts'));
  }

  async function validated(value: string) {
    await waitUntil(
      () =>
        (document.querySelector(INPUT) as HTMLInputElement | null)?.value ===
        value,
    );
    await waitFor(`[data-test-hasValidated]`);
  }

  test('picking a module lists its card and file types, and picking one fills the field', async function (assert) {
    await openBrowser();
    assert
      .dom(row('notes.txt'))
      .doesNotExist('only files that can hold a module are listed');

    await click(row('pet.gts'));
    await waitFor('[data-test-code-ref-browser-types]');
    assert.deepEqual(
      findAll('[data-test-code-ref-browser-type]').map((el) =>
        el.getAttribute('data-test-code-ref-browser-type'),
      ),
      ['Kennel', 'Pet'],
      'the card types, without the field def or the function',
    );
    assert
      .dom('[data-test-code-ref-browser-type="Kennel"]')
      .containsText('Dog Kennel', 'a type shows its display name')
      .containsText('Kennel', 'and its export name where they differ');

    await click('[data-test-code-ref-browser-type="Pet"]');
    assert.dom(DIALOG).doesNotHaveAttribute('open', 'picking closes it');
    await validated('../pet/Pet');
    assert
      .dom('[data-test-boxel-input-validation-state="valid"]')
      .exists('the picked type is valid');
    let rule = getService('store').peek(
      `${testRealmURL}rules/rule`,
    ) as unknown as {
      target: { module: string; name: string } | undefined;
    };
    assert.deepEqual(
      rule.target,
      { module: `${testRealmURL}pet`, name: 'Pet' },
      'the field stores the module resolved against the card',
    );
  });

  test('a module that exports no type the field takes says so', async function (assert) {
    await openBrowser();
    await click(row('tag.gts'));
    await waitFor('[data-test-code-ref-browser-no-types]');
    assert
      .dom('[data-test-code-ref-browser-no-types]')
      .containsText('exports no card or file types');
  });

  test("clicking a folder's name opens and closes it", async function (assert) {
    await openBrowser();
    assert
      .dom(row('models/animal.gts'))
      .doesNotExist('the folder starts closed');

    await click(`${row('models/')} [data-test-code-ref-browser-entry]`);
    await waitFor(row('models/animal.gts'));
    assert
      .dom(row('models/'))
      .hasAttribute('aria-expanded', 'true', 'a click on its name opens it');

    await click(`${row('models/')} [data-test-code-ref-browser-entry]`);
    assert
      .dom(row('models/animal.gts'))
      .doesNotExist('a second click closes it');
  });

  test("a failed read of a module's types can be tried again", async function (assert) {
    let failReads = true;
    let failing = async (request: Request) =>
      failReads && request.url.includes('_module-definitions')
        ? new Response('unavailable', { status: 500 })
        : null;
    let network = getService('network');
    network.virtualNetwork.mount(failing, { prepend: true });
    try {
      await openBrowser();
      await click(row('pet.gts'));
      await waitFor('[data-test-code-ref-browser-exports-failed]');
      assert
        .dom('[data-test-code-ref-browser-retry]')
        .exists('a failed read offers Try again');

      failReads = false;
      await click('[data-test-code-ref-browser-retry]');
      await waitFor('[data-test-code-ref-browser-types]');
      assert
        .dom('[data-test-code-ref-browser-type="Pet"]')
        .exists('Try again reads the module again');
    } finally {
      network.virtualNetwork.unmount(failing);
    }
  });

  test('picking a suggested type fills the field', async function (assert) {
    await openBrowser();
    await click('[data-test-code-ref-browser-suggested-type="CardDef"]');
    await validated('@cardstack/base/card-api/CardDef');
    assert
      .dom('[data-test-boxel-input-validation-state="valid"]')
      .exists('the suggested type is valid');
  });
});
