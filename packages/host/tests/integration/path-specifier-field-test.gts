import {
  blur,
  click,
  fillIn,
  find,
  findAll,
  waitFor,
  waitUntil,
  type RenderingTestContext,
} from '@ember/test-helpers';

import {
  CardDef,
  Component,
  contains,
  field,
  serializeCard,
} from '@cardstack/base/card-api';
import PathSpecifierField from '@cardstack/base/path-specifier';
import { getService } from '@universal-ember/test-support';
import { module, test } from 'qunit';

import {
  PermissionsContextName,
  parsePathPrefix,
  parsePathSpecifier,
  pathSpecifierMatches,
  rri,
  type LooseSingleCardDocument,
  type Permissions,
} from '@cardstack/runtime-common';
import type { Loader } from '@cardstack/runtime-common/loader';

import type StoreService from '@cardstack/host/services/store';

import {
  provideConsumeContext,
  setupCardLogs,
  setupIntegrationTestRealm,
  setupLocalIndexing,
  testRealmURL,
} from '../helpers';
import { setupMockMatrix } from '../helpers/mock-matrix';
import { renderCard } from '../helpers/render-component';
import { setupRenderingTest } from '../helpers/setup';

class Site extends CardDef {
  static displayName = 'Site';
  @field paths = contains(PathSpecifierField);
  static isolated = class Isolated extends Component<typeof this> {
    <template><@fields.paths /></template>
  };
}

// Shows the field as an atom inside a sentence, and fitted in a narrow box.
class SiteSummary extends CardDef {
  static displayName = 'Site Summary';
  @field paths = contains(PathSpecifierField);
  static isolated = class Isolated extends Component<typeof this> {
    <template>
      <p class='sentence' data-test-sentence>
        <span data-test-before>Limited to</span>
        <@fields.paths @format='atom' />
        only.
      </p>
      <div class='fitted' data-test-fitted>
        <@fields.paths @format='fitted' />
      </div>
      <style scoped>
        .sentence {
          width: 16rem;
        }
        .fitted {
          width: 8rem;
        }
      </style>
    </template>
  };
}

// A card whose paths can only mean its own realm, as a realm's config card's
// file bindings can.
class OwnRealmSite extends CardDef {
  static displayName = 'Own Realm Site';
  @field paths = contains(PathSpecifierField, {
    configuration: { chooseRealm: false },
  });
  static isolated = class Isolated extends Component<typeof this> {
    <template><@fields.paths /></template>
  };
}

function siteDocument(paths?: unknown): LooseSingleCardDocument {
  return {
    data: {
      attributes: paths === undefined ? {} : { paths },
      meta: { adoptsFrom: { module: rri('./site'), name: 'Site' } },
    },
  };
}

function messageFor(prefix: string): string {
  let result = parsePathPrefix(prefix);
  if (result.ok) {
    throw new Error(`expected "${prefix}" to be an invalid prefix`);
  }
  return result.error.message;
}

const input = (index: number) => `[data-test-path-specifier-input="${index}"]`;
const remove = (index: number) =>
  `[data-test-path-specifier-remove="${index}"]`;

// The message the input is announced with, found the way assistive
// technology finds it: through the input's `aria-errormessage`.
function errorMessageOf(index: number): string | undefined {
  let id = find(input(index))?.getAttribute('aria-errormessage');
  return id ? document.getElementById(id)?.textContent?.trim() : undefined;
}

