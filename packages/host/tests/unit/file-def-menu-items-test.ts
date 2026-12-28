import { getService } from '@universal-ember/test-support';
import { module, test } from 'qunit';

import type { MenuItemOptions } from '@cardstack/boxel-ui/helpers';

import type { Loader } from '@cardstack/runtime-common';

import { setupRenderingTest } from '../helpers/setup';

import type { GetMenuItemParams } from '@cardstack/base/card-api';
import type { FileDef } from '@cardstack/base/file-api';

let getDefaultFileMenuItems: (
  file: FileDef,
  params: GetMenuItemParams,
) => MenuItemOptions[];

class DummyFile {
  constructor(public id?: string) {}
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

module('Unit | FileDef menu items', function (hooks) {
  setupRenderingTest(hooks);

  let loader: Loader;
  hooks.beforeEach(function (this: any) {
    loader = getService('loader-service').loader;
  });
  hooks.beforeEach(async function () {
    let mod: any = await loader.import('@cardstack/base/file-api');
    getDefaultFileMenuItems = mod.getDefaultFileMenuItems;
  });

  test('interact context includes Copy File URL', function (assert: Assert) {
    let file = new DummyFile(
      'https://example.com/realm/file-1.txt',
    ) as unknown as FileDef;
    let items = getDefaultFileMenuItems(file, {
      canEdit: true,
      cardCrudFunctions: {},
      menuContext: 'interact',
      toolContext: {} as any,
    });

    let texts = items.map((i: MenuItemOptions) => i.label);
    assert.ok(texts.includes('Copy File URL'), 'contains Copy File URL');
  });

  test('Copy File URL copies the URL a browser can open', async function (assert: Assert) {
    let id = '@cardstack/base/files/notes.md';
    let file = new DummyFile(id) as unknown as FileDef;
    let items = getDefaultFileMenuItems(file, {
      canEdit: false,
      cardCrudFunctions: {},
      menuContext: 'interact',
      toolContext: {} as any,
    });

    let copied = await copiedBy(
      items.find((i: MenuItemOptions) => i.label === 'Copy File URL'),
    );
    assert.ok(copied?.startsWith('http'), `copied ${copied}`);
    assert.strictEqual(
      copied,
      getService('network').virtualNetwork.keyForIdentifier(id),
    );
  });

  test('interact context mirrors the CardDef action set (Copy as Markdown, Open in Code Mode, Delete)', function (assert: Assert) {
    let file = new DummyFile(
      'https://example.com/realm/file-1.txt',
    ) as unknown as FileDef;
    let items = getDefaultFileMenuItems(file, {
      canEdit: true,
      cardCrudFunctions: {},
      menuContext: 'interact',
      canOpenInCodeMode: true,
      toolContext: {} as any,
    });

    let texts = items.map((i: MenuItemOptions) => i.label);
    assert.ok(texts.includes('Copy as Markdown'), 'contains Copy as Markdown');
    assert.ok(
      texts.includes('Open in Code Mode'),
      'contains Open in Code Mode',
    );
    assert.ok(texts.includes('Delete'), 'contains Delete when canEdit');
    let deleteItem = items.find((i: MenuItemOptions) => i.label === 'Delete');
    assert.true(
      Boolean(deleteItem?.dangerous),
      'Delete is marked as a dangerous action',
    );
  });

  test('interact context omits Delete when canEdit is false', function (assert: Assert) {
    let file = new DummyFile(
      'https://example.com/realm/file-2.txt',
    ) as unknown as FileDef;
    let items = getDefaultFileMenuItems(file, {
      canEdit: false,
      cardCrudFunctions: {},
      menuContext: 'interact',
      canOpenInCodeMode: true,
      toolContext: {} as any,
    });

    let texts = items.map((i: MenuItemOptions) => i.label);
    assert.notOk(
      texts.includes('Delete'),
      'Delete is hidden for read-only contexts',
    );
    // Copy as Markdown and Open in Code Mode are not edit operations, so
    // they remain available even without write permission.
    assert.ok(
      texts.includes('Copy as Markdown'),
      'Copy as Markdown is available read-only',
    );
    assert.ok(
      texts.includes('Open in Code Mode'),
      'Open in Code Mode is available read-only',
    );
  });

  test('interact context omits Open in Code Mode when code mode cannot open the file', function (assert: Assert) {
    let file = new DummyFile(
      'https://example.com/realm/file-7.txt',
    ) as unknown as FileDef;
    let labelsWith = (canOpenInCodeMode: boolean) =>
      getDefaultFileMenuItems(file, {
        canEdit: false,
        cardCrudFunctions: {},
        menuContext: 'interact',
        toolContext: {} as any,
        canOpenInCodeMode,
      }).map((i: MenuItemOptions) => i.label);

    assert.deepEqual(labelsWith(true), [
      'Copy File URL',
      'Copy as Markdown',
      'Open in Code Mode',
    ]);
    assert.deepEqual(labelsWith(false), ['Copy File URL', 'Copy as Markdown']);
  });

  test('code-mode-preview includes Copy File URL and Open in Interact Mode', function (assert: Assert) {
    let file = new DummyFile(
      'https://example.com/realm/file-3.txt',
    ) as unknown as FileDef;
    let items = getDefaultFileMenuItems(file, {
      canEdit: true,
      cardCrudFunctions: {},
      menuContext: 'code-mode-preview',
      toolContext: {} as any,
      format: 'isolated',
    });

    let texts = items.map((i: MenuItemOptions) => i.label);
    assert.ok(texts.includes('Copy File URL'), 'contains Copy File URL');
    assert.ok(
      texts.includes('Open in Interact Mode'),
      'contains Open in Interact Mode',
    );
  });

  test('ai-assistant context with edit permission includes Copy to Workspace', function (assert: Assert) {
    let file = new DummyFile(
      'https://example.com/realm/file-5.txt',
    ) as unknown as FileDef;
    let items = getDefaultFileMenuItems(file, {
      canEdit: true,
      cardCrudFunctions: {},
      menuContext: 'ai-assistant',
      toolContext: {} as any,
      menuContextParams: {
        canEditActiveRealm: true,
        activeRealmURL: 'https://example.com/my-realm/',
      },
    });

    let texts = items.map((i: MenuItemOptions) => i.label);
    assert.ok(
      texts.includes('Copy to Workspace'),
      'contains Copy to Workspace',
    );
  });

  test('ai-assistant context without edit permission does not include Copy to Workspace', function (assert: Assert) {
    let file = new DummyFile(
      'https://example.com/realm/file-6.txt',
    ) as unknown as FileDef;
    let items = getDefaultFileMenuItems(file, {
      canEdit: false,
      cardCrudFunctions: {},
      menuContext: 'ai-assistant',
      toolContext: {} as any,
      menuContextParams: {
        canEditActiveRealm: false,
        activeRealmURL: 'https://example.com/my-realm/',
      },
    });

    let texts = items.map((i: MenuItemOptions) => i.label);
    assert.notOk(
      texts.includes('Copy to Workspace'),
      'does not contain Copy to Workspace',
    );
  });

  test('code-mode-playground omits Open in Code Mode', function (assert: Assert) {
    let file = new DummyFile(
      'https://example.com/realm/file-4.txt',
    ) as unknown as FileDef;
    let items = getDefaultFileMenuItems(file, {
      canEdit: true,
      cardCrudFunctions: {},
      menuContext: 'code-mode-playground',
      toolContext: {} as any,
      format: 'isolated',
    });

    let texts = items.map((i: MenuItemOptions) => i.label);
    assert.ok(texts.includes('Copy File URL'), 'contains Copy File URL');
    assert.ok(
      texts.includes('Open in Interact Mode'),
      'contains Open in Interact Mode',
    );
    assert.notOk(
      texts.includes('Open in Code Mode'),
      'does not contain Open in Code Mode',
    );
  });
});
