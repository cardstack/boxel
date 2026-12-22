import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import {
  baseFileRef,
  FILEDEF_CODE_REF_BY_EXTENSION,
  FilterRefersToNonexistentTypeError,
  realmPolicyRef,
  rri,
  type CodeRef,
  type CompiledRealmPolicy,
  type Definition,
  type FieldDefinition,
  type IndexedInstanceSource,
  type ResolvedCodeRef,
} from '@cardstack/runtime-common';
import {
  AnonymousRequest,
  checkCapabilities,
  grantedPaths,
  grantedPathsAdmit,
  listGrantedPaths,
  RealmPolicyCache,
  type CapabilityCaller,
  type GrantedPaths,
  type OperationCore,
} from '@cardstack/runtime-common/card-operations';
import { ANONYMOUS_ACTOR } from '@cardstack/runtime-common/card-operations/anonymous-actor';

// ============================================================================
// Which paths a caller is granted for an operation on a type: the answer an
// operation that reads many paths at once, such as a history read, passes on
// as one query's filters. The policy is compiled by the real compiled-policy
// cache over an environment held in memory, so which predicates read the
// target is decided as it is for a realm, and the answer is asked of a core
// stubbed around it, with no realm, database or prerender.
// ============================================================================

const REALM = 'http://granted-paths.test/governed/';
const POLICY_CARD = `${REALM}policies/blog`;
const EDITOR = '@editor:localhost';
const OTHER = '@other:localhost';

const POST: ResolvedCodeRef = { module: rri(`${REALM}post`), name: 'Post' };
// A type no rule names.
const NOTE: ResolvedCodeRef = { module: rri(`${REALM}note`), name: 'Note' };
// Extends `Post`.
const FEATURE: ResolvedCodeRef = {
  module: rri(`${REALM}feature`),
  name: 'Feature',
};
// Declares `update` non-grantable, and `Draft` extends it without the flag.
const LOCKED: ResolvedCodeRef = {
  module: rri(`${REALM}locked`),
  name: 'Locked',
};
const DRAFT: ResolvedCodeRef = { module: rri(`${REALM}draft`), name: 'Draft' };
// A file type: it descends from `FileDef`.
const DOC: ResolvedCodeRef = { module: rri(`${REALM}doc`), name: 'Doc' };
// The base realm's module source type, which the answer reads to tell a
// module type from another file type.
const TS_FILE_DEF = FILEDEF_CODE_REF_BY_EXTENSION['.ts'];
const BROKEN: ResolvedCodeRef = {
  module: rri(`${REALM}broken`),
  name: 'Broken',
};
const STRING_FIELD = {
  module: rri('@cardstack/base/card-api'),
  name: 'StringField',
};

function key(ref: ResolvedCodeRef) {
  return `${ref.module}/${ref.name}`;
}

function definitionOf(
  codeRef: ResolvedCodeRef,
  operations: Record<string, unknown> = {},
): Definition {
  let owner: FieldDefinition = {
    type: 'contains',
    isPrimitive: true,
    isComputed: false,
    fieldOrCard: STRING_FIELD,
  };
  return {
    type: 'card-def',
    codeRef,
    displayName: codeRef.name,
    fields: { owner: 'owner' },
    fieldDefs: { owner },
    operations,
  } as unknown as Definition;
}

const DEFINITIONS = new Map<string, Definition>([
  [
    key(POST),
    definitionOf(POST, {
      // Reads `actor()`.
      whoami: { base: 'read', deterministic: true, readsActor: true },
    }),
  ],
  [key(NOTE), definitionOf(NOTE)],
  [key(FEATURE), definitionOf(FEATURE)],
  [
    key(LOCKED),
    definitionOf(LOCKED, {
      update: { base: 'update', deterministic: true, nonGrantable: true },
    }),
  ],
  [key(DRAFT), definitionOf(DRAFT)],
  [key(DOC), definitionOf(DOC)],
  [
    key(BROKEN),
    definitionOf(BROKEN, {
      update: { base: 'update', deterministic: true, invalid: true },
    }),
  ],
  [key(baseFileRef), definitionOf(baseFileRef)],
  [key(TS_FILE_DEF), definitionOf(TS_FILE_DEF)],
  [key(realmPolicyRef), definitionOf(realmPolicyRef)],
]);

