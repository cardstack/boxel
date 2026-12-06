import {
  createHash,
  createPrivateKey,
  randomBytes,
  randomUUID,
  sign,
  type KeyObject,
} from 'node:crypto';
import { isOutboundDevAllowlisted } from './client.ts';

// ============================================================================
// Coinbase Developer Platform (CDP) v2 Request-Bound JWT Auth
//
// Mints short-lived per-request JWTs directly on the realm server from sealed
// static user/realm keys so no private signing key or Wallet Secret ever leaves
// the server or touches card code / browser state:
//
//   1. `|cdpJwt`        -> `Authorization: Bearer <jwt>` (ES256 or EdDSA)
//   2. `|cdpWalletAuth` -> `X-Wallet-Auth: <jwt>` (ES256 + canonical `reqHash`)
// ============================================================================

const CDP_ALLOWED_HOSTS = new Set([
  'api.cdp.coinbase.com',
  'api.developer.coinbase.com',
]);

// ASN.1 DER PKCS#8 wrapper prefix for a raw 32-byte Ed25519 private seed.
const ED25519_PKCS8_PREFIX = Buffer.from(
  '302e020100300506032b657004220420',
  'hex',
);

export class CdpAuthError extends Error {
  readonly code: 'invalid-credential' | 'destination-refused';

  constructor(
    code: 'invalid-credential' | 'destination-refused',
    message: string,
  ) {
    super(message);
    this.name = 'CdpAuthError';
    this.code = code;
  }
}

export function isCdpAllowedDestination(requestUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(requestUrl);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  if (CDP_ALLOWED_HOSTS.has(host)) {
    return parsed.protocol === 'https:';
  }
  // Allow dev-allowlisted local test hosts (never set on deployed servers;
  // `checkOutboundSettings` refuses any non-empty devAllowlist in production).
  return isOutboundDevAllowlisted(host);
}

