import { on } from '@ember/modifier';
import { getOwner } from '@ember/owner';
import {
  click,
  currentURL,
  scrollTo,
  settled,
  triggerEvent,
  triggerKeyEvent,
  visit,
  waitFor,
  waitUntil,
} from '@ember/test-helpers';

import { getService } from '@universal-ember/test-support';
import { getPageTitle } from 'ember-page-title/test-support';
import window from 'ember-window-mock';
import { module, test } from 'qunit';

import {
  Deferred,
  hostRouteAddress,
  isCardInstance,
  validateHostRoutes,
  VirtualNetwork,
  type CardAPIForMatching,
  type HostRoute,
  type HostRouteTypeInfo,
  type HostRoutingRule,
  type RawHostRoutingRule,
} from '@cardstack/runtime-common';

import HostModeService, {
  type HostDynamicRoutes,
} from '@cardstack/host/services/host-mode-service';
import type StoreService from '@cardstack/host/services/store';

import {
  percySnapshot,
  setupLocalIndexing,
  setupOnSave,
  testHostModeRealmURL,
  setupAcceptanceTestRealm,
  SYSTEM_CARD_FIXTURE_CONTENTS,
  setupAuthEndpoints,
  setupUserSubscription,
  realmConfigCardJSON,
  setupRealmCacheTeardown,
  withCachedRealmSetup,
  type RealmContents,
} from '../helpers';
import { viewCardDemoCardSource } from '../helpers/cards/view-card-demo';
import { setupMockMatrix } from '../helpers/mock-matrix';
import { setupApplicationTest } from '../helpers/setup';

import type { CardDef as CardDefType } from '@cardstack/base/card-api';
import type * as HrefToModule from '@cardstack/base/href-to';

let testHostModeRealmURLWithoutRealm = testHostModeRealmURL.replace(
  /\/test\/?$/,
  '',
);

// Overrides to simulate a request to a host mode domain
class StubHostModeService extends HostModeService {
  get isActive() {
    return true;
  }

  get hostModeOrigin() {
    return removeTrailingSlash(testHostModeRealmURLWithoutRealm);
  }
}

class StubCustomSubdomainHostModeService extends StubHostModeService {
  get hostModeOrigin() {
    return removeTrailingSlash(testHostModeRealmURL);
  }
}

// The routing map normally arrives on the config meta tag the realm
// server rewrites per request, which no test server emits — so stub the
// getter that reads it. Paths and realm-relative targets are stored the
// way the server injects them: prefixed with the realm's mount pathname,
// which is `/test/` as this app sees it (`hostModeOrigin` absorbs the
// `/user` segment above).
class StubRoutingHostModeService extends StubHostModeService {
  get hostRoutingMap(): HostRoutingRule[] {
    return [
      { path: '/test/terms', id: `${testHostModeRealmURL}Pet/mango` },
      { path: '/test/tos', redirectTo: '/test/terms', statusCode: 302 },
      {
        path: '/test/docs',
        redirectTo: '/test/terms?section=intro',
        statusCode: 302,
      },
      {
        path: '/test/blog',
        redirectTo: 'https://boxel.example/posts',
        statusCode: 302,
      },
    ];
  }
}

// The card the realm's config names for a page that is not found arrives on
// the same config meta tag, so stub the getter that reads it.
class StubNotFoundCardHostModeService extends StubHostModeService {
  get notFoundCardId() {
    return `${testHostModeRealmURL}site-not-found`;
  }
}

// The card for a page whose card failed arrives the same way.
class StubErrorCardHostModeService extends StubHostModeService {
  get errorCardId() {
    return `${testHostModeRealmURL}site-error`;
  }
}

// `hostModeOrigin` is visitor-controllable — it hands back the
// `?hostModeOrigin=` query param verbatim whenever one is present — so a
// redirect must never resolve a realm-relative target against it. This
// stub returns an origin no redirect may land on.
class StubHijackedOriginHostModeService extends StubRoutingHostModeService {
  get hostModeOrigin() {
    return 'https://attacker.example';
  }
}

// Dynamic routes arrive on the same config meta tag as the routing map, so
// stub the raw config read, with routes validated here the way the server
// validates them; the service checks the value as it checks the injected
// one. The fixed rule stays in
// `hostRoutingMap`, where the server puts it.
const DYNAMIC_ROUTE_RULES: RawHostRoutingRule[] = [
  { path: '/terms', instance: { id: `${testHostModeRealmURL}Pet/mango` } },
  // Ahead of the card id templates that also fit a post's id, so that it is
  // the canonical route of a post.
  {
    path: '/posts/:slug',
    type: { module: `${testHostModeRealmURL}post`, name: 'Post' },
    match: { slug: ':slug' },
  },
  { path: '/pets/:pet', card: './Pet/:pet' },
  {
    path: '/by-name/:name',
    type: { module: `${testHostModeRealmURL}pet`, name: 'Pet' },
    match: { name: ':name' },
  },
  {
    path: '/folders/:folder',
    card: './:folder/index',
    routes: [{ path: '/:item', card: './:folder/:item' }],
  },
  { path: '/old-pets/:pet', redirectTo: '/pets/:pet', statusCode: 301 },
  { path: '/files/:name', card: './:name' },
  // Matches a card's own path, `/Pet/<id>`, but names no card there.
  { path: '/Pet/:pet', card: './Pets/:pet' },
];

function dynamicRoutes(): readonly HostRoute[] {
  let petKey = `${testHostModeRealmURL}pet/Pet`;
  let postKey = `${testHostModeRealmURL}post/Post`;
  let types: Record<string, HostRouteTypeInfo> = {
    [petKey]: {
      key: petKey,
      types: [petKey],
      isCardType: true,
      fields: { name: { type: 'contains', isPrimitive: true } },
    },
    [postKey]: {
      key: postKey,
      types: [postKey],
      isCardType: true,
      fields: { slug: { type: 'contains', isPrimitive: true } },
    },
  };
  let { routes, warnings } = validateHostRoutes(DYNAMIC_ROUTE_RULES, {
    realmURL: new URL(testHostModeRealmURL),
    virtualNetwork: new VirtualNetwork(),
    lookupType: (ref) => types[`${ref.module}/${ref.name}`],
  });
  let dropped = warnings.filter((w) => w.dropped);
  if (dropped.length > 0) {
    throw new Error(`test routes were dropped: ${JSON.stringify(dropped)}`);
  }
  return routes;
}

class StubDynamicRoutingHostModeService extends StubHostModeService {
  get hostRoutingMap(): HostRoutingRule[] {
    return [{ path: '/test/terms', id: `${testHostModeRealmURL}Pet/mango` }];
  }

  get hostDynamicRoutesConfig(): HostDynamicRoutes {
    return { realmURL: testHostModeRealmURL, routes: dynamicRoutes() };
  }
}

// The routing map of a full page load the server served through a dynamic
// route: it carries a serve rule for that page's path next to the fixed
// rules.
class StubBootstrappedDynamicRoutingHostModeService extends StubDynamicRoutingHostModeService {
  get hostRoutingMap(): HostRoutingRule[] {
    return [
      ...super.hostRoutingMap,
      { path: '/test/by-name/Mango', id: `${testHostModeRealmURL}Pet/mango` },
    ];
  }
}

class StubMalformedDynamicRoutingHostModeService extends StubDynamicRoutingHostModeService {
  get hostDynamicRoutesConfig(): HostDynamicRoutes {
    return { ...super.hostDynamicRoutesConfig, realmURL: 'not a realm url' };
  }
}

// A page served on a host URL whose URL and path differ from the realm's:
// the realm `https://app.boxel.ai/example-user/example-blog/` at its Boxel
// Space URL. The server translates the realm's URL to the host URL in every
// response there, the page's config included, so the config names the host
// URL and the realm's own URL never reaches the page. No test server
// translates, so the stub gives the config as the server sends it.
const HOST_URL_ORIGIN = 'https://example-user.boxel.space';
const HOST_URL = `${HOST_URL_ORIGIN}/example-blog/`;
const HOST_URL_REALM_URL = 'https://app.boxel.ai/example-user/example-blog/';

class StubHostURLHostModeService extends HostModeService {
  get isActive() {
    return true;
  }

  get hostModeOrigin() {
    return HOST_URL_ORIGIN;
  }

  // A fixed route, and the serve rule the server adds for the dynamically
  // routed page it served, both under the host URL's path.
  get hostRoutingMap(): HostRoutingRule[] {
    return [
      { path: '/example-blog/about', id: `${HOST_URL}Page/about` },
      { path: '/example-blog/posts/hello', id: `${HOST_URL}Post/hello` },
    ];
  }

  get hostDynamicRoutesConfig(): HostDynamicRoutes {
    let { routes, warnings } = validateHostRoutes(
      [
        { path: '/about', instance: { id: `${HOST_URL}Page/about` } },
        { path: '/posts/:slug', card: './Post/:slug' },
      ],
      {
        realmURL: new URL(HOST_URL),
        virtualNetwork: new VirtualNetwork(),
        lookupType: () => undefined,
      },
    );
    let dropped = warnings.filter((w) => w.dropped);
    if (dropped.length > 0) {
      throw new Error(`test routes were dropped: ${JSON.stringify(dropped)}`);
    }
    return { realmURL: HOST_URL, routes };
  }
}

// Registers `Stub` as the host mode service. The services that hold it are
// made again too: the realm's index renders each card's head, whose og:url
// is a link, so the link service may already hold the host mode service from
// before, and the link navigation service may hold both. The link service is
// looked up at once, as the app's boot does, so that `hrefTo` finds it.
function useHostModeService(context: object, Stub: typeof HostModeService) {
  let owner = getOwner(context)!;
  let ownerWithUnregister = owner as {
    unregister?: (fullName: string) => void;
  };
  ownerWithUnregister.unregister?.('service:host-mode-service');
  owner.register('service:host-mode-service', Stub);
  ownerWithUnregister.unregister?.('service:host-link-navigation');
  ownerWithUnregister.unregister?.('service:host-route-links');
  owner.lookup('service:host-route-links');
}

