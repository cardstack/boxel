import { click, fillIn, waitFor } from '@ember/test-helpers';

import { getService } from '@universal-ember/test-support';
import { module, test } from 'qunit';
import { TrackedObject } from 'tracked-built-ins';

import ENV from '@cardstack/host/config/environment';
import type RealmService from '@cardstack/host/services/realm';
import { HostURLRequestError } from '@cardstack/host/services/realm-server';

import {
  realmConfigCardJSON,
  testRealmURL,
  visitOperatorMode,
} from '../helpers';

import { SPACE_URL, VIEWABLE } from '../helpers/fake-host-urls';
import { openManager, setupHostURLManager } from '../helpers/host-url-manager';
import { TEST_CLOCK_INSTANT } from '../helpers/test-clock';

import type { FakeHostURLs } from '../helpers/fake-host-urls';

// The UI builds site-name URLs from these domains, which are the same in the
// test build.
const spaceDomain = ENV.publishedRealmBoxelSpaceDomain;
const siteDomain = ENV.publishedRealmBoxelSiteDomain;

module('Acceptance | host URL manager', function (hooks) {
  let state = setupHostURLManager(
    hooks,
    realmConfigCardJSON({ name: 'Test Workspace B' }),
  );
  let fake: FakeHostURLs;
  hooks.beforeEach(function () {
    fake = state.fake;
  });

  test('the publish dialog is the host URL manager, with no progress or "last published" UI', async function (assert) {
    await openManager();
    assert.dom('[data-test-publish-realm-button]').hasText('Host URLs');
    assert.dom('[data-test-publish-realm-modal]').doesNotExist();
    assert
      .dom('[data-test-host-url-manager]')
      .hasAttribute('aria-label', 'Host URLs for Test Workspace B');
    assert
      .dom('[data-test-host-url-manager-realm]')
      .containsText(
        'Test Workspace B',
        'the dialog shows which realm it is for',
      );
    assert.dom('[data-test-publish-button]').doesNotExist();
    assert.dom('[data-test-last-published-at]').doesNotExist();
    assert.dom('[data-test-publish-progress-status]').doesNotExist();
    assert.dom('[data-test-unlisted-link-checkbox]').doesNotExist();
    assert
      .dom('[data-test-mounted-at]')
      .doesNotExist('the empty Mounted at section is hidden');
    assert
      .dom('[data-test-mount-targets]')
      .containsText('Mount at', 'mounting is step 2');
    assert.dom('[data-test-visitor-access-opens-at-once]').exists();
    assert.dom('[data-test-home-page-viewable]').exists();
    assert
      .dom('[data-test-visibility-note]')
      .containsText(
        'a linked card they can’t read, in this workspace or another, is left out',
      );
  });

  test('with no card open, the Host URLs button is disabled, so it can’t act on a fallback realm', async function (assert) {
    await visitOperatorMode({ submode: 'host', trail: [] });
    assert.dom('[data-test-publish-realm-button]').isDisabled();
    assert.dom('[data-test-host-url-manager]').doesNotExist();
  });

  test("offers the Boxel Space URL in the realm owner's Space, which the server gives", async function (assert) {
    let ownerSpaceURL = `https://realm-owner.${spaceDomain}/test/`;
    fake.boxelSpaceURL = ownerSpaceURL;
    await openManager();
    assert
      .dom('[data-test-mount-target="boxel-space"]')
      .containsText(ownerSpaceURL.replace('https://', ''));

    await click('[data-test-mount="boxel-space"]');
    await waitFor(`[data-test-host-url="${ownerSpaceURL}"]`);
    assert.deepEqual(fake.calls, [`mount ${ownerSpaceURL}`]);
  });

  test('offers no Boxel Space target when the server gives no Boxel Space URL', async function (assert) {
    fake.boxelSpaceURL = undefined;
    await openManager();
    assert.dom('[data-test-mount-target="boxel-space"]').doesNotExist();
  });

  test('mounts the realm in the Boxel Space, and lists the host URL as canonical', async function (assert) {
    await openManager();
    assert
      .dom('[data-test-mount-target="boxel-space"]')
      .containsText(SPACE_URL.replace('https://', ''));
    assert
      .dom('[data-test-mount-target="boxel-space"]')
      .doesNotContainText('https://', 'the URL is shown without its scheme');

    await click('[data-test-mount="boxel-space"]');
    await waitFor(`[data-test-host-url="${SPACE_URL}"]`);

    assert.deepEqual(fake.calls, [`mount ${SPACE_URL}`]);
    assert
      .dom(`[data-test-host-url="${SPACE_URL}"] a`)
      .hasAttribute('href', SPACE_URL);
    assert
      .dom(`[data-test-host-url="${SPACE_URL}"] a`)
      .containsText(
        SPACE_URL.replace('https://', ''),
        'the link shows the URL without its scheme',
      );
    assert
      .dom(`[data-test-host-url="${SPACE_URL}"] a`)
      .hasAttribute('target', '_blank', 'the link opens in a new tab');
    assert
      .dom(`[data-test-host-url="${SPACE_URL}"] a`)
      .containsText('(opens in a new tab)');
    assert
      .dom(`[data-test-host-url="${SPACE_URL}"] [data-test-host-url-canonical]`)
      .exists('the first host URL is canonical');
    assert
      .dom('[data-test-mount-target="boxel-space"]')
      .doesNotExist('a mounted address is not offered again');
  });

  test('shows the reason the server refuses a mount', async function (assert) {
    fake.refusal = 'A Boxel Space host URL must be in the realm owner’s Space';
    await openManager();
    await click('[data-test-mount="boxel-space"]');
    await waitFor('[data-test-mount-error="boxel-space"]');
    assert.dom('[data-test-mount-error="boxel-space"]').hasText(fake.refusal);
  });

  test('hides the "Mount at" section when there is nowhere left to mount', async function (assert) {
    let siteURL = `https://shop.${siteDomain}/`;
    fake.claimedDomain = {
      id: 'claim-1',
      hostname: `shop.${siteDomain}`,
      subdomain: 'shop',
      sourceRealmURL: testRealmURL,
    };
    fake.hostURLs = [
      { id: 'a', url: SPACE_URL, kind: 'boxel-space', isCanonical: true },
      { id: 'b', url: siteURL, kind: 'site-name', isCanonical: false },
    ];
    await openManager();
    assert.dom(`[data-test-host-url="${siteURL}"]`).exists();
    assert.dom('[data-test-mount-targets]').doesNotExist();
    assert.dom('[data-test-mount-target]').doesNotExist();
  });

  test('marks another host URL canonical', async function (assert) {
    fake.hostURLs = [
      { id: 'a', url: SPACE_URL, kind: 'boxel-space', isCanonical: true },
      {
        id: 'b',
        url: `https://shop.${siteDomain}/`,
        kind: 'site-name',
        isCanonical: false,
      },
    ];
    await openManager();
    await click(`[data-test-make-canonical="https://shop.${siteDomain}/"]`);
    await waitFor(
      `[data-test-host-url="https://shop.${siteDomain}/"] [data-test-host-url-canonical]`,
    );
    assert.deepEqual(fake.calls, ['canonical b']);
    assert
      .dom(`[data-test-host-url="${SPACE_URL}"] [data-test-host-url-canonical]`)
      .doesNotExist();
  });

  test('to unmount the canonical host URL with one other, says that one becomes canonical, then makes it so', async function (assert) {
    let shopURL = `https://shop.${siteDomain}/`;
    fake.hostURLs = [
      { id: 'a', url: SPACE_URL, kind: 'boxel-space', isCanonical: true },
      { id: 'b', url: shopURL, kind: 'site-name', isCanonical: false },
    ];
    await openManager();
    await click(`[data-test-unmount-host-url="${SPACE_URL}"]`);

    assert
      .dom(`[data-test-confirm-unmount="${SPACE_URL}"]`)
      .isFocused('focus moves to the confirmation');
    assert
      .dom('[data-test-new-canonical]')
      .doesNotExist('there is no choice to ask about');
    assert
      .dom('[data-test-new-canonical-note]')
      .containsText(`shop.${siteDomain}/ becomes the canonical host URL`);
    assert.deepEqual(
      fake.calls,
      [],
      'nothing changes before the user confirms',
    );

    await click('[data-test-confirm-unmount-button]');
    await waitFor(`[data-test-host-url="${SPACE_URL}"]`, { count: 0 });

    assert.deepEqual(fake.calls, ['canonical b', 'unmount a']);
    assert
      .dom(`[data-test-host-url="${shopURL}"] [data-test-host-url-canonical]`)
      .exists();
    assert
      .dom('[data-test-host-url-toaster] [data-test-pretui-toast-item]')
      .containsText(`shop.${siteDomain}/ is now the canonical host URL`);
  });

  test('unmounting a canonical site name host URL frees the name, and the manager offers to claim one again', async function (assert) {
    let shopURL = `https://shop.${siteDomain}/`;
    fake.claimedDomain = {
      id: 'claim-1',
      hostname: `shop.${siteDomain}`,
      subdomain: 'shop',
      sourceRealmURL: testRealmURL,
    };
    fake.hostURLs = [
      { id: 'a', url: shopURL, kind: 'site-name', isCanonical: true },
      { id: 'b', url: SPACE_URL, kind: 'boxel-space', isCanonical: false },
    ];
    await openManager();
    await click(`[data-test-unmount-host-url="${shopURL}"]`);
    assert
      .dom(`[data-test-confirm-unmount="${shopURL}"]`)
      .containsText('anyone can claim it');
    await click('[data-test-confirm-unmount-button]');
    await waitFor(`[data-test-host-url="${shopURL}"]`, { count: 0 });

    assert.deepEqual(fake.calls, ['canonical b', 'unmount a']);
    assert
      .dom('[data-test-mount-target="site-name"]')
      .doesNotExist('the freed name is not offered for mounting');
    assert.dom('[data-test-mount-target="site-name-claim"]').exists();
  });

  test('to unmount the canonical host URL with several others, asks for the new canonical one first', async function (assert) {
    let shopURL = `https://shop.${siteDomain}/`;
    let storeURL = `https://store.${siteDomain}/`;
    fake.hostURLs = [
      { id: 'a', url: SPACE_URL, kind: 'boxel-space', isCanonical: true },
      { id: 'b', url: shopURL, kind: 'site-name', isCanonical: false },
      { id: 'c', url: storeURL, kind: 'custom-domain', isCanonical: false },
    ];
    await openManager();
    await click(`[data-test-unmount-host-url="${SPACE_URL}"]`);

    assert
      .dom(`[data-test-host-url="${SPACE_URL}"] [data-test-confirm-unmount]`)
      .exists('the chooser opens in the row being unmounted');
    assert.deepEqual(fake.calls, [], 'nothing is removed yet');
    assert.dom('[data-test-confirm-unmount-button]').isDisabled();

    assert
      .dom('[data-test-new-canonical] input[type="radio"]')
      .exists({ count: 2 }, 'only the other host URLs are offered');
    await click('[data-test-new-canonical] input[value="b"]');
    await click('[data-test-confirm-unmount-button]');
    await waitFor(`[data-test-host-url="${SPACE_URL}"]`, { count: 0 });

    assert.deepEqual(fake.calls, ['canonical b', 'unmount a']);
    assert
      .dom(`[data-test-host-url="${shopURL}"] [data-test-host-url-canonical]`)
      .exists();
    assert.dom('[data-test-confirm-unmount]').doesNotExist();
    assert
      .dom('[data-test-host-url-toaster] [data-test-pretui-toast-item]')
      .containsText(`shop.${siteDomain}/ is now the canonical host URL`);
  });

  test('unmounts the only host URL once the user confirms it', async function (assert) {
    fake.hostURLs = [
      { id: 'a', url: SPACE_URL, kind: 'boxel-space', isCanonical: true },
    ];
    await openManager();
    await click(`[data-test-unmount-host-url="${SPACE_URL}"]`);
    assert
      .dom(`[data-test-confirm-unmount="${SPACE_URL}"]`)
      .containsText('stops serving this workspace at once');
    assert.dom('[data-test-new-canonical-note]').doesNotExist();
    await click('[data-test-confirm-unmount-button]');
    await waitFor('[data-test-mount="boxel-space"]');
    assert.deepEqual(fake.calls, ['unmount a']);
  });

  test('a cancelled unmount changes nothing', async function (assert) {
    fake.hostURLs = [
      { id: 'a', url: SPACE_URL, kind: 'boxel-space', isCanonical: true },
    ];
    await openManager();
    await click(`[data-test-unmount-host-url="${SPACE_URL}"]`);
    await click('[data-test-cancel-unmount]');
    assert.dom('[data-test-confirm-unmount]').doesNotExist();
    assert.dom(`[data-test-host-url="${SPACE_URL}"]`).exists();
    assert.deepEqual(fake.calls, []);
  });

  test('when the list can’t be read after an unmount, still says the host URL was unmounted', async function (assert) {
    let shopURL = `https://shop.${siteDomain}/`;
    fake.hostURLs = [
      { id: 'a', url: SPACE_URL, kind: 'boxel-space', isCanonical: true },
      { id: 'b', url: shopURL, kind: 'site-name', isCanonical: false },
    ];
    let realmServer = getService('realm-server') as any;
    let fakeUnmount = realmServer.unmountHostURL;
    let fakeList = realmServer.listHostURLs;
    realmServer.unmountHostURL = async (id: string) => {
      await fakeUnmount(id);
      realmServer.listHostURLs = async () => {
        throw new HostURLRequestError(503, 'The host URLs could not be read');
      };
    };
    try {
      await openManager();
      await click(`[data-test-unmount-host-url="${SPACE_URL}"]`);
      await click('[data-test-confirm-unmount-button]');
      await waitFor(
        '[data-test-host-url-toaster] [data-test-pretui-toast-item]',
      );

      assert.deepEqual(fake.calls, ['canonical b', 'unmount a']);
      assert
        .dom('[data-test-host-url-toaster] [data-test-pretui-toast-item]')
        .containsText('which was unmounted');
    } finally {
      realmServer.unmountHostURL = fakeUnmount;
      realmServer.listHostURLs = fakeList;
    }
  });

  test('when the unmount is refused after the canonical host URL moved, says both', async function (assert) {
    let shopURL = `https://shop.${siteDomain}/`;
    fake.hostURLs = [
      { id: 'a', url: SPACE_URL, kind: 'boxel-space', isCanonical: true },
      { id: 'b', url: shopURL, kind: 'site-name', isCanonical: false },
    ];
    let realmServer = getService('realm-server') as any;
    let fakeUnmount = realmServer.unmountHostURL;
    realmServer.unmountHostURL = async () => {
      throw new HostURLRequestError(422, 'The host URL could not be unmounted');
    };
    try {
      await openManager();
      await click(`[data-test-unmount-host-url="${SPACE_URL}"]`);
      await click('[data-test-confirm-unmount-button]');
      await waitFor(`[data-test-host-url-error="${SPACE_URL}"]`);

      assert.dom('[data-test-confirm-unmount]').doesNotExist();
      assert
        .dom(`[data-test-host-url-error="${SPACE_URL}"]`)
        .hasText('The host URL could not be unmounted');
      assert
        .dom(`[data-test-host-url="${shopURL}"] [data-test-host-url-canonical]`)
        .exists('the list shows the canonical host URL moved');
      assert
        .dom('[data-test-host-url-toaster] [data-test-pretui-toast-item]')
        .containsText('which was not unmounted');
    } finally {
      realmServer.unmountHostURL = fakeUnmount;
    }
  });

  test('each opening of the dialog checks the home page again', async function (assert) {
    fake.homePage = {
      homeCardId: `${testRealmURL}index`,
      homeCardReadable: false,
      homeCardStatus: 401,
      unloadableModules: [],
      anonymousCanView: false,
    };
    await openManager();
    assert.dom('[data-test-home-page-not-viewable]').exists();

    fake.homePage = VIEWABLE;
    await click('[data-test-host-url-manager] [data-test-close-modal]');
    await click('[data-test-publish-realm-button]');
    await waitFor('[data-test-home-page-viewable]');
    assert.dom('[data-test-mount="boxel-space"]').isNotDisabled();
  });

  test('a failed load offers a retry', async function (assert) {
    let realmServer = getService('realm-server') as any;
    let fakeList = realmServer.listHostURLs;
    realmServer.listHostURLs = async () => {
      throw new Error('The realm server is unreachable');
    };
    try {
      await visitOperatorMode({
        submode: 'host',
        trail: [`${testRealmURL}Person/1.json`],
      });
      await click('[data-test-publish-realm-button]');
      await waitFor('[data-test-host-urls-load-error]');
      assert
        .dom('[data-test-host-urls-load-error]')
        .containsText('The realm server is unreachable');
      assert
        .dom('[data-test-mount-targets]')
        .doesNotExist('nothing is shown as if the load had worked');

      realmServer.listHostURLs = fakeList;
      await click('[data-test-host-urls-retry]');
      await waitFor('[data-test-visibility-note]');
      assert.dom('[data-test-host-urls-load-error]').doesNotExist();
      assert.dom('[data-test-mount-targets]').exists();
    } finally {
      realmServer.listHostURLs = fakeList;
    }
  });

  test('when visitors who are not signed in can’t view the home page, says why and blocks mounting until something is opened to them', async function (assert) {
    fake.homePage = {
      homeCardId: `${testRealmURL}index`,
      homeCardReadable: false,
      homeCardStatus: 401,
      unloadableModules: [{ url: `${testRealmURL}home`, status: 401 }],
      anonymousCanView: false,
    };
    await openManager();
    assert.dom('[data-test-home-page-not-viewable]').exists();
    assert
      .dom('[data-test-unloadable-modules]')
      .containsText(`${testRealmURL}home`);
    assert.dom('[data-test-mount="boxel-space"]').isDisabled();

    await waitFor('[data-test-visitor-access-current]');
    await click('[data-test-pretui-radio-option="everyone"] input');
    fake.homePage = VIEWABLE;
    await click('[data-test-visitor-access-save]');
    await waitFor('[data-test-home-page-viewable]');
    assert.true(fake.calls.includes('everyone can read'));
    assert.dom('[data-test-mount="boxel-space"]').isNotDisabled();
  });

  test('when the realm’s root redirects, says so and offers no choice of what visitors see', async function (assert) {
    fake.homePage = {
      homeCardId: `${testRealmURL}index`,
      homeCardReadable: true,
      homeCardStatus: 200,
      unloadableModules: [],
      anonymousCanView: false,
      redirectTo: 'https://example.test/elsewhere',
    };
    await openManager();
    assert
      .dom('[data-test-home-page-not-viewable]')
      .containsText('https://example.test/elsewhere');
    assert.dom('[data-test-mount="boxel-space"]').isDisabled();
    assert
      .dom('[data-test-visitor-access]')
      .doesNotExist('opening the realm would not stop the redirect');
  });

  test('lists the sites published with v1, each with Remove only', async function (assert) {
    let v1URL = `https://testuser.${spaceDomain}/old-copy/`;
    let realmService = getService('realm') as RealmService;
    await realmService.ensureRealmMeta(testRealmURL);
    let resource = (realmService as any).realms.get(testRealmURL);
    let previousInfo = resource.info;
    resource.info = new TrackedObject({
      ...previousInfo,
      lastPublishedAt: { [v1URL]: String(TEST_CLOCK_INSTANT) },
    });
    try {
      await openManager();
      assert.dom(`[data-test-v1-site="${v1URL}"]`).exists();
      assert
        .dom(`[data-test-v1-site="${v1URL}"] button`)
        .exists({ count: 1 }, 'the only action is Remove');

      await click(`[data-test-remove-v1-site="${v1URL}"]`);
      assert.deepEqual(
        fake.calls,
        [],
        'nothing is removed before the user confirms',
      );
      await click('[data-test-confirm-remove-v1-site-button]');
      await waitFor(`[data-test-v1-site="${v1URL}"]`, { count: 0 });
      assert.deepEqual(fake.calls, [`unpublish ${v1URL}`]);
    } finally {
      resource.info = previousInfo;
    }
  });

  test('shows why a site published with v1 could not be removed, and keeps it listed', async function (assert) {
    let v1URL = `https://testuser.${spaceDomain}/old-copy/`;
    let realmServer = getService('realm-server') as any;
    let originalUnpublish = realmServer.unpublishRealm;
    realmServer.unpublishRealm = async () => {
      throw new Error('The realm server could not remove the site');
    };
    let realmService = getService('realm') as RealmService;
    await realmService.ensureRealmMeta(testRealmURL);
    let resource = (realmService as any).realms.get(testRealmURL);
    let previousInfo = resource.info;
    resource.info = new TrackedObject({
      ...previousInfo,
      lastPublishedAt: { [v1URL]: String(TEST_CLOCK_INSTANT) },
    });
    try {
      await openManager();
      await click(`[data-test-remove-v1-site="${v1URL}"]`);
      await click('[data-test-confirm-remove-v1-site-button]');
      await waitFor(`[data-test-v1-site-error="${v1URL}"]`);
      assert
        .dom(`[data-test-v1-site-error="${v1URL}"]`)
        .containsText('could not remove the site');
      assert.dom(`[data-test-v1-site="${v1URL}"]`).exists();
    } finally {
      realmServer.unpublishRealm = originalUnpublish;
      resource.info = previousInfo;
    }
  });

  // Runs `fn` with the test realm's info listing these sites published with
  // v1, as the realm server reports them in `lastPublishedAt`.
  async function withV1Sites(urls: string[], fn: () => Promise<void>) {
    let realmService = getService('realm') as RealmService;
    await realmService.ensureRealmMeta(testRealmURL);
    let resource = (realmService as any).realms.get(testRealmURL);
    let previousInfo = resource.info;
    resource.info = new TrackedObject({
      ...previousInfo,
      lastPublishedAt: Object.fromEntries(
        urls.map((url) => [url, String(TEST_CLOCK_INSTANT)]),
      ),
    });
    try {
      await fn();
    } finally {
      resource.info = previousInfo;
    }
  }

  const NOT_VIEWABLE = {
    ...VIEWABLE,
    homeCardReadable: false,
    homeCardStatus: 401,
    anonymousCanView: false,
  };

  test('a v1 site that can keep its address waits for step 1, and its address is offered only as its migration', async function (assert) {
    fake.homePage = NOT_VIEWABLE;
    fake.v1Sites = [{ url: SPACE_URL, canKeepAddress: true }];
    await withV1Sites([SPACE_URL], async () => {
      await openManager();
      assert
        .dom('[data-test-v1-notice]')
        .containsText('This workspace has a site published the old way')
        .containsText('migrate your site:')
        .containsText('Your old site keeps working as it is.');
      assert.dom('[data-test-v1-step-done]').doesNotExist();
      assert.dom(`[data-test-migrate-v1-site="${SPACE_URL}"]`).isDisabled();
      assert.dom(`[data-test-v1-site-needs-step-1="${SPACE_URL}"]`).exists();
      assert
        .dom('[data-test-mounted-at]')
        .doesNotExist('the empty Mounted at section is hidden');
      assert
        .dom('[data-test-mount-targets]')
        .isNotVisible('mounting at a new address is folded away');
      await click('[data-test-mount-at-new-address]');
      assert.dom('[data-test-mount-targets]').isVisible();
      assert
        .dom('[data-test-mount-at-new-address]')
        .hasAttribute('aria-expanded', 'true');
      assert
        .dom('[data-test-mount-target="boxel-space"]')
        .doesNotExist('the copy’s address is offered as its migration');
    });
  });

  test('migrates a v1 site to its address, and lists the address as mounted', async function (assert) {
    fake.v1Sites = [{ url: SPACE_URL, canKeepAddress: true }];
    await withV1Sites([SPACE_URL], async () => {
      await openManager();
      assert.dom('[data-test-v1-step-done]').exists();
      assert.dom(`[data-test-migrate-v1-site="${SPACE_URL}"]`).isEnabled();

      await click(`[data-test-migrate-v1-site="${SPACE_URL}"]`);
      assert
        .dom(`[data-test-confirm-migrate-v1-site="${SPACE_URL}"]`)
        .containsText('the old copy is deleted. This can’t be undone.');
      assert.deepEqual(fake.calls, [], 'nothing changes before the confirm');
      await click('[data-test-cancel-migrate-v1-site]');
      assert.dom('[data-test-confirm-migrate-v1-site]').doesNotExist();
      assert.deepEqual(fake.calls, [], 'a canceled migration changes nothing');

      await click(`[data-test-migrate-v1-site="${SPACE_URL}"]`);
      await click('[data-test-confirm-migrate-v1-site-button]');
      await waitFor(`[data-test-host-url="${SPACE_URL}"]`);
      await waitFor(`[data-test-v1-site="${SPACE_URL}"]`, { count: 0 });
      assert.deepEqual(fake.calls, [`migrate ${SPACE_URL}`]);
      assert
        .dom(
          `[data-test-host-url="${SPACE_URL}"] [data-test-host-url-canonical]`,
        )
        .exists();
      assert.dom('[data-test-v1-notice]').doesNotExist();
      assert
        .dom('[data-test-visibility-note]')
        .doesNotExist('what visitors can see was chosen in step 1');
    });
  });

  test('a v1 site migrated beside a canonical host URL says its pages will redirect there', async function (assert) {
    let siteURL = `https://shop.${siteDomain}/`;
    fake.hostURLs = [
      { id: 'a', url: SPACE_URL, kind: 'boxel-space', isCanonical: true },
    ];
    fake.v1Sites = [{ url: siteURL, canKeepAddress: true }];
    await withV1Sites([siteURL], async () => {
      await openManager();
      assert
        .dom(`[data-test-v1-site-redirect-note="${siteURL}"]`)
        .containsText(SPACE_URL.replace('https://', ''));
      assert.dom('[data-test-v1-notice]').doesNotExist();
      assert
        .dom('[data-test-v1-still-notice]')
        .containsText('This workspace still has a site published the old way')
        .containsText('Press Migrate site to move it to the new way too.');
      assert
        .dom('[data-test-visibility-note]')
        .doesNotExist('what visitors can see is chosen once mounted');
      assert
        .dom('[data-test-mount-targets]')
        .containsText('Add another address');
    });
  });

  test('a mounted workspace whose home page visitors can’t view shows what visitors can see, to fix it', async function (assert) {
    fake.homePage = NOT_VIEWABLE;
    fake.hostURLs = [
      { id: 'a', url: SPACE_URL, kind: 'boxel-space', isCanonical: true },
    ];
    await openManager();
    assert.dom(`[data-test-host-url="${SPACE_URL}"]`).exists();
    assert.dom('[data-test-home-page-not-viewable]').exists();
    assert
      .dom('[data-test-visitor-access-opens-at-once]')
      .doesNotExist('the steps are numbered only before mounting');
  });

  test('shows why a migration was refused, and keeps the v1 site listed', async function (assert) {
    fake.v1Sites = [{ url: SPACE_URL, canKeepAddress: true }];
    let refusal = 'Another realm is mounted at the address';
    fake.refusal = refusal;
    await withV1Sites([SPACE_URL], async () => {
      await openManager();
      await click(`[data-test-migrate-v1-site="${SPACE_URL}"]`);
      await click('[data-test-confirm-migrate-v1-site-button]');
      await waitFor(`[data-test-v1-site-error="${SPACE_URL}"]`);
      assert.dom(`[data-test-v1-site-error="${SPACE_URL}"]`).hasText(refusal);
      assert.dom(`[data-test-v1-site="${SPACE_URL}"]`).exists();
    });
  });

  test('a v1 site that can’t keep its address gets no Migrate site, and says what to do instead', async function (assert) {
    let unlistedURL = `https://testuser.${spaceDomain}/k3j4h5g6/`;
    fake.v1Sites = [{ url: unlistedURL, canKeepAddress: false }];
    await withV1Sites([unlistedURL], async () => {
      await openManager();
      assert.dom(`[data-test-migrate-v1-site="${unlistedURL}"]`).doesNotExist();
      assert
        .dom(`[data-test-v1-site-cannot-keep-address="${unlistedURL}"]`)
        .containsText('can’t carry over');
      assert
        .dom('[data-test-v1-notice-cannot-keep]')
        .containsText('mount the workspace at a new address');
      assert.dom('[data-test-v1-step="1"]').doesNotExist();
    });
  });

  test('with several v1 sites, the notice reads for all of them and each site has its own Migrate site', async function (assert) {
    let siteURL = `https://shop.${siteDomain}/`;
    let unlistedURL = `https://testuser.${spaceDomain}/k3j4h5g6/`;
    fake.v1Sites = [
      { url: SPACE_URL, canKeepAddress: true },
      { url: siteURL, canKeepAddress: true },
      { url: unlistedURL, canKeepAddress: false },
    ];
    await withV1Sites([SPACE_URL, siteURL, unlistedURL], async () => {
      await openManager();
      assert
        .dom('[data-test-v1-notice]')
        .containsText('This workspace has sites published the old way')
        .containsText('migrate your sites:')
        .containsText('Your old sites keep working as they are.');
      assert.dom('[data-test-migrate-v1-site]').exists({ count: 2 });
      assert
        .dom(`[data-test-v1-site-cannot-keep-address="${unlistedURL}"]`)
        .exists();
    });
  });

  test('claims a site name and mounts the realm there', async function (assert) {
    let realmServer = getService('realm-server') as any;
    let claimed: string[] = [];
    let originalClaim = realmServer.claimBoxelDomain;
    realmServer.claimBoxelDomain = async (_: string, hostname: string) => {
      claimed.push(hostname);
      realmServer.fetchBoxelClaimedDomain = async () => ({
        id: 'claim-1',
        hostname,
        subdomain: 'shop',
        sourceRealmURL: testRealmURL,
      });
    };
    try {
      await openManager();
      await fillIn('[data-test-site-name-input]', 'shop');
      await click('[data-test-claim-site-name]');
      await waitFor(`[data-test-host-url="https://shop.${siteDomain}/"]`);
      assert.deepEqual(claimed, [`shop.${siteDomain}`]);
      assert.deepEqual(fake.calls, [`mount https://shop.${siteDomain}/`]);
    } finally {
      realmServer.claimBoxelDomain = originalClaim;
    }
  });

  test('claims a site name with the port of a site domain that has one', async function (assert) {
    let realmServer = getService('realm-server') as any;
    let claimed: string[] = [];
    let originalClaim = realmServer.claimBoxelDomain;
    let originalSiteDomain = ENV.publishedRealmBoxelSiteDomain;
    ENV.publishedRealmBoxelSiteDomain = 'sites.localhost:4201';
    realmServer.claimBoxelDomain = async (_: string, hostname: string) => {
      claimed.push(hostname);
      realmServer.fetchBoxelClaimedDomain = async () => ({
        id: 'claim-1',
        hostname,
        subdomain: 'shop',
        sourceRealmURL: testRealmURL,
      });
    };
    try {
      await openManager();
      await fillIn('[data-test-site-name-input]', 'shop');
      await click('[data-test-claim-site-name]');
      await waitFor(
        '[data-test-host-url="https://shop.sites.localhost:4201/"]',
      );
      assert.deepEqual(claimed, ['shop.sites.localhost:4201']);
    } finally {
      realmServer.claimBoxelDomain = originalClaim;
      ENV.publishedRealmBoxelSiteDomain = originalSiteDomain;
    }
  });

  test('shows no routing-rule warning when no rule points to a missing card', async function (assert) {
    await openManager();
    assert
      .dom('[data-test-host-url-manager] [data-test-dangling-routing-warning]')
      .doesNotExist();
  });
});

