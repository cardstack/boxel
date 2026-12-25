import {
  currentURL,
  click,
  fillIn,
  focus,
  settled,
  triggerEvent,
  triggerKeyEvent,
  waitFor,
  waitUntil,
} from '@ember/test-helpers';

import { getService } from '@universal-ember/test-support';
import window from 'ember-window-mock';
import { module, test } from 'qunit';

import { baseRRI } from '@cardstack/runtime-common';

import type FileUploadService from '@cardstack/host/services/file-upload';

import {
  FileChooserLastRealm,
  clearLocalStorage,
} from '@cardstack/host/utils/local-storage-keys';

import { testRealmURL, visitOperatorMode } from '../helpers';

import { setupInteractSubmodeTests } from '../helpers/interact-submode-setup';
import { getTestRealmRegistry } from '../helpers/test-realm-registry';

module('Acceptance | file chooser tests', function (hooks) {
  setupInteractSubmodeTests(hooks, {
    setRealm() {},
  });

  test('clicking a linked file opens it as a new isolated stack item', async function (assert) {
    let fileId = `${testRealmURL}FileLinkCard/notes.txt`;
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}FileLinkCard/with-file`,
            format: 'isolated',
          },
        ],
      ],
    });

    assert
      .dom(
        `[data-test-stack-card="${testRealmURL}FileLinkCard/with-file"] [data-test-card="${fileId}"]`,
      )
      .exists('linked file is rendered in the card');

    await click(
      `[data-test-stack-card="${testRealmURL}FileLinkCard/with-file"] [data-test-card="${fileId}"]`,
    );

    assert.operatorModeParametersMatch(currentURL(), {
      stacks: [
        [
          {
            id: `${testRealmURL}FileLinkCard/with-file`,
            format: 'isolated',
          },
          {
            id: fileId,
            format: 'isolated',
            type: 'file',
          },
        ],
      ],
    });
  });

  test('can link a file via the chooser', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}FileLinkCard/empty`,
            format: 'isolated',
          },
        ],
      ],
    });

    await click(`[data-test-operator-mode-stack="0"] [data-test-edit-button]`);

    assert
      .dom('[data-test-links-to-editor="attachment"] [data-test-add-new]')
      .exists('add button is shown for empty FileDef field');

    await click(
      '[data-test-links-to-editor="attachment"] [data-test-add-new="attachment"]',
    );

    assert
      .dom('[data-test-choose-file-modal]')
      .exists('file chooser modal is open');

    assert
      .dom('[data-test-file="README.txt"]')
      .exists('file tree loaded README.txt');

    await click('[data-test-file="README.txt"]');
    await click('[data-test-choose-file-modal-add-button]');

    assert
      .dom('[data-test-choose-file-modal]')
      .doesNotExist('file chooser modal is closed');

    assert
      .dom(
        '[data-test-links-to-editor="attachment"] [data-test-card="http://test-realm/test/README.txt"]',
      )
      .exists('attachment field now shows the linked file');
    await click(`[data-test-operator-mode-stack="0"] [data-test-edit-button]`);
    assert
      .dom('[data-test-file-link-attachment]')
      .exists('the linked file is rendered in the card');
  });

  test('a single file that fails to load keeps the chooser open and names it', async function (assert) {
    await visitOperatorMode({
      stacks: [[{ id: `${testRealmURL}FileLinkCard/empty`, format: 'edit' }]],
    });
    await click(
      '[data-test-links-to-editor="attachment"] [data-test-add-new="attachment"]',
    );
    await click('[data-test-file="README.txt"]');
    // Deleted after it was chosen, so Add can't load it.
    await getTestRealmRegistry().get(testRealmURL)!.realm.delete('README.txt');
    await click('[data-test-choose-file-modal-add-button]');

    assert
      .dom('[data-test-choose-file-modal]')
      .exists('the chooser stays open so another file can be chosen');
    assert
      .dom('[data-test-choose-file-modal-pick-error]')
      .hasText(
        "Couldn't load README.txt, so it was removed from the selection.",
      );

    await click('[data-test-file="test-image.png"]');
    assert
      .dom('[data-test-choose-file-modal-pick-error]')
      .doesNotExist('choosing another file clears the message');
    await click('[data-test-choose-file-modal-add-button]');

    assert.dom('[data-test-choose-file-modal]').doesNotExist();
    assert
      .dom(
        `[data-test-links-to-editor="attachment"] [data-test-card="${testRealmURL}test-image.png"]`,
      )
      .exists('the file chosen next is linked');
  });

  test('file chooser filters by type when field is ImageDef', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}ImageLinkCard/empty`,
            format: 'edit',
          },
        ],
      ],
    });

    assert
      .dom('[data-test-links-to-editor="photo"] [data-test-add-new]')
      .exists('add button rendered for ImageDef field');

    await click(
      '[data-test-links-to-editor="photo"] [data-test-add-new="photo"]',
    );

    assert
      .dom('[data-test-choose-file-modal]')
      .exists('file chooser modal is open');

    assert
      .dom('[data-test-choose-file-modal] [data-test-boxel-header-title]')
      .hasText('Choose Image', 'modal title reflects the file type');

    assert
      .dom('[data-test-file="test-image.png"]')
      .exists('image file is shown in the file chooser');

    assert
      .dom('[data-test-file="README.txt"]')
      .doesNotExist('non-image file is not shown in the file chooser');

    await click('[data-test-file="test-image.png"]');
    await click('[data-test-choose-file-modal-add-button]');

    assert
      .dom('[data-test-choose-file-modal]')
      .doesNotExist('file chooser modal is closed');

    assert
      .dom(
        '[data-test-links-to-editor="photo"] [data-test-card="http://test-realm/test/test-image.png"]',
      )
      .exists('photo field now shows the linked image');
  });

  test('file chooser shows all files when field is FileDef', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}FileLinkCard/empty`,
            format: 'edit',
          },
        ],
      ],
    });

    assert
      .dom('[data-test-links-to-editor="attachment"] [data-test-add-new]')
      .exists('add button rendered for FileDef field');

    await click(
      '[data-test-links-to-editor="attachment"] [data-test-add-new="attachment"]',
    );

    assert
      .dom('[data-test-choose-file-modal]')
      .exists('file chooser modal is open');

    assert
      .dom('[data-test-choose-file-modal] [data-test-boxel-header-title]')
      .hasText('Choose File', 'modal title shows generic file type');

    assert
      .dom('[data-test-file="README.txt"]')
      .exists('text file is shown in the file chooser');
    assert
      .dom('[data-test-file="test-image.png"]')
      .exists('image file is also shown in the file chooser');

    await click('[data-test-choose-file-modal-cancel-button]');
  });

  test('can upload a file via the file chooser', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}FileLinkCard/empty`,
            format: 'isolated',
          },
        ],
      ],
    });

    await click(`[data-test-operator-mode-stack="0"] [data-test-edit-button]`);

    assert
      .dom('[data-test-links-to-editor="attachment"] [data-test-add-new]')
      .exists('add button rendered for FileDef field');

    await click(
      '[data-test-links-to-editor="attachment"] [data-test-add-new="attachment"]',
    );

    assert
      .dom('[data-test-choose-file-modal]')
      .exists('file chooser modal is open');

    assert
      .dom('[data-test-choose-file-modal-upload-button]')
      .exists('upload button is shown in the file chooser');

    await click('[data-test-choose-file-modal-upload-button]');

    let fileUpload = getService('file-upload') as FileUploadService;
    await waitUntil(() => fileUpload.activeUploads.length > 0, {
      timeout: 2000,
      timeoutMessage: 'upload task was not created',
    });

    let task = fileUpload.activeUploads[0];
    assert.strictEqual(
      task.state,
      'picking',
      'task is in picking state waiting for file',
    );

    task.__provideFileForTesting(
      new File(['hello upload'], 'uploaded.txt', { type: 'text/plain' }),
    );

    await waitUntil(
      () => !document.querySelector('[data-test-choose-file-modal]'),
      {
        timeout: 10000,
        timeoutMessage: 'file chooser modal did not close after upload',
      },
    );

    assert
      .dom(
        '[data-test-links-to-editor="attachment"] [data-test-card="http://test-realm/test/uploaded.txt"]',
      )
      .exists('attachment field now shows the uploaded file');
  });

  test('a file name carrying URL syntax keeps its extension when uploaded', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}FileLinkCard/empty`,
            format: 'isolated',
          },
        ],
      ],
    });

    await click(`[data-test-operator-mode-stack="0"] [data-test-edit-button]`);
    await click(
      '[data-test-links-to-editor="attachment"] [data-test-add-new="attachment"]',
    );
    await click('[data-test-choose-file-modal-upload-button]');

    let fileUpload = getService('file-upload') as FileUploadService;
    await waitUntil(() => fileUpload.activeUploads.length > 0, {
      timeout: 2000,
      timeoutMessage: 'upload task was not created',
    });

    // A "#" would otherwise open a URL fragment and take the rest of the name
    // with it, writing this file as "notes" — extensionless, and so typed as
    // application/octet-stream by every layer that reads it back.
    let task = fileUpload.activeUploads[0];
    task.__provideFileForTesting(
      new File(['hello upload'], 'notes#3.txt', { type: 'text/plain' }),
    );

    await waitUntil(
      () => !document.querySelector('[data-test-choose-file-modal]'),
      {
        timeout: 10000,
        timeoutMessage: 'file chooser modal did not close after upload',
      },
    );

    assert
      .dom(
        '[data-test-links-to-editor="attachment"] [data-test-card="http://test-realm/test/notes-3.txt"]',
      )
      .exists('the file is stored under a name that kept its extension');
  });

  test('can drag and drop a file into chooser modal and see workspace feedback', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}FileLinkCard/empty`,
            format: 'isolated',
          },
        ],
      ],
    });

    await click(`[data-test-operator-mode-stack="0"] [data-test-edit-button]`);
    await click(
      '[data-test-links-to-editor="attachment"] [data-test-add-new="attachment"]',
    );

    assert
      .dom('[data-test-choose-file-modal]')
      .exists('file chooser modal is open');

    let droppedFile = new File(['hello drag upload'], 'dropped.txt', {
      type: 'text/plain',
    });

    await triggerEvent('[data-test-choose-file-modal]', 'dragenter', {
      dataTransfer: {
        types: ['Files'],
        files: [droppedFile],
      },
    });

    assert
      .dom('[data-test-choose-file-modal]')
      .hasAttribute('data-drop-zone-active');
    let dropZoneLabel = document
      .querySelector('[data-test-choose-file-modal]')
      ?.getAttribute('data-drop-zone-label');
    assert.ok(dropZoneLabel, 'drop zone label is exposed on modal');
    assert.true(
      dropZoneLabel!.startsWith('Drop file to upload to '),
      'drop zone label announces upload target',
    );

    await triggerEvent('[data-test-choose-file-modal]', 'drop', {
      dataTransfer: {
        types: ['Files'],
        files: [droppedFile],
      },
    });

    await waitUntil(
      () => !document.querySelector('[data-test-choose-file-modal]'),
      {
        timeout: 10000,
        timeoutMessage: 'file chooser modal did not close after drop upload',
      },
    );

    assert
      .dom(
        '[data-test-links-to-editor="attachment"] [data-test-card="http://test-realm/test/dropped.txt"]',
      )
      .exists('attachment field now shows the dropped file');
  });

  test('uploading a file without an extension shows an error', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}FileLinkCard/empty`,
            format: 'isolated',
          },
        ],
      ],
    });

    await click(`[data-test-operator-mode-stack="0"] [data-test-edit-button]`);

    await click(
      '[data-test-links-to-editor="attachment"] [data-test-add-new="attachment"]',
    );

    assert
      .dom('[data-test-choose-file-modal]')
      .exists('file chooser modal is open');

    await click('[data-test-choose-file-modal-upload-button]');

    let fileUpload = getService('file-upload') as FileUploadService;
    await waitUntil(() => fileUpload.activeUploads.length > 0, {
      timeout: 2000,
      timeoutMessage: 'upload task was not created',
    });

    let task = fileUpload.activeUploads[0];
    task.__provideFileForTesting(
      new File(['no extension'], 'Makefile', {
        type: 'application/octet-stream',
      }),
    );

    await waitUntil(
      () =>
        document.querySelector('[data-test-choose-file-modal-upload-error]') !==
        null,
      {
        timeout: 10000,
        timeoutMessage: 'upload error was not displayed',
      },
    );

    assert
      .dom('[data-test-choose-file-modal-upload-error]')
      .includesText(
        'has no extension',
        'error message mentions missing extension',
      );

    assert
      .dom('[data-test-choose-file-modal]')
      .exists('modal remains open after upload error');

    await click('[data-test-choose-file-modal-cancel-button]');
  });

  test('cancelling file upload does not close the modal', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}FileLinkCard/empty`,
            format: 'isolated',
          },
        ],
      ],
    });

    await click(`[data-test-operator-mode-stack="0"] [data-test-edit-button]`);

    assert
      .dom('[data-test-links-to-editor="attachment"] [data-test-add-new]')
      .exists('add button rendered for FileDef field');

    await click(
      '[data-test-links-to-editor="attachment"] [data-test-add-new="attachment"]',
    );

    assert
      .dom('[data-test-choose-file-modal]')
      .exists('file chooser modal is open');

    await click('[data-test-choose-file-modal-upload-button]');

    let fileUpload = getService('file-upload') as FileUploadService;
    await waitUntil(() => fileUpload.activeUploads.length > 0, {
      timeout: 2000,
      timeoutMessage: 'upload task was not created',
    });

    let task = fileUpload.activeUploads[0];

    // Simulate cancelling the native file picker
    task.__provideFileForTesting(null);

    await settled();

    assert
      .dom('[data-test-choose-file-modal]')
      .exists('modal remains open after cancelling file pick');

    await click('[data-test-choose-file-modal-cancel-button]');
  });
});

module('Acceptance | file chooser keyboard tests', function (hooks) {
  setupInteractSubmodeTests(hooks, {
    setRealm() {},
  });

  async function moveCursorToDirectory(path: string) {
    for (let i = 0; i < 40; i++) {
      if (document.querySelector(`[data-test-directory="${path}"].cursor`)) {
        break;
      }
      await triggerKeyEvent(
        '[data-test-file-tree-nav]',
        'keydown',
        'ArrowDown',
      );
    }
  }

  test('file list area is focused when the modal opens', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}FileLinkCard/empty`,
            format: 'edit',
          },
        ],
      ],
    });

    await click(
      '[data-test-links-to-editor="attachment"] [data-test-add-new="attachment"]',
    );

    assert
      .dom('[data-test-choose-file-modal]')
      .exists('file chooser modal is open');

    assert.strictEqual(
      document.activeElement,
      document.querySelector('[data-test-file-tree-nav]'),
      'file tree nav has focus on modal open',
    );

    await click('[data-test-choose-file-modal-cancel-button]');
  });

  test('file list area is focused when the modal reopens', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}FileLinkCard/empty`,
            format: 'edit',
          },
        ],
      ],
    });

    await click(
      '[data-test-links-to-editor="attachment"] [data-test-add-new="attachment"]',
    );

    await waitUntil(
      () =>
        document.activeElement ===
        document.querySelector('[data-test-file-tree-nav]'),
      {
        timeout: 5000,
        timeoutMessage: 'file tree nav was not focused on first open',
      },
    );

    await click('[data-test-choose-file-modal-cancel-button]');

    await click(
      '[data-test-links-to-editor="attachment"] [data-test-add-new="attachment"]',
    );

    await waitUntil(
      () =>
        document.activeElement ===
        document.querySelector('[data-test-file-tree-nav]'),
      {
        timeout: 5000,
        timeoutMessage: 'file tree nav was not focused on reopen',
      },
    );

    assert.strictEqual(
      document.activeElement,
      document.querySelector('[data-test-file-tree-nav]'),
      'file tree nav has focus on modal reopen',
    );

    await click('[data-test-choose-file-modal-cancel-button]');
  });

  test('individual file buttons are not in the tab order', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}FileLinkCard/empty`,
            format: 'edit',
          },
        ],
      ],
    });

    await click(
      '[data-test-links-to-editor="attachment"] [data-test-add-new="attachment"]',
    );

    await waitFor('[data-test-file="README.txt"]', {
      timeout: 5000,
      timeoutMessage: 'file tree did not load',
    });

    assert
      .dom('[data-test-file="README.txt"]')
      .hasAttribute('tabindex', '-1', 'file buttons have tabindex=-1');

    assert
      .dom('[data-test-directory="FileLinkCard/"]')
      .hasAttribute('tabindex', '-1', 'directory buttons have tabindex=-1');

    await click('[data-test-choose-file-modal-cancel-button]');
  });

  test('typing in the file list moves the cursor to the first matching file', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}FileLinkCard/empty`,
            format: 'edit',
          },
        ],
      ],
    });

    await click(
      '[data-test-links-to-editor="attachment"] [data-test-add-new="attachment"]',
    );

    await waitFor('[data-test-file="README.txt"]', {
      timeout: 5000,
      timeoutMessage: 'file tree did not load',
    });

    await focus('[data-test-file-tree-nav]');
    await triggerEvent('[data-test-file-tree-nav]', 'keydown', { key: 'r' });

    assert
      .dom('[data-test-file="README.txt"]')
      .hasClass('cursor', 'README.txt gets the cursor');

    assert
      .dom('[data-test-file="test-image.png"]')
      .doesNotHaveClass('cursor', 'test-image.png does not get the cursor');

    await click('[data-test-choose-file-modal-cancel-button]');
  });

  test('type-ahead cursor updates as more characters are typed', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}FileLinkCard/empty`,
            format: 'edit',
          },
        ],
      ],
    });

    await click(
      '[data-test-links-to-editor="attachment"] [data-test-add-new="attachment"]',
    );

    await waitFor('[data-test-file="test-image.png"]', {
      timeout: 5000,
      timeoutMessage: 'file tree did not load',
    });

    await focus('[data-test-file-tree-nav]');

    // Type 't' — should move cursor to test-image.png (starts with 't')
    await triggerEvent('[data-test-file-tree-nav]', 'keydown', { key: 't' });

    assert
      .dom('[data-test-file="test-image.png"]')
      .hasClass('cursor', 'test-image.png gets the cursor for "t"');

    assert
      .dom('[data-test-file="README.txt"]')
      .doesNotHaveClass('cursor', 'README.txt does not get the cursor for "t"');

    await click('[data-test-choose-file-modal-cancel-button]');
  });

  test('typing moves the cursor to a matching entry', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}FileLinkCard/empty`,
            format: 'edit',
          },
        ],
      ],
    });

    await click(
      '[data-test-links-to-editor="attachment"] [data-test-add-new="attachment"]',
    );

    await waitFor('[data-test-directory="FileLinkCard/"]', {
      timeout: 5000,
      timeoutMessage: 'file tree did not load',
    });

    await focus('[data-test-file-tree-nav]');

    // Type 'f' — should move cursor to a matching entry (case-insensitive)
    await triggerEvent('[data-test-file-tree-nav]', 'keydown', { key: 'f' });

    let cursor = document.querySelector<HTMLElement>(
      '[data-test-file-tree-nav] button.cursor',
    );
    let cursorLabel = cursor?.textContent?.trim().toLowerCase();
    const cursorMatchesTypedPrefix = Boolean(cursorLabel?.startsWith('f'));
    assert.ok(cursor, 'cursor moved to a matching entry');
    assert.true(
      cursorMatchesTypedPrefix,
      'cursor moved to an entry starting with "f"',
    );

    await click('[data-test-choose-file-modal-cancel-button]');
  });

  test('ArrowDown moves the cursor through the file list', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}FileLinkCard/empty`,
            format: 'edit',
          },
        ],
      ],
    });

    await click(
      '[data-test-links-to-editor="attachment"] [data-test-add-new="attachment"]',
    );

    await waitFor('[data-test-file="README.txt"]', {
      timeout: 5000,
      timeoutMessage: 'file tree did not load',
    });

    await focus('[data-test-file-tree-nav]');

    // First ArrowDown: cursor moves to first item
    await triggerKeyEvent('[data-test-file-tree-nav]', 'keydown', 'ArrowDown');
    assert
      .dom('[data-test-file-tree-nav] button.cursor')
      .exists('some item has the cursor after first ArrowDown');

    // Second ArrowDown: cursor moves to next item
    let firstItem = document.querySelector(
      '[data-test-file-tree-nav] button.cursor',
    );
    await triggerKeyEvent('[data-test-file-tree-nav]', 'keydown', 'ArrowDown');
    assert.notStrictEqual(
      document.querySelector('[data-test-file-tree-nav] button.cursor'),
      firstItem,
      'cursor moved to a different item on second ArrowDown',
    );

    await click('[data-test-choose-file-modal-cancel-button]');
  });

  test('ArrowUp from the first item keeps the cursor on the first item', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}FileLinkCard/empty`,
            format: 'edit',
          },
        ],
      ],
    });

    await click(
      '[data-test-links-to-editor="attachment"] [data-test-add-new="attachment"]',
    );

    await waitFor('[data-test-file="README.txt"]', {
      timeout: 5000,
      timeoutMessage: 'file tree did not load',
    });

    await focus('[data-test-file-tree-nav]');

    // Move to first item, then try to go up
    await triggerKeyEvent('[data-test-file-tree-nav]', 'keydown', 'ArrowDown');
    let firstItem = document.querySelector(
      '[data-test-file-tree-nav] button.cursor',
    );
    await triggerKeyEvent('[data-test-file-tree-nav]', 'keydown', 'ArrowUp');

    assert.strictEqual(
      document.querySelector('[data-test-file-tree-nav] button.cursor'),
      firstItem,
      'cursor stays on first item when ArrowUp from first item',
    );

    await click('[data-test-choose-file-modal-cancel-button]');
  });

  test('ArrowRight expands a directory and moves the cursor into it', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}FileLinkCard/empty`,
            format: 'edit',
          },
        ],
      ],
    });

    await click(
      '[data-test-links-to-editor="attachment"] [data-test-add-new="attachment"]',
    );

    await waitFor('[data-test-directory="FileLinkCard/"]', {
      timeout: 5000,
      timeoutMessage: 'file tree did not load',
    });

    await focus('[data-test-file-tree-nav]');

    // Move cursor to FileLinkCard directory via keyboard navigation
    await moveCursorToDirectory('FileLinkCard/');
    assert
      .dom('[data-test-directory="FileLinkCard/"]')
      .hasClass('cursor', 'cursor is on FileLinkCard/');

    // ArrowRight should expand the directory and move cursor to first child
    await triggerKeyEvent('[data-test-file-tree-nav]', 'keydown', 'ArrowRight');

    assert
      .dom('[data-test-file="FileLinkCard/empty.json"]')
      .exists('FileLinkCard/ is expanded and shows children');

    assert
      .dom('[data-test-directory="FileLinkCard/"]')
      .doesNotHaveClass('cursor', 'cursor moved into the directory');

    await click('[data-test-choose-file-modal-cancel-button]');
  });

  test('ArrowLeft collapses an open directory', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}FileLinkCard/empty`,
            format: 'edit',
          },
        ],
      ],
    });

    await click(
      '[data-test-links-to-editor="attachment"] [data-test-add-new="attachment"]',
    );

    await waitFor('[data-test-directory="FileLinkCard/"]', {
      timeout: 5000,
      timeoutMessage: 'file tree did not load',
    });

    // Expand the directory by clicking
    await click('[data-test-directory="FileLinkCard/"]');
    assert
      .dom('[data-test-file="FileLinkCard/empty.json"]')
      .exists('directory is expanded');

    await focus('[data-test-file-tree-nav]');

    // Move cursor to FileLinkCard directory
    await moveCursorToDirectory('FileLinkCard/');
    assert
      .dom('[data-test-directory="FileLinkCard/"]')
      .hasClass('cursor', 'cursor is on FileLinkCard/');

    // ArrowLeft should collapse the directory
    await triggerKeyEvent('[data-test-file-tree-nav]', 'keydown', 'ArrowLeft');

    assert
      .dom('[data-test-file="FileLinkCard/empty.json"]')
      .doesNotExist('FileLinkCard/ is collapsed');

    await click('[data-test-choose-file-modal-cancel-button]');
  });

  test('Enter on a file confirms the selection and closes the modal', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}FileLinkCard/empty`,
            format: 'edit',
          },
        ],
      ],
    });

    await click(
      '[data-test-links-to-editor="attachment"] [data-test-add-new="attachment"]',
    );

    await waitFor('[data-test-file="README.txt"]', {
      timeout: 5000,
      timeoutMessage: 'file tree did not load',
    });

    await focus('[data-test-file-tree-nav]');

    // Move cursor to README.txt via type-ahead
    await triggerEvent('[data-test-file-tree-nav]', 'keydown', { key: 'r' });
    assert
      .dom('[data-test-file="README.txt"]')
      .hasClass('cursor', 'cursor is on README.txt');

    // Enter should confirm the selection and close the modal
    await triggerKeyEvent('[data-test-file-tree-nav]', 'keydown', 'Enter');

    await waitUntil(
      () => !document.querySelector('[data-test-choose-file-modal]'),
      {
        timeout: 5000,
        timeoutMessage: 'modal did not close after Enter',
      },
    );

    assert
      .dom(
        '[data-test-links-to-editor="attachment"] [data-test-card="http://test-realm/test/README.txt"]',
      )
      .exists('README.txt was confirmed as the attachment');
  });

  test('Enter on a directory expands/collapses it without closing the modal', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}FileLinkCard/empty`,
            format: 'edit',
          },
        ],
      ],
    });

    await click(
      '[data-test-links-to-editor="attachment"] [data-test-add-new="attachment"]',
    );

    await waitFor('[data-test-directory="FileLinkCard/"]', {
      timeout: 5000,
      timeoutMessage: 'file tree did not load',
    });

    await focus('[data-test-file-tree-nav]');

    // Move cursor to FileLinkCard directory
    await moveCursorToDirectory('FileLinkCard/');

    // Enter should expand the directory
    await triggerKeyEvent('[data-test-file-tree-nav]', 'keydown', 'Enter');

    assert
      .dom('[data-test-choose-file-modal]')
      .exists('modal is still open after Enter on directory');

    assert
      .dom('[data-test-file="FileLinkCard/empty.json"]')
      .exists('FileLinkCard/ is now expanded');

    // Enter again should collapse it
    await triggerKeyEvent('[data-test-file-tree-nav]', 'keydown', 'Enter');

    assert
      .dom('[data-test-file="FileLinkCard/empty.json"]')
      .doesNotExist('FileLinkCard/ is collapsed again');

    await click('[data-test-choose-file-modal-cancel-button]');
  });

  test('workspace picker is searchable and reopens on the last workspace picked', async function (assert) {
    await visitOperatorMode({
      stacks: [[{ id: `${testRealmURL}FileLinkCard/empty`, format: 'edit' }]],
    });
    let addButton =
      '[data-test-links-to-editor="attachment"] [data-test-add-new="attachment"]';

    await click(addButton);
    assert
      .dom('[data-test-choose-file-modal-realm-chooser]')
      .hasAttribute(
        'data-test-realm-name',
        'Test Workspace B',
        'first opens on the workspace being worked in',
      );

    await click('[data-test-choose-file-modal-realm-chooser]');
    await fillIn('[data-test-realm-dropdown-search]', 'no such workspace');
    await triggerKeyEvent(
      '[data-test-realm-dropdown-search]',
      'keydown',
      'Enter',
    );
    assert
      .dom('[data-test-choose-file-modal]')
      .exists('Enter in a search with no matches does not add');
    assert.dom('[data-test-realm-dropdown-no-results]').exists();

    await fillIn('[data-test-realm-dropdown-search]', 'base');
    assert.dom('[data-test-boxel-menu-item-text="Base Workspace"]').exists();
    assert
      .dom('[data-test-boxel-menu-item-text="Test Workspace B"]')
      .doesNotExist('the list is filtered by the search term');
    await triggerKeyEvent(
      '[data-test-realm-dropdown-search]',
      'keydown',
      'Enter',
    );
    assert
      .dom('[data-test-choose-file-modal]')
      .exists('Enter in the search picks the workspace without adding');
    await click('[data-test-choose-file-modal-cancel-button]');

    await click(addButton);
    assert
      .dom('[data-test-choose-file-modal-realm-chooser]')
      .hasAttribute(
        'data-test-realm-name',
        'Base Workspace',
        'reopens on the workspace last picked in the dialog',
      );
    let baseRealmId = Object.entries(getService('realm').allRealmsInfo).find(
      ([, realm]) => realm.info.name === 'Base Workspace',
    )?.[0];
    assert.ok(baseRealmId, 'the base workspace is a known realm');
    assert.deepEqual(
      Object.values(
        JSON.parse(window.localStorage.getItem(FileChooserLastRealm) ?? '{}'),
      ),
      [baseRealmId],
      'the picked workspace id is saved to localStorage',
    );
    await click('[data-test-choose-file-modal-cancel-button]');

    // Signing out clears storage; the next open must not remember the pick.
    clearLocalStorage(window.localStorage);
    await click(addButton);
    assert
      .dom('[data-test-choose-file-modal-realm-chooser]')
      .hasAttribute(
        'data-test-realm-name',
        'Test Workspace B',
        'a cleared storage forgets the last pick',
      );
    await click('[data-test-choose-file-modal-cancel-button]');
  });

  test('a saved workspace that no longer exists falls back to the current one', async function (assert) {
    await visitOperatorMode({
      stacks: [[{ id: `${testRealmURL}FileLinkCard/empty`, format: 'edit' }]],
    });
    let addButton =
      '[data-test-links-to-editor="attachment"] [data-test-add-new="attachment"]';
    await click(addButton);
    await click('[data-test-choose-file-modal-realm-chooser]');
    await click('[data-test-boxel-menu-item-text="Base Workspace"]');
    await click('[data-test-choose-file-modal-cancel-button]');

    let saved = JSON.parse(
      window.localStorage.getItem(FileChooserLastRealm) ?? '{}',
    );
    for (let kind of Object.keys(saved)) {
      saved[kind] = 'http://test-realm/gone/';
    }
    window.localStorage.setItem(FileChooserLastRealm, JSON.stringify(saved));

    await click(addButton);
    assert
      .dom('[data-test-choose-file-modal-realm-chooser]')
      .hasAttribute('data-test-realm-name', 'Test Workspace B');
    await click('[data-test-choose-file-modal-cancel-button]');
  });

  test('choosers for different file types share one workspace; a field-filtered chooser keeps its own', async function (assert) {
    await visitOperatorMode({
      stacks: [[{ id: `${testRealmURL}FileLinkCard/empty`, format: 'edit' }]],
    });
    let addButton =
      '[data-test-links-to-editor="attachment"] [data-test-add-new="attachment"]';
    let openOtherKind = () =>
      (globalThis as any)._CARDSTACK_FILE_CHOOSER.chooseFile({
        fileFieldFilter: { kind: 'another-kind' },
      });

    await click(addButton);
    await click('[data-test-choose-file-modal-realm-chooser]');
    await click('[data-test-boxel-menu-item-text="Base Workspace"]');
    await click('[data-test-choose-file-modal-cancel-button]');

    openOtherKind();
    await waitFor('[data-test-choose-file-modal-realm-chooser]');
    assert
      .dom('[data-test-choose-file-modal-realm-chooser]')
      .hasAttribute(
        'data-test-realm-name',
        'Test Workspace B',
        'a pick for one kind does not move another kind',
      );
    await click('[data-test-choose-file-modal-cancel-button]');

    await click(addButton);
    assert
      .dom('[data-test-choose-file-modal-realm-chooser]')
      .hasAttribute('data-test-realm-name', 'Base Workspace');
    await click('[data-test-choose-file-modal-cancel-button]');

    (globalThis as any)._CARDSTACK_FILE_CHOOSER.chooseFile({
      fileType: { module: baseRRI('markdown-file-def'), name: 'MarkdownDef' },
    });
    await waitFor('[data-test-choose-file-modal-realm-chooser]');
    await settled();
    assert
      .dom('[data-test-choose-file-modal-realm-chooser]')
      .hasAttribute(
        'data-test-realm-name',
        'Base Workspace',
        'a different file type reopens on the same workspace',
      );
    await click('[data-test-choose-file-modal-cancel-button]');
  });

  test('Enter on a dialog button activates only that button', async function (assert) {
    await visitOperatorMode({
      stacks: [[{ id: `${testRealmURL}FileLinkCard/empty`, format: 'edit' }]],
    });
    let attachment =
      '[data-test-links-to-editor="attachment"] [data-test-card]';
    for (let button of [
      '[data-test-choose-file-modal-upload-button]',
      '[data-test-choose-file-modal-cancel-button]',
      '[data-test-choose-file-modal-realm-chooser]',
      '[data-test-choose-file-modal] [data-test-close-modal]',
    ]) {
      await click(
        '[data-test-links-to-editor="attachment"] [data-test-add-new="attachment"]',
      );
      await waitFor('[data-test-file="README.txt"]');
      await click('[data-test-file="README.txt"]');
      await focus(button);
      await triggerKeyEvent(button, 'keydown', 'Enter');
      assert
        .dom('[data-test-choose-file-modal]')
        .exists(`Enter on ${button} does not Add`);
      await click('[data-test-choose-file-modal-cancel-button]');
      assert.dom(attachment).doesNotExist(`nothing added via ${button}`);
    }
  });

  test('Escape and Enter on a workspace in the list leave the dialog open', async function (assert) {
    await visitOperatorMode({
      stacks: [[{ id: `${testRealmURL}FileLinkCard/empty`, format: 'edit' }]],
    });
    await click(
      '[data-test-links-to-editor="attachment"] [data-test-add-new="attachment"]',
    );
    await click('[data-test-choose-file-modal-realm-chooser]');
    let item =
      '[data-test-realm-dropdown-menu] [data-test-boxel-menu-item-text]';
    await triggerKeyEvent(item, 'keydown', 'Enter');
    assert.dom('[data-test-choose-file-modal]').exists('Enter does not Add');
    await triggerKeyEvent(item, 'keydown', 'Escape');
    assert.dom('[data-test-realm-dropdown-menu]').doesNotExist();
    assert
      .dom('[data-test-choose-file-modal]')
      .exists('Escape does not Cancel');
    await click('[data-test-choose-file-modal-cancel-button]');
  });

  test('Escape in the workspace search closes only the dropdown', async function (assert) {
    await visitOperatorMode({
      stacks: [[{ id: `${testRealmURL}FileLinkCard/empty`, format: 'edit' }]],
    });
    await click(
      '[data-test-links-to-editor="attachment"] [data-test-add-new="attachment"]',
    );
    await click('[data-test-choose-file-modal-realm-chooser]');
    assert.dom('[data-test-realm-dropdown-search]').exists();

    await triggerKeyEvent(
      '[data-test-realm-dropdown-search]',
      'keydown',
      'Escape',
    );
    assert.dom('[data-test-realm-dropdown-search]').doesNotExist();
    assert.dom('[data-test-choose-file-modal]').exists('the dialog stays open');
    await click('[data-test-choose-file-modal-cancel-button]');
  });

  test('the preview pane shows the image under the cursor', async function (assert) {
    await visitOperatorMode({
      stacks: [[{ id: `${testRealmURL}ImageLinkCard/empty`, format: 'edit' }]],
    });

    await click(
      '[data-test-links-to-editor="photo"] [data-test-add-new="photo"]',
    );
    await waitFor('[data-test-file="test-image.png"]');

    assert
      .dom('[data-test-file-chooser-preview-empty]')
      .exists('the pane is empty before a file is chosen');

    await click('[data-test-file="test-image.png"]');

    assert
      .dom(
        `[data-test-file-chooser-preview-file="${testRealmURL}test-image.png"] img`,
      )
      .exists('the pane renders the image itself, not only its name');
    assert
      .dom('[data-test-choose-file-modal]')
      .exists('previewing a file does not pick it');

    await click('[data-test-choose-file-modal-cancel-button]');
  });

  test('the preview pane follows the cursor and clears on a directory', async function (assert) {
    await visitOperatorMode({
      stacks: [[{ id: `${testRealmURL}FileLinkCard/empty`, format: 'edit' }]],
    });

    await click(
      '[data-test-links-to-editor="attachment"] [data-test-add-new="attachment"]',
    );
    await waitFor('[data-test-directory="FileLinkCard/"]');
    await focus('[data-test-file-tree-nav]');

    await moveCursorToDirectory('FileLinkCard/');
    assert
      .dom('[data-test-file-chooser-preview-empty]')
      .exists('a directory under the cursor shows no preview');

    await click('[data-test-file="README.txt"]');
    assert
      .dom(`[data-test-file-chooser-preview-file="${testRealmURL}README.txt"]`)
      .exists('a clicked file is previewed');

    await click('[data-test-directory="FileLinkCard/"]');
    assert
      .dom('[data-test-file-chooser-preview-empty]')
      .exists('moving the cursor back to a directory clears the pane');

    await click('[data-test-choose-file-modal-cancel-button]');
  });

  // The store usually already holds a file's metadata by the time it is
  // previewed, so these tests watch the store's reads rather than requests.
  function watchFileMetaReads(onRead: (id: string) => void): () => void {
    let store = getService('store');
    let original = store.get;
    store.get = function (this: typeof store, id: any, opts?: any) {
      if (opts?.type === 'file-meta') {
        onRead(String(id));
      }
      return original.call(this, id, opts);
    } as typeof store.get;
    return () => {
      store.get = original;
    };
  }

  test('the preview pane loads only the file the cursor stops on', async function (assert) {
    let read: string[] = [];
    let restore = watchFileMetaReads((id) => read.push(id));
    try {
      await visitOperatorMode({
        stacks: [[{ id: `${testRealmURL}FileLinkCard/empty`, format: 'edit' }]],
      });
      await click(
        '[data-test-links-to-editor="attachment"] [data-test-add-new="attachment"]',
      );
      await waitFor('[data-test-directory="FileLinkCard/"]');
      await focus('[data-test-file-tree-nav]');
      await moveCursorToDirectory('FileLinkCard/');
      // Opens the folder and moves the cursor to its first file.
      await triggerKeyEvent(
        '[data-test-file-tree-nav]',
        'keydown',
        'ArrowRight',
      );
      let firstFile = document
        .querySelector('[data-test-file].cursor')
        ?.getAttribute('data-test-file');
      read = [];

      // Three moves inside one run of the event loop, as a held arrow key
      // makes, with no time for the pane's wait to pass between them.
      let nav = document.querySelector('[data-test-file-tree-nav]')!;
      for (let key of ['ArrowDown', 'ArrowDown', 'ArrowUp']) {
        nav.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      }
      await settled();

      let cursorFile = document
        .querySelector('[data-test-file].cursor')
        ?.getAttribute('data-test-file');
      assert.ok(cursorFile, 'the cursor is on a file');
      assert.notStrictEqual(
        cursorFile,
        firstFile,
        'the cursor moved to another file',
      );
      assert.deepEqual(
        read,
        [`${testRealmURL}${cursorFile}`],
        'only the file under the cursor at the end is read',
      );
      assert
        .dom(
          `[data-test-file-chooser-preview-file="${testRealmURL}${cursorFile}"]`,
        )
        .exists();

      await click('[data-test-choose-file-modal-cancel-button]');
    } finally {
      restore();
    }
  });

  test('a preview that fails to load says so and can be tried again', async function (assert) {
    let failing = true;
    let restore = watchFileMetaReads((id) => {
      if (failing && id === `${testRealmURL}README.txt`) {
        throw new Error('the read failed');
      }
    });
    try {
      await visitOperatorMode({
        stacks: [[{ id: `${testRealmURL}FileLinkCard/empty`, format: 'edit' }]],
      });
      await click(
        '[data-test-links-to-editor="attachment"] [data-test-add-new="attachment"]',
      );
      await click('[data-test-file="README.txt"]');

      assert
        .dom('[data-test-file-chooser-preview-error]')
        .hasText("Couldn't load a preview of README.txt.");
      assert
        .dom('[data-test-file-chooser-preview-status]')
        .hasText(
          "Couldn't load a preview of README.txt.",
          'the always-present status region announces the failure',
        );
      assert
        .dom('[data-test-file-chooser-preview-file]')
        .doesNotExist('no stale preview stands in for the failed file');

      failing = false;
      await click('[data-test-file-chooser-preview-retry]');

      assert.dom('[data-test-file-chooser-preview-error]').doesNotExist();
      assert
        .dom('[data-test-file-tree-nav]')
        .isFocused('trying again leaves the keyboard in the tree');
      assert.dom('[data-test-file-chooser-preview-status]').hasText('');
      assert
        .dom(
          `[data-test-file-chooser-preview-file="${testRealmURL}README.txt"]`,
        )
        .exists('trying again loads the preview');

      await click('[data-test-choose-file-modal-cancel-button]');
    } finally {
      restore();
    }
  });

  test('in multi-select the preview pane shows the file under the cursor before it is selected', async function (assert) {
    await visitOperatorMode({
      stacks: [[{ id: `${testRealmURL}FileLinkCard/empty`, format: 'edit' }]],
    });

    (globalThis as any)._CARDSTACK_FILE_CHOOSER.chooseFile({
      multiSelect: true,
    });
    await waitFor('[data-test-file="README.txt"]');
    await focus('[data-test-file-tree-nav]');

    // In multi-select, type-ahead moves only the cursor; Space selects.
    await triggerEvent('[data-test-file-tree-nav]', 'keydown', { key: 'r' });
    assert
      .dom('[data-test-file="README.txt"]')
      .hasClass('cursor')
      .doesNotHaveClass('selected');
    assert
      .dom(`[data-test-file-chooser-preview-file="${testRealmURL}README.txt"]`)
      .exists('the file under the cursor is previewed');

    await click('[data-test-choose-file-modal-cancel-button]');
  });

  test('realm chooser is keyboard focusable', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}FileLinkCard/empty`,
            format: 'edit',
          },
        ],
      ],
    });

    await click(
      '[data-test-links-to-editor="attachment"] [data-test-add-new="attachment"]',
    );

    assert
      .dom('[data-test-choose-file-modal]')
      .exists('file chooser modal is open');

    // With multiple available realms this is keyboard focusable.
    // When there is only a single realm it may be rendered disabled/non-focusable.
    let realmChooser = document.querySelector<HTMLElement>(
      '[data-test-choose-file-modal-realm-chooser]',
    );
    if (realmChooser) {
      let trigger = realmChooser.querySelector<HTMLElement>(
        '.ember-power-select-trigger, [role="combobox"], button',
      );
      if (trigger) {
        assert.ok(trigger, 'realm chooser trigger exists');
        const hasKeyboardAffordance =
          trigger.getAttribute('tabindex') !== null ||
          trigger.querySelector('input, button, [tabindex]') !== null;
        const isExplicitlyDisabled =
          trigger.getAttribute('aria-disabled') === 'true';
        const isFocusableOrDisabled = Boolean(
          hasKeyboardAffordance || isExplicitlyDisabled,
        );

        assert.ok(
          isFocusableOrDisabled,
          'realm chooser is keyboard focusable or explicitly disabled',
        );
      } else {
        assert.true(
          true,
          'realm chooser has no interactive trigger in this configuration',
        );
      }
    } else {
      assert.true(
        true,
        'realm chooser is not rendered when there is only one available realm',
      );
    }

    await click('[data-test-choose-file-modal-cancel-button]');
  });
});

