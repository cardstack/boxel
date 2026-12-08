import { click, render } from '@ember/test-helpers';

import { getService } from '@universal-ember/test-support';
import FromElsewhere from 'ember-elsewhere/components/from-elsewhere';
import { module, test } from 'qunit';

import AttachedFileDropdownMenu from '@cardstack/host/components/ai-assistant/attached-file-dropdown-menu';

import {
  testRealmURL,
  setupIntegrationTestRealm,
  setupLocalIndexing,
} from '../../../helpers';
import { setupMockMatrix } from '../../../helpers/mock-matrix';
import { setupRenderingTest } from '../../../helpers/setup';

import type { FileDef } from '@cardstack/base/file-api';

module(
  'Integration | Component | ai-assistant/attached-file-dropdown-menu',
  function (hooks) {
    setupRenderingTest(hooks);
    setupLocalIndexing(hooks);

    let mockMatrixUtils = setupMockMatrix(hooks, {
      loggedInAs: '@testuser:localhost',
      activeRealms: [testRealmURL],
    });

    let clipboardWrites: string[];
    let restoredSources: string[];
    let originalWriteText: typeof navigator.clipboard.writeText;

    hooks.beforeEach(async function () {
      await setupIntegrationTestRealm({ mockMatrixUtils, contents: {} });

      clipboardWrites = [];
      restoredSources = [];
      originalWriteText = navigator.clipboard.writeText;
      navigator.clipboard.writeText = async (text: string) => {
        clipboardWrites.push(text);
      };
      let cardService = getService('card-service');
      cardService.saveSource = (async (url: URL) => {
        restoredSources.push(url.href);
      }) as unknown as typeof cardService.saveSource;
      getService('matrix-service').fetchMatrixHostedFile = async (
        url: string,
      ) => {
        throw new Error(`Not a Matrix media URL: ${url}`);
      };
    });

    hooks.afterEach(function () {
      navigator.clipboard.writeText = originalWriteText;
    });

    test('submitted content that fails to download is neither copied nor restored', async function (assert) {
      let file = {
        name: 'notes.txt',
        sourceUrl: `${testRealmURL}notes.txt`,
        url: 'https://files.example.test/notes.txt',
      } as FileDef;

      await render(
        <template>
          <AttachedFileDropdownMenu @file={{file}} @isNewFile={{false}} />
          <FromElsewhere @name='modal-elsewhere' />
        </template>,
      );

      await click('[data-test-attached-file-dropdown-button="notes.txt"]');
      await click('[data-test-boxel-menu-item-text="Copy Submitted Content"]');
      await click('[data-test-attached-file-dropdown-button="notes.txt"]');
      await click(
        '[data-test-boxel-menu-item-text="Restore Submitted Content"]',
      );
      await click('[data-test-confirm-restore-button]');

      assert.deepEqual(clipboardWrites, [], 'nothing is copied');
      assert.deepEqual(restoredSources, [], 'nothing is restored');
    });
  },
);
