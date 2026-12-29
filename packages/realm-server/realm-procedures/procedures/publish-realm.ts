// `publishRealm` and `publishRealmOverride`: publishing a source realm to a
// published URL, as procedures. The work of `POST /_publish-realm`, whose
// adapter (`handlers/handle-publish-realm.ts`) reads the realms from the body
// and picks the entry mode before Clear.
//
// The realm's administrators publish it (`publishRealm`). A source realm an
// operator configured a domain override for (`PUBLISHED_REALM_DOMAIN_OVERRIDES`)
// is also published by its writers to that domain (`publishRealmOverride`):
// the adapter takes that mode only when the override applies to the caller and
// the URL. An OAuth caller reaches the route only with a write scope, which
// both descriptors' level holds it to.
//
// The answer is 202 Accepted: after the files are swapped and the registry row
// written, every instance's reconciler mounts the published realm on its first
// request, and the client polls its readiness check to learn when it is ready.

import {
  fetchUserPermissions,
  isResolvedCodeRef,
  query,
  SupportedMimeType,
  logger,
  insertPermissions,
  param,
  PUBLISHED_DIRECTORY_NAME,
  ensureTrailingSlash,
  type DBAdapter,
  fetchRealmPermissions,
  uuidv4,
  userInitiatedPriority,
  deriveRealmName,
  publishedSpaceHost,
  notifyAllFileChanges,
  baseRealm,
  effectiveHasError,
  realmPolicyCardNamed,
  RealmPaths,
  sameResourceIn,
  type VirtualNetwork,
} from '@cardstack/runtime-common';
import { getUnlistedSlug } from '../../lib/unlisted-realm-path.ts';
import { isServedAtHostURL } from '../../lib/realm-host-urls.ts';
import {
  domainHostOf,
  isOnDomain,
  parseDomainHost,
} from '../../lib/domain-host.ts';
import { getPublishedRealmDomainOverrides } from '@cardstack/runtime-common/constants';
import { effectiveRealmPermissions } from '@cardstack/runtime-common/realm-permission-checker';

import { join } from 'path';
import fsExtra from 'fs-extra';
import {
  copyDirectory,
  listDirectory,
  remove,
  stat,
  utimes,
} from '../../lib/limited-fs.ts';
// Async fs ops only: the publish work runs these inside the request, and a
// synchronous copy/move of a whole realm directory would freeze the Node event
// loop, stalling every other concurrent request until it finished.
const { readJson, writeJson, pathExists, move, readFile } = fsExtra;

import { createJWT } from '../../jwt.ts';
import { registerUser } from '../../synapse.ts';
import {
  getMatrixUsername,
  passwordFromSeed,
} from '@cardstack/runtime-common/matrix-client';
import { enqueueReindexRealmJob } from '@cardstack/runtime-common/jobs/reindex-realm';
import { upsertPublishedRealmInRegistry } from '../../lib/realm-registry-writes.ts';
import { removeTranspiledModulesOfMissingFiles } from '../../handlers/realm-destruction-utils.ts';

import { defineProcedure } from '@cardstack/runtime-common/realm-procedures/contract';
import type { Refusal } from '@cardstack/runtime-common/realm-procedures/refusal';
import type { ServerClearance } from '../clearance.ts';
import type { ServerDescriptor, ServerProcedure } from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';
import { invalidInput, unprocessable } from '../work-refusals.ts';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';

const log = logger('handle-publish');

export class PublishedRealmURLTakenError extends Error {
  constructor(publishedRealmURL: string) {
    super(`${publishedRealmURL} is already published from another realm`);
  }
}

// The published URL is a host URL, where a realm itself is served (ADR 033
// §1.2), so a copy there would never be seen.
export class PublishedRealmAtHostURLError extends Error {
  constructor(publishedRealmURL: string) {
    super(
      `${publishedRealmURL} is a workspace's host URL, which shows the workspace live, so there is nothing to publish there`,
    );
  }
}

// The published copy was edited after it was last published, and the caller
// asked not to replace edits (`PublishRealmInput.refuseIfEdited`).
export class PublishedRealmEditedError extends Error {
  constructor(publishedRealmURL: string) {
    super(
      `${publishedRealmURL} was edited after it was last published, and publishing again replaces those edits`,
    );
  }
}

// A base CardDef can be referenced two equivalent ways in a
// `meta.adoptsFrom.module` field — the absolute base-realm URL, or
// the registered `@cardstack/base/` prefix form. `@cardstack/base/`
// isn't currently wired as a virtual-network mapping in production
// (only test fixtures register it), so today the canonical form on
// disk is the absolute URL. Listing both forms keeps the detection
// future-proof: once `@cardstack/base/` becomes a live prefix
// mapping, `index.json` files that use it are still caught.
// The base CardDefs recognized as a realm's default index card. A realm
// whose index adopts one of these opts into the prerendered default-index
// fast-path on publish; a realm with a bespoke index card is left alone.
// Both module forms are listed per card (see the note above): the absolute
// base-realm URL and the `@cardstack/base/` prefix form.
const DEFAULT_REALM_INDEX_ADOPTIONS: { name: string; modules: Set<string> }[] =
  [
    {
      name: 'CardsGrid',
      modules: new Set([
        'https://cardstack.com/base/cards-grid',
        '@cardstack/base/cards-grid',
      ]),
    },
    {
      name: 'Workspace',
      modules: new Set([
        'https://cardstack.com/base/workspace',
        '@cardstack/base/workspace',
      ]),
    },
  ];

