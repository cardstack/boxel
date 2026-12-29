import { getService } from '@universal-ember/test-support';

import type {
  HostURL,
  HostURLHomePage,
  LegacySite,
  VisitorAccessCard,
  VisitorAccessReport,
  VisitorAccessRule,
} from '@cardstack/runtime-common/realm-operations';

import ENV from '@cardstack/host/config/environment';
import type { ClaimedDomain } from '@cardstack/host/services/realm-server';
import { HostURLRequestError } from '@cardstack/host/services/realm-server';

import { testRealmURL } from './index';

const spaceDomain = ENV.publishedRealmBoxelSpaceDomain;

// The Boxel Space URL the server gives for the test realm, in the realm
// owner's Space.
export const SPACE_URL = `https://testuser.${spaceDomain}/test/`;

export const VIEWABLE: HostURLHomePage = {
  homeCardId: `${testRealmURL}index`,
  homeCardReadable: true,
  homeCardStatus: 200,
  unloadableModules: [],
  anonymousCanView: true,
};

const HOME = `${testRealmURL}index`;

const NOT_VIEWABLE: HostURLHomePage = {
  ...VIEWABLE,
  homeCardReadable: false,
  homeCardStatus: 401,
  anonymousCanView: false,
};

const ANONYMOUS_VISITOR = 'actor() == "anonymous"';

// The rules the fake proposes for a choice of cards: one that names each
// card's file.
export function rulesFor(ids: string[]): VisitorAccessRule[] {
  return [
    {
      targetType: { module: '@cardstack/base/card-api', name: 'CardDef' },
      paths: [...new Set([HOME, ...ids])]
        .map((id) => `${id.slice(testRealmURL.length)}.json`)
        .sort(),
      grants: [
        { operation: 'read', where: ANONYMOUS_VISITOR },
        { operation: 'read' },
      ],
      source: 'host-urls-dialog',
    },
  ];
}

// The cards the fake reports the realm has: the home card, two people it links
// to, and a draft nothing on the site leads to.
export function visitorAccessCards(): FakeCard[] {
  return [
    { id: HOME, title: 'Home', typeName: 'Cards Grid', reachedBy: 'home' },
    {
      id: `${testRealmURL}Person/1`,
      title: 'A',
      typeName: 'Person',
      reachedBy: 'link',
      excerpt: 'Makes candles',
    },
    {
      id: `${testRealmURL}Person/2`,
      title: 'Supplier',
      typeName: 'Person',
      reachedBy: 'link',
      excerpt: 'Internal contact',
    },
    { id: `${testRealmURL}Drafts/1`, title: 'Draft', typeName: 'Person' },
  ];
}

// A card without what the fake works out itself: whether it is public now.
export type FakeCard = Omit<
  VisitorAccessCard,
  'isPublic' | 'openedByOtherRule'
> & { openedByOtherRule?: boolean };

// A host URL the fake keeps. The fake gives it the realm it is listed for.
export type FakeHostURL = Omit<HostURL, 'realmURL'>;

// A stand-in for the realm server's `/_host-urls` endpoints, set on the
// realm-server service's methods. It keeps the realm's host URLs, records
// each change in `calls`, and counts the reads of the list in `listCalls`.
export class FakeHostURLs {
  hostURLs: FakeHostURL[] = [];
  boxelSpaceURL: string | undefined = SPACE_URL;
  // The sites the realm published with v1, as the server lists them.
  legacySites: LegacySite[] = [];
  // The answer of the home page check. Unset, visitors can view the home page
  // when the home card is public.
  homePage: HostURLHomePage | undefined;
  calls: string[] = [];
  listCalls = 0;
  refusal: string | undefined;
  claimedDomain: ClaimedDomain | null = null;
  // Whether the realm's permissions let everyone read it.
  everyoneCanRead = false;
  cards: FakeCard[] = visitorAccessCards();
  // The cards that are public without a rule in the realm's policy card. With
  // the home card public, the wizard starts at its last step.
  publicIds: string[] = [HOME];
  // The answer of the AI model: its message, or the error the proxy throws.
  modelAnswer: string | Error = JSON.stringify({ public: [1] });
  // The bodies of the requests sent to the AI model.
  modelRequests: any[] = [];
  // A policy card to report in place of the one realm.json names, for a
  // pointer to another realm.
  policyCardOverride: string | undefined;
  homePageChecks = 0;
  #nextId = 1;
  #restore: (() => void)[] = [];

