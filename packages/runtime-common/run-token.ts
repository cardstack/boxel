/**
 * The run token: the session an automation run's calls carry (ADR 026 §1.2).
 * The realm server mints one per run attempt, for the run's identity, and it
 * names the run and the attempt that owns it. It admits read and write in the
 * automation's realm (the token's `realm`), read in the realms its cards'
 * modules load from (`run.readRealms`: the base and catalog realms), read in
 * the other realms its automation's card names (`run.grantedRealms`, ADR 026
 * §1.6), write in those of them the card gives `write` (`run.writeRealms`),
 * and nothing else. Its expiry is the run's time limit, and it carries the run's
 * `writes` cap (`run.writesCap`), the most files the run may write.
 *
 * It is signed under its own key (`runTokenSecret`) rather than the bare
 * realm seed, so every verifier of ordinary sessions refuses it on its
 * signature. A realm accepts it only through `Realm.handleAutomation`, which
 * checks it against the run's row on every call, and a realm-server route
 * accepts it only where the route asks for it by name.
 *
 * Deliberately a leaf module with no imports, so the realm and the realm
 * server can share it without pulling in the runtime-common barrel.
 */

export const RUN_TOKEN_SCOPE = 'automation-run';

export interface RunTokenClaim {
  // The run's `automation_runs` id.
  id: string;
  // The queue attempt the token was minted for: the run row's `attempt` when
  // the attempt started. A call is refused once another attempt owns the run.
  attempt: number;
  // The URLs of the realms the run may read besides its own: the realms its
  // cards' modules load from.
  readRealms: string[];
  // The realms the automation's card names for its runs to read (ADR 026
  // §1.6). A call there is admitted only while the run's identity is a
  // direct writer of that realm. A token without it names none.
  grantedRealms?: string[];
  // Those of `grantedRealms` the card gives `write` (ADR 026 §1.6): the run's
  // writes there are staged in its overlay and commit as that realm's batch.
  // A token without it lets the run write none of them.
  writeRealms?: string[];
  // The most files the run may write, in every realm together: the
  // automation's `writes` cap.
  writesCap: number;
  // Set on the apply token, which finishes a commit decided for every realm
  // together (ADR 026 §1.6): it admits only `/_run-commit`, for a realm of that
  // commit whose batch hasn't landed, whether or not the run is still
  // running, and expires on its own clock rather than the run's time limit.
  applyOnly?: true;
  // Set on the token the worker commits a run's writes with (ADR 025 §1.4),
  // minted with the run token and at the same time, so a revocation of the
  // identity's sessions refuses both. It admits only `/_run-commit` and
  // `/_run-commit-check`, under every check a run token's call takes. The
  // run's tab never holds it, and those routes refuse the token the tab
  // holds, so page code in the tab holds no token that commits the run's
  // writes. (`/_run-commit` also admits the apply token, `applyOnly`, which
  // the worker mints for a decided commit and the tab never holds either.)
  commit?: true;
}

// What a verified run token says, in the shape a realm-server route or a
// realm acts on.
export interface RunTokenContext {
  runId: string;
  attempt: number;
  // The Matrix user id of the run's identity, whom every call acts as.
  actsAs: string;
  // The URL of the automation's realm.
  realm: string;
  readRealms: string[];
  grantedRealms: string[];
  writeRealms: string[];
  writesCap: number;
  applyOnly: boolean;
  commit: boolean;
  iat: number;
  exp: number;
}

/**
 * The signing key for this family: the realm secret seed under a
 * family-specific suffix, never the bare seed.
 */
export function runTokenSecret(realmSecretSeed: string): string {
  return `${realmSecretSeed}:${RUN_TOKEN_SCOPE}`;
}

/**
 * Whether a token presents itself as a run token, read from its payload
 * without verifying it. It decides only which key to verify the token
 * against and which entry point handles the request; a token that lies about
 * it fails that verification.
 */
export function presentsAsRunToken(token: string): boolean {
  let payload = token.split('.')[1];
  if (!payload) {
    return false;
  }
  try {
    let claims = JSON.parse(
      atob(payload.replace(/-/g, '+').replace(/_/g, '/')),
    ) as unknown;
    return typeof claims === 'object' && claims !== null && 'run' in claims;
  } catch {
    return false;
  }
}

/**
 * The run token a request's `Authorization` header carries, with or without
 * its `Bearer` prefix, as the realm reads any other session; otherwise
 * undefined. The host's fetch sends a realm's session bare, so a run token
 * in a prerender tab reaches the realm that way.
 */
export function runTokenOf(authorization: string | null): string | undefined {
  if (!authorization) {
    return undefined;
  }
  let token = authorization.startsWith('Bearer ')
    ? authorization.slice('Bearer '.length)
    : authorization;
  return presentsAsRunToken(token) ? token : undefined;
}

/**
 * Whether a request's `Authorization` header carries a run token.
 */
export function carriesRunToken(authorization: string | null): boolean {
  return runTokenOf(authorization) !== undefined;
}

/**
 * The context of a verified run token when its claims are well formed;
 * otherwise undefined. The signature and expiry are the verifier's to check
 * before this, and the run's row is the caller's to check after.
 */
export function runTokenContext(claims: {
  user?: unknown;
  realm?: unknown;
  run?: unknown;
  iat?: unknown;
  exp?: unknown;
}): RunTokenContext | undefined {
  let { user, realm, run, iat, exp } = claims;
  if (
    typeof user !== 'string' ||
    !user ||
    typeof realm !== 'string' ||
    !realm ||
    typeof iat !== 'number' ||
    typeof exp !== 'number' ||
    typeof run !== 'object' ||
    run === null
  ) {
    return undefined;
  }
  let {
    id,
    attempt,
    readRealms,
    grantedRealms,
    writeRealms,
    writesCap,
    applyOnly,
    commit,
  } = run as Record<string, unknown>;
  grantedRealms ??= [];
  writeRealms ??= [];
  if (
    typeof id !== 'string' ||
    !id ||
    typeof attempt !== 'number' ||
    !Number.isSafeInteger(attempt) ||
    !Array.isArray(readRealms) ||
    !readRealms.every((r) => typeof r === 'string' && r) ||
    !Array.isArray(grantedRealms) ||
    !grantedRealms.every((r) => typeof r === 'string' && r) ||
    !Array.isArray(writeRealms) ||
    !writeRealms.every(
      (r) => typeof r === 'string' && (grantedRealms as unknown[]).includes(r),
    ) ||
    typeof writesCap !== 'number' ||
    !Number.isSafeInteger(writesCap) ||
    writesCap < 0
  ) {
    return undefined;
  }
  return {
    runId: id,
    attempt,
    actsAs: user,
    realm,
    readRealms: readRealms as string[],
    grantedRealms: grantedRealms as string[],
    writeRealms: writeRealms as string[],
    writesCap,
    applyOnly: applyOnly === true,
    commit: commit === true,
    iat,
    exp,
  };
}
