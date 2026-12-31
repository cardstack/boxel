import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import {
  FilterRefersToNonexistentTypeError,
  noteRealmIndexMoved,
  realmPolicyRef,
  rri,
  type Definition,
  type FieldDefinition,
  type IndexedInstanceSource,
  type ResolvedCodeRef,
} from '@cardstack/runtime-common';
import { RealmPolicyCache } from '@cardstack/runtime-common/card-operations';
import { stubPolicyCache } from './helpers/policy-cache-stub.ts';

// The compiled-policy cache's own logic, over an environment held in memory:
// no realm, no database, no prerender.
const ORG = 'http://policy-cache.test/org/';
const EDUCATION = 'http://policy-cache.test/education/';
const ELSEWHERE = 'http://policy-cache.test/elsewhere/';

async function until(done: () => boolean, what: string, timeoutMs = 3_000) {
  let started = Date.now();
  while (!done()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error(`timed out waiting until ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

module(basename(import.meta.filename), function (hooks) {
  hooks.afterEach(function () {
    delete (globalThis as { __boxelNow?: number }).__boxelNow;
  });

  // Pins the clock the cache reads, `now()` in runtime-common's clock.
  function setNow(value: number) {
    (globalThis as { __boxelNow?: number }).__boxelNow = value;
  }

  function setup() {
    return stubPolicyCache({ orgURL: ORG, educationURL: EDUCATION });
  }

  test('a move in a realm the policy reads from revalidates it in the background, and a move anywhere else does not', async function (assert) {
    let { cache, state } = setup();
    await cache.get();
    assert.strictEqual(state.reads, 1);

    noteRealmIndexMoved(ELSEWHERE);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.strictEqual(state.reads, 1, 'a move elsewhere reads nothing');

    noteRealmIndexMoved(ORG);
    await until(() => cache.stats.revalidations === 1, 'the Org move lands');
    noteRealmIndexMoved(EDUCATION);
    await until(
      () => cache.stats.revalidations === 2,
      "the move in the rule's type's realm lands",
    );
    assert.strictEqual(
      cache.stats.compiles,
      1,
      'nothing changed, so no compile',
    );
  });

  test('an entry that has gone too long without a revalidation is revalidated on read, with no move at all', async function (assert) {
    let { cache, state } = setup();
    setNow(1_000_000);
    let first = await cache.get();
    setNow(1_002_000);
    assert.strictEqual(await cache.get(), first);
    assert.strictEqual(state.reads, 1, 'answered from memory within the bound');

    state.version = 'v2';
    setNow(1_006_000);
    let later = await cache.get();
    assert.strictEqual(state.reads, 2, 'past the bound, the read revalidates');
    assert.strictEqual(
      later?.version,
      'v2',
      'and finds the edit that no move announced',
    );
  });

  test('a read nearing the bound is answered from memory and revalidates in the background, so a steady stream of reads never waits', async function (assert) {
    let { cache, state } = setup();
    setNow(1_000_000);
    let first = await cache.get();

    let release!: () => void;
    state.readGate = new Promise((resolve) => (release = resolve));
    state.version = 'v2';
    setNow(1_003_000);
    assert.strictEqual(
      await cache.get(),
      first,
      'answered from memory while the revalidation is held up',
    );
    assert.strictEqual(state.reads, 2, 'the read started a revalidation');
    setNow(1_003_500);
    assert.strictEqual(await cache.get(), first);
    assert.strictEqual(
      state.reads,
      2,
      'a read while it runs joins it rather than starting another',
    );

    state.readGate = undefined;
    release();
    await until(() => cache.stats.compiles === 2, 'the revalidation lands');
    setNow(1_005_200);
    let later = await cache.get();
    assert.strictEqual(
      later?.version,
      'v2',
      'the background revalidation found the edit no move announced',
    );
    assert.strictEqual(
      state.reads,
      2,
      'and restarted the bound, so a read past the old one waits for nothing',
    );
  });

  test('a policy read twice within half a minute is revalidated ahead of the bound with no read to start it, a single read is not, and it stops once reads stop', async function (assert) {
    let { cache, state } = setup();
    setNow(1_000_000);
    await cache.get();
    state.version = 'v2';
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.strictEqual(state.reads, 1, 'a single read keeps nothing warm');

    setNow(1_001_000);
    await cache.get();
    assert.strictEqual(state.reads, 1, 'a second read is answered from memory');
    setNow(1_002_600);
    await until(
      () => cache.stats.compiles === 2,
      'the revalidation kept ahead of the bound finds the edit',
      4_000,
    );
    assert.strictEqual(state.reads, 2, 'with no read to start it');
    assert.strictEqual(
      (await cache.get())?.version,
      'v2',
      'so a read lands on a warm entry holding the edit',
    );
    assert.strictEqual(state.reads, 2, 'and is answered from memory');

    setNow(1_040_000);
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    assert.strictEqual(
      state.reads,
      2,
      'half a minute after the last read, nothing more is revalidated',
    );
    cache.clear();
  });

  test('a read past the bound does not join a revalidation that began more than the bound before it', async function (assert) {
    let { cache, state } = setup();
    setNow(1_000_000);
    await cache.get();

    let release!: () => void;
    state.readGate = new Promise((resolve) => (release = resolve));
    setNow(1_003_000);
    await cache.get();
    assert.strictEqual(state.reads, 2, 'a revalidation starts and is held up');

    state.readGate = undefined;
    state.version = 'v2';
    setNow(1_008_100);
    let later = await cache.get();
    assert.strictEqual(
      state.reads,
      3,
      'the read starts its own revalidation rather than joining the held one',
    );
    assert.strictEqual(later?.version, 'v2', 'and is answered with the edit');

    release();
    await until(
      () => cache.stats.revalidations + cache.stats.compiles === 3,
      'the held revalidation settles',
    );
    cache.clear();
  });

  test('a definition lookup that fails is thrown and not kept, so the next read tries again', async function (assert) {
    let { cache, state } = setup();
    state.lookupFailure = new Error('connection reset');
    await assert.rejects(
      cache.get(),
      /connection reset/,
      'the read fails rather than answering a policy without the rule',
    );

    state.lookupFailure = undefined;
    let policy = await cache.get();
    assert.deepEqual(
      policy?.rules.map((rule) => rule.targetType.name),
      ['Classroom'],
      'the next read compiles the rule',
    );
    assert.deepEqual(
      policy?.issues.filter(({ code }) => code !== 'module-not-granted'),
      [],
      'the realm grants no one the code that defines the type, which `realm-policy-module-access-test` covers',
    );
  });

  test('a type with no definition is recorded and kept', async function (assert) {
    let { cache, state } = setup();
    state.lookupFailure = new FilterRefersToNonexistentTypeError(
      { module: rri(`${EDUCATION}classroom`), name: 'Classroom' },
      { cause: 'not exported' },
    );
    let policy = await cache.get();
    assert.deepEqual(policy?.rules, [], 'the rule is left out');
    assert.deepEqual(
      policy?.issues.map(({ code, path }) => ({ code, path })),
      [{ code: 'unresolved-type', path: 'rules[0].targetType' }],
    );
    await cache.get();
    assert.strictEqual(
      state.reads,
      1,
      'and the result is answered from memory',
    );
  });

  test('a card whose rules are not a list does not compile as a whole', async function (assert) {
    let { cache, state } = setup();
    state.rules = { targetType: 'everything' };
    let policy = await cache.get();
    assert.true(policy?.uncompilable, 'the policy does not compile');
    assert.deepEqual(policy?.rules, [], 'and has no rules');
    assert.deepEqual(
      policy?.issues.map(({ code, path }) => ({ code, path })),
      [{ code: 'invalid-rule', path: 'rules' }],
    );
  });

  // The row of a visit whose failure was withheld is the earlier visit's row,
  // byte for byte, so nothing but the withholding says it is out of date.
  test('a card whose latest visit failed with the failure withheld does not compile, until a visit succeeds', async function (assert) {
    let { cache, state } = setup();
    let before = await cache.get();
    assert.strictEqual(before?.rules[0]?.grants.length, 1, 'the grant applies');

    state.failureWithheld = true;
    noteRealmIndexMoved(ORG);
    let withheld = await cache.get();
    assert.true(withheld?.uncompilable, 'the policy does not compile');
    assert.deepEqual(withheld?.rules, [], 'and grants nothing');
    assert.strictEqual(
      withheld?.version,
      undefined,
      'nor names the version the earlier visit recorded',
    );
    assert.deepEqual(
      withheld?.issues.map(({ code, path }) => ({ code, path })),
      [{ code: 'policy-card-unloadable', path: '' }],
    );

    state.failureWithheld = false;
    state.version = 'v2';
    noteRealmIndexMoved(ORG);
    let after = await cache.get();
    assert.notOk(after?.uncompilable, 'a visit that succeeds compiles it');
    assert.strictEqual(
      after?.rules[0]?.grants.length,
      1,
      'and it grants again',
    );
  });

  // Nothing else visits a card whose visit was withheld: its row reads as
  // healthy, so no error on it asks for a reindex.
  test('a card whose latest visit was withheld is visited again, once per cooldown, and compiles once a visit succeeds', async function (assert) {
    let { cache, state, card } = setup();
    setNow(1_000_000);
    state.failureWithheld = true;
    let withheld = await cache.get();
    assert.true(withheld?.uncompilable, 'the policy does not compile');
    assert.deepEqual(
      state.revisits,
      [{ file: `${card}.json`, realmURL: ORG }],
      'one visit is asked for, of the file the card is stored in, in the realm that holds it',
    );

    // The visit is withheld too. Once it settles its commit moves the Org
    // index, and the refresh that starts reads the row still withheld.
    await new Promise((resolve) => setTimeout(resolve, 5));
    noteRealmIndexMoved(ORG);
    await until(
      () => cache.stats.revalidations === 1,
      'the refresh after the move lands',
    );
    setNow(1_006_000);
    assert.true(
      (await cache.get())?.uncompilable,
      'a read past the revalidation bound still refuses',
    );
    assert.strictEqual(cache.stats.revalidations, 2);
    assert.strictEqual(
      state.revisits.length,
      1,
      'and neither read inside the cooldown asks for another visit',
    );

    // Past the cooldown the next read asks again, and this visit succeeds.
    // Its commit leaves the card as it was, less the withholding.
    state.onRevisit = () => {
      state.failureWithheld = false;
      noteRealmIndexMoved(ORG);
    };
    setNow(1_070_000);
    assert.true(
      (await cache.get())?.uncompilable,
      'the read that asks is answered with the refusal it read',
    );
    assert.strictEqual(state.revisits.length, 2, 'a second visit is asked for');
    await until(() => cache.stats.compiles === 2, 'the successful visit lands');
    let healed = await cache.get();
    assert.notOk(healed?.uncompilable, 'the policy compiles');
    assert.strictEqual(healed?.version, 'v1', 'from the card as it stood');
    assert.strictEqual(
      healed?.rules[0]?.grants.length,
      1,
      'and it grants again',
    );
    assert.strictEqual(state.revisits.length, 2, 'and nothing asks again');
  });

  // A pass nobody waits on announces itself before it returns, so the refresh
  // its announcement starts runs while the visit is still running.
  test('no read asks for another visit while the one it asked for is still running', async function (assert) {
    let { cache, state } = setup();
    setNow(1_000_000);
    state.failureWithheld = true;
    let release!: () => void;
    state.revisitGate = new Promise((resolve) => (release = resolve));
    await cache.get();
    assert.strictEqual(state.revisits.length, 1, 'a visit is asked for');

    noteRealmIndexMoved(ORG);
    await until(
      () => cache.stats.revalidations === 1,
      'the refresh after the move lands',
    );
    // Past the revalidation bound, and past the cooldown too, had the visit
    // settled when it was asked for.
    setNow(1_070_000);
    assert.true((await cache.get())?.uncompilable, 'the policy still refuses');
    assert.strictEqual(cache.stats.revalidations, 2);
    assert.strictEqual(
      state.revisits.length,
      1,
      'and neither the refresh nor the read asks for another visit',
    );
    release();
  });

  test('reads of a cold cache share one compile', async function (assert) {
    let { cache, state } = setup();
    let [a, b, c] = await Promise.all([cache.get(), cache.get(), cache.get()]);
    assert.strictEqual(state.reads, 1, 'one read of the card');
    assert.strictEqual(cache.stats.compiles, 1, 'one compile');
    assert.strictEqual(b, a, 'one compiled policy answers every read');
    assert.strictEqual(c, a, 'one compiled policy answers every read');
  });

  // A classroom links to its students, who link to their guardians, and the
  // policy grants a read of classrooms alone. What the reach check walks
  // decides no grant, so a guardian's definition that cannot be read leaves
  // that branch unwalked rather than failing the policy.
  function reachSetup() {
    let card = `${ORG}policies/education`;
    let ref = (name: string): ResolvedCodeRef => ({
      module: rri(`${EDUCATION}classroom`),
      name,
    });
    let [classroom, student, guardian] = [
      ref('Classroom'),
      ref('Student'),
      ref('Guardian'),
    ];
    let link = (fieldOrCard: ResolvedCodeRef): FieldDefinition => ({
      type: 'linksTo',
      isPrimitive: false,
      isComputed: false,
      fieldOrCard,
    });
    let definitions = new Map<string, Definition>(
      [
        [classroom, { students: link(student) }],
        [student, { guardian: link(guardian) }],
        [guardian, {}],
      ].map(([codeRef, fields]) => {
        let named = fields as Record<string, FieldDefinition>;
        return [
          (codeRef as ResolvedCodeRef).name,
          {
            type: 'card-def',
            codeRef: codeRef as ResolvedCodeRef,
            displayName: (codeRef as ResolvedCodeRef).name,
            fields: Object.fromEntries(Object.keys(named).map((n) => [n, n])),
            fieldDefs: named,
          },
        ];
      }),
    );
    let state = { guardianFailure: undefined as Error | undefined };
    let typeKey = (codeRef: ResolvedCodeRef) =>
      `${codeRef.module}/${codeRef.name}`;
    let cache = new RealmPolicyCache({
      policyCard: async () => card,
      readCard: async (): Promise<IndexedInstanceSource> => ({
        url: `${card}.json`,
        realmURL: ORG,
        generation: 1,
        sourceContentHash: 'v1',
        types: [typeKey(realmPolicyRef)],
        error: null,
        failureWithheld: false,
        instance: {
          id: rri(card),
          type: 'card',
          attributes: {
            rules: [
              {
                targetType: { module: classroom.module, name: 'Classroom' },
                grants: [{ operation: 'read' }],
              },
            ],
          },
          meta: { adoptsFrom: realmPolicyRef },
        },
      }),
      resolveCodeRef: (codeRef) =>
        codeRef.name === 'Classroom' ? classroom : undefined,
      lookupDefinitionEntry: async (codeRef) => {
        if (codeRef.name === 'Guardian' && state.guardianFailure) {
          throw state.guardianFailure;
        }
        let found = definitions.get(codeRef.name);
        if (!found) {
          throw new FilterRefersToNonexistentTypeError(codeRef);
        }
        return { definition: found, types: [typeKey(codeRef)] };
      },
      toURL: (identifier) => new URL(identifier),
      isPolicyCard: (types) => types.includes(typeKey(realmPolicyRef)),
      typeKey,
      realmURL: EDUCATION,
      instanceTypesUnder: async () => [],
      instanceTypeKeys: async () => [],
      revisitCard: async () => {},
    });
    return { cache, state };
  }

  function reachedVia(
    policy: Awaited<ReturnType<RealmPolicyCache['get']>>,
  ): (string | undefined)[] {
    return (policy?.issues ?? [])
      .filter(({ code }) => code !== 'module-not-granted')
      .map(({ message }) => /linked through `([^`]+)`/.exec(message)?.[1]);
  }

  test('a type the reach check cannot read leaves its branch unwalked, and is walked once it can be read', async function (assert) {
    let { cache, state } = reachSetup();
    state.guardianFailure = new Error('connection reset');
    let policy = await cache.get();
    assert.deepEqual(
      policy?.rules.map((rule) => rule.grants.map((grant) => grant.operation)),
      [['read']],
      'the policy compiles, and its grant is kept',
    );
    assert.deepEqual(
      reachedVia(policy),
      ['students'],
      'the students are walked, and the guardians are not',
    );

    noteRealmIndexMoved(EDUCATION);
    await until(
      () => cache.stats.revalidations === 1,
      'the move while the guardian still cannot be read lands',
    );
    assert.strictEqual(
      cache.stats.compiles,
      1,
      'a revalidation while it still cannot be read does not recompile',
    );

    state.guardianFailure = undefined;
    noteRealmIndexMoved(EDUCATION);
    await until(
      () => cache.stats.compiles === 2,
      'the move after the guardian can be read lands',
    );
    assert.deepEqual(
      reachedVia(await cache.get()),
      ['students', 'students.guardian'],
      'and the recompile walks it',
    );
  });

  // A `Submission` declares a create, `submit`, whose cards a caller who can't
  // read the realm stores in the directory the realm setting
  // `submissionDirectory` names, `submissions/` by default (ADR 038 §1.4).
  function declaredDirectorySetup(options: {
    rulePaths?: string[];
    grantPaths?: string[];
    allowCreationPath?: true;
    // A create that doesn't name the type it mints.
    withoutOf?: true;
    // A `submit` that declares no directory of its own.
    withoutDirectory?: true;
    // A second rule, on `Survey`, after the rule on `Submission`.
    surveyRule?: true;
  }) {
    let card = `${ORG}policies/submissions`;
    let submission: ResolvedCodeRef = {
      module: rri(`${ELSEWHERE}submission`),
      name: 'Submission',
    };
    // A `Survey` descends from `Submission`. Its `submit` is the one it
    // inherits until a test gives it its own, and the realm holds no survey
    // until a test adds one.
    let survey: ResolvedCodeRef = {
      module: rri(`${ELSEWHERE}survey`),
      name: 'Survey',
    };
    // A `Poll` descends from `Submission` too, and redeclares `submit` as
    // Survey does whenever Survey does.
    let poll: ResolvedCodeRef = {
      module: rri(`${ELSEWHERE}poll`),
      name: 'Poll',
    };
    let definition = {
      type: 'card-def',
      codeRef: submission,
      displayName: 'Submission',
      fields: {},
      fieldDefs: {},
      operations: {
        submit: {
          base: 'create',
          deterministic: true,
          ...(options.withoutOf ? {} : { of: submission }),
          ...(options.withoutDirectory
            ? {}
            : {
                directory: {
                  setting: 'submissionDirectory',
                  default: 'submissions/',
                },
              }),
          ...(options.allowCreationPath ? { allowCreationPath: true } : {}),
        },
      },
    } as unknown as Definition;
    let state = {
      settings: {} as Record<string, unknown>,
      surveyHeld: false,
      pollHeld: false,
      // What looking up Survey's definition throws, where it fails.
      surveyFailure: undefined as Error | undefined,
      // The directory Survey's own `submit` declares, where it redeclares one.
      surveyDirectory: undefined as
        | { setting: string; default: string }
        | undefined,
    };
    let typeKey = (codeRef: ResolvedCodeRef) =>
      `${codeRef.module}/${codeRef.name}`;
    // Survey's and Poll's redeclarations name no type they mint, so the two
    // are the same declaration.
    let descendantDefinition = (codeRef: ResolvedCodeRef): Definition => {
      let inherited = (definition as unknown as { operations: any }).operations
        .submit;
      return {
        ...definition,
        codeRef,
        displayName: codeRef.name,
        operations: {
          submit: state.surveyDirectory
            ? {
                base: 'create',
                deterministic: true,
                directory: state.surveyDirectory,
              }
            : inherited,
        },
      } as unknown as Definition;
    };
    let held = () => [
      typeKey(submission),
      ...(state.surveyHeld ? [typeKey(survey)] : []),
      ...(state.pollHeld ? [typeKey(poll)] : []),
    ];
    let cache = new RealmPolicyCache({
      policyCard: async () => card,
      readCard: async (): Promise<IndexedInstanceSource> => ({
        url: `${card}.json`,
        realmURL: ORG,
        generation: 1,
        sourceContentHash: 'v1',
        types: [typeKey(realmPolicyRef)],
        error: null,
        failureWithheld: false,
        instance: {
          id: rri(card),
          type: 'card',
          attributes: {
            rules: [
              {
                targetType: { module: submission.module, name: 'Submission' },
                ...(options.rulePaths ? { paths: options.rulePaths } : {}),
                grants: [
                  {
                    operation: 'submit',
                    ...(options.grantPaths
                      ? { paths: options.grantPaths }
                      : {}),
                  },
                ],
              },
              ...(options.surveyRule
                ? [
                    {
                      targetType: { module: survey.module, name: 'Survey' },
                      grants: [{ operation: 'read' }],
                    },
                  ]
                : []),
            ],
          },
          meta: { adoptsFrom: realmPolicyRef },
        },
      }),
      resolveCodeRef: (codeRef) =>
        codeRef.name === 'Submission'
          ? submission
          : codeRef.name === 'Survey'
            ? survey
            : codeRef.name === 'Poll'
              ? poll
              : undefined,
      lookupDefinitionEntry: async (codeRef) => {
        if (codeRef.name === 'Submission') {
          return { definition, types: [typeKey(submission)] };
        }
        if (codeRef.name === 'Survey' && state.surveyFailure) {
          throw state.surveyFailure;
        }
        for (let descendant of [survey, poll]) {
          if (codeRef.name === descendant.name) {
            return {
              definition: descendantDefinition(descendant),
              types: [typeKey(descendant), typeKey(submission)],
            };
          }
        }
        throw new FilterRefersToNonexistentTypeError(codeRef);
      },
      toURL: (identifier) => new URL(identifier),
      isPolicyCard: (types) => types.includes(typeKey(realmPolicyRef)),
      typeKey,
      realmURL: EDUCATION,
      instanceTypesUnder: async (codeRef) =>
        typeKey(codeRef) === typeKey(submission) ? held().sort() : [],
      instanceTypeKeys: async () => held().sort(),
      realmSettings: async () => state.settings,
      revisitCard: async () => {},
    });
    return { cache, state };
  }

  async function directoryIssues(cache: RealmPolicyCache) {
    let policy = await cache.get();
    assertGrantKept(policy);
    return (policy?.issues ?? [])
      .filter(({ code }) => code === 'grant-misses-declared-directory')
      .map(({ path, message }) => ({
        path,
        names: /in `([^`]+)`/.exec(message)?.[1],
      }));
  }

  function assertGrantKept(
    policy: Awaited<ReturnType<RealmPolicyCache['get']>>,
  ) {
    if (policy?.rules[0]?.grants.length !== 1) {
      throw new Error('the grant on `submit` should be kept');
    }
  }

  module(
    'a grant on a declared create checked against its directory',
    function () {
      test('a grant covering the default directory records nothing, until the realm moves the directory, and the issue goes once it moves back', async function (assert) {
        let { cache, state } = declaredDirectorySetup({
          grantPaths: ['submissions/'],
        });
        assert.deepEqual(await directoryIssues(cache), [], 'the default');

        state.settings = { submissionDirectory: 'inbox/' };
        noteRealmIndexMoved(EDUCATION);
        await until(
          () => cache.stats.compiles === 2,
          'the realm.json change recompiles the policy',
        );
        assert.deepEqual(
          await directoryIssues(cache),
          [
            {
              path: 'rules[0].grants[0].paths',
              names: 'inbox/Submission/',
            },
          ],
          'the setting moved the directory outside the grant’s paths',
        );

        state.settings = { submissionDirectory: 'submissions/' };
        noteRealmIndexMoved(EDUCATION);
        await until(() => cache.stats.compiles === 3, 'the move back lands');
        assert.deepEqual(await directoryIssues(cache), []);

        noteRealmIndexMoved(EDUCATION);
        await until(
          () => cache.stats.revalidations === 1,
          'a move that leaves the setting alone lands',
        );
        assert.strictEqual(
          cache.stats.compiles,
          3,
          'and revalidates without compiling again',
        );
      });

      test('records nothing where the create lets a caller name a creation path', async function (assert) {
        let { cache, state } = declaredDirectorySetup({
          grantPaths: ['submissions/'],
          allowCreationPath: true,
        });
        state.settings = { submissionDirectory: 'inbox/' };
        assert.deepEqual(await directoryIssues(cache), []);
      });

      test('records nothing while the setting isn’t a directory, and the issue once it is', async function (assert) {
        let { cache, state } = declaredDirectorySetup({
          grantPaths: ['blog/'],
        });
        state.settings = { submissionDirectory: 'inbox' };
        assert.deepEqual(
          await directoryIssues(cache),
          [],
          'the create refuses on its own, naming the setting',
        );

        state.settings = { submissionDirectory: 'inbox/' };
        noteRealmIndexMoved(EDUCATION);
        await until(
          () => cache.stats.compiles === 2,
          'the corrected setting recompiles the policy',
        );
        assert.deepEqual(await directoryIssues(cache), [
          { path: 'rules[0].grants[0].paths', names: 'inbox/Submission/' },
        ]);
      });

      test('a create that names no type it mints is judged on its directory, since the card may land under any type beneath the rule’s', async function (assert) {
        assert.deepEqual(
          await directoryIssues(
            declaredDirectorySetup({
              withoutOf: true,
              grantPaths: ['submissions/Survey/'],
            }).cache,
          ),
          [],
          'a grant on a descendant’s type directory under it',
        );
        assert.deepEqual(
          await directoryIssues(
            declaredDirectorySetup({ withoutOf: true, grantPaths: ['blog/'] })
              .cache,
          ),
          [{ path: 'rules[0].grants[0].paths', names: 'submissions/' }],
          'a grant that shares no path with it',
        );
      });

      test('a rule’s paths cover the directory for a grant with none, and a rule elsewhere doesn’t', async function (assert) {
        assert.deepEqual(
          await directoryIssues(
            declaredDirectorySetup({ rulePaths: ['submissions/'] }).cache,
          ),
          [],
        );
        assert.deepEqual(
          await directoryIssues(
            declaredDirectorySetup({ rulePaths: ['blog/'] }).cache,
          ),
          [
            {
              path: 'rules[0].grants[0].operation',
              names: 'submissions/Submission/',
            },
          ],
        );
        assert.deepEqual(
          await directoryIssues(
            declaredDirectorySetup({
              rulePaths: ['submissions/'],
              grantPaths: ['submissions/Submission/'],
            }).cache,
          ),
          [],
          'a grant on the type directory the card lands in covers it',
        );
      });

      test('a descendant the realm holds cards of is checked against the directory its own create declares, as its definition and the realm setting change', async function (assert) {
        let { cache, state } = declaredDirectorySetup({
          grantPaths: ['submissions/'],
        });
        assert.deepEqual(await directoryIssues(cache), [], 'no survey yet');

        state.surveyHeld = true;
        noteRealmIndexMoved(EDUCATION);
        await until(
          () => cache.stats.compiles === 2,
          'the first survey recompiles the policy',
        );
        assert.deepEqual(
          await directoryIssues(cache),
          [],
          'a survey whose `submit` is the one it inherits lands where its rule’s type’s does',
        );

        state.surveyDirectory = {
          setting: 'surveyDirectory',
          default: 'surveys/',
        };
        noteRealmIndexMoved(ELSEWHERE);
        await until(
          () => cache.stats.compiles === 3,
          'the change to Survey’s definition recompiles the policy',
        );
        let policy = await cache.get();
        assert.deepEqual(await directoryIssues(cache), [
          { path: 'rules[0].grants[0].paths', names: 'surveys/' },
        ]);
        assert.true(
          policy?.issues.some(
            ({ code, message }) =>
              code === 'grant-misses-declared-directory' &&
              message.includes('as Survey declares it') &&
              message.includes('`surveyDirectory`'),
          ),
          'the issue names the descendant and its setting',
        );

        state.settings = { surveyDirectory: 'submissions/surveys/' };
        noteRealmIndexMoved(EDUCATION);
        await until(
          () => cache.stats.compiles === 4,
          'the realm.json change recompiles the policy',
        );
        assert.deepEqual(
          await directoryIssues(cache),
          [],
          'the setting moved Survey’s directory inside the grant’s paths',
        );
      });

      test('a descendant’s directory is checked where its rule’s type declares the create with no directory, and descendants that declare it alike are named together', async function (assert) {
        let { cache, state } = declaredDirectorySetup({
          withoutDirectory: true,
          grantPaths: ['submissions/'],
        });
        state.surveyHeld = true;
        state.pollHeld = true;
        state.surveyDirectory = {
          setting: 'surveyDirectory',
          default: 'surveys/',
        };
        let policy = await cache.get();
        assert.deepEqual(await directoryIssues(cache), [
          { path: 'rules[0].grants[0].paths', names: 'surveys/' },
        ]);
        assert.true(
          policy?.issues.some(({ message }) =>
            message.includes('as Poll and Survey declare it'),
          ),
          'one issue names both descendants',
        );
      });

      test('a descendant lookup that throws fails the compile where a later rule names that type, rather than dropping the rule', async function (assert) {
        let { cache, state } = declaredDirectorySetup({
          grantPaths: ['submissions/'],
          surveyRule: true,
        });
        state.surveyHeld = true;
        state.surveyFailure = new Error('connection reset');
        await assert.rejects(
          cache.get(),
          /connection reset/,
          'the rule on Survey reads Survey again, and fails',
        );
      });
    },
  );

  test('a refresh that a move lands under while it reads answers its read, and is not kept', async function (assert) {
    let { cache, state } = setup();
    let release!: () => void;
    state.readGate = new Promise((resolve) => (release = resolve));
    let pending = cache.get();
    await until(() => state.reads === 1, 'the read is under way');

    noteRealmIndexMoved(ORG);
    state.readGate = undefined;
    release();
    assert.strictEqual((await pending)?.version, 'v1', 'the read is answered');

    state.version = 'v2';
    let next = await cache.get();
    assert.strictEqual(
      next?.version,
      'v2',
      'the next read does not take the superseded refresh from memory',
    );
  });

  test('a move that lands while a warm entry is being refreshed starts a refresh of its own, so one edit can compile twice', async function (assert) {
    let { cache, state } = setup();
    setNow(1_000_000);
    let before = await cache.get();
    assert.strictEqual(cache.stats.compiles, 1);

    let release!: () => void;
    state.readGate = new Promise((resolve) => (release = resolve));
    setNow(1_003_000);
    assert.strictEqual(
      await cache.get(),
      before,
      'a read nearing the bound is answered from memory',
    );
    await until(() => state.reads === 2, 'the refresh it starts is under way');

    state.fields = { teacherUserIds: 'contains' };
    noteRealmIndexMoved(EDUCATION);
    await until(() => state.reads === 3, 'the move starts a second refresh');
    state.readGate = undefined;
    release();
    await until(() => cache.stats.compiles === 3, 'both refreshes compile');

    let after = await cache.get();
    assert.notStrictEqual(after, before, 'the edit is compiled');
    assert.strictEqual(await cache.get(), after, 'and is kept');
    assert.strictEqual(state.reads, 3, 'with no further read of the card');
    assert.strictEqual(cache.stats.compiles, 3, 'and no further compile');
  });
});
