import {
  deriveRealmName,
  fetchRealmOwnerUserId,
  logger,
  param,
  query,
  systemInitiatedPriority,
  type DBAdapter,
  type QueuePublisher,
} from '@cardstack/runtime-common';
import type { MatrixClient } from '@cardstack/runtime-common/matrix-client';
import {
  checkHostURLAddress,
  homePageRefusal,
  writeHostURL,
  type RealmRow,
} from '../handlers/handle-host-urls.ts';
import { deletePublishedRealm } from '../handlers/handle-unpublish-realm.ts';
import { checkAnonymousHomePage } from './anonymous-home-page.ts';
import { domainHostFromKey } from './domain-host.ts';
import { renderAgainAfterHostURLChange } from './host-url-rerender.ts';
import {
  announceHostURLChanges,
  hostURLOfRow,
  type HostURLResolver,
} from './realm-host-urls.ts';
import {
  legacyBoxelSpace,
  type AcceptedHostURL,
  type HostURLDomains,
  type HostURLDomainsConfig,
  type HostURLKind,
} from './realm-host-urls-domains.ts';
import type { RealmRegistryReconciler } from './realm-registry-reconciler.ts';

// The one-time migration of v1 published sites to host URLs (Host Mode v2,
// D13, D17, D18). Each v1 published realm is a copy of a source realm served
// at its own address. The migration either moves it, by mounting the source
// realm at that address as a host URL and deleting the copy, or freezes it,
// leaving the copy to serve read-only until the sunset date.
//
// A site is frozen when it is an Unlisted Link, when its source realm was
// deleted, or when a visitor who isn't signed in can't view its source
// realm's home page (the check `handle-host-urls.ts` mounts with). A site
// whose address can't be checked now, or that can't be mounted for a reason
// an operator has to look at, is held: neither moved nor frozen, and
// reported.
//
// Where a source realm gets several host URLs, the canonical one is its
// custom domain, else its site name, else its Boxel Space URL, a tie going to
// the most recently published. A realm that already has host URLs keeps its
// canonical one.
//
// A dry run decides every site as the run would, including each host URL
// write, which it makes in a transaction it rolls back, and changes nothing.
// A run that moves sites can be run again: a site already moved is not a v1
// site any more, and a frozen one is decided again, so a site whose home page
// became readable since moves on the next run.

const log = logger('realm-server:v1-site-migration');

export type V1SiteAction = 'move' | 'freeze' | 'hold';

export type V1SiteReason =
  // move
  | 'readable-home-page'
  // freeze
  | 'unlisted-link'
  | 'source-realm-deleted'
  | 'home-page-unreadable'
  // hold
  | 'home-page-check-unavailable'
  | 'source-realm-unavailable'
  | 'address-not-allowed'
  | 'address-refused'
  | 'failed';

export interface V1SiteReport {
  publishedRealmURL: string;
  sourceRealmURL: string;
  lastPublishedAt: number | null;
  action: V1SiteAction;
  reason: V1SiteReason;
  // A sentence an operator, or the owner, can read.
  detail: string;
  // The host URL the site moves to (or moved to), for a site that moves.
  hostURL?: { url: string; kind: HostURLKind; isCanonical: boolean };
  // Whether the copy was deleted. Only a run that moved the site deletes it.
  copyDeleted?: boolean;
}

export interface V1SourceRealmReport {
  sourceRealmURL: string;
  owner: string | undefined;
  // The realm's canonical host URL after the migration: the one it already
  // had, or the one the migration makes canonical. Undefined when no site of
  // the realm moves and it had none.
  canonicalHostURL?: string;
  // Whether the realm's HTML is rendered again (in a dry run: would be).
  renderedAgain: boolean;
  sites: V1SiteReport[];
}

// What to tell one owner before launch.
export interface V1OwnerNotice {
  owner: string;
  moving: string[];
  frozen: string[];
  held: string[];
  message: string;
}

export interface V1SiteMigrationReport {
  dryRun: boolean;
  startedAt: string;
  finishedAt: string;
  totals: Record<V1SiteAction, number>;
  sources: V1SourceRealmReport[];
  owners: V1OwnerNotice[];
}

export interface V1SiteMigrationHost {
  dbAdapter: DBAdapter;
  matrixClient: MatrixClient;
  reconciler: RealmRegistryReconciler;
  queue: QueuePublisher;
  hostURLResolver: HostURLResolver;
  hostURLDomains: HostURLDomains;
  domainsForPublishedRealms?: HostURLDomainsConfig;
  realmsRootPath: string;
  serverURL: string;
}

