import { getService } from '@universal-ember/test-support';

import type {
  HostURL,
  HostURLHomePage,
  V1Site,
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

const ANONYMOUS_VISITOR = 'actor() == "anonymous"';
const source = 'host-urls-dialog';

// The rules the fake proposes for "the home card and the cards it leads to":
// the Person cards in their folder, and their module.
export const LINKED_RULES: VisitorAccessRule[] = [
  {
    targetType: { module: `${testRealmURL}person`, name: 'Person' },
    paths: ['Person/'],
    grants: [
      { operation: 'read', where: ANONYMOUS_VISITOR },
      { operation: 'read' },
    ],
    source,
  },
  {
    targetType: { module: '@cardstack/base/ts-file-def', name: 'TsFileDef' },
    paths: ['person.gts'],
    grants: [
      { operation: 'readSource', where: ANONYMOUS_VISITOR },
      { operation: 'readSource' },
    ],
    source,
  },
];

// What the fake reports the realm can open to visitors, apart from the parts
// it reads from the realm itself (its policy pointer) and keeps itself
// (whether everyone can read the realm).
export function visitorAccessOptions(): VisitorAccessReport['options'] {
  return {
    linked: {
      rules: LINKED_RULES,
      preview: {
        opened: [
          { id: `${testRealmURL}index`, title: 'Home' },
          { id: `${testRealmURL}Person/1`, title: 'A' },
        ],
        openedCount: 2,
        private: [{ id: `${testRealmURL}Drafts/1`, title: 'Draft' }],
        privateCount: 1,
        refusedLinks: [],
        files: [],
        fileCount: 0,
        truncated: false,
        unjudgedGrants: 0,
      },
    },
  };
}

// A host URL the fake keeps. The fake gives it the realm it is listed for.
export type FakeHostURL = Omit<HostURL, 'realmURL'>;

// A stand-in for the realm server's `/_host-urls` endpoints, set on the
// realm-server service's methods. It keeps the realm's host URLs, records
// each change in `calls`, and counts the reads of the list in `listCalls`.
export class FakeHostURLs {
  hostURLs: FakeHostURL[] = [];
  boxelSpaceURL: string | undefined = SPACE_URL;
  // The sites the realm published with v1, as the server lists them. The
  // dialog's rows come from the realm's info (`lastPublishedAt`).
  v1Sites: V1Site[] = [];
  homePage: HostURLHomePage = VIEWABLE;
  calls: string[] = [];
  listCalls = 0;
  refusal: string | undefined;
  claimedDomain: ClaimedDomain | null = null;
  // Whether the realm's permissions let everyone read it.
  everyoneCanRead = false;
  visitorAccessOptions: VisitorAccessReport['options'] = visitorAccessOptions();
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
        v1Sites: this.v1Sites,
      };
    });
    stub('checkHomePage', async () => {
      this.homePageChecks++;
      return this.homePage;
    });
    // The policy pointer is read from the test realm's realm.json, so a test
    // sees the pointer the dialog writes.
    stub('visitorAccess', async (): Promise<VisitorAccessReport> => {
      let policyCard = this.policyCardOverride;
      if (!policyCard) {
        let { content } = await (getService('card-service') as any).getSource(
          new URL('realm.json', testRealmURL),
        );
        let pointer = JSON.parse(content)?.data?.attributes?.policy;
        policyCard =
          typeof pointer === 'string' && pointer ? pointer : undefined;
      }
      return {
        homeCardId: `${testRealmURL}index`,
        everyoneCanRead: this.everyoneCanRead,
        ...(policyCard ? { policyCard } : {}),
        policyCardInRealm: Boolean(policyCard?.startsWith(testRealmURL)),
        options: this.visitorAccessOptions,
      };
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
    stubRealm('grantPublicRead', async () => {
      this.calls.push('everyone can read');
      this.everyoneCanRead = true;
    });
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
    // A migration mounts the realm at the site's address and deletes the
    // copy, as the server does.
    stub('migrateV1Site', async (realmURL: string, url: string) => {
      this.calls.push(`migrate ${url}`);
      if (this.refusal) {
        throw new HostURLRequestError(422, this.refusal);
      }
      let hostURL: FakeHostURL = {
        id: `host-url-${this.#nextId++}`,
        url,
        kind: url.includes(spaceDomain) ? 'boxel-space' : 'site-name',
        isCanonical: this.hostURLs.length === 0,
      };
      this.hostURLs.push(hostURL);
      this.v1Sites = this.v1Sites.filter((site) => site.url !== url);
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

  restore() {
    for (let restore of this.#restore) {
      restore();
    }
  }
}