function isDefaultRealmIndexAdoption(adoptsFrom: {
  module: string;
  name: string;
}): boolean {
  return DEFAULT_REALM_INDEX_ADOPTIONS.some(
    (adoption) =>
      adoption.modules.has(adoptsFrom.module) &&
      adoption.name === adoptsFrom.name,
  );
}

const PUBLISHED_REALM_DOMAIN_OVERRIDES = getPublishedRealmDomainOverrides(
  process.env.PUBLISHED_REALM_DOMAIN_OVERRIDES,
);

export async function maybeApplyPublishedRealmOverride(
  dbAdapter: DBAdapter,
  ownerUserId: string,
  matrixServerName: string,
  sourceRealmURL: string,
  publishedRealmURL: string,
): Promise<{ applied: boolean; publishedRealmURL: string }> {
  let overrideDomain = PUBLISHED_REALM_DOMAIN_OVERRIDES[sourceRealmURL];
  if (!overrideDomain) {
    return { applied: false, publishedRealmURL };
  }

  let overrideHost = parseDomainHost(overrideDomain);
  if (!overrideHost) {
    return { applied: false, publishedRealmURL };
  }

  let publishedURL: URL;
  try {
    publishedURL = new URL(publishedRealmURL);
  } catch {
    return { applied: false, publishedRealmURL };
  }

  if (!isOnDomain(domainHostOf(publishedURL), overrideHost)) {
    return { applied: false, publishedRealmURL };
  }

  let permissions = await fetchRealmPermissions(
    dbAdapter,
    new URL(sourceRealmURL),
  );
  // The publisher is the signed-in user of this request, whose account the
  // realm server verified when it issued their session, so the `users` row
  // applies whenever they are on the paired homeserver (ADR 004 §1.4).
  let effectivePermissions = await effectiveRealmPermissions(
    permissions,
    ownerUserId,
    matrixServerName,
    async () => true,
  );
  if (!effectivePermissions.includes('write')) {
    return { applied: false, publishedRealmURL };
  }

  let overriddenURL = new URL(publishedRealmURL);
  overriddenURL.host = overrideHost.host;
  return {
    applied: true,
    publishedRealmURL: ensureTrailingSlash(overriddenURL.toString()),
  };
}

// If the published realm's index card is a default index card (CardsGrid or
// Workspace), write `includePrerenderedDefaultRealmIndex: true` into the realm's
// RealmConfig card on disk so the indexer (which the publish handler
// kicks off below) produces a real isolated HTML for the index card
// instead of the boilerplate placeholder. Anonymous visitors of a
// published realm's homepage hit the SSR injection path, which
// expects real prerendered content; without this opt-in they'd see
// the placeholder until JS boots. The check is a structural read of
// the index.json's adoptsFrom — a published realm that has customised
// its index to a different CardDef is left alone (its isolated render
// is presumably the bespoke landing page the publisher wanted).
async function ensureRealmIndexBoilerplateOptIn(
  publishedRealmPath: string,
): Promise<void> {
  let indexJsonPath = join(publishedRealmPath, 'index.json');
  let realmJsonPath = join(publishedRealmPath, 'realm.json');
  if (
    !(await pathExists(indexJsonPath)) ||
    !(await pathExists(realmJsonPath))
  ) {
    return;
  }
  let indexDoc: unknown;
  try {
    indexDoc = await readJson(indexJsonPath);
  } catch (e) {
    log.warn(
      `could not parse published index.json at ${indexJsonPath}: ${
        e instanceof Error ? e.message : String(e)
      }`,
    );
    return;
  }
  let adoptsFrom = (indexDoc as { data?: { meta?: { adoptsFrom?: unknown } } })
    ?.data?.meta?.adoptsFrom as
    | Parameters<typeof isResolvedCodeRef>[0]
    | undefined;
  if (!isResolvedCodeRef(adoptsFrom)) {
    return;
  }
  if (!isDefaultRealmIndexAdoption(adoptsFrom)) {
    return;
  }
  let realmConfigDoc: Record<string, unknown>;
  try {
    realmConfigDoc = (await readJson(realmJsonPath)) as Record<string, unknown>;
  } catch (e) {
    log.warn(
      `could not parse published realm.json at ${realmJsonPath}: ${
        e instanceof Error ? e.message : String(e)
      }`,
    );
    return;
  }
  let data = (realmConfigDoc.data ?? {}) as Record<string, unknown>;
  let attributes = (data.attributes ?? {}) as Record<string, unknown>;
  if (attributes.includePrerenderedDefaultRealmIndex === true) {
    return;
  }
  attributes.includePrerenderedDefaultRealmIndex = true;
  data.attributes = attributes;
  realmConfigDoc.data = data;
  try {
    await writeJson(realmJsonPath, realmConfigDoc, { spaces: 2 });
  } catch (e) {
    log.warn(
      `could not write includePrerenderedDefaultRealmIndex into ${realmJsonPath}: ${
        e instanceof Error ? e.message : String(e)
      }`,
    );
  }
}

