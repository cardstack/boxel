import QUnit from 'qunit';
const { module, test } = QUnit;

import { basename } from 'path';
import { generateKeyPairSync, verify, type KeyObject } from 'node:crypto';
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';

import {
  OperationFailure,
  type CallApiRequest,
  type OperationLoweringIssueCode,
} from '@cardstack/runtime-common/card-operations';
import {
  slotKeyKinds,
  slotsIn,
} from '@cardstack/runtime-common/card-operations/call-api';
import { lowerCallApiRequest } from '@cardstack/runtime-common/card-operations/lowering';

import { sendCallApiRequest } from '../lib/outbound/call-api-sender.ts';
import {
  computeCdpRequestBodyHash,
  isCdpAllowedDestination,
  mintCdpApiJwt,
  mintCdpWalletAuthJwt,
  sortKeysRecursively,
} from '../lib/outbound/cdp-auth.ts';
import { configureOutbound, resetOutbound } from '../lib/outbound/client.ts';

function base64UrlDecode(str: string): Buffer {
  let padded = str.replace(/-/g, '+').replace(/_/g, '/');
  while (padded.length % 4 !== 0) padded += '=';
  return Buffer.from(padded, 'base64');
}

function verifyJwt(
  token: string,
  publicKey: KeyObject,
  expectedAlg: 'ES256' | 'EdDSA',
): {
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
} {
  let parts = token.split('.');
  if (parts.length !== 3) {
    throw new Error(`Malformed JWT: expected 3 segments, got ${parts.length}`);
  }
  let [hB64, pB64, sB64] = parts as [string, string, string];
  let header = JSON.parse(base64UrlDecode(hB64).toString('utf8')) as Record<
    string,
    unknown
  >;
  let payload = JSON.parse(base64UrlDecode(pB64).toString('utf8')) as Record<
    string,
    unknown
  >;
  if (header.alg !== expectedAlg) {
    throw new Error(`Expected alg=${expectedAlg}, got ${String(header.alg)}`);
  }
  let signingInput = Buffer.from(`${hB64}.${pB64}`, 'utf8');
  let sig = base64UrlDecode(sB64);
  let valid =
    expectedAlg === 'EdDSA'
      ? verify(null, signingInput, publicKey, sig)
      : verify(
          'sha256',
          signingInput,
          { key: publicKey, dsaEncoding: 'ieee-p1363' },
          sig,
        );
  if (!valid) {
    throw new Error(`Invalid ${expectedAlg} JWT signature`);
  }
  return { header, payload };
}

function lowerForTest(clauses: Record<string, unknown>): {
  request: ReturnType<typeof lowerCallApiRequest>;
  issues: { code: OperationLoweringIssueCode; path: string; message: string }[];
} {
  let issues: {
    code: OperationLoweringIssueCode;
    path: string;
    message: string;
  }[] = [];
  let request = lowerCallApiRequest(clauses, new Set(), {
    add(code, path, message) {
      issues.push({ code, path, message });
    },
  });
  return { request, issues };
}

interface CapturedRequest {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: string;
}