export interface V1SiteMigrationOptions {
  dryRun: boolean;
  // How long to wait between enqueueing two realms' renders, so the renders
  // the migration starts don't all compete with launch traffic at once (R18).
  staggerMs?: number;
  // The sunset date for frozen sites, as the owners' notices give it. The
  // notices say it isn't decided yet when it is absent.
  sunsetDate?: string;
  // Called after each realm's render is enqueued. Tests watch it.
  sleep?: (ms: number) => Promise<void>;
}

export const DEFAULT_RENDER_STAGGER_MS = 30_000;

interface PublishedRow {
  url: string;
  disk_id: string;
  source_url: string;
  last_published_at: string | number | null;
}

// How specific each kind of address is: the canonical host URL is the most
// specific one (D13).
const SPECIFICITY: Record<HostURLKind, number> = {
  'custom-domain': 3,
  'site-name': 2,
  'boxel-space': 1,
};

const MIGRATION_USER = 'v1-site-migration';

export async function migrateV1Sites(
  host: V1SiteMigrationHost,
  opts: V1SiteMigrationOptions,
): Promise<V1SiteMigrationReport> {
  let startedAt = new Date().toISOString();
  let rows = (await query(host.dbAdapter, [
    `SELECT url, disk_id, source_url, last_published_at FROM realm_registry WHERE kind = 'published' ORDER BY source_url, url`,
  ])) as unknown as PublishedRow[];
  let bySource = new Map<string, PublishedRow[]>();
  for (let row of rows) {
    let list = bySource.get(row.source_url) ?? [];
    list.push(row);
    bySource.set(row.source_url, list);
  }

  let sources: V1SourceRealmReport[] = [];
  let toRender: string[] = [];
  for (let [sourceRealmURL, published] of bySource) {
    let report: V1SourceRealmReport;
    try {
      report = await migrateSource(host, opts, sourceRealmURL, published);
    } catch (error) {
      log.error(`could not migrate the v1 sites of ${sourceRealmURL}:`, error);
      report = {
        sourceRealmURL,
        owner: undefined,
        renderedAgain: false,
        sites: published.map((row) =>
          site(row, 'hold', 'failed', `The migration failed: ${String(error)}`),
        ),
      };
    }
    if (report.renderedAgain) {
      toRender.push(sourceRealmURL);
    }
    sources.push(report);
  }

  // Each realm that got its first host URL renders again (R18), one after
  // another, so the renders don't all start at once.
  if (!opts.dryRun) {
    let staggerMs = opts.staggerMs ?? DEFAULT_RENDER_STAGGER_MS;
    let sleep =
      opts.sleep ??
      ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    for (let [i, realmURL] of toRender.entries()) {
      if (i > 0 && staggerMs > 0) {
        await sleep(staggerMs);
      }
      await renderAgainAfterHostURLChange({
        realmURL,
        dbAdapter: host.dbAdapter,
        queue: host.queue,
        reconciler: host.reconciler,
        priority: systemInitiatedPriority,
      });
    }
  }

  let totals: Record<V1SiteAction, number> = { move: 0, freeze: 0, hold: 0 };
  for (let source of sources) {
    for (let each of source.sites) {
      totals[each.action]++;
    }
  }
  return {
    dryRun: opts.dryRun,
    startedAt,
    finishedAt: new Date().toISOString(),
    totals,
    sources,
    owners: ownerNotices(sources, opts),
  };
}

