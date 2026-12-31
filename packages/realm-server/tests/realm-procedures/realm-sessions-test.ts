import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type { RealmPermissions } from '@cardstack/runtime-common';
import {
  CAPTURE_URL_TOKEN_SCOPE,
  CAPTURE_URL_TOKEN_TTL_MS,
  MAX_CAPTURE_URLS_PER_SIGNING_REQUEST,
  type CaptureURLTokenClaims,
} from '@cardstack/runtime-common/capture-url-token';
import { parseSessionRequest } from '@cardstack/runtime-common/matrix-backend-authentication';
import type { Clearance } from '@cardstack/runtime-common/realm-procedures/clearance';
import {
  executeProcedure,
  mint,
  noLimits,
  type Executed,
} from '@cardstack/runtime-common/realm-procedures/contract';
import type {
  RealmProcedure,
  RealmProcedureHost,
} from '@cardstack/runtime-common/realm-procedures/procedure';
import {
  createSession,
  type SessionGrant,
} from '@cardstack/runtime-common/realm-procedures/procedures/create-session';
import {
  signCaptureURLs,
  type SignCaptureURLsInput,
} from '@cardstack/runtime-common/realm-procedures/procedures/sign-capture-urls';
import {
  isRefusal,
  type Refusal,
} from '@cardstack/runtime-common/realm-procedures/refusal';
import type { AnonymousRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import { RealmPaths } from '@cardstack/runtime-common/paths';

// The realm's session route and capture-URL signing route, as procedures run
// without HTTP: each through `executeProcedure`, with a stub Clear that
// admits the call and a stub host holding only the members the procedure
// declares. The tests pin the decisions each procedure's work makes and what
// it asks of the realm.

const REALM = 'http://realm.test/';
const USER = '@sessions-user:example.test';
const paths = new RealmPaths(new URL(REALM));

// Both routes take a caller who presents no credential: the session route's
// authority is the token in its body, and the signing route echoes a public
// realm's URLs back to such a caller.
const requester: AnonymousRequester = { kind: 'anonymous' };

// The realm's permission rows Clear judged the call against, which a session
// reads its user's permissions from.
const ROWS: RealmPermissions = { [USER]: ['read', 'write'], '*': ['read'] };

async function execute<I, O, H extends Partial<RealmProcedureHost>>(
  procedure: RealmProcedure<I, O, H>,
  input: I,
  host: H,
): Promise<Executed<O, Clearance>> {
  return await executeProcedure(
    procedure,
    {
      requester,
      target: { url: REALM },
      input: async () => input,
      transport: 'http',
    },
    async (caller, descriptor, _target, transport) =>
      mint<Clearance>({
        requester: caller,
        level: descriptor.level,
        transport,
        coarse: 'allowed',
        rows: ROWS,
        gateInputs: {},
      }),
    noLimits,
    host,
    { realm: () => REALM, admittedAs: () => 'allowed' },
  );
}

function resultOf<O>(executed: Executed<O, Clearance>): O {
  if (isRefusal(executed)) {
    throw new Error(`the call was refused: ${executed.message}`);
  }
  return executed.result;
}

function refusalOf<O>(executed: Executed<O, Clearance>): Refusal {
  if (!isRefusal(executed)) {
    throw new Error('the call was not refused');
  }
  return executed;
}

// A host member the work must not reach on the path under test.
function unexpected(name: string) {
  return (): never => {
    throw new Error(`the work asked the host for ${name}`);
  };
}

module(`realm-procedures/${basename(import.meta.filename)}`, function () {
  module('createSession', function () {
    // A host that records what the work asked of it, in order.
    function sessionHost(
      answers: {
        verified?: string;
        room?: { room: string | undefined } | { noAccount: string };
      } = {},
    ) {
      let asked: string[] = [];
      let tokens: [string, string | undefined][] = [];
      let grants: SessionGrant[] = [];
      let host: Pick<
        RealmProcedureHost,
        | 'ensureMatrixLogin'
        | 'verifyOpenIdToken'
        | 'sessionRoomOf'
        | 'mintSession'
      > = {
        ensureMatrixLogin: async () => {
          asked.push('login');
        },
        verifyOpenIdToken: async (token, serverName) => {
          asked.push('verify');
          tokens.push([token, serverName]);
          return answers.verified;
        },
        sessionRoomOf: async (user) => {
          asked.push(`room ${user}`);
          return answers.room ?? { room: '!room:example.test' };
        },
        mintSession: async (grant) => {
          asked.push('mint');
          grants.push(grant);
          return 'the-jwt';
        },
      };
      return { host, asked, tokens, grants };
    }

    test('a token its homeserver vouches for is a session for that user, with their room and the rows Clear judged', async function (assert) {
      let { host, asked, tokens, grants } = sessionHost({ verified: USER });
      let created = resultOf(
        await execute(
          createSession,
          parseSessionRequest(
            JSON.stringify({
              access_token: 'openid-token',
              matrix_server_name: 'other.example.test',
            }),
          ),
          host,
        ),
      );
      assert.deepEqual(created, { issued: 'the-jwt' });
      assert.deepEqual(asked, ['login', 'verify', `room ${USER}`, 'mint']);
      assert.deepEqual(
        tokens,
        [['openid-token', 'other.example.test']],
        'the homeserver the body names is asked',
      );
      assert.deepEqual(grants, [
        { user: USER, sessionRoom: '!room:example.test', rows: ROWS },
      ]);
    });

    test("a token that names no homeserver is the paired homeserver's, and the realm's own user has no room", async function (assert) {
      let { host, tokens, grants } = sessionHost({
        verified: USER,
        room: { room: undefined },
      });
      resultOf(
        await execute(
          createSession,
          parseSessionRequest(JSON.stringify({ access_token: 'openid-token' })),
          host,
        ),
      );
      assert.deepEqual(tokens, [['openid-token', undefined]]);
      assert.deepEqual(grants, [
        { user: USER, sessionRoom: undefined, rows: ROWS },
      ]);
    });

    test('a body that asks for no session is refused in its own words, once the realm has signed in', async function (assert) {
      for (let [body, error] of [
        ['not json', 'Request body is not valid JSON'],
        ['{}', "Request body missing 'access_token' property"],
        [
          JSON.stringify({ access_token: 't', lifetime: 'forever' }),
          `'lifetime' must be omitted or "extended" (got "forever")`,
        ],
        [
          JSON.stringify({ access_token: 't', matrix_server_name: 'a b' }),
          "'matrix_server_name' must be a Matrix server name",
        ],
      ]) {
        let { host, asked } = sessionHost({ verified: USER });
        let refusal = refusalOf(
          await execute(createSession, parseSessionRequest(body), host),
        );
        assert.strictEqual(refusal.reason.code, 'invalid-input', body);
        assert.strictEqual(
          refusal.message,
          JSON.stringify({ errors: [error] }),
          body,
        );
        assert.deepEqual(asked, ['login'], `${body}: nothing past the login`);
      }
    });

    test('a token its homeserver vouches for no one is refused before any room or session', async function (assert) {
      let { host, asked } = sessionHost({ verified: undefined });
      let refusal = refusalOf(
        await execute(
          createSession,
          parseSessionRequest(JSON.stringify({ access_token: 'stale' })),
          host,
        ),
      );
      assert.strictEqual(refusal.reason.code, 'invalid-input');
      assert.strictEqual(
        refusal.message,
        JSON.stringify({ errors: ['Unable to verify OpenID token'] }),
      );
      assert.deepEqual(asked, ['login', 'verify']);
    });

    test('a user with no Boxel account gets no session', async function (assert) {
      let { host, asked } = sessionHost({
        verified: USER,
        room: { noAccount: `${USER} has no Boxel account` },
      });
      let created = resultOf(
        await execute(
          createSession,
          parseSessionRequest(JSON.stringify({ access_token: 'openid-token' })),
          host,
        ),
      );
      assert.deepEqual(created, {
        noAccount: `${USER} has no Boxel account`,
      });
      assert.notOk(asked.includes('mint'), 'no session is minted');
    });
  });

  module('signCaptureURLs', function () {
    const CAPTURE = `${REALM}_capture/people/ada?format=fitted&width=320`;

    function signingHost(signer: string | undefined) {
      let signedClaims: CaptureURLTokenClaims[] = [];
      let host: Pick<
        RealmProcedureHost,
        'paths' | 'realmURL' | 'captureSigner' | 'signCaptureToken'
      > = {
        paths,
        realmURL: REALM,
        captureSigner: async () => signer,
        signCaptureToken: (claims) => {
          signedClaims.push(claims);
          return `token-${signedClaims.length}`;
        },
      };
      return { host, signedClaims };
    }

    test('each URL is signed for the reader the call vouches for, bound to its path and parameters but not a token it carries', async function (assert) {
      let { host, signedClaims } = signingHost(USER);
      let before = Date.now();
      let { signed } = resultOf(
        await execute(
          signCaptureURLs,
          {
            urls: [
              CAPTURE,
              `${REALM}_capture/notes/a.md?width=10&format=atom&token=stale`,
            ],
          },
          host,
        ),
      );
      let after = Date.now();
      assert.deepEqual(signedClaims, [
        {
          user: USER,
          realm: REALM,
          scope: CAPTURE_URL_TOKEN_SCOPE,
          url: '_capture/people/ada?format=fitted&width=320',
        },
        {
          user: USER,
          realm: REALM,
          scope: CAPTURE_URL_TOKEN_SCOPE,
          url: '_capture/notes/a.md?format=atom&width=10',
        },
      ]);
      assert.deepEqual(
        signed.map(({ url, signedUrl }) => ({ url, signedUrl })),
        [
          {
            url: CAPTURE,
            signedUrl: `${CAPTURE}&token=token-1`,
          },
          {
            url: `${REALM}_capture/notes/a.md?width=10&format=atom&token=stale`,
            signedUrl: `${REALM}_capture/notes/a.md?width=10&format=atom&token=token-2`,
          },
        ],
        'each URL as sent, and with its own token in place of any it carried',
      );
      for (let { expiresAt } of signed) {
        let expires = Date.parse(expiresAt!);
        assert.ok(
          expires >= before + CAPTURE_URL_TOKEN_TTL_MS,
          "expires no sooner than the token's lifetime from the call",
        );
        assert.ok(
          expires <= after + CAPTURE_URL_TOKEN_TTL_MS,
          "expires no later than the token's lifetime from the call",
        );
      }
    });

    test('a call vouched for as no one gets its URLs back unsigned', async function (assert) {
      let { host } = signingHost(undefined);
      host.signCaptureToken = unexpected('signCaptureToken');
      let { signed } = resultOf(
        await execute(signCaptureURLs, { urls: [CAPTURE] }, host),
      );
      assert.deepEqual(signed, [
        { url: CAPTURE, signedUrl: CAPTURE, expiresAt: null },
      ]);
    });

    test('a list that is not 1 to the cap of strings is refused before the signer is asked', async function (assert) {
      let cases: [string, SignCaptureURLsInput][] = [
        ['unreadable', 'unreadable'],
        ['missing', { urls: undefined }],
        ['empty', { urls: [] }],
        [
          'too many',
          {
            urls: new Array(MAX_CAPTURE_URLS_PER_SIGNING_REQUEST + 1).fill(
              CAPTURE,
            ),
          },
        ],
        ['not strings', { urls: [CAPTURE, 7] }],
      ];
      for (let [label, input] of cases) {
        let { host } = signingHost(USER);
        host.captureSigner = unexpected('captureSigner');
        let refusal = refusalOf(await execute(signCaptureURLs, input, host));
        assert.strictEqual(refusal.reason.code, 'invalid-input', label);
        assert.strictEqual(
          refusal.message,
          label === 'unreadable'
            ? 'Request body must be JSON with a "urls" array'
            : `"urls" must be an array of 1-${MAX_CAPTURE_URLS_PER_SIGNING_REQUEST} strings`,
          label,
        );
      }
      let { host } = signingHost(USER);
      resultOf(
        await execute(
          signCaptureURLs,
          {
            urls: new Array(MAX_CAPTURE_URLS_PER_SIGNING_REQUEST).fill(CAPTURE),
          },
          host,
        ),
      );
      assert.ok(true, 'a list at the cap is signed');
    });

    test('one URL that is not a capture URL of this realm refuses the whole call', async function (assert) {
      for (let [url, message] of [
        ['not a url', '"not a url" is not a valid URL'],
        [
          'http://other.test/_capture/people/ada',
          `"http://other.test/_capture/people/ada" is not in realm ${REALM}`,
        ],
        [`${REALM}people/ada`, `"${REALM}people/ada" is not a _capture/ URL`],
      ]) {
        let { host } = signingHost(USER);
        let refusal = refusalOf(
          await execute(signCaptureURLs, { urls: [CAPTURE, url] }, host),
        );
        assert.strictEqual(refusal.reason.code, 'invalid-input', url);
        assert.strictEqual(refusal.message, message, url);
      }
    });
  });
});
