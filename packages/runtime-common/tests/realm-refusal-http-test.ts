import type { SharedTests } from '../helpers/index.ts';
import type { RealmPermissions } from '../index.ts';
import type { Realm, RequestContext } from '../realm.ts';
import { refusalOf } from '../realm-procedures/clearance.ts';
import {
  httpResponseFor,
  refusalFromHttpResponse,
  type ChallengeWording,
} from '../realm-procedures/http.ts';
import {
  REFUSAL_REASON_CODES,
  reasonOfThrown,
  type Refusal,
  type RefusalReason,
  type RefusalReasonCode,
} from '../realm-procedures/refusal.ts';
import {
  ArchivedRealmError,
  AuthenticationError,
  AuthorizationError,
  CoarseAuthenticationRequired,
  CoarsePermissionInsufficient,
  RunActsAsNoDirectWriter,
  SupportedMimeType,
} from '../router.ts';

const WRITER = '@writer-user:example.test';
const READER = '@reader-user:example.test';
const REALM = 'http://realm.test/private/';
const ROWS: RealmPermissions = {
  [WRITER]: ['read', 'write'],
  [READER]: ['read'],
};
const METADATA = 'http://realm.test/.well-known/oauth-protected-resource';

// A request context as the realm's pipeline leaves it. The mapper reads the
// realm's URL and whether it is published; a stand-in is enough.
function context(fields: Partial<RequestContext> = {}): RequestContext {
  return {
    realm: { url: REALM, isPublished: false } as Realm,
    permissions: { ...ROWS },
    ...fields,
  };
}

// The resource's challenge, as the realm server words it (RFC 6750 §3).
const challenge: ChallengeWording = ({ error, scope } = {}) =>
  [
    'Bearer',
    [
      ...(error ? [`error="${error}"`] : []),
      `resource_metadata="${METADATA}"`,
      ...(scope?.length ? [`scope="${scope.join(' ')}"`] : []),
    ].join(', '),
  ].join(' ');

function refusal(reason: RefusalReason, message = 'no'): Refusal {
  return {
    kind: 'final',
    reason,
    requester: { kind: 'anonymous' },
    message,
  };
}

// One refusal of each reason, so a test over every code fails to compile
// when a code is added without a sample.
const SAMPLES: { [code in RefusalReasonCode]: RefusalReason } = {
  'authentication-required': { code: 'authentication-required' },
  forbidden: { code: 'forbidden' },
  archived: { code: 'archived' },
  'not-a-direct-writer': { code: 'not-a-direct-writer' },
  'token-not-in-header': { code: 'token-not-in-header' },
  'form-body-too-large': { code: 'form-body-too-large' },
  'token-refused': { code: 'token-refused' },
  'route-not-mapped': { code: 'route-not-mapped' },
  'insufficient-scope': {
    code: 'insufficient-scope',
    scope: ['boxel:read', 'boxel:write'],
  },
  'ceiling-exceeded': { code: 'ceiling-exceeded', scope: ['boxel:write'] },
  'assume-user': { code: 'assume-user' },
  http: {
    code: 'http',
    response: new Response('nothing here', { status: 404 }),
  },
};

// The reasons the HTTP wording does not tell apart, and which one the
// inverse reads such a response as.
const WORDED_AS: Partial<Record<RefusalReasonCode, RefusalReasonCode>> = {
  'route-not-mapped': 'token-refused',
  'assume-user': 'token-refused',
  'ceiling-exceeded': 'insufficient-scope',
};

async function bytesOf(response: Response) {
  return {
    status: response.status,
    headers: Object.fromEntries([...response.headers.entries()].sort()),
    body: await response.clone().text(),
  };
}

