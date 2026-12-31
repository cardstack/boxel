/**
 * The render session: what a render tab holds when a realm renders its own
 * cards and modules, whose output is kept and served to others (indexing, the
 * HTML render, a module's definition render, skill validation). The tab runs
 * whatever code the realm holds, and anyone who may write the realm, an OAuth
 * app with `boxel:write` among them, can put code there. So what the tab holds
 * is no stronger than a render needs:
 *
 * - It reads, and nothing else. A realm refuses it for anything that needs
 *   more than read, whatever the user it reads as may do, and never lets it
 *   assume another user. Its `permissions` claim is only what the host reads
 *   to decide what it shows, and no verifier reads it.
 * - It is signed under its own key (`renderSessionSecret`), so every verifier
 *   of ordinary sessions refuses it on its signature: it can't be exchanged
 *   for a session at `/_realm-auth` or any other realm-server route that acts
 *   as its user. It is accepted only where a verifier asks for it by name: a
 *   realm's reads, and the federated read endpoints.
 * - It expires in hours at most, not a day later. A job that renders many
 *   files renews its sessions as it runs (`renewedRenderSessions`).
 *
 * Its scope is the owner's read set: every realm the user it reads as may read
 * when the session is used, which is what a render may link to. The claim
 * names the scope rather than listing the realms, so a session's size does not
 * grow with the read set.
 *
 * Deliberately a leaf module that imports only types, so the realm, the realm
 * server and the host can share it without pulling in the runtime-common barrel.
 */

import type { Prerenderer, RenderVisitResponse } from './index.ts';

export const RENDER_SESSION_SCOPE = 'render-session';

export interface RenderSessionClaim {
  // `owner-read-set`: any realm the user the session reads as may read.
  scope: RenderSessionScope;
}

export type RenderSessionScope = 'owner-read-set';

/**
 * The signing key for this family: the realm secret seed under a
 * family-specific suffix, never the bare seed.
 */
export function renderSessionSecret(realmSecretSeed: string): string {
  return `${realmSecretSeed}:${RENDER_SESSION_SCOPE}`;
}

/**
 * How long a job renders with one set of render sessions before it mints the
 * next. Every session lasts at least 15 minutes (`renderSessionLifetimeSeconds`
 * in realm-server's prerender/auth.ts), so each visit starts with one that is
 * good for 10 more.
 */
export const RENDER_SESSION_RENEWAL_MS = 5 * 60 * 1000;

/**
 * The render sessions of a job that visits many files, and the prerenderer it
 * visits them with. `auth` is asked at each visit, and mints again once the
 * sessions reach `RENDER_SESSION_RENEWAL_MS` or a visit made through
 * `prerenderer` was refused because they were over.
 *
 * A job runs for as long as it makes progress, so sessions minted once at its
 * start can expire while it is still rendering, and every render after that is
 * refused. They can also end before they expire, when the user they read as has
 * their sessions revoked, which a job learns only from the refusal.
 *
 * `onRefused` is called each time a refusal ends a set of sessions early, so
 * the job can log it: a job whose every new set is refused mints at each visit,
 * and otherwise shows only refused renders.
 */
export function renewedRenderSessions(
  mint: () => string,
  prerenderer: Prerenderer,
  onRefused: () => void,
): { auth: () => string; prerenderer: Prerenderer } {
  let current: { sessions: string; mintedAt: number } | undefined;
  return {
    auth() {
      let now = Date.now();
      if (!current || now - current.mintedAt >= RENDER_SESSION_RENEWAL_MS) {
        current = { sessions: mint(), mintedAt: now };
      }
      return current.sessions;
    },
    prerenderer: {
      prerenderModule: (args) => prerenderer.prerenderModule(args),
      async prerenderVisit(args) {
        let response = await prerenderer.prerenderVisit(args);
        // A visit that started on an earlier set says nothing about this one.
        if (sessionWasOver(response) && current?.sessions === args.auth) {
          current = undefined;
          onRefused();
        }
        return response;
      },
      runCommand: (args) => prerenderer.runCommand(args),
      ...(prerenderer.releaseBatch
        ? { releaseBatch: (args) => prerenderer.releaseBatch!(args) }
        : {}),
      ...(prerenderer.prerenderCapture
        ? { prerenderCapture: (args) => prerenderer.prerenderCapture!(args) }
        : {}),
      ...(prerenderer.prerenderDefinitionIcon
        ? {
            prerenderDefinitionIcon: (args) =>
              prerenderer.prerenderDefinitionIcon!(args),
          }
        : {}),
    },
  };
}

// Whether any part of a visit was refused because its session had expired or
// been revoked.
function sessionWasOver({
  card,
  fileExtract,
  fileRender,
  pageUnusableError,
}: RenderVisitResponse): boolean {
  return [
    card?.error,
    fileExtract?.error,
    fileRender?.error,
    pageUnusableError,
  ].some((failure) => failure?.error.sessionExpired === true);
}

/**
 * Whether a token presents itself as a render session, read from its payload
 * without verifying it. It decides only which key to verify the token
 * against; a token that lies about it fails that verification.
 */
export function presentsAsRenderSession(token: string): boolean {
  let payload = token.split('.')[1];
  if (!payload) {
    return false;
  }
  try {
    let claims = JSON.parse(
      atob(payload.replace(/-/g, '+').replace(/_/g, '/')),
    ) as unknown;
    return (
      typeof claims === 'object' && claims !== null && 'renderSession' in claims
    );
  } catch {
    return false;
  }
}

/**
 * The claim of a verified render session when it is well formed; otherwise
 * undefined. The signature and expiry are the verifier's to check before
 * this, and the read permission of the user it reads as after.
 */
export function acceptedRenderSessionClaim(claims: {
  renderSession?: unknown;
}): RenderSessionClaim | undefined {
  let { renderSession } = claims;
  if (typeof renderSession !== 'object' || renderSession === null) {
    return undefined;
  }
  let { scope } = renderSession as Record<string, unknown>;
  return scope === 'owner-read-set' ? { scope } : undefined;
}

/**
 * Whether verified claims carry `realmAuthority` on a session that may not
 * carry it. Only a render session and a diagnostic session carry realm
 * authority, and each is signed under its own key. A session signed under the
 * bare seed that carries it is refused as an invalid token, so no ordinary
 * session acts as the realm itself.
 */
export function carriesRealmAuthorityOutOfPlace(claims: {
  realmAuthority?: unknown;
  renderSession?: unknown;
  diagnostic?: unknown;
}): boolean {
  return (
    Boolean(claims.realmAuthority) &&
    !claims.renderSession &&
    !claims.diagnostic
  );
}