module(
  'Acceptance | host URL manager | dangling routing rule',
  function (hooks) {
    // A `/gone` routing rule, and a `/old` child route under `/docs`, whose
    // target cards were never created, so their `instance` links dangle. The
    // `/person` rule's card exists, so it doesn't dangle.
    setupHostURLManager(
      hooks,
      JSON.stringify({
        data: {
          type: 'card',
          attributes: {
            cardInfo: { name: 'Test Workspace B' },
            hostRoutingRules: [
              { path: '/gone' },
              { path: '/docs', routes: [{ path: '/old' }] },
              { path: '/person' },
            ],
          },
          relationships: {
            'hostRoutingRules.0.instance': {
              links: { self: './does-not-exist' },
            },
            'hostRoutingRules.1.routes.0.instance': {
              links: { self: './also-missing' },
            },
            'hostRoutingRules.2.instance': {
              links: { self: './Person/1' },
            },
          },
          meta: {
            adoptsFrom: {
              module: '@cardstack/base/realm-config',
              name: 'RealmConfig',
            },
          },
        },
      }),
    );

    test('warns that a routing rule points to a missing card, with no host URL mounted', async function (assert) {
      await openManager();
      await waitFor(
        '[data-test-host-url-manager] [data-test-dangling-routing-warning]',
      );
      assert
        .dom('[data-test-host-url-manager] [data-test-mount-targets]')
        .exists();
      assert
        .dom(
          '[data-test-host-url-manager] [data-test-dangling-routing-rule="/gone"]',
        )
        .containsText('/gone', 'the warning names the rule’s path')
        .containsText(
          `${testRealmURL}does-not-exist`,
          'the warning names the missing card',
        );
      assert
        .dom(
          '[data-test-host-url-manager] [data-test-dangling-routing-rule="/docs/old"]',
        )
        .containsText(
          `${testRealmURL}also-missing`,
          'the warning names a child route by its full path',
        );
      assert
        .dom(
          '[data-test-host-url-manager] [data-test-dangling-routing-rule="/person"]',
        )
        .doesNotExist('a rule whose card exists is not listed');
    });
  },
);