// A published realm is governed by the snapshot of its source's policy card,
// never by the source's live one. The source's pointer is an absolute card id,
// so a verbatim copy of it would name the source's card, whose rules name the
// source's types rather than the snapshot's, and whose grants change whenever
// the source's owner edits them.
//
// So where the pointer names a card in the source realm, the copy's pointer
// names the same path in the published realm: the policy card copied with the
// rest of the realm, whose rules resolve against the published realm's own
// modules. A published realm keeps only that policy's grants on a `callApi`
// whose every credential slot takes a key shared with the realm
// (`sharedKeyCallsOnly`), which send a request outside the realm and write
// nothing in it; so the policy admits no write by any caller, and a copy's
// editors write it by their own permission rows (ADR 033 §1.10). A pointer to
// a card in any other realm is removed, and the published realm answers on its
// ACL alone. Either way the file is rewritten before the copy is swapped in,
// so the file a mounted published realm reads after the swap never names the
// source's pointer.
//
// A `realm.json` that doesn't parse is left alone, since a realm reads no
// policy from it either. Any other failure to read or rewrite it fails the
// publish.
async function rebaseRealmPolicyPointer(
  realmPath: string,
  {
    sourceRealmURL,
    publishedRealmURL,
    virtualNetwork,
  }: {
    sourceRealmURL: string;
    publishedRealmURL: string;
    virtualNetwork: VirtualNetwork;
  },
): Promise<void> {
  let realmJsonPath = join(realmPath, 'realm.json');
  if (!(await pathExists(realmJsonPath))) {
    return;
  }
  let realmConfigDoc: { data?: { attributes?: Record<string, unknown> } };
  try {
    realmConfigDoc = await readJson(realmJsonPath);
  } catch (e) {
    if (!(e instanceof SyntaxError)) {
      throw e;
    }
    return;
  }
  let attributes = realmConfigDoc?.data?.attributes;
  if (
    !attributes ||
    typeof attributes !== 'object' ||
    !('policy' in attributes)
  ) {
    return;
  }
  let card = realmPolicyCardNamed(attributes.policy, virtualNetwork);
  let copy = card
    ? sameResourceIn(
        new RealmPaths(new URL(sourceRealmURL)),
        new RealmPaths(new URL(publishedRealmURL)),
        new URL(card),
      )
    : undefined;
  if (copy) {
    attributes.policy = copy;
  } else {
    delete attributes.policy;
  }
  await writeJson(realmJsonPath, realmConfigDoc, { spaces: 2 });
}

// A deploy restarts this process. A realm last published before this moment
// was rendered by host and base code that may have changed since, so its
// republish renders every card again. A restart without a deploy costs one
// such full render too.
const PROCESS_STARTED_AT = Date.now() - process.uptime() * 1000;

async function readRealmConfig(realmPath: string): Promise<Buffer | undefined> {
  let realmJsonPath = join(realmPath, 'realm.json');
  return (await pathExists(realmJsonPath))
    ? await readFile(realmJsonPath)
    : undefined;
}

function sameRealmConfig(a: Buffer | undefined, b: Buffer | undefined) {
  return a === undefined || b === undefined ? a === b : a.equals(b);
}

// The copy keeps every file's mtime, so the index skips the files that did
// not change since the last publish. The publish then rewrites the copied
// realm.json (rebaseRealmPolicyPointer, ensureRealmIndexBoilerplateOptIn), and
// each write stamps it with the current time. Give it the source file's mtime
// back, so an unchanged realm.json also reads as unchanged.
async function restoreRealmConfigMtime(
  sourceRealmPath: string,
  publishedRealmPath: string,
): Promise<void> {
  let sourceRealmJsonPath = join(sourceRealmPath, 'realm.json');
  let publishedRealmJsonPath = join(publishedRealmPath, 'realm.json');
  if (
    !(await pathExists(sourceRealmJsonPath)) ||
    !(await pathExists(publishedRealmJsonPath))
  ) {
    return;
  }
  let { atime, mtime } = await stat(sourceRealmJsonPath);
  await utimes(publishedRealmJsonPath, atime, mtime);
}

// The index compares only this realm's own files, so nothing renders a
// published row again when a card or module it depends on in another realm
// changes (the catalog, or a different workspace). Base realm code ships with
// a deploy, which PROCESS_STARTED_AT covers, and so does the code outside any
// realm that rows depend on (host packages, icons, CDN modules).
async function dependsOnOtherRealms(
  dbAdapter: DBAdapter,
  virtualNetwork: VirtualNetwork,
  publishedRealmURL: string,
): Promise<boolean> {
  let deps = (
    (await query(dbAdapter, [
      `SELECT DISTINCT d.dep FROM boxel_index i, jsonb_array_elements_text(i.deps) AS d(dep)
         WHERE i.is_deleted IS NOT TRUE AND i.realm_url =`,
      param(publishedRealmURL),
      `AND NOT starts_with(d.dep,`,
      param(publishedRealmURL),
      `)`,
    ])) as { dep: string }[]
  ).map(({ dep }) => dep);
  if (deps.length === 0) {
    return false;
  }
  let otherRealms = (
    (await query(dbAdapter, [`SELECT url FROM realm_registry`])) as {
      url: string;
    }[]
  )
    .map(({ url }) => url)
    .filter((url) => url !== publishedRealmURL && url !== baseRealm.url);
  return deps.some((dep) => {
    // A prefix-form dependency (`@cardstack/catalog/…`) names its realm only
    // through the virtual network.
    let href = dep.startsWith('@')
      ? virtualNetwork.realmForReference(dep)
      : dep;
    return (
      href !== undefined && otherRealms.some((realm) => href.startsWith(realm))
    );
  });
}

// The index's mtime check reads only boxel_index.has_error, but a render
// error (a render timeout, a render that throws, a visit failure past the
// reconcile sweep's retry cap) lives on prerendered_html, and the row keeps it
// until its URL is invalidated again. Clear the mtime of every row whose
// effective error state is set, so the pass renders it again even though its
// file did not change.
async function invalidateErroredRows(
  dbAdapter: DBAdapter,
  publishedRealmURL: string,
): Promise<void> {
  await query(dbAdapter, [
    `UPDATE boxel_index AS i SET last_modified = NULL
       FROM prerendered_html AS ph
       WHERE ph.url = i.url AND ph.realm_url = i.realm_url AND ph.type = i.type
         AND ${effectiveHasError()} AND i.realm_url =`,
    param(publishedRealmURL),
  ]);
}