async function migrateSource(
  host: V1SiteMigrationHost,
  opts: V1SiteMigrationOptions,
  sourceRealmURL: string,
  published: PublishedRow[],
): Promise<V1SourceRealmReport> {
  let { dbAdapter, matrixClient } = host;
  let [realm] = (await query(dbAdapter, [
    `SELECT id, url, kind FROM realm_registry WHERE kind = 'source' AND url =`,
    param(sourceRealmURL),
  ])) as unknown as RealmRow[];
  if (!realm) {
    // Whoever published the copy is told, since the source realm has no
    // owner any more.
    let owner = await fetchRealmOwnerUserId(
      dbAdapter,
      published[0].url,
      matrixClient.serverName,
    );
    return {
      sourceRealmURL,
      owner,
      renderedAgain: false,
      sites: published.map((row) =>
        site(
          row,
          'freeze',
          'source-realm-deleted',
          `The realm it was published from, ${sourceRealmURL}, was deleted.`,
        ),
      ),
    };
  }
  let owner = await fetchRealmOwnerUserId(
    dbAdapter,
    realm.url,
    matrixClient.serverName,
  );

  // Each site's address: an Unlisted Link, an address a host URL can't be
  // at, or a host URL the realm can be mounted at.
  let realmName = deriveRealmName(realm.url);
  let decided: V1SiteReport[] = [];
  let candidates: { row: PublishedRow; accepted: AcceptedHostURL }[] = [];
  for (let row of published) {
    let address = addressOf(host, row.url, realm.url);
    if ('refused' in address) {
      decided.push(site(row, 'hold', 'address-not-allowed', address.refused));
      continue;
    }
    let { accepted } = address;
    // In a Boxel Space, v1 published only at the realm's name or at the
    // server-issued Unlisted Link slug. The slug can have been regenerated
    // since a site was published at it, so every other path in the Space is
    // an Unlisted Link.
    if (
      accepted.kind === 'boxel-space' &&
      accepted.pathPrefix !== `/${realmName}/`
    ) {
      decided.push(
        site(
          row,
          'freeze',
          'unlisted-link',
          'It is an Unlisted Link, which Host Mode v2 does not have: the realm’s own permissions decide who can read it.',
        ),
      );
      continue;
    }
    candidates.push({ row, accepted });
  }

  if (candidates.length > 0) {
    let mounted = await host.reconciler.lookupOrMount(realm.url);
    if (!mounted) {
      for (let { row } of candidates) {
        decided.push(
          site(
            row,
            'hold',
            'source-realm-unavailable',
            `The realm it was published from, ${realm.url}, could not be mounted.`,
          ),
        );
      }
      candidates = [];
    } else {
      let check = await checkAnonymousHomePage(mounted);
      if (check.temporarilyRefused || !check.anonymousCanView) {
        let [action, reason, detail]: [V1SiteAction, V1SiteReason, string] =
          check.temporarilyRefused
            ? [
                'hold',
                'home-page-check-unavailable',
                'The realm turned the home page check away for now. Run the migration again.',
              ]
            : ['freeze', 'home-page-unreadable', homePageRefusal(check)];
        for (let { row } of candidates) {
          decided.push(site(row, action, reason, detail));
        }
        candidates = [];
      }
    }
  }

  // The most specific address first, the most recently published first
  // among equals, so the first one written is the canonical one.
  candidates.sort(
    (a, b) =>
      SPECIFICITY[b.accepted.kind] - SPECIFICITY[a.accepted.kind] ||
      publishedAt(b.row) - publishedAt(a.row),
  );
  let existing = (await query(dbAdapter, [
    `SELECT host, path_prefix, is_canonical FROM realm_host_urls WHERE realm_id =`,
    param(realm.id),
  ])) as { host: string; path_prefix: string; is_canonical: boolean }[];
  let canonical = existing.find((row) => row.is_canonical);
  let canonicalHostURL = canonical
    ? hostURLOfRow(canonical, host.serverURL)
    : undefined;
  let renderedAgain = false;
  let changedHosts: string[] = [];

  for (let { row, accepted } of candidates) {
    let url = hostURLOfRow(
      { host: accepted.host, path_prefix: accepted.pathPrefix },
      host.serverURL,
    );
    let alreadyMounted = existing.some(
      (each) =>
        each.host === accepted.host && each.path_prefix === accepted.pathPrefix,
    );
    let isCanonical =
      canonicalHostURL === undefined || canonicalHostURL === url;
    if (!alreadyMounted) {
      let address = await checkHostURLAddress(host, realm, accepted, {
        replacesPublishedRealmURL: row.url,
      });
      if ('status' in address) {
        decided.push(site(row, 'hold', 'address-refused', address.message));
        continue;
      }
      let actingUser =
        accepted.kind === 'site-name'
          ? await siteNameClaimant(dbAdapter, accepted.host)
          : owner;
      let written = await writeHostURL(
        dbAdapter,
        realm,
        accepted,
        actingUser ?? owner ?? MIGRATION_USER,
        { dryRun: opts.dryRun },
      );
      if ('status' in written) {
        decided.push(site(row, 'hold', 'address-refused', written.message));
        continue;
      }
      changedHosts.push(accepted.host);
      if (isCanonical) {
        renderedAgain = true;
      }
    }
    canonicalHostURL ??= url;
    let report = site(
      row,
      'move',
      'readable-home-page',
      `It moves to ${url}, which serves the live realm ${realm.url}.`,
    );
    report.hostURL = { url, kind: accepted.kind, isCanonical };
    if (!opts.dryRun) {
      await announceHostURLChanges(dbAdapter, host.hostURLResolver, [
        accepted.host,
      ]);
      // The host URL serves the realm now, so the copy goes (D18).
      try {
        await deletePublishedRealm(host, {
          url: row.url,
          disk_id: row.disk_id,
          source_url: row.source_url,
        });
        report.copyDeleted = true;
      } catch (error) {
        log.error(`could not delete the v1 copy ${row.url}:`, error);
        report.copyDeleted = false;
        report.detail += ` Its copy could not be deleted: ${String(error)}. Run the migration again to delete it.`;
      }
    }
    decided.push(report);
  }
  if (!opts.dryRun && changedHosts.length > 0) {
    log.info(`moved v1 sites of ${realm.url} to ${changedHosts.join(', ')}`);
  }

  return {
    sourceRealmURL,
    owner,
    ...(canonicalHostURL ? { canonicalHostURL } : {}),
    renderedAgain,
    sites: published.map(
      (row) => decided.find((each) => each.publishedRealmURL === row.url)!,
    ),
  };
}