// Each type's adoption chain, where it is more than the type itself.
const CHAINS = new Map<string, string[]>([
  [key(FEATURE), [key(FEATURE), key(POST)]],
  [key(DRAFT), [key(DRAFT), key(LOCKED)]],
  [key(DOC), [key(DOC), key(baseFileRef)]],
  [key(TS_FILE_DEF), [key(TS_FILE_DEF), key(baseFileRef)]],
  [key(BROKEN), [key(BROKEN), key(POST)]],
]);

function lookupEntry(codeRef: CodeRef) {
  let definition = DEFINITIONS.get(key(codeRef as ResolvedCodeRef));
  if (!definition) {
    throw new FilterRefersToNonexistentTypeError(codeRef as ResolvedCodeRef);
  }
  let own = key(codeRef as ResolvedCodeRef);
  return { definition, types: CHAINS.get(own) ?? [own] };
}

interface Grant {
  operation: string;
  paths?: string[];
  where?: string;
  actingUser?: string;
}
interface Rule {
  on?: ResolvedCodeRef;
  paths?: string[];
  grants: Grant[];
}

async function compile(rules: Rule[]): Promise<CompiledRealmPolicy> {
  let policyKey = key(realmPolicyRef);
  let cache = new RealmPolicyCache({
    policyCard: async () => POLICY_CARD,
    readCard: async (): Promise<IndexedInstanceSource> => ({
      url: `${POLICY_CARD}.json`,
      realmURL: REALM,
      generation: 1,
      sourceContentHash: 'v1',
      types: [policyKey],
      error: null,
      failureWithheld: false,
      instance: {
        id: rri(POLICY_CARD),
        type: 'card',
        attributes: {
          rules: rules.map(({ on = POST, paths, grants }) => ({
            targetType: { module: on.module, name: on.name },
            ...(paths ? { paths } : {}),
            grants,
          })),
        },
        meta: { adoptsFrom: realmPolicyRef },
      },
    }),
    resolveCodeRef: (codeRef) =>
      DEFINITIONS.has(key(codeRef as ResolvedCodeRef))
        ? (codeRef as ResolvedCodeRef)
        : undefined,
    lookupDefinitionEntry: async (codeRef) => lookupEntry(codeRef),
    toURL: (identifier) => new URL(identifier),
    isPolicyCard: (types) => types.includes(policyKey),
    typeKey: key,
    realmURL: REALM,
    instanceTypesUnder: async () => [],
    instanceTypeKeys: async () => [],
    revisitCard: async () => {},
  });
  let policy = await cache.get();
  if (!policy) {
    throw new Error('the realm has no policy');
  }
  return policy;
}

function stubCore(
  policy: CompiledRealmPolicy | (() => Promise<CompiledRealmPolicy>),
  {
    realmConfig = {},
    ignored = [],
    files = {},
    writers = [],
  }: {
    realmConfig?: Record<string, unknown>;
    ignored?: string[];
    files?: Record<string, string>;
    writers?: string[];
  } = {},
): OperationCore {
  return {
    realmURL: REALM,
    realmConfig: async () => realmConfig,
    readFileAsText: async (path: string) => files[path],
    isIgnored: async (url: URL) =>
      ignored.some((path) => url.href.startsWith(`${REALM}${path}`)),
    resolveCodeRef: (codeRef: CodeRef) => codeRef as ResolvedCodeRef,
    definitionLookup: {
      async lookupDefinition(ref: ResolvedCodeRef) {
        return DEFINITIONS.get(key(ref));
      },
      async lookupDefinitionEntry(ref: ResolvedCodeRef) {
        return lookupEntry(ref);
      },
    },
    policy: {
      compiledPolicy:
        typeof policy === 'function' ? policy : async () => policy,
      typeKeys: async (ref: ResolvedCodeRef) => [key(ref)],
      resolvedLink: (selfLink: string) => selfLink,
      policyCard: async () => POLICY_CARD,
      isPolicyCard: (types: string[]) => types.includes(key(realmPolicyRef)),
      checkActingUser: async (user: string) =>
        writers.includes(user) ? { user } : { failure: 'no-write' as const },
    },
  } as unknown as OperationCore;
}

