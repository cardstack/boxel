import {
  waitFor,
  waitUntil,
  click,
  fillIn,
  focus,
  triggerEvent,
  triggerKeyEvent,
} from '@ember/test-helpers';
import { settled } from '@ember/test-helpers';
import GlimmerComponent from '@glimmer/component';

import { CardDef, Component, contains, field } from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';
import { getService } from '@universal-ember/test-support';

import { module, test } from 'qunit';

import type { Loader } from '@cardstack/runtime-common/loader';

import OperatorMode from '@cardstack/host/components/operator-mode/container';

import type FileUploadService from '@cardstack/host/services/file-upload';
import type OperatorModeStateService from '@cardstack/host/services/operator-mode-state-service';

import {
  testRealmURL,
  setupCardLogs,
  setupIntegrationTestRealm,
  setupLocalIndexing,
  setupOnSave,
  setupOperatorModeStateCleanup,
  setupRealmCacheTeardown,
  withCachedRealmSetup,
  realmConfigCardJSON,
} from '../../../helpers';
import { setupMockMatrix } from '../../../helpers/mock-matrix';
import { renderComponent } from '../../../helpers/render-component';
import { setupRenderingTest } from '../../../helpers/setup';
import { getTestRealmRegistry } from '../../../helpers/test-realm-registry';

