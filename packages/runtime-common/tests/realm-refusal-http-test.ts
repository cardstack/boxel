import type { SharedTests } from '../helpers/index.ts';
import type { RealmPermissions } from '../index.ts';
import type { Realm, RequestContext } from '../realm.ts';
import {
  CardError,
  badRequest,
  notAcceptable,
  notFound,
  responseWithError,
  serializableError,
  systemError,
} from '../error.ts';
import { rri } from '../realm-identifiers.ts';
import {
  ATOMIC_WRITE_FAILED,
  AtomicWriteFailure,
} from '../realm-procedures/procedures/atomic-write.ts';
import { refusalOf, refusalOfThrown } from '../realm-procedures/clearance.ts';
import {
  httpResponseFor,
  refusalFromHttpResponse,
  type ChallengeWording,
} from '../realm-procedures/http.ts';
import {
  REFUSAL_REASON_CODES,
  declined,
  reasonOfThrown,
  type Refusal,
  type RefusalReason,
  type RefusalReasonCode,
  type ShownAs,
} from '../realm-procedures/refusal.ts';
import { disclose } from '../realm-procedures/disclose.ts';
import {
  ArchivedRealmError,
  AuthenticationError,
  AuthorizationError,
  SupportedMimeType,
} from '../router.ts';
import { withDisclosure } from '../realm-procedures/disclose.ts';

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
  return withDisclosure({
    realm: { url: REALM, isPublished: false } as Realm,
    permissions: { ...ROWS },
    ...fields,
  });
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
    refusal: true,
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
  'run-write-not-staged': { code: 'run-write-not-staged' },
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
  'invalid-input': { code: 'invalid-input' },
  'not-found': { code: 'not-found', id: `${REALM}missing/` },
  conflict: { code: 'conflict' },
  'already-exists': { code: 'already-exists', id: `${REALM}` },
  unprocessable: { code: 'unprocessable' },
  'too-early': { code: 'too-early' },
  'card-write-refused': {
    code: 'card-write-refused',
    error: {
      status: 412,
      title: 'Precondition Failed',
      detail: `PATCH of ${REALM}person-1 requires the card to match If-Match: "x", and it does not`,
      id: `${REALM}person-1`,
    },
  },
  'file-write-refused': {
    code: 'file-write-refused',
    error: {
      as: 'error',
      status: 413,
      title: 'Payload Too Large',
      detail:
        'File size (6000000 bytes) exceeds maximum allowed size (5242880 bytes)',
    },
  },
  'atomic-write-refused': {
    code: 'atomic-write-refused',
    refused: {
      as: 'errors',
      status: 409,
      errors: [
        {
          title: 'Resource already exists',
          detail: 'Resource person.gts already exists',
          status: 409,
        },
      ],
      alreadyExists: ['person.gts'],
    },
  },
  'run-staged': { code: 'run-staged', id: `${REALM}_indexing-errors` },
  'not-a-run': { code: 'not-a-run', title: 'Forbidden' },
  'invalid-automation-query': { code: 'invalid-automation-query' },
  'run-refused': {
    code: 'run-refused',
    error: {
      status: 409,
      code: 'overlay-changed',
      title: 'Conflict',
      detail: 'The run staged another write while its commit was starting',
    },
  },
  'index-unavailable': { code: 'index-unavailable' },
  'rate-limited': { code: 'rate-limited', retryAfterSeconds: 7 },
  'count-unavailable': { code: 'count-unavailable' },
  overloaded: { code: 'overloaded', retryAfterSeconds: 1 },
  'operation-refused': {
    code: 'operation-refused',
    error: {
      status: 404,
      code: 'unknown-operation',
      title: 'Unknown operation',
      detail: 'the type declares no operation "missing"',
    },
  },
  'operations-refused': {
    code: 'operations-refused',
    error: {
      status: 400,
      code: 'invalid-params',
      title: 'Invalid operations envelope',
      detail: 'the request body is not valid JSON',
    },
  },
  'invalid-query': { code: 'invalid-query' },
  'invalid-capability-check': {
    code: 'invalid-capability-check',
    error: {
      status: 400,
      code: 'invalid-params',
      title: 'Invalid capability check',
      detail: 'the request body is not valid JSON',
    },
  },
  'empty-lint-source': { code: 'empty-lint-source' },
  'connect-session-dead': {
    code: 'connect-session-dead',
    connectStatus: 'sign-in-again',
  },
  'render-credential-unavailable': { code: 'render-credential-unavailable' },
};

// No refusal carries a response: no reason, mask or field of a refusal holds
// one, so whatever answers a refusal words it from the value. A field added
// that holds a response fails to compile here.
type FieldsHoldingAResponse<T> = T extends unknown
  ? { [K in keyof T]-?: T[K] extends Response ? K : never }[keyof T]
  : never;
