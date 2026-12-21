import { module, test } from 'qunit';

import {
  favoritesTileWidth,
  isHostedRealm,
  siteURLs,
  sortByCreatedAtDesc,
  unreachableRealmServersMessage,
  wallpaperImage,
} from '@cardstack/host/lib/workspace-list';

module('Unit | workspace list', function () {
  test('a realm is hosted once it has a host URL or a published copy', function (assert) {
    assert.true(
      isHostedRealm({
        hostURLs: [{ url: 'https://h.test/', isCanonical: true }],
        lastPublishedAt: null,
      }),
      'only a host URL',
    );
    assert.true(
      isHostedRealm({ lastPublishedAt: { 'https://a.test/': '1' } }),
      'only a published copy',
    );
    assert.false(isHostedRealm({ hostURLs: [], lastPublishedAt: {} }));
    assert.false(isHostedRealm({ lastPublishedAt: null }));
    assert.false(isHostedRealm({}));
  });

  test("a realm's sites are its canonical host URL, its other host URLs, then its published copies", function (assert) {
    let hostURLs = [
      { url: 'https://first.test/', isCanonical: false },
      { url: 'https://canonical.test/', isCanonical: true },
      { url: 'https://third.test/', isCanonical: false },
    ];
    let lastPublishedAt = {
      'https://older-copy.test/': '1',
      'https://newer-copy.test/': '2',
    };
    assert.deepEqual(siteURLs({ hostURLs }), [
      'https://canonical.test/',
      'https://first.test/',
      'https://third.test/',
    ]);
    assert.deepEqual(siteURLs({ lastPublishedAt }), [
      'https://newer-copy.test/',
      'https://older-copy.test/',
    ]);
    assert.deepEqual(siteURLs({ hostURLs, lastPublishedAt }), [
      'https://canonical.test/',
      'https://first.test/',
      'https://third.test/',
      'https://newer-copy.test/',
      'https://older-copy.test/',
    ]);
    assert.deepEqual(
      siteURLs({
        hostURLs: [
          { url: 'https://first.test/', isCanonical: true },
          { url: 'https://canonical.test/', isCanonical: false },
        ],
      }),
      ['https://first.test/', 'https://canonical.test/'],
      'another host URL marked canonical leads',
    );
    assert.deepEqual(
      siteURLs({
        hostURLs: [{ url: 'https://both.test/', isCanonical: true }],
        lastPublishedAt: { 'https://both.test/': '1' },
      }),
      ['https://both.test/'],
      'a copy at a host URL’s address is listed once',
    );
  });

  test('a wallpaper is a quoted CSS image, and none without a background', function (assert) {
    assert.strictEqual(
      wallpaperImage('https://a.test/bg (1).png'),
      'url("https://a.test/bg (1).png")',
    );
    assert.strictEqual(wallpaperImage(null), undefined);
    assert.strictEqual(wallpaperImage(''), undefined);
  });

  test('a default wallpaper is drawn from its small copy', function (assert) {
    assert.strictEqual(
      wallpaperImage(
        'https://boxel-images.boxel.ai/background-images/4k-silver-fur.jpg',
      ),
      'url("https://boxel-images.boxel.ai/background-images/1280w/4k-silver-fur.jpg")',
    );
  });

  test('a wallpaper outside the default set keeps its own URL', function (assert) {
    assert.strictEqual(
      wallpaperImage(
        'https://boxel-images.boxel.ai/background-images/custom-upload.jpg',
      ),
      'url("https://boxel-images.boxel.ai/background-images/custom-upload.jpg")',
    );
  });

  test('sorts newest first, with undated realms last', function (assert) {
    let info: Record<string, { createdAt?: string }> = {
      old: { createdAt: '2026-01-01' },
      new: { createdAt: '2026-06-01' },
      undated: {},
    };
    assert.deepEqual(
      sortByCreatedAtDesc(['undated', 'old', 'new'], (url) => info[url]),
      ['new', 'old', 'undated'],
    );
  });

  test('names each unreachable server by host', function (assert) {
    assert.strictEqual(
      unreachableRealmServersMessage(
        ['https://a.test/', 'https://b.test:8080/'],
        false,
      ),
      'Couldn’t reach a.test, b.test:8080. Some workspaces may be missing — reload to try again.',
    );
    assert.strictEqual(
      unreachableRealmServersMessage(['not a url'], true),
      'Couldn’t reach not a url. Some workspaces may be missing — retrying…',
    );
  });

  test('favorite tiles take two tiles per three that fit', function (assert) {
    // Four fit per row, so two favorites span it.
    assert.strictEqual(favoritesTileWidth(1000, 200, 10), 410);
    // Three fit, rounded up to two favorites.
    assert.strictEqual(favoritesTileWidth(620, 200, 10), 305);
    assert.strictEqual(favoritesTileWidth(200, 200, 10), 200);
    assert.strictEqual(favoritesTileWidth(1000, 0, 10), null);
  });
});