module('Integration | ai-assistant-panel | file-attachment', function (hooks) {
  const realmName = 'Operator Mode Workspace';
  let loader: Loader;
  let operatorModeStateService: OperatorModeStateService;
  let fileUploadService: FileUploadService;

  setupRenderingTest(hooks);
  setupOperatorModeStateCleanup(hooks);

  hooks.beforeEach(function () {
    loader = getService('loader-service').loader;
    fileUploadService = getService('file-upload') as FileUploadService;
  });

  setupLocalIndexing(hooks);
  setupOnSave(hooks);
  setupRealmCacheTeardown(hooks);
  setupCardLogs(
    hooks,
    async () => await loader.import('@cardstack/base/card-api'),
  );

  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: '@testuser:localhost',
    activeRealms: [testRealmURL],
    autostart: true,
    now: (() => {
      let clock = new Date(2024, 8, 19).getTime();
      return () => (clock += 10);
    })(),
  });

  let noop = () => {};

  hooks.beforeEach(async function () {
    operatorModeStateService = getService('operator-mode-state-service');

    class Person extends CardDef {
      static displayName = 'Person';
      @field firstName = contains(StringField);
      @field cardTitle = contains(StringField, {
        computeVia: function (this: Person) {
          return this.firstName;
        },
      });
      static isolated = class Isolated extends Component<typeof this> {
        <template>
          <h2 data-test-person={{@model.firstName}}>
            <@fields.firstName />
          </h2>
        </template>
      };
    }

    class Pet extends CardDef {
      static displayName = 'Pet';
      @field petName = contains(StringField);
      @field cardTitle = contains(StringField, {
        computeVia: function (this: Pet) {
          return this.petName;
        },
      });
      static isolated = class Isolated extends Component<typeof this> {
        <template>
          <h2 data-test-pet={{@model.petName}}>
            <@fields.petName />
          </h2>
        </template>
      };
    }

    await withCachedRealmSetup(async () => {
      await setupIntegrationTestRealm({
        mockMatrixUtils,
        contents: {
          'person.gts': { Person },
          'pet.gts': { Pet },
          'Person/fadhlan.json': new Person({ firstName: 'Fadhlan' }),
          'realm.json': realmConfigCardJSON({ name: realmName }),
        },
      });
    });
  });

  function setCardInOperatorModeState(
    cardURL?: string,
    format: 'isolated' | 'edit' = 'isolated',
  ) {
    operatorModeStateService.restore({
      stacks: cardURL ? [[{ id: cardURL, format }]] : [[]],
    });
  }

  async function openAiAssistant(): Promise<string> {
    await waitFor('[data-test-open-ai-assistant]');
    await click('[data-test-open-ai-assistant]');
    await waitFor('[data-test-room-settled]');
    let roomId = document
      .querySelector('[data-test-room]')
      ?.getAttribute('data-test-room');
    if (!roomId) {
      throw new Error('Expected a room ID');
    }
    return roomId;
  }

  async function attachFileFromRealm(fileName: string) {
    await click('[data-test-attach-button]');
    await click('[data-test-attach-file-btn]');
    await click(`[data-test-file="${fileName}"]`);
    await click('[data-test-choose-file-modal-add-button]');
  }

  // Holds every Matrix upload open until `release` is called, and records
  // when the first upload reaches the Matrix client. The room sets a file's
  // status to "uploading" before it calls the client, so once `hasStarted()`
  // is true the pill is already in the uploading state.
  //
  // FileDefManager skips the Matrix client for content it has already
  // uploaded (its content-hash cache), so `hasStarted()` stays false when a
  // test attaches the same bytes a second time after a successful upload.
  // Use this only for the first successful upload of given content;
  // waitForUploadingPill reports the cached case by name.
  type BlockedMatrixUploads = ReturnType<typeof blockMatrixUploads>;
  function blockMatrixUploads() {
    let release!: () => void;
    let released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = false;
    mockMatrixUtils.setUploadContentInterceptor(() => {
      started = true;
      return released;
    });
    return {
      hasStarted: () => started,
      release() {
        mockMatrixUtils.setUploadContentInterceptor(undefined);
        release();
      },
    };
  }

  function uploadStatusOf(sourceUrl: string): string | null {
    return (
      document
        .querySelector(`[data-test-attached-file="${sourceUrl}"]`)
        ?.getAttribute('data-test-file-upload-status') ?? null
    );
  }

  function describeAttachedFiles(): string {
    let pills = Array.from(
      document.querySelectorAll('[data-test-attached-file]'),
    ).map(
      (el) =>
        `${el.getAttribute('data-test-attached-file')} status=${
          el.getAttribute('data-test-file-upload-status') ?? '(none)'
        }`,
    );
    let modalOpen = Boolean(
      document.querySelector('[data-test-choose-file-modal-add-button]'),
    );
    return `attached files: [${pills.join(', ') || 'none'}]; file chooser open: ${modalOpen}`;
  }

  // Waits until the blocked upload reaches the Matrix client, then until the
  // pill renders the uploading state. Choosing a workspace file closes the
  // modal, loads the file and prefetches its content before the upload starts.
  // On a loaded CI runner that can take longer than waitFor's default
  // one-second window, so the first wait is on the upload itself, not a timer.
  // By default the wait stops early if the pill shows "error" or "complete"
  // without the upload reaching the client, so a failed or cached upload is
  // reported at once instead of after the full timeout. A retry starts from a
  // pill that already shows "error", so it passes `stopEarly: false`.
  async function waitForUploadingPill(
    upload: BlockedMatrixUploads,
    sourceUrl: string,
    { stopEarly = true }: { stopEarly?: boolean } = {},
  ) {
    let selector = `[data-test-attached-file="${sourceUrl}"][data-test-file-upload-status="uploading"]`;
    let begin = performance.now();
    let elapsedMs = () => Math.round(performance.now() - begin);
    try {
      await waitUntil(
        () =>
          upload.hasStarted() ||
          (stopEarly &&
            ['error', 'complete'].includes(uploadStatusOf(sourceUrl) ?? '')),
        { timeout: 20_000 },
      );
    } catch (e: any) {
      throw new Error(
        `the upload of ${sourceUrl} did not reach the Matrix client within ${elapsedMs()} ms (${e.message}); ${describeAttachedFiles()}`,
        { cause: e },
      );
    }
    let elapsed = elapsedMs();
    if (!upload.hasStarted()) {
      let reason =
        uploadStatusOf(sourceUrl) === 'complete'
          ? 'completed without reaching the Matrix client (content already uploaded in this test is served from the content-hash cache)'
          : 'failed before it reached the Matrix client';
      throw new Error(
        `the upload of ${sourceUrl} ${reason}, after ${elapsed} ms; ${describeAttachedFiles()}`,
      );
    }
    if (elapsed > 1000) {
      console.info(
        `[file-attachment-test] upload of ${sourceUrl} reached the Matrix client after ${elapsed} ms`,
      );
    }
    // The status is already "uploading" here; this wait only covers the
    // render. The explicit timeout keeps it from depending on how fast that
    // render is on a loaded runner.
    try {
      await waitFor(selector, { timeout: 5_000 });
    } catch (e: any) {
      throw new Error(
        `${e.message}; the upload started ${elapsed} ms after the attach; ${describeAttachedFiles()}`,
        { cause: e },
      );
    }
  }

  test('can send a message with only file attachments and no text', async function (assert) {
    setCardInOperatorModeState(`${testRealmURL}Person/fadhlan`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await openAiAssistant();

    await attachFileFromRealm('person.gts');
    await waitFor(
      `[data-test-attached-file="${testRealmURL}person.gts"][data-test-file-upload-status="complete"]`,
    );

    assert
      .dom(`[data-test-attached-file="${testRealmURL}person.gts"]`)
      .exists('file pill is rendered after attaching');

    // canSend should be true with only a file attached (no text needed)
    assert
      .dom('[data-test-send-message-btn]')
      .hasAttribute(
        'data-test-can-send-msg',
        '',
        'canSend should be true when file is attached without text',
      );
    assert
      .dom('[data-test-send-message-btn]')
      .isEnabled('send button should be enabled with only a file attached');
  });

  test('file from realm file chooser appears as attached with upload status', async function (assert) {
    setCardInOperatorModeState(`${testRealmURL}Person/fadhlan`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await openAiAssistant();

    await attachFileFromRealm('person.gts');

    assert
      .dom(`[data-test-attached-file="${testRealmURL}person.gts"]`)
      .exists('file pill is rendered');

    // File pill should expose an upload status attribute
    assert
      .dom(
        `[data-test-attached-file="${testRealmURL}person.gts"][data-test-file-upload-status]`,
      )
      .exists('file pill should have an upload status attribute');
  });

  test('can attach several workspace files in one pick', async function (assert) {
    setCardInOperatorModeState(`${testRealmURL}Person/fadhlan`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await openAiAssistant();

    await click('[data-test-attach-button]');
    await click('[data-test-attach-workspace-file-btn]');
    await waitFor('[data-test-file="pet.gts"]');

    assert
      .dom('[data-test-choose-file-modal] [data-test-boxel-header-title]')
      .hasText('Choose Files', 'the modal title is plural');

    await click('[data-test-file="person.gts"]');
    await click('[data-test-file="pet.gts"]');
    assert
      .dom('[data-test-file="person.gts"]')
      .hasAttribute('aria-pressed', 'true');
    assert
      .dom('[data-test-file="pet.gts"]')
      .hasAttribute('aria-pressed', 'true');
    assert
      .dom('[data-test-choose-file-modal-add-button]')
      .hasText('Add 2 Files');

    await click('[data-test-file="pet.gts"]');
    assert
      .dom('[data-test-file="pet.gts"]')
      .hasAttribute('aria-pressed', 'false', 'clicking again deselects');
    assert
      .dom('[data-test-choose-file-modal-selection-status]')
      .hasText(
        'pet.gts deselected, 1 file selected',
        'the toggle is announced to screen readers',
      );
    assert
      .dom('[data-test-file="person.gts"]')
      .hasAttribute('aria-pressed', 'true', 'other selection is kept');
    assert
      .dom('[data-test-choose-file-modal-add-button]')
      .hasText('Add 1 File');

    await click('[data-test-file="pet.gts"]');
    await click('[data-test-choose-file-modal-add-button]');

    assert.dom('[data-test-choose-file-modal]').doesNotExist();
    await waitFor(`[data-test-attached-file="${testRealmURL}pet.gts"]`);
    assert
      .dom(`[data-test-attached-file="${testRealmURL}person.gts"]`)
      .exists('first chosen file is attached');
    assert
      .dom(`[data-test-attached-file="${testRealmURL}pet.gts"]`)
      .exists('second chosen file is attached');
  });

  test('in the multi-select file chooser, arrow keys move the cursor, Space toggles, and Enter adds the selection', async function (assert) {
    setCardInOperatorModeState(`${testRealmURL}Person/fadhlan`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await openAiAssistant();

    await click('[data-test-attach-button]');
    await click('[data-test-attach-workspace-file-btn]');
    await waitFor('[data-test-file="pet.gts"]');
    await focus('[data-test-file-tree-nav]');

    for (let key of ['p', 'e', 't']) {
      await triggerEvent('[data-test-file-tree-nav]', 'keydown', { key });
    }
    assert.dom('[data-test-file="pet.gts"]').hasClass('cursor');
    assert
      .dom('[data-test-file="pet.gts"]')
      .hasAttribute('aria-pressed', 'false', 'type-ahead does not select');

    await triggerEvent('[data-test-file-tree-nav]', 'keydown', { key: ' ' });
    assert
      .dom('[data-test-file="pet.gts"]')
      .hasAttribute('aria-pressed', 'true', 'Space selects the cursor file');

    await triggerKeyEvent('[data-test-file-tree-nav]', 'keydown', 'ArrowDown');
    assert.dom('[data-test-file="realm.json"]').hasClass('cursor');
    assert
      .dom('[data-test-file="realm.json"]')
      .hasAttribute('aria-pressed', 'false', 'ArrowDown does not select');
    assert
      .dom('[data-test-file="pet.gts"]')
      .hasAttribute('aria-pressed', 'true', 'ArrowDown keeps the selection');

    await triggerEvent('[data-test-file-tree-nav]', 'keydown', { key: ' ' });
    await triggerKeyEvent('[data-test-file-tree-nav]', 'keydown', 'Enter');

    await waitFor(`[data-test-attached-file="${testRealmURL}realm.json"]`);
    assert.dom('[data-test-choose-file-modal]').doesNotExist();
    assert
      .dom(`[data-test-attached-file="${testRealmURL}pet.gts"]`)
      .exists('Space-selected file is attached');
    assert
      .dom(`[data-test-attached-file="${testRealmURL}realm.json"]`)
      .exists('second Space-selected file is attached');
  });

  test('a selected file that can no longer be loaded is dropped from a multi-select pick and named', async function (assert) {
    setCardInOperatorModeState(`${testRealmURL}Person/fadhlan`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await openAiAssistant();

    await click('[data-test-attach-button]');
    await click('[data-test-attach-workspace-file-btn]');
    await waitFor('[data-test-file="pet.gts"]');
    await click('[data-test-file="person.gts"]');
    await click('[data-test-file="pet.gts"]');

    await getTestRealmRegistry().get(testRealmURL)!.realm.delete('pet.gts');
    await click('[data-test-choose-file-modal-add-button]');

    await waitFor('[data-test-choose-file-modal-pick-error]');
    assert
      .dom('[data-test-choose-file-modal-pick-error]')
      .hasText("Couldn't load pet.gts, so it was removed from the selection.");
    assert
      .dom('[data-test-choose-file-modal]')
      .exists('the chooser stays open');
    assert
      .dom('[data-test-choose-file-modal-add-button]')
      .hasText('Add 1 File', 'the file that loaded stays selected');

    await click('[data-test-choose-file-modal-add-button]');
    await waitFor(`[data-test-attached-file="${testRealmURL}person.gts"]`);
    assert.dom('[data-test-choose-file-modal]').doesNotExist();
    assert
      .dom(`[data-test-attached-file="${testRealmURL}pet.gts"]`)
      .doesNotExist();
  });

  test('an upload in the multi-select file chooser keeps the files already selected', async function (assert) {
    setCardInOperatorModeState(`${testRealmURL}Person/fadhlan`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await openAiAssistant();

    await click('[data-test-attach-button]');
    await click('[data-test-attach-workspace-file-btn]');
    await waitFor('[data-test-file="pet.gts"]');
    await click('[data-test-file="pet.gts"]');

    await click('[data-test-choose-file-modal-upload-button]');
    await waitUntil(() => fileUploadService.activeUploads.length > 0);
    fileUploadService.activeUploads[0]!.__provideFileForTesting(
      new File(['hello upload'], 'uploaded.txt', { type: 'text/plain' }),
    );

    await waitFor(`[data-test-attached-file="${testRealmURL}uploaded.txt"]`, {
      timeout: 10000,
    });
    assert.dom('[data-test-choose-file-modal]').doesNotExist();
    assert
      .dom(`[data-test-attached-file="${testRealmURL}pet.gts"]`)
      .exists('the file selected before the upload is attached');
    assert
      .dom(`[data-test-attached-file="${testRealmURL}uploaded.txt"]`)
      .exists('the uploaded file is attached');
  });

  test('files selected in another workspace while an upload runs resolve in that workspace', async function (assert) {
    setCardInOperatorModeState(`${testRealmURL}Person/fadhlan`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await openAiAssistant();

    await click('[data-test-attach-button]');
    await click('[data-test-attach-workspace-file-btn]');
    await waitFor('[data-test-file="pet.gts"]');

    await click('[data-test-choose-file-modal-upload-button]');
    await waitUntil(() => fileUploadService.activeUploads.length > 0);

    await click('[data-test-choose-file-modal-realm-chooser]');
    let otherRealm = [
      ...document.querySelectorAll<HTMLElement>(
        '[data-test-realm-dropdown-menu] [data-test-boxel-menu-item-text]',
      ),
    ].find((item) => item.textContent?.trim() !== realmName);
    if (!otherRealm) {
      throw new Error('expected a second workspace in the realm dropdown');
    }
    await click(otherRealm);
    await waitUntil(
      () =>
        !document.querySelector('[data-test-file="pet.gts"]') &&
        document.querySelector('[data-test-file]'),
      { timeout: 10000 },
    );
    let otherFile = document.querySelector<HTMLElement>('[data-test-file]')!;
    let otherPath = otherFile.dataset.path!;
    await click(otherFile);

    fileUploadService.activeUploads[0]!.__provideFileForTesting(
      new File(['hello upload'], 'uploaded.txt', { type: 'text/plain' }),
    );

    await waitFor(`[data-test-attached-file="${testRealmURL}uploaded.txt"]`, {
      timeout: 10000,
    });
    assert
      .dom(`[data-test-attached-file="${testRealmURL}${otherPath}"]`)
      .doesNotExist(
        'the other workspace path is not looked up in the upload realm',
      );
    assert
      .dom(`[data-test-attached-file$="/${otherPath}"]`)
      .exists('the file selected in the other workspace is attached');
  });

  test('attach menu shows card, workspace file, and local file options', async function (assert) {
    setCardInOperatorModeState(`${testRealmURL}Person/fadhlan`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await openAiAssistant();

    await click('[data-test-attach-button]');

    assert
      .dom('[data-test-attach-card-btn]')
      .hasText('Attach a Card', 'shows card option');
    assert
      .dom('[data-test-attach-workspace-file-btn]')
      .hasText('Attach a File (Workspace)', 'shows workspace file option');
    assert
      .dom('[data-test-attach-local-file-btn]')
      .hasText('Attach a File (Your Computer)', 'shows local file option');
  });

  test('local file attach uses synthetic source URL and does not upload to realm', async function (assert) {
    setCardInOperatorModeState(`${testRealmURL}Person/fadhlan`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    let roomId = await openAiAssistant();

    let localFileName = 'local-note.md';
    fileUploadService.__queueLocalFileForTesting(
      new File(['hello from local disk'], localFileName, {
        type: 'text/markdown',
      }),
    );

    let realmRecord = getTestRealmRegistry().get(testRealmURL);
    assert.ok(realmRecord, 'test realm is registered');
    assert.false(
      await realmRecord!.adapter.exists(localFileName),
      'local file does not exist in realm before attaching',
    );

    await click('[data-test-attach-button]');
    await click('[data-test-attach-local-file-btn]');

    await waitFor(
      '[data-test-attached-file^="boxel-local://"][data-test-file-upload-status="complete"]',
    );

    assert.false(
      await realmRecord!.adapter.exists(localFileName),
      'local file bytes were not uploaded to workspace realm',
    );

    await fillIn('[data-test-message-field]', 'send local file');
    await click('[data-test-send-message-btn]');

    let messageEvents = mockMatrixUtils
      .getRoomEvents(roomId)
      .filter((e) => e.type === 'm.room.message');
    let messageData = messageEvents[0].content.data
      ? JSON.parse(messageEvents[0].content.data)
      : undefined;
    let attachedFile = messageData?.attachedFiles?.[0];

    assert.ok(attachedFile, 'message includes attached local file');
    assert.true(
      String(attachedFile.sourceUrl).startsWith('boxel-local://'),
      'attached file uses synthetic local source URL',
    );
  });

  test('local image attachment pill renders filename without inline image preview', async function (assert) {
    setCardInOperatorModeState(`${testRealmURL}Person/fadhlan`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await openAiAssistant();

    let pngBytes = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
      0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
      0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00,
      0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0xda, 0x63, 0xf8, 0x0f, 0x00, 0x01,
      0x01, 0x01, 0x00, 0x18, 0xdd, 0x8d, 0xb1, 0x00, 0x00, 0x00, 0x00, 0x49,
      0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
    ]);
    let localFileName = 'upload-preview.png';
    fileUploadService.__queueLocalFileForTesting(
      new File([pngBytes], localFileName, {
        type: 'image/png',
      }),
    );

    await click('[data-test-attach-button]');
    await click('[data-test-attach-local-file-btn]');

    await waitFor(
      '[data-test-attached-file^="boxel-local://"][data-test-file-upload-status="complete"]',
    );

    assert
      .dom('[data-test-attached-file^="boxel-local://"]')
      .hasText(localFileName, 'local image pill displays the file name');
    assert
      .dom('[data-test-attached-file^="boxel-local://"] .image-atom__img')
      .doesNotExist('local image pill does not render inline image atom');
  });

  test('dropping a local file onto chat input area attaches it', async function (assert) {
    setCardInOperatorModeState(`${testRealmURL}Person/fadhlan`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await openAiAssistant();

    let localFileName = 'dragged-note.md';
    let localFile = new File(['dragged content'], localFileName, {
      type: 'text/markdown',
    });

    await triggerEvent('[data-test-chat-input-area]', 'dragover', {
      dataTransfer: {
        types: ['Files'],
        files: [localFile],
      },
    });
    await triggerEvent('[data-test-chat-input-area]', 'drop', {
      dataTransfer: {
        types: ['Files'],
        files: [localFile],
      },
    });

    await waitFor(
      '[data-test-attached-file^="boxel-local://"][data-test-file-upload-status="complete"]',
    );

    assert
      .dom('[data-test-attached-file^="boxel-local://"]')
      .hasText(localFileName, 'dragged local file is attached');
  });

  test('chat input area shows visual drop-zone feedback during file drag', async function (assert) {
    setCardInOperatorModeState(`${testRealmURL}Person/fadhlan`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await openAiAssistant();

    let localFile = new File(['dragged content'], 'dragged-note.md', {
      type: 'text/markdown',
    });

    await triggerEvent('[data-test-chat-input-area]', 'dragenter', {
      dataTransfer: {
        types: ['Files'],
        files: [localFile],
      },
    });

    assert
      .dom('[data-test-chat-input-drop-hint]')
      .exists('drop-zone hint is shown while dragging files');

    await triggerEvent('[data-test-chat-input-area]', 'dragleave', {
      dataTransfer: {
        types: ['Files'],
        files: [localFile],
      },
    });

    assert
      .dom('[data-test-chat-input-drop-hint]')
      .doesNotExist('drop-zone hint is hidden when drag leaves');
  });

  test('pasting clipboard file while focused in chat input attaches it', async function (assert) {
    setCardInOperatorModeState(`${testRealmURL}Person/fadhlan`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await openAiAssistant();

    let pngBytes = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
      0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
      0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00,
      0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0xda, 0x63, 0xf8, 0x0f, 0x00, 0x01,
      0x01, 0x01, 0x00, 0x18, 0xdd, 0x8d, 0xb1, 0x00, 0x00, 0x00, 0x00, 0x49,
      0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
    ]);
    let fileName = 'pasted-image.png';
    let pastedFile = new File([pngBytes], fileName, {
      type: 'image/png',
    });

    await click('[data-test-message-field]');
    await triggerEvent('[data-test-message-field]', 'paste', {
      clipboardData: {
        types: ['Files'],
        files: [pastedFile],
        items: [{ kind: 'file', getAsFile: () => pastedFile }],
      },
    });

    await waitFor(
      '[data-test-attached-file^="boxel-local://"][data-test-file-upload-status="complete"]',
    );

    assert
      .dom('[data-test-attached-file^="boxel-local://"]')
      .hasText(fileName, 'pasted clipboard file is attached');
  });

  test('file pill shows uploading indicator while Matrix upload is in progress', async function (assert) {
    setCardInOperatorModeState(`${testRealmURL}Person/fadhlan`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await openAiAssistant();

    let upload = blockMatrixUploads();

    // Don't await the last click — it triggers startFileUpload, whose blocked
    // upload holds settled() open via test waiters.
    await click('[data-test-attach-button]');
    await click('[data-test-attach-file-btn]');
    await click(`[data-test-file="person.gts"]`);
    click('[data-test-choose-file-modal-add-button]'); // intentionally not awaited

    try {
      await waitForUploadingPill(upload, `${testRealmURL}person.gts`);

      // During the eager upload, the file pill should show uploading status
      assert
        .dom(
          `[data-test-attached-file="${testRealmURL}person.gts"][data-test-file-upload-status="uploading"]`,
        )
        .exists('file pill should show uploading status during upload');
    } finally {
      // Release the blocked upload even when a wait fails, so it does not
      // hold test waiters open into teardown.
      upload.release();
    }
    await settled();
  });

  test('send button is disabled while any file upload is pending', async function (assert) {
    setCardInOperatorModeState(`${testRealmURL}Person/fadhlan`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await openAiAssistant();

    let upload = blockMatrixUploads();

    // Don't await the last click — it blocks settled() via test waiters
    await click('[data-test-attach-button]');
    await click('[data-test-attach-file-btn]');
    await click(`[data-test-file="person.gts"]`);
    click('[data-test-choose-file-modal-add-button]'); // intentionally not awaited

    try {
      await waitForUploadingPill(upload, `${testRealmURL}person.gts`);

      // After attaching, the file should show its upload status (eagerly uploading)
      assert
        .dom(
          `[data-test-attached-file="${testRealmURL}person.gts"][data-test-file-upload-status="uploading"]`,
        )
        .exists('file should show uploading status after attach');

      // Use waitUntil to fill in the message field without settled() blocking
      let messageField = document.querySelector(
        '[data-test-message-field]',
      ) as HTMLTextAreaElement;
      messageField.value = 'text present but upload pending';
      messageField.dispatchEvent(new Event('input', { bubbles: true }));

      // Even with text present, send should be blocked while a file is uploading
      await waitUntil(() =>
        document.querySelector('[data-test-send-message-btn]'),
      );
      assert
        .dom('[data-test-send-message-btn]')
        .isDisabled(
          'send button should be disabled while file upload is pending',
        );
    } finally {
      upload.release();
    }
    await settled();
  });

  test('send button is disabled when a file upload has failed', async function (assert) {
    setCardInOperatorModeState(`${testRealmURL}Person/fadhlan`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await openAiAssistant();

    mockMatrixUtils.setUploadContentInterceptor(async () => {
      throw new Error('Upload failed');
    });

    await attachFileFromRealm('person.gts');
    await waitFor(
      `[data-test-attached-file="${testRealmURL}person.gts"][data-test-file-upload-status="error"]`,
    );

    // After upload failure, file pill should show error status
    assert
      .dom(
        `[data-test-attached-file="${testRealmURL}person.gts"][data-test-file-upload-status="error"]`,
      )
      .exists('file pill should show error upload status');

    await fillIn('[data-test-message-field]', 'text with failed upload');

    assert
      .dom('[data-test-send-message-btn]')
      .isDisabled(
        'send button should be disabled when a file upload has failed',
      );
  });

  test('retry button on failed file upload restarts the upload', async function (assert) {
    setCardInOperatorModeState(`${testRealmURL}Person/fadhlan`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await openAiAssistant();

    // First upload fails
    mockMatrixUtils.setUploadContentInterceptor(async () => {
      throw new Error('Upload failed');
    });

    await attachFileFromRealm('person.gts');
    await waitFor(
      `[data-test-attached-file="${testRealmURL}person.gts"][data-test-file-upload-status="error"]`,
    );

    // After failure, retry button should be available on the file pill
    assert
      .dom(
        `[data-test-attached-file="${testRealmURL}person.gts"] [data-test-file-retry-btn]`,
      )
      .exists('failed file pill should have a retry button');

    // Set up blocking interceptor for retry so we can observe "uploading" state
    let retry = blockMatrixUploads();

    // Don't await — retry triggers startFileUpload which blocks settled()
    click(
      `[data-test-attached-file="${testRealmURL}person.gts"] [data-test-file-retry-btn]`,
    );

    try {
      await waitForUploadingPill(retry, `${testRealmURL}person.gts`, {
        stopEarly: false,
      });

      assert
        .dom(
          `[data-test-attached-file="${testRealmURL}person.gts"][data-test-file-upload-status="uploading"]`,
        )
        .exists('file should go back to uploading state after retry');
    } finally {
      retry.release();
    }
    await settled();
  });

  test('removing a file with failed upload unblocks send when text is present', async function (assert) {
    setCardInOperatorModeState(`${testRealmURL}Person/fadhlan`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await openAiAssistant();

    mockMatrixUtils.setUploadContentInterceptor(async () => {
      throw new Error('Upload failed');
    });

    await attachFileFromRealm('person.gts');
    await waitFor(
      `[data-test-attached-file="${testRealmURL}person.gts"][data-test-file-upload-status="error"]`,
    );

    await fillIn('[data-test-message-field]', 'text with failed file');

    // Send should be disabled because of the failed file upload
    assert
      .dom(
        `[data-test-attached-file="${testRealmURL}person.gts"][data-test-file-upload-status="error"]`,
      )
      .exists('file pill shows error status');
    assert
      .dom('[data-test-send-message-btn]')
      .isDisabled('send is disabled due to failed file upload');

    // Remove the failed file
    mockMatrixUtils.setUploadContentInterceptor(undefined);
    await click(
      `[data-test-attached-file="${testRealmURL}person.gts"] [data-test-remove-file-btn]`,
    );

    // With the failed file removed and text present, send should be enabled
    assert
      .dom('[data-test-send-message-btn]')
      .isEnabled('send is enabled after removing the failed file');
    assert
      .dom('[data-test-send-message-btn]')
      .hasAttribute(
        'data-test-can-send-msg',
        '',
        'canSend is true when only text remains',
      );
  });

  test('attachment order is preserved in outgoing message event', async function (assert) {
    setCardInOperatorModeState(`${testRealmURL}Person/fadhlan`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    let roomId = await openAiAssistant();

    // Attach person.gts first, then pet.gts second
    await attachFileFromRealm('person.gts');
    await attachFileFromRealm('pet.gts');
    await waitFor(
      `[data-test-attached-file="${testRealmURL}person.gts"][data-test-file-upload-status="complete"]`,
    );
    await waitFor(
      `[data-test-attached-file="${testRealmURL}pet.gts"][data-test-file-upload-status="complete"]`,
    );

    await fillIn('[data-test-message-field]', 'message with ordered files');
    await click('[data-test-send-message-btn]');

    let events = mockMatrixUtils.getRoomEvents(roomId);
    let sentEvent = events.find(
      (e: any) =>
        e.type === 'm.room.message' &&
        e.content?.body === 'message with ordered files',
    );

    assert.ok(sentEvent, 'sent event exists');

    let rawData = (sentEvent as any)?.content?.data;
    let data = typeof rawData === 'string' ? JSON.parse(rawData) : rawData;
    let attachedFiles = data?.attachedFiles;
    assert.ok(attachedFiles, 'event has attachedFiles');
    assert.strictEqual(
      attachedFiles?.length,
      2,
      'two files are attached in the event',
    );
    assert.ok(
      attachedFiles?.[0]?.sourceUrl?.endsWith('person.gts'),
      'first attached file is person.gts (preserving attachment order)',
    );
    assert.ok(
      attachedFiles?.[1]?.sourceUrl?.endsWith('pet.gts'),
      'second attached file is pet.gts (preserving attachment order)',
    );
  });
});
