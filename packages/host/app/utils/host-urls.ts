import { ensureTrailingSlash } from '@cardstack/runtime-common';

import type { HostURL } from '@cardstack/runtime-common/realm-operations';

import config from '@cardstack/host/config/environment';

import type RealmServerService from '../services/realm-server';

// The Realm Runner calls that mount and unmount a host URL. Each takes
// effect for visitors at once, and an unmount of a site name gives the name
// up, so the user approves every run that names one: no "Always for this
// session" covers them.
export const HOST_URL_CALLS = [
  'realm.hostURLs.mount',
  'realm.hostURLs.unmount',
] as const;

export function isHostURLCall(call: string): boolean {
  return (HOST_URL_CALLS as readonly string[]).includes(call);
}

// A URL's host and path, which name an address whatever its scheme. The host
// builds `https://` URLs, and the realm server gives a host URL the scheme it
// is served with.
export function hostAndPath(url: string): string {
  let parsed = new URL(url);
  return `${parsed.host}${ensureTrailingSlash(parsed.pathname)}`;
}

// A URL as the host URL manager shows it: without its scheme.
export function displayURL(url: string): string {
  return url.replace(/^https?:\/\//, '');
}

// Host URLs are part of Host Mode v2, which the `hostModeV2` build flag
// turns on. The tools that change host URLs call this before they do work.
export function assertHostModeV2(): void {
  if (!config.featureFlags?.hostModeV2) {
    throw new Error(
      'Host URLs are not available in this build: the hostModeV2 feature flag is off. Use publish-realm and unpublish-realm instead.',
    );
  }
}

type HostURLClient = Pick<
  RealmServerService,
  | 'listHostURLs'
  | 'mountHostURL'
  | 'unmountHostURL'
  | 'checkHomePage'
  | 'checkDomainAvailability'
  | 'claimBoxelDomain'
>;

// Mounts a realm at a host URL, so the realm is also served at that address.
// The URL comes from the kind and the name:
// - 'boxel-space': the Boxel Space URL that the realm server gives for the
//   realm. The server accepts only this URL, so the name is not used.
// - 'site-name': `https://<name>.<site domain>/`. When no one has claimed the
//   name, it is claimed first, as the host URL manager does.
// - 'custom-domain': `https://<name>/`.
// A refusal from the realm server throws with the reason that the server
// gives. When a site name was claimed and the mount then failed, the error
// says so: the claim stays the realm's, so a retry can use it.
export async function mountHostURLOfKind(
  realmServer: HostURLClient,
  realmURL: string,
  kind: string,
  name: string | undefined,
): Promise<HostURL> {
  assertHostModeV2();
  realmURL = ensureTrailingSlash(realmURL);
  let { url, claimed } = await hostURLFor(realmServer, realmURL, kind, name);
  try {
    return await realmServer.mountHostURL(realmURL, url);
  } catch (error) {
    if (claimed && error instanceof Error) {
      error.message = `${error.message.trimEnd()} The site name ${claimed} was claimed for this workspace before the mount, and it stays claimed, so a retry can use it.`;
    }
    throw error;
  }
}

// Unmounts a host URL of a realm, so the realm is no longer served at that
// address. The host URL is found by its host and path, so the scheme and a
// trailing slash do not have to match. A refusal from the realm server
// throws with the reason that the server gives. For example, the server
// refuses to unmount the canonical host URL while the realm has other host
// URLs.
export async function unmountHostURLAt(
  realmServer: HostURLClient,
  realmURL: string,
  url: string,
): Promise<HostURL> {
  assertHostModeV2();
  realmURL = ensureTrailingSlash(realmURL);
  let trimmed = url.trim();
  let address = hostAndPath(
    trimmed.includes('://') ? trimmed : `https://${trimmed}`,
  );
  let { hostURLs } = await realmServer.listHostURLs(realmURL);
  let hostURL = hostURLs.find((h) => hostAndPath(h.url) === address);
  if (!hostURL) {
    throw new Error(`The realm ${realmURL} is not mounted at ${url}`);
  }
  await realmServer.unmountHostURL(hostURL.id);
  return hostURL;
}

async function hostURLFor(
  realmServer: HostURLClient,
  realmURL: string,
  kind: string,
  name: string | undefined,
): Promise<{ url: string; claimed?: string }> {
  switch (kind) {
    case 'boxel-space': {
      let { boxelSpaceURL } = await realmServer.listHostURLs(realmURL);
      if (!boxelSpaceURL) {
        throw new Error(
          `The realm ${realmURL} has no Boxel Space URL. The realm has no owner, or this deployment has no Boxel Space.`,
        );
      }
      return { url: boxelSpaceURL };
    }
    case 'site-name': {
      let hostname = siteNameHostname(requireName(kind, name));
      let claimed = await ensureSiteNameClaim(realmServer, realmURL, hostname);
      return {
        url: `https://${hostname}/`,
        ...(claimed ? { claimed: hostname } : {}),
      };
    }
    case 'custom-domain':
      return { url: `https://${hostnameOf(requireName(kind, name))}/` };
    default:
      throw new Error(
        `Unknown host URL kind '${kind}'. Use 'boxel-space', 'site-name' or 'custom-domain'.`,
      );
  }
}

// Claims the site name for the realm before the mount, when no one has
// claimed it, and says whether it did.
// - The home page check comes first. Only an administrator of the realm may
//   ask it, so it refuses any other caller before a claim binds the name to
//   the realm. The mount refuses a realm whose home page visitors who are
//   not signed in can't view, and a claim made for such a realm would stay
//   held, so nothing is claimed then and the mount gives the reason.
// - A name that can never be claimed stops here, with the server's reason.
// - A name that is claimed already is left to the mount. The claim can be
//   the caller's, or one that another administrator made for this realm,
//   which the mount accepts. The mount refuses a name that another user
//   claimed, and gives the reason.
async function ensureSiteNameClaim(
  realmServer: HostURLClient,
  realmURL: string,
  hostname: string,
): Promise<boolean> {
  let homePage = await realmServer.checkHomePage(realmURL);
  if (!homePage.anonymousCanView) {
    return false;
  }
  let availability = await realmServer.checkDomainAvailability(
    hostname.split('.')[0],
  );
  if (availability.error) {
    throw new Error(availability.error);
  }
  if (!availability.available) {
    return false;
  }
  await realmServer.claimBoxelDomain(realmURL, hostname);
  return true;
}

function requireName(kind: string, name: string | undefined): string {
  let trimmed = name?.trim();
  if (!trimmed) {
    throw new Error(`A '${kind}' host URL needs a name.`);
  }
  return trimmed;
}

// The hostname of a site name. The name can be the subdomain ("my-site") or
// the full hostname ("my-site.<site domain>").
function siteNameHostname(name: string): string {
  let hostname = hostnameOf(name);
  let suffix = `.${config.publishedRealmBoxelSiteDomain}`;
  return hostname.endsWith(suffix) ? hostname : `${hostname}${suffix}`;
}

// The hostname in a name, which can also have a scheme or a path.
function hostnameOf(name: string): string {
  return new URL(name.includes('://') ? name : `https://${name}`).host;
}
