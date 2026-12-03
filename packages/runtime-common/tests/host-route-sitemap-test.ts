import type { HostRouteFindCardRequest } from '../host-route-canonical-address.ts';
import type { HostRouteLoadRequest } from '../host-route-resolver.ts';
import {
  hostRouteSitemap,
  type HostRouteListCardsRequest,
} from '../host-route-sitemap.ts';
import {
  validateHostRoutes,
  type HostRoute,
  type HostRouteTypeInfo,
} from '../host-routes.ts';
import type { RawHostRoutingRule } from '../realm.ts';
import type { ResolvedCodeRef } from '../code-ref.ts';
import type { SharedTests } from '../helpers/index.ts';
import { VirtualNetwork } from '../virtual-network.ts';

// The sitemap's addresses, against a fake index that the visitor reads in
// full. The index's own search is exercised by the realm server's host URL
// sitemap tests.

const REALM = 'http://realm.test/site/';
const MODULE = `${REALM}types`;

const contains = { type: 'contains' as const, isPrimitive: true };

const TYPES: Record<string, HostRouteTypeInfo> = {
  Post: {
    key: `${MODULE}/Post`,
    types: [`${MODULE}/Post`],
    isCardType: true,
    fields: { slug: contains, status: contains },
  },
};

function type(name: string): ResolvedCodeRef {
  return { module: MODULE, name } as ResolvedCodeRef;
}

function routesFor(rules: RawHostRoutingRule[]): readonly HostRoute[] {
  let { routes, warnings } = validateHostRoutes(rules, {
    realmURL: new URL(REALM),
    virtualNetwork: new VirtualNetwork(),
    lookupType: (ref) => (ref.module === MODULE ? TYPES[ref.name] : undefined),
  });
  let dropped = warnings.filter((w) => w.dropped);
  if (dropped.length > 0) {
    throw new Error(`test routes were dropped: ${JSON.stringify(dropped)}`);
  }
  return routes;
}

interface FakeCard {
  type: string;
  values?: Record<string, unknown>;
}

// A fake index keyed by local id, sorted by card URL as a search is. A
// filter is a type, with an optional `eq` `where`.
class FakeIndex {
  finds: HostRouteFindCardRequest[] = [];
  loads: HostRouteLoadRequest[] = [];
  lists: HostRouteListCardsRequest[] = [];
  private cards: [string, FakeCard][];

  constructor(cards: Record<string, FakeCard>) {
    this.cards = Object.entries(cards)
      .map(([id, card]): [string, FakeCard] => [`${REALM}${id}`, card])
      .sort(([a], [b]) => a.localeCompare(b));
  }

  private fits(card: FakeCard, typeName?: string, where?: unknown) {
    if (typeName && card.type !== typeName) {
      return false;
    }
    let eq = (where as { eq?: Record<string, unknown> } | undefined)?.eq;
    return !eq || Object.entries(eq).every(([f, v]) => card.values?.[f] === v);
  }

  private indexed(cardHref: string, card: FakeCard, fields: readonly string[]) {
    return {
      cardHref,
      values: Object.fromEntries(fields.map((f) => [f, card.values?.[f]])),
    };
  }

  load = async (request: HostRouteLoadRequest) => {
    this.loads.push(request);
    let found = this.cards.find(([href]) => href === request.cardHref);
    return found ? { cardHref: request.cardHref } : undefined;
  };

  findCard = async (request: HostRouteFindCardRequest) => {
    this.finds.push(request);
    let found = this.cards.find(([href]) => href === request.cardHref);
    if (!found || !this.fits(found[1], request.type.name, request.where)) {
      return undefined;
    }
    return this.indexed(request.cardHref, found[1], request.valueFields);
  };

  listCards = async (request: HostRouteListCardsRequest) => {
    this.lists.push(request);
    let filter = request.filter as
      | { type?: ResolvedCodeRef; on?: ResolvedCodeRef; every?: unknown[] }
      | undefined;
    let typeName = (filter?.type ?? filter?.on)?.name;
    let where = filter?.every?.[0];
    let matching = this.cards.filter(([, card]) =>
      this.fits(card, typeName, where),
    );
    return {
      cards: matching
        .slice(0, request.limit)
        .map(([href, card]) => this.indexed(href, card, request.valueFields)),
      complete: matching.length <= request.limit,
    };
  };
}

async function sitemap(
  rules: RawHostRoutingRule[],
  index: FakeIndex,
  maxURLs?: number,
) {
  return await hostRouteSitemap({
    routes: routesFor(rules),
    realmURL: new URL(REALM),
    load: index.load,
    findCard: index.findCard,
    listCards: index.listCards,
    ...(maxURLs !== undefined ? { maxURLs } : {}),
  });
}

const POSTS: Record<string, FakeCard> = {
  'Post/a': { type: 'Post', values: { slug: 'alpha', status: 'published' } },
  'Post/b': { type: 'Post', values: { slug: 'beta', status: 'published' } },
  'Post/c': { type: 'Post', values: { slug: 'gamma', status: 'draft' } },
  // The same slug as Post/a, so the two share an address.
  'Post/d': { type: 'Post', values: { slug: 'alpha', status: 'published' } },
};

const RULES: RawHostRoutingRule[] = [
  { path: '/p/:id', card: './Post/:id', statusCode: 301 },
  {
    path: '/posts/:slug',
    type: type('Post'),
    where: { eq: { status: 'published' } },
    match: { slug: ':slug' },
  },
];

const tests: SharedTests<unknown> = Object.freeze({
  'hostRouteSitemap: lists each address once, never at an alias': async (
    assert,
  ) => {
    let index = new FakeIndex(POSTS);
    let result = await sitemap(RULES, index);
    assert.deepEqual(
      result.entries.map((e) => e.address),
      ['/posts/alpha', '/posts/beta'],
      'the draft has only the alias, and a shared value is listed once',
    );
    assert.true(result.complete);
  },

  'hostRouteSitemap: reads a field match from its list': async (assert) => {
    let index = new FakeIndex(POSTS);
    await sitemap(RULES, index);
    assert.strictEqual(index.lists.length, 1, 'one list of the posts');
    assert.strictEqual(index.finds.length, 0, 'no search for each card');
  },

  'hostRouteSitemap: stops at the cap': async (assert) => {
    let index = new FakeIndex(POSTS);
    let result = await sitemap(
      [{ path: '/posts/:id', card: './Post/:id' }],
      index,
      2,
    );
    assert.deepEqual(
      result.entries.map((e) => e.address),
      ['/posts/a', '/posts/b'],
    );
    assert.false(result.complete, 'the sitemap says it left addresses out');
  },
});

export default tests;