const noRefusalCarriesAResponse: [
  | FieldsHoldingAResponse<RefusalReason>
  | FieldsHoldingAResponse<ShownAs>
  | FieldsHoldingAResponse<Refusal>,
] extends [never]
  ? true
  : never = true;
void noRefusalCarriesAResponse;

// The reasons the inverse never reads: a malformed or missing target, worded
// as the route words its own 400 and 404, what a procedure's work refuses of
// the call, worded as the route words its own 409, 422 and 425, a card
// write's own refusal, worded as the card routes word theirs, a file write's
// own refusal, worded as the file write routes word theirs, an empty lint
// source, worded as the lint route's own 400, a run
// refused a report for what it staged, worded as the route's own 406, the
// run routes' and automation views' refusals, worded as those routes word
// theirs, and the index being unavailable, worded as any failure's 500, which
// the inverse cannot tell from a route's answer.
const NOT_READ_BACK = new Set<RefusalReasonCode>([
  'invalid-input',
  'not-found',
  'conflict',
  'already-exists',
  'unprocessable',
  'too-early',
  'atomic-write-refused',
  'card-write-refused',
  'file-write-refused',
  'run-staged',
  'index-unavailable',
  'overloaded',
  'operation-refused',
  'operations-refused',
  'invalid-query',
  'invalid-capability-check',
  'empty-lint-source',
  'not-a-run',
  'invalid-automation-query',
  'run-refused',
]);

// The reasons whose response carries the refusal's message: as its text
// body, or as the JSON:API error's `detail`. An OAuth refusal's body is only
// its `error`.
const CARRIES_MESSAGE = new Set<RefusalReasonCode>([
  'authentication-required',
  'forbidden',
  'archived',
  'not-a-direct-writer',
  'render-credential-unavailable',
  'run-write-not-staged',
]);

// The reasons the HTTP wording does not tell apart, and which one the
// inverse reads such a response as.
const WORDED_AS: Partial<Record<RefusalReasonCode, RefusalReasonCode>> = {
  'route-not-mapped': 'token-refused',
  'assume-user': 'token-refused',
  'ceiling-exceeded': 'insufficient-scope',
};

function headerNames(headers: Headers): string[] {
  let names: string[] = [];
  headers.forEach((_value, name) => names.push(name));
  return names.sort();
}

async function bytesOf(response: Response) {
  let headers: Record<string, string> = {};
  response.headers.forEach((value, name) => {
    headers[name] = value;
  });
  return {
    status: response.status,
    headers: Object.fromEntries(Object.entries(headers).sort()),
    body: await response.clone().text(),
  };
}

// As `bytesOf`, with each error's stack left out of the body: an error
// response carries the stack of the call that built it, which differs between
// any two call sites however alike their answers are.
async function bytesWithoutStacksOf(response: Response) {
  let bytes = await bytesOf(response);
  let body = JSON.parse(bytes.body) as { errors?: { stack?: unknown }[] };
  for (let error of body.errors ?? []) {
    delete error.stack;
  }
  return { ...bytes, body: JSON.stringify(body) };
}