async function ask(
  rules: Rule[],
  operation: string,
  {
    actor = EDITOR,
    type = POST,
    ...options
  }: {
    actor?: string;
    type?: ResolvedCodeRef;
    realmConfig?: Record<string, unknown>;
    writers?: string[];
  } = {},
): Promise<GrantedPaths> {
  return await grantedPaths(stubCore(await compile(rules), options), {
    operation,
    type,
    actor,
  });
}

// The answer with each prefix as its decoded path, which is what a consumer
// passes on.
function summary(answer: GrantedPaths): string[] | 'none' | 'every' {
  return answer.kind === 'prefixes'
    ? answer.prefixes.map((prefix) => prefix.path)
    : answer.kind;
}

module(basename(import.meta.filename), function () {
  test('no grant naming the operation on the type answers no paths, never an empty list', async function (assert) {
    let rules: Rule[] = [{ grants: [{ operation: 'update' }] }];
    assert.strictEqual(summary(await ask(rules, 'delete')), 'none');
    assert.strictEqual(
      summary(await ask(rules, 'update', { type: NOTE })),
      'none',
      'a type the rule does not name',
    );
  });

  test('a grant with no path limit in a rule with none answers every path', async function (assert) {
    let answer = await ask([{ grants: [{ operation: 'update' }] }], 'update');
    assert.strictEqual(answer.kind, 'every');
    assert.deepEqual(
      answer.kind === 'every' ? [...answer.outOfReach].sort() : undefined,
      ['policies/blog.json', 'realm.json'],
      'and names the config card and the policy card stored in this realm as out of reach',
    );
  });

  test('a rule’s paths and its grant’s narrow each other to the paths under both', async function (assert) {
    assert.deepEqual(
      summary(
        await ask(
          [
            {
              paths: ['blog/'],
              grants: [
                { operation: 'update', paths: ['blog/drafts/', 'news/'] },
              ],
            },
          ],
          'update',
        ),
      ),
      ['blog/drafts/'],
      'the grant’s narrower prefix, and none of its prefixes outside the rule’s',
    );
    assert.deepEqual(
      summary(
        await ask(
          [
            {
              paths: ['blog/drafts/', 'blog/post-1.json', 'news/'],
              grants: [{ operation: 'update', paths: ['blog/'] }],
            },
          ],
          'update',
        ),
      ),
      ['blog/drafts/', 'blog/post-1.json'],
      'the rule’s narrower prefixes, when the grant’s is wider',
    );
    assert.deepEqual(
      summary(
        await ask(
          [{ paths: ['blog/'], grants: [{ operation: 'update' }] }],
          'update',
        ),
      ),
      ['blog/'],
      'a grant with no paths takes its rule’s',
    );
  });

  test('a grant whose paths share none with its rule’s adds nothing', async function (assert) {
    assert.strictEqual(
      summary(
        await ask(
          [
            {
              paths: ['blog/'],
              grants: [{ operation: 'update', paths: ['news/'] }],
            },
          ],
          'update',
        ),
      ),
      'none',
    );
  });

  test('grants’ prefixes union, across grants and rules, with a contained prefix folded into its container', async function (assert) {
    assert.deepEqual(
      summary(
        await ask(
          [
            {
              grants: [
                { operation: 'update', paths: ['blog/drafts/', 'news/'] },
              ],
            },
            {
              paths: ['blog/'],
              grants: [
                { operation: 'update' },
                { operation: 'delete', paths: ['docs/'] },
              ],
            },
          ],
          'update',
        ),
      ),
      ['news/', 'blog/'],
    );
    assert.strictEqual(
      summary(
        await ask(
          [
            { paths: ['blog/'], grants: [{ operation: 'update' }] },
            { grants: [{ operation: 'update' }] },
          ],
          'update',
        ),
      ),
      'every',
      'one grant with no path limit makes it every path',
    );
  });

  test('a grant whose `where` reads the target is left out, and one that reads only the caller is settled for them', async function (assert) {
    let rules: Rule[] = [
      {
        grants: [
          // Holds with no card to read, so only reading the target keeps
          // it out.
          {
            operation: 'update',
            paths: ['drafts/'],
            where: '.status != "archived"',
          },
          {
            operation: 'update',
            paths: ['blog/'],
            where: `actor() == "${EDITOR}"`,
          },
          {
            operation: 'update',
            paths: ['reviews/'],
            where: 'realmConfig("reviewers") | any(. == actor())',
          },
        ],
      },
    ];
    let realmConfig = { reviewers: [OTHER] };
    assert.deepEqual(
      summary(await ask(rules, 'update', { realmConfig })),
      ['blog/'],
      'the editor: not `drafts/`, whose grant depends on the card',
    );
    assert.deepEqual(
      summary(await ask(rules, 'update', { actor: OTHER, realmConfig })),
      ['reviews/'],
      'a reviewer the realm’s settings name',
    );
    assert.strictEqual(
      summary(
        await ask(
          [
            {
              grants: [{ operation: 'update', where: '.status != "archived"' }],
            },
          ],
          'update',
        ),
      ),
      'none',
      'a grant with no path limit that reads the target makes nothing every path',
    );
  });

  test('a predicate that throws leaves its grant out', async function (assert) {
    let rules: Rule[] = [
      {
        grants: [
          {
            operation: 'update',
            where: '(realmConfig("threshold") + 1) > 0',
          },
          { operation: 'update', paths: ['blog/'] },
        ],
      },
    ];
    assert.deepEqual(
      summary(await ask(rules, 'update', { realmConfig: { threshold: 1 } })),
      'every',
      'the predicate holds where it runs',
    );
    assert.deepEqual(
      summary(
        await ask(rules, 'update', { realmConfig: { threshold: 'many' } }),
      ),
      ['blog/'],
      'a string plus a number throws, so only the other grant counts',
    );
  });

  test('a policy that won’t load, or didn’t compile, answers no paths', async function (assert) {
    let failing = await grantedPaths(
      stubCore(async () => {
        throw new Error('the index is unreachable');
      }),
      { operation: 'update', type: POST, actor: EDITOR },
    );
    assert.strictEqual(summary(failing), 'none');
    let uncompilable = await grantedPaths(
      stubCore({
        card: POLICY_CARD,
        version: undefined,
        rules: [],
        issues: [],
        uncompilable: true,
      }),
      { operation: 'update', type: POST, actor: EDITOR },
    );
    assert.strictEqual(summary(uncompilable), 'none');
  });

  test('a caller who isn’t signed in is granted only through grants whose `where` names them', async function (assert) {
    let rules: Rule[] = [
      {
        grants: [
          { operation: 'read', paths: ['blog/'] },
          {
            operation: 'read',
            paths: ['public/'],
            where: 'actor() == "anonymous"',
          },
        ],
      },
    ];
    assert.deepEqual(
      summary(await ask(rules, 'read', { actor: ANONYMOUS_ACTOR })),
      ['public/'],
    );
    assert.deepEqual(
      summary(await ask(rules, 'read')),
      ['blog/'],
      'and a signed-in caller never through those',
    );
  });

  test('every path still leaves out the config card, the policy card and ignored paths', async function (assert) {
    let core = stubCore(
      await compile([{ grants: [{ operation: 'update' }] }]),
      {
        ignored: ['tmp/'],
      },
    );
    let answer = await grantedPaths(core, {
      operation: 'update',
      type: POST,
      actor: EDITOR,
    });
    let admits = (path: string, kind: 'file' | 'directory' = 'file') =>
      grantedPathsAdmit(core, answer, path, kind);
    assert.true(await admits('blog/Post/1.json'));
    assert.false(await admits('realm.json'), 'the config card');
    assert.false(await admits('/policies/blog.json'), 'the policy card');
    assert.false(await admits('tmp/scratch.json'), 'an ignored path');
    assert.true(
      await admits('policies/', 'directory'),
      'the directory holding the policy card is not itself out of reach',
    );
    assert.true(await admits('', 'directory'), 'the realm’s root');
    assert.true(await admits('/', 'directory'), 'the realm’s root, as `/`');
    assert.false(await admits('', 'file'), 'the root named as a file');
  });

  test('a list admits only under its prefixes', async function (assert) {
    let core = stubCore(
      await compile([{ grants: [{ operation: 'update', paths: ['blog/'] }] }]),
    );
    let answer = await grantedPaths(core, {
      operation: 'update',
      type: POST,
      actor: EDITOR,
    });
    assert.true(
      await grantedPathsAdmit(core, answer, 'blog/Post/1.json', 'file'),
    );
    assert.false(
      await grantedPathsAdmit(core, answer, 'blog-old/Post/1.json', 'file'),
    );
    assert.false(
      await grantedPathsAdmit(
        core,
        { kind: 'none' },
        'blog/Post/1.json',
        'file',
      ),
      'no paths admits nothing',
    );
  });

  test('a rule on a type covers its subtypes, and not its ancestors', async function (assert) {
    assert.strictEqual(
      summary(
        await ask([{ grants: [{ operation: 'update' }] }], 'update', {
          type: FEATURE,
        }),
      ),
      'every',
      'a rule on `Post` covers a `Feature`',
    );
    assert.strictEqual(
      summary(
        await ask(
          [{ on: FEATURE, grants: [{ operation: 'update' }] }],
          'update',
        ),
      ),
      'none',
      'a rule on `Feature` doesn’t cover a plain `Post`',
    );
  });

  test('an operation no policy may grant answers no paths', async function (assert) {
    assert.strictEqual(
      summary(
        await ask(
          [{ on: DRAFT, grants: [{ operation: 'update' }] }],
          'update',
          {
            type: DRAFT,
          },
        ),
      ),
      'none',
      'a type `Draft` descends from declares it non-grantable',
    );
    assert.strictEqual(
      summary(
        await ask([{ grants: [{ operation: 'update' }] }], 'update', {
          type: BROKEN,
        }),
      ),
      'none',
      'a subtype whose own declaration of it could not be lowered',
    );
    for (let operation of ['explain', 'validate']) {
      assert.strictEqual(
        summary(await ask([{ grants: [{ operation }] }], operation)),
        'none',
        operation,
      );
    }
  });

  test('a file type is granted only the read of its bytes and their update', async function (assert) {
    for (let operation of ['readSource', 'update']) {
      assert.strictEqual(
        summary(
          await ask([{ on: DOC, grants: [{ operation }] }], operation, {
            type: DOC,
          }),
        ),
        'every',
        operation,
      );
    }
    assert.strictEqual(
      summary(
        await ask([{ on: DOC, grants: [{ operation: 'read' }] }], 'read', {
          type: DOC,
        }),
      ),
      'none',
      'the metadata read the gate grants on no file',
    );
    let callerOnly = `actor() == "${EDITOR}"`;
    assert.strictEqual(
      summary(
        await ask(
          [{ on: DOC, grants: [{ operation: 'update', where: callerOnly }] }],
          'update',
          { type: DOC },
        ),
      ),
      'none',
      'an update through a grant with a `where`, which the gate never admits on a file',
    );
    assert.strictEqual(
      summary(
        await ask(
          [
            {
              on: DOC,
              grants: [{ operation: 'readSource', where: callerOnly }],
            },
          ],
          'readSource',
          { type: DOC },
        ),
      ),
      'every',
      'while a read through one still counts',
    );
  });

  test('a grant’s file prefix inside its rule’s directory is what the grant covers', async function (assert) {
    assert.deepEqual(
      summary(
        await ask(
          [
            {
              paths: ['blog/'],
              grants: [{ operation: 'update', paths: ['blog/post-1.json'] }],
            },
          ],
          'update',
        ),
      ),
      ['blog/post-1.json'],
    );
  });

  test('a write by a caller who isn’t signed in counts only grants whose acting user may write the realm', async function (assert) {
    let rules: Rule[] = [
      {
        grants: [
          {
            operation: 'update',
            paths: ['a/'],
            where: 'actor() == "anonymous"',
            actingUser: '"@writer:localhost"',
          },
          {
            operation: 'update',
            paths: ['b/'],
            where: 'actor() == "anonymous"',
            actingUser: '"@reader:localhost"',
          },
        ],
      },
    ];
    assert.deepEqual(
      summary(
        await ask(rules, 'update', {
          actor: ANONYMOUS_ACTOR,
          writers: ['@writer:localhost'],
        }),
      ),
      ['a/'],
    );
  });

  test('every path leaves out every policy card stored in the realm, and paths spelled around what is out of reach', async function (assert) {
    let card = (adoptsFrom: CodeRef) =>
      JSON.stringify({ data: { type: 'card', meta: { adoptsFrom } } });
    let core = stubCore(
      await compile([{ grants: [{ operation: 'update' }] }]),
      {
        files: {
          'drafts/next-policy.json': card(realmPolicyRef),
          'blog/Post/1.json': card(POST),
          'blog/mystery.json': card({
            module: rri(`${REALM}gone`),
            name: 'Gone',
          }),
          'data/list.json': '[1, 2, 3]',
        },
      },
    );
    let answer = await grantedPaths(core, {
      operation: 'update',
      type: POST,
      actor: EDITOR,
    });
    let admits = (path: string, kind: 'file' | 'directory' = 'file') =>
      grantedPathsAdmit(core, answer, path, kind);
    assert.false(
      await admits('drafts/next-policy.json'),
      'a policy card the realm doesn’t name',
    );
    assert.false(
      await admits('blog/mystery.json'),
      'a card whose type can’t be read, which might be a policy card',
    );
    assert.true(await admits('blog/Post/1.json'), 'a card of another type');
    assert.true(
      await admits('data/list.json'),
      'a data file that isn’t a card',
    );
    assert.true(await admits('blog/Post/2.json'), 'a path holding nothing');
    assert.false(await admits('blog/../realm.json'), 'a `..` segment');
    assert.false(await admits('./realm.json'), 'a `.` segment');
    assert.false(await admits('realm.json/'), 'a trailing slash on a file');
    assert.false(await admits(''), 'no path at all');
    assert.true(await admits('blog/', 'directory'));
  });
  // What `_capabilities` lists for each question, which depends first on what
  // the realm's permissions let the caller do.
  module('listed in _capabilities', function () {
    let rules: Rule[] = [
      { grants: [{ operation: 'update', paths: ['blog/'] }] },
    ];
    let questions = ['update', 'read', 'delete', 'frobnicate'].map(
      (operation) => ({ type: POST, operation }),
    );
    async function list(lanes: Partial<CapabilityCaller>) {
      let answers = await listGrantedPaths(
        stubCore(await compile(rules)),
        questions,
        {
          caller: { kind: 'user', actor: EDITOR },
          searchPrincipal: undefined,
          coarseDeclined: 'writes',
          ...lanes,
        },
      );
      return answers?.map(({ operation, paths }) => [operation, paths]);
    }

    test('a caller who may read the realm is told what the policy grants the operations their permissions decline', async function (assert) {
      assert.deepEqual(await list({}), [
        ['update', ['blog/']],
        ['read', 'every'],
        ['delete', 'none'],
        ['frobnicate', 'none'],
      ]);
    });

    test('a caller whose permissions allow the operation is told every path', async function (assert) {
      assert.deepEqual(
        (await list({ coarseDeclined: 'none' }))?.map(([, paths]) => paths),
        ['every', 'every', 'every', 'none'],
      );
    });

    test('a write the realm refuses whatever a grant says is granted nowhere', async function (assert) {
      assert.deepEqual(
        (await list({ writesRefused: 'operation-not-permitted' }))?.map(
          ([, paths]) => paths,
        ),
        ['none', 'every', 'none', 'none'],
      );
    });

    test('a caller who may not read the realm is told nothing', async function (assert) {
      assert.strictEqual(await list({ coarseDeclined: 'all' }), undefined);
    });

    // A visitor to a realm anyone may read, whose policy opens writes to such
    // callers, is answered as their `checks` pairs are.
    test('a caller who isn’t signed in is listed no paths the realm refuses them', async function (assert) {
      const ANON = 'actor() == "anonymous"';
      let policy = await compile([
        {
          grants: [
            {
              operation: 'create',
              paths: ['blog/'],
              where: ANON,
              actingUser: '"@writer:localhost"',
            },
            {
              operation: 'update',
              paths: ['a/'],
              where: ANON,
              actingUser: '"@writer:localhost"',
            },
            {
              operation: 'update',
              paths: ['b/'],
              where: ANON,
              actingUser: '"@other-writer:localhost"',
            },
            { operation: 'whoami', where: ANON },
          ],
        },
      ]);
      let [, allowedUpdate] = policy.rules[0].grants;
      // Their address may be admitted only through the `a/` grant, as a
      // blocklist on the `b/` one would leave it.
      let anonymousRequest = new AnonymousRequest(
        async () => ({ failure: 'no-write' }),
        [
          {
            id: allowedUpdate.anonymous!.id,
            path: allowedUpdate.path,
            limit: {
              requests: 10,
              windowSeconds: 60,
              requestsFrom: 'platform',
              windowSecondsFrom: 'platform',
            },
          },
        ],
      );
      let answers = await listGrantedPaths(
        stubCore(policy, {
          writers: ['@writer:localhost', '@other-writer:localhost'],
        }),
        ['create', 'update', 'whoami', 'read'].map((operation) => ({
          type: POST,
          operation,
        })),
        {
          caller: { kind: 'anonymous' },
          anonymousRequest,
          searchPrincipal: undefined,
          coarseDeclined: 'writes',
          writesDeclinedOutright: true,
        },
      );
      assert.deepEqual(
        answers?.map(({ operation, paths }) => [operation, paths]),
        [
          // The realm places their card at its root whatever the grant names.
          ['create', 'none'],
          // Only the grant their address may be admitted through.
          ['update', ['a/']],
          // It reads `actor()`, which they have none of.
          ['whoami', 'none'],
          ['read', 'every'],
        ],
      );
    });

    test('a caller who isn’t signed in is answered no for a create aimed anywhere, granted or not', async function (assert) {
      let policy = await compile([
        {
          grants: [
            {
              operation: 'create',
              paths: ['blog/'],
              where: 'actor() == "anonymous"',
              actingUser: '"@writer:localhost"',
            },
          ],
        },
      ]);
      let [create] = policy.rules[0].grants;
      let anonymousRequest = new AnonymousRequest(
        async () => ({ user: '@writer:localhost' }),
        [
          {
            id: create.anonymous!.id,
            path: create.path,
            limit: {
              requests: 10,
              windowSeconds: 60,
              requestsFrom: 'platform',
              windowSecondsFrom: 'platform',
            },
          },
        ],
      );
      let { answers } = await checkCapabilities(
        stubCore(policy, { writers: ['@writer:localhost'] }),
        [
          { target: POST, operation: 'create', directory: 'blog/' },
          { target: POST, operation: 'create', directory: 'drafts/' },
          // A creation path the create doesn't allow them is placed by the
          // realm too, not at the path it names.
          { target: POST, operation: 'create', creationPath: 'blog/first' },
        ],
        {
          caller: { kind: 'anonymous' },
          anonymousRequest,
          searchPrincipal: undefined,
          coarseDeclined: 'writes',
          writesDeclinedOutright: true,
        },
      );
      // The realm places their card at its root, so the grant's directory
      // answers as any other does.
      assert.deepEqual(
        answers.map(({ allowed, reason }) => [allowed, reason]),
        [
          [false, undefined],
          [false, undefined],
          [false, undefined],
        ],
      );
    });
  });
});