module('Integration | PathSpecifierField', function (hooks) {
  setupRenderingTest(hooks);
  setupLocalIndexing(hooks);

  let loader: Loader;
  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: '@testuser:localhost',
    activeRealms: [testRealmURL],
    autostart: true,
  });

  hooks.beforeEach(function (this: RenderingTestContext) {
    loader = getService('loader-service').loader;
  });

  setupCardLogs(
    hooks,
    async () => await loader.import('@cardstack/base/card-api'),
  );

  function allowEditing(canWrite: boolean) {
    let permissions: Permissions = { canWrite, canRead: true };
    provideConsumeContext(PermissionsContextName, permissions);
  }

  test('a path specifier saves and reads back exactly as written, and an unset one reads back as absent', async function (assert) {
    // Surrounding whitespace, a percent-escape and a reserved character: none
    // of them is cleaned up or refused on the way through.
    let written = ['blog/', '/Docs/post%201.json', ' drafts/', 'blog/*'];
    let { realm } = await setupIntegrationTestRealm({
      mockMatrixUtils,
      contents: {
        'site.gts': { Site },
        'written.json': siteDocument(written),
        'empty.json': siteDocument([]),
        'null.json': siteDocument(null),
        'unset.json': siteDocument(),
      },
    });
    let store = getService('store') as StoreService;

    for (let [path, expected] of [
      ['written', written],
      ['empty', []],
      ['null', null],
      ['unset', null],
    ] as const) {
      let doc = await realm.realmIndexQueryEngine.cardDocument(
        new URL(`${testRealmURL}${path}`),
      );
      assert.strictEqual(
        doc?.type,
        'doc',
        `${path} indexes cleanly: ${JSON.stringify(
          doc?.type === 'error' ? doc.error : undefined,
        )}`,
      );
      assert.deepEqual(
        doc?.type === 'doc' ? doc.doc.data.attributes?.paths : undefined,
        expected,
        `${path} indexes with its path specifier as written`,
      );

      let site = (await store.get(`${testRealmURL}${path}`)) as Site;
      assert.deepEqual(
        serializeCard(site, {}).data.attributes?.paths,
        expected,
        `${path} serializes back to its path specifier as written`,
      );
    }
  });

  test('a malformed stored value fails the card instead of reading as absent', async function (assert) {
    let { realm } = await setupIntegrationTestRealm({
      mockMatrixUtils,
      contents: {
        'site.gts': { Site },
        'string.json': siteDocument('blog/'),
        'number-in-list.json': siteDocument(['blog/', 5]),
      },
    });

    for (let [path, reason] of [
      ['string', 'must be a list of path prefixes'],
      ['number-in-list', 'must be strings'],
    ]) {
      let entry = await realm.realmIndexQueryEngine.instance(
        new URL(`${testRealmURL}${path}`),
      );
      assert.strictEqual(
        entry?.type,
        'instance-error',
        `${path} is an index error rather than a card with no path limit`,
      );
      let error = entry?.type === 'instance-error' ? entry.error : undefined;
      assert.true(
        JSON.stringify(error ?? null).includes(reason),
        `${path} fails because its path specifier is malformed: ${JSON.stringify(
          error?.message,
        )}`,
      );
    }
  });

  test("the editor stores each prefix as typed and shows the validator's message for an invalid one", async function (assert) {
    allowEditing(true);
    let site = new Site({ paths: ['blog/'] });
    await renderCard(loader, site, 'edit');

    assert.dom('[data-test-path-specifier-row]').exists({ count: 1 });
    assert.dom(input(0)).hasValue('blog/');
    assert.dom(input(0)).doesNotHaveAttribute('aria-invalid');

    await fillIn(input(0), 'blog/*');
    assert.deepEqual(
      site.paths,
      ['blog/*'],
      'an invalid prefix is stored as typed',
    );
    assert
      .dom(input(0))
      .isFocused(
        'the row keeps its input, and the cursor, as its prefix changes',
      );
    assert.dom(input(0)).hasAttribute('aria-invalid', 'true');
    assert.strictEqual(
      errorMessageOf(0),
      messageFor('blog/*'),
      "the input shows the validator's message",
    );

    await fillIn(input(0), 'blog/drafts/');
    assert.deepEqual(site.paths, ['blog/drafts/']);
    assert.dom(input(0)).doesNotHaveAttribute('aria-invalid');
    assert.strictEqual(
      errorMessageOf(0),
      undefined,
      'the message goes away once the prefix is valid',
    );

    await fillIn(input(0), '');
    assert.deepEqual(site.paths, [''], 'a prefix cleared to empty is stored');
    assert.strictEqual(
      errorMessageOf(0),
      messageFor(''),
      'a cleared prefix shows the empty-prefix message',
    );
  });

  test('a new row is stored once the author types in it, and goes away if they leave it empty', async function (assert) {
    allowEditing(true);
    let site = new Site({ paths: ['blog/'] });
    await renderCard(loader, site, 'edit');

    await click('[data-test-path-specifier-add]');
    assert.dom(input(1)).isFocused('the new row has the cursor');
    assert.dom(input(1)).hasValue('');
    assert.deepEqual(site.paths, ['blog/'], "an empty new row isn't stored");
    assert.strictEqual(
      errorMessageOf(1),
      undefined,
      'the new row shows no message',
    );
    assert
      .dom('[data-test-path-specifier-remove="1"]')
      .doesNotExist('the new row has nothing stored to remove');

    await blur(input(1));
    assert.dom(input(1)).doesNotExist('a new row left empty goes away');
    assert.deepEqual(site.paths, ['blog/']);

    await click('[data-test-path-specifier-add]');
    await fillIn(input(1), 'posts/');
    assert.deepEqual(
      site.paths,
      ['blog/', 'posts/'],
      'the new row is stored once it has content',
    );
    assert.dom(input(1)).isFocused('the row keeps the cursor as it is stored');
    assert.dom('[data-test-path-specifier-remove="1"]').exists();
  });

  test('the editor removes prefixes, keeps the focus in the list, and removing the last one leaves an empty list', async function (assert) {
    allowEditing(true);
    let site = new Site({ paths: ['blog/', 'posts/', 'drafts/'] });
    await renderCard(loader, site, 'edit');

    await click(remove(0));
    assert.deepEqual(site.paths, ['posts/', 'drafts/']);
    assert.dom(input(0)).hasValue('posts/');
    assert
      .dom(remove(0))
      .isFocused(
        'the focus stays on the remove button of the row that moved up',
      );

    await click(remove(1));
    assert.deepEqual(site.paths, ['posts/']);
    assert
      .dom(remove(0))
      .isFocused('removing the bottom row moves the focus to the row above');

    await click(remove(0));
    assert.deepEqual(
      site.paths,
      [],
      'removing the last prefix leaves an empty list',
    );
    assert
      .dom('[data-test-path-specifier-add]')
      .isFocused('removing the last prefix moves the focus to Add');
    assert.dom('[data-test-path-specifier-row]').doesNotExist();
    assert
      .dom(
        '[data-test-path-specifier-edit] [data-test-path-specifier-no-limit]',
      )
      .hasText('No path limit');
  });

  test('without write permission the editor shows the prefixes but cannot change them', async function (assert) {
    allowEditing(false);
    let site = new Site({ paths: ['blog/', 'blog/*'] });
    await renderCard(loader, site, 'edit');

    assert.dom(input(0)).hasValue('blog/');
    assert.dom(input(0)).hasAttribute('readonly');
    assert.strictEqual(
      errorMessageOf(1),
      messageFor('blog/*'),
      'an invalid prefix still shows its message',
    );
    assert.dom('[data-test-path-specifier-add]').doesNotExist();
    assert.dom('[data-test-path-specifier-remove]').doesNotExist();
  });

  test('the view lists the prefixes as written, and says No path limit for an empty or unset specifier', async function (assert) {
    await renderCard(
      loader,
      new Site({ paths: ['blog/', 'posts/drafts/'] }),
      'isolated',
    );
    assert.deepEqual(
      [...document.querySelectorAll('[data-test-path-specifier-prefix]')].map(
        (element) => element.textContent,
      ),
      ['blog/', 'posts/drafts/'],
    );
    assert.dom('[data-test-path-specifier-no-limit]').doesNotExist();

    for (let paths of [[], null]) {
      await renderCard(loader, new Site({ paths }), 'isolated');
      assert
        .dom('[data-test-path-specifier-no-limit]')
        .hasText(
          'No path limit',
          `${JSON.stringify(paths)} reads as no path limit`,
        );
      assert.dom('[data-test-path-specifier-prefix]').doesNotExist();
    }
  });

  test('as an atom the prefixes wrap with the sentence around them, and fitted a long prefix wraps inside its box', async function (assert) {
    let paths = ['blog/', 'posts/drafts/', 'averyveryverylongdirectoryname/'];
    await renderCard(loader, new SiteSummary({ paths }), 'isolated');

    let atomPrefixes = [
      ...document.querySelectorAll(
        '[data-test-sentence] [data-test-path-specifier-prefix]',
      ),
    ];
    assert.deepEqual(
      atomPrefixes.map((element) => element.textContent),
      paths,
    );
    let before = find('[data-test-before]')!.getBoundingClientRect();
    let first = atomPrefixes[0].getBoundingClientRect();
    let onFirstLine = first.top < before.bottom && first.bottom > before.top;
    assert.true(
      onFirstLine,
      'the first prefix sits on the line the sentence starts on, rather than the list moving to a line of its own',
    );

    let fitted = find('[data-test-fitted]')!;
    assert
      .dom('[data-test-path-specifier-prefix]', fitted)
      .exists({ count: 3 });
    assert.true(
      fitted.scrollWidth <= fitted.clientWidth,
      `a long prefix wraps inside the fitted box: ${fitted.scrollWidth}px of content in ${fitted.clientWidth}px`,
    );
  });

  test('the view marks an invalid prefix, and shows an empty one as empty', async function (assert) {
    await renderCard(
      loader,
      new Site({ paths: ['blog/', 'blog/*', ''] }),
      'isolated',
    );
    let items = [
      ...document.querySelectorAll('[data-test-path-specifier-item]'),
    ];
    assert.strictEqual(items.length, 3);
    assert
      .dom('[data-test-path-specifier-invalid]', items[0])
      .doesNotExist('a valid prefix is not marked');
    assert
      .dom('[data-test-path-specifier-invalid]', items[1])
      .hasText(
        `Invalid. ${messageFor('blog/*')}`,
        "an invalid prefix is marked with the validator's message",
      );
    assert
      .dom('[data-test-path-specifier-empty]', items[2])
      .hasText('empty', 'an empty prefix is labeled, not a blank chip');
    assert
      .dom('[data-test-path-specifier-invalid]', items[2])
      .hasText(`Invalid. ${messageFor('')}`);
  });

  module('browsing a realm', function () {
    // `blog-old/` and `blog.txt` sit beside `blog/` to catch a match on a
    // name's characters rather than its whole segments.
    const realmFiles = {
      'blog/post-1.txt': 'A post.',
      'blog/drafts/draft-1.txt': 'A draft.',
      'blog-old/post-0.txt': 'An old post.',
      'blog.txt': 'Not the blog directory.',
      'news/today.txt': 'Today.',
      'news/yesterday.txt': 'Yesterday.',
      'notes re: budget.txt': 'A colon in a file name.',
    };

    const entry = (id: string) => `[data-test-realm-path-entry="${id}"]`;
    const twisty = (id: string) => `[data-tree-id="${id}"] [data-tree-twisty]`;

    async function setupSite(paths: string[]) {
      return await setupIntegrationTestRealm({
        mockMatrixUtils,
        contents: {
          'site.gts': { Site, OwnRealmSite },
          'site.json': siteDocument(paths),
          'own-realm-site.json': {
            data: {
              attributes: { paths },
              meta: {
                adoptsFrom: { module: rri('./site'), name: 'OwnRealmSite' },
              },
            },
          },
          ...realmFiles,
        },
      });
    }

    async function loadCard<T>(path: string): Promise<T> {
      return (await (getService('store') as StoreService).get(
        `${testRealmURL}${path}`,
      )) as T;
    }

    // Opens a directory in the browser's tree and waits for its entries.
    async function openDirectory(id: string, firstEntry: string) {
      await click(twisty(id));
      await waitFor(entry(firstEntry));
    }

    // The entry each row shows, read back from its id, beside whether the row
    // is marked covered.
    function rowsShown() {
      return findAll('[data-test-realm-path-entry]').map((element) => {
        let id = element.getAttribute('data-test-realm-path-entry')!;
        let kind: 'file' | 'directory' =
          id === '/' || id.endsWith('/') ? 'directory' : 'file';
        let path =
          id === '/' ? '' : kind === 'directory' ? id.slice(0, -1) : id;
        return {
          id,
          path,
          kind,
          covered: element.hasAttribute('data-test-realm-path-covered'),
          holdsCovered: element.hasAttribute(
            'data-test-realm-path-holds-covered',
          ),
        };
      });
    }

    test("the editor picks a directory and a file from the card's own realm, and each becomes a prefix", async function (assert) {
      allowEditing(true);
      await setupSite(['news/']);
      let site = await loadCard<Site>('site');
      await renderCard(loader, site, 'edit');

      assert
        .dom('[data-test-path-specifier-browse-dialog]')
        .doesNotExist('nothing is listed until the author opens the browser');
      await click('[data-test-path-specifier-browse]');
      await waitFor(entry('blog/'));
      assert
        .dom('[data-test-realm-path-browser-realm]')
        .hasValue(testRealmURL, "the browser starts on the card's own realm");
      assert
        .dom('[data-test-realm-path-browser-root]')
        .includesText(testRealmURL);

      await openDirectory('blog/', 'blog/drafts/');
      await click(entry('blog/drafts/'));
      assert
        .dom('[data-test-realm-path-browser-picked] code')
        .hasText('blog/drafts/');
      let picked = find('[data-test-realm-path-browser-picked] code')!;
      assert
        .dom('[data-test-realm-path-browser-add]')
        .hasText('Add prefix')
        .hasAttribute(
          'aria-describedby',
          picked.id,
          'the button is described by the prefix it adds',
        );
      await click('[data-test-realm-path-browser-add]');
      assert.deepEqual(site.paths, ['news/', 'blog/drafts/']);
      assert
        .dom('[data-test-realm-path-browser-added]')
        .hasText('Added blog/drafts/.');
      assert
        .dom('[data-test-realm-path-browser-listed]')
        .doesNotExist(
          'a prefix just added here is reported as added, not as already listed',
        );
      assert
        .dom(entry('blog/drafts/'))
        .hasAttribute(
          'data-test-realm-path-covered',
          'true',
          'the tree marks the new prefix as covered at once',
        );

      await click(entry('blog/post-1.txt'));
      assert
        .dom('[data-test-realm-path-browser-added]')
        .hasNoText('a new selection clears the note about the last one');
      await click('[data-test-realm-path-browser-add]');
      assert.deepEqual(site.paths, [
        'news/',
        'blog/drafts/',
        'blog/post-1.txt',
      ]);

      await click(entry('blog/drafts/'));
      assert
        .dom('[data-test-realm-path-browser-add]')
        .isDisabled('a prefix already in the list is not added twice');
      assert.dom('[data-test-realm-path-browser-listed]').exists();
      assert
        .dom('[data-test-realm-path-browser-picked] code')
        .hasText('blog/drafts/', 'the prefix still shows beside the button');

      await click('[data-test-path-specifier-browse-close]');
      assert
        .dom('[data-test-path-specifier-browse]')
        .isFocused('closing the browser returns the focus to its button');
      assert.dom(input(1)).hasValue('blog/drafts/');
      assert.dom(input(2)).hasValue('blog/post-1.txt');
      for (let index of [1, 2]) {
        assert.strictEqual(
          errorMessageOf(index),
          undefined,
          'a picked prefix passes the validator a typed one goes through',
        );
      }
    });

    test("a picked file whose name a prefix can't hold as written is escaped, and parses back to that file", async function (assert) {
      allowEditing(true);
      await setupSite([]);
      let site = await loadCard<Site>('site');
      await renderCard(loader, site, 'edit');
      await click('[data-test-path-specifier-browse]');
      await waitFor(entry('notes re: budget.txt'));

      await click(entry('notes re: budget.txt'));
      await click('[data-test-realm-path-browser-add]');
      assert.deepEqual(site.paths, ['notes re%3A budget.txt']);
      let parsed = parsePathPrefix(site.paths![0]);
      assert.strictEqual(
        parsed.ok ? parsed.prefix.path : undefined,
        'notes re: budget.txt',
        'the prefix names the file it was picked from',
      );
    });

    test('the tree marks exactly the entries the path specifier matcher matches', async function (assert) {
      let paths = ['blog/', 'news/today.txt'];
      await setupSite(paths);
      let site = await loadCard<Site>('site');
      await renderCard(loader, site, 'isolated');

      await click('[data-test-path-specifier-show-in-realm]');
      // The directory holding a covered file opens by itself.
      await waitFor(entry('news/today.txt'));
      await openDirectory('blog/', 'blog/drafts/');
      await openDirectory('blog/drafts/', 'blog/drafts/draft-1.txt');
      await openDirectory('blog-old/', 'blog-old/post-0.txt');

      let parsed = parsePathSpecifier(paths);
      if (!parsed.ok) {
        throw new Error('expected a valid path specifier');
      }
      let specifier = parsed.specifier;
      let rows = rowsShown();
      assert.true(rows.length > 10, `the tree shows ${rows.length} entries`);
      for (let row of rows) {
        assert.strictEqual(
          row.covered,
          pathSpecifierMatches(specifier, row.path, row.kind),
          `${row.id} is marked as the matcher matches it`,
        );
      }

      let byId = new Map(rows.map((row) => [row.id, row]));
      assert.true(byId.get('blog/drafts/draft-1.txt')?.covered);
      assert.false(byId.get('blog-old/')?.covered, 'blog-old/ is not blog/');
      assert.false(byId.get('blog.txt')?.covered, 'blog.txt is not blog/');
      assert.false(byId.get('news/yesterday.txt')?.covered);
      assert.true(
        byId.get('news/')?.holdsCovered,
        'a directory holding a covered file says so',
      );
      assert.false(byId.get('/')?.covered, 'the whole realm is not covered');
      assert.true(byId.get('/')?.holdsCovered);
    });

    test('an empty specifier still says No path limit, and the browser shows every path as covered', async function (assert) {
      allowEditing(true);
      await setupSite([]);
      let site = await loadCard<Site>('site');

      await renderCard(loader, site, 'isolated');
      assert
        .dom('[data-test-path-specifier-no-limit]')
        .hasText('No path limit');
      assert
        .dom('[data-test-path-specifier-show-in-realm]')
        .doesNotExist('there are no prefixes to show in a realm');

      await renderCard(loader, site, 'edit');
      assert
        .dom('[data-test-path-specifier-no-limit]')
        .hasText('No path limit');
      await click('[data-test-path-specifier-browse]');
      await waitFor(entry('blog/'));
      assert.dom('[data-test-realm-path-browser-no-limit]').exists();
      assert.true(
        rowsShown().every((row) => row.covered),
        'with no path limit the matcher matches every path',
      );
    });

    test('an invalid specifier marks nothing as covered, and says why', async function (assert) {
      await setupSite(['blog/', 'blog/*']);
      let site = await loadCard<Site>('site');
      await renderCard(loader, site, 'isolated');

      await click('[data-test-path-specifier-show-in-realm]');
      await waitFor(entry('blog/'));
      assert.dom('[data-test-realm-path-browser-invalid]').exists();
      assert.dom('[data-test-realm-path-covered]').doesNotExist();
    });

    test('the author can browse another realm by its URL', async function (assert) {
      let otherRealmURL = 'http://test-realm/other/';
      await setupIntegrationTestRealm({
        mockMatrixUtils,
        realmURL: otherRealmURL,
        contents: { 'docs/guide.txt': 'A guide.' },
      });
      await setupSite(['docs/']);
      let site = await loadCard<Site>('site');
      await renderCard(loader, site, 'isolated');

      await click('[data-test-path-specifier-show-in-realm]');
      await waitFor(entry('blog/'));
      let input = find('[data-test-realm-path-browser-realm]')!;
      let button = find('[data-test-realm-path-browser-browse]')!;
      for (let edge of ['top', 'bottom'] as const) {
        assert.strictEqual(
          Math.round(button.getBoundingClientRect()[edge]),
          Math.round(input.getBoundingClientRect()[edge]),
          `the Browse button's ${edge} edge lines up with the input's`,
        );
      }
      // A URL inside the realm is browsed from the realm's root.
      await fillIn(
        '[data-test-realm-path-browser-realm]',
        `${otherRealmURL}docs/`,
      );
      await click('[data-test-realm-path-browser-browse]');
      await waitFor(entry('docs/'));
      assert
        .dom('[data-test-realm-path-browser-root]')
        .includesText(otherRealmURL);
      assert.dom(entry('blog/')).doesNotExist();
      assert.dom(entry('docs/')).hasAttribute('data-test-realm-path-covered');
    });

    test('the author can browse a realm by its identifier in prefix form', async function (assert) {
      await setupSite(['blog/']);
      let site = await loadCard<Site>('site');
      await renderCard(loader, site, 'isolated');
      await click('[data-test-path-specifier-show-in-realm]');
      await waitFor(entry('blog/'));

      await fillIn('[data-test-realm-path-browser-realm]', '@cardstack/base');
      await click('[data-test-realm-path-browser-browse]');
      await waitFor(entry('card-api.gts'));
      assert
        .dom('[data-test-realm-path-browser-root] code')
        .hasText(/^https?:\/\/.+\/$/, 'the root is the URL the realm serves');
      assert.dom(entry('blog/')).doesNotExist();
    });

    test('the URL of a file or a card in a realm browses that realm from its root', async function (assert) {
      let otherRealmURL = 'http://test-realm/other/';
      await setupIntegrationTestRealm({
        mockMatrixUtils,
        realmURL: otherRealmURL,
        contents: { 'docs/guide.txt': 'A guide.' },
      });
      await setupSite(['blog/']);
      let site = await loadCard<Site>('site');
      await renderCard(loader, site, 'isolated');
      await click('[data-test-path-specifier-show-in-realm]');
      await waitFor(entry('blog/'));

      await fillIn(
        '[data-test-realm-path-browser-realm]',
        `${otherRealmURL}docs/guide.txt`,
      );
      await click('[data-test-realm-path-browser-browse]');
      await waitFor(entry('docs/'));
      assert
        .dom('[data-test-realm-path-browser-root] code')
        .hasText(otherRealmURL, "a file's URL browses the realm holding it");

      await fillIn(
        '[data-test-realm-path-browser-realm]',
        `${testRealmURL}site`,
      );
      await click('[data-test-realm-path-browser-browse]');
      await waitFor(entry('blog/'));
      assert
        .dom('[data-test-realm-path-browser-root] code')
        .hasText(testRealmURL, "a card's URL browses the realm holding it");
    });

    // Serves a realm at `realmURL` that names itself as a realm server does,
    // and answers each listing request with the document `listingAt` gives
    // for its URL. Returns a function that stops serving it.
    function serveRealm(realmURL: string, listingAt: (url: string) => unknown) {
      let handler = async (request: Request) => {
        if (!request.url.startsWith(realmURL)) {
          return null;
        }
        let headers = { 'x-boxel-realm-url': realmURL };
        return request.method === 'HEAD'
          ? new Response(null, { headers })
          : new Response(JSON.stringify(listingAt(request.url) ?? null), {
              headers,
            });
      };
      let { virtualNetwork } = getService('network');
      virtualNetwork.mount(handler, { prepend: true });
      return () => virtualNetwork.unmount(handler);
    }

    // A realm's listing of the directory at `url`.
    function listingOf(
      url: string,
      entries: Record<string, 'file' | 'directory'>,
    ) {
      return {
        data: {
          id: url,
          type: 'directory',
          relationships: Object.fromEntries(
            Object.entries(entries).map(([name, kind]) => [
              name,
              { links: { related: `${url}${name}` }, meta: { kind } },
            ]),
          ),
        },
      };
    }

    async function browseTo(url: string) {
      await fillIn('[data-test-realm-path-browser-realm]', url);
      await click('[data-test-realm-path-browser-browse]');
    }

    test("directories named like an object's own properties are listed like any other", async function (assert) {
      const realmURL = 'http://test-realm/own-property-names/';
      let listings = new Map<string, unknown>([
        [
          realmURL,
          listingOf(realmURL, {
            'constructor/': 'directory',
            'toString/': 'directory',
          }),
        ],
        [
          `${realmURL}constructor/`,
          listingOf(`${realmURL}constructor/`, { 'inside.txt': 'file' }),
        ],
        [
          `${realmURL}toString/`,
          listingOf(`${realmURL}toString/`, { 'inside.txt': 'file' }),
        ],
      ]);
      let stopServing = serveRealm(realmURL, (url) => listings.get(url));
      try {
        await setupSite(['constructor/inside.txt']);
        let site = await loadCard<Site>('site');
        await renderCard(loader, site, 'isolated');
        await click('[data-test-path-specifier-show-in-realm]');
        await waitFor(entry('blog/'));
        await browseTo(realmURL);

        // The directory holding the prefix's file opens by itself.
        await waitFor(entry('constructor/inside.txt'));
        assert
          .dom(entry('constructor/inside.txt'))
          .hasAttribute('data-test-realm-path-covered');
        await openDirectory('toString/', 'toString/inside.txt');
        assert.dom(entry('toString/inside.txt')).exists();
      } finally {
        stopServing();
      }
    });

    test("a response that isn't a realm's directory listing lists nothing", async function (assert) {
      const realmURL = 'http://test-realm/malformed/';
      let documents: unknown[] = [
        // An entry that is null.
        {
          data: {
            id: realmURL,
            type: 'directory',
            relationships: { 'a.txt': null },
          },
        },
        // A card's document, not a directory listing.
        { data: { id: `${realmURL}card`, type: 'card', attributes: {} } },
        // An entry outside the realm.
        listingOf('http://elsewhere.example/', { 'a.txt': 'file' }),
      ];
      let served: unknown;
      let stopServing = serveRealm(realmURL, () => served);
      try {
        await setupSite(['blog/']);
        let site = await loadCard<Site>('site');
        await renderCard(loader, site, 'isolated');
        await click('[data-test-path-specifier-show-in-realm]');

        for (let document of documents) {
          // Browsing the card's own realm first clears the last message.
          await browseTo(testRealmURL);
          await waitFor(entry('blog/'));

          served = document;
          await browseTo(realmURL);
          await waitFor('[data-test-realm-path-browser-failed]');
          assert.dom('[data-test-realm-path-browser-tree]').doesNotExist();
        }
      } finally {
        stopServing();
      }
    });

    test('a long entry name wraps rather than being cut short', async function (assert) {
      let longName = `${'a-long-file-name-'.repeat(12)}end.txt`;
      let { realm } = await setupSite(['blog/']);
      await realm.write(longName, 'A long name.');
      let site = await loadCard<Site>('site');
      await renderCard(loader, site, 'isolated');
      await click('[data-test-path-specifier-show-in-realm]');
      await waitFor(entry(longName));

      let name = find(entry(longName)) as HTMLElement;
      let row = find(`[data-tree-id="${longName}"]`)!;
      assert.true(
        name.getBoundingClientRect().right <=
          row.getBoundingClientRect().right + 0.5,
        'the name ends inside its row',
      );
      assert.true(
        name.scrollWidth <= name.clientWidth,
        'none of the name overflows its box',
      );
      assert.true(
        name.getBoundingClientRect().height >
          find(entry('blog.txt'))!.getBoundingClientRect().height,
        'the name wraps onto more than one line',
      );
    });

    test('a URL that serves no realm, or that is no URL, lists nothing', async function (assert) {
      await setupSite(['blog/']);
      let site = await loadCard<Site>('site');
      await renderCard(loader, site, 'isolated');
      await click('[data-test-path-specifier-show-in-realm]');
      await waitFor(entry('blog/'));

      await fillIn(
        '[data-test-realm-path-browser-realm]',
        'http://test-realm/no-realm-here/',
      );
      await click('[data-test-realm-path-browser-browse]');
      await waitFor('[data-test-realm-path-browser-failed]');
      assert.dom('[data-test-realm-path-browser-tree]').doesNotExist();

      await fillIn('[data-test-realm-path-browser-realm]', 'not a url');
      await click('[data-test-realm-path-browser-browse]');
      assert.dom('[data-test-realm-path-browser-bad-url]').exists();
    });

    test('a directory that failed to list is listed again when it is opened again', async function (assert) {
      let { realm, adapter } = await setupSite(['blog/']);
      let site = await loadCard<Site>('site');
      await renderCard(loader, site, 'isolated');
      await click('[data-test-path-specifier-show-in-realm]');
      await waitFor(entry('news/'));

      // The directory goes away after the realm's root is listed.
      await adapter.remove('news');
      await click(twisty('news/'));
      await waitUntil(() =>
        find('[data-test-realm-path-browser-tree]')?.textContent?.includes(
          "Couldn't list this directory",
        ),
      );
      assert.dom(entry('news/today.txt')).doesNotExist();

      await realm.write('news/today.txt', 'Today, again.');
      await click(twisty('news/'));
      await click(twisty('news/'));
      await waitFor(entry('news/today.txt'));
      assert
        .dom('[data-test-realm-path-browser-tree]')
        .doesNotIncludeText("Couldn't list this directory");
    });

    test("a field configured with chooseRealm: false browses only its card's own realm", async function (assert) {
      allowEditing(true);
      await setupSite(['blog/']);
      let site = await loadCard<OwnRealmSite>('own-realm-site');
      await renderCard(loader, site, 'edit');

      await click('[data-test-path-specifier-browse]');
      await waitFor(entry('blog/'));
      assert
        .dom('[data-test-realm-path-browser-realm]')
        .doesNotExist('there is no realm to choose');
      assert
        .dom('[data-test-realm-path-browser-root]')
        .includesText(testRealmURL);
    });
  });
});