// The index keeps file mtimes in whole seconds. A file written in the second
// the previous publish copied it, and written again later in that same
// second, keeps its mtime in the index and reads as unchanged. Stamp each
// file modified at or after the second the previous publish started its copy
// with the current time, so the index renders it again. Such a file renders
// once more at the next republish, since its index row then holds the stamp
// and not the source mtime.
async function touchFilesModifiedSince(
  dir: string,
  since: number,
  now = new Date(),
): Promise<void> {
  for (let { name, kind } of await listDirectory(dir)) {
    let path = join(dir, name);
    if (kind === 'directory') {
      await touchFilesModifiedSince(path, since, now);
    } else if ((await stat(path)).mtimeMs >= since) {
      await utimes(path, now, now);
    }
  }
}

// How long after a publish a file's time still counts as the publish's own:
// the filesystem and the database, whose times are compared, keep separate
// clocks.
const PUBLISH_CLOCK_TOLERANCE_MS = 5000;

// Whether anything in a published copy changed after `publishedAt`, when its
// last publish wrote its registry row, which is after it put the copy's files
// in place. A publish leaves no file or directory with a later time, so one
// that has it was written by an editor. A directory's own time says that a
// file was added to it or deleted from it.
async function editedSincePublish(
  path: string,
  publishedAt: number,
): Promise<boolean> {
  let isLater = async (path: string) =>
    (await stat(path)).mtimeMs > publishedAt + PUBLISH_CLOCK_TOLERANCE_MS;
  if (await isLater(path)) {
    return true;
  }
  for (let { name, kind } of await listDirectory(path)) {
    let entry = join(path, name);
    if (
      kind === 'directory'
        ? await editedSincePublish(entry, publishedAt)
        : await isLater(entry)
    ) {
      return true;
    }
  }
  return false;
}

export interface PublishRealmInput {
  sourceRealmURL: string;
  // With one trailing slash, and on the override domain in override mode.
  publishedRealmURL: string;
  // The session room the source realm's session names: the caller's own
  // session's, or the one the user's account records.
  sessionRoom: string | undefined;
  // Refuse, with `PublishedRealmEditedError`, to replace a copy that was
  // edited after it was last published.
  refuseIfEdited: boolean;
}

export interface PublishedRealm {
  publishedRealmId: string;
  sourceRealmURL: string;
  publishedRealmURL: string;
  lastPublishedAt: unknown;
  publicReadable: boolean;
}

export function publishForbidden(caller: string): string {
  return `${caller} does not have enough permission to publish this realm`;
}

// The call names the source realm, whose administrators alone may publish it.
export const publishRealmDescriptor = {
  name: 'publishRealm',
  level: 'write',
  target: 'realm',
  posture: {
    callers: 'user',
    asAdministrator: true,
    messages: { forbidden: (caller) => publishForbidden(caller) },
  },
} as const satisfies ServerDescriptor<'user'>;

// The call names a source realm with a domain override, whose writers may
// publish it to that domain. Publishing is never the connector's.
export const publishRealmOverrideDescriptor = {
  name: 'publishRealmOverride',
  level: 'write',
  target: 'realm',
  posture: {
    callers: 'user',
    refusesConnector: true,
    messages: { forbidden: (caller) => publishForbidden(caller) },
  },
} as const satisfies ServerDescriptor<'user'>;

type Reads = Pick<
  RealmServerDeps,
  | 'dbAdapter'
  | 'definitionLookup'
  | 'matrixClient'
  | 'queue'
  | 'realmSecretSeed'
  | 'serverURL'
  | 'virtualNetwork'
  | 'reconciler'
  | 'realmsRootPath'
  | 'getMatrixRegistrationSecret'
  | 'domainsForPublishedRealms'
>;

export const publishRealm: ServerProcedure<
  PublishRealmInput,
  PublishedRealm,
  'user',
  Reads
> = defineProcedure(publishRealmDescriptor, async (input, clearance, deps) => {
  assertClearedSource(input, clearance, 'publishRealm');
  let refused = await refusePublishedPath(input, clearance, deps);
  return refused ?? (await publish(input, clearance, deps));
});

export const publishRealmOverride: ServerProcedure<
  PublishRealmInput,
  PublishedRealm,
  'user',
  Reads
> = defineProcedure(
  publishRealmOverrideDescriptor,
  async (input, clearance, deps) => {
    assertClearedSource(input, clearance, 'publishRealmOverride');
    let overrideHost = parseDomainHost(
      PUBLISHED_REALM_DOMAIN_OVERRIDES[input.sourceRealmURL] ?? '',
    );
    if (
      !overrideHost ||
      !isOnDomain(domainHostOf(new URL(input.publishedRealmURL)), overrideHost)
    ) {
      throw new Error(
        `publishRealmOverride was called for ${input.publishedRealmURL}, which is not on ${input.sourceRealmURL}'s override domain`,
      );
    }
    return await publish(input, clearance, deps);
  },
);

// Clear judged the source realm the call named; the input must name the same
// one.
function assertClearedSource(
  { sourceRealmURL }: PublishRealmInput,
  clearance: ServerClearance<UserRequester>,
  name: string,
): void {
  if (
    clearance.subject.kind !== 'realm' ||
    new URL(sourceRealmURL).href !== clearance.subject.realm
  ) {
    throw new Error(
      `${name} was called for ${sourceRealmURL}, not the realm it was cleared for`,
    );
  }
}