module('Acceptance | host mode tests', function (hooks) {
  // The `hrefTo` helper of the loader the app renders with, which the link
  // page's routed link calls. Set by the tests that use that page.
  let linkHrefTo: (typeof HrefToModule)['hrefTo'] | undefined;
  hooks.afterEach(function () {
    linkHrefTo = undefined;
  });
  // Only the `link clicks` module uses the posts and the link page, so only
  // its realm holds them. That module sets this in its `before` hook. QUnit
  // runs all `before` hooks ahead of the `beforeEach` that sets up the realm.
  let withLinkPage = false;

  setupApplicationTest(hooks);
  setupLocalIndexing(hooks);
  setupRealmCacheTeardown(hooks);
  setupOnSave(hooks);

  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: '@testuser:localhost',
    activeRealms: [testHostModeRealmURL],
  });

  let { setActiveRealms, setExpiresInSec, createAndJoinRoom } = mockMatrixUtils;

  hooks.beforeEach(function (this) {
    useHostModeService(this, StubHostModeService);
  });

  hooks.beforeEach(async function () {
    createAndJoinRoom({
      sender: '@testuser:localhost',
      name: 'room-test',
    });
    setupUserSubscription();
    setupAuthEndpoints();

    setExpiresInSec(60 * 60);

    let loader = getService('loader-service').loader;
    let cardApi: typeof import('@cardstack/base/card-api');
    let string: typeof import('@cardstack/base/string');
    cardApi = await loader.import('@cardstack/base/card-api');
    string = await loader.import('@cardstack/base/string');

    let { field, contains, linksTo, CardDef, Component } = cardApi;
    let { default: StringField } = string;

    class Pet extends CardDef {
      static displayName = 'Pet';
      static headerColor = '#355e3b';
      @field name = contains(StringField);
      @field cardTitle = contains(StringField, {
        computeVia: function (this: Pet) {
          return this.name;
        },
      });
      static embedded = class Embedded extends Component<typeof this> {
        <template>
          <h3 data-test-pet={{@model.name}}>
            <@fields.name />
          </h3>
        </template>
      };
      static isolated = class Isolated extends Component<typeof this> {
        <template>
          <div class='pet-isolated'>
            <h2 data-test-pet-isolated={{@model.name}}>
              <@fields.name />
            </h2>
          </div>
          <style scoped>
            .pet-isolated {
              height: 100%;
              background-color: #355e3b;
            }
            h2 {
              margin: 0;
              padding: 20px;
              color: white;
            }
          </style>
        </template>
      };
    }

    // An error page as a site's author would write one.
    class SiteError extends CardDef {
      static displayName = 'Site Error';
      static isolated = class Isolated extends Component<typeof this> {
        <template>
          <div data-test-site-error>
            <h1>This page did not load.</h1>
            <p>Try again in a minute.</p>
          </div>
        </template>
      };
    }

    // A not-found page as a site's author would write one.
    class SiteNotFound extends CardDef {
      static displayName = 'Site Not Found';
      static isolated = class Isolated extends Component<typeof this> {
        <template>
          <div class='site-not-found' data-test-site-not-found>
            <h1>We looked everywhere.</h1>
            <p>That page is not on this site.</p>
            <a href='/'>Back to the home page</a>
          </div>
          <style scoped>
            .site-not-found {
              height: 100%;
              display: flex;
              flex-direction: column;
              align-items: center;
              justify-content: center;
              gap: var(--boxel-sp);
              background-color: var(--background);
              color: var(--foreground);
            }
            h1,
            p {
              margin: 0;
            }
            a {
              color: var(--primary);
            }
          </style>
        </template>
      };
    }
    // Far taller than the test container, so the stack has room to scroll.
    class TallStackCard extends CardDef {
      static displayName = 'Tall Stack Card';
      @field targetCardURL = contains(StringField);

      static isolated = class Isolated extends Component<typeof this> {
        openTarget = () => {
          let target = this.args.model.targetCardURL;
          if (target) {
            this.args.viewCard?.(new URL(target));
          }
        };

        <template>
          <article class='tall-stack-card'>
            <button
              type='button'
              {{on 'click' this.openTarget}}
              data-test-tall-stack-card-open
            >Open next</button>
          </article>
          <style scoped>
            .tall-stack-card {
              height: 200rem;
            }
          </style>
        </template>
      };
    }
    class Whitepaper extends CardDef {
      static displayName = 'Boxel Whitepaper';
      static prefersWideFormat = true;

      @field cardTitle = contains(StringField, {
        computeVia: function () {
          return 'Boxel Whitepaper';
        },
      });

      static isolated = class Isolated extends Component<typeof this> {
        <template>
          <article class='whitepaper' data-test-whitepaper>
            <header class='wp-header'>
              <h1>Boxel Whitepaper</h1>
              <p class='wp-subtitle'>A System for Composable Software in the Age
                of Abundant Code</p>
              <p class='wp-byline'>By Chris Tse, Cardstack Foundation — January
                2026</p>
            </header>
            <section>
              <h2>Executive Summary</h2>
              <p>We are witnessing the most significant shift in software
                development since the invention of high-level programming
                languages. Large language models (LLMs) can now generate
                functional code in seconds. Yet the infrastructure surrounding
                that code—the databases, the deployment pipelines, the security
                models, the economic relationships—remains trapped in paradigms
                from the 1990s.</p>
              <p>The result is a peculiar kind of friction. You can ask Claude
                to write you a React component in thirty seconds, but deploying
                that component to production still requires navigating a maze of
                Git repositories, CI/CD pipelines, environment variables, SSL
                certificates, and cloud provider dashboards. The intelligence
                has arrived, but the architecture hasn't caught up.</p>
              <p>Boxel is what comes next: a complete environment where
                AI-generated software can be created, run, evolved, and
                monetized without ever leaving a coherent system. Not another
                tool to add to your stack—a replacement for the stack itself.</p>
            </section>
            <section>
              <h2>1. The Fragmentation Problem</h2>
              <p>Open your browser tabs right now. If you're building anything
                with AI, you probably have ChatGPT or Claude open for ideation
                and code generation. Cursor or Windsurf for editing that code in
                context. V0 or Lovable for generating UI components. GitHub for
                version control. Vercel or Netlify for deployment. Notion or
                Confluence for documentation. Figma for design. Slack or Discord
                for communication.</p>
              <p>Each of these tools is excellent at what it does. Each
                represents millions of dollars in engineering investment and
                years of refinement. And each is a silo.</p>
              <p>The workflow: describe an idea to ChatGPT, copy the code into
                Cursor, commit to GitHub, deploy to Vercel, document in Notion,
                share in Slack. At each boundary, you lose context. The AI that
                helped you write the code doesn't know how you deployed it. The
                documentation system doesn't understand the code it describes.</p>
              <p>The irony is acute. We have AI systems capable of understanding
                complex software in its entirety—but we force them to operate
                through disconnected interfaces, each with its own
                authentication, its own data model, its own limitations. We have
                given AI the ability to think holistically while constraining it
                to act in fragments.</p>
            </section>
          </article>

          <style scoped>
            .whitepaper {
              max-width: 50rem;
              margin: 0 auto;
              padding: 2rem;
              font-family: Georgia, serif;
              line-height: 1.7;
            }
            .wp-header {
              border-bottom: 2px solid var(--boxel-purple, #6638d0);
              margin-bottom: 2rem;
              padding-bottom: 1rem;
            }
            h1 {
              font-size: 2rem;
              margin: 0 0 0.5rem;
            }
            h2 {
              font-size: 1.3rem;
              margin: 2rem 0 0.75rem;
            }
            p {
              margin: 0 0 1rem;
            }
            .wp-subtitle {
              font-style: italic;
              font-size: 1.1rem;
              margin: 0 0 0.25rem;
            }
            .wp-byline {
              color: #666;
              font-size: 0.9rem;
              margin: 0;
            }
          </style>
        </template>
      };
    }

    class Post extends CardDef {
      static displayName = 'Post';
      @field slug = contains(StringField);
      @field cardTitle = contains(StringField, {
        computeVia: function (this: Post) {
          return this.slug;
        },
      });
      static isolated = class Isolated extends Component<typeof this> {
        <template>
          <h2 data-test-post-isolated={{@model.slug}}><@fields.slug /></h2>
        </template>
      };
    }
    // A page of links, one for each way a click on a link can go.
    class LinkPage extends CardDef {
      static displayName = 'Link Page';
      @field post = linksTo(Post);
      // A post whose slug another post shares, and sorts after it.
      @field twin = linksTo(Post);

      static isolated = class Isolated extends Component<typeof this> {
        realm = testHostModeRealmURL;
        handle = (event: Event) => event.preventDefault();
        routedHref = (card: CardDefType | null | undefined) =>
          linkHrefTo?.(card);

        <template>
          <nav>
            <a
              data-test-link='routed'
              href={{this.routedHref @model.post}}
            >Routed</a>
            <a
              data-test-link='routed-twin'
              href={{this.routedHref @model.twin}}
            >Routed twin</a>
            <a
              data-test-link='non-ascii'
              href='{{this.realm}}posts/josé'
            >Non-ASCII</a>
            <a data-test-link='by-hand' href='{{this.realm}}by-name/Mango'>By
              hand</a>
            {{! The app path of the by-hand link's address. }}
            <a data-test-link='relative' href='/test/by-name/Mango'>Relative</a>
            <a data-test-link='own-url' href='{{this.realm}}Pet/mango'>Own URL</a>
            <a data-test-link='fixed' href='{{this.realm}}terms'>Fixed</a>
            <a
              data-test-link='redirect'
              href='{{this.realm}}old-pets/mango'
            >Redirect</a>
            <a
              data-test-link='missing'
              href='{{this.realm}}posts/no-such-post'
            >Missing</a>
            <a
              data-test-link='failing'
              href='{{this.realm}}pets/unavailable'
            >Failing</a>
            <a
              data-test-link='new-tab'
              target='_blank'
              rel='noopener noreferrer'
              href='{{this.realm}}posts/trail-runner'
            >New tab</a>
            <a
              data-test-link='download'
              download
              href='{{this.realm}}posts/trail-runner'
            >Download</a>
            <a
              data-test-link='query'
              href='{{this.realm}}posts/trail-runner?ref=list'
            >Query</a>
            <a
              data-test-link='fragment'
              href='{{this.realm}}posts/trail-runner#comments'
            >Fragment</a>
            <a data-test-link='same-page-fragment' href='#links'>Same page</a>
            <a
              data-test-link='file'
              href='{{this.realm}}spring-guide.md'
            >File</a>
            <a
              data-test-link='other-realm'
              href='http://test-realm/user/other/posts/trail-runner'
            >Other realm</a>
            <a
              data-test-link='other-site'
              href='https://boxel.example/posts/trail-runner'
            >Other site</a>
            <a
              data-test-link='handled'
              href='{{this.realm}}posts/trail-runner'
              {{on 'click' this.handle}}
            >Handled</a>
          </nav>
        </template>
      };
    }

    let linkPageContents: RealmContents = {
      'post.gts': { Post },
      'link-page.gts': { LinkPage },
      'Post/trail-runner.json': {
        data: {
          attributes: { slug: 'trail-runner' },
          meta: {
            adoptsFrom: {
              module: `${testHostModeRealmURL}post`,
              name: 'Post',
            },
          },
        },
      },
      'Post/twin-a.json': {
        data: {
          attributes: { slug: 'twin' },
          meta: {
            adoptsFrom: {
              module: `${testHostModeRealmURL}post`,
              name: 'Post',
            },
          },
        },
      },
      'Post/twin-b.json': {
        data: {
          attributes: { slug: 'twin' },
          meta: {
            adoptsFrom: {
              module: `${testHostModeRealmURL}post`,
              name: 'Post',
            },
          },
        },
      },
      'Post/jose.json': {
        data: {
          attributes: { slug: 'josé' },
          meta: {
            adoptsFrom: {
              module: `${testHostModeRealmURL}post`,
              name: 'Post',
            },
          },
        },
      },
      'LinkPage/index.json': {
        data: {
          relationships: {
            post: {
              links: { self: `${testHostModeRealmURL}Post/trail-runner` },
            },
            twin: {
              links: { self: `${testHostModeRealmURL}Post/twin-b` },
            },
          },
          meta: {
            adoptsFrom: {
              module: `${testHostModeRealmURL}link-page`,
              name: 'LinkPage',
            },
          },
        },
      },
    };

    let realmOptions: Parameters<typeof setupAcceptanceTestRealm>[0] = {
      realmURL: testHostModeRealmURL,
      mockMatrixUtils,
      permissions: {
        '*': ['read'],
      },
      contents: {
        ...SYSTEM_CARD_FIXTURE_CONTENTS,
        ...(withLinkPage ? linkPageContents : {}),
        'pet.gts': { Pet },
        'site-not-found.gts': { SiteNotFound },
        'site-error.gts': { SiteError },
        'site-error.json': {
          data: {
            attributes: {},
            meta: {
              adoptsFrom: {
                module: `${testHostModeRealmURL}site-error`,
                name: 'SiteError',
              },
            },
          },
        },
        'site-not-found.json': {
          data: {
            attributes: {},
            meta: {
              adoptsFrom: {
                module: `${testHostModeRealmURL}site-not-found`,
                name: 'SiteNotFound',
              },
            },
          },
        },
        'whitepaper.gts': { Whitepaper },
        'view-card-demo.gts': viewCardDemoCardSource,
        'tall-stack-card.gts': { TallStackCard },
        'TallStackCard/1.json': {
          data: {
            attributes: {
              targetCardURL: `${testHostModeRealmURL}TallStackCard/2.json`,
            },
            meta: {
              adoptsFrom: {
                module: `${testHostModeRealmURL}tall-stack-card`,
                name: 'TallStackCard',
              },
            },
          },
        },
        'TallStackCard/2.json': {
          data: {
            attributes: {},
            meta: {
              adoptsFrom: {
                module: `${testHostModeRealmURL}tall-stack-card`,
                name: 'TallStackCard',
              },
            },
          },
        },
        'TallStackCard/3.json': {
          data: {
            attributes: {
              targetCardURL: `${testHostModeRealmURL}TallStackCard/4.json`,
            },
            meta: {
              adoptsFrom: {
                module: `${testHostModeRealmURL}tall-stack-card`,
                name: 'TallStackCard',
              },
            },
          },
        },
        'TallStackCard/4.json': {
          data: {
            attributes: {},
            meta: {
              adoptsFrom: {
                module: `${testHostModeRealmURL}tall-stack-card`,
                name: 'TallStackCard',
              },
            },
          },
        },
        'Whitepaper/index.json': {
          data: {
            type: 'card',
            attributes: {},
            meta: {
              adoptsFrom: {
                module: `${testHostModeRealmURL}whitepaper`,
                name: 'Whitepaper',
              },
            },
          },
        },
        'Pet/mango.json': {
          data: {
            attributes: {
              name: 'Mango',
            },
            meta: {
              adoptsFrom: {
                module: `${testHostModeRealmURL}pet`,
                name: 'Pet',
              },
            },
          },
        },
        'ViewCardDemo/index.json': {
          data: {
            type: 'card',
            attributes: {
              cardTitle: 'Primary View Demo',
              targetCardURL: `${testHostModeRealmURL}ViewCardDemo/secondary.json`,
            },
            meta: {
              adoptsFrom: {
                module: `${testHostModeRealmURL}view-card-demo`,
                name: 'ViewCardDemo',
              },
            },
          },
        },
        'ViewCardDemo/secondary.json': {
          data: {
            type: 'card',
            attributes: {
              cardTitle: 'Secondary View Demo',
              targetCardURL: `${testHostModeRealmURL}ViewCardDemo/tertiary.json`,
            },
            meta: {
              adoptsFrom: {
                module: `${testHostModeRealmURL}view-card-demo`,
                name: 'ViewCardDemo',
              },
            },
          },
        },
        'ViewCardDemo/tertiary.json': {
          data: {
            type: 'card',
            attributes: {
              cardTitle: 'Tertiary View Demo',
              targetCardURL: `${testHostModeRealmURL}ViewCardDemo/index.json`,
            },
            meta: {
              adoptsFrom: {
                module: `${testHostModeRealmURL}view-card-demo`,
                name: 'ViewCardDemo',
              },
            },
          },
        },
        'index.json': {
          data: {
            type: 'card',
            meta: {
              adoptsFrom: {
                module: '@cardstack/base/cards-grid',
                name: 'CardsGrid',
              },
            },
          },
        },
        'broken-card.gts': `
          import { contains, field, Component, CardDef } from '@cardstack/base/card-api';
          import StringField from '@cardstack/base/string';
          export class BrokenCard extends CardDef {
            static displayName = 'BrokenCard';
            @field name = contains(StringField);
            static isolated = class Isolated extends Component<typeof this> {
              <template><div>{{this.triggerError}}</div></template>
              get triggerError() {
                throw new Error('Intentional rendering error');
              }
            };
          }
        `,
        'BrokenCard/broken.json': {
          data: {
            attributes: {
              name: 'Broken',
            },
            meta: {
              adoptsFrom: {
                module: `${testHostModeRealmURL}broken-card`,
                name: 'BrokenCard',
              },
            },
          },
        },
        // A valid card definition whose module imports a dependency that does
        // not exist, so resolving the import 404s. The card itself is found;
        // it just can't load because a dependency is missing — a legitimate
        // error state, distinct from the card not being found.
        'missing-dep-card.gts': `
          import { Component, CardDef } from '@cardstack/base/card-api';
          import { MissingThing } from './missing-dependency';
          export class MissingDepCard extends CardDef {
            static displayName = 'MissingDepCard';
            static isolated = class Isolated extends Component<typeof this> {
              <template><div>{{MissingThing}}</div></template>
            };
          }
        `,
        'MissingDepCard/instance.json': {
          data: {
            meta: {
              adoptsFrom: {
                module: `${testHostModeRealmURL}missing-dep-card`,
                name: 'MissingDepCard',
              },
            },
          },
        },
        'spring-guide.md':
          '# Spring Guide\n\nSprings settle toward their target.\n',
        'realm.json': realmConfigCardJSON({
          name: 'Test Workspace B',
          backgroundURL:
            '/test-fixtures/realm-images/pawel-czerwinski-Ly-ZLa-A5jti-Y-unsplash.jpg',
          iconURL: '/test-fixtures/realm-images/boxel-logo.png',
        }),
      },
    };

    // The realm is indexed once per module and restored from a snapshot for
    // each later test. A realm that also holds the link page has a cache key
    // of its own.
    await withCachedRealmSetup(
      withLinkPage ? 'with link page' : 'without link page',
      () => setupAcceptanceTestRealm(realmOptions),
    );

    setActiveRealms([testHostModeRealmURL]);
  });

  test('a published page draws a default width card full width, with no background and no border', async function (assert) {
    await visit('/test/Pet/mango.json');

    assert
      .dom(`[data-test-host-mode-card="${testHostModeRealmURL}Pet/mango"]`)
      .exists();
    assert
      .dom('[data-test-host-mode-content]')
      .hasStyle(
        { 'background-image': 'none' },
        'the realm background is not drawn',
      );
    assert
      .dom('[data-test-host-mode-primary-card]')
      .hasStyle(
        { 'box-shadow': 'none', 'border-radius': '0px' },
        'the card has no border and no rounded corners',
      );
    let content = document.querySelector<HTMLElement>(
      '[data-test-host-mode-content]',
    )!;
    let card = document.querySelector<HTMLElement>(
      '[data-test-host-mode-primary-card]',
    )!;
    assert.strictEqual(
      card.offsetWidth,
      content.clientWidth,
      'the card spans the full width',
    );
    assert.strictEqual(getPageTitle(), 'Mango');

    await percySnapshot(assert);

    let stackedCardId = `${testHostModeRealmURL}ViewCardDemo/secondary`;
    let hostModeStackValue = encodeURIComponent(
      JSON.stringify([stackedCardId]),
    );
    await visit(`/test/Pet/mango.json?hostModeStack=${hostModeStackValue}`);
    assert
      .dom(
        `[data-test-host-mode-stack-item="${stackedCardId}"] [data-test-host-mode-card-loaded]`,
      )
      .hasStyle(
        { 'border-radius': '20px' },
        'a card opened on top keeps its rounded corners',
      );
  });

  test('visiting a full width card in host mode', async function (assert) {
    await visit('/test');

    assert
      .dom(`[data-test-host-mode-card="${testHostModeRealmURL}index"]`)
      .exists();
    assert.strictEqual(getPageTitle(), 'Test Workspace B');
    assert
      .dom('[data-test-host-mode-primary-card]')
      .hasStyle(
        { 'border-radius': '0px' },
        'the card is drawn full width, with no rounded corners',
      );

    await percySnapshot(assert);
  });

  test('host mode fetches the card head from the search API and injects it', async function (assert) {
    // The head prefetch goes to the realm server through the global fetch
    // rather than the virtual network. Intercept the head query, assert where
    // it went and its shape, and answer with an entry doc whose `html`
    // resource carries the head markup so the injection path is exercised
    // end-to-end.
    let cardUrl = `${testHostModeRealmURL}Pet/mango`;
    let htmlId = `${cardUrl}#head#${testHostModeRealmURL}pet/Pet`;
    let capturedHeadQuery: any;
    let capturedHeadSearchURL: string | undefined;
    let realFetch = globalThis.fetch;
    globalThis.fetch = async (input: any, init?: any) => {
      let url = typeof input === 'string' ? input : (input?.url ?? '');
      if (url.includes('_federated-search') && init?.body) {
        let body = JSON.parse(init.body);
        if (body?.filter?.eq?.htmlQuery) {
          capturedHeadQuery = body;
          capturedHeadSearchURL = url;
          return new Response(
            JSON.stringify({
              data: [
                {
                  type: 'entry',
                  id: cardUrl,
                  relationships: {
                    html: { data: [{ type: 'html', id: htmlId }] },
                  },
                },
              ],
              included: [
                {
                  type: 'html',
                  id: htmlId,
                  attributes: {
                    format: 'head',
                    html: '<title data-test-card-head-title>Mango</title>\n<meta property="og:title" content="Mango" />',
                  },
                },
              ],
              meta: { page: { total: 1 } },
            }),
            {
              status: 200,
              headers: { 'content-type': 'application/vnd.card+json' },
            },
          );
        }
      }
      return realFetch(input, init);
    };

    // The realm server serves index.html with these boundary markers, between
    // which the host injects the card's prerendered <head>. The test harness
    // index.html has none, so stand them in to observe the injection.
    let headStart = document.createElement('meta');
    headStart.setAttribute('data-boxel-head-start', '');
    let headEnd = document.createElement('meta');
    headEnd.setAttribute('data-boxel-head-end', '');
    document.head.append(headStart, headEnd);

    try {
      await visit('/test/Pet/mango.json');

      // A realm mounted at `/` on its host URL owns `/_federated-search`
      // there, so the head search must not go to the host URL's origin.
      assert.ok(capturedHeadSearchURL, 'the head search was sent');
      assert.notStrictEqual(
        new URL(capturedHeadSearchURL ?? 'about:blank').origin,
        new URL(testHostModeRealmURL).origin,
        'searches the realm server, not the host URL',
      );

      // The request is the head query: html-only fieldset, the `head`
      // htmlQuery, scoped to the visited card.
      assert.deepEqual(
        capturedHeadQuery?.fields,
        { entry: ['html'] },
        'requests only the html branch',
      );
      assert.strictEqual(
        capturedHeadQuery?.filter?.eq?.htmlQuery?.eq?.format,
        'head',
        'selects the head rendering',
      );
      assert.deepEqual(
        capturedHeadQuery?.cardUrls,
        [`${cardUrl}.json`],
        'scoped to the visited card',
      );

      // og:title is emitted only by the prerendered card <head> (ember-page-title
      // never does), so it uniquely marks the injected markup.
      let ogTitle = document.head.querySelector('meta[property="og:title"]');
      assert.ok(
        ogTitle,
        'the head markup from the search response is injected',
      );
      assert.strictEqual(
        ogTitle?.getAttribute('content'),
        'Mango',
        'the injected head markup is the visited card head',
      );

      let hostModeService = getService('host-mode-service') as HostModeService;
      assert.true(
        hostModeService.headTemplateContainsTitle,
        'the fetched head markup carries a title',
      );
    } finally {
      globalThis.fetch = realFetch;
      for (let node = headStart.nextSibling; node && node !== headEnd; ) {
        let next = node.nextSibling;
        node.remove();
        node = next;
      }
      headStart.remove();
      headEnd.remove();
    }
  });

  test('visiting a Markdown file in host mode renders it', async function (assert) {
    let fileURL = `${testHostModeRealmURL}spring-guide.md`;

    await visit('/test/spring-guide.md');

    assert.dom(`[data-test-host-mode-card="${fileURL}"]`).exists();
    assert
      .dom(`[data-test-host-mode-card="${fileURL}"]`)
      .containsText('Springs settle toward their target.');
    assert.dom('.host-mode-card').doesNotContainText('Loading card…');
  });

  test('a Markdown file in the stack renders and is named in the breadcrumbs', async function (assert) {
    let fileURL = `${testHostModeRealmURL}spring-guide.md`;
    let hostModeStackValue = encodeURIComponent(JSON.stringify([fileURL]));

    await visit(`/test/Pet/mango.json?hostModeStack=${hostModeStackValue}`);

    assert
      .dom(`[data-test-host-mode-stack-item="${fileURL}"]`)
      .containsText('Springs settle toward their target.');
    assert
      .dom(`[data-test-host-mode-stack-item="${fileURL}"]`)
      .doesNotContainText('Loading card…');
    assert
      .dom(`[data-test-host-mode-breadcrumb="${fileURL}"]`)
      .containsText('spring-guide.md');
  });

  test('visiting a non-existent card shows an error', async function (assert) {
    let store = getService('store') as StoreService;
    let originalGet = store.get.bind(store);
    let gate = new Deferred<void>();
    let pending = new Deferred<void>();
    let targetId = `${testHostModeRealmURL}Pet/non-existent.json`;
    store.get = (async (...args: Parameters<StoreService['get']>) => {
      let [id] = args;
      if (id === targetId) {
        pending.fulfill();
        await gate.promise;
      }
      return (originalGet as StoreService['get'])(...args);
    }) as StoreService['get'];

    let visitPromise = visit('/test/Pet/non-existent.json');
    await pending.promise; // store.get is now blocked — loading state is active
    assert
      .dom('[data-test-host-loading]')
      .doesNotExist('Loading screen is never shown on host mode');
    gate.fulfill();

    await visitPromise;
    await waitFor('[data-test-host-mode-404]');
    assert
      .dom('[data-test-host-mode-404]')
      .containsText('This page could not be found.');
    assert.strictEqual(
      getPageTitle(),
      `Card not found: ${testHostModeRealmURL}Pet/non-existent`,
    );
    assert.dom('[data-test-host-loading]').doesNotExist();

    store.get = originalGet;
  });

  test('visiting a card the realm refuses the visitor shows not found rather than an error', async function (assert) {
    // A realm with a policy answers a visitor's read of a card it refuses,
    // or of one that isn't there, with 401.
    let refusedCardURL = `${testHostModeRealmURL}Pet/private`;
    let refuse = async (request: Request) =>
      request.method === 'GET' &&
      request.url.replace(/\.json$/, '') === refusedCardURL
        ? new Response(
            JSON.stringify({
              errors: [
                {
                  status: 401,
                  code: 'actor-required',
                  title: 'Authentication required',
                },
              ],
            }),
            {
              status: 401,
              headers: { 'content-type': 'application/vnd.api+json' },
            },
          )
        : null;
    let { virtualNetwork } = getService('network');
    virtualNetwork.mount(refuse, { prepend: true });
    try {
      await visit('/test/Pet/private');

      await waitFor('[data-test-host-mode-404]');
      assert
        .dom('[data-test-host-mode-404]')
        .containsText('This page could not be found.');
      assert.dom('[data-test-card-error]').doesNotExist();
      assert.strictEqual(getPageTitle(), `Card not found: ${refusedCardURL}`);
    } finally {
      virtualNetwork.unmount(refuse);
    }
  });

  test('visiting a card whose dependency is missing surfaces the error rather than a 404', async function (assert) {
    await visit('/test/MissingDepCard/instance.json');

    await waitFor('[data-test-card-error]');
    // The card itself exists; one of its dependencies 404s. That is a
    // legitimate error state, not a missing card, so the error is surfaced
    // instead of the bare 404 placeholder.
    assert
      .dom('[data-test-host-mode-404]')
      .doesNotExist('a missing dependency is not a missing card');
    assert
      .dom('[data-test-card-error]')
      .containsText('This card contains an error');
    assert.strictEqual(
      getPageTitle(),
      `Error rendering ${testHostModeRealmURL}MissingDepCard/instance`,
    );
  });

  test('visiting a card with a rendering error shows an error', async function (assert) {
    await visit('/test/BrokenCard/broken.json');

    await waitFor('[data-test-card-error]');
    assert.dom('[data-test-card-error]').exists();
    assert
      .dom('[data-test-card-error]')
      .containsText('This card contains an error');
    assert.strictEqual(
      getPageTitle(),
      `Error rendering ${testHostModeRealmURL}BrokenCard/broken`,
    );
  });

  test('invoking viewCard from a card stacks the linked card', async function (assert) {
    let targetStackId = `${testHostModeRealmURL}ViewCardDemo/secondary`;

    await visit('/test/ViewCardDemo/index.json');

    await waitFor('[data-test-view-card-demo-button]');
    assert
      .dom(`[data-test-host-mode-stack-item="${targetStackId}"]`)
      .doesNotExist();

    await click('[data-test-view-card-demo-button]');
    await waitFor(`[data-test-host-mode-stack-item="${targetStackId}"]`);

    assert.dom(`[data-test-host-mode-stack-item="${targetStackId}"]`).exists();
  });

  test('clicking a card in card list stacks it', async function (assert) {
    await visit('/test'); // Visit the index card (CardsGrid)

    await click('[data-test-boxel-filter-list-button="All Cards"]');
    // Wait for the cards grid to render with cards
    await waitFor('[data-test-cards-grid-item]');

    // Verify the pet card is not in the stack initially
    assert
      .dom(
        `[data-test-host-mode-stack-item="${testHostModeRealmURL}Pet/mango"]`,
      )
      .doesNotExist();

    // Click on the pet card in the list
    await click(
      `[data-test-cards-grid-item="${testHostModeRealmURL}Pet/mango"]`,
    );

    // Wait for the card to be added to the stack
    await waitFor(
      `[data-test-host-mode-stack-item="${testHostModeRealmURL}Pet/mango"]`,
    );

    // Verify the card is now in the stack
    assert
      .dom(
        `[data-test-host-mode-stack-item="${testHostModeRealmURL}Pet/mango"]`,
      )
      .exists();

    // Verify the card content is rendered
    assert.dom('[data-test-pet-isolated="Mango"]').exists();
  });

  test('viewCard tabs persist after stacking and closing cards in host mode', async function (assert) {
    let primaryCardId = `${testHostModeRealmURL}ViewCardDemo/index`;
    let firstStackCardId = `${testHostModeRealmURL}ViewCardDemo/secondary`;
    let secondStackCardId = `${testHostModeRealmURL}ViewCardDemo/tertiary`;

    await visit('/test/ViewCardDemo/index.json');

    let primaryCardSelector = `[data-test-host-mode-card="${primaryCardId}"]`;
    await waitFor(
      `${primaryCardSelector} [data-test-view-card-demo-active-tab]`,
    );
    await waitFor(`${primaryCardSelector} [data-test-view-card-demo-button]`);
    assert
      .dom(`${primaryCardSelector} [data-test-view-card-demo-active-tab]`)
      .hasAttribute('data-test-view-card-demo-active-tab', 'overview');

    await click(
      `${primaryCardSelector} [data-test-view-card-demo-tab="details"]`,
    );

    assert
      .dom(`${primaryCardSelector} [data-test-view-card-demo-active-tab]`)
      .hasAttribute('data-test-view-card-demo-active-tab', 'details');

    await click(`${primaryCardSelector} [data-test-view-card-demo-button]`);

    let firstStackSelector = `[data-test-host-mode-stack-item="${firstStackCardId}"]`;
    await waitFor(
      `${firstStackSelector} [data-test-view-card-demo-active-tab]`,
    );
    await waitFor(`${firstStackSelector} [data-test-view-card-demo-button]`);
    await waitFor(firstStackSelector);

    assert
      .dom(`${firstStackSelector} [data-test-view-card-demo-active-tab]`)
      .hasAttribute('data-test-view-card-demo-active-tab', 'overview');

    await click(
      `${firstStackSelector} [data-test-view-card-demo-tab="history"]`,
    );

    assert
      .dom(`${firstStackSelector} [data-test-view-card-demo-active-tab]`)
      .hasAttribute('data-test-view-card-demo-active-tab', 'history');

    await click(`${firstStackSelector} [data-test-view-card-demo-button]`);

    let secondStackSelector = `[data-test-host-mode-stack-item="${secondStackCardId}"]`;
    await waitFor(`${secondStackSelector} [data-test-view-card-demo-button]`);
    await waitFor(secondStackSelector);

    await click(`[data-test-host-mode-breadcrumb="${firstStackCardId}"]`);

    await waitUntil(() => {
      return !document.querySelector(secondStackSelector);
    });

    assert
      .dom(`${firstStackSelector} [data-test-view-card-demo-active-tab]`)
      .hasAttribute('data-test-view-card-demo-active-tab', 'history');

    await click(`[data-test-host-mode-breadcrumb="${primaryCardId}"]`);

    await waitUntil(() => {
      return !document.querySelector(firstStackSelector);
    });

    assert
      .dom(`${primaryCardSelector} [data-test-view-card-demo-active-tab]`)
      .hasAttribute('data-test-view-card-demo-active-tab', 'details');
  });

  // The ViewCardDemo instances form a cycle — index → secondary → tertiary →
  // index — so tertiary's button is an "up" link back to the page the user is
  // already inside. Viewing a card already on the trail must unwind to it,
  // not stack a second copy of it.
  test('viewing the primary card from deeper in the trail closes the stack', async function (assert) {
    let primaryCardSelector = `[data-test-host-mode-card="${testHostModeRealmURL}ViewCardDemo/index"]`;
    let firstStackSelector = `[data-test-host-mode-stack-item="${testHostModeRealmURL}ViewCardDemo/secondary"]`;
    let secondStackSelector = `[data-test-host-mode-stack-item="${testHostModeRealmURL}ViewCardDemo/tertiary"]`;

    await visit('/test/ViewCardDemo/index.json');

    await waitFor(`${primaryCardSelector} [data-test-view-card-demo-button]`);
    await click(`${primaryCardSelector} [data-test-view-card-demo-button]`);
    await waitFor(`${firstStackSelector} [data-test-view-card-demo-button]`);
    await click(`${firstStackSelector} [data-test-view-card-demo-button]`);
    await waitFor(`${secondStackSelector} [data-test-view-card-demo-button]`);

    // tertiary targets the primary card
    await click(`${secondStackSelector} [data-test-view-card-demo-button]`);

    await waitUntil(() => !document.querySelector(secondStackSelector));
    assert
      .dom(firstStackSelector)
      .doesNotExist(
        'the whole trail unwinds to the root rather than stacking the primary card again',
      );
    assert.dom(primaryCardSelector).exists();
    // currentURL, not window.location: the latter is the test runner's own URL
    // and never carries the app's query params, so asserting null against it
    // would pass whether or not the param was cleared.
    assert.strictEqual(
      new URL(currentURL()!, 'http://localhost').searchParams.get(
        'hostModeStack',
      ),
      null,
      'the emptied stack drops out of the query param',
    );
  });

  // The unwind by the route a visitor can take: the scrim covers the primary
  // card, so only a stack item's own button is genuinely clickable.
  test('viewing a card below it in the trail unwinds to that card', async function (assert) {
    let belowCardId = `${testHostModeRealmURL}ViewCardDemo/secondary`;
    // index sits above secondary in the trail and targets it
    let topCardId = `${testHostModeRealmURL}ViewCardDemo/index`;
    let hostModeStackValue = encodeURIComponent(
      JSON.stringify([belowCardId, topCardId]),
    );

    // tertiary as primary keeps both stack cards off the root, so this takes the
    // unwind branch rather than the close-everything one.
    await visit(
      `/test/ViewCardDemo/tertiary.json?hostModeStack=${hostModeStackValue}`,
    );

    let topSelector = `[data-test-host-mode-stack-item="${topCardId}"]`;
    let belowSelector = `[data-test-host-mode-stack-item="${belowCardId}"]`;
    await waitFor(`${topSelector} [data-test-view-card-demo-button]`);

    await click(`${topSelector} [data-test-view-card-demo-button]`);

    await waitUntil(() => !document.querySelector(topSelector));
    assert
      .dom(belowSelector)
      .exists('unwinds to the targeted card rather than stacking a copy');
    assert.strictEqual(
      new URL(currentURL()!, 'http://localhost').searchParams.get(
        'hostModeStack',
      ),
      JSON.stringify([belowCardId]),
      'the unwound trail is what persists to the query param',
    );
  });

  test('clicking the scrim closes the top card of the trail', async function (assert) {
    let firstStackCardId = `${testHostModeRealmURL}ViewCardDemo/secondary`;
    let secondStackCardId = `${testHostModeRealmURL}ViewCardDemo/tertiary`;
    let hostModeStackValue = encodeURIComponent(
      JSON.stringify([firstStackCardId, secondStackCardId]),
    );

    await visit(
      `/test/ViewCardDemo/index.json?hostModeStack=${hostModeStackValue}`,
    );

    let secondStackSelector = `[data-test-host-mode-stack-item="${secondStackCardId}"]`;
    await waitFor(secondStackSelector);

    // `.inner` fills the scrim, so this — not the scrim element itself — is what
    // a real background click in a browser actually targets.
    await click('[data-test-host-mode-stack] .inner');

    await waitUntil(() => !document.querySelector(secondStackSelector));
    assert
      .dom(`[data-test-host-mode-stack-item="${firstStackCardId}"]`)
      .exists('only the top card closes');
  });

  // `hostModeStack` is taken from the URL verbatim, so the same card can appear
  // twice in one trail. Closing has to act on the copy on screen — the top card
  // — or the click appears to do nothing while a buried card disappears.
  test('closing a card that appears twice in the trail closes the visible copy', async function (assert) {
    let repeatedCardId = `${testHostModeRealmURL}ViewCardDemo/secondary`;
    let middleCardId = `${testHostModeRealmURL}ViewCardDemo/tertiary`;
    let hostModeStackValue = encodeURIComponent(
      JSON.stringify([repeatedCardId, middleCardId, repeatedCardId]),
    );

    await visit(
      `/test/ViewCardDemo/index.json?hostModeStack=${hostModeStackValue}`,
    );

    await waitFor('[data-test-host-mode-stack-item-index="2"]');

    await click('[data-test-host-mode-stack] .inner');

    await waitUntil(
      () =>
        !document.querySelector('[data-test-host-mode-stack-item-index="2"]'),
    );
    assert
      .dom('[data-test-host-mode-stack-item-index="1"]')
      .hasAttribute(
        'data-test-host-mode-stack-item',
        middleCardId,
        'the card below the closed copy becomes the top of the trail',
      );
    assert
      .dom('[data-test-host-mode-stack-item-index="0"]')
      .hasAttribute(
        'data-test-host-mode-stack-item',
        repeatedCardId,
        'the buried copy survives',
      );
    assert.strictEqual(
      new URL(currentURL()!, 'http://localhost').searchParams.get(
        'hostModeStack',
      ),
      JSON.stringify([repeatedCardId, middleCardId]),
      'the persisted trail lost the top copy, not the bottom one',
    );
  });

  test('a card opened on the stack starts at its top, and closing it returns the card below to where it was left', async function (assert) {
    let firstCardId = `${testHostModeRealmURL}TallStackCard/1`;
    let secondCardId = `${testHostModeRealmURL}TallStackCard/2`;
    let scroller = '[data-test-host-mode-stack-scroller]';

    await visit(
      `/test/Pet/mango.json?hostModeStack=${encodeURIComponent(
        JSON.stringify([firstCardId]),
      )}`,
    );
    await waitFor(`[data-test-host-mode-stack-item="${firstCardId}"]`);
    await scrollTo(scroller, 0, 500);

    await click(
      `[data-test-host-mode-stack-item="${firstCardId}"] [data-test-tall-stack-card-open]`,
    );
    await waitFor(`[data-test-host-mode-stack-item="${secondCardId}"]`);
    await settled();
    assert.strictEqual(
      document.querySelector(scroller)!.scrollTop,
      0,
      'the opened card starts at its top',
    );

    await click(
      `[data-test-host-mode-stack-item="${secondCardId}"] [data-test-host-stack-item-close-button]`,
    );
    await waitUntil(
      () =>
        !document.querySelector(
          `[data-test-host-mode-stack-item="${secondCardId}"]`,
        ),
    );
    await settled();
    assert.strictEqual(
      document.querySelector(scroller)!.scrollTop,
      500,
      'the card below is back where it was left',
    );
  });

  // A saved offset belongs to a place in the trail, not to a card: the same
  // card can sit in the trail twice, and each copy keeps its own position.
  test('two copies of a card in the trail keep separate scroll positions', async function (assert) {
    let repeatedCardId = `${testHostModeRealmURL}TallStackCard/3`;
    let middleCardId = `${testHostModeRealmURL}TallStackCard/2`;
    let pushedCardId = `${testHostModeRealmURL}TallStackCard/4`;
    let scroller = '[data-test-host-mode-stack-scroller]';
    let scrollTop = () => document.querySelector(scroller)!.scrollTop;
    let closeTopCard = async (index: number) => {
      await click(
        `[data-test-host-mode-stack-item-index="${index}"] [data-test-host-stack-item-close-button]`,
      );
      await waitUntil(
        () =>
          !document.querySelector(
            `[data-test-host-mode-stack-item-index="${index}"]`,
          ),
      );
      await settled();
    };

    await visit(
      `/test/Pet/mango.json?hostModeStack=${encodeURIComponent(
        JSON.stringify([repeatedCardId, middleCardId, repeatedCardId]),
      )}`,
    );
    await waitFor('[data-test-host-mode-stack-item-index="2"]');
    await scrollTo(scroller, 0, 500);

    await click(
      `[data-test-host-mode-stack-item-index="2"] [data-test-tall-stack-card-open]`,
    );
    await waitFor(`[data-test-host-mode-stack-item="${pushedCardId}"]`);
    await settled();

    await closeTopCard(3);
    assert.strictEqual(scrollTop(), 500, 'the top copy is back where it was');

    await closeTopCard(2);
    assert.strictEqual(scrollTop(), 0, 'the middle card is at its top');

    await closeTopCard(1);
    assert.strictEqual(
      scrollTop(),
      0,
      'the lower copy keeps its own position, not the top copy’s',
    );
  });

  test('when host mode is narrow, only the top stack card shows, at full width', async function (assert) {
    let firstCardId = `${testHostModeRealmURL}TallStackCard/1`;
    let secondCardId = `${testHostModeRealmURL}TallStackCard/2`;
    let testRoot = document.querySelector<HTMLElement>('#ember-testing')!;
    let originalWidth = testRoot.style.width;
    testRoot.style.width = '400px';

    try {
      await visit(
        `/test/Pet/mango.json?hostModeStack=${encodeURIComponent(
          JSON.stringify([firstCardId, secondCardId]),
        )}`,
      );
      let top = `[data-test-host-mode-stack-item="${secondCardId}"]`;
      let buried = `[data-test-host-mode-stack-item="${firstCardId}"]`;
      await waitFor(top);
      await waitUntil(
        () => document.querySelector<HTMLElement>(buried)?.offsetWidth === 0,
      );

      assert.dom(buried).isNotVisible('the buried card is hidden');
      assert.dom(top).isVisible('the top card shows');
      assert
        .dom('[data-test-host-mode-breadcrumbs]')
        .isNotVisible('the breadcrumbs are hidden');

      let content = document.querySelector<HTMLElement>(
        '[data-test-host-mode-content]',
      )!;
      let item = document.querySelector<HTMLElement>(top)!;
      let card = item.querySelector<HTMLElement>('[data-test-host-mode-card]')!;
      assert.ok(
        item.offsetWidth > content.offsetWidth * 0.9,
        `the top card spans nearly the full width (${item.offsetWidth} of ${content.offsetWidth})`,
      );
      assert.strictEqual(
        card.offsetWidth,
        item.offsetWidth,
        'the card fills its stack item instead of being clipped',
      );
    } finally {
      testRoot.style.width = originalWidth;
    }
  });

  test('when host mode is narrow, the primary card fits the screen', async function (assert) {
    let testRoot = document.querySelector<HTMLElement>('#ember-testing')!;
    let originalWidth = testRoot.style.width;
    testRoot.style.width = '400px';

    try {
      await visit('/test/Pet/mango.json');
      await waitFor('[data-test-host-mode-narrow]');
      await waitFor('[data-test-host-mode-card]');

      let content = document.querySelector<HTMLElement>(
        '[data-test-host-mode-content]',
      )!;
      let card = document.querySelector<HTMLElement>(
        '[data-test-host-mode-card]',
      )!;
      let style = getComputedStyle(content);
      let innerWidth =
        content.clientWidth -
        parseFloat(style.paddingLeft) -
        parseFloat(style.paddingRight);
      // offsetWidth rounds to whole pixels while the gutter is fractional,
      // so compare unrounded widths with a sub-pixel allowance
      let cardWidth = card.getBoundingClientRect().width;
      assert.ok(
        cardWidth <= innerWidth + 0.5,
        `the card stays inside host mode's gutter (${cardWidth} of ${innerWidth})`,
      );
    } finally {
      testRoot.style.width = originalWidth;
    }
  });

  test('stack state persists in query parameter', async function (assert) {
    let hostModeStackValue = encodeURIComponent(
      JSON.stringify([`${testHostModeRealmURL}index`]),
    );

    await visit(`/test/Pet/mango.json?hostModeStack=${hostModeStackValue}`);

    assert
      .dom(`[data-test-host-mode-stack-item="${testHostModeRealmURL}index"]`)
      .exists();
    await click(
      `[data-test-host-mode-stack-item="${testHostModeRealmURL}index"] [data-test-host-stack-item-close-button]`,
    );

    assert.strictEqual(currentURL(), '/test/Pet/mango.json');
    assert.strictEqual(
      new URL(currentURL()!, 'http://localhost').searchParams.get(
        'hostModeStack',
      ),
      null,
    );
  });

  test('Back and Forward move the stack with the URL', async function (assert) {
    let primary = `${testHostModeRealmURL}ViewCardDemo/index`;
    let second = `${testHostModeRealmURL}ViewCardDemo/secondary`;
    let third = `${testHostModeRealmURL}ViewCardDemo/tertiary`;
    let stackItem = (id: string) => `[data-test-host-mode-stack-item="${id}"]`;
    let stackParam = () =>
      new URL(currentURL()!, 'http://localhost').searchParams.get(
        'hostModeStack',
      );

    await visit('/test/ViewCardDemo/index.json');
    await waitFor(
      `[data-test-host-mode-card="${primary}"] [data-test-view-card-demo-button]`,
    );
    await click(
      `[data-test-host-mode-card="${primary}"] [data-test-view-card-demo-button]`,
    );
    await waitFor(`${stackItem(second)} [data-test-view-card-demo-button]`);
    await click(`${stackItem(second)} [data-test-view-card-demo-button]`);
    await waitFor(stackItem(third));
    assert.strictEqual(stackParam(), JSON.stringify([second, third]));
    let twoDeep = currentURL()!;

    // Back and Forward are transitions to the URLs either side of this one,
    // and the stack follows each of them
    let oneDeep = `/test/ViewCardDemo/index.json?hostModeStack=${encodeURIComponent(
      JSON.stringify([second]),
    )}`;
    await visit(oneDeep);
    await waitFor(stackItem(third), { count: 0 });
    assert.dom(stackItem(second)).exists('Back leaves the card below');
    assert.dom(stackItem(third)).doesNotExist('and takes the top one away');

    await visit(twoDeep);
    await waitFor(stackItem(third));
    assert.dom(stackItem(second)).exists('Forward keeps the card below');
    assert.dom(stackItem(third)).exists('and brings the top one back');
    assert.strictEqual(stackParam(), JSON.stringify([second, third]));
  });

  test('a hostModeStack that is not a list of card ids is no stack', async function (assert) {
    let mango = `[data-test-host-mode-card="${testHostModeRealmURL}Pet/mango"]`;
    for (let value of ['{}', '5', '"abc"', '[1, 2]']) {
      await visit(
        `/test/Pet/mango.json?hostModeStack=${encodeURIComponent(value)}`,
      );
      assert.dom(mango).exists(`${value}: the page loads`);
      assert
        .dom('[data-test-host-mode-stack-item]')
        .doesNotExist(`${value}: with no stack`);
    }
  });

  test('a card that opens takes focus, and closing it returns focus to what opened it', async function (assert) {
    let targetStackId = `${testHostModeRealmURL}ViewCardDemo/secondary`;
    let stackSelector = `[data-test-host-mode-stack-item="${targetStackId}"]`;
    let openerSelector = '[data-test-view-card-demo-button]';

    await visit('/test/ViewCardDemo/index.json');
    await waitFor(openerSelector);
    await click(openerSelector);
    await waitFor(stackSelector);

    assert.dom(stackSelector).isFocused('the opened card has focus');

    await click(`${stackSelector} [data-test-host-stack-item-close-button]`);
    await waitUntil(() => !document.querySelector(stackSelector));

    assert.dom(openerSelector).isFocused('focus is back on the opener');
  });

  test('closing a card opened from a stacked card returns focus inside that card', async function (assert) {
    let firstStackSelector = `[data-test-host-mode-stack-item="${testHostModeRealmURL}ViewCardDemo/secondary"]`;
    let secondStackSelector = `[data-test-host-mode-stack-item="${testHostModeRealmURL}ViewCardDemo/tertiary"]`;
    let innerOpener = `${firstStackSelector} [data-test-view-card-demo-button]`;

    await visit('/test/ViewCardDemo/index.json');
    await waitFor('[data-test-view-card-demo-button]');
    await click('[data-test-view-card-demo-button]');
    await waitFor(innerOpener);
    await click(innerOpener);
    await waitFor(secondStackSelector);

    assert.dom(secondStackSelector).isFocused('the card on top has focus');

    await click(
      `${secondStackSelector} [data-test-host-stack-item-close-button]`,
    );
    await waitUntil(() => !document.querySelector(secondStackSelector));

    assert
      .dom(innerOpener)
      .isFocused('focus is back on the control that opened it');
  });

  test('Escape closes the top card of the trail', async function (assert) {
    let firstStackCardId = `${testHostModeRealmURL}ViewCardDemo/secondary`;
    let secondStackCardId = `${testHostModeRealmURL}ViewCardDemo/tertiary`;
    let hostModeStackValue = encodeURIComponent(
      JSON.stringify([firstStackCardId, secondStackCardId]),
    );

    await visit(
      `/test/ViewCardDemo/index.json?hostModeStack=${hostModeStackValue}`,
    );

    let secondStackSelector = `[data-test-host-mode-stack-item="${secondStackCardId}"]`;
    let firstStackSelector = `[data-test-host-mode-stack-item="${firstStackCardId}"]`;
    await waitFor(secondStackSelector);

    await triggerKeyEvent(secondStackSelector, 'keydown', 'Escape');
    await waitUntil(() => !document.querySelector(secondStackSelector));

    assert.dom(firstStackSelector).exists('only the top card closes');
    assert
      .dom(firstStackSelector)
      .isFocused('focus moves to the card now on top');
  });

  test('clicking on a stack card does not close it', async function (assert) {
    let hostModeStackValue = encodeURIComponent(
      JSON.stringify([`${testHostModeRealmURL}index`]),
    );
    await visit(`/test/Pet/mango.json?hostModeStack=${hostModeStackValue}`);

    let stackSelector = `[data-test-host-mode-stack-item="${testHostModeRealmURL}index"]`;
    assert.dom(stackSelector).exists();

    // Click on the card content itself
    await click(stackSelector);

    // Card should still exist
    assert.dom(stackSelector).exists();
  });

  test('stack does not exist when there are no stacked cards', async function (assert) {
    // Visit card with no stack
    await visit('/test/Pet/mango.json');

    // Stack shouldn't exist when there are no stacked cards
    assert.dom('[data-test-host-mode-stack]').doesNotExist();
  });

  test('scroll position is restored on card container after hydration', async function (assert) {
    // Inject boundary markers and a fake prerendered card container between
    // them, simulating the prerendered HTML served before JS loads. The
    // container has a fixed height so its content overflows and scrollTop can
    // be set non-zero.
    let start = document.createElement('div');
    start.id = 'boxel-isolated-start';
    let end = document.createElement('div');
    end.id = 'boxel-isolated-end';
    let fakeContainer = document.createElement('div');
    fakeContainer.style.cssText = 'height: 200px; overflow-y: auto;';
    fakeContainer.innerHTML = '<div style="height: 2000px;"></div>';
    document.body.appendChild(start);
    document.body.appendChild(fakeContainer);
    document.body.appendChild(end);
    // Must set scrollTop after the element is in the DOM
    fakeContainer.scrollTop = 150;

    // Constrain the Ember-rendered card container so it can also hold a scroll
    // offset (overflow-y: auto is already set; we just need a bounded height)
    let testStyle = document.createElement('style');
    testStyle.setAttribute('data-test-scroll-override', '');
    testStyle.textContent =
      '[data-test-host-mode-card-loaded] { height: 400px !important; max-height: 400px !important; }';
    document.head.appendChild(testStyle);

    try {
      await visit('/test/Whitepaper/index.json');
      await waitFor('[data-test-whitepaper]');

      assert.false(
        fakeContainer.isConnected,
        'the stored page is gone once the app has drawn the page',
      );
      assert
        .dom('[data-boxel-drawing-behind-stored-page]')
        .doesNotExist("the app's draw of the page shows");
      assert.dom('[data-host-mode-card-scroll-container]').exists();
      let cardContainer = document.querySelector(
        '[data-host-mode-card-scroll-container]',
      ) as HTMLElement;
      assert.strictEqual(
        cardContainer.scrollTop,
        150,
        'scroll position from prerendered container is restored on the hydrated card scroll host',
      );
    } finally {
      document.querySelector('[data-test-scroll-override]')?.remove();
      start.remove();
      end.remove();
      fakeContainer.remove();
    }
  });

  test('the stored page stays until the page has loaded, and goes when the visitor leaves', async function (assert) {
    let start = document.createElement('div');
    start.id = 'boxel-isolated-start';
    let end = document.createElement('div');
    end.id = 'boxel-isolated-end';
    let storedPage = document.createElement('div');
    storedPage.innerHTML = '<button data-test-stored-button>Stored</button>';
    document.body.append(start, storedPage, end);

    // A fetch the page is still waiting on, such as a card's own request.
    let heldURL = `${testHostModeRealmURL}held-request`;
    let release = new Deferred<void>();
    let holdRequest = async (request: Request) => {
      if (request.url !== heldURL) {
        return null;
      }
      await release.promise;
      return new Response('{}');
    };
    let network = getService('network');
    network.virtualNetwork.mount(holdRequest, { prepend: true });

    try {
      // Through the loader, as a card's own `import.meta.loader.fetch` goes.
      let held = getService('loader-service').loader.fetch(heldURL);
      (
        document.querySelector('[data-test-stored-button]') as HTMLElement
      ).focus();
      let visiting = visit('/test/Whitepaper/index.json');
      await waitUntil(() =>
        document.querySelector(
          '[data-boxel-drawing-behind-stored-page] [data-test-whitepaper]',
        ),
      );
      assert.true(
        storedPage.isConnected,
        'the stored page shows while a fetch the page made is unanswered',
      );
      let drawing = document.querySelector(
        '[data-boxel-drawing-behind-stored-page]',
      ) as HTMLElement;
      assert.strictEqual(
        getComputedStyle(drawing).position,
        'absolute',
        "the app's hidden draw takes no room in the stored page's flow",
      );
      assert.true(drawing.inert, "the app's hidden draw takes no input");

      // The visitor goes to another page while the wait goes on.
      let leaving = getService('router').transitionTo('/test/Pet/mango.json');
      assert.false(
        storedPage.isConnected,
        'the stored page goes as soon as the visitor leaves',
      );
      assert
        .dom('[data-boxel-drawing-behind-stored-page]')
        .doesNotExist("the app's draw shows");
      assert
        .dom('[data-host-mode-primary-card]')
        .isFocused('focus on the stored page moves to the page');

      release.fulfill();
      await held;
      await leaving;
      await visiting;
      assert.dom('[data-test-pet-isolated="Mango"]').exists();
    } finally {
      network.virtualNetwork.unmount(holdRequest);
      start.remove();
      end.remove();
      storedPage.remove();
    }
  });

  module("with a not-found card in the realm's config", function (hooks) {
    hooks.beforeEach(function (this) {
      useHostModeService(this, StubNotFoundCardHostModeService);
    });

    test("a path that holds no card shows the realm's not-found card", async function (assert) {
      await visit('/test/products/agsdshjdshj');

      await waitFor('[data-test-host-mode-not-found-card]');
      assert
        .dom(
          `[data-test-host-mode-not-found-card="${testHostModeRealmURL}site-not-found"]`,
        )
        .exists();
      assert
        .dom('[data-test-site-not-found]')
        .containsText('That page is not on this site.');
      assert.strictEqual(
        currentURL(),
        '/test/products/agsdshjdshj',
        'the address stays the one the visitor opened',
      );
      assert.false(
        getPageTitle().startsWith('Card not found'),
        `the title is not the platform's (${getPageTitle()})`,
      );
      assert
        .dom('[data-test-host-mode-404]')
        .doesNotExist("the platform's not-found page does not show");
    });

    test("a stacked card that is not found keeps the platform's not-found view", async function (assert) {
      let missingCardId = `${testHostModeRealmURL}Pet/nobody`;
      let hostModeStackValue = encodeURIComponent(
        JSON.stringify([missingCardId]),
      );
      await visit(`/test/Pet/mango.json?hostModeStack=${hostModeStackValue}`);

      let stackItem = `[data-test-host-mode-stack-item="${missingCardId}"]`;
      await waitFor(`${stackItem} [data-test-host-mode-404]`);
      assert.dom(`${stackItem} [data-test-host-mode-404]`).exists();
      assert
        .dom('[data-test-host-mode-not-found-card]')
        .doesNotExist("the realm's not-found card is only for the page");
    });
  });

  module("with an error card in the realm's config", function (hooks) {
    hooks.beforeEach(function (this) {
      useHostModeService(this, StubErrorCardHostModeService);
    });

    test("a card that fails to render shows the realm's error card", async function (assert) {
      await visit('/test/BrokenCard/broken.json');

      await waitFor('[data-test-host-mode-error-card]');
      assert
        .dom(
          `[data-test-host-mode-error-card="${testHostModeRealmURL}site-error"]`,
        )
        .exists();
      assert
        .dom('[data-test-site-error]')
        .containsText('This page did not load.');
      assert.strictEqual(
        currentURL(),
        '/test/BrokenCard/broken.json',
        'the address stays the one the visitor opened',
      );
      assert.false(
        getPageTitle().startsWith('Error rendering'),
        `the title is not the platform's (${getPageTitle()})`,
      );
      assert
        .dom('[data-test-card-error]')
        .doesNotExist("the platform's error view does not show");
    });

    // The realm's document for a card reports the card's current render
    // error next to the card's data. The test realm records a template that
    // throws as an index error, so the store's report is set here.
    test("a card that loads while its render is recorded as failed shows the realm's error card", async function (assert) {
      let store = getService('store') as StoreService;
      let mangoId = `${testHostModeRealmURL}Pet/mango`;
      let peekRenderError = store.peekRenderError.bind(store);
      store.peekRenderError = (id: string) =>
        id.replace(/\.json$/, '') === mangoId
          ? { status: 500, message: 'the template failed' }
          : peekRenderError(id);

      await visit('/test/Pet/mango.json');

      await waitFor('[data-test-host-mode-error-card]');
      assert
        .dom(
          `[data-test-host-mode-error-card="${testHostModeRealmURL}site-error"]`,
        )
        .exists();
      assert
        .dom('[data-test-host-mode-card]')
        .doesNotExist('the failed card does not render in its place');
      assert.strictEqual(currentURL(), '/test/Pet/mango.json');
    });

    test("a path that holds no card keeps the platform's not-found view", async function (assert) {
      await visit('/test/Pet/nobody.json');

      await waitFor('[data-test-host-mode-404]');
      assert
        .dom('[data-test-host-mode-error-card]')
        .doesNotExist('the error card is not the 404 page');
    });

    test("a stacked card that fails keeps the platform's error view", async function (assert) {
      let brokenCardId = `${testHostModeRealmURL}BrokenCard/broken`;
      let hostModeStackValue = encodeURIComponent(
        JSON.stringify([brokenCardId]),
      );
      await visit(`/test/Pet/mango.json?hostModeStack=${hostModeStackValue}`);

      let stackItem = `[data-test-host-mode-stack-item="${brokenCardId}"]`;
      await waitFor(`${stackItem} [data-test-card-error]`);
      assert
        .dom('[data-test-host-mode-error-card]')
        .doesNotExist("the realm's error card is only for the page");
    });
  });

  module('with redirect routing rules', function (hooks) {
    // A full-page request to a redirect-ruled path never reaches the SPA
    // — serve-index answers the 3xx first. These cover the other leg: an
    // in-app transition, where the route has to perform the redirect
    // itself. `window` is ember-window-mock, whose `location.replace`
    // records the URL instead of navigating.
    //
    // A realm-relative target resolves against the document's own
    // origin, the way a browser resolves a `Location: /path` header.
    // Read inside each test — the window mock is installed per-test, so
    // capturing it out here would read the real page's origin instead.

    hooks.beforeEach(function (this) {
      useHostModeService(this, StubRoutingHostModeService);
    });

    test('a serve rule still renders its target card', async function (assert) {
      await visit('/test/terms');

      assert
        .dom(`[data-test-host-mode-card="${testHostModeRealmURL}Pet/mango"]`)
        .exists('the rule’s target card renders at the routed path');
    });

    test('transitioning to a redirect rule replaces the location with its target', async function (assert) {
      await visit('/test/tos');

      assert.strictEqual(
        window.location.href,
        `${window.location.origin}/test/terms`,
        'the realm-relative target is resolved against the host-mode origin',
      );
    });

    test('a redirect rule may target an external URL', async function (assert) {
      await visit('/test/blog');

      assert.strictEqual(
        window.location.href,
        'https://boxel.example/posts',
        'an external target is used verbatim',
      );
    });

    test('the source query string carries onto the redirect target', async function (assert) {
      // Regression guard for reading the query from the transition rather
      // than `window.location.search`: mid-transition the location still
      // holds the URL being navigated away from, so sourcing it there
      // would drop `utm_source` (and could forward a stale query).
      await visit('/test/tos?utm_source=newsletter');

      assert.strictEqual(
        window.location.href,
        `${window.location.origin}/test/terms?utm_source=newsletter`,
        'the inbound query is preserved, matching what serve-index does',
      );
    });

    test('a target with its own query wins over the source query', async function (assert) {
      await visit('/test/docs?section=appendix');

      assert.strictEqual(
        window.location.href,
        `${window.location.origin}/test/terms?section=intro`,
        'the declared target query is left alone, matching serve-index',
      );
    });

    test('a hijacked hostModeOrigin cannot steer the redirect', async function (assert) {
      // `?hostModeOrigin=https://evil.example` sticks across in-app
      // transitions (it is a declared query param), so resolving a
      // realm-relative target against `hostModeOrigin` would turn every
      // redirect rule into an open redirect to a visitor-chosen origin.
      useHostModeService(this, StubHijackedOriginHostModeService);

      await visit('/test/tos');

      assert.strictEqual(
        window.location.href,
        `${window.location.origin}/test/terms`,
        'the redirect stays on the document origin',
      );
      assert.notOk(
        window.location.href.startsWith('https://attacker.example'),
        'hostModeOrigin is not used as the redirect base',
      );
    });

    test("the app's own query params are not forwarded", async function (assert) {
      // The router hydrates every declared query param onto
      // `transition.to.queryParams` using its controller default, present
      // in the URL or not. Forwarding those blind would append junk the
      // server never sends (`debug=false` on every redirect) and would
      // hand internal state — including the `sid` / `clientSecret`
      // password-reset tokens — to an external target.
      await visit('/test/blog?sid=secret-token&utm_source=newsletter');

      assert.strictEqual(
        window.location.href,
        'https://boxel.example/posts?utm_source=newsletter',
        'foreign params ride along; app-internal ones are dropped',
      );
    });
  });

  module('with dynamic routes', function (hooks) {
    // In-app transitions to paths only a dynamic route resolves. A full
    // page load of one is resolved by serve-index; here the route resolves
    // it in the browser, with lookups that go through the app's own fetch.
    let lookups: string[];
    // When set, a route search waits for it, after fulfilling
    // `searchStarted`.
    let searchGate: Deferred<void> | undefined;
    let searchStarted: Deferred<void> | undefined;
    // When set, each route search adds a gate of its own here and waits for
    // it, so a test can let searches finish in an order it chooses.
    let heldSearches: Deferred<void>[] | undefined;
    let failingCardURL = `${testHostModeRealmURL}Pet/unavailable`;
    let handler = async (request: Request) => {
      let accept = request.headers.get('Accept') ?? '';
      if (
        accept.includes('card+json') &&
        (request.url.endsWith('_search') ||
          request.url.startsWith(`${testHostModeRealmURL}Pet/`) ||
          request.url.startsWith(`${testHostModeRealmURL}ViewCardDemo/`))
      ) {
        lookups.push(`${request.method} ${request.url}`);
      }
      if (searchGate && request.url.endsWith('_search')) {
        searchStarted?.fulfill();
        await searchGate.promise;
      }
      if (heldSearches && request.url.endsWith('_search')) {
        let gate = new Deferred<void>();
        heldSearches.push(gate);
        await gate.promise;
      }
      if (request.method === 'GET' && request.url === failingCardURL) {
        return new Response('unavailable', { status: 503 });
      }
      return null;
    };

    hooks.beforeEach(function (this) {
      useHostModeService(this, StubDynamicRoutingHostModeService);
      lookups = [];
      searchGate = undefined;
      searchStarted = undefined;
      heldSearches = undefined;
      getService('network').virtualNetwork.mount(handler, { prepend: true });
    });

    hooks.afterEach(function () {
      getService('network').virtualNetwork.unmount(handler);
    });

    test('a card id template route renders the card its path names', async function (assert) {
      await visit('/test/pets/mango');

      assert
        .dom(`[data-test-host-mode-card="${testHostModeRealmURL}Pet/mango"]`)
        .exists();
      assert.dom('[data-test-pet-isolated="Mango"]').exists();
      assert.strictEqual(currentURL(), '/test/pets/mango');
    });

    test('a field-match route renders the card whose field matches', async function (assert) {
      await visit('/test/by-name/Mango');

      assert
        .dom(`[data-test-host-mode-card="${testHostModeRealmURL}Pet/mango"]`)
        .exists();
      assert.ok(
        lookups.some((l) => l.endsWith('_search')),
        'the route searched the realm',
      );
    });

    test('a nested route renders the card its child route names', async function (assert) {
      await visit('/test/folders/ViewCardDemo/secondary');

      assert
        .dom(
          `[data-test-host-mode-card="${testHostModeRealmURL}ViewCardDemo/secondary"]`,
        )
        .exists();
    });

    test('moving from one dynamic page to another inside the app renders each card', async function (assert) {
      await visit('/test/folders/ViewCardDemo');
      assert
        .dom(
          `[data-test-host-mode-card="${testHostModeRealmURL}ViewCardDemo/index"]`,
        )
        .exists();

      await visit('/test/pets/mango');
      assert
        .dom(`[data-test-host-mode-card="${testHostModeRealmURL}Pet/mango"]`)
        .exists();
      assert.dom('[data-test-host-mode-404]').doesNotExist();
    });

    test('a stack change on a dynamic page runs no lookup again', async function (assert) {
      await visit('/test/by-name/Mango');
      lookups = [];

      let hostModeStackValue = encodeURIComponent(
        JSON.stringify([`${testHostModeRealmURL}ViewCardDemo/secondary`]),
      );
      await visit(`/test/by-name/Mango?hostModeStack=${hostModeStackValue}`);

      assert
        .dom(`[data-test-host-mode-card="${testHostModeRealmURL}Pet/mango"]`)
        .exists();
      assert.notOk(
        lookups.some((l) => l.endsWith('_search')),
        'the current page keeps its card',
      );
    });

    test('coming back to a dynamic page runs its lookup again', async function (assert) {
      await visit('/test/by-name/Mango');
      await visit('/test/folders/ViewCardDemo');
      lookups = [];

      await visit('/test/by-name/Mango');

      assert
        .dom(`[data-test-host-mode-card="${testHostModeRealmURL}Pet/mango"]`)
        .exists();
      assert.ok(
        lookups.some((l) => l.endsWith('_search')),
        'a path from an earlier page is resolved again',
      );
    });

    test('a lookup that finishes after the visitor moved on is not rendered', async function (assert) {
      searchGate = new Deferred<void>();
      searchStarted = new Deferred<void>();
      let first = visit('/test/by-name/Mango').catch(() => {
        // Aborted by the second visit.
      });
      await searchStarted.promise;
      // The visitor moves on while the first lookup still waits.
      let gate = searchGate;
      searchGate = undefined;
      let second = visit('/test/folders/ViewCardDemo');
      gate.fulfill();
      await second;
      await first;
      await settled();

      assert.strictEqual(currentURL(), '/test/folders/ViewCardDemo');
      assert
        .dom(
          `[data-test-host-mode-card="${testHostModeRealmURL}ViewCardDemo/index"]`,
        )
        .exists();
      assert
        .dom(`[data-test-host-mode-card="${testHostModeRealmURL}Pet/mango"]`)
        .doesNotExist('the late result of the first lookup is dropped');
    });

    test('a lookup that finishes after the visitor moved on is not kept for its path', async function (assert) {
      searchGate = new Deferred<void>();
      searchStarted = new Deferred<void>();
      let first = visit('/test/by-name/Mango').catch(() => {
        // Aborted by the second visit.
      });
      await searchStarted.promise;
      let gate = searchGate;
      searchGate = undefined;
      let second = visit('/test/folders/ViewCardDemo');
      gate.fulfill();
      await second;
      await first;
      await settled();
      lookups = [];

      await visit('/test/by-name/Mango');

      assert
        .dom(`[data-test-host-mode-card="${testHostModeRealmURL}Pet/mango"]`)
        .exists();
      assert.ok(
        lookups.some((l) => l.endsWith('_search')),
        'the path the visitor never saw is resolved afresh',
      );
    });

    test('leaving a dynamic page through a fixed route and coming back runs its lookup again', async function (assert) {
      await visit('/test/by-name/Mango');
      await visit('/test/terms');
      lookups = [];

      await visit('/test/by-name/Mango');

      assert
        .dom(`[data-test-host-mode-card="${testHostModeRealmURL}Pet/mango"]`)
        .exists();
      assert.ok(
        lookups.some((l) => l.endsWith('_search')),
        'the dynamic page is resolved afresh',
      );
    });

    test('a malformed dynamic routes config falls back to loading the path as a card URL', async function (assert) {
      useHostModeService(this, StubMalformedDynamicRoutingHostModeService);

      await visit('/test/Pet/mango');

      assert
        .dom(`[data-test-host-mode-card="${testHostModeRealmURL}Pet/mango"]`)
        .exists();
      assert.dom('[data-card-error]').doesNotExist();
    });

    module(
      'after a full page load of a dynamically routed page',
      function (hooks) {
        hooks.beforeEach(function (this) {
          useHostModeService(
            this,
            StubBootstrappedDynamicRoutingHostModeService,
          );
        });

        test('the first render keeps the served card without a lookup', async function (assert) {
          await visit('/test/by-name/Mango');

          assert
            .dom(
              `[data-test-host-mode-card="${testHostModeRealmURL}Pet/mango"]`,
            )
            .exists();
          assert.dom('[data-test-host-mode-404]').doesNotExist();
          assert.notOk(
            lookups.some((l) => l.endsWith('_search')),
            'the serve rule the server added is used',
          );
        });

        test('coming back to the served page runs its lookup again', async function (assert) {
          await visit('/test/by-name/Mango');
          await visit('/test/folders/ViewCardDemo');
          lookups = [];

          await visit('/test/by-name/Mango');

          assert
            .dom(
              `[data-test-host-mode-card="${testHostModeRealmURL}Pet/mango"]`,
            )
            .exists();
          assert.ok(
            lookups.some((l) => l.endsWith('_search')),
            'the serve rule counts only for the first render',
          );
        });
      },
    );

    test('a dynamic redirect replaces the location with its filled target', async function (assert) {
      await visit('/test/old-pets/mango?utm_source=newsletter');

      assert.strictEqual(
        window.location.href,
        `${window.location.origin}/test/pets/mango?utm_source=newsletter`,
      );
    });

    test('a path no route resolves shows the not-found page', async function (assert) {
      await visit('/test/pets/nobody');

      await waitFor('[data-test-host-mode-404]');
      assert
        .dom('[data-test-host-mode-404]')
        .containsText('This page could not be found.');
    });

    test('a failed lookup shows an error, not the not-found page', async function (assert) {
      try {
        await visit('/test/pets/unavailable');
      } catch (e) {
        // The transition ends in the index route's error state.
        assert.strictEqual(
          (e as Error).name,
          'HostRouteResolutionError',
          'the lookup error ends the transition',
        );
      }
      await settled();

      assert.dom('[data-card-error]').exists();
      assert
        .dom('[data-card-error]')
        .containsText('This page could not be loaded.');
      assert
        .dom('[data-card-error]')
        .doesNotContainText(failingCardURL, 'the lookup URL is not shown');
      assert
        .dom('[data-card-error]')
        .doesNotContainText('503', 'the lookup status is not shown');
      assert.dom('[data-test-host-mode-404]').doesNotExist();
    });

    test('a card id that names a file that is not a card is a miss', async function (assert) {
      await visit('/test/files/spring-guide.md');

      await waitFor('[data-test-host-mode-404]');
      assert.dom('[data-test-host-mode-404]').exists();
      assert.dom('[data-card-error]').doesNotExist();
    });

    module('link clicks', function (hooks) {
      // The links of `LinkPage`. A click the app does not take over would
      // load another page in the test's own tab, so a listener that runs
      // after the app's records each such click and stops it there.
      let leftToBrowser: string[];
      let stopNavigation = (event: MouseEvent) => {
        if (event.defaultPrevented) {
          return;
        }
        let anchor = (event.target as Element).closest('[data-test-link]');
        leftToBrowser.push(anchor?.getAttribute('data-test-link') ?? '');
        event.preventDefault();
      };
      let link = (name: string) => `[data-test-link="${name}"]`;
      let post = `[data-test-host-mode-card="${testHostModeRealmURL}Post/trail-runner"]`;
      let mango = `[data-test-host-mode-card="${testHostModeRealmURL}Pet/mango"]`;
      let searches = () => lookups.filter((l) => l.endsWith('_search')).length;
      let pageURL: string;

      hooks.before(function () {
        withLinkPage = true;
      });

      hooks.after(function () {
        withLinkPage = false;
      });

      hooks.beforeEach(async function () {
        leftToBrowser = [];
        globalThis.addEventListener('click', stopNavigation);
        let loader = getService('loader-service').loader;
        ({ hrefTo: linkHrefTo } = await loader.import<typeof HrefToModule>(
          '@cardstack/base/href-to',
        ));
        await visit('/test/LinkPage/index');
        // The routed link has its address once the linked post has loaded.
        await waitFor(`${link('routed')}[href$="/posts/trail-runner"]`);
        await settled();
        lookups = [];
        pageURL = window.location.href;
      });

      hooks.afterEach(function () {
        globalThis.removeEventListener('click', stopNavigation);
      });

      test('a click on a routed link opens its card with one lookup and no page load', async function (assert) {
        // A keyboard activation of a link arrives as a click too.
        await click(link('routed'));

        assert.dom(post).exists();
        assert.dom('[data-test-post-isolated="trail-runner"]').exists();
        assert.strictEqual(currentURL(), '/test/posts/trail-runner');
        assert.strictEqual(
          searches(),
          1,
          'the address was looked up once, as a page load of it is',
        );
        assert.deepEqual(leftToBrowser, [], 'the app took the click');
        assert.strictEqual(window.location.href, pageURL, 'no page load');
      });

      test('a click and a page load of an address that two cards share open the same card', async function (assert) {
        let twinA = `[data-test-host-mode-card="${testHostModeRealmURL}Post/twin-a"]`;
        let twinB = `[data-test-host-mode-card="${testHostModeRealmURL}Post/twin-b"]`;
        await waitFor(`${link('routed-twin')}[href$="/posts/twin"]`);

        await click(link('routed-twin'));

        assert.strictEqual(currentURL(), '/test/posts/twin');
        assert
          .dom(twinA)
          .exists(
            'the link to the second card opens the first, which sorts first',
          );
        assert.dom(twinB).doesNotExist();

        await visit('/test/LinkPage/index');
        await visit('/test/posts/twin');
        assert.dom(twinA).exists('a page load of the address opens it too');
      });

      test('a link to an address with a non-ASCII value opens its card with one lookup', async function (assert) {
        await click(link('non-ascii'));

        assert
          .dom(`[data-test-host-mode-card="${testHostModeRealmURL}Post/jose"]`)
          .exists();
        assert.strictEqual(decodeURI(currentURL()), '/test/posts/josé');
        assert.strictEqual(
          searches(),
          1,
          'the index route used the card the click resolved',
        );
        assert.deepEqual(leftToBrowser, []);
        assert.strictEqual(window.location.href, pageURL, 'no page load');
      });

      test('the new page takes focus', async function (assert) {
        await click(link('routed'));
        await waitFor(post);
        await settled();

        assert.ok(
          document.activeElement?.matches(
            '[data-test-host-mode-content] > [data-test-host-mode-card-loaded]',
          ),
          'focus is on the page that was navigated to',
        );
      });

      test('a link written by hand resolves through the routes', async function (assert) {
        await click(link('by-hand'));

        assert.dom(mango).exists();
        assert.strictEqual(currentURL(), '/test/by-name/Mango');
        assert.strictEqual(searches(), 1, 'the route searched once');
        assert.deepEqual(leftToBrowser, []);
      });

      test('a page that simulates host mode takes a link on its own origin as a link to the site', async function (assert) {
        // Host submode's preview serves the site on the app's origin with
        // `?hostModeOrigin=`, so a link the page resolves against itself
        // lands on the app's origin.
        Object.defineProperty(
          getService('host-mode-service'),
          'simulatingHostMode',
          {
            get: () => true,
          },
        );

        await click(link('relative'));

        assert.dom(mango).exists();
        assert.deepEqual(leftToBrowser, [], 'the app took the click');
        assert.strictEqual(window.location.href, pageURL, 'no page load');
      });

      test("a link written by hand to a routed link's address opens the same card", async function (assert) {
        // The new-tab link has the routed link's address. Without its
        // target, it is an ordinary link to that address.
        document.querySelector(link('new-tab'))!.removeAttribute('target');

        await click(link('new-tab'));

        assert.dom(post).exists();
        assert.strictEqual(currentURL(), '/test/posts/trail-runner');
        assert.strictEqual(searches(), 1);
      });

      test("a link to a card's own URL opens the card", async function (assert) {
        await click(link('own-url'));

        assert
          .dom(`[data-test-host-mode-card="${testHostModeRealmURL}Pet/mango"]`)
          .exists();
        assert.strictEqual(currentURL(), '/test/Pet/mango');
        assert.deepEqual(leftToBrowser, []);
      });

      test('a link to a fixed route opens its card', async function (assert) {
        await click(link('fixed'));

        assert
          .dom(`[data-test-host-mode-card="${testHostModeRealmURL}Pet/mango"]`)
          .exists();
        assert.strictEqual(currentURL(), '/test/terms');
        assert.deepEqual(leftToBrowser, []);
      });

      test('Back and Forward move between the pages', async function (assert) {
        let linkPage = `[data-test-host-mode-card="${testHostModeRealmURL}LinkPage/index"]`;
        await click(link('routed'));
        await waitFor(post);

        // Back and Forward are transitions to the URLs either side.
        await visit('/test/LinkPage/index');
        assert.dom(linkPage).exists('Back shows the page the link was on');
        assert.dom(post).doesNotExist();

        await visit('/test/posts/trail-runner');
        assert.dom(post).exists('Forward shows the linked page');
        assert.strictEqual(
          searches(),
          2,
          'the click looked the address up, and a URL the visitor did not follow a link to is looked up again',
        );
      });

      for (let [name, why] of [
        ['redirect', 'a redirect route, which the server answers'],
        ['missing', 'a path that resolves to nothing'],
        ['failing', 'a path whose lookup fails'],
      ]) {
        test(`a link to ${why} is loaded by the browser`, async function (assert) {
          let href = (document.querySelector(link(name!)) as HTMLAnchorElement)
            .href;

          await click(link(name!));

          assert.strictEqual(
            window.location.href,
            href,
            'the browser was sent to the address',
          );
          assert.strictEqual(currentURL(), '/test/LinkPage/index');
          assert.dom('[data-test-host-mode-404]').doesNotExist();
          assert.dom('[data-card-error]').doesNotExist();
        });
      }

      for (let name of [
        'new-tab',
        'download',
        'query',
        'fragment',
        'same-page-fragment',
        'file',
        'other-realm',
        'other-site',
      ]) {
        test(`a click on the ${name} link is left to the browser`, async function (assert) {
          await click(link(name));

          assert.deepEqual(leftToBrowser, [name]);
          assert.strictEqual(currentURL(), '/test/LinkPage/index');
          assert.strictEqual(window.location.href, pageURL);
          assert.strictEqual(searches(), 0);
        });
      }

      for (let [what, options] of [
        ['the meta key', { metaKey: true }],
        ['the control key', { ctrlKey: true }],
        ['the shift key', { shiftKey: true }],
        ['the alt key', { altKey: true }],
        ['another button', { button: 1 }],
      ] as const) {
        test(`a click with ${what} is left to the browser`, async function (assert) {
          await click(link('routed'), options);

          assert.deepEqual(leftToBrowser, ['routed']);
          assert.strictEqual(currentURL(), '/test/LinkPage/index');
        });
      }

      test('a click that the card handled is left alone', async function (assert) {
        // The click focuses the link first, which may work out where it
        // leads; the click itself goes nowhere.
        await click(link('handled'));

        assert.deepEqual(leftToBrowser, []);
        assert.strictEqual(currentURL(), '/test/LinkPage/index');
        assert.strictEqual(window.location.href, pageURL);
      });

      test('a link that is hovered is resolved once, and the click uses it', async function (assert) {
        await triggerEvent(link('by-hand'), 'mouseover');
        await waitUntil(() => searches() === 1);
        await settled();
        assert.strictEqual(currentURL(), '/test/LinkPage/index');

        await triggerEvent(link('by-hand'), 'mouseover');

        assert.strictEqual(searches(), 1, 'a second hover loads nothing');

        await click(link('by-hand'));
        assert.dom(mango).exists();
        assert.strictEqual(currentURL(), '/test/by-name/Mango');
        assert.strictEqual(searches(), 1, 'the click ran no lookup');
      });

      test('a link that takes focus is resolved', async function (assert) {
        await triggerEvent(link('by-hand'), 'focusin');
        await waitUntil(() => searches() === 1);

        assert.strictEqual(currentURL(), '/test/LinkPage/index');
      });

      test('hovering a link the browser handles loads nothing', async function (assert) {
        await triggerEvent(link('query'), 'mouseover');
        await triggerEvent(link('other-site'), 'mouseover');

        assert.strictEqual(searches(), 0);
      });

      test('a click still waiting for its lookup when the visitor goes to another page does nothing', async function (assert) {
        searchGate = new Deferred<void>();
        searchStarted = new Deferred<void>();
        // Not through `click`, which would wait for the held lookup.
        document
          .querySelector(link('by-hand'))!
          .dispatchEvent(
            new MouseEvent('click', { bubbles: true, cancelable: true }),
          );
        await searchStarted.promise;

        await getService('router').transitionTo('/test/terms');
        searchGate.fulfill();
        await settled();

        assert.strictEqual(
          currentURL(),
          '/test/terms',
          'the visitor stays on the page they went to',
        );
        assert.dom(mango).exists();
        assert.deepEqual(leftToBrowser, []);
        assert.strictEqual(window.location.href, pageURL, 'no page load');
      });

      test('a click whose lookup finishes while a move to another page still waits for its own lookup does nothing', async function (assert) {
        let held: Deferred<void>[] = [];
        heldSearches = held;
        // Not through `click`, which would wait for the held lookup.
        document
          .querySelector(link('by-hand'))!
          .dispatchEvent(
            new MouseEvent('click', { bubbles: true, cancelable: true }),
          );
        await waitUntil(() => held.length === 1);

        // Back to a routed address, which the index route looks up.
        let back = getService('router').transitionTo(
          '/test/posts/trail-runner',
        );
        await waitUntil(() => held.length === 2);
        heldSearches = undefined;
        let [clickSearch, backSearch] = held;

        // The click's lookup and its card load finish first.
        clickSearch!.fulfill();
        let store = getService('store');
        await waitUntil(() =>
          isCardInstance(store.peek(`${testHostModeRealmURL}Pet/mango`)),
        );
        await new Promise((resolve) => setTimeout(resolve, 50));

        backSearch!.fulfill();
        await back;
        await settled();

        assert.strictEqual(
          currentURL(),
          '/test/posts/trail-runner',
          'the visitor ends on the page they went back to',
        );
        assert.dom(post).exists();
        assert.dom(mango).doesNotExist();
        assert.deepEqual(leftToBrowser, []);
        assert.strictEqual(window.location.href, pageURL, 'no page load');
      });

      test("a page's linked cards are kept through a transition that is aborted, and forgotten once the visitor leaves", async function (assert) {
        let links = getService('host-route-links');
        let routedHref = (
          document.querySelector(link('routed')) as HTMLAnchorElement
        ).href;
        assert.ok(links.linkedCard(routedHref), 'the routed link is known');

        let transition = getService('router').transitionTo('/test/terms');
        transition.abort();
        await transition.catch(() => undefined);
        await settled();
        assert.strictEqual(currentURL(), '/test/LinkPage/index');
        assert.ok(
          links.linkedCard(routedHref),
          'an aborted transition leaves the visitor on the page, with its links',
        );

        await visit('/test/terms');
        assert.strictEqual(
          links.linkedCard(routedHref),
          undefined,
          'a page the visitor left keeps no linked cards',
        );
      });

      test('a lookup that fails on hover is tried again on click', async function (assert) {
        let failSearches = true;
        let failed = false;
        let failing = async (request: Request) => {
          if (failSearches && request.url.endsWith('_search')) {
            failed = true;
            return new Response('unavailable', { status: 503 });
          }
          return null;
        };
        let network = getService('network');
        network.virtualNetwork.mount(failing, { prepend: true });
        try {
          await triggerEvent(link('by-hand'), 'mouseover');
          await waitUntil(() => failed);
          await settled();

          failSearches = false;
          await click(link('by-hand'));

          assert.dom(mango).exists('the click worked out the link again');
          assert.strictEqual(currentURL(), '/test/by-name/Mango');
          assert.deepEqual(leftToBrowser, []);
        } finally {
          network.virtualNetwork.unmount(failing);
        }
      });

      test('a failed prefetch leaves the page as it is', async function (assert) {
        await triggerEvent(link('failing'), 'mouseover');
        await waitUntil(() =>
          lookups.some((l) => l === `GET ${failingCardURL}`),
        );
        await settled();

        assert.strictEqual(currentURL(), '/test/LinkPage/index');
        assert.dom(link('failing')).exists();
        assert.dom('[data-card-error]').doesNotExist();
      });
    });

    test('a fixed route renders its card without running a lookup', async function (assert) {
      await visit('/test/terms');

      assert
        .dom(`[data-test-host-mode-card="${testHostModeRealmURL}Pet/mango"]`)
        .exists();
      assert.notOk(
        lookups.some((l) => l.endsWith('_search')),
        'no route search ran',
      );
    });

    test("a card's own path still renders the card", async function (assert) {
      await visit('/test/Pet/mango.json');

      assert
        .dom(`[data-test-host-mode-card="${testHostModeRealmURL}Pet/mango"]`)
        .exists();
    });

    test("the head lookup searches the site's realm while the card's realm is not known", async function (assert) {
      let cardUrl = `${testHostModeRealmURL}Pet/mango`;
      let realm = getService('realm');
      let realmOf = realm.realmOf.bind(realm);
      realm.realmOf = (input) =>
        input instanceof URL && input.href === cardUrl
          ? undefined
          : realmOf(input);

      // The head lookup goes through the global fetch, not the virtual
      // network.
      let headQueryRealms: unknown;
      let realFetch = globalThis.fetch;
      globalThis.fetch = async (input: any, init?: any) => {
        let url = typeof input === 'string' ? input : (input?.url ?? '');
        if (url.includes('_federated-search') && init?.body) {
          let body = JSON.parse(init.body);
          if (body?.filter?.eq?.htmlQuery) {
            headQueryRealms = body.realms;
            return new Response('{"data":[]}', {
              status: 200,
              headers: { 'content-type': 'application/vnd.card+json' },
            });
          }
        }
        return realFetch(input, init);
      };

      try {
        await visit('/test/Pet/mango.json');

        assert.deepEqual(
          headQueryRealms,
          [testHostModeRealmURL],
          "searches the site's realm, not the card's folder",
        );
      } finally {
        globalThis.fetch = realFetch;
        realm.realmOf = realmOf;
      }
    });
  });

  module(
    "on a host URL whose URL and path differ from the realm's",
    function (hooks) {
      hooks.beforeEach(function (this) {
        useHostModeService(this, StubHostURLHostModeService);
      });

      test('the site is the host URL, and its paths are taken under it', function (assert) {
        let hostModeService = getService('host-mode-service');

        assert.strictEqual(hostModeService.siteURL, HOST_URL);
        assert.strictEqual(
          hostModeService.sitePath(new URL(`${HOST_URL}posts/hello?x=1#top`)),
          'example-blog/posts/hello',
        );
        assert.strictEqual(
          hostModeService.sitePath(new URL(`${HOST_URL_ORIGIN}/example-blog`)),
          'example-blog',
          'the site URL without its trailing slash is inside the site',
        );
        assert.strictEqual(
          hostModeService.sitePath(new URL(`${HOST_URL_ORIGIN}/other-site/x`)),
          undefined,
          'another site on the same host is outside the site',
        );
        assert.strictEqual(
          hostModeService.sitePath(new URL(`${HOST_URL_REALM_URL}posts/hello`)),
          undefined,
          "the realm's own URL is outside the site",
        );
      });

      test("the routes are mounted at the host URL's path", function (assert) {
        let hostModeService = getService('host-mode-service');

        assert.deepEqual(
          hostModeService.fixedRoutingRule('example-blog/about'),
          { path: '/example-blog/about', id: `${HOST_URL}Page/about` },
          'a fixed route of the realm is a fixed rule under the host path',
        );
        assert.strictEqual(
          hostModeService.fixedRoutingRule('example-blog/posts/hello'),
          null,
          'the serve rule of the served page is left to the dynamic routes',
        );
      });

      test("a routed link's address is taken from the host URL's routes", function (assert) {
        let routes = getService('host-route-links').routes();
        assert.strictEqual(
          routes?.realmURL.href,
          HOST_URL,
          "the link code reads the routes of the page's config",
        );
        // Ids only, so only the virtual network is read.
        let options = {
          routes: routes!.routes,
          realmURL: routes!.realmURL,
          api: { virtualNetwork: new VirtualNetwork() } as CardAPIForMatching,
        };
        let address = (id: string) => {
          let result = hostRouteAddress(
            { kind: 'cards', cards: [id] },
            options,
          );
          return result.ok ? result.address : result.reason;
        };

        assert.strictEqual(
          address(`${HOST_URL}Post/hello`),
          '/posts/hello',
          'a card of a dynamic route',
        );
        assert.strictEqual(
          address(`${HOST_URL}Page/about`),
          '/about',
          'the card of a fixed route',
        );
        assert.strictEqual(
          address(`${HOST_URL_REALM_URL}Post/hello`),
          'other-realm',
          "a card on the realm's own URL is not a card of this site",
        );
      });
    },
  );

  module('with a custom subdomain', function (hooks) {
    hooks.beforeEach(function (this) {
      useHostModeService(this, StubCustomSubdomainHostModeService);
    });

    test('visiting a card in host mode', async function (assert) {
      await visit('/Pet/mango.json');

      assert
        .dom(`[data-test-host-mode-card="${testHostModeRealmURL}Pet/mango"]`)
        .exists();
    });

    test('at the site root, an opened card is written to the URL, and Back closes it', async function (assert) {
      let mango = `${testHostModeRealmURL}Pet/mango`;
      let stackItem = `[data-test-host-mode-stack-item="${mango}"]`;

      await visit('/');
      await click('[data-test-boxel-filter-list-button="All Cards"]');
      await waitFor(`[data-test-cards-grid-item="${mango}"]`);
      await click(`[data-test-cards-grid-item="${mango}"]`);
      await waitFor(stackItem);

      let url = new URL(currentURL()!, 'http://localhost');
      assert.strictEqual(url.pathname, '/', 'still the root page');
      assert.strictEqual(
        url.searchParams.get('hostModeStack'),
        JSON.stringify([mango]),
        'the URL names the opened card',
      );

      // Back is a transition to the URL before the card was opened
      await visit('/');
      await waitFor(stackItem, { count: 0 });
      assert.dom(stackItem).doesNotExist('Back closes the card');
    });
  });
});

function removeTrailingSlash(url: string): string {
  return url.endsWith('/') ? url.slice(0, -1) : url;
}
