import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';

import { rri } from '@cardstack/runtime-common';
import type {
  DBAdapter,
  LooseSingleCardDocument,
  Realm,
} from '@cardstack/runtime-common';
import { setupPermissionedRealmCached, waitUntil } from './helpers/index.ts';
import {
  prerenderedHtmlRowFor,
  settlePrerenderHtmlJobs,
} from './helpers/indexing.ts';

const testRealm = new URL('http://127.0.0.1:4445/test/');

// A shelf whose isolated template links its post with `hrefTo`, in a realm
// with one route for posts. The link's address comes from the realm's routes
// when the shelf renders, and the stored HTML carries it. The shelf reads
// nothing from realm.json itself, so an edit to that file doesn't reach its
// row as a dependency: the commit that stores other routes renders it again.
// The post has no link.
const SITE_GTS = `
      import { contains, field, linksTo, CardDef, Component } from "@cardstack/base/card-api";
      import StringField from "@cardstack/base/string";
      import { hrefTo } from "@cardstack/base/href-to";

      export class Post extends CardDef {
        @field headline = contains(StringField);
      }

      export class Shelf extends CardDef {
        @field post = linksTo(Post);
        static isolated = class Isolated extends Component<typeof this> {
          <template>
            <a href={{hrefTo @model.post}}>The post</a>
          </template>
        }
      }
    `;

function realmConfig(postsPath: string): LooseSingleCardDocument {
  return {
    data: {
      type: 'card',
      attributes: {
        cardInfo: { name: 'Route Change Realm' },
        hostRoutingRules: [{ path: postsPath, card: './Post/:id' }],
      },
      meta: {
        adoptsFrom: {
          module: rri('@cardstack/base/realm-config'),
          name: 'RealmConfig',
        },
      },
    },
  };
}

function makeFileSystem(): Record<string, string | LooseSingleCardDocument> {
  return {
    'site.gts': SITE_GTS,
    'Post/hello.json': {
      data: {
        attributes: { headline: 'Hello' },
        meta: {
          adoptsFrom: { module: rri('../site'), name: 'Post' },
        },
      },
    },
    'shelf.json': {
      data: {
        relationships: {
          post: { links: { self: './Post/hello' } },
        },
        meta: {
          adoptsFrom: { module: rri('./site'), name: 'Shelf' },
        },
      },
    },
    'realm.json': realmConfig('/posts/:id'),
  };
}

// Failure evidence: the persisted HTML with whitespace runs collapsed, so
// the quoted snippet spends its budget on markup rather than indentation.
function compactHTML(html: string | null | undefined): string {
  return (html ?? '(null)').replace(/\s+/g, ' ').slice(0, 3000);
}

module(basename(import.meta.filename), function (hooks) {
  let realm: Realm;
  let testDbAdapter: DBAdapter;

  setupPermissionedRealmCached(hooks, {
    mode: 'beforeEach',
    realmURL: testRealm,
    permissions: {
      '*': ['read'],
    },
    fileSystem: makeFileSystem(),
    onRealmSetup({ dbAdapter, testRealm: r }) {
      testDbAdapter = dbAdapter;
      realm = r;
    },
  });

  async function newestIndexJob(afterJobId = 0) {
    let rows = (await testDbAdapter.execute(
      `SELECT id, result FROM jobs
        WHERE (concurrency_group = $1 OR lane_family = $1) AND id > $2
        ORDER BY id DESC LIMIT 1`,
      { bind: [`indexing:${realm.url}`, afterJobId] },
    )) as { id: number; result: { invalidations?: string[] } | null }[];
    return rows[0];
  }

  const shelfURL = `${testRealm}shelf.json`;
  const postURL = `${testRealm}Post/hello.json`;

  // Waits until the shelf's stored HTML links its post at `postsPath`. The
  // commit hands the rows to an HTML job of its own, announced once the
  // commit is done, so the wait is on the row and not on the job the write
  // itself started.
  async function shelfLinkedThrough(postsPath: string) {
    let lastHTML: string | null | undefined;
    let row = await waitUntil(
      async () => {
        let row = await prerenderedHtmlRowFor(testDbAdapter, shelfURL);
        lastHTML = row?.isolated_html;
        return lastHTML?.includes(`${testRealm}${postsPath}/hello`)
          ? row
          : undefined;
      },
      {
        timeout: 120_000,
        timeoutMessage: () =>
          `the shelf's stored HTML never got the address under ${postsPath} (html: ${compactHTML(
            lastHTML,
          )})`,
      },
    );
    await settlePrerenderHtmlJobs(testDbAdapter, realm.url, {
      timeout: 60_000,
    });
    return row;
  }

  test('a change to a route renders the stored HTML of a card that links through it again, and of no card without a link', async function (assert) {
    // The waits below carry their own budget, whose timeout message quotes
    // the stored HTML. QUnit's default test timeout would end the test first
    // and discard it.
    assert.timeout(420_000);

    let before = await prerenderedHtmlRowFor(testDbAdapter, shelfURL);
    assert.true(
      before?.isolated_html?.includes(`${testRealm}posts/hello`),
      `the shelf's link has the address the route gives its post (html: ${compactHTML(
        before?.isolated_html,
      )})`,
    );

    // The stored HTML of each card says that its render records a read of
    // the routes: the shelf made one, the post did not. So the change renders
    // only the shelf.
    let postBefore = await prerenderedHtmlRowFor(testDbAdapter, postURL);
    let indexBaseline = (await newestIndexJob())?.id ?? 0;
    await realm.write(
      'realm.json',
      JSON.stringify(realmConfig('/articles/:id')),
    );
    let after = await shelfLinkedThrough('articles');

    assert.false(
      after?.isolated_html?.includes(`${testRealm}posts/hello`),
      'the old address is gone',
    );
    assert.true(
      (after?.generation ?? 0) > (before?.generation ?? 0),
      'the shelf was rendered again',
    );
    let indexJob = await newestIndexJob(indexBaseline);
    assert.false(
      (indexJob?.result?.invalidations ?? [shelfURL]).includes(shelfURL),
      `the index pass did not visit the shelf (job ${indexJob?.id})`,
    );

    assert.strictEqual(
      (await prerenderedHtmlRowFor(testDbAdapter, postURL))?.generation,
      postBefore?.generation,
      'the post, which has no link, was not rendered again',
    );

    // The shelf's new HTML holds the record too, so the next change finds it
    // again.
    await realm.write(
      'realm.json',
      JSON.stringify(realmConfig('/stories/:id')),
    );
    let last = await shelfLinkedThrough('stories');

    assert.true(
      (last?.generation ?? 0) > (after?.generation ?? 0),
      'the shelf was rendered again',
    );
    let postAfter = await prerenderedHtmlRowFor(testDbAdapter, postURL);
    assert.strictEqual(
      postAfter?.generation,
      postBefore?.generation,
      'the post was not rendered again by the second change',
    );
  });
});
