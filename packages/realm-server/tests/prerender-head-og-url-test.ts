import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';

import { rri } from '@cardstack/runtime-common';
import type {
  DBAdapter,
  LooseSingleCardDocument,
} from '@cardstack/runtime-common';
import { setupPermissionedRealmCached } from './helpers/index.ts';
import { prerenderedHtmlRowFor } from './helpers/indexing.ts';

// A realm URL no other test module uses. Every test database starts its job
// ids at 1, and the shared prerender tabs reuse a realm's routes within one
// job, keyed on the realm URL and the job id, so a realm at a URL another
// module used could be rendered with that module's routes.
const testRealm = new URL('http://127.0.0.1:4445/head-og-url/');

// Two cards with the default head: a post, which the realm's one route
// serves, and a note, which no route serves.
const SITE_GTS = `
      import { contains, field, CardDef } from "@cardstack/base/card-api";
      import StringField from "@cardstack/base/string";

      export class Post extends CardDef {
        @field headline = contains(StringField);
      }

      export class Note extends CardDef {
        @field body = contains(StringField);
      }
    `;

const realmConfig: LooseSingleCardDocument = {
  data: {
    type: 'card',
    attributes: {
      cardInfo: { name: 'Head Address Realm' },
      hostRoutingRules: [{ path: '/posts/:id', card: './Post/:id' }],
    },
    meta: {
      adoptsFrom: {
        module: rri('@cardstack/base/realm-config'),
        name: 'RealmConfig',
      },
    },
  },
};

function ogURL(headHTML: string | null | undefined): string | undefined {
  return headHTML?.match(
    /<meta [^>]*property="og:url"[^>]*content="([^"]*)"/,
  )?.[1];
}

module(basename(import.meta.filename), function (hooks) {
  let testDbAdapter: DBAdapter;

  setupPermissionedRealmCached(hooks, {
    mode: 'beforeEach',
    realmURL: testRealm,
    permissions: {
      '*': ['read'],
    },
    fileSystem: {
      'site.gts': SITE_GTS,
      'Post/hello.json': {
        data: {
          attributes: { headline: 'Hello' },
          meta: { adoptsFrom: { module: rri('../site'), name: 'Post' } },
        },
      },
      'note.json': {
        data: {
          attributes: { body: 'A note' },
          meta: { adoptsFrom: { module: rri('./site'), name: 'Note' } },
        },
      },
      'realm.json': realmConfig,
    },
    onRealmSetup({ dbAdapter }) {
      testDbAdapter = dbAdapter;
    },
  });

  test("the stored head's og:url is the address a route gives the card, else the card's URL", async function (assert) {
    let post = await prerenderedHtmlRowFor(
      testDbAdapter,
      `${testRealm}Post/hello.json`,
    );
    assert.strictEqual(
      ogURL(post?.head_html),
      `${testRealm}posts/hello`,
      `the post's og:url is its routed address (head: ${post?.head_html})`,
    );

    let note = await prerenderedHtmlRowFor(
      testDbAdapter,
      `${testRealm}note.json`,
    );
    assert.strictEqual(
      ogURL(note?.head_html),
      `${testRealm}note`,
      `the note's og:url is its own URL (head: ${note?.head_html})`,
    );
  });
});
