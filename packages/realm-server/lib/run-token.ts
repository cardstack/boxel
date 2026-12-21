import jwt from 'jsonwebtoken';
import type { AutomationRun, MintRunToken } from '@cardstack/runtime-common';
import {
  runTokenContext,
  runTokenSecret,
  type RunTokenContext,
} from '@cardstack/runtime-common/run-token';
import { assertNoSecureSessionClaim } from '../utils/jwt.ts';

// Minting and verifying the run token (ADR 026 §1.2): the session an
// automation run's calls carry. See `runtime-common/run-token.ts` for what it
// admits.
//
// A token is minted for one attempt of a running run, for the run's identity
// (`acts_as`), and expires at the run's deadline: its first start
// (`started_at`, which a retry keeps) plus its time limit. So a retry's token
// expires when the run's first attempt's would have, and a retry can't extend
// the run. A realm accepts it only
// through `Realm.handleAutomation`, which checks the run's row on every call.
// A realm-server route that serves run tokens verifies one with
// `verifyRunToken` at its Identify (`runTokenMiddleware`), and the realm
// server's Clear admits the run (`realm-procedures/clear.ts`): it checks the
// run's row with `automationRunForCall`, since the signature says only that
// the realm server minted it, not that the run is still going, and checks
// `runActsAsDirectWriter`, as `Realm.handleAutomation` does on each call.

export interface MintRunTokenOptions {
  realmSecretSeed: string;
  // The run, as the attempt that owns it read it when it started: running,
  // with its `attempt` set.
  run: AutomationRun;
  // The URL the automation's realm is served at, which the run's `realm`
  // resolves to.
  realmURL: string;
  // The URLs of the base and catalog realms, which the token lets every run
  // read.
  readRealms: string[];
  // The realms the automation's card names for its runs to read, which the
  // token lets the run read while its identity is a direct writer of each
  // (ADR 026 §1.6).
  grantedRealms?: string[];
  // Those of `grantedRealms` the card gives `write`, which the token lets the
  // run write, staged in its overlay (ADR 026 §1.6).
  writeRealms?: string[];
  // The automation's `writes` cap, which the run's staged writes are held to.
  writesCap: number;
  realmServerURL: string;
  // The run's time limit: the token expires this many seconds after the
  // run's current pass started, which for a run that never waited on a batch
  // is when it first started (ADR 030 §1.2).
  timeLimitSeconds: number;
  // Mints the token the worker commits the run's writes with, which admits
  // only the commit routes, instead of the token the run's tab carries (see
  // `RunTokenClaim.commit`).
  commit?: boolean;
  // The current time, in milliseconds since the epoch.
  now?: number;
}

export function mintRunToken({
  realmSecretSeed,
  run,
  realmURL,
  readRealms,
  grantedRealms = [],
  writeRealms = [],
  writesCap,
  realmServerURL,
  timeLimitSeconds,
  commit = false,
  now = Date.now(),
}: MintRunTokenOptions): string {
  if (run.state !== 'running' || run.attempt === null || !run.startedAt) {
    throw new Error(
      `a run token is minted only for a running run's attempt; run ${run.id} is ${run.state}`,
    );
  }
  if (!Number.isFinite(timeLimitSeconds) || timeLimitSeconds <= 0) {
    throw new Error(
      `a run token needs a positive time limit, not ${timeLimitSeconds}`,
    );
  }
  let deadlineMs =
    Date.parse(run.passStartedAt ?? run.startedAt) + timeLimitSeconds * 1000;
  if (deadlineMs <= now) {
    throw new Error(
      `run ${run.id}'s time limit passed at ${new Date(deadlineMs).toISOString()}, so no token is minted for it`,
    );
  }
  let claims = {
    user: run.actsAs,
    realm: realmURL,
    // A run token carries no permissions: every call's permissions are the
    // run's identity's, read fresh where the call is checked.
    permissions: [],
    sessionRoom: undefined,
    realmServerURL,
    run: {
      id: run.id,
      attempt: run.attempt,
      readRealms,
      grantedRealms,
      writeRealms,
      writesCap,
      ...(commit ? { commit: true } : {}),
    },
    // The deadline itself, not a lifetime counted from the signing clock.
    iat: Math.floor(now / 1000),
    exp: Math.floor(deadlineMs / 1000),
  };
  assertNoSecureSessionClaim(claims);
  return jwt.sign(claims, runTokenSecret(realmSecretSeed));
}