  install() {
    let realmServer = getService('realm-server') as any;
    let stub = (name: string, fn: (...args: any[]) => unknown) => {
      let original = realmServer[name];
      realmServer[name] = fn;
      this.#restore.push(() => (realmServer[name] = original));
    };
    stub('listHostURLs', async (realmURL: string) => {
      this.listCalls++;
      return {
        hostURLs: this.hostURLs.map((h) => ({ realmURL, ...h })),
        boxelSpaceURL: this.boxelSpaceURL,
        legacySites: this.legacySites,
      };
    });
    stub('checkHomePage', async () => {
      this.homePageChecks++;
      return (
        this.homePage ??
        ((await this.#isPublic(HOME)) ? VIEWABLE : NOT_VIEWABLE)
      );
    });
    // The policy pointer is read from the test realm's realm.json, so a test
    // sees the pointer the dialog writes.
    stub('visitorAccess', async (): Promise<VisitorAccessReport> => {
      let policyCard = await this.#policyCard();
      let cards: VisitorAccessCard[] = [];
      for (let card of this.cards) {
        cards.push({
          openedByOtherRule: false,
          ...card,
          isPublic: card.openedByOtherRule || (await this.#isPublic(card.id)),
        });
      }
      return {
        homeCardId: HOME,
        cards,
        routes: [],
        truncated: false,
        unjudgedGrants: 0,
        everyoneCanRead: this.everyoneCanRead,
        ...(policyCard ? { policyCard } : {}),
        policyCardInRealm: Boolean(policyCard?.startsWith(testRealmURL)),
      };
    });
    stub('proposeVisitorAccess', async (_: string, ids: string[]) => {
      this.calls.push(
        `propose ${ids.map((id) => id.slice(testRealmURL.length)).sort()}`,
      );
      if (this.refusal) {
        throw new HostURLRequestError(422, this.refusal);
      }
      return rulesFor(ids);
    });
    stub('requestForward', async ({ requestBody }: { requestBody: string }) => {
      this.modelRequests.push(JSON.parse(requestBody));
      if (this.modelAnswer instanceof Error) {
        throw this.modelAnswer;
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: this.modelAnswer } }],
        }),
      );
    });
    // A takeover serves the realm at the site's address and deletes the copy.
    stub('takeOverLegacyAddress', async (realmURL: string, url: string) => {
      this.calls.push(`take over ${url}`);
      if (this.refusal) {
        throw new HostURLRequestError(422, this.refusal);
      }
      let hostURL: FakeHostURL = {
        id: `host-url-${this.#nextId++}`,
        url,
        kind: 'boxel-space',
        isCanonical: this.hostURLs.length === 0,
      };
      this.hostURLs.push(hostURL);
      this.legacySites = this.legacySites.filter((site) => site.url !== url);
      return { realmURL, ...hostURL };
    });
    stub('fetchBoxelClaimedDomain', async () => this.claimedDomain);
    // The realm's permission that lets everyone read it, which the realm
    // service changes.
    let realmService = getService('realm') as any;
    let stubRealm = (name: string, fn: (...args: any[]) => unknown) => {
      let original = realmService[name];
      realmService[name] = fn;
      this.#restore.push(() => (realmService[name] = original));
    };
    stubRealm('revokePublicRead', async () => {
      this.calls.push('everyone can not read');
      this.everyoneCanRead = false;
    });
    stub('mountHostURL', async (realmURL: string, url: string) => {
      this.calls.push(`mount ${url}`);
      if (this.refusal) {
        throw new HostURLRequestError(422, this.refusal);
      }
      let hostURL: FakeHostURL = {
        id: `host-url-${this.#nextId++}`,
        url,
        kind: url.includes(spaceDomain) ? 'boxel-space' : 'custom-domain',
        isCanonical: this.hostURLs.length === 0,
      };
      this.hostURLs.push(hostURL);
      return { realmURL, ...hostURL };
    });
    stub('setCanonicalHostURL', async (id: string) => {
      this.calls.push(`canonical ${id}`);
      for (let hostURL of this.hostURLs) {
        hostURL.isCanonical = hostURL.id === id;
      }
    });
    stub('unpublishRealm', async (publishedRealmURL: string) => {
      this.calls.push(`unpublish ${publishedRealmURL}`);
      return { sourceRealmURL: null, publishedRealmURL, lastPublishedAt: null };
    });
    stub('unmountHostURL', async (id: string) => {
      this.calls.push(`unmount ${id}`);
      // Unmounting a site name frees its claim.
      if (this.hostURLs.find((h) => h.id === id)?.kind === 'site-name') {
        this.claimedDomain = null;
      }
      this.hostURLs = this.hostURLs.filter((h) => h.id !== id);
    });
  }

  // The policy card the realm names: the override, or the one in realm.json.
  async #policyCard(): Promise<string | undefined> {
    if (this.policyCardOverride) {
      return this.policyCardOverride;
    }
    let pointer = (await this.#readJSON('realm.json'))?.data?.attributes
      ?.policy;
    return typeof pointer === 'string' && pointer ? pointer : undefined;
  }

  // Whether the realm's permissions, its policy card's rules, or `publicIds`
  // open a card.
  async #isPublic(id: string): Promise<boolean> {
    if (this.everyoneCanRead || this.publicIds.includes(id)) {
      return true;
    }
    let policyCard = await this.#policyCard();
    if (!policyCard?.startsWith(testRealmURL)) {
      return false;
    }
    let rules: { paths: string[] }[] =
      (await this.#readJSON(`${policyCard}.json`))?.data?.attributes?.rules ??
      [];
    let path = `${id.slice(testRealmURL.length)}.json`;
    return rules.some(({ paths }) => paths.includes(path));
  }

  async #readJSON(path: string): Promise<any> {
    let { status, content } = await (
      getService('card-service') as any
    ).getSource(new URL(path, testRealmURL));
    return status === 200 ? JSON.parse(content) : undefined;
  }

  restore() {
    for (let restore of this.#restore) {
      restore();
    }
  }
}
