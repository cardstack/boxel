import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import {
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
  grantedPaths,
  grantedPathsAdmit,
  RealmPolicyCache,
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
const STRING_FIELD = {
  module: rri('@cardstack/base/card-api'),
  name: 'StringField',
};

function key(ref: ResolvedCodeRef) {
  return `${ref.module}/${ref.name}`;
}

function definitionOf(codeRef: ResolvedCodeRef): Definition {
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
    operations: {},
  } as unknown as Definition;
}

const DEFINITIONS = new Map<string, Definition>([
  [key(POST), definitionOf(POST)],
  [key(NOTE), definitionOf(NOTE)],
]);

function lookupEntry(codeRef: CodeRef) {
  let definition = DEFINITIONS.get(key(codeRef as ResolvedCodeRef));
  if (!definition) {
    throw new FilterRefersToNonexistentTypeError(codeRef as ResolvedCodeRef);
  }
  return { definition, types: [key(codeRef as ResolvedCodeRef)] };
}

interface Grant {
  operation: string;
  paths?: string[];
  where?: string;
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
  }: { realmConfig?: Record<string, unknown>; ignored?: string[] } = {},
): OperationCore {
  return {
    realmURL: REALM,
    realmConfig: async () => realmConfig,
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
});