// Where a v1 published realm's address would be as a host URL of its source
// realm. The deployment's domains decide it as they decide a new mount, except
// for a v1 Boxel Space URL on the site domain, which only the migration
// accepts.
function addressOf(
  host: V1SiteMigrationHost,
  publishedRealmURL: string,
  sourceRealmURL: string,
): { accepted: AcceptedHostURL } | { refused: string } {
  let url = new URL(publishedRealmURL);
  let check = host.hostURLDomains.check(url, sourceRealmURL);
  if ('accepted' in check) {
    return check;
  }
  let legacy = legacyBoxelSpace(host.domainsForPublishedRealms ?? {}, url);
  return legacy ? { accepted: legacy } : check;
}

// The Matrix user who claimed a site name, so the mount binds their claim as
// they would. Undefined when nobody holds a claim on it; the write then
// refuses the mount and names why.
async function siteNameClaimant(
  dbAdapter: DBAdapter,
  hostKey: string,
): Promise<string | undefined> {
  let [claim] = (await query(dbAdapter, [
    `SELECT u.matrix_user_id FROM claimed_domains_for_sites c JOIN users u ON u.id = c.user_id`,
    `WHERE c.removed_at IS NULL AND c.hostname IN (`,
    param(hostKey),
    `,`,
    param(domainHostFromKey(hostKey).hostname),
    `)`,
  ])) as { matrix_user_id: string }[];
  return claim?.matrix_user_id;
}

function site(
  row: PublishedRow,
  action: V1SiteAction,
  reason: V1SiteReason,
  detail: string,
): V1SiteReport {
  return {
    publishedRealmURL: row.url,
    sourceRealmURL: row.source_url,
    lastPublishedAt:
      row.last_published_at == null ? null : Number(row.last_published_at),
    action,
    reason,
    detail,
  };
}

function publishedAt(row: PublishedRow): number {
  return Number(row.last_published_at ?? 0);
}

function ownerNotices(
  sources: V1SourceRealmReport[],
  opts: V1SiteMigrationOptions,
): V1OwnerNotice[] {
  let byOwner = new Map<string, V1OwnerNotice>();
  let sunset = opts.sunsetDate ?? 'the sunset date (not decided yet)';
  for (let source of sources) {
    let owner = source.owner ?? '(no owner)';
    let notice = byOwner.get(owner);
    if (!notice) {
      notice = { owner, moving: [], frozen: [], held: [], message: '' };
      byOwner.set(owner, notice);
    }
    for (let each of source.sites) {
      let line = `${each.publishedRealmURL}: ${each.detail}`;
      if (each.action === 'move') {
        let canonical = each.hostURL?.isCanonical
          ? ' It is the realm’s canonical address.'
          : source.canonicalHostURL
            ? ` Its pages point search engines at ${source.canonicalHostURL}.`
            : '';
        notice.moving.push(
          `${line} From launch it shows what ${each.sourceRealmURL} holds, not the copy you last published, and the copy is deleted.${canonical}`,
        );
      } else if (each.action === 'freeze') {
        let toMove =
          each.reason === 'home-page-unreadable'
            ? ' To have it move instead, let visitors who are not signed in read the realm’s home page and its code before launch.'
            : '';
        notice.frozen.push(
          `${line} It keeps serving the copy you last published, read-only, until ${sunset}, and is then removed.${toMove}`,
        );
      } else {
        notice.held.push(line);
      }
    }
  }
  for (let notice of byOwner.values()) {
    let parts: string[] = [];
    if (notice.moving.length > 0) {
      parts.push(
        `These sites will move to your live workspace at launch:\n${notice.moving.map((l) => `- ${l}`).join('\n')}`,
      );
    }
    if (notice.frozen.length > 0) {
      parts.push(
        `These sites will be frozen:\n${notice.frozen.map((l) => `- ${l}`).join('\n')}`,
      );
    }
    if (notice.held.length > 0) {
      parts.push(
        `These sites need a look from the Boxel team before launch:\n${notice.held.map((l) => `- ${l}`).join('\n')}`,
      );
    }
    notice.message = parts.join('\n\n');
  }
  return [...byOwner.values()];
}