// Refuses a publish into the owner's own published space at a path other
// than the realm's name or its unlisted link. The override mode publishes to
// the operator's domain, so only the usual mode asks.
async function refusePublishedPath(
  { sourceRealmURL, publishedRealmURL }: PublishRealmInput,
  clearance: ServerClearance<UserRequester>,
  { dbAdapter, domainsForPublishedRealms }: Reads,
): Promise<Refusal | undefined> {
  let ownerUserId = clearance.requester.bearer;
  // Within the owner's own published space (`publishedSpaceHost`), a
  // subdirectory publish may target only the realm-name path (the "Your
  // Boxel Space" target) or the server-issued unlisted-link slug — never an
  // arbitrary, client-chosen path — so the unlisted link's unguessable
  // path can't be hand-picked through a direct API call. Publishes to any
  // other host (claimed custom domains, etc.) are left permissive.
  let spaceDomain = domainsForPublishedRealms?.boxelSpace;
  let publishedURLForPath = new URL(publishedRealmURL);
  let ownerSpaceHost = spaceDomain
    ? publishedSpaceHost(getMatrixUsername(ownerUserId), spaceDomain)
    : undefined;
  let isOwnerSpaceHost =
    !!ownerSpaceHost &&
    (publishedURLForPath.host === ownerSpaceHost ||
      publishedURLForPath.hostname === ownerSpaceHost);
  if (isOwnerSpaceHost) {
    let publishedPath = publishedURLForPath.pathname
      .split('/')
      .filter(Boolean)
      .join('/');
    let realmName = deriveRealmName(sourceRealmURL);
    let unlistedSlug = await getUnlistedSlug(dbAdapter, sourceRealmURL);
    if (publishedPath !== realmName && publishedPath !== unlistedSlug) {
      return invalidInput(
        clearance.requester,
        'publishedRealmURL path must be the realm name or the server-issued unlisted link',
      );
    }
  }
  return undefined;
}

