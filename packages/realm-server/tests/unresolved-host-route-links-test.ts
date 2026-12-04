import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';

import { rri } from '@cardstack/runtime-common';
import type {
  DBAdapter,
  LooseSingleCardDocument,
  UnresolvedHostRouteLinkRecord,
} from '@cardstack/runtime-common';
import { setupPermissionedRealmCached } from './helpers/index.ts';
import { prerenderedHtmlRowFor } from './helpers/indexing.ts';

// A realm URL no other test module uses. Every test database starts its job
// ids at 1, and the shared prerender tabs reuse a realm's routes within one
// job, keyed on the realm URL and the job id, so a realm at a URL another
// module used could be rendered with that module's routes.
const testRealm = new URL('http://127.0.0.1:4445/unresolved-links/');

// A realm with a route for tags and none for authors. Each post's isolated
// template links to a tag by type and field values; the linking post also
// links to an author, for which the realm has no route.
const CARDS_GTS = `
  import { CardDef, Component, field, contains } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  import { hrefTo } from "@cardstack/base/href-to";

  export class Tag extends CardDef {
    @field slug = contains(StringField);
  }

  export class Author extends CardDef {
    @field slug = contains(StringField);
  }

  export class RoutedPost extends CardDef {
    static isolated = class Isolated extends Component<typeof this> {
      <template>
        <a data-tag-link href={{hrefTo Tag slug="crag"}}>crag</a>
      </template>
    };
  }

  export class LinkingPost extends CardDef {
    static isolated = class Isolated extends Component<typeof this> {
      <template>
        <a data-tag-link href={{hrefTo Tag slug="crag"}}>crag</a>
        <a data-author-link href={{hrefTo Author slug="jane"}}>jane</a>
      </template>
    };
  }
`;

function post(name: string): LooseSingleCardDocument {
  return {
    data: {
      type: 'card',
      attributes: {},
      meta: { adoptsFrom: { module: rri('./cards'), name } },
    },
  };
}

function makeFileSystem(): Record<string, string | LooseSingleCardDocument> {
  return {
    'cards.gts': CARDS_GTS,
    'routed-post.json': post('RoutedPost'),
    'linking-post.json': post('LinkingPost'),
    'realm.json': {
      data: {
        type: 'card',
        attributes: {
          cardInfo: { name: 'Unresolved links' },
          hostRoutingRules: [
            {
              path: '/tags/:slug',
              type: { module: './cards', name: 'Tag' },
              match: { slug: ':slug' },
            },
          ],
        },
        meta: {
          adoptsFrom: {
            module: rri('@cardstack/base/realm-config'),
            name: 'RealmConfig',
          },
        },
      },
    },
  };
}

function compactHTML(html: string | null | undefined): string {
  return (html ?? '(null)').replace(/\s+/g, ' ').slice(0, 2000);
}

module(basename(import.meta.filename), function (hooks) {
  let dbAdapter: DBAdapter;

  setupPermissionedRealmCached(hooks, {
    mode: 'beforeEach',
    realmURL: testRealm,
    permissions: { '*': ['read'] },
    fileSystem: makeFileSystem(),
    onRealmSetup({ dbAdapter: adapter }) {
      dbAdapter = adapter;
    },
  });

  test("a link that doesn't resolve is stored in the diagnostics of the card's prerendered row", async function (assert) {
    let row = await prerenderedHtmlRowFor(
      dbAdapter,
      `${testRealm}linking-post.json`,
    );
    assert.ok(row, 'the linking post has a prerendered row');
    assert.ok(
      row?.isolated_html?.includes(`href="${testRealm}tags/crag"`),
      `the tag link has its routed address (html: ${compactHTML(
        row?.isolated_html,
      )})`,
    );
    let diagnostics = (row?.diagnostics ?? {}) as Record<string, unknown>;
    let records = (diagnostics.unresolvedHostRouteLinks ??
      []) as UnresolvedHostRouteLinkRecord[];
    // Each format that renders the isolated template (the markdown format
    // does too) adds its name to the link's one entry.
    assert.deepEqual(
      records.map(({ formats: _formats, ...link }) => link),
      [
        {
          form: 'type',
          target: 'Author (slug)',
          reason: 'no-route',
          realmURL: testRealm.href,
        },
      ],
      `only the author link is stored, with its reason (records: ${JSON.stringify(
        records,
      )})`,
    );
    assert.ok(
      records[0]?.formats.includes('isolated'),
      'the isolated format is among the formats that had the link',
    );
    assert.strictEqual(
      diagnostics.unresolvedHostRouteLinksDropped,
      undefined,
      'no link was left out',
    );
  });

  test('a card whose links all resolve stores no unresolved links', async function (assert) {
    let row = await prerenderedHtmlRowFor(
      dbAdapter,
      `${testRealm}routed-post.json`,
    );
    assert.ok(row, 'the routed post has a prerendered row');
    assert.ok(
      row?.isolated_html?.includes(`href="${testRealm}tags/crag"`),
      `the tag link has its routed address (html: ${compactHTML(
        row?.isolated_html,
      )})`,
    );
    let diagnostics = (row?.diagnostics ?? {}) as Record<string, unknown>;
    assert.strictEqual(
      diagnostics.unresolvedHostRouteLinks,
      undefined,
      'no unresolved links are stored',
    );
  });
});