async function startCaptureServer(
  responder: (
    req: CapturedRequest,
    res: ServerResponse,
  ) => void | Promise<void>,
): Promise<{ server: Server; baseUrl: string; captured: CapturedRequest[] }> {
  let captured: CapturedRequest[] = [];
  let server = createHttpServer((req, res) => {
    let chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      let entry: CapturedRequest = {
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      captured.push(entry);
      void Promise.resolve(responder(entry, res));
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  let address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Expected TCP address');
  }
  return {
    server,
    baseUrl: `http://127.0.0.1:${address.port}`,
    captured,
  };
}

module(basename(import.meta.filename), function (hooks) {
  hooks.afterEach(function () {
    resetOutbound();
  });

  test('slotsIn and lowerCallApi accept |cdpJwt and |cdpWalletAuth in headers only and restrict them to static keys', function (assert) {
    let parsed = slotsIn(
      'Bearer {{userKey:cdpApi|cdpJwt}} and {{apiKey:wallet|cdpWalletAuth}}',
    );
    assert.deepEqual(parsed.malformed, []);
    assert.strictEqual(parsed.slots.length, 2);
    assert.strictEqual(parsed.slots[0]?.name, 'cdpApi');
    assert.strictEqual(parsed.slots[0]?.transform, 'cdpJwt');
    assert.strictEqual(parsed.slots[1]?.name, 'wallet');
    assert.strictEqual(parsed.slots[1]?.transform, 'cdpWalletAuth');

    // Header placement succeeds and limits slotKeyKinds to static
    let ok = lowerForTest({
      method: 'POST',
      url: 'https://api.cdp.coinbase.com/platform/v2/evm/accounts',
      headers: {
        authorization: 'Bearer {{userKey:cdpApi|cdpJwt}}',
        'x-wallet-auth': '{{userKey:cdpWallet|cdpWalletAuth}}',
      },
      json: { name: 'owner' },
    });
    assert.deepEqual(ok.issues, []);
    assert.ok(ok.request);
    for (let slot of ok.request!.slots) {
      assert.deepEqual(slotKeyKinds(slot, ok.request!), ['static']);
    }

    // Non-header placements are refused with slot-out-of-place
    for (let [label, clauses] of [
      [
        'query',
        {
          url: 'https://api.cdp.coinbase.com/platform/v2/evm/accounts',
          query: { token: '{{userKey:cdpApi|cdpJwt}}' },
        },
      ],
      [
        'path',
        {
          url: 'https://api.cdp.coinbase.com/platform/v2/evm/{tok}',
          path: { tok: '{{userKey:cdpApi|cdpJwt}}' },
        },
      ],
      [
        'body',
        {
          url: 'https://api.cdp.coinbase.com/platform/v2/evm/accounts',
          json: { auth: '{{userKey:cdpWallet|cdpWalletAuth}}' },
        },
      ],
    ] as const) {
      let bad = lowerForTest(clauses);
      assert.ok(
        bad.issues.some((i) => i.code === 'slot-out-of-place'),
        `${label} placement is rejected with slot-out-of-place`,
      );
    }

    // Declaring a non-static keyKind on a CDP JWT slot is rejected
    let badKind = lowerForTest({
      method: 'POST',
      url: 'https://api.cdp.coinbase.com/platform/v2/evm/accounts',
      headers: {
        authorization: 'Bearer {{userKey:cdpApi|cdpJwt}}',
      },
      keyKind: { cdpApi: 'oauth' },
      json: { name: 'owner' },
    });
    assert.ok(
      badKind.issues.some((i) => i.code === 'invalid-request'),
      'non-static keyKind is rejected for |cdpJwt slot',
    );
  });

  test('mintCdpApiJwt signs verifiable EdDSA and ES256 JWTs bound to method and host/path', function (assert) {
    // Ed25519 raw 32-byte seed in base64 (matching CDP Portal Ed25519 JSON key format)
    let edPair = generateKeyPairSync('ed25519');
    let pkcs8Der = edPair.privateKey.export({ format: 'der', type: 'pkcs8' });
    let rawSeed = pkcs8Der.subarray(pkcs8Der.length - 32);
    let edCred = JSON.stringify({
      id: 'ed-key-123',
      privateKey: rawSeed.toString('base64'),
    });
    let edToken = mintCdpApiJwt(edCred, {
      method: 'POST',
      url: 'https://api.cdp.coinbase.com/platform/v2/evm/accounts?ignored=1',
      nowSeconds: 1_700_000_000,
    });
    let edVerified = verifyJwt(edToken, edPair.publicKey, 'EdDSA');
    assert.strictEqual(edVerified.header.kid, 'ed-key-123');
    assert.strictEqual(edVerified.payload.sub, 'ed-key-123');
    assert.strictEqual(edVerified.payload.iss, 'cdp');
    assert.deepEqual(edVerified.payload.uris, [
      'POST api.cdp.coinbase.com/platform/v2/evm/accounts',
    ]);
    assert.strictEqual(edVerified.payload.nbf, 1_700_000_000);
    assert.strictEqual(edVerified.payload.exp, 1_700_000_120);

    // EC P-256 PEM format
    let ecPair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    let ecPem = ecPair.privateKey.export({ format: 'pem', type: 'pkcs8' });
    let ecCred = JSON.stringify({
      name: 'organizations/org-1/apiKeys/key-1',
      privateKey: String(ecPem),
    });
    let ecToken = mintCdpApiJwt(ecCred, {
      method: 'get',
      url: 'https://api.cdp.coinbase.com/platform/v2/evm/smart-accounts/0xabc',
      nowSeconds: 1_700_000_000,
    });
    let ecVerified = verifyJwt(ecToken, ecPair.publicKey, 'ES256');
    assert.strictEqual(
      ecVerified.header.kid,
      'organizations/org-1/apiKeys/key-1',
    );
    assert.deepEqual(ecVerified.payload.uris, [
      'GET api.cdp.coinbase.com/platform/v2/evm/smart-accounts/0xabc',
    ]);
  });

  test('mintCdpWalletAuthJwt signs ES256 JWT with canonical sorted-key reqHash', function (assert) {
    let walletPair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    let walletDerB64 = walletPair.privateKey
      .export({ format: 'der', type: 'pkcs8' })
      .toString('base64');

    let bodyA = JSON.stringify({ z: 1, nested: { b: 2, a: 1 }, a: 'ok' });
    let bodyB = JSON.stringify({ a: 'ok', nested: { a: 1, b: 2 }, z: 1 });
    assert.deepEqual(
      sortKeysRecursively(JSON.parse(bodyA)),
      sortKeysRecursively(JSON.parse(bodyB)),
    );
    assert.strictEqual(
      computeCdpRequestBodyHash(bodyA),
      computeCdpRequestBodyHash(bodyB),
    );

    let token = mintCdpWalletAuthJwt(walletDerB64, {
      method: 'POST',
      url: 'https://api.cdp.coinbase.com/platform/v2/evm/accounts/0x1/sign',
      body: bodyA,
      nowSeconds: 1_700_000_000,
    });
    let verified = verifyJwt(token, walletPair.publicKey, 'ES256');
    assert.deepEqual(verified.payload.uris, [
      'POST api.cdp.coinbase.com/platform/v2/evm/accounts/0x1/sign',
    ]);
    assert.strictEqual(
      verified.payload.reqHash,
      computeCdpRequestBodyHash(bodyB),
    );
  });

  test('isCdpAllowedDestination allows only Coinbase CDP HTTPS hosts unless dev-allowlisted', function (assert) {
    assert.true(
      isCdpAllowedDestination(
        'https://api.cdp.coinbase.com/platform/v2/evm/accounts',
      ),
    );
    assert.true(
      isCdpAllowedDestination(
        'https://api.developer.coinbase.com/rpc/v1/base-sepolia/key',
      ),
    );
    assert.false(
      isCdpAllowedDestination(
        'http://api.cdp.coinbase.com/platform/v2/evm/accounts',
      ),
    );
    assert.false(
      isCdpAllowedDestination('https://example.com/v2/evm/accounts'),
    );
    assert.false(isCdpAllowedDestination('not-a-url'));
  });

  test('sendCallApiRequest mints CDP JWTs, hashes resolved body slots, and scrubs echoed secrets', async function (assert) {
    let apiPair = generateKeyPairSync('ed25519');
    let apiPkcs8 = apiPair.privateKey.export({ format: 'der', type: 'pkcs8' });
    let apiCred = JSON.stringify({
      id: 'cdp-api-key-test',
      privateKey: apiPkcs8.subarray(apiPkcs8.length - 32).toString('base64'),
    });

    let walletPair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    let walletCred = walletPair.privateKey
      .export({ format: 'der', type: 'pkcs8' })
      .toString('base64');
    let rpcSecret = 'rpc-secret-token-99999';

    let { server, baseUrl, captured } = await startCaptureServer((req, res) => {
      // Echo back the Authorization and X-Wallet-Auth headers plus rpcSecret
      // to verify CredentialScrubber strips all of them from the response.
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          echoAuth: req.headers.authorization,
          echoWallet: req.headers['x-wallet-auth'],
          echoBody: req.body,
        }),
      );
    });

    try {
      configureOutbound({ devAllowlist: ['127.0.0.1'] });

      let apiTok = '__SLOT_API__';
      let walletTok = '__SLOT_WALLET__';
      let rpcTok = '__SLOT_RPC__';
      let request: CallApiRequest = {
        method: 'POST',
        url: `${baseUrl}/platform/v2/evm/smart-accounts/0xabc/user-operations`,
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiTok}`,
          'x-wallet-auth': walletTok,
        },
        body: JSON.stringify({
          paymasterUrl: `https://api.developer.coinbase.com/rpc/v1/base-sepolia/${rpcTok}`,
          network: 'base-sepolia',
        }),
        bodyEncoding: 'json',
        slots: [
          {
            token: apiTok,
            name: 'cdpApi',
            key: 'userKey',
            transform: 'cdpJwt',
            placement: 'header',
            at: 'headers.authorization',
          },
          {
            token: walletTok,
            name: 'cdpWallet',
            key: 'userKey',
            transform: 'cdpWalletAuth',
            placement: 'header',
            at: 'headers.x-wallet-auth',
          },
          {
            token: rpcTok,
            name: 'cdpRpc',
            key: 'userKey',
            placement: 'body',
            at: 'json.paymasterUrl',
          },
        ],
      };

      let response = await sendCallApiRequest(request, [
        { token: apiTok, value: apiCred },
        { token: walletTok, value: walletCred },
        { token: rpcTok, value: rpcSecret },
      ]);

      assert.strictEqual(response.status, 200);
      assert.strictEqual(captured.length, 1);

      let sent = captured[0]!;
      let authHeader = String(sent.headers.authorization ?? '');
      assert.true(authHeader.startsWith('Bearer '));
      let apiJwt = authHeader.slice('Bearer '.length);
      let verifiedApi = verifyJwt(apiJwt, apiPair.publicKey, 'EdDSA');
      assert.strictEqual(verifiedApi.header.kid, 'cdp-api-key-test');

      let walletJwt = String(sent.headers['x-wallet-auth'] ?? '');
      let verifiedWallet = verifyJwt(walletJwt, walletPair.publicKey, 'ES256');
      assert.strictEqual(
        verifiedWallet.payload.reqHash,
        computeCdpRequestBodyHash(sent.body),
        'X-Wallet-Auth reqHash matches the exact wire body after static slot substitution',
      );
      assert.true(
        sent.body.includes(rpcSecret),
        'static rpc slot was substituted into the wire body',
      );

      // Minted JWTs and static secrets must be scrubbed from the response body
      let responseText = JSON.stringify(response.body);
      assert.false(responseText.includes(apiJwt), 'API JWT scrubbed');
      assert.false(
        responseText.includes(walletJwt),
        'Wallet Auth JWT scrubbed',
      );
      assert.false(responseText.includes(rpcSecret), 'RPC secret scrubbed');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test('sendCallApiRequest refuses non-CDP hosts and malformed CDP credentials', async function (assert) {
    let apiPair = generateKeyPairSync('ed25519');
    let apiPkcs8 = apiPair.privateKey.export({ format: 'der', type: 'pkcs8' });
    let apiCred = JSON.stringify({
      id: 'cdp-key',
      privateKey: apiPkcs8.subarray(apiPkcs8.length - 32).toString('base64'),
    });

    let tok = '__SLOT_API__';
    let makeReq = (url: string): CallApiRequest => ({
      method: 'POST',
      url,
      headers: { authorization: `Bearer ${tok}` },
      slots: [
        {
          token: tok,
          name: 'cdpApi',
          key: 'userKey',
          transform: 'cdpJwt',
          placement: 'header',
          at: 'headers.authorization',
        },
      ],
    });

    try {
      await sendCallApiRequest(
        makeReq('https://evil.example.com/platform/v2/evm/accounts'),
        [{ token: tok, value: apiCred }],
      );
      assert.ok(false, 'expected guard-refused for non-CDP host');
    } catch (err) {
      assert.ok(err instanceof OperationFailure);
      assert.strictEqual((err as OperationFailure).error.code, 'guard-refused');
      assert.strictEqual((err as OperationFailure).error.status, 502);
    }

    try {
      await sendCallApiRequest(
        makeReq('https://api.cdp.coinbase.com/platform/v2/evm/accounts'),
        [{ token: tok, value: 'not-valid-json-secret' }],
      );
      assert.ok(false, 'expected invalid-operation for malformed CDP key');
    } catch (err) {
      assert.ok(err instanceof OperationFailure);
      assert.strictEqual(
        (err as OperationFailure).error.code,
        'invalid-operation',
      );
      assert.strictEqual((err as OperationFailure).error.status, 422);
      assert.false(
        (err as OperationFailure).error.detail.includes(
          'not-valid-json-secret',
        ),
        'malformed credential value is not echoed in error detail',
      );
    }
  });
});
