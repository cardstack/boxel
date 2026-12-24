import { getService } from '@universal-ember/test-support';
import { module, test } from 'qunit';

import type { MenuItemOptions } from '@cardstack/boxel-ui/helpers';

import {
  meta,
  realmURL,
  testRealmURL,
  type Loader,
} from '@cardstack/runtime-common';

import { setupRenderingTest } from '../helpers/setup';

import type { CardDef, GetMenuItemParams } from '@cardstack/base/card-api';

let getDefaultCardMenuItems: (
  card: CardDef,
  params: GetMenuItemParams,
) => MenuItemOptions[];

class DummyCard {
  constructor(
    public id?: string,
    public title?: string,
  ) {}
}

class DummyCardWithCustomTemplates extends DummyCard {
  static hasCustomEditTemplate = true;
  static hasCustomIsolatedTemplate = true;
}

async function copiedBy(item: MenuItemOptions | undefined) {
  let original = navigator.clipboard.writeText;
  let copied: string | undefined;
  navigator.clipboard.writeText = async (text: string) => {
    copied = text;
  };
  try {
    await item?.action?.();
  } finally {
    navigator.clipboard.writeText = original;
  }
  return copied;
}

module('Unit | CardDef menu items', function (hooks) {
  setupRenderingTest(hooks);

  let loader: Loader;
  hooks.beforeEach(function (this: any) {
    loader = getService('loader-service').loader;
  });
  hooks.beforeEach(async function () {
    let mod: any = await loader.import('@cardstack/base/menu-items');
    getDefaultCardMenuItems = mod.getDefaultCardMenuItems;
  });

  test('interact context includes Copy Card URL and (when editable) New Card of This Type and Delete', function (assert: Assert) {
    let card = new DummyCard(
      'https://example.com/realm/card-1',
      'One',
    ) as unknown as CardDef;
    let items = getDefaultCardMenuItems(card, {
      canEdit: true,
      cardCrudFunctions: {},
      menuContext: 'interact',
      toolContext: {} as any,
    });

    let texts = items.map((i: MenuItemOptions) => i.label);
    assert.ok(texts.includes('Copy Card URL'), 'contains Copy Card URL');
    assert.ok(texts.includes('Copy as Markdown'), 'contains Copy as Markdown');
    assert.ok(
      texts.includes('New Card of This Type'),
      'contains New Card of This Type',
    );
    assert.ok(texts.includes('Delete'), 'contains Delete');
  });

  test('interact context offers Delete by canDelete where it is given, apart from editing', function (assert: Assert) {
    let card = new DummyCard(
      'https://example.com/realm/card-1',
      'One',
    ) as unknown as CardDef;
    let labels = (canEdit: boolean, canDelete: boolean) =>
      getDefaultCardMenuItems(card, {
        canEdit,
        canDelete,
        cardCrudFunctions: {},
        menuContext: 'interact',
        toolContext: {} as any,
      }).map((i: MenuItemOptions) => i.label);

    let deleteOnly = labels(false, true);
    assert.ok(
      deleteOnly.includes('Delete'),
      'Delete, for a user who may delete',
    );
    assert.notOk(
      deleteOnly.includes('New Card of This Type'),
      'no New Card of This Type, for a user who may not edit',
    );

    let editOnly = labels(true, false);
    assert.notOk(
      editOnly.includes('Delete'),
      'no Delete, for a user who may edit but not delete',
    );
    assert.ok(
      editOnly.includes('New Card of This Type'),
      'New Card of This Type, for a user who may edit',
    );
  });

  test('Copy Card URL copies the URL a browser can open', async function (assert: Assert) {
    let id = '@cardstack/base/Person/1';
    let card = new DummyCard(id, 'One') as unknown as CardDef;
    let items = getDefaultCardMenuItems(card, {
      canEdit: false,
      cardCrudFunctions: {},
      menuContext: 'interact',
      toolContext: {} as any,
    });

    let copied = await copiedBy(
      items.find((i: MenuItemOptions) => i.label === 'Copy Card URL'),
    );
    assert.ok(copied?.startsWith('http'), `copied ${copied}`);
    assert.strictEqual(
      copied,
      getService('network').virtualNetwork.keyForIdentifier(id),
    );
  });

  test('interact edit format includes unchecked "Toggle Standard View" for card with custom template', function (assert: Assert) {
    let card = new DummyCardWithCustomTemplates(
      'https://example.com/realm/card-5',
      'Five',
    ) as unknown as CardDef;
    let items = getDefaultCardMenuItems(card, {
      canEdit: true,
      cardCrudFunctions: {},
      menuContext: 'interact',
      toolContext: {} as any,
      format: 'edit',
    });

    let item = items.find(
      (i: MenuItemOptions) => i.label === 'Toggle Standard View',
    );
    assert.ok(item, 'contains Toggle Standard View');
    assert.notOk(
      item?.checked,
      'Standard View is unchecked (custom template active)',
    );
  });

  test('interact edit format omits toggle for card without custom template', function (assert: Assert) {
    let card = new DummyCard(
      'https://example.com/realm/card-6b',
      'SixB',
    ) as unknown as CardDef;
    let items = getDefaultCardMenuItems(card, {
      canEdit: true,
      cardCrudFunctions: {},
      menuContext: 'interact',
      toolContext: {} as any,
      format: 'edit',
    });

    let texts = items.map((i: MenuItemOptions) => i.label);
    assert.notOk(
      texts.includes('Toggle Standard View'),
      'does not include Standard View when no custom edit template',
    );
  });

  test('interact edit format omits toggle when not editable', function (assert: Assert) {
    let card = new DummyCardWithCustomTemplates(
      'https://example.com/realm/card-7',
      'Seven',
    ) as unknown as CardDef;
    let items = getDefaultCardMenuItems(card, {
      canEdit: false,
      cardCrudFunctions: {},
      menuContext: 'interact',
      toolContext: {} as any,
      format: 'edit',
    });

    let texts = items.map((i: MenuItemOptions) => i.label);
    assert.notOk(
      texts.includes('Toggle Standard View'),
      'does not include Standard View when canEdit is false',
    );
  });

  test('interact isolated format includes unchecked "Toggle Standard View" for card with custom template', function (assert: Assert) {
    let card = new DummyCardWithCustomTemplates(
      'https://example.com/realm/card-8',
      'Eight',
    ) as unknown as CardDef;
    let items = getDefaultCardMenuItems(card, {
      canEdit: true,
      cardCrudFunctions: {},
      menuContext: 'interact',
      toolContext: {} as any,
      format: 'isolated',
    });

    let item = items.find(
      (i: MenuItemOptions) => i.label === 'Toggle Standard View',
    );
    assert.ok(item, 'contains Toggle Standard View');
    assert.notOk(
      item?.checked,
      'Standard View is unchecked (custom template active)',
    );
  });

  test('interact isolated format shows "Toggle Standard View" as checked when already in standard view', function (assert: Assert) {
    let card = new DummyCardWithCustomTemplates(
      'https://example.com/realm/card-8b',
      'EightB',
    ) as unknown as CardDef;
    let items = getDefaultCardMenuItems(card, {
      canEdit: true,
      cardCrudFunctions: {},
      menuContext: 'interact',
      toolContext: {} as any,
      format: 'isolated',
      useBaseTemplate: true,
    });

    let item = items.find(
      (i: MenuItemOptions) => i.label === 'Toggle Standard View',
    );
    assert.ok(item, 'contains Toggle Standard View');
    assert.ok(
      item?.checked,
      'Standard View is checked (standard template active)',
    );
  });

  test('interact isolated format omits isolated toggle for card without custom template', function (assert: Assert) {
    let card = new DummyCard(
      'https://example.com/realm/card-9b',
      'NineB',
    ) as unknown as CardDef;
    let items = getDefaultCardMenuItems(card, {
      canEdit: true,
      cardCrudFunctions: {},
      menuContext: 'interact',
      toolContext: {} as any,
      format: 'isolated',
    });

    let texts = items.map((i: MenuItemOptions) => i.label);
    assert.notOk(
      texts.includes('Toggle Standard View'),
      'does not include Standard View when no custom isolated template',
    );
  });

  test('ai-assistant context contains Copy to Workspace when editable', function (assert: Assert) {
    let card = new DummyCard(
      'https://example.com/realm/card-2',
      'Two',
    ) as unknown as CardDef;
    let items = getDefaultCardMenuItems(card, {
      canEdit: false,
      cardCrudFunctions: {},
      menuContext: 'ai-assistant',
      menuContextParams: {
        canEditActiveRealm: true,
        activeRealmURL: testRealmURL,
      },
      toolContext: {} as any,
    });

    let texts = items.map((i: MenuItemOptions) => i.label);
    assert.ok(
      texts.includes('Copy to Workspace'),
      'contains Copy to Workspace',
    );
  });

  test('ai-assistant context omits Copy to Workspace when not editable', function (assert: Assert) {
    let card = new DummyCard(
      'https://example.com/realm/card-2',
      'Two',
    ) as unknown as CardDef;
    let items = getDefaultCardMenuItems(card, {
      canEdit: false,
      cardCrudFunctions: {},
      menuContext: 'ai-assistant',
      menuContextParams: {
        canEditActiveRealm: false,
        activeRealmURL: testRealmURL,
      },
      toolContext: {} as any,
    });

    let texts = items.map((i: MenuItemOptions) => i.label);
    assert.notOk(
      texts.includes('Copy to Workspace'),
      'does not include Copy to Workspace',
    );
  });

  test('code-mode-playground includes sample-data tagged items and Open Card Instance', function (assert: Assert) {
    let card = new DummyCard(
      'https://example.com/realm/card-3',
      'Three',
    ) as unknown as CardDef;
    let items = getDefaultCardMenuItems(card, {
      canEdit: true,
      cardCrudFunctions: {},
      menuContext: 'code-mode-playground',
      toolContext: {} as any,
      format: 'isolated',
      canOpenInCodeMode: true,
    });

    let hasCreateListing = items.some((i: MenuItemOptions) =>
      i.label.includes('Create Listing'),
    );
    let hasSampleDataTagged = items.some((i: MenuItemOptions) =>
      (i.tags || []).includes('playground-sample-data'),
    );
    let hasOpenCardInstance = items.some(
      (i: MenuItemOptions) => i.label === 'Open Card Instance',
    );

    assert.ok(hasCreateListing, 'contains Create Listing');
    assert.ok(
      hasSampleDataTagged,
      'contains items tagged playground-sample-data',
    );
    assert.ok(hasOpenCardInstance, 'contains Open Card Instance');
  });

  test('code-mode-playground omits Open Card Instance when code mode cannot open the card', function (assert: Assert) {
    let card = new DummyCard(
      'https://example.com/realm/card-3',
      'Three',
    ) as unknown as CardDef;
    let items = getDefaultCardMenuItems(card, {
      canEdit: true,
      cardCrudFunctions: {},
      menuContext: 'code-mode-playground',
      toolContext: {} as any,
      format: 'isolated',
      canOpenInCodeMode: false,
    });

    assert.notOk(
      items.some((i: MenuItemOptions) => i.label === 'Open Card Instance'),
      'does not contain Open Card Instance',
    );
  });

  test('code-mode-playground omits Create Listing for index card', function (assert: Assert) {
    let card = new DummyCard(
      `${testRealmURL}index`,
      'Workspace Index',
    ) as unknown as CardDef;
    (card as unknown as Record<symbol, URL>)[realmURL] = new URL(testRealmURL);

    let items = getDefaultCardMenuItems(card, {
      canEdit: true,
      cardCrudFunctions: {},
      menuContext: 'code-mode-playground',
      toolContext: {} as any,
      format: 'isolated',
    });

    let hasCreateListing = items.some(
      (i: MenuItemOptions) => i.label === 'Create Listing',
    );
    assert.notOk(hasCreateListing, 'does not contain Create Listing');
  });

  test('interact context omits Delete for the index card of a realm registered under a prefix', function (assert: Assert) {
    let virtualNetwork = getService('network').virtualNetwork;
    virtualNetwork.addRealmMapping('@test/cards/', testRealmURL);
    try {
      let indexCard = new DummyCard(
        '@test/cards/index',
        'Workspace Index',
      ) as unknown as CardDef;
      (indexCard as unknown as Record<symbol, URL>)[realmURL] = new URL(
        testRealmURL,
      );
      let otherCard = new DummyCard(
        '@test/cards/card-1',
        'One',
      ) as unknown as CardDef;
      (otherCard as unknown as Record<symbol, URL>)[realmURL] = new URL(
        testRealmURL,
      );
      let params: GetMenuItemParams = {
        canEdit: true,
        cardCrudFunctions: {},
        menuContext: 'interact',
        toolContext: {} as any,
      };

      let indexLabels = getDefaultCardMenuItems(indexCard, params).map(
        (i: MenuItemOptions) => i.label,
      );
      assert.notOk(
        indexLabels.includes('Delete'),
        'the index card cannot be deleted',
      );
      let otherLabels = getDefaultCardMenuItems(otherCard, params).map(
        (i: MenuItemOptions) => i.label,
      );
      assert.ok(otherLabels.includes('Delete'), 'another card can be deleted');
    } finally {
      virtualNetwork.removeRealmMapping('@test/cards/');
    }
  });

  test('code-mode-preview includes Copy Card URL and Open in Interact Mode', function (assert: Assert) {
    let card = new DummyCard(
      'https://example.com/realm/card-4',
      'Four',
    ) as unknown as CardDef;
    let items = getDefaultCardMenuItems(card, {
      canEdit: true,
      cardCrudFunctions: {},
      menuContext: 'code-mode-preview',
      toolContext: {} as any,
      format: 'isolated',
    });

    let texts = items.map((i: MenuItemOptions) => i.label);
    assert.ok(texts.includes('Copy Card URL'), 'contains Copy Card URL');
    assert.ok(
      texts.includes('Open in Interact Mode'),
      'contains Open in Interact Mode',
    );
  });

  test('code-mode-playground offers the definition only when the host says code mode can open it', function (assert: Assert) {
    let card = new DummyCard(
      'https://example.com/realm/SpecialAuthor/card-6',
      'Six',
    ) as unknown as CardDef;
    (card as any)[meta] = {
      adoptsFrom: { module: '../special-author', name: 'SpecialAuthor' },
    };
    let labelsWith = (canOpenDefinitionInCodeMode: boolean) =>
      getDefaultCardMenuItems(card, {
        canEdit: true,
        cardCrudFunctions: {},
        menuContext: 'code-mode-playground',
        toolContext: {} as any,
        format: 'isolated',
        canOpenInCodeMode: true,
        canOpenDefinitionInCodeMode,
      }).map((i: MenuItemOptions) => i.label);

    assert.true(labelsWith(true).includes('Open Card Definition'));
    assert.false(labelsWith(false).includes('Open Card Definition'));
    assert.true(
      labelsWith(false).includes('Open Card Instance'),
      'the instance JSON is offered either way',
    );
  });

  test('code-mode-preview offers Open Card Definition for the definition module only when code mode can open it', function (assert: Assert) {
    let card = new DummyCard(
      'https://example.com/realm/Author/card-5',
      'Five',
    ) as unknown as CardDef;
    (card as any)[meta] = {
      adoptsFrom: { module: '../author', name: 'Author' },
    };
    let labelsWith = (canOpenInCodeMode: boolean) =>
      getDefaultCardMenuItems(card, {
        canEdit: true,
        cardCrudFunctions: {},
        menuContext: 'code-mode-preview',
        toolContext: {} as any,
        format: 'isolated',
        canOpenInCodeMode,
      }).map((i: MenuItemOptions) => i.label);

    assert.ok(
      labelsWith(true).includes('Open Card Definition'),
      'contains Open Card Definition',
    );
    assert.notOk(
      labelsWith(false).includes('Open Card Definition'),
      'does not contain Open Card Definition',
    );
  });
});
