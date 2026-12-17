import { createHash, randomBytes } from 'crypto';
import {
  counterKey,
  DBRateLimitStore,
  isRateLimitUnavailable,
  type DBAdapter,
  type RateLimitStore,
} from '@cardstack/runtime-common';
import type { RealmServerTokenClaim } from '../utils/jwt.ts';
import {
  bindAppDevice,
  isSecureSession,
  SecureSessionError,
} from './secure-session.ts';

// Hand-off tokens: the single-use credential an account switch signs the app
// in with (ADR 061). The secure origin mints one under the window's secure
// session and hands it to the app in a page load's URL fragment (ADR 005 §1.7,
// ADR 060 §1.1). The app logs in to Matrix with the `ai.boxel.login.handoff`
// type, and the homeserver's `boxel_handoff` module redeems the token here.
//
// Only a token's hash is stored. A token lasts `HANDOFF_TOKEN_TTL_MS`, signs
// in once, and only while the secure session it was minted under is live.

export const HANDOFF_TOKEN_TTL_MS = 2 * 60 * 1000;
// About how many tokens a user may mint a minute (ADR 061 §1.1).
export const HANDOFF_TOKENS_PER_MINUTE = 20;

const MINT_LIMIT = {
  burst: HANDOFF_TOKENS_PER_MINUTE,
  refillPerMinute: HANDOFF_TOKENS_PER_MINUTE,
};

// One store per database, so its sweep counter spans every mint.
const stores = new WeakMap<DBAdapter, RateLimitStore>();
function storeOf(dbAdapter: DBAdapter): RateLimitStore {
  let store = stores.get(dbAdapter);
  if (!store) {
    store = new DBRateLimitStore(dbAdapter);
    stores.set(dbAdapter, store);
  }
  return store;
}

const UNENDED_SESSION = `(s.expires_at > NOW() OR s.app_device_id IS NOT NULL)`;

export interface HandoffToken {
  handoffToken: string;
  deviceId: string;
  expiresInMs: number;
}

function hashOf(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

// Mints a hand-off token for the presented secure session's user, choosing
// the Matrix device it signs in as and binding the window's session to it.
// The caller has checked the request came from the secure origin.
export async function mintHandoffToken(
  dbAdapter: DBAdapter,
  token: RealmServerTokenClaim | undefined,
): Promise<HandoffToken> {
  if (!token?.user || !(await isSecureSession(dbAdapter, token))) {
    throw new SecureSessionError(
      401,
      'signed-out',
      'this session is signed out',
    );
  }
  // One upsert takes from the user's bucket, so simultaneous mints can't
  // overrun it between them.
  let rateKey = counterKey('handoff-token', token.user);
  let taken = await storeOf(dbAdapter).take(rateKey, MINT_LIMIT);
  if (!taken.admitted) {
    if (isRateLimitUnavailable(taken)) {
      throw new SecureSessionError(
        503,
        'rate-limit-unavailable',
        'switching is unavailable just now; try again shortly',
      );
    }
    throw new SecureSessionError(
      429,
      'rate-limited',
      'too many switches in a minute; try again shortly',
      { retryAfterMs: taken.retryAfterSeconds * 1000 },
    );
  }
  let deviceId = await bindAppDevice(dbAdapter, token);
  if (!deviceId) {
    await storeOf(dbAdapter).refund(rateKey, MINT_LIMIT);
    throw new SecureSessionError(
      401,
      'signed-out',
      'this session is signed out',
    );
  }
  // Rows a redeem can no longer use, swept here rather than by a job. A day
  // past expiry leaves nothing a redeem reads.
  await dbAdapter.execute(
    `DELETE FROM handoff_tokens WHERE expires_at < NOW() - INTERVAL '1 day'`,
  );
  let handoffToken = randomBytes(32).toString('base64url');
  await dbAdapter.execute(
    `INSERT INTO handoff_tokens
       (token_hash, user_id, device_id, secure_session_id, expires_at)
     VALUES ($1, $2, $3, $4, $5)`,
    {
      bind: [
        hashOf(handoffToken),
        token.user,
        deviceId,
        token.secureSession!,
        new Date(Date.now() + HANDOFF_TOKEN_TTL_MS).toISOString(),
      ],
    },
  );
  return { handoffToken, deviceId, expiresInMs: HANDOFF_TOKEN_TTL_MS };
}

// Redeems a hand-off token for the homeserver's module, for the user and
// device the login names: marks it used in the same statement that finds it,
// and answers its user and device. Undefined, spending nothing, for a token
// that is unknown, used, expired, minted for another user or device, minted
// under a secure session that has since ended, or older than the window's
// latest hand-off: the session must still be bound to the token's device
// (`bindAppDevice`), so only the latest hand-off signs in.
export async function redeemHandoffToken(
  dbAdapter: DBAdapter,
  handoffToken: string,
  login: { userId: string; deviceId: string },
): Promise<{ userId: string; deviceId: string } | undefined> {
  let rows = (await dbAdapter.execute(
    `UPDATE handoff_tokens t SET used_at = NOW()
       FROM secure_sessions s
      WHERE t.token_hash = $1 AND t.used_at IS NULL AND t.expires_at > NOW()
        AND t.user_id = $2 AND t.device_id = $3
        AND s.id = t.secure_session_id AND s.user_id = t.user_id
        AND s.app_device_id = t.device_id
        AND ${UNENDED_SESSION}
      RETURNING t.user_id, t.device_id`,
    { bind: [hashOf(handoffToken), login.userId, login.deviceId] },
  )) as { user_id: string; device_id: string }[];
  let [row] = rows;
  return row ? { userId: row.user_id, deviceId: row.device_id } : undefined;
}

// Deletes unredeemed hand-off tokens: all of a user's, as a password change
// or reset does, or those minted under the given secure sessions, as ending a
// session does. Used tokens and expired ones are swept with them.
export async function deleteHandoffTokens(
  dbAdapter: DBAdapter,
  which: { user: string } | { secureSessionIds: string[] },
): Promise<void> {
  if ('user' in which) {
    await dbAdapter.execute(
      `DELETE FROM handoff_tokens
        WHERE user_id = $1 OR expires_at < NOW() - INTERVAL '1 day'`,
      { bind: [which.user] },
    );
    return;
  }
  for (let id of which.secureSessionIds) {
    await dbAdapter.execute(
      `DELETE FROM handoff_tokens WHERE secure_session_id = $1`,
      { bind: [id] },
    );
  }
}