const tests = Object.freeze({
  'a dead connect session is a 401 JSON:API error that tells the site its status':
    async (assert) => {
      let response = httpResponseFor(
        refusal(
          { code: 'connect-session-dead', connectStatus: 'signed-out' },
          'connect session is dead: its connection has ended',
        ),
        { requestContext: context() },
      );
      assert.strictEqual(response.status, 401);
      let body = (await response.json()) as {
        errors: { code: string; meta: { connectStatus: string } }[];
      };
      assert.strictEqual(body.errors[0]!.code, 'connect-session-dead');
      assert.strictEqual(body.errors[0]!.meta.connectStatus, 'signed-out');
    },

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
        headerNames(response.headers),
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

  "a run's staged-write refusal is a 403 JSON:API error with its code": async (
    assert,
  ) => {
    let response = httpResponseFor(
      refusal(
        { code: 'run-write-not-staged' },
        'an automation run may not remove person-1.json: it may only read this realm',
      ),
      { requestContext: context() },
    );
    assert.strictEqual(response.status, 403);
    assert.strictEqual(
      response.headers.get('content-type'),
      SupportedMimeType.JSONAPI,
    );
    assert.deepEqual(await response.json(), {
      errors: [
        {
          status: '403',
          code: 'run-write-not-staged',
          title: 'Forbidden',
          detail:
            'an automation run may not remove person-1.json: it may only read this realm',
        },
      ],
    });
  },

  "a run route's refusal is worded as the run routes word theirs": async (
    assert,
  ) => {
    let bodyOf = async (reason: RefusalReason, message: string) => {
      let response = httpResponseFor(refusal(reason, message), {
        requestContext: context(),
      });
      return {
        status: response.status,
        type: response.headers.get('content-type'),
        body: await response.text(),
      };
    };
    // A route that titles its call refusal says so; one that doesn't
    // carries no title.
    assert.deepEqual(
      await bodyOf({ code: 'not-a-run', title: 'Forbidden' }, 'Only a run'),
      {
        status: 403,
        type: SupportedMimeType.JSONAPI,
        body: '{"errors":[{"status":"403","code":"not-a-run","title":"Forbidden","detail":"Only a run"}]}',
      },
    );
    assert.deepEqual(await bodyOf({ code: 'not-a-run' }, 'Only a run'), {
      status: 403,
      type: SupportedMimeType.JSONAPI,
      body: '{"errors":[{"status":"403","code":"not-a-run","detail":"Only a run"}]}',
    });
    assert.deepEqual(
      await bodyOf(
        {
          code: 'run-refused',
          error: { status: 413, code: 'too-large', detail: 'Too big' },
        },
        'Too big',
      ),
      {
        status: 413,
        type: SupportedMimeType.JSONAPI,
        body: '{"errors":[{"status":"413","code":"too-large","detail":"Too big"}]}',
      },
    );
    assert.deepEqual(
      await bodyOf({ code: 'invalid-automation-query' }, 'Name an automation'),
      {
        status: 400,
        type: SupportedMimeType.JSON,
        body: '{"errors":[{"status":"400","detail":"Name an automation"}]}',
      },
    );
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
        | 'run-write-not-staged'
        | 'invalid-input'
        | 'not-found'
        | 'conflict'
        | 'already-exists'
        | 'unprocessable'
        | 'atomic-write-refused'
        | 'too-early'
        | 'card-write-refused'
        | 'file-write-refused'
        | 'run-staged'
        | 'not-a-run'
        | 'invalid-automation-query'
        | 'run-refused'
        | 'index-unavailable'
        | 'rate-limited'
        | 'count-unavailable'
        | 'overloaded'
        | 'operation-refused'
        | 'operations-refused'
        | 'invalid-query'
        | 'invalid-capability-check'
        | 'empty-lint-source'
        | 'connect-session-dead'
        | 'render-credential-unavailable'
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

  'a malformed target is the route’s own 400, and a missing one its 404':
    async (assert) => {
      let requestContext = context();
      assert.deepEqual(
        await bytesWithoutStacksOf(
          httpResponseFor(
            refusal({ code: 'invalid-input' }, 'that is not a URL'),
            { requestContext },
          ),
        ),
        await bytesWithoutStacksOf(
          badRequest({ message: 'that is not a URL', requestContext }),
        ),
      );
      let url = `${REALM}missing/`;
      assert.deepEqual(
        await bytesWithoutStacksOf(
          httpResponseFor(
            refusal({ code: 'not-found', id: url }, `Could not find ${url}`),
            { requestContext },
          ),
        ),
        await bytesWithoutStacksOf(notFound(new Request(url), requestContext)),
      );
    },

  'what the work refuses of the call is the realm’s own error, at its status':
    async (assert) => {
      let requestContext = context();
      for (let [reason, status, title] of [
        [{ code: 'conflict' }, 409, 'Conflict'],
        [{ code: 'unprocessable' }, 422, 'Unprocessable Entity'],
        [{ code: 'too-early' }, 425, 'Too Early'],
      ] as const) {
        let { code } = reason;
        let response = httpResponseFor(refusal(reason, `refused: ${code}`), {
          requestContext,
        });
        assert.strictEqual(response.status, status, `${code}: status`);
        assert.deepEqual(
          await bytesWithoutStacksOf(response),
          await bytesWithoutStacksOf(
            responseWithError(
              new CardError(`refused: ${code}`, { status, title }),
              requestContext,
            ),
          ),
          `${code}: worded as the realm words an error`,
        );
      }
    },

  'a create of what is already there is the realm’s 409, naming it': async (
    assert,
  ) => {
    let requestContext = context();
    let id = `${REALM}notes/`;
    let response = httpResponseFor(
      refusal({ code: 'already-exists', id }, `${id} already exists`),
      { requestContext },
    );
    assert.strictEqual(response.status, 409);
    assert.deepEqual(
      await bytesWithoutStacksOf(response),
      await bytesWithoutStacksOf(
        responseWithError(
          new CardError(`${id} already exists`, {
            status: 409,
            title: 'Resource already exists',
            id,
          }),
          requestContext,
        ),
      ),
    );
  },

  'a run refused a report for what it staged is the route’s own 406': async (
    assert,
  ) => {
    let requestContext = context();
    let url = `${REALM}_indexing-errors?x=1`;
    let message = 'indexing errors unavailable: this run has staged files';
    let response = httpResponseFor(
      refusal({ code: 'run-staged', id: url }, message),
      { requestContext },
    );
    assert.strictEqual(response.status, 406);
    assert.deepEqual(
      await bytesWithoutStacksOf(response),
      await bytesWithoutStacksOf(
        notAcceptable(new Request(url), requestContext, message),
      ),
    );
  },

  'a card write’s own refusal is the CardError the card routes answer': async (
    assert,
  ) => {
    let requestContext = context();
    let id = `${REALM}person-1`;
    let detail = 'the card changed under the write';
    let response = httpResponseFor(
      refusal(
        {
          code: 'card-write-refused',
          error: { status: 412, title: 'Precondition Failed', detail, id },
        },
        detail,
      ),
      { requestContext },
    );
    assert.strictEqual(response.status, 412);
    assert.deepEqual(
      await bytesWithoutStacksOf(response),
      await bytesWithoutStacksOf(
        responseWithError(
          new CardError(detail, {
            status: 412,
            title: 'Precondition Failed',
            id,
          }),
          requestContext,
        ),
      ),
    );
    // A refusal about a side-loaded card names it, and carries its resource.
    let included = {
      lid: 'pet-1',
      adoptsFrom: { module: './pet', name: 'Pet' },
    };
    let sideLoaded = new CardError('the linked card conflicts', {
      status: 409,
      title: 'Conflict',
    });
    sideLoaded.meta = { included };
    assert.deepEqual(
      await bytesWithoutStacksOf(
        httpResponseFor(
          refusal(
            {
              code: 'card-write-refused',
              error: {
                status: 409,
                title: 'Conflict',
                detail: 'the linked card conflicts',
                included,
              },
            },
            'the linked card conflicts',
          ),
          { requestContext },
        ),
      ),
      await bytesWithoutStacksOf(responseWithError(sideLoaded, requestContext)),
    );
  },

  'a file write’s own refusal is answered in the form the file write routes answer it in':
    async (assert) => {
      let requestContext = context();
      // The realm's own error: the `CardError` the routes threw, with what it
      // says beside its message.
      let detail = 'An app connected with OAuth may not change the policy';
      let thrown = new CardError(detail, { status: 403, title: 'Forbidden' });
      thrown.meta = { path: 'realm-policy.json' };
      assert.deepEqual(
        await bytesWithoutStacksOf(
          httpResponseFor(
            refusal(
              {
                code: 'file-write-refused',
                error: {
                  as: 'error',
                  status: 403,
                  title: 'Forbidden',
                  detail,
                  meta: { path: 'realm-policy.json' },
                },
              },
              detail,
            ),
            { requestContext },
          ),
        ),
        await bytesWithoutStacksOf(responseWithError(thrown, requestContext)),
      );
      // An automation run's write the run's commit would refuse: a JSON:API
      // error naming the commit's code.
      let staged = httpResponseFor(
        refusal(
          {
            code: 'file-write-refused',
            error: {
              as: 'run-error',
              status: 413,
              title: 'Payload Too Large',
              detail: 'File size exceeds maximum allowed size (5 bytes)',
              code: 'payload-too-large',
            },
          },
          'File size exceeds maximum allowed size (5 bytes)',
        ),
        { requestContext },
      );
      assert.strictEqual(staged.status, 413);
      assert.strictEqual(
        staged.headers.get('content-type'),
        SupportedMimeType.JSONAPI,
      );
      assert.deepEqual(await staged.json(), {
        errors: [
          {
            status: '413',
            code: 'payload-too-large',
            title: 'Payload Too Large',
            detail: 'File size exceeds maximum allowed size (5 bytes)',
          },
        ],
      });
      // A run that is no longer running: its detail alone.
      let notRunning = httpResponseFor(
        refusal(
          {
            code: 'file-write-refused',
            error: {
              as: 'text',
              status: 401,
              detail: 'The automation run is not running',
            },
          },
          'The automation run is not running',
        ),
        { requestContext },
      );
      assert.strictEqual(notRunning.status, 401);
      assert.strictEqual(
        await notRunning.text(),
        'The automation run is not running',
      );
    },

  // A batch that fails for a reason of the server's is answered to every
  // transport but the route in words of its own: what the server said stays
  // with the route's `Write Error`.
  'an atomic batch’s failure is worded for its caller, and keeps what the server said for the route':
    async (assert) => {
      let raised = 'ENOSPC: no space left on device';
      let failure = new AtomicWriteFailure(500, raised);
      assert.strictEqual(failure.status, 500);
      assert.strictEqual(failure.message, ATOMIC_WRITE_FAILED);
      assert.strictEqual(failure.serverMessage, raised);
      let busy = new CardError('The index is busy', { status: 503 });
      busy.meta = { retryAfterSeconds: 5 };
      let carded = new AtomicWriteFailure(503, busy.message, busy);
      assert.strictEqual(carded.message, ATOMIC_WRITE_FAILED);
      assert.strictEqual(carded.cardError, busy);
      assert.deepEqual(carded.detail.meta, { retryAfterSeconds: 5 });
    },
  'an atomic batch’s own refusal is in the words /_atomic answers with': async (
    assert,
  ) => {
    let requestContext = context();
    // The batch's checks: a JSON:API errors document, each error as worded.
    let errors = [
      {
        title: 'Resource already exists',
        detail: 'Resource person.gts already exists',
        status: 409,
      },
      {
        title: 'Resource does not exist',
        detail: 'Resource pet.gts does not exist',
        status: 404,
      },
    ];
    let checked = httpResponseFor(
      refusal(
        {
          code: 'atomic-write-refused',
          refused: { as: 'errors', status: 404, errors },
        },
        'refused',
      ),
      { requestContext },
    );
    assert.strictEqual(checked.status, 404);
    assert.strictEqual(
      checked.headers.get('content-type'),
      SupportedMimeType.JSONAPI,
    );
    assert.deepEqual(await checked.json(), { errors });

    // A card error the write raised: the realm's error document for it, with
    // its message as `detail`, and `Retry-After` where it says when.
    let raised = new CardError('Resource person.json uses Person', {
      status: 429,
      title: 'Too Many Requests',
    });
    raised.meta = { retryAfterSeconds: 3 };
    let cardError = httpResponseFor(
      refusal(
        {
          code: 'atomic-write-refused',
          refused: {
            as: 'card-error',
            status: 429,
            title: 'Too Many Requests',
            body: { ...serializableError(raised), detail: raised.message },
            retryAfterSeconds: 3,
          },
        },
        raised.message,
      ),
      { requestContext },
    );
    assert.deepEqual(
      await bytesOf(cardError),
      await bytesOf(
        responseWithError(
          { ...serializableError(raised), detail: raised.message },
          raised,
          requestContext,
        ),
      ),
    );
    assert.strictEqual(cardError.headers.get('retry-after'), '3');

    // A card error the batch's own checks raise, such as a file over the
    // realm's size limit: the realm's error document for it alone, as the
    // realm answers any card error.
    let tooLarge = new CardError('card is too large', {
      status: 413,
      title: 'Payload Too Large',
    });
    assert.deepEqual(
      await bytesOf(
        httpResponseFor(
          refusal(
            {
              code: 'atomic-write-refused',
              refused: {
                as: 'card-error',
                status: 413,
                title: 'Payload Too Large',
                body: serializableError(tooLarge),
              },
            },
            tooLarge.message,
          ),
          { requestContext },
        ),
      ),
      await bytesOf(responseWithError(tooLarge, requestContext)),
    );

    // A run whose row no longer lets it write.
    let stopped = httpResponseFor(
      refusal(
        {
          code: 'atomic-write-refused',
          refused: { as: 'run-not-running' },
        },
        'The automation run is not running',
      ),
      { requestContext },
    );
    assert.strictEqual(stopped.status, 401);
    assert.strictEqual(
      await stopped.text(),
      'The automation run is not running',
    );
  },

  'a malformed request names the card it is about': async (assert) => {
    let requestContext = context();
    assert.deepEqual(
      await bytesWithoutStacksOf(
        httpResponseFor(
          refusal(
            { code: 'invalid-input', id: `${REALM}person-1`, lid: 'x' },
            'Invalid document',
          ),
          { requestContext },
        ),
      ),
      await bytesWithoutStacksOf(
        badRequest({
          message: 'Invalid document',
          requestContext,
          id: `${REALM}person-1`,
          lid: 'x',
        }),
      ),
    );
  },

  'the index being unavailable is the realm’s 500 with the message': async (
    assert,
  ) => {
    let requestContext = context();
    assert.deepEqual(
      await bytesWithoutStacksOf(
        httpResponseFor(
          refusal(
            { code: 'index-unavailable' },
            'search index is not available',
          ),
          { requestContext },
        ),
      ),
      await bytesWithoutStacksOf(
        systemError({
          requestContext,
          message: 'search index is not available',
        }),
      ),
    );
  },

  'a turned-away anonymous caller is told when to try again': async (
    assert,
  ) => {
    let limited = httpResponseFor(
      refusal({ code: 'rate-limited', retryAfterSeconds: 7 }),
      { requestContext: context() },
    );
    assert.strictEqual(limited.status, 429);
    assert.strictEqual(limited.headers.get('retry-after'), '7');
    assert.strictEqual(
      limited.headers.get('content-type'),
      SupportedMimeType.JSONAPI,
    );
    assert.strictEqual(limited.headers.get('x-boxel-realm-url'), REALM);
    let limitedBody = (await limited.json()) as {
      errors: { code: string; meta: unknown }[];
    };
    assert.strictEqual(limitedBody.errors[0].code, 'rate-limited');
    assert.deepEqual(limitedBody.errors[0].meta, { retryAfterSeconds: 7 });

    let uncounted = httpResponseFor(refusal({ code: 'count-unavailable' }), {
      requestContext: context(),
    });
    assert.strictEqual(uncounted.status, 503);
    assert.ok(uncounted.headers.get('retry-after'));
    let uncountedBody = (await uncounted.json()) as {
      errors: { code: string }[];
    };
    assert.strictEqual(uncountedBody.errors[0].code, 'rate-limit-unavailable');
  },

  'an operations batch’s own refusal is the envelope’s errors document, never cached, saying when to come back for a limit':
    async (assert) => {
      let refused = httpResponseFor(refusal(SAMPLES['operations-refused']), {
        requestContext: context(),
      });
      assert.strictEqual(refused.status, 400);
      assert.strictEqual(
        refused.headers.get('content-type'),
        SupportedMimeType.BoxelOperations,
      );
      assert.strictEqual(refused.headers.get('cache-control'), 'no-store');
      assert.strictEqual(refused.headers.get('retry-after'), null);
      assert.deepEqual(
        await refused.json(),
        {
          errors: [(SAMPLES['operations-refused'] as { error: unknown }).error],
        },
        'the batch’s error, whole, so a client reads its code and entry',
      );

      let notReady = httpResponseFor(
        refusal({
          code: 'operations-refused',
          error: {
            status: 503,
            code: 'definition-not-ready',
            title: 'Definition not ready',
            detail: 'the type is still being built',
            meta: { retryAfterSeconds: 3 },
          },
        }),
        { requestContext: context() },
      );
      assert.strictEqual(notReady.status, 503);
      assert.strictEqual(notReady.headers.get('retry-after'), '3');
    },

  'a search’s own refusals are its error bodies, at their status': async (
    assert,
  ) => {
    let refused = httpResponseFor(refusal(SAMPLES['operation-refused']), {
      requestContext: context(),
    });
    assert.strictEqual(refused.status, 404);
    assert.strictEqual(
      refused.headers.get('content-type'),
      SupportedMimeType.CardJson,
    );
    assert.strictEqual(refused.headers.get('x-boxel-realm-url'), REALM);
    assert.deepEqual(
      await refused.json(),
      {
        errors: [(SAMPLES['operation-refused'] as { error: unknown }).error],
      },
      'the operation’s error, whole, so a client reads its code',
    );

    let malformed = httpResponseFor(
      refusal({ code: 'invalid-query' }, 'filter must be an object'),
      { requestContext: context() },
    );
    assert.strictEqual(malformed.status, 400);
    assert.strictEqual(
      malformed.headers.get('content-type'),
      SupportedMimeType.CardJson,
    );
    assert.deepEqual(await malformed.json(), {
      errors: [
        {
          status: '400',
          title: 'Invalid Query',
          message: 'filter must be an object',
        },
      ],
    });

    let check = httpResponseFor(refusal(SAMPLES['invalid-capability-check']), {
      requestContext: context(),
    });
    assert.strictEqual(check.status, 400);
    assert.strictEqual(
      check.headers.get('content-type'),
      SupportedMimeType.JSON,
    );
    assert.strictEqual(check.headers.get('cache-control'), 'no-store');
    assert.strictEqual(
      await check.text(),
      JSON.stringify(
        {
          errors: [
            {
              status: 400,
              code: 'invalid-params',
              title: 'Invalid capability check',
              detail: 'the request body is not valid JSON',
            },
          ],
        },
        null,
        2,
      ),
      'the error, whole, as the capability check route words its answers',
    );

    let empty = httpResponseFor(
      refusal(SAMPLES['empty-lint-source'], 'Empty source code provided'),
      { requestContext: context() },
    );
    assert.strictEqual(empty.status, 400);
    assert.strictEqual(
      empty.headers.get('content-type'),
      SupportedMimeType.JSON,
    );
    assert.strictEqual(
      await empty.text(),
      JSON.stringify({ error: 'Empty source code provided' }),
      'the message as the error, as the lint route words its answers',
    );
  },

  'a refusal Disclose masks is worded by its mask, whatever its reason': async (
    assert,
  ) => {
    let requestContext = context();
    let url = `${REALM}hidden/`;
    for (let reason of [
      SAMPLES.forbidden,
      SAMPLES['authentication-required'],
    ]) {
      let notThere = httpResponseFor(
        disclose(refusal(reason, 'the ACL refused'), {
          as: 'not-found',
          id: url,
        }),
        { requestContext },
      );
      assert.deepEqual(
        await bytesWithoutStacksOf(notThere),
        await bytesWithoutStacksOf(notFound(new Request(url), requestContext)),
        `${reason.code} shown as not-found: the realm's own 404`,
      );
      assert.notOk(
        (await notThere.clone().text()).includes('the ACL refused'),
        "the masked refusal's own message is not shown",
      );

      let signIn = httpResponseFor(
        disclose(refusal(reason, 'the ACL refused'), { as: 'sign-in' }),
        { requestContext },
      );
      assert.strictEqual(signIn.status, 401);
      assert.strictEqual(
        signIn.headers.get('content-type'),
        SupportedMimeType.JSONAPI,
      );
      assert.strictEqual(signIn.headers.get('x-boxel-realm-url'), REALM);
      assert.deepEqual(await signIn.json(), {
        errors: [
          {
            status: 401,
            code: 'actor-required',
            title: 'Authentication required',
            detail: 'Missing Authorization header',
          },
        ],
      });

      let discovery = httpResponseFor(
        disclose(refusal(reason, 'the ACL refused'), { as: 'discovery' }),
        { requestContext },
      );
      assert.strictEqual(discovery.status, 200);
      assert.strictEqual(await discovery.text(), '');
      assert.strictEqual(discovery.headers.get('x-boxel-realm-url'), REALM);
    }
  },

  'Disclose keeps the decision it masks': async (assert) => {
    let decided = refusal({ code: 'forbidden' }, 'the ACL refused');
    let masked = disclose(decided, { as: 'not-found', id: `${REALM}x` });
    assert.deepEqual(masked.reason, decided.reason);
    assert.strictEqual(masked.kind, decided.kind);
    assert.strictEqual(masked.message, decided.message);
    assert.deepEqual(masked.shown, { as: 'not-found', id: `${REALM}x` });
    assert.notOk(decided.shown, 'the refusal it was given is left as it was');
  },

  'the mapper and its inverse round-trip every reason': async (assert) => {
    for (let code of REFUSAL_REASON_CODES) {
      let sample = refusal(SAMPLES[code], `refused: ${code}`);
      let forward = httpResponseFor(sample, {
        requestContext: context(),
        challenge,
      });
      let worded = await refusalFromHttpResponse(forward);
      if (NOT_READ_BACK.has(code)) {
        assert.strictEqual(
          worded,
          undefined,
          `${code}: the inverse reads nothing into it`,
        );
        continue;
      }
      assert.ok(worded, `${code}: the inverse reads the response`);
      let readAs = WORDED_AS[code] ?? code;
      assert.strictEqual(worded!.reason.code, readAs, `${code}: reason`);
      assert.strictEqual(
        worded!.message,
        CARRIES_MESSAGE.has(code) ? sample.message : undefined,
        `${code}: the message, where the bytes carry one`,
      );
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

  'the mapper and its inverse round-trip the sign-in mask': async (assert) => {
    let forward = httpResponseFor(
      disclose(refusal({ code: 'authentication-required' }), {
        as: 'sign-in',
      }),
      { requestContext: context() },
    );
    let worded = await refusalFromHttpResponse(forward);
    assert.deepEqual(worded, {
      reason: { code: 'authentication-required' },
      shown: { as: 'sign-in' },
    });
    let again = httpResponseFor(
      disclose(refusal(worded!.reason), worded!.shown!),
      { requestContext: context() },
    );
    assert.deepEqual(await bytesOf(again), await bytesOf(forward));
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
        httpResponseFor(
          disclose(refusal({ code: 'forbidden' }), { as: 'discovery' }),
          { requestContext },
        ),
        httpResponseFor(
          disclose(refusal({ code: 'forbidden' }), {
            as: 'not-found',
            id: `${REALM}x`,
          }),
          { requestContext },
        ),
      ]) {
        assert.strictEqual(
          await refusalFromHttpResponse(response),
          undefined,
          `${response.status} ${await response.clone().text()}`,
        );
      }
    },

  'a thrown refusal class has its reason': async (assert) => {
    assert.deepEqual(reasonOfThrown(new AuthenticationError('no')), {
      code: 'authentication-required',
    });
    assert.deepEqual(reasonOfThrown(new AuthorizationError('no')), {
      code: 'forbidden',
    });
    assert.deepEqual(reasonOfThrown(new ArchivedRealmError('no')), {
      code: 'archived',
    });
    assert.strictEqual(reasonOfThrown(new Error('no')), undefined);
    assert.strictEqual(reasonOfThrown('no'), undefined);
  },

  'an ACL decline becomes the value the context describes': async (assert) => {
    let refused = refusalOf(
      context({ authenticatedUser: READER }),
      'write',
      declined(
        'acl-insufficient',
        'Insufficient permissions to perform this action',
      ),
    );
    assert.deepEqual(refused, {
      refusal: true,
      kind: 'insufficient',
      reason: { code: 'forbidden' },
      requester: { kind: 'user', bearer: READER, via: 'session', limits: {} },
      effectiveUser: READER,
      message: 'Insufficient permissions to perform this action',
    });
    let nobody = refusalOf(
      context({ anonymous: true }),
      'read',
      declined('acl-unauthenticated', 'Missing Authorization header'),
    );
    assert.deepEqual(nobody, {
      refusal: true,
      kind: 'unauthenticated',
      reason: { code: 'authentication-required' },
      requester: { kind: 'anonymous' },
      message: 'Missing Authorization header',
    });
  },

  'a thrown refusal class becomes the value the context describes': async (
    assert,
  ) => {
    let sealed = refusalOfThrown(
      context({ authenticatedUser: WRITER }),
      'read',
      new ArchivedRealmError(`Realm ${REALM} is archived`),
    );
    assert.strictEqual(sealed?.kind, 'final');
    assert.deepEqual(sealed?.reason, { code: 'archived' });
    assert.strictEqual(
      refusalOfThrown(context(), 'read', new Error('boom')),
      undefined,
      'an error that is no refusal is not one',
    );
  },

  'a credential the realm cannot accept is a final refusal with its reason':
    async (assert) => {
      let expired = refusalOf(
        context(),
        'read',
        declined('authentication', 'Token expired'),
      );
      assert.deepEqual(expired, {
        refusal: true,
        kind: 'final',
        reason: { code: 'authentication-required' },
        requester: { kind: 'unidentified' },
        message: 'Token expired',
      });
      let readOnly = refusalOf(
        context({ authenticatedUser: READER }),
        'write',
        declined('authorization', 'Delegated sessions are read-only'),
      );
      assert.deepEqual(readOnly, {
        refusal: true,
        kind: 'final',
        reason: { code: 'forbidden' },
        requester: {
          kind: 'user',
          bearer: READER,
          via: 'session',
          limits: {},
        },
        effectiveUser: READER,
        message: 'Delegated sessions are read-only',
      });
    },

  'a declined administer call is a final forbidden refusal, whoever asked':
    async (assert) => {
      let refused = refusalOf(
        context({ authenticatedUser: WRITER }),
        'administer',
        declined(
          'acl-insufficient',
          'Insufficient permissions to perform this action',
        ),
      );
      assert.strictEqual(refused?.kind, 'final');
      assert.deepEqual(refused?.reason, { code: 'forbidden' });
      assert.strictEqual(refused?.effectiveUser, WRITER);
    },

  "a run's direct-writer refusal is final with its own reason": async (
    assert,
  ) => {
    let refused = refusalOf(
      context(),
      'write',
      declined('not-a-direct-writer', 'the run may not continue'),
    );
    assert.strictEqual(refused?.kind, 'final');
    assert.deepEqual(refused?.reason, { code: 'not-a-direct-writer' });
    assert.strictEqual(refused?.message, 'the run may not continue');
  },

  'a run refused at admission is still the run its token names': async (
    assert,
  ) => {
    // The pipeline records a run on the context only once it is admitted, so
    // a refusal made while admitting it carries the run itself.
    let run = {
      kind: 'run' as const,
      bearer: WRITER,
      run: {
        id: 'run-1',
        attempt: 2,
        automationId: rri(`${REALM}Automation/nightly`),
      },
    };
    let ended = refusalOf(
      context(),
      'write',
      declined('not-a-direct-writer', 'the run may not continue', {
        requester: run,
        effectiveUser: WRITER,
      }),
    );
    assert.deepEqual(ended, {
      refusal: true,
      kind: 'final',
      reason: { code: 'not-a-direct-writer' },
      requester: run,
      effectiveUser: WRITER,
      message: 'the run may not continue',
    });
    // Before the run's row is read, the token names the run and its person
    // but not the automation card.
    let { automationId: _card, ...fromToken } = run.run;
    let notRunning = refusalOf(
      context(),
      'read',
      declined('authentication', 'The automation run is not running', {
        requester: { ...run, run: fromToken },
        effectiveUser: WRITER,
      }),
    );
    assert.deepEqual(notRunning?.requester, { ...run, run: fromToken });
    assert.strictEqual(notRunning?.effectiveUser, WRITER);
    assert.strictEqual(notRunning?.kind, 'final');
    // The identity the refusal carries wins over the context's.
    let elsewhere = refusalOf(
      context({ authenticatedUser: READER }),
      'write',
      declined('authorization', 'An automation run may only read this realm', {
        requester: run,
        effectiveUser: WRITER,
      }),
    );
    assert.deepEqual(elsewhere?.requester, run);
    assert.strictEqual(elsewhere?.effectiveUser, WRITER);
  },
} as SharedTests<{}>);

export default tests;