// How long a token that finishes a decided commit lasts. It needs only as
// long as the realms take to write the run's batches.
export const RUN_COMMIT_APPLY_TOKEN_SECONDS = 10 * 60;

export interface MintRunCommitApplyTokenOptions {
  realmSecretSeed: string;
  // The run whose decided commit is finished. Its `actsAs` and `realm` are
  // the token's user and realm.
  run: AutomationRun;
  // The URL the automation's realm is served at.
  realmURL: string;
  // The attempt whose overlay holds the commit's files.
  attempt: number;
  // The other realms of the commit, which the token lets the run write.
  writeRealms: string[];
  realmServerURL: string;
  now?: number;
}

// Mints the token that finishes a run's commit decided for every realm
// together (ADR 026 §1.6). It admits only `/_run-commit` in the realms of
// that commit whose batch hasn't landed, as the run's identity, and lasts
// `RUN_COMMIT_APPLY_TOKEN_SECONDS` from now rather than to the run's time
// limit: once decided, the commit is written however long that takes.
export function mintRunCommitApplyToken({
  realmSecretSeed,
  run,
  realmURL,
  attempt,
  writeRealms,
  realmServerURL,
  now = Date.now(),
}: MintRunCommitApplyTokenOptions): string {
  let claims = {
    user: run.actsAs,
    realm: realmURL,
    permissions: [],
    sessionRoom: undefined,
    realmServerURL,
    run: {
      id: run.id,
      attempt,
      readRealms: [],
      grantedRealms: writeRealms,
      writeRealms,
      // The decision already held the run's files to its `writes` cap.
      writesCap: Number.MAX_SAFE_INTEGER,
      applyOnly: true,
    },
    iat: Math.floor(now / 1000),
    exp: Math.floor(now / 1000) + RUN_COMMIT_APPLY_TOKEN_SECONDS,
  };
  assertNoSecureSessionClaim(claims);
  return jwt.sign(claims, runTokenSecret(realmSecretSeed));
}

// What a run token says, when it verifies under the run-token key, within
// its expiry, and is well formed; otherwise undefined. The signature says only
// that the realm server minted it, so the run's row is checked with
// `automationRunForCall` before anything acts on it (Clear does, for a
// realm-server route). The apply token, which only
// finishes a decided commit (`applyOnly`), and the worker's commit token
// (`commit`), verify as nothing here: each reaches only a realm's commit routes, which
// admit it on their own.
export function verifyRunToken(
  token: string,
  realmSecretSeed: string,
): RunTokenContext | undefined {
  let claims: jwt.JwtPayload | string;
  try {
    claims = jwt.verify(token, runTokenSecret(realmSecretSeed));
  } catch {
    return undefined;
  }
  if (typeof claims !== 'object') {
    return undefined;
  }
  let context = runTokenContext(claims);
  return context?.applyOnly || context?.commit ? undefined : context;
}

// The worker's `MintRunToken`: `mintRunToken` under the process's secret seed.
// A worker serves many realm servers' realms, so each token names the origin
// its realm is served from as its realm server.
export function buildMintRunToken(realmSecretSeed: string): MintRunToken {
  return ({
    run,
    realmURL,
    readRealms,
    grantedRealms,
    writeRealms,
    writesCap,
    timeLimitSeconds,
    applyOnly,
    commit,
    now,
  }) =>
    applyOnly
      ? mintRunCommitApplyToken({
          realmSecretSeed,
          run,
          realmURL,
          attempt: applyOnly.attempt,
          writeRealms: writeRealms ?? [],
          realmServerURL: `${new URL(realmURL).origin}/`,
        })
      : mintRunToken({
          realmSecretSeed,
          run,
          realmURL,
          readRealms,
          grantedRealms,
          writeRealms,
          writesCap,
          timeLimitSeconds,
          commit,
          now,
          realmServerURL: `${new URL(realmURL).origin}/`,
        });
}
