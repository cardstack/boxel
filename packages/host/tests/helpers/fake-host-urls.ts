import { getService } from '@universal-ember/test-support';

import type {
  HostURL,
  HostURLHomePage,
  LegacySite,
  VisitorAccessCard,
  VisitorAccessReport,
} from '@cardstack/runtime-common/realm-operations';
import {
  ANONYMOUS_VISITOR,
  isVisitorRule,
  VISITOR_RULE_SOURCE,
  type VisitorAccessRule,
} from '@cardstack/runtime-common/visitor-rules';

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
      source: VISITOR_RULE_SOURCE,
    },
  ];
}

// A card without what the fake works out itself: whether it is public now.
export type FakeCard = Omit<VisitorAccessCard, 'isPublic'>;

// The cards the fake reports the realm has: the home card, two people it leads
// to, and a draft nothing on the site leads to.
export function visitorAccessCards(): FakeCard[] {
  return [
    { id: HOME, title: 'Home', typeName: 'Cards Grid', access: 'public' },
    {
      id: `${testRealmURL}Person/1`,
      title: 'A',
      typeName: 'Person',
      access: 'public',
    },
    {
      id: `${testRealmURL}Person/2`,
      title: 'Supplier',
      typeName: 'Person',
      access: 'public',
    },
    {
      id: `${testRealmURL}Drafts/1`,
      title: 'Draft',
      typeName: 'Person',
      access: 'private',
    },
  ];
}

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
  files: string[] = [];
  // Whether a page of the site is still to be rendered.
  isRendering = false;
  // The cards that are public without a rule in the realm's policy card. With
  // the home card public, the site counts as saved and the wizard starts at its
  // last step.
  publicIds: string[] = [HOME];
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
        cards.push({ ...card, isPublic: await this.#isPublic(card.id) });
      }
      return {
        homeCardId: HOME,
        cards,
        files: this.files,
        truncated: false,
        isRendering: this.isRendering,
        everyoneCanRead: this.everyoneCanRead,
        isSaved: await this.#isSaved(),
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

  // The rules in the policy card, when the realm has one of its own.
  async #rules(): Promise<{ paths: string[] }[]> {
    let policyCard = await this.#policyCard();
    if (!policyCard?.startsWith(testRealmURL)) {
      return [];
    }
    return (
      (await this.#readJSON(`${policyCard}.json`))?.data?.attributes?.rules ??
      []
    );
  }

  // Whether the realm's permissions, its policy card's rules, or `publicIds`
  // open a card.
  async #isPublic(id: string): Promise<boolean> {
    if (this.everyoneCanRead || this.publicIds.includes(id)) {
      return true;
    }
    let path = `${id.slice(testRealmURL.length)}.json`;
    return (await this.#rules()).some(({ paths }) => paths.includes(path));
  }

  // Whether the wizard's rules in the policy card are the ones it would write.
  async #isSaved(): Promise<boolean> {
    if (this.everyoneCanRead) {
      return false;
    }
    if (this.publicIds.includes(HOME)) {
      return true;
    }
    let ids = this.cards
      .filter(({ access }) => access === 'public')
      .map(({ id }) => id);
    return (
      JSON.stringify((await this.#rules()).filter(isVisitorRule)) ===
      JSON.stringify(rulesFor(ids))
    );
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