function base64UrlEncode(input: Buffer | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

/**
 * Recursively sorts object keys lexicographically to match `@coinbase/cdp-sdk`
 * canonical JSON serialization for `X-Wallet-Auth` `reqHash` computation.
 */
export function sortKeysRecursively(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeysRecursively);
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = sortKeysRecursively((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

export function computeCdpRequestBodyHash(body: string): string {
  let canonical = body;
  try {
    const parsed = JSON.parse(body) as unknown;
    canonical = JSON.stringify(sortKeysRecursively(parsed));
  } catch {
    // Non-JSON body: hash raw bytes as-is
  }
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function loadApiPrivateKey(rawSecret: string): {
  readonly key: KeyObject;
  readonly alg: 'ES256' | 'EdDSA';
} {
  const normalized = rawSecret.trim().replace(/\\n/g, '\n');
  if (normalized.includes('-----BEGIN')) {
    const key = createPrivateKey(normalized);
    if (key.asymmetricKeyType === 'ed25519') {
      return { key, alg: 'EdDSA' };
    }
    if (key.asymmetricKeyType === 'ec') {
      return { key, alg: 'ES256' };
    }
    throw new CdpAuthError(
      'invalid-credential',
      `unsupported CDP API key type "${key.asymmetricKeyType ?? 'unknown'}": expected EC (P-256) or Ed25519`,
    );
  }

  // Raw base64 Ed25519 key (64-byte seed+pubkey or 32-byte seed) or DER PKCS#8
  const rawBytes = Buffer.from(normalized, 'base64');
  if (rawBytes.length === 64 || rawBytes.length === 32) {
    const seed = rawBytes.subarray(0, 32);
    const key = createPrivateKey({
      key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
      format: 'der',
      type: 'pkcs8',
    });
    return { key, alg: 'EdDSA' };
  }

  try {
    const key = createPrivateKey({
      key: rawBytes,
      format: 'der',
      type: 'pkcs8',
    });
    if (key.asymmetricKeyType === 'ed25519') return { key, alg: 'EdDSA' };
    if (key.asymmetricKeyType === 'ec') return { key, alg: 'ES256' };
  } catch {
    // fall through
  }

  throw new CdpAuthError(
    'invalid-credential',
    'invalid CDP API privateKey: provide a CDP EC PEM key or Ed25519 base64 key',
  );
}

function loadWalletSecretKey(rawSecret: string): KeyObject {
  const normalized = rawSecret.trim().replace(/\\n/g, '\n');
  try {
    const key = normalized.includes('-----BEGIN')
      ? createPrivateKey(normalized)
      : createPrivateKey({
          key: Buffer.from(normalized, 'base64'),
          format: 'der',
          type: 'pkcs8',
        });
    if (key.asymmetricKeyType !== 'ec') {
      throw new CdpAuthError(
        'invalid-credential',
        `CDP Wallet Secret must be an EC (P-256) private key (got "${key.asymmetricKeyType ?? 'unknown'}")`,
      );
    }
    return key;
  } catch (err) {
    if (err instanceof CdpAuthError) throw err;
    throw new CdpAuthError(
      'invalid-credential',
      'invalid CDP Wallet Secret: expected base64 PKCS#8 DER or PEM EC P-256 key',
    );
  }
}

function signJws(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  key: KeyObject,
  alg: 'ES256' | 'EdDSA',
): string {
  const signingInput = `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(JSON.stringify(payload))}`;
  const sig =
    alg === 'EdDSA'
      ? sign(null, Buffer.from(signingInput, 'utf8'), key)
      : sign('sha256', Buffer.from(signingInput, 'utf8'), {
          key,
          dsaEncoding: 'ieee-p1363',
        });
  return `${signingInput}.${base64UrlEncode(sig)}`;
}

function formatCdpUri(method: string, requestUrl: string): string {
  const parsed = new URL(requestUrl);
  return `${method.toUpperCase()} ${parsed.host}${parsed.pathname}`;
}

export interface CdpJwtRequestContext {
  readonly method: string;
  readonly url: string;
  readonly body?: string;
  readonly nowSeconds?: number;
  readonly expiresInSeconds?: number;
}

/**
 * Mints a Coinbase CDP v2 Bearer API JWT (`|cdpJwt`) from the JSON key file
 * downloaded from the CDP Portal (`{ name | id, privateKey }`).
 */
export function mintCdpApiJwt(
  storedCredential: string,
  ctx: CdpJwtRequestContext,
): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(storedCredential);
  } catch {
    throw new CdpAuthError(
      'invalid-credential',
      'CDP API key must be JSON containing "name" (or "id") and "privateKey"',
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CdpAuthError(
      'invalid-credential',
      'CDP API key must be a JSON object',
    );
  }
  const obj = parsed as Record<string, unknown>;
  const keyId =
    typeof obj.id === 'string' && obj.id.trim().length > 0
      ? obj.id.trim()
      : typeof obj.name === 'string' && obj.name.trim().length > 0
        ? obj.name.trim()
        : undefined;
  const privateKeyStr =
    typeof obj.privateKey === 'string' && obj.privateKey.trim().length > 0
      ? obj.privateKey
      : typeof obj.apiKeySecret === 'string' &&
          obj.apiKeySecret.trim().length > 0
        ? obj.apiKeySecret
        : undefined;

  if (!keyId || !privateKeyStr) {
    throw new CdpAuthError(
      'invalid-credential',
      'CDP API key JSON must include "id"/"name" and "privateKey"',
    );
  }

  const { key, alg } = loadApiPrivateKey(privateKeyStr);
  const now = ctx.nowSeconds ?? Math.floor(Date.now() / 1000);
  const ttl = ctx.expiresInSeconds ?? 120;
  const uri = formatCdpUri(ctx.method, ctx.url);

  const header = {
    alg,
    kid: keyId,
    typ: 'JWT',
    nonce: randomBytes(16).toString('hex'),
  };
  const payload = {
    sub: keyId,
    iss: 'cdp',
    nbf: now,
    exp: now + ttl,
    uris: [uri],
  };

  return signJws(header, payload, key, alg);
}

/**
 * Mints a Coinbase CDP v2 Wallet Auth JWT (`X-Wallet-Auth`, `|cdpWalletAuth`)
 * bound to the exact HTTP method, host+path URI, and canonical SHA-256 `reqHash`
 * of the request body.
 */
export function mintCdpWalletAuthJwt(
  storedWalletSecret: string,
  ctx: CdpJwtRequestContext,
): string {
  const key = loadWalletSecretKey(storedWalletSecret);
  const now = ctx.nowSeconds ?? Math.floor(Date.now() / 1000);
  const ttl = ctx.expiresInSeconds ?? 60;
  const uri = formatCdpUri(ctx.method, ctx.url);

  const header = {
    alg: 'ES256',
    typ: 'JWT',
  };
  const payload: Record<string, unknown> = {
    iat: now,
    nbf: now,
    exp: now + ttl,
    jti: randomUUID(),
    uris: [uri],
  };

  if (ctx.body !== undefined && ctx.body.length > 0) {
    payload.reqHash = computeCdpRequestBodyHash(ctx.body);
  }

  return signJws(header, payload, key, 'ES256');
}