async function publish(
  {
    sourceRealmURL,
    publishedRealmURL,
    sessionRoom: tokenSessionRoom,
    refuseIfEdited,
  }: PublishRealmInput,
  clearance: ServerClearance<UserRequester>,
  {
    dbAdapter,
    definitionLookup,
    matrixClient,
    queue,
    realmSecretSeed,
    serverURL,
    virtualNetwork,
    reconciler,
    realmsRootPath,
    getMatrixRegistrationSecret,
  }: Reads,
): Promise<PublishedRealm | Refusal> {
  let ownerUserId = clearance.requester.bearer;
  let permissionsForAllRealms = await fetchUserPermissions(dbAdapter, {
    userId: ownerUserId,
    includePublicRealms: true,
  });

  // Phase 3: /_publish-realm is a server-level endpoint and bypasses
  // serveFromRealm, so the source realm isn't lazy-mounted by request
  // routing. Mount it here on this instance — every downstream call
  // (the _info fetch below, sourceRealm.indexing()/flushUpdateEvents()/.dir
  // inside the write lock) needs it published into virtualNetwork.
  let sourceRealm = await reconciler.lookupOrMount(sourceRealmURL);
  if (!sourceRealm) {
    return invalidInput(
      clearance.requester,
      `Source realm ${sourceRealmURL} does not exist`,
    );
  }

  let sourceRealmSession = createJWT(
    {
      user: ownerUserId,
      realm: sourceRealmURL,
      permissions: permissionsForAllRealms[sourceRealmURL],
      sessionRoom: tokenSessionRoom,
      realmServerURL: serverURL,
    },
    '1h',
    realmSecretSeed,
  );

  let realmInfoResponse = await virtualNetwork.handle(
    new Request(`${sourceRealmURL}_info`, {
      method: 'QUERY',
      headers: {
        Accept: SupportedMimeType.RealmInfo,
        Authorization: sourceRealmSession,
      },
    }),
  );

  if (!realmInfoResponse || realmInfoResponse.status !== 200) {
    log.warn(
      `Failed to fetch realm info for realm ${sourceRealmURL}: ${realmInfoResponse?.status}`,
    );
    throw new Error(`Could not fetch info for realm ${sourceRealmURL}`);
  }

  let realmInfoJson = await realmInfoResponse.json();

  if (realmInfoJson.data.attributes.publishable !== true) {
    return unprocessable(
      clearance.requester,
      `Realm ${sourceRealmURL} is not publishable`,
    );
  }

  // Publishing copies index state from the source realm, so it waits for
  // the source's indexing to settle, a module's fan-out included. That
  // can run for many minutes, so the wait comes before the published
  // realm's write lock rather than under it, where it would hold every
  // other publish of this URL for as long. The lock waits again, which
  // costs nothing unless indexing started in between.
  await sourceRealm.indexing();

  // Acquire the per-realm write lock early — before the existing-realm
  // check, Matrix user registration, and permissions insert — so that
  // two concurrent publishes for the same publishedRealmURL cannot
  // race through those pre-lock steps (which would otherwise orphan a
  // Matrix user / permissions row when one of them fails on the
  // realm_registry upsert).
  //
  // Phase 3 PR 2: handler is stateless. After the FS swap + DB write +
  // NOTIFY realm_registry, the reconciler on every instance lazily
  // mounts the (re-)published realm on its first request. The
  // response is 202 Accepted with status:'pending'; the client polls
  // /<publishedRealmURL>/_readiness-check to learn when it's ready.
  let { lastPublishedAt, publishedRealmId, isNewRealm, renderEveryCard } =
    await dbAdapter.withWriteLock(publishedRealmURL, async () => {
      // Checked inside the write lock, which a takeover of the address takes to
      // delete the copy, so a publish that waited for one sees its host URL.
      if (await isServedAtHostURL(dbAdapter, new URL(publishedRealmURL))) {
        throw new PublishedRealmAtHostURLError(publishedRealmURL);
      }
      let existingRows = (await query(dbAdapter, [
        `SELECT disk_id, owner_username, source_url, last_published_at, updated_at FROM realm_registry WHERE kind = 'published' AND url =`,
        param(publishedRealmURL),
      ])) as {
        disk_id: string;
        owner_username: string;
        source_url: string;
        last_published_at: string | number | null;
        updated_at: string;
      }[];
      let isNewRealm = existingRows.length === 0;

      // Checked inside the write lock, which an edit of the copy takes too,
      // so no edit lands between the check and the swap below. It comes before
      // the check for a taken URL: a caller told the URL is taken may remove
      // the copy, and its edits with it.
      if (refuseIfEdited && !isNewRealm) {
        let copyPath = join(
          realmsRootPath,
          PUBLISHED_DIRECTORY_NAME,
          existingRows[0].disk_id,
        );
        if (
          (await pathExists(copyPath)) &&
          (await editedSincePublish(
            copyPath,
            new Date(existingRows[0].updated_at).getTime(),
          ))
        ) {
          throw new PublishedRealmEditedError(publishedRealmURL);
        }
      }

      // A published URL belongs to the realm it was first published
      // from. Republishing it from any other source realm would replace
      // someone else's site, e.g. when two usernames map to the same
      // Boxel Space host (see `publishedSpaceSubdomain`). Checked inside
      // the write lock so two first-time publishes of one URL cannot
      // both pass it.
      if (
        !isNewRealm &&
        ensureTrailingSlash(existingRows[0].source_url) !== sourceRealmURL
      ) {
        throw new PublishedRealmURLTakenError(publishedRealmURL);
      }

      let publishedRealmId: string;
      let realmUsername: string;

      if (isNewRealm) {
        publishedRealmId = uuidv4();
        realmUsername = `realm/${PUBLISHED_DIRECTORY_NAME}_${publishedRealmId}`;

        let { userId: newUserId } = await registerUser({
          matrixURL: matrixClient.matrixURL,
          displayname: realmUsername,
          username: realmUsername,
          password: await passwordFromSeed(realmUsername, realmSecretSeed),
          registrationSecret: await getMatrixRegistrationSecret(),
        });

        await insertPermissions(dbAdapter, new URL(publishedRealmURL), {
          [newUserId]: ['read', 'realm-owner'],
          [ownerUserId]: ['read', 'realm-owner'],
          '*': ['read'],
        });
      } else {
        publishedRealmId = existingRows[0].disk_id;
        realmUsername = `realm/${PUBLISHED_DIRECTORY_NAME}_${publishedRealmId}`;
      }

      // The source realm was lookupOrMounted at the top of the
      // handler. Use it for `.indexing()` / `.flushUpdateEvents()` /
      // `.dir`. Reading the Realm instance is allowed — the
      // stateless rule prohibits *mutating* realms[] / virtualNetwork.
      if (!sourceRealm?.dir) {
        throw new Error(
          `Could not determine filesystem path for source realm ${sourceRealmURL}`,
        );
      }
      // Publishing copies index state from the source realm, so any
      // indexing or update propagation that started since the wait above
      // settles first.
      await sourceRealm.indexing();
      await sourceRealm.flushUpdateEvents();
      let sourceRealmPath = sourceRealm.dir;
      let publishedDir = join(realmsRootPath, PUBLISHED_DIRECTORY_NAME);
      let publishedRealmPath = join(publishedDir, publishedRealmId);
      let previousRealmConfig = isNewRealm
        ? undefined
        : await readRealmConfig(publishedRealmPath);
      let previousPublishedAt = Number(existingRows[0]?.last_published_at ?? 0);

      // Copy source to a temporary directory first, then swap it into
      // place so that a failed copy doesn't destroy the existing
      // published realm (e.g. due to disk-full or permission errors).
      //
      // Phase 3 PR 2: no unmount-before-swap here. The currently-mounted
      // realm (if this is a republish) keeps serving from its existing
      // mount during the swap window; its NodeAdapter file watcher
      // picks up the post-swap files. We follow up with an
      // enqueueReindexRealmJob below to refresh the index.
      let tempCopyPath = `${publishedRealmPath}.tmp`;
      let backupPath = `${publishedRealmPath}.backup`;
      await remove(tempCopyPath);
      await remove(backupPath);
      // Recorded before the copy, so the next republish knows from which
      // second on a copied file's mtime is ambiguous (see
      // touchFilesModifiedSince).
      let publishStartedAt = Date.now();
      await copyDirectory(sourceRealmPath, tempCopyPath);
      if (!isNewRealm) {
        await touchFilesModifiedSince(
          tempCopyPath,
          Math.floor(previousPublishedAt / 1000) * 1000,
        );
      }
      try {
        await rebaseRealmPolicyPointer(tempCopyPath, {
          sourceRealmURL,
          publishedRealmURL,
          virtualNetwork,
        });
        if (await pathExists(publishedRealmPath)) {
          await move(publishedRealmPath, backupPath);
        }
        await move(tempCopyPath, publishedRealmPath);
        await remove(backupPath);
      } catch (swapError) {
        // Restore the old published realm if the swap failed
        if (
          !(await pathExists(publishedRealmPath)) &&
          (await pathExists(backupPath))
        ) {
          await move(backupPath, publishedRealmPath);
        }
        await remove(tempCopyPath);
        throw swapError;
      }

      // A mounted realm memoizes the policy pointer it read from
      // `realm.json`. The memo still holds whatever the file this swap
      // replaced named, which may be a pointer no publish writes, and a
      // write resolved against it would wait out this lock and then
      // commit. Drop it while the lock still excludes every writer in the
      // realm, so the realm reads the pointer the swap put in place.
      reconciler.mounted.get(publishedRealmURL)?.invalidateCachedRealmInfo();

      // CS-10053: publishable lives in realm_metadata now. Mark the
      // published realm not-publishable via UPSERT after the swap
      // succeeds so a failed swap doesn't leave a metadata row
      // pointing at a rolled-back URL.
      await query(dbAdapter, [
        `INSERT INTO realm_metadata (url, publishable) VALUES (`,
        param(publishedRealmURL),
        `,`,
        param(false),
        `) ON CONFLICT (url) DO UPDATE SET publishable = false, updated_at = now()`,
      ]);

      // For published realms whose homepage is the default
      // CardsGrid, opt them in to keeping the full prerendered
      // isolated HTML on the realm index card. Anonymous visitors
      // of the published homepage hit the SSR injection path
      // (server.ts → retrieveIsolatedHTML → injectIsolatedHTML);
      // without the opt-in the host returns a boilerplate
      // placeholder for that card and the SSR shell would inject
      // an empty grid. Unpublished realms with the same CardsGrid
      // index never need this; only the published snapshot does.
      // The flag is written to the published realm's RealmConfig
      // card (/realm.json) on disk before the reindex below picks
      // it up.
      await ensureRealmIndexBoilerplateOptIn(publishedRealmPath);
      await restoreRealmConfigMtime(sourceRealmPath, publishedRealmPath);

      // A republish renders again only the files that changed since the
      // last publish, and the files that depend on them. The published
      // URL is the same as last time, so the rows of unchanged cards
      // already hold it. Render every card when that is not enough: a
      // new realm has no rows; realm.json feeds realm info (og:title and
      // more) into cards that do not depend on it in the index; code
      // deployed since the last publish can render the same files
      // differently; and rows that read from another realm can be out of
      // date however this realm's files changed.
      //
      // Query results are not dependencies, so a card that lists other
      // cards through a query does not render again when only the
      // matching cards change. A full render does not make those results
      // current either: its queries run against the committed index,
      // which does not yet hold the rows the pass writes. In the same
      // way, a card that renders `realmInfo.lastPublishedAt` keeps the
      // time of the publish that last rendered it; no base template
      // shows it for a published realm, and rendering every card on
      // every publish to keep it current is the cost this skip avoids.
      let renderEveryCard =
        isNewRealm ||
        previousPublishedAt < PROCESS_STARTED_AT ||
        !sameRealmConfig(
          previousRealmConfig,
          await readRealmConfig(publishedRealmPath),
        ) ||
        (await dependsOnOtherRealms(
          dbAdapter,
          virtualNetwork,
          publishedRealmURL,
        ));

      // Clear stale modules cache for the published realm (including
      // error entries from a previous publish) before the reindex's
      // prerender fan-out, so its HTTP module fetches don't hit
      // cached pre-swap state on this replica or its peers.
      // `clearRealmDefinitions` bundles the DB DELETE + in-flight prerender
      // drop + per-realm generation bump + cross-instance NOTIFY on
      // `module_cache_invalidated` — the modules-cache analog of
      // `clearLocalSourceCachesAndBroadcast()` below. Without those extra
      // steps (which a raw `DELETE FROM modules` would miss), an
      // in-flight prerender that started before the DELETE could
      // re-insert a stale row at persist time, and peer replicas
      // would keep their cached rows + generation counters until
      // their own next invalidation arrived.
      await definitionLookup.clearRealmDefinitions(publishedRealmURL);
      await removeTranspiledModulesOfMissingFiles({
        dbAdapter,
        realmURL: publishedRealmURL,
        realmPath: publishedRealmPath,
      });

      let lastPublishedAt = publishStartedAt.toString();
      try {
        await upsertPublishedRealmInRegistry(dbAdapter, {
          publishedRealmURL,
          publishedRealmId,
          ownerUsername: realmUsername,
          sourceRealmURL,
          lastPublishedAt: Number(lastPublishedAt),
        });
      } catch (dbError: any) {
        // Phase 3 PR 2 rollback simplification: no in-memory
        // realms[]/virtualNetwork state to unwind. Just remove the
        // FS swap that we just put in place.
        await remove(publishedRealmPath);
        throw dbError;
      }

      // CS-11043. For a republish, the realm is already mounted on
      // this realm-server with its #sourceCache holding the
      // pre-swap bytes. The reindex enqueued just below fans out
      // module fetches through HTTP to this same realm-server, and
      // without an explicit invalidation those fetches would hit
      // the cached old bytes — producing a fresh reindex against
      // STALE source, which then gets written to
      // prerendered_html.isolated_html and served forever. Neither the
      // Cache-Control: no-store header nor the DB modules DELETE
      // above reach into the realm-server's per-Realm byte cache.
      // The Phase-3-PR-2 comment above relies on the NodeAdapter
      // file watcher to invalidate via change events, but that's
      // an async race against the immediately-enqueued reindex.
      // Force the invalidation synchronously here.
      //
      // Use the non-mounting `mounted` map rather than lookupOrMount:
      // for a new publish the realm isn't mounted here yet and there's
      // nothing cached to clear — and mounting it would await a
      // from-scratch index inside the request, which this handler must
      // not block on. It lazy-mounts fresh on its first request instead.
      let mountedRealmForCacheClear = reconciler.mounted.get(publishedRealmURL);
      if (mountedRealmForCacheClear) {
        // Sync local clear + cross-replica NOTIFY in one call. The
        // local clear is what this replica's reindex fan-out needs;
        // the broadcast (CS-11156) covers peers that still have the
        // realm mounted with pre-swap bytes.
        await mountedRealmForCacheClear.clearLocalSourceCachesAndBroadcast();
      } else {
        // Not mounted here, but a peer may have it mounted. The same
        // broadcast drops the peer's pre-swap bytes and the realm info
        // (policy pointer included) it memoized from the replaced
        // `realm.json`.
        await notifyAllFileChanges(dbAdapter, publishedRealmURL);
      }

      // Durability enqueue: guarantees the swapped files get indexed
      // even if no client ever polls this published realm. The index is
      // not awaited here — the handler returns 202 (pending) and the
      // client polls _readiness-check. For a realm not mounted on this
      // instance, its first request (typically the readiness poll)
      // lazy-mounts it and start()'s from-scratch pass coalesces with
      // this job. For a republish already mounted here, the post-lock
      // fullIndex below tracks completion for readiness. clearLastModified
      // forces every row to re-render even where its mtime did not
      // change.
      if (!renderEveryCard) {
        await invalidateErroredRows(dbAdapter, publishedRealmURL);
      }
      await enqueueReindexRealmJob(
        publishedRealmURL,
        realmUsername,
        queue,
        dbAdapter,
        userInitiatedPriority,
        // This publish is blocked on the published realm's HTML (readiness
        // gates on it), so the prerender-html job this pass spawns runs
        // co-equal with indexing rather than one tier below.
        { clearLastModified: renderEveryCard, awaitedByPublish: true },
      );

      return {
        lastPublishedAt,
        publishedRealmId,
        isNewRealm,
        renderEveryCard,
      };
    });

  // Mount the published realm on this instance so it is served as soon as
  // the 202 returns, but do NOT await its index/prerender — that runs in
  // the background and clients poll <publishedRealmURL>_readiness-check.
  // ensureMounted publishes the realm into virtualNetwork synchronously, so
  // a request arriving right after this 202 (the readiness poll, or a
  // visitor) resolves to the realm rather than 404ing; awaiting the full
  // index + prerender (pool-bound) instead would hold the HTTP request open
  // for the entire indexing duration. Sibling instances pick the realm up
  // via the realm_registry NOTIFY and lazy-mount on their first request.
  if (isNewRealm) {
    // Brand-new publish: no prior index. lookupOrMount's start() runs a
    // from-scratch index (isNewIndex), and #startedUp resolves only after
    // it completes — readinessCheck awaits #startedUp, so a single pass
    // gates readiness. Don't await it here (that would block the response
    // on the full index); the durability enqueue above coalesces with it.
    void reconciler.lookupOrMount(publishedRealmURL).catch((err: unknown) => {
      log.error(
        `background mount failed for ${publishedRealmURL}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    });
  } else {
    // Republish: the realm already has index rows, so start() does NOT
    // re-index them and #startedUp resolves without reflecting the swapped
    // files — readinessCheck must instead wait on indexing(). Register a
    // tracked reindex SYNCHRONOUSLY (before the 202) so
    // indexing() reflects it and readiness can't report ready before the
    // reindex lands. Get the mounted realm, or mount it first when this
    // instance is cold (e.g. after a restart, or the publish landed on an
    // instance that never mounted this realm) — that mount is fast because
    // start() skips indexing for an existing index. fullIndex invalidates
    // the cached RealmInfo before the pass, so og:title re-bakes from the
    // swapped realm.json (parseRealmInfo's disk overlay) in a single pass.
    // The reindex job coalesces with the durability enqueue above.
    let publishedRealm =
      reconciler.mounted.get(publishedRealmURL) ??
      (await reconciler.lookupOrMount(publishedRealmURL));
    if (publishedRealm) {
      void publishedRealm
        .fullIndex(userInitiatedPriority, {
          clearLastModified: renderEveryCard,
          // Republish is awaiting this HTML for readiness, so its render
          // runs co-equal with indexing (see prerenderHtmlPriority).
          awaitedByPublish: true,
        })
        .catch((err: unknown) => {
          log.error(
            `background publish reindex failed for ${publishedRealmURL}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        });
    }
  }

  // The source realm's `RealmInfo.lastPublishedAt` map is built
  // from `realm_registry` rows joined on `source_url = sourceRealmURL`,
  // so publishing this derivative just changed it. Without
  // invalidating the cache, the source's `getRealmInfo()` keeps
  // returning the pre-publish snapshot — and the card+json ETag,
  // which folds a hash of that snapshot in, would still match a
  // stale `If-None-Match` and serve a 304 with the old
  // `meta.realmInfo.lastPublishedAt`. (CS-11010)
  sourceRealm.invalidateCachedRealmInfo();

  let publishedPermissions = await fetchRealmPermissions(
    dbAdapter,
    new URL(publishedRealmURL),
  );
  return {
    publishedRealmId,
    sourceRealmURL,
    publishedRealmURL,
    lastPublishedAt,
    publicReadable: !!publishedPermissions['*']?.includes('read'),
  };
}
