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
import { testRowParity } from './helpers/row-parity.ts';
import type { PgAdapter } from '@cardstack/postgres';

const testRealm = new URL('http://127.0.0.1:4445/test/');

// A shelf whose isolated template links its post with `hrefTo`, in a realm
// with one route for posts. The link's address comes from the realm's routes
// when the shelf renders, and the stored HTML carries it. The shelf reads
// nothing from realm.json itself, so an edit to that file doesn't reach its
// row as a dependency: the commit that stores other routes renders it again.
// The post's head is the default one, whose og:url is the post's own routed
// address, so the post reads the routes too. The note's head is its own and
// has no link, and no other template of the note has one.
const SITE_GTS = `
      import { contains, field, linksTo, CardDef, Component } from "@cardstack/base/card-api";
      import StringField from "@cardstack/base/string";
      import { hrefTo } from "@cardstack/base/href-to";

      export class Post extends CardDef {
        @field headline = contains(StringField);
      }

      export class Note extends CardDef {
        @field body = contains(StringField);
        static head = class Head extends Component<typeof this> {
          <template>
            <title>{{@model.body}}</title>
          </template>
        }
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
    'note.json': {
      data: {
        attributes: { body: 'A note' },
        meta: {
          adoptsFrom: { module: rri('./site'), name: 'Note' },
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

  testRowParity(() => ({ realm, dbAdapter: testDbAdapter as PgAdapter }), {
    // Only the shelf's template uses it.
    isRenderEdgeOnly: (_file, dep) => dep === '@cardstack/base/href-to',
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
  const noteURL = `${testRealm}note.json`;

  // Waits until the stored HTML of both route readers has the post's address
  // under `postsPath`: the shelf's link, and the post's own og:url. The
  // commit hands the rows to an HTML job of its own, announced once the
  // commit is done, so the wait is on the rows and not on the job the write
  // itself started.
  async function readersLinkedThrough(postsPath: string) {
    let address = `${testRealm}${postsPath}/hello`;
    let lastHTML: string | null | undefined;
    let rows = await waitUntil(
      async () => {
        let shelf = await prerenderedHtmlRowFor(testDbAdapter, shelfURL);
        let post = await prerenderedHtmlRowFor(testDbAdapter, postURL);
        if (!shelf?.isolated_html?.includes(address)) {
          lastHTML = `shelf isolated: ${shelf?.isolated_html}`;
          return undefined;
        }
        if (!post?.head_html?.includes(address)) {
          lastHTML = `post head: ${post?.head_html}`;
          return undefined;
        }
        return { shelf, post };
      },
      {
        timeout: 120_000,
        timeoutMessage: () =>
          `the stored HTML never got the address under ${postsPath} (${compactHTML(
            lastHTML,
          )})`,
      },
    );
    await settlePrerenderHtmlJobs(testDbAdapter, realm.url, {
      timeout: 60_000,
    });
    if (!rows) {
      throw new Error(`the rows for ${postsPath} were not found`);
    }
    return rows;
  }

  // Failure evidence for stored HTML without the routed address: the routes
  // the index stored for the realm, the realm's jobs (an HTML visit reads the
  // routes once per job id, and keeps what it read on its tab), and the
  // generation of each row.
  async function routeReadEvidence(): Promise<string> {
    let [meta] = (await testDbAdapter.execute(
      `SELECT rm.generation, rm.value->'hostRoutes'->'routes' AS routes
         FROM realm_meta rm
         JOIN realm_generations rg
           ON rg.realm_url = rm.realm_url
          AND rg.current_generation = rm.generation
        WHERE rm.realm_url = $1`,
      { bind: [realm.url] },
    )) as { generation: number; routes: unknown }[];
    let jobs = (await testDbAdapter.execute(
      `SELECT id, job_type, status,
              jsonb_array_length(COALESCE(result->'invalidations', '[]'::jsonb)) AS invalidations
         FROM jobs
        WHERE concurrency_group LIKE $1 OR lane_family LIKE $1
           OR concurrency_group LIKE $2 OR lane_family LIKE $2
        ORDER BY id`,
      { bind: [`indexing:${realm.url}%`, `prerender-html:${realm.url}%`] },
    )) as {
      id: number;
      job_type: string;
      status: string;
      invalidations: number;
    }[];
    let rows = await Promise.all(
      [shelfURL, postURL].map(async (url) => {
        let row = await prerenderedHtmlRowFor(testDbAdapter, url);
        return `${url.slice(testRealm.href.length)}@${row?.generation}`;
      }),
    );
    return `stored routes at generation ${meta?.generation}: ${JSON.stringify(
      meta?.routes ?? null,
    )}; jobs: ${jobs
      .map((j) => `${j.job_type}#${j.id} ${j.status} (${j.invalidations} urls)`)
      .join(', ')}; html rows: ${rows.join(', ')}`;
  }

  test('a change to a route renders the stored HTML of each card that links through it again, and of no card without a link', async function (assert) {
    // The waits below carry their own budget, whose timeout message quotes
    // the stored HTML. QUnit's default test timeout would end the test first
    // and discard it.
    assert.timeout(420_000);

    let before = await prerenderedHtmlRowFor(testDbAdapter, shelfURL);
    let postBefore = await prerenderedHtmlRowFor(testDbAdapter, postURL);
    let startingEvidence =
      before?.isolated_html?.includes(`${testRealm}posts/hello`) &&
      postBefore?.head_html?.includes(`${testRealm}posts/hello`)
        ? ''
        : `; ${await routeReadEvidence()}`;
    assert.true(
      before?.isolated_html?.includes(`${testRealm}posts/hello`),
      `the shelf's link has the address the route gives its post (html: ${compactHTML(
        before?.isolated_html,
      )}${startingEvidence})`,
    );

    assert.true(
      postBefore?.head_html?.includes(`${testRealm}posts/hello`),
      `the post's og:url is the address the route gives it (html: ${compactHTML(
        postBefore?.head_html,
      )}${startingEvidence})`,
    );

    // The stored HTML of the shelf and of the post holds the record of their
    // read of the routes. The note's holds none, so the change renders only
    // the shelf and the post.
    let noteBefore = await prerenderedHtmlRowFor(testDbAdapter, noteURL);
    assert.ok(noteBefore, 'the note has stored HTML');
    let indexBaseline = (await newestIndexJob())?.id ?? 0;
    await realm.write(
      'realm.json',
      JSON.stringify(realmConfig('/articles/:id')),
    );
    let { shelf: after, post: postAfterFirst } =
      await readersLinkedThrough('articles');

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

    assert.true(
      (postAfterFirst?.generation ?? 0) > (postBefore?.generation ?? 0),
      'the post, whose og:url reads the routes, was rendered again',
    );
    assert.false(
      (indexJob?.result?.invalidations ?? [postURL]).includes(postURL),
      `the index pass did not visit the post (job ${indexJob?.id})`,
    );

    assert.strictEqual(
      (await prerenderedHtmlRowFor(testDbAdapter, noteURL))?.generation,
      noteBefore?.generation,
      'the note, which has no link, was not rendered again',
    );

    // The new HTML of the shelf and of the post holds the record too, so the
    // next change finds them again.
    await realm.write(
      'realm.json',
      JSON.stringify(realmConfig('/stories/:id')),
    );
    let { shelf: last, post: postLast } = await readersLinkedThrough('stories');

    assert.true(
      (last?.generation ?? 0) > (after?.generation ?? 0),
      'the shelf was rendered again',
    );
    assert.true(
      (postLast?.generation ?? 0) > (postAfterFirst?.generation ?? 0),
      'the post was rendered again',
    );
    assert.strictEqual(
      (await prerenderedHtmlRowFor(testDbAdapter, noteURL))?.generation,
      noteBefore?.generation,
      'the note was not rendered again by the second change',
    );
  });
});