const tests = Object.freeze({
  'a refusal of authentication is a 401 with its message and the realm headers':
    async (assert) => {
      let response = httpResponseFor(
        refusal({ code: 'authentication-required' }, 'Token expired'),
        { requestContext: context() },
      );
      assert.strictEqual(response.status, 401);
      assert.strictEqual(await response.text(), 'Token expired');
      assert.strictEqual(
        response.headers.get('content-type'),
        'text/plain;charset=UTF-8',
      );
      assert.strictEqual(response.headers.get('x-boxel-realm-url'), REALM);
      assert.strictEqual(response.headers.get('vary'), 'Accept');
      assert.notOk(response.headers.get('www-authenticate'));
    },

  'a refusal of authorization is a bare 403 with its message and no realm headers':
    async (assert) => {
      let response = httpResponseFor(
        refusal(
          { code: 'forbidden' },
          'Insufficient permissions to perform this action',
        ),
        { requestContext: context() },
      );
      assert.strictEqual(response.status, 403);
      assert.strictEqual(
        await response.text(),
        'Insufficient permissions to perform this action',
      );
      assert.deepEqual(
        [...response.headers.keys()],
        ['content-type'],
        'nothing but what a text body brings',
      );
    },

  'the archived seal is a 403 JSON:API error with the archived marker': async (
    assert,
  ) => {
    let response = httpResponseFor(
      refusal({ code: 'archived' }, `Realm ${REALM} is archived`),
      { requestContext: context() },
    );
    assert.strictEqual(response.status, 403);
    assert.strictEqual(
      response.headers.get('content-type'),
      SupportedMimeType.JSONAPI,
    );
    assert.strictEqual(response.headers.get('x-boxel-realm-archived'), 'true');
    assert.strictEqual(response.headers.get('x-boxel-realm-url'), REALM);
    assert.deepEqual(await response.json(), {
      errors: [
        {
          status: '403',
          code: 'archived',
          title: 'Realm Archived',
          detail: `Realm ${REALM} is archived`,
        },
      ],
    });
  },

  "a run's direct-writer refusal is a 403 JSON:API error with its code": async (
    assert,
  ) => {
    let response = httpResponseFor(
      refusal({ code: 'not-a-direct-writer' }, 'the run may not continue'),
      { requestContext: context() },
    );
    assert.strictEqual(response.status, 403);
    assert.strictEqual(
      response.headers.get('content-type'),
      SupportedMimeType.JSONAPI,
    );
    assert.notOk(response.headers.get('x-boxel-realm-archived'));
    assert.strictEqual(response.headers.get('x-boxel-realm-url'), REALM);
    assert.deepEqual(await response.json(), {
      errors: [
        {
          status: '403',
          code: 'not-a-direct-writer',
          title: 'Forbidden',
          detail: 'the run may not continue',
        },
      ],
    });
  },

  'an OAuth refusal is a JSON error with its challenge, by reason': async (
    assert,
  ) => {
    let expected: {
      [code in Exclude<
        RefusalReasonCode,
        | 'authentication-required'
        | 'forbidden'
        | 'archived'
        | 'not-a-direct-writer'
        | 'http'
      >]: { status: number; error: string; challenge: string | null };
    } = {
      'token-not-in-header': {
        status: 400,
        error: 'invalid_request',
        challenge: 'Bearer error="invalid_request"',
      },
      'form-body-too-large': {
        status: 413,
        error: 'invalid_request',
        challenge: null,
      },
      'token-refused': {
        status: 401,
        error: 'invalid_token',
        challenge: `Bearer error="invalid_token", resource_metadata="${METADATA}"`,
      },
      'route-not-mapped': {
        status: 401,
        error: 'invalid_token',
        challenge: `Bearer error="invalid_token", resource_metadata="${METADATA}"`,
      },
      'insufficient-scope': {
        status: 403,
        error: 'insufficient_scope',
        challenge: `Bearer error="insufficient_scope", resource_metadata="${METADATA}", scope="boxel:read boxel:write"`,
      },
      'ceiling-exceeded': {
        status: 403,
        error: 'insufficient_scope',
        challenge: `Bearer error="insufficient_scope", resource_metadata="${METADATA}", scope="boxel:write"`,
      },
      'assume-user': {
        status: 401,
        error: 'invalid_token',
        challenge: `Bearer error="invalid_token", resource_metadata="${METADATA}"`,
      },
    };
    for (let [code, want] of Object.entries(expected)) {
      let response = httpResponseFor(
        refusal(SAMPLES[code as RefusalReasonCode]),
        { requestContext: context(), challenge },
      );
      assert.strictEqual(response.status, want.status, `${code}: status`);
      assert.strictEqual(
        response.headers.get('content-type'),
        SupportedMimeType.JSON,
        `${code}: content type`,
      );
      assert.strictEqual(
        response.headers.get('www-authenticate'),
        want.challenge,
        `${code}: challenge`,
      );
      assert.strictEqual(response.headers.get('x-boxel-realm-url'), REALM);
      assert.strictEqual(
        await response.text(),
        JSON.stringify({ error: want.error }),
        `${code}: body`,
      );
    }
  },

  'an OAuth refusal the resource words needs the challenge': async (assert) => {
    assert.throws(
      () =>
        httpResponseFor(refusal({ code: 'token-refused' }), {
          requestContext: context(),
        }),
      /needs the resource's challenge/,
    );
    assert.strictEqual(
      httpResponseFor(refusal({ code: 'token-not-in-header' }), {
        requestContext: context(),
      }).status,
      400,
      'one worded without the resource does not',
    );
  },

  'the escape hatch answers with the response it carries': async (assert) => {
    let carried = new Response('nothing here', { status: 404 });
    let response = httpResponseFor(
      refusal({ code: 'http', response: carried }),
      { requestContext: context() },
    );
    assert.strictEqual(response, carried);
  },

  'a published realm withholds stacks from a refusal as from any response':
    async (assert) => {
      let body = JSON.stringify({
        errors: [{ status: '403', code: 'archived', stack: 'at secret' }],
      });
      let response = httpResponseFor(
        refusal({ code: 'http', response: new Response(body) }),
        { requestContext: context() },
      );
      assert.strictEqual(
        await response.text(),
        body,
        'the escape hatch passes its response through untouched',
      );
      let archived = httpResponseFor(refusal({ code: 'archived' }, 'sealed'), {
        requestContext: context({
          realm: { url: REALM, isPublished: true } as Realm,
        }),
      });
      assert.strictEqual(archived.status, 403);
      assert.notOk(
        (await archived.text()).includes('stack'),
        'a worded refusal goes through createResponse, which strips stacks',
      );
    },

  'the mapper and its inverse round-trip every reason': async (assert) => {
    for (let code of REFUSAL_REASON_CODES) {
      let sample = refusal(SAMPLES[code], `refused: ${code}`);
      let forward = httpResponseFor(sample, {
        requestContext: context(),
        challenge,
      });
      let worded = await refusalFromHttpResponse(forward);
      if (code === 'http') {
        assert.strictEqual(
          worded,
          undefined,
          'the escape hatch has no wording of its own',
        );
        continue;
      }
      assert.ok(worded, `${code}: the inverse reads the response`);
      let readAs = WORDED_AS[code] ?? code;
      assert.strictEqual(worded!.reason.code, readAs, `${code}: reason`);
      let again = httpResponseFor(
        refusal(worded!.reason, worded!.message ?? sample.message),
        { requestContext: context(), challenge },
      );
      assert.deepEqual(
        await bytesOf(again),
        await bytesOf(forward),
        `${code}: the wording round-trips to the same bytes`,
      );
    }
  },

  'the inverse reads nothing into a response that is no refusal of the mapper':
    async (assert) => {
      let requestContext = context();
      for (let response of [
        new Response('ok', { status: 200 }),
        new Response('gone', { status: 404 }),
        new Response(JSON.stringify({ errors: [{ code: 'not-a-run' }] }), {
          status: 403,
          headers: { 'content-type': SupportedMimeType.JSONAPI },
        }),
        new Response(JSON.stringify({ errors: ['Request body is not json'] }), {
          status: 400,
          headers: { 'content-type': SupportedMimeType.JSON },
        }),
        new Response(JSON.stringify({ error: 'invalid_token' }), {
          status: 403,
          headers: { 'content-type': SupportedMimeType.JSON },
        }),
        httpResponseFor(refusal({ code: 'http', response: new Response() }), {
          requestContext,
        }),
      ]) {
        assert.strictEqual(
          await refusalFromHttpResponse(response),
          undefined,
          `${response.status} ${await response.clone().text()}`,
        );
      }
    },

  'a thrown refusal class has its reason, the subclass before its parent':
    async (assert) => {
      assert.deepEqual(reasonOfThrown(new AuthenticationError('no')), {
        code: 'authentication-required',
      });
      assert.deepEqual(reasonOfThrown(new CoarseAuthenticationRequired('no')), {
        code: 'authentication-required',
      });
      assert.deepEqual(reasonOfThrown(new AuthorizationError('no')), {
        code: 'forbidden',
      });
      assert.deepEqual(reasonOfThrown(new CoarsePermissionInsufficient('no')), {
        code: 'forbidden',
      });
      assert.deepEqual(reasonOfThrown(new RunActsAsNoDirectWriter('no')), {
        code: 'not-a-direct-writer',
      });
      assert.deepEqual(reasonOfThrown(new ArchivedRealmError('no')), {
        code: 'archived',
      });
      assert.strictEqual(reasonOfThrown(new Error('no')), undefined);
      assert.strictEqual(reasonOfThrown('no'), undefined);
    },

  'a thrown refusal becomes the value the context describes': async (
    assert,
  ) => {
    let refused = refusalOf(
      context({ authenticatedUser: READER }),
      'write',
      new CoarsePermissionInsufficient(
        'Insufficient permissions to perform this action',
      ),
    );
    assert.deepEqual(refused, {
      kind: 'insufficient',
      reason: { code: 'forbidden' },
      requester: { kind: 'user', bearer: READER, via: 'session', limits: {} },
      effectiveUser: READER,
      message: 'Insufficient permissions to perform this action',
    });
    let sealed = refusalOf(
      context({ authenticatedUser: WRITER }),
      'read',
      new ArchivedRealmError(`Realm ${REALM} is archived`),
    );
    assert.strictEqual(sealed?.kind, 'final');
    assert.deepEqual(sealed?.reason, { code: 'archived' });
    let nobody = refusalOf(
      context({ anonymous: true }),
      'read',
      new CoarseAuthenticationRequired('Missing Authorization header'),
    );
    assert.deepEqual(nobody, {
      kind: 'unauthenticated',
      reason: { code: 'authentication-required' },
      requester: { kind: 'anonymous' },
      message: 'Missing Authorization header',
    });
    assert.strictEqual(
      refusalOf(context(), 'read', new Error('boom')),
      undefined,
      'an error that is no refusal is not one',
    );
  },
} as SharedTests<{}>);

export default tests;