module('Acceptance | file chooser tests | upload size limit', function (hooks) {
  let FILE_SIZE_LIMIT = 512;

  let AUDIO_SIZE_LIMIT = 4096;

  setupInteractSubmodeTests(hooks, {
    setRealm() {},
    fileSizeLimitBytes: FILE_SIZE_LIMIT,
    audioSizeLimitBytes: AUDIO_SIZE_LIMIT,
  });

  test('shows error when uploaded file exceeds size limit', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}FileLinkCard/empty`,
            format: 'isolated',
          },
        ],
      ],
    });

    await click(`[data-test-operator-mode-stack="0"] [data-test-edit-button]`);

    await click(
      '[data-test-links-to-editor="attachment"] [data-test-add-new="attachment"]',
    );

    assert
      .dom('[data-test-choose-file-modal]')
      .exists('file chooser modal is open');

    await click('[data-test-choose-file-modal-upload-button]');

    let fileUpload = getService('file-upload') as FileUploadService;
    await waitUntil(() => fileUpload.activeUploads.length > 0, {
      timeout: 2000,
      timeoutMessage: 'upload task was not created',
    });

    let task = fileUpload.activeUploads[0];
    let oversizedContent = new Uint8Array(FILE_SIZE_LIMIT + 100).fill(0xff);
    task.__provideFileForTesting(
      new File([oversizedContent], 'too-big.bin', {
        type: 'application/octet-stream',
      }),
    );

    await waitUntil(
      () =>
        document.querySelector('[data-test-choose-file-modal-upload-error]') !==
        null,
      {
        timeout: 10000,
        timeoutMessage: 'upload error was not displayed',
      },
    );

    assert
      .dom('[data-test-choose-file-modal-upload-error]')
      .exists('error message is displayed');

    assert
      .dom('[data-test-choose-file-modal-upload-error]')
      .includesText(
        'exceeds maximum allowed size',
        'error message mentions the size limit',
      );

    assert
      .dom('[data-test-choose-file-modal]')
      .exists('modal remains open after upload error');

    assert
      .dom('[data-test-choose-file-modal-upload-button]')
      .hasText('Retry\u2026', 'retry button is shown');

    await click('[data-test-choose-file-modal-cancel-button]');
  });

  test('audio is measured against the audio limit, not the general file limit', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}FileLinkCard/empty`,
            format: 'isolated',
          },
        ],
      ],
    });

    await click(`[data-test-operator-mode-stack="0"] [data-test-edit-button]`);
    await click(
      '[data-test-links-to-editor="attachment"] [data-test-add-new="attachment"]',
    );
    await click('[data-test-choose-file-modal-upload-button]');

    let fileUpload = getService('file-upload') as FileUploadService;
    await waitUntil(() => fileUpload.activeUploads.length > 0, {
      timeout: 2000,
      timeoutMessage: 'upload task was not created',
    });

    // Over the general file limit but under the audio limit: an .mp3 this size
    // is accepted, where a .bin of the same size is not.
    let task = fileUpload.activeUploads[0];
    task.__provideFileForTesting(
      new File(
        [new Uint8Array(FILE_SIZE_LIMIT + 100).fill(0xff)],
        'theme.mp3',
        {
          type: 'audio/mpeg',
        },
      ),
    );

    // Wait for a terminal state: settling for "left picking" would pass on
    // 'uploading' even if the upload went on to fail.
    await waitUntil(() => task.state === 'complete' || task.state === 'error', {
      timeout: 10000,
      timeoutMessage: 'upload task never reached a terminal state',
    });

    assert.strictEqual(
      task.state,
      'complete',
      'audio under the audio limit uploads instead of being rejected',
    );
    assert
      .dom('[data-test-choose-file-modal-upload-error]')
      .doesNotExist('no size error is displayed');
  });

  test('audio over the audio limit is still rejected', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}FileLinkCard/empty`,
            format: 'isolated',
          },
        ],
      ],
    });

    await click(`[data-test-operator-mode-stack="0"] [data-test-edit-button]`);
    await click(
      '[data-test-links-to-editor="attachment"] [data-test-add-new="attachment"]',
    );
    await click('[data-test-choose-file-modal-upload-button]');

    let fileUpload = getService('file-upload') as FileUploadService;
    await waitUntil(() => fileUpload.activeUploads.length > 0, {
      timeout: 2000,
      timeoutMessage: 'upload task was not created',
    });

    let task = fileUpload.activeUploads[0];
    task.__provideFileForTesting(
      new File(
        [new Uint8Array(AUDIO_SIZE_LIMIT + 100).fill(0xff)],
        'too-long.mp3',
        { type: 'audio/mpeg' },
      ),
    );

    await waitUntil(
      () =>
        document.querySelector('[data-test-choose-file-modal-upload-error]') !==
        null,
      {
        timeout: 10000,
        timeoutMessage: 'upload error was not displayed',
      },
    );

    assert
      .dom('[data-test-choose-file-modal-upload-error]')
      .includesText(
        `exceeds maximum allowed size (${AUDIO_SIZE_LIMIT} bytes)`,
        'error names the audio limit',
      );

    await click('[data-test-choose-file-modal-cancel-button]');
  });
});
