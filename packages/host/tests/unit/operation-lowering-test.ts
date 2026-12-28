import { module, test } from 'qunit';

import {
  Loader,
  VirtualNetwork,
  baseRealm,
  fetcher,
  definitionKind,
  getFieldDefinitions,
  identifyCard,
  loadCardDef,
  maybeHandleScopedCSSRequest,
  type CodeRef,
  type Definition,
  type LowerOperationDeclarationsResult,
} from '@cardstack/runtime-common';
import {
  DEFINITION_FREE_BASE_OPERATIONS,
  lowerOperationDeclarations,
  slotKeyKinds,
} from '@cardstack/runtime-common/card-operations';

import ENV from '@cardstack/host/config/environment';
import { shimExternals } from '@cardstack/host/lib/externals';

import { testRealmURL } from '../helpers';

import { shimTestModule } from '../helpers/identity-tags';

import type { BaseDef, CardDef } from '@cardstack/base/card-api';
import type * as CardAPI from '@cardstack/base/card-api';
import type * as OperationsModule from '@cardstack/base/operations';

let { resolvedBaseRealmURL } = ENV;

// Lowering turns an `@operation` declaration — which references classes and
// spells its work in convenience clauses — into the base-operation data plus
// BXL the realm executes. The BXL is asserted verbatim: the program text is
// the contract with the executor, and a canonicalization change that alters
// it is exactly what these assertions exist to catch.
module('Unit | operation lowering', function (hooks) {
  let loader: Loader;
  let api: typeof CardAPI;
  let operations: typeof OperationsModule;
  let virtualNetwork: VirtualNetwork;
  let StringField: typeof CardAPI.FieldDef;
  let NumberField: typeof CardAPI.FieldDef;
  // Shared shapes the per-test card classes link to and contain.
  let fixtures: {
    Author: typeof CardDef;
    Comment: typeof CardAPI.FieldDef;
    Activity: typeof CardDef;
  };

  hooks.beforeEach(async function () {
    virtualNetwork = new VirtualNetwork();
    virtualNetwork.addURLMapping(
      new URL(baseRealm.url),
      new URL(resolvedBaseRealmURL),
    );
    virtualNetwork.addRealmMapping('@cardstack/base/', resolvedBaseRealmURL);
    virtualNetwork.addRealmMapping(
      '@cardstack/pretui/',
      ENV.resolvedPretuiRealmURL,
    );
    virtualNetwork.addImportMap('@cardstack/boxel-icons/', (rest) => {
      return `${ENV.iconsURL}/@cardstack/boxel-icons/v1/icons/${rest}.js`;
    });
    shimExternals(virtualNetwork);
    let fetch = fetcher(virtualNetwork.fetch, [
      async (req, next) => {
        return (await maybeHandleScopedCSSRequest(req)) || next(req);
      },
    ]);
    loader = new Loader(fetch, virtualNetwork.resolveImport, {
      virtualNetwork,
    });

    api = await loader.import<typeof CardAPI>('@cardstack/base/card-api');
    operations = await loader.import<typeof OperationsModule>(
      '@cardstack/base/operations',
    );
    ({ default: StringField } = await loader.import<
      typeof import('@cardstack/base/string')
    >('@cardstack/base/string'));
    ({ default: NumberField } = await loader.import<
      typeof import('@cardstack/base/number')
    >('@cardstack/base/number'));

    let { field, contains, linksTo, linksToMany, CardDef, FieldDef } = api;

    class Author extends CardDef {
      static displayName = 'Author';
      @field name = contains(StringField);
    }
    class Address extends FieldDef {
      static displayName = 'Address';
      @field city = contains(StringField);
    }
    class Comment extends FieldDef {
      static displayName = 'Comment';
      @field body = contains(StringField);
      @field postedBy = contains(StringField);
      @field author = linksTo(() => Author);
      @field where = contains(Address);
    }
    class Activity extends CardDef {
      static displayName = 'Activity';
      @field label = contains(StringField);
      @field postedBy = contains(StringField);
      @field owner = linksTo(() => Author);
      @field witnesses = linksToMany(() => Author);
    }
    shim({ Author, Address, Comment, Activity });
    fixtures = {
      Author: Author as unknown as typeof CardDef,
      Comment: Comment as unknown as typeof CardAPI.FieldDef,
      Activity: Activity as unknown as typeof CardDef,
    };
  });

  // Register a class under `${testRealmURL}<name>` so `lookupDefinition` can
  // load it back by the code ref its tag names.
  function shim(exports: Record<string, typeof BaseDef>) {
    for (let [name, def] of Object.entries(exports)) {
      shimTestModule(loader, `${testRealmURL}${name.toLowerCase()}`, {
        [name]: def,
      });
    }
  }

  function buildDefinition(def: typeof BaseDef): Definition {
    let { fields, fieldDefs } = getFieldDefinitions(api, def);
    return {
      codeRef: identifyCard(def)!,
      displayName: (def as typeof CardDef).displayName ?? null,
      fields,
      fieldDefs,
      // The kind the module-prerender route records, not an assumption: it is
      // what decides which behaviors a type may build an operation on, so a
      // file def's declarations have to be lowered against the kind the
      // definition cache would really carry for it.
      type: definitionKind(def),
    };
  }

  // Resolve a code ref through the loader, the way the module-prerender route
  // does — so a path may reach a base-realm type (`cardInfo`) as readily as a
  // shimmed one.
  async function lookupDefinition(
    codeRef: CodeRef,
  ): Promise<Definition | undefined> {
    try {
      return buildDefinition(await loadCardDef(codeRef, { loader }));
    } catch {
      return undefined;
    }
  }

  // Lower every operation declared on `def`, the way the module-prerender
  // route does when it builds the def's definition-cache entry.
  async function lower(
    def: typeof BaseDef,
  ): Promise<LowerOperationDeclarationsResult> {
    return await lowerOperationDeclarations(
      operations.getDeclaredOperations(def),
      {
        definition: buildDefinition(def),
        lookupDefinition,
        identifyCard: (target) => identifyCard(target),
      },
    );
  }

  function codes(result: LowerOperationDeclarationsResult): string[] {
    return result.issues.map((issue) => issue.code);
  }

  // -------------------------------------------------------------------------
  // The convenience forms
  // -------------------------------------------------------------------------

  test('append lowers to an append statement, with a link-typed member as a card identity', async function (assert) {
    let { field, contains, containsMany, CardDef } = api;
    let { operation, params, actor, linkTo } = operations;
    class Report extends CardDef {
      static displayName = 'Report';
      @field title = contains(StringField);
      @field comments = containsMany(fixtures.Comment);
      @operation static addComment = {
        base: 'transform',
        params: { body: StringField, author: linkTo(() => fixtures.Author) },
        append: {
          to: 'comments',
          value: {
            body: params('body'),
            postedBy: actor(),
            author: params('author'),
          },
        },
      } satisfies OperationsModule.OperationDeclaration;
    }
    shim({ Report });

    let { operations: lowered, issues } = await lower(Report);
    assert.deepEqual(issues, [], 'the declaration lowers cleanly');
    assert.deepEqual(
      lowered.addComment,
      {
        base: 'transform',
        params: {
          body: { kind: 'field', codeRef: identifyCard(StringField)! },
          author: { kind: 'link', codeRef: identifyCard(fixtures.Author)! },
        },
        program: {
          source:
            'append(.comments;{body:params("body"),postedBy:actor(),author:card(params("author"))});',
          syntax: 'solidified',
        },
        deterministic: true,
        readsActor: true,
      },
      'a link-typed member becomes a card identity while a scalar one stays the bare builtin, and a program naming the actor says so',
    );
  });

  test('an actor in a link position is an authoring issue, not a spelling the lowering repairs', async function (assert) {
    let { field, contains, containsMany, linksTo, CardDef } = api;
    let { operation, actor } = operations;
    class Report extends CardDef {
      static displayName = 'Report';
      @field title = contains(StringField);
      @field owner = linksTo(() => fixtures.Author);
      @field comments = containsMany(fixtures.Comment);
      @operation static claim = {
        base: 'transform',
        set: { owner: actor() },
      } satisfies OperationsModule.OperationDeclaration;
      @operation static addComment = {
        base: 'transform',
        append: { to: 'comments', value: { author: actor() } },
      } satisfies OperationsModule.OperationDeclaration;
    }
    shim({ Report });

    let result = await lower(Report);
    assert.deepEqual(codes(result), ['actor-not-a-card', 'actor-not-a-card']);
    assert.deepEqual(
      result.issues.map((issue) => issue.path),
      ['set.owner', 'append.value.author'],
      'both the field itself and a member of a contained value are reached',
    );
    assert.true(
      result.issues[0].message.includes('linkTo(…)'),
      'the message names the declaration that does express a link to a person',
    );
    assert.true(
      result.operations.claim.invalid,
      'an operation carrying the issue reports it rather than running',
    );
  });

  test('a create fills a link field with a card identity, and the caller is not one', async function (assert) {
    let { field, contains, CardDef } = api;
    let { operation, actor } = operations;
    class Classroom extends CardDef {
      static displayName = 'Classroom';
      @field name = contains(StringField);
      @operation static addActivity = {
        base: 'create',
        of: () => fixtures.Activity,
        fill: { owner: actor() },
      } satisfies OperationsModule.OperationDeclaration;
      @operation static addWitnessed = {
        base: 'create',
        of: () => fixtures.Activity,
        fill: { witnesses: [actor()] },
      } satisfies OperationsModule.OperationDeclaration;
    }
    shim({ Classroom });

    let result = await lower(Classroom);
    assert.deepEqual(
      result.issues.map((issue) => [issue.code, issue.path]),
      [
        ['actor-not-a-card', 'fill.owner'],
        ['actor-not-a-card', 'fill.witnesses[0]'],
      ],
      'a link collection is filled with a list, so every entry is an identity too',
    );
  });

  test('set lowers to one assignment per field, and a scalar reference stays a bare builtin', async function (assert) {
    let { field, contains, CardDef } = api;
    let { operation, params, actor } = operations;
    class Report extends CardDef {
      static displayName = 'Report';
      @field status = contains(StringField);
      @field closedBy = contains(StringField);
      @operation static close = {
        base: 'transform',
        params: { note: StringField },
        set: {
          status: 'closed',
          closedBy: actor(),
          'cardInfo.notes': params('note'),
        },
      } satisfies OperationsModule.OperationDeclaration;
    }
    shim({ Report });

    let { operations: lowered, issues } = await lower(Report);
    assert.deepEqual(issues, [], 'the declaration lowers cleanly');
    assert.strictEqual(
      lowered.close.program?.source,
      [
        '.status="closed";',
        '.closedBy=actor();',
        '.cardInfo.notes=params("note");',
      ].join('\n'),
      'a scalar field reads the builtin directly',
    );
  });

  test('assert lowers to a uniqueness precondition keyed by the collection kind', async function (assert) {
    let { field, contains, containsMany, linksToMany, CardDef } = api;
    let { operation, params, actor } = operations;
    class Report extends CardDef {
      static displayName = 'Report';
      @field tags = containsMany(StringField);
      @field reviewers = linksToMany(() => fixtures.Author, {
        searchable: true,
      });
      @field title = contains(StringField);
      @operation static addTag = {
        base: 'transform',
        params: { tag: StringField },
        assert: {
          unique: 'tags',
          by: params('tag'),
          message: 'already tagged',
        },
        append: { to: 'tags', value: params('tag') },
      } satisfies OperationsModule.OperationDeclaration;
      @operation static addReviewer = {
        base: 'transform',
        params: { who: StringField },
        assert: { unique: 'reviewers', by: params('who'), snapshot: true },
      } satisfies OperationsModule.OperationDeclaration;
      @operation static claimReview = {
        base: 'transform',
        assert: { unique: 'reviewers', by: actor(), snapshot: true },
      } satisfies OperationsModule.OperationDeclaration;
      @operation static tagSelf = {
        base: 'transform',
        assert: { unique: 'tags', by: actor() },
        append: { to: 'tags', value: actor() },
      } satisfies OperationsModule.OperationDeclaration;
    }
    shim({ Report });

    let { operations: lowered, issues } = await lower(Report);
    assert.deepEqual(
      issues.map((issue) => [issue.code, issue.path]),
      [['actor-not-a-card', 'assert.by']],
      'only the comparison against a link collection is refused',
    );
    assert.strictEqual(
      lowered.addTag.program?.source,
      [
        'assert(all(.tags[];.!=params("tag"));"already tagged");',
        'append(.tags;params("tag"));',
      ].join('\n'),
      'a contained collection compares the item itself, and the precondition runs before the write',
    );
    assert.strictEqual(
      lowered.addReviewer.program?.source,
      'assert(all(.reviewers[];.id!=params("who"));"reviewers already holds this value");',
      'a link collection compares the linked card id against the identity itself — not against a card() projection — and an omitted message gets a default',
    );
    assert.strictEqual(
      lowered.tagSelf.program?.source,
      [
        'assert(all(.tags[];.!=actor());"tags already holds this value");',
        'append(.tags;actor());',
      ].join('\n'),
      'a contained collection compares the caller id against the item itself',
    );
    assert.true(
      lowered.claimReview.invalid,
      'while a link collection compares against a linked card id, which the caller is not',
    );
    assert.true(
      lowered.addReviewer.snapshot,
      'the gathering the author opted into travels with the program that needs it',
    );
    assert.strictEqual(
      lowered.addTag.snapshot,
      undefined,
      'while an assert the stored document can answer asks for none',
    );
  });

  test('a create lowers `of` to a code ref and keeps `fill` a marker-carrying template', async function (assert) {
    let { field, contains, CardDef } = api;
    let { operation, params, actor, linkTo } = operations;
    class Classroom extends CardDef {
      static displayName = 'Classroom';
      @field name = contains(StringField);
      @operation static addActivity = {
        base: 'create',
        params: { label: StringField, teacher: linkTo(() => fixtures.Author) },
        of: () => fixtures.Activity,
        fill: { label: params('label'), postedBy: actor() },
      } satisfies OperationsModule.OperationDeclaration;
    }
    shim({ Classroom });

    let { operations: lowered, issues } = await lower(Classroom);
    assert.deepEqual(issues, [], 'the declaration lowers cleanly');
    assert.deepEqual(
      lowered.addActivity,
      {
        base: 'create',
        params: {
          label: { kind: 'field', codeRef: identifyCard(StringField)! },
          teacher: { kind: 'link', codeRef: identifyCard(fixtures.Author)! },
        },
        of: identifyCard(fixtures.Activity),
        fill: {
          label: { $ref: 'params', key: 'label' },
          postedBy: { $ref: 'actor' },
        },
        deterministic: true,
        readsActor: true,
      },
      'a linkTo param is a link entry, fill stays data for the coordinator to substitute, and an actor marker inside it is reported the same as one in a program',
    );
  });

  test('a query lowers to an entry-wire query template with code refs in the type slots', async function (assert) {
    let { field, contains, CardDef } = api;
    let { operation, actor, params } = operations;
    class Report extends CardDef {
      static displayName = 'Report';
      @field title = contains(StringField);
      @operation static mine = {
        base: 'query',
        params: { term: StringField },
        query: {
          filter: {
            on: () => fixtures.Author,
            eq: { name: actor() },
          },
          sort: [{ by: 'name', on: () => fixtures.Author, direction: 'desc' }],
          page: { size: 20, number: 0 },
          queryString: params('term'),
          realms: [testRealmURL],
        },
      } satisfies OperationsModule.OperationDeclaration;
    }
    shim({ Report });

    let { operations: lowered, issues } = await lower(Report);
    assert.deepEqual(issues, [], 'the declaration lowers cleanly');
    assert.deepEqual(
      lowered.mine.query,
      {
        filter: {
          every: [
            {
              'item.on': identifyCard(fixtures.Author),
              eq: { 'item.name': { $ref: 'actor' } },
            },
            { matches: { $ref: 'params', key: 'term' } },
          ],
        },
        sort: [
          {
            by: 'item.name',
            'item.on': identifyCard(fixtures.Author),
            direction: 'desc',
          },
        ],
        page: { size: 20, number: 0 },
        realms: [testRealmURL],
      },
      'the type anchors resolve to code refs, field paths gain item. addressing, and the declared term becomes a matches conjunct',
    );
  });

  test('a full-text term is refused beside a filter already nested as deep as a search allows', async function (assert) {
    let { field, contains, CardDef } = api;
    let { operation, params } = operations;
    // Ten levels: the most a search accepts, and one more once `queryString`
    // becomes a conjunct beside it.
    let filter: Record<string, unknown> = {
      on: () => fixtures.Author,
      eq: { name: 'x' },
    };
    for (let i = 0; i < 9; i++) {
      filter = { every: [filter] };
    }
    class Report extends CardDef {
      static displayName = 'Report';
      @field title = contains(StringField);
      @operation static plain = {
        base: 'query',
        query: { filter: filter as never },
      } satisfies OperationsModule.OperationDeclaration;
      @operation static withTerm = {
        base: 'query',
        params: { term: StringField },
        query: { filter: filter as never, queryString: params('term') },
      } satisfies OperationsModule.OperationDeclaration;
    }
    shim({ Report });

    let { operations: lowered, issues } = await lower(Report);
    assert.deepEqual(
      issues.map((issue) => [issue.operation, issue.code, issue.path]),
      [['withTerm', 'invalid-query', 'query']],
      'only the declaration the conjunct pushes past the limit is refused',
    );
    assert.ok(lowered.plain, 'the filter alone lowers');
  });

  test('a raw program is canonicalized rather than stored as written', async function (assert) {
    let { field, contains, CardDef } = api;
    let { operation, bxl } = operations;
    class Report extends CardDef {
      static displayName = 'Report';
      @field status = contains(StringField);
      @field revision = contains(NumberField);
      @operation static escalate = {
        base: 'transform',
        transformations: bxl`.status = "escalated"; .revision = IF(.revision = null; 1; .revision + 1);`,
      } satisfies OperationsModule.OperationDeclaration;
    }
    shim({ Report });

    let { operations: lowered, issues } = await lower(Report);
    assert.deepEqual(issues, [], 'the program parses');
    assert.deepEqual(
      lowered.escalate.program,
      {
        source:
          '.status="escalated";\n.revision=IF(.revision==null;1;.revision+1);',
        syntax: 'solidified',
      },
      "the author's Excel-style comparison is stored in canonical form",
    );
  });

  test('an output projection lowers to the program it describes', async function (assert) {
    let { field, contains, CardDef } = api;
    let { operation, actor } = operations;
    class Report extends CardDef {
      static displayName = 'Report';
      @field title = contains(StringField);
      @operation static read: OperationsModule.OperationDeclaration = {
        base: 'read',
        output: { label: actor() },
      };
    }
    shim({ Report });

    let { operations: lowered, issues } = await lower(Report);
    assert.deepEqual(issues, [], 'the projection lowers cleanly');
    assert.deepEqual(
      lowered.read,
      {
        base: 'read',
        output: { source: '{label:actor()}', syntax: 'solidified' },
        deterministic: true,
        readsActor: true,
      },
      'a declarative projection and a raw program reach the realm in one form, and a projection reading the actor is reported like any other stage',
    );
  });

  test('an author-supplied optimistic flag is carried through', async function (assert) {
    let { field, contains, CardDef } = api;
    let { operation } = operations;
    class Report extends CardDef {
      static displayName = 'Report';
      @field status = contains(StringField);
      @operation static close = {
        base: 'transform',
        optimistic: false,
        set: { status: 'closed' },
      } satisfies OperationsModule.OperationDeclaration;
    }
    shim({ Report });

    let { operations: lowered } = await lower(Report);
    assert.false(
      lowered.close.optimistic,
      "the author's override reaches the client unchanged",
    );
  });

  test('a non-grantable declaration is carried through, and nothing else is marked', async function (assert) {
    let { field, contains, containsMany, CardDef } = api;
    let { operation } = operations;
    class Ledger extends CardDef {
      static displayName = 'Ledger';
      @field status = contains(StringField);
      @field entries = containsMany(StringField);
      @operation static seal = {
        base: 'transform',
        nonGrantable: true,
        set: { status: 'sealed' },
      } satisfies OperationsModule.OperationDeclaration;
      @operation static reopen = {
        base: 'transform',
        set: { status: 'open' },
      } satisfies OperationsModule.OperationDeclaration;
      @operation static appendContainsMany = {
        base: 'appendContainsMany',
        nonGrantable: true,
      } satisfies OperationsModule.OperationDeclaration;
      @operation static broken = {
        base: 'transform',
        nonGrantable: true,
        set: { missing: 'x' },
      } satisfies OperationsModule.OperationDeclaration;
    }
    shim({ Ledger });

    let { operations: lowered, issues } = await lower(Ledger);
    assert.deepEqual(
      issues.map((issue) => `${issue.operation}: ${issue.code}`),
      ['broken: unknown-field'],
      'only the declaration naming a missing field has findings',
    );
    assert.true(lowered.seal.nonGrantable, 'the flag reaches the realm');
    assert.false(
      'nonGrantable' in lowered.reopen,
      'a declaration that does not ask carries no flag',
    );
    assert.deepEqual(
      lowered.appendContainsMany,
      { base: 'appendContainsMany', deterministic: true, nonGrantable: true },
      'the built-in append, marked, lowers to no items, which the executor reads as the built-in',
    );
    assert.true(lowered.broken.invalid, 'the broken declaration is invalid');
    assert.true(
      lowered.broken.nonGrantable,
      'and a finding against it does not make it grantable',
    );
  });

  test('a label is lowered onto the entry as written, on every base', async function (assert) {
    let { field, contains, containsMany, CardDef } = api;
    let { operation } = operations;
    class Inbox extends CardDef {
      static displayName = 'Inbox';
      @field status = contains(StringField);
      @field notes = containsMany(StringField);
      @operation static archive = {
        base: 'transform',
        label: 'Archive this inbox',
        set: { status: 'archived' },
      } satisfies OperationsModule.OperationDeclaration;
      @operation static read = {
        base: 'read',
        label: 'Read your inbox',
      } satisfies OperationsModule.OperationDeclaration;
      @operation static appendContainsMany = {
        base: 'appendContainsMany',
        label: 'Add a note',
      } satisfies OperationsModule.OperationDeclaration;
      @operation static reopen = {
        base: 'transform',
        set: { status: 'open' },
      } satisfies OperationsModule.OperationDeclaration;
    }
    shim({ Inbox });

    let { operations: lowered, issues } = await lower(Inbox);
    assert.deepEqual(issues, [], 'a valid label is no finding');
    assert.strictEqual(lowered.archive.label, 'Archive this inbox');
    assert.strictEqual(lowered.read.label, 'Read your inbox');
    assert.deepEqual(
      lowered.appendContainsMany,
      { base: 'appendContainsMany', deterministic: true, label: 'Add a note' },
      'the label rides beside the rest of the lowered declaration',
    );
    assert.false(
      'label' in lowered.reopen,
      'a declaration without a label lowers exactly as before',
    );

    // Lowering is exported over plain data, so an entry the decorator never
    // saw can reach it. A label that is not a short line of plain text makes
    // the entry invalid, so invoking it is refused, and is not stored.
    let context: Parameters<typeof lowerOperationDeclarations>[1] = {
      definition: buildDefinition(Inbox),
      lookupDefinition,
      identifyCard: (target) => identifyCard(target),
    };
    let refused = await lowerOperationDeclarations(
      {
        empty: { base: 'update', label: '  ' },
        long: { base: 'update', label: 'x'.repeat(81) },
        markup: { base: 'update', label: '<b>Archive</b>' },
        multiline: { base: 'update', label: 'Archive\nthis inbox' },
        notText: { base: 'update', label: 42 },
      } as unknown as Record<string, OperationsModule.OperationDeclaration>,
      context,
    );
    assert.deepEqual(
      refused.issues.map(
        (issue) => `${issue.operation} ${issue.path}: ${issue.code}`,
      ),
      [
        'empty label: invalid-label',
        'long label: invalid-label',
        'markup label: invalid-label',
        'multiline label: invalid-label',
        'notText label: invalid-label',
      ],
    );
    for (let name of Object.keys(refused.operations)) {
      assert.true(refused.operations[name].invalid, `${name} is invalid`);
      assert.false(
        'label' in refused.operations[name],
        `${name} stores no label`,
      );
      assert.deepEqual(
        refused.operations[name].issues?.map((issue) => issue.code),
        ['invalid-label'],
        `${name} carries its finding`,
      );
    }
  });

  test('an explain lowers to its params, and is non-grantable whatever reaches lowering', async function (assert) {
    let { CardDef } = api;
    let { operation } = operations;
    class Policy extends CardDef {
      static displayName = 'Policy';
      @operation static explain = {
        base: 'explain',
        params: {
          actor: StringField,
          target: StringField,
          operation: StringField,
        },
        nonGrantable: true,
      } satisfies OperationsModule.OperationDeclaration;
    }
    shim({ Policy });

    let { operations: lowered, issues } = await lower(Policy);
    assert.deepEqual(issues, [], 'the declaration lowers clean');
    assert.strictEqual(lowered.explain.base, 'explain');
    assert.deepEqual(
      Object.keys(lowered.explain.params ?? {}).sort(),
      ['actor', 'operation', 'target'],
      'the question travels as declared params',
    );
    assert.true(lowered.explain.nonGrantable, 'the flag reaches the realm');

    // Lowering is exported over plain data, so an entry the decorator never
    // saw can reach it. One that leaves the flag off is marked anyway, and one
    // that reshapes the answer is recorded as unreachable.
    let context: Parameters<typeof lowerOperationDeclarations>[1] = {
      definition: buildDefinition(Policy),
      lookupDefinition,
      identifyCard: (target) => identifyCard(target),
    };
    let unmarked = await lowerOperationDeclarations(
      { explain: { base: 'explain' } } as unknown as Record<
        string,
        OperationsModule.OperationDeclaration
      >,
      context,
    );
    assert.true(
      unmarked.operations.explain.nonGrantable,
      'an explain is never grantable, flag or no flag',
    );
    let projected = await lowerOperationDeclarations(
      {
        explain: {
          base: 'explain',
          nonGrantable: true,
          output: { decision: { $bxl: '.decision' } },
        },
      } as unknown as Record<string, OperationsModule.OperationDeclaration>,
      context,
    );
    assert.deepEqual(
      codes(projected),
      ['unrunnable-program'],
      'a projection over the explanation is recorded as never reached',
    );
    assert.true(projected.operations.explain.invalid);
  });

  test('a validate lowers with no payload, and is non-grantable whatever reaches lowering', async function (assert) {
    let { CardDef } = api;
    let { operation } = operations;
    class Policy extends CardDef {
      static displayName = 'Policy';
      @operation static validate = {
        base: 'validate',
        nonGrantable: true,
      } satisfies OperationsModule.OperationDeclaration;
    }
    shim({ Policy });

    let { operations: lowered, issues } = await lower(Policy);
    assert.deepEqual(issues, [], 'the declaration lowers clean');
    assert.strictEqual(lowered.validate.base, 'validate');
    assert.true(lowered.validate.nonGrantable, 'the flag reaches the realm');

    // Lowering is exported over plain data, so an entry the decorator never
    // saw can reach it. One that leaves the flag off is marked anyway, and one
    // that reshapes the answer is recorded as unreachable.
    let context: Parameters<typeof lowerOperationDeclarations>[1] = {
      definition: buildDefinition(Policy),
      lookupDefinition,
      identifyCard: (target) => identifyCard(target),
    };
    let unmarked = await lowerOperationDeclarations(
      { validate: { base: 'validate' } } as unknown as Record<
        string,
        OperationsModule.OperationDeclaration
      >,
      context,
    );
    assert.true(
      unmarked.operations.validate.nonGrantable,
      'a validate is never grantable, flag or no flag',
    );
    let projected = await lowerOperationDeclarations(
      {
        validate: {
          base: 'validate',
          nonGrantable: true,
          output: { issues: { $bxl: '.issues' } },
        },
      } as unknown as Record<string, OperationsModule.OperationDeclaration>,
      context,
    );
    assert.deepEqual(
      codes(projected),
      ['unrunnable-program'],
      'a projection over the validation is recorded as never reached',
    );
    assert.true(projected.operations.validate.invalid);

    let withPayload = await lowerOperationDeclarations(
      {
        validate: {
          base: 'validate',
          nonGrantable: true,
          params: { realm: { type: 'string' } },
          input: { $bxl: '{ strict: true }' },
        },
      } as unknown as Record<string, OperationsModule.OperationDeclaration>,
      context,
    );
    assert.deepEqual(
      withPayload.issues.map((issue) => [issue.code, issue.path]),
      [
        ['unrunnable-program', 'params'],
        ['unrunnable-program', 'input'],
      ],
      'a payload stage on a validate is recorded as never read',
    );
    assert.strictEqual(
      withPayload.operations.validate.params,
      undefined,
      'and no payload schema is stored for one',
    );
    assert.strictEqual(withPayload.operations.validate.input, undefined);
  });

  test("a card's create, update and delete carry no output, whatever base each builds on", async function (assert) {
    // A card's write routes carry out these three names and answer as they
    // always do, so a projection would reshape an /_operations call's answer
    // alone. The decorator refuses one where it is written; these are driven
    // from raw records because a stored entry outlives the code that built it.
    let { field, contains, CardDef } = api;
    class Memo extends CardDef {
      static displayName = 'Memo';
      @field status = contains(StringField);
    }
    shim({ Memo });
    let output = { $bxl: '{ status: .data.attributes.status }' };
    let result = await lowerOperationDeclarations(
      {
        create: { base: 'create', of: () => fixtures.Activity, output },
        update: { base: 'update', output },
        delete: { base: 'transform', set: { status: 'withdrawn' }, output },
        archive: { base: 'transform', set: { status: 'archived' }, output },
      } as unknown as Record<string, OperationsModule.OperationDeclaration>,
      {
        definition: buildDefinition(Memo),
        lookupDefinition,
        identifyCard: (target) => identifyCard(target),
      },
    );
    assert.deepEqual(
      result.issues.map((issue) => [issue.operation, issue.code, issue.path]),
      [
        ['create', 'output-on-card-route-write', 'output'],
        ['update', 'output-on-card-route-write', 'output'],
        ['delete', 'output-on-card-route-write', 'output'],
      ],
      'each of the three names is refused its projection, a soft delete on transform included',
    );
    for (let name of ['create', 'update', 'delete']) {
      assert.true(result.operations[name].invalid, `the ${name} is invalid`);
      assert.strictEqual(
        result.operations[name].output,
        undefined,
        `no projection is stored for the ${name}`,
      );
    }
    assert.notOk(
      result.operations.archive.invalid,
      'a write under any other name is invoked only through /_operations, so it keeps its projection',
    );
    assert.ok(result.operations.archive.output);
  });

  // -------------------------------------------------------------------------
  // The source-level writes
  // -------------------------------------------------------------------------

  test('an appendLine on a file def lowers to its payload and nothing else', async function (assert) {
    let { FileDef } = api;
    let { operation } = operations;
    class LogFile extends FileDef {
      static displayName = 'LogFile';
      @operation static record = {
        base: 'appendLine',
        params: { line: StringField },
      } satisfies OperationsModule.OperationDeclaration;
    }
    shim({ LogFile });

    let { operations: lowered, issues } = await lower(LogFile);
    assert.deepEqual(issues, [], 'the declaration lowers cleanly');
    assert.deepEqual(
      lowered.record,
      {
        base: 'appendLine',
        params: {
          line: { kind: 'field', codeRef: identifyCard(StringField)! },
        },
        deterministic: true,
      },
      'there is no program: the base operation appends the line the payload carries',
    );
  });

  test('an appendContainsMany keeps its item a marker-carrying template, per field', async function (assert) {
    let { field, contains, containsMany, CardDef } = api;
    let { operation, params, linkTo } = operations;
    class EventLog extends CardDef {
      static displayName = 'EventLog';
      @field title = contains(StringField);
      @field events = containsMany(fixtures.Comment);
      @field labels = containsMany(StringField);
      @operation static log = {
        base: 'appendContainsMany',
        params: { body: StringField, author: linkTo(() => fixtures.Author) },
        field: 'events',
        item: { body: params('body'), author: params('author') },
      } satisfies OperationsModule.OperationDeclaration;
      @operation static logBoth = {
        base: 'appendContainsMany',
        params: { body: StringField, label: StringField },
        fields: {
          events: { body: params('body') },
          labels: params('label'),
        },
      } satisfies OperationsModule.OperationDeclaration;
    }
    shim({ EventLog });

    let { operations: lowered, issues } = await lower(EventLog);
    assert.deepEqual(issues, [], 'both declarations lower cleanly');
    assert.deepEqual(
      lowered.log.items,
      {
        events: {
          body: { $ref: 'params', key: 'body' },
          author: { $ref: 'params', key: 'author' },
        },
      },
      'the item reaches the realm as data to substitute into the stored file, not as a program',
    );
    assert.strictEqual(
      lowered.log.program,
      undefined,
      'an append runs no BXL at all',
    );
    assert.deepEqual(
      lowered.logBoth.items,
      {
        events: { body: { $ref: 'params', key: 'body' } },
        labels: { $ref: 'params', key: 'label' },
      },
      'each named field carries its own item, and a collection of primitives takes a bare value',
    );
  });

  test('an item member is lowered against the field it lands in', async function (assert) {
    // An item is a record of the item type's fields, and nothing about its
    // own shape says which of them hold a card identity — so each member is
    // read against its own field, the way a `fill`'s members are. The caller
    // is a user id and no card stands for one, so an actor in a link position
    // names a link that cannot resolve.
    let { field, containsMany, CardDef } = api;
    let { operation, actor } = operations;
    class EventLog extends CardDef {
      static displayName = 'EventLog';
      @field events = containsMany(fixtures.Comment);
      @operation static log: OperationsModule.OperationDeclaration = {
        base: 'appendContainsMany',
        field: 'events',
        // `body` is a string field and `author` a link, so the same marker
        // would be read two different ways in the two slots.
        item: { body: actor(), author: actor() },
      };
    }
    shim({ EventLog });

    let result = await lower(EventLog);
    assert.deepEqual(
      result.issues.map((issue) => [issue.code, issue.path]),
      [['actor-not-a-card', 'item.author']],
      'only the member whose field is a link is refused',
    );
    assert.deepEqual(
      result.operations.log.items,
      { events: { body: { $ref: 'actor' }, author: { $ref: 'actor' } } },
      'and both are stored as written, so invoking it reports the finding',
    );
  });

  test('a realmConfig reference lowers to the builtin in a program and stays a marker in a template', async function (assert) {
    let { field, contains, containsMany, CardDef } = api;
    let { operation, realmConfig } = operations;
    class Report extends CardDef {
      static displayName = 'Report';
      @field status = contains(StringField);
      @field tags = containsMany(StringField);
      @field events = containsMany(fixtures.Comment);
      @operation static escalate = {
        base: 'transform',
        set: { status: realmConfig('escalatedStatus') },
        append: { to: 'tags', value: realmConfig() },
      } satisfies OperationsModule.OperationDeclaration;
      @operation static logDefault = {
        base: 'appendContainsMany',
        field: 'events',
        item: { body: realmConfig('defaultNote') },
      } satisfies OperationsModule.OperationDeclaration;
      @operation static open = {
        base: 'create',
        of: () => fixtures.Activity,
        fill: { label: realmConfig('defaultLabel') },
      } satisfies OperationsModule.OperationDeclaration;
    }
    shim({ Report });

    let { operations: lowered, issues } = await lower(Report);
    assert.deepEqual(issues, [], 'a setting name is never checked here');
    assert.strictEqual(
      lowered.escalate.program?.source,
      '.status=realmConfig("escalatedStatus");\nappend(.tags;realmConfig());',
      'the marker lowers to the builtin of the same name, with and without a setting to read',
    );
    assert.deepEqual(
      lowered.logDefault.items,
      { events: { body: { $ref: 'realmConfig', key: 'defaultNote' } } },
      'a template carries the marker rather than a value, since which realm the operation runs in is not known here',
    );
    assert.deepEqual(
      lowered.open.fill,
      { label: { $ref: 'realmConfig', key: 'defaultLabel' } },
      'the same in a create',
    );
    assert.true(
      lowered.escalate.deterministic,
      'a realm setting is fixed for a given request, the way the rest of the context is',
    );
  });

  // -------------------------------------------------------------------------
  // Determinism
  // -------------------------------------------------------------------------

  test('a volatile call makes an operation non-deterministic; the request context does not', async function (assert) {
    let { field, contains, CardDef } = api;
    let { operation, params, actor, bxl } = operations;
    class Report extends CardDef {
      static displayName = 'Report';
      @field title = contains(StringField);
      @operation static stamped: OperationsModule.OperationDeclaration = {
        base: 'read',
        output: bxl`{ label: .title, at: TODAY() }`,
      };
      @operation static contextual = {
        base: 'transform',
        params: { note: StringField },
        set: { title: params('note') },
        output: { who: actor() },
      } satisfies OperationsModule.OperationDeclaration;
    }
    shim({ Report });

    let { operations: lowered } = await lower(Report);
    assert.false(
      lowered.stamped.deterministic,
      'TODAY() yields a different value on every run, so the ledger cannot replay it locally',
    );
    assert.true(
      lowered.contextual.deterministic,
      'params(), actor() and instance() are fixed for a given request',
    );
  });

  test('a field named after a volatile builtin is not read as a call', async function (assert) {
    let { field, contains, CardDef } = api;
    let { operation } = operations;
    class Report extends CardDef {
      static displayName = 'Report';
      @field today = contains(StringField);
      @operation static touch = {
        base: 'transform',
        set: { today: 'noted' },
      } satisfies OperationsModule.OperationDeclaration;
    }
    shim({ Report });

    let { operations: lowered } = await lower(Report);
    assert.strictEqual(lowered.touch.program?.source, '.today="noted";');
    assert.true(
      lowered.touch.deterministic,
      'a field access is not a volatile call',
    );
  });

  // -------------------------------------------------------------------------
  // Issues — recorded, never thrown, and the operation is still stored
  // -------------------------------------------------------------------------

  test('a clause naming a field the type does not have is recorded', async function (assert) {
    let { field, contains, CardDef } = api;
    let { operation } = operations;
    class Report extends CardDef {
      static displayName = 'Report';
      @field title = contains(StringField);
      @operation static close = {
        base: 'transform',
        set: { staus: 'closed' },
      } satisfies OperationsModule.OperationDeclaration;
    }
    shim({ Report });

    let result = await lower(Report);
    assert.deepEqual(codes(result), ['unknown-field']);
    assert.strictEqual(result.issues[0].operation, 'close');
    assert.strictEqual(result.issues[0].path, 'set.staus');
    assert.strictEqual(
      result.issues[0].message,
      '"staus" is not a field of this type',
    );
    let lowered = result.operations.close;
    assert.true(
      lowered.invalid,
      'the operation is stored flagged invalid, so invoking it reports the problem rather than reading as unknown',
    );
    assert.deepEqual(lowered.issues, result.issues);
    assert.strictEqual(
      lowered.program,
      undefined,
      'and carries no program, since the statement it would have emitted names nothing',
    );
  });

  test('an unknown field inside an appended value is recorded at whatever depth it sits', async function (assert) {
    let { field, contains, containsMany, CardDef } = api;
    let { operation, params } = operations;
    class Report extends CardDef {
      static displayName = 'Report';
      @field comments = containsMany(fixtures.Comment);
      @field title = contains(StringField);
      @operation static addComment = {
        base: 'transform',
        params: { body: StringField, city: StringField },
        append: {
          to: 'comments',
          value: {
            body: params('body'),
            bdy: 'x',
            // A contained value inside the appended item: its keys belong to
            // Address, and the walk resolves that type to check them.
            where: { city: params('city'), citty: 'x' },
          },
        },
      } satisfies OperationsModule.OperationDeclaration;
    }
    shim({ Report });

    let result = await lower(Report);
    assert.deepEqual(codes(result), ['unknown-field', 'unknown-field']);
    assert.deepEqual(
      result.issues.map((issue) => issue.path),
      ['append.value.bdy', 'append.value.where.citty'],
    );
    assert.true(
      result.issues[0].message.includes('Comment'),
      'the message names the item type the key was checked against',
    );
    assert.true(
      result.issues[1].message.includes('Address'),
      'and the nested key is checked against the type that actually holds it',
    );
  });

  test('params() for a key the schema does not declare is refused in a clause and recorded in a program', async function (assert) {
    let { field, contains, CardDef } = api;
    let { operation, params, bxl } = operations;

    // The two layers divide the work by what each can see. A clause value is
    // structure the declaration API reads, so it resolves the reference and
    // refuses the declaration where the class is defined — earlier than
    // lowering, and pointing at the line the author wrote.
    assert.throws(
      () => {
        class Flawed extends CardDef {
          static displayName = 'Flawed';
          @field status = contains(StringField);
          @operation static close = {
            base: 'transform',
            params: { note: StringField },
            set: { status: params('reason' as 'note') },
          } satisfies OperationsModule.OperationDeclaration;
        }
        return Flawed;
      },
      /references the param "reason", which the `params` schema does not declare/,
      'an undeclared param in a clause never reaches lowering',
    );

    // Raw program text is what lowering has to catch on its own: the
    // declaration API leaves the references inside a `bxl` program to BXL, so
    // nothing before lowering has read this key.
    class Report extends CardDef {
      static displayName = 'Report';
      @field status = contains(StringField);
      @operation static raw: OperationsModule.OperationDeclaration = {
        base: 'transform',
        params: { note: StringField },
        transformations: bxl`.status = params("reason");`,
      };
    }
    shim({ Report });

    let result = await lower(Report);
    assert.deepEqual(codes(result), ['undeclared-param']);
    assert.deepEqual(
      result.issues.map((issue) => issue.operation),
      ['raw'],
    );
    assert.strictEqual(
      result.issues[0].path,
      'transformations',
      'the finding points at the program rather than at a clause',
    );
  });

  test('card() naming a link identity lowers the same as naming it bare', async function (assert) {
    let { field, contains, linksTo, linksToMany, CardDef } = api;
    let { operation, params, card, linkTo } = operations;
    class Report extends CardDef {
      static displayName = 'Report';
      @field title = contains(StringField);
      @field owner = linksTo(() => fixtures.Author);
      @field reviewers = linksToMany(() => fixtures.Author, {
        searchable: true,
      });
      @operation static assignBare = {
        base: 'transform',
        params: { who: linkTo(() => fixtures.Author) },
        set: { owner: params('who') },
      } satisfies OperationsModule.OperationDeclaration;
      @operation static assignExplicit = {
        base: 'transform',
        params: { who: linkTo(() => fixtures.Author) },
        set: { owner: card(params('who')) },
      } satisfies OperationsModule.OperationDeclaration;
      @operation static enrolExplicit = {
        base: 'transform',
        params: { who: linkTo(() => fixtures.Author) },
        append: { to: 'reviewers', value: card(params('who')) },
      } satisfies OperationsModule.OperationDeclaration;
    }
    shim({ Report });

    let { operations: lowered, issues } = await lower(Report);
    assert.deepEqual(issues, [], 'the declarations lower cleanly');
    // `card(…)` says "this value is a card", which a link slot already says,
    // so naming it changes nothing about what the program does.
    assert.strictEqual(
      lowered.assignExplicit.program?.source,
      '.owner=card(params("who"));',
    );
    assert.strictEqual(
      lowered.assignBare.program?.source,
      lowered.assignExplicit.program?.source,
      'the two spellings are the same program',
    );
    assert.strictEqual(
      lowered.enrolExplicit.program?.source,
      'append(.reviewers;card(params("who")));',
    );
  });

  test('a contained value written whole may leave its link empty', async function (assert) {
    let { field, contains, containsMany, CardDef } = api;
    let { operation, params } = operations;
    class Report extends CardDef {
      static displayName = 'Report';
      @field title = contains(StringField);
      @field comments = containsMany(fixtures.Comment);
      @operation static addComment = {
        base: 'transform',
        params: { body: StringField },
        append: {
          to: 'comments',
          value: { body: params('body'), author: null },
        },
      } satisfies OperationsModule.OperationDeclaration;
    }
    shim({ Report });

    let result = await lower(Report);
    // Nothing is being cleared here: the item is new, so there is no edge to
    // remove and the executor writes it. Only a `set` onto an existing link
    // path means "clear this link", which is the case with no spelling.
    assert.deepEqual(codes(result), []);
    assert.strictEqual(
      result.operations.addComment.program?.source,
      'append(.comments;{body:params("body"),author:null});',
    );
    assert.notOk(result.operations.addComment.invalid);
  });

  test('a value in a link position that is not a card identity is recorded', async function (assert) {
    let { field, contains, linksTo, linksToMany, CardDef } = api;
    let { operation } = operations;
    class Report extends CardDef {
      static displayName = 'Report';
      @field title = contains(StringField);
      @field owner = linksTo(() => fixtures.Author);
      @field reviewers = linksToMany(() => fixtures.Author, {
        searchable: true,
      });
      @operation static misassign = {
        base: 'transform',
        set: { owner: { name: 'Ada' } },
      } satisfies OperationsModule.OperationDeclaration;
      @operation static unassign = {
        base: 'transform',
        set: { owner: null },
      } satisfies OperationsModule.OperationDeclaration;
      @operation static misappend = {
        base: 'transform',
        append: { to: 'reviewers', value: 7 },
      } satisfies OperationsModule.OperationDeclaration;
    }
    shim({ Report });

    let result = await lower(Report);
    assert.deepEqual(codes(result), [
      'link-requires-identity',
      'link-requires-identity',
      'link-requires-identity',
    ]);
    assert.deepEqual(
      result.issues.map((issue) => issue.path),
      ['set.owner', 'set.owner', 'append.value'],
    );
    assert.true(
      result.issues[1].message.includes('already empty'),
      'clearing a link is called out as its own missing spelling rather than as a bad value',
    );
    for (let name of ['misassign', 'unassign', 'misappend']) {
      assert.true(
        result.operations[name].invalid,
        `${name} is flagged rather than stored as though it would run`,
      );
    }
  });

  test('a write into a computed field is recorded', async function (assert) {
    let { field, contains, CardDef } = api;
    let { operation } = operations;
    class Report extends CardDef {
      static displayName = 'Report';
      @field title = contains(StringField);
      @field slug = contains(StringField, {
        computeVia: function (this: Report) {
          return this.title;
        },
      });
      @operation static rename = {
        base: 'transform',
        set: { slug: 'x' },
      } satisfies OperationsModule.OperationDeclaration;
    }
    shim({ Report });

    let result = await lower(Report);
    assert.deepEqual(codes(result), ['computed-write']);
    assert.strictEqual(result.issues[0].path, 'set.slug');
  });

  test('a write through a link is recorded', async function (assert) {
    let { field, contains, linksTo, CardDef } = api;
    let { operation } = operations;
    class Report extends CardDef {
      static displayName = 'Report';
      @field title = contains(StringField);
      @field owner = linksTo(() => fixtures.Author, { searchable: true });
      @operation static rename = {
        base: 'transform',
        set: { 'owner.name': 'x' },
      } satisfies OperationsModule.OperationDeclaration;
    }
    shim({ Report });

    let result = await lower(Report);
    assert.deepEqual(codes(result), ['write-through-link']);
    assert.strictEqual(
      result.issues[0].path,
      'set.owner.name',
      'an operation binds to its target card, not to the cards it links to',
    );
  });

  test('a read through a link that is not searchable is recorded', async function (assert) {
    let { field, containsMany, linksTo, CardDef } = api;
    let { operation, params } = operations;
    // `Tagger` holds the collection the assertion reads, so the path
    // resolves and the only finding is the link it reads through.
    class Tagger extends CardDef {
      static displayName = 'Tagger';
      @field tags = containsMany(StringField);
    }
    shim({ Tagger });
    class Report extends CardDef {
      static displayName = 'Report';
      @field owner = linksTo(() => Tagger);
      @operation static claim = {
        base: 'transform',
        params: { who: StringField },
        assert: { unique: 'owner.tags', by: params('who'), snapshot: true },
      } satisfies OperationsModule.OperationDeclaration;
    }
    shim({ Report });

    let result = await lower(Report);
    assert.deepEqual(codes(result), ['unsearchable-read']);
    assert.true(
      result.issues[0].message.includes('searchable'),
      "the message says what makes a linked card's values reachable",
    );
  });

  test('an assert over computed or linked values without a snapshot is recorded', async function (assert) {
    let { field, contains, linksToMany, CardDef } = api;
    let { operation, params } = operations;
    class Report extends CardDef {
      static displayName = 'Report';
      @field title = contains(StringField);
      @field reviewers = linksToMany(() => fixtures.Author, {
        searchable: true,
      });
      @operation static addReviewer = {
        base: 'transform',
        params: { who: StringField },
        assert: { unique: 'reviewers', by: params('who') },
      } satisfies OperationsModule.OperationDeclaration;
    }
    shim({ Report });

    let result = await lower(Report);
    assert.deepEqual(codes(result), ['unsnapshotted-assert']);
    assert.true(
      result.issues[0].message.includes('snapshot: true'),
      'the message names the clause that resolves it',
    );
    assert.strictEqual(
      result.operations.addReviewer.program?.source,
      'assert(all(.reviewers[];.id!=params("who"));"reviewers already holds this value");',
      'the program is still emitted, so the operation says what it would do',
    );
  });

  test('replacing a whole link collection is recorded — a relationship changes one edge at a time', async function (assert) {
    let { field, contains, linksToMany, CardDef } = api;
    let { operation, params } = operations;
    class Report extends CardDef {
      static displayName = 'Report';
      @field title = contains(StringField);
      @field reviewers = linksToMany(() => fixtures.Author);
      @operation static reassign = {
        base: 'transform',
        params: { who: StringField },
        set: { reviewers: [params('who')] },
      } satisfies OperationsModule.OperationDeclaration;
    }
    shim({ Report });

    let result = await lower(Report);
    assert.deepEqual(codes(result), ['link-collection-replace']);
    assert.true(
      result.issues[0].message.includes('append'),
      'the message names the clause that does express the change',
    );
    assert.strictEqual(
      result.operations.reassign.program,
      undefined,
      'and no program is emitted, since an assignment here is not executable',
    );
  });

  test('a write into a query-backed field or into `id` is recorded', async function (assert) {
    let { field, contains, linksTo, CardDef } = api;
    let { operation } = operations;
    class Report extends CardDef {
      static displayName = 'Report';
      @field title = contains(StringField);
      @field featured = linksTo(() => fixtures.Author, {
        query: {
          filter: { type: { module: `${testRealmURL}author`, name: 'Author' } },
        },
      } as never);
      @operation static feature = {
        base: 'transform',
        set: { featured: 'http://example.com/a' },
      } satisfies OperationsModule.OperationDeclaration;
      @operation static rename = {
        base: 'transform',
        set: { id: 'http://example.com/r' },
      } satisfies OperationsModule.OperationDeclaration;
    }
    shim({ Report });

    let result = await lower(Report);
    assert.deepEqual(codes(result), ['read-only-write', 'read-only-write']);
    assert.true(
      result.issues[0].message.includes('query'),
      'a query-backed field holds no stored value to write',
    );
    assert.true(
      result.issues[1].message.includes('identity'),
      "and `id` is the card's identity rather than its data",
    );
  });

  test('a path that continues past a collection is recorded — no item is named', async function (assert) {
    let { field, contains, containsMany, CardDef } = api;
    let { operation } = operations;
    class Report extends CardDef {
      static displayName = 'Report';
      @field title = contains(StringField);
      @field comments = containsMany(fixtures.Comment);
      @operation static editComment = {
        base: 'transform',
        set: { 'comments.body': 'z' },
      } satisfies OperationsModule.OperationDeclaration;
    }
    shim({ Report });

    let result = await lower(Report);
    assert.deepEqual(codes(result), ['path-crosses-collection']);
    assert.true(
      result.issues[0].message.includes('which item'),
      'the message says what the declaration cannot express',
    );
  });

  test('appending to a field that holds one value is recorded', async function (assert) {
    let { field, contains, CardDef } = api;
    let { operation } = operations;
    class Report extends CardDef {
      static displayName = 'Report';
      @field title = contains(StringField);
      @operation static addTitle = {
        base: 'transform',
        append: { to: 'title', value: 'x' },
      } satisfies OperationsModule.OperationDeclaration;
    }
    shim({ Report });

    let result = await lower(Report);
    assert.deepEqual(codes(result), ['not-a-collection']);
  });

  test('a raw program that does not parse is recorded', async function (assert) {
    let { field, contains, CardDef } = api;
    let { operation, bxl } = operations;
    class Report extends CardDef {
      static displayName = 'Report';
      @field status = contains(StringField);
      @operation static broken: OperationsModule.OperationDeclaration = {
        base: 'transform',
        transformations: bxl`.status = ;`,
      };
    }
    shim({ Report });

    let result = await lower(Report);
    assert.deepEqual(codes(result), ['invalid-program']);
    assert.strictEqual(result.issues[0].path, 'transformations');
    assert.true(
      result.operations.broken.invalid,
      'the operation is stored so invoking it reports the parse failure',
    );
  });

  test('a class no module exports has no code ref to store', async function (assert) {
    let { field, contains, CardDef } = api;
    let { operation } = operations;
    // Never shimmed, so `identifyCard` cannot name it.
    class Unexported extends CardDef {
      static displayName = 'Unexported';
      @field name = contains(StringField);
    }
    class Report extends CardDef {
      static displayName = 'Report';
      @field title = contains(StringField);
      @operation static make = {
        base: 'create',
        of: () => Unexported as unknown as typeof CardDef,
      } satisfies OperationsModule.OperationDeclaration;
    }
    shim({ Report });

    let result = await lower(Report);
    assert.deepEqual(codes(result), ['unresolved-type']);
    assert.strictEqual(result.issues[0].path, 'of');
    assert.strictEqual(result.operations.make.of, undefined);
  });

  test('a def that declares nothing lowers to nothing', async function (assert) {
    let { field, contains, CardDef } = api;
    class Plain extends CardDef {
      static displayName = 'Plain';
      @field title = contains(StringField);
    }
    shim({ Plain });

    let result = await lower(Plain);
    assert.deepEqual(
      result,
      { operations: {}, issues: [] },
      'the base operations a def type carries are not declarations, so there is nothing to lower',
    );
  });

  test('a behavior the def type does not carry is refused rather than lowered', async function (assert) {
    // The decorator refuses each of these at class-definition time, so no
    // class can carry one and these are driven from raw records. Worth
    // driving all the same: a type's entry outlives the code that built it,
    // and dispatch hands an entry's `base` to that behavior's executor — so a
    // stored `appendLine` on a card would reach the executor for a target
    // with no line to append to.
    let { field, contains, containsMany, CardDef, FieldDef, FileDef } = api;
    class Ledger extends CardDef {
      static displayName = 'Ledger';
      @field entries = containsMany(StringField);
    }
    class Attachment extends FileDef {
      static displayName = 'Attachment';
    }
    class Caption extends FieldDef {
      static displayName = 'Caption';
      @field text = contains(StringField);
    }
    shim({ Ledger, Attachment, Caption });

    let refused: [string, typeof BaseDef, string][] = [
      ['appendLine', Ledger as unknown as typeof BaseDef, 'card definition'],
      [
        'appendContainsMany',
        Attachment as unknown as typeof BaseDef,
        'file definition',
      ],
      ['transform', Attachment as unknown as typeof BaseDef, 'file definition'],
      // Not "a field definition": a bare `BaseDef` subclass is recorded under
      // the same kind, so the message describes what the entry says rather
      // than asserting which of the two this is.
      [
        'create',
        Caption as unknown as typeof BaseDef,
        'definition recorded as a field',
      ],
    ];
    for (let [base, def, kindLabel] of refused) {
      let result = await lowerOperationDeclarations(
        { doIt: { base } } as Record<
          string,
          OperationsModule.OperationDeclaration
        >,
        {
          definition: buildDefinition(def),
          lookupDefinition,
          identifyCard: (target) => identifyCard(target),
        },
      );
      assert.deepEqual(
        codes(result),
        ['base-not-carried'],
        `a ${kindLabel} cannot build an operation on "${base}"`,
      );
      assert.strictEqual(result.issues[0].path, 'base');
      assert.true(
        result.issues[0].message.includes(kindLabel),
        'the finding names the def kind',
      );
      assert.true(
        result.issues[0].message.includes(`"${base}"`),
        'and the behavior it cannot carry out',
      );
      assert.true(
        result.operations.doIt?.invalid,
        'the operation is stored flagged, so invoking it reports the refusal rather than reading as unknown',
      );
    }

    // A def extending `BaseDef` directly carries the two reads, and the
    // decorator lets it declare one — but the definition cache records it
    // under the same kind a field gets, since the kind is derived from the
    // class and neither is a card or a file. Lowering reads only the entry, so
    // refusing a field's `read` here would refuse this one too and leave a def
    // that can declare a read and never invoke it.
    class Addressable extends api.BaseDef {
      static displayName = 'Addressable';
    }
    shim({ Addressable });
    assert.strictEqual(
      buildDefinition(Addressable).type,
      'field-def',
      'the two land under one recorded kind',
    );
    let addressable = await lowerOperationDeclarations(
      { readRedacted: { base: 'read', output: { name: true } } } as Record<
        string,
        OperationsModule.OperationDeclaration
      >,
      {
        definition: buildDefinition(Addressable),
        lookupDefinition,
        identifyCard: (target) => identifyCard(target),
      },
    );
    assert.deepEqual(codes(addressable), [], 'so the read lowers');
    assert.notOk(addressable.operations.readRedacted.invalid);
  });

  test('an append names a containsMany field the type actually has', async function (assert) {
    let { field, contains, containsMany, linksToMany, CardDef } = api;
    let { operation } = operations;
    class Ledger extends CardDef {
      static displayName = 'Ledger';
      @field title = contains(StringField);
      @field helpers = linksToMany(() => fixtures.Author);
      @field entries = containsMany(StringField);
      @operation static toScalar = {
        base: 'appendContainsMany',
        field: 'title',
        item: 'x',
      } satisfies OperationsModule.OperationDeclaration;
      @operation static toLinks = {
        base: 'appendContainsMany',
        field: 'helpers',
        item: 'https://example.test/people/1',
      } satisfies OperationsModule.OperationDeclaration;
      @operation static toNothing = {
        base: 'appendContainsMany',
        field: 'entires',
        item: 'x',
      } satisfies OperationsModule.OperationDeclaration;
    }
    shim({ Ledger });

    let result = await lower(Ledger);
    assert.deepEqual(codes(result), [
      'not-a-collection',
      'not-a-collection',
      'unknown-field',
    ]);
    assert.true(
      result.issues[1].message.includes('linksToMany'),
      'a link collection is not one a card holds in its own file, so an append cannot splice into it',
    );
    assert.strictEqual(result.issues[0].path, 'field');
    assert.strictEqual(
      result.operations.toScalar.items,
      undefined,
      'nothing is stored for the field that could not carry the item',
    );
  });

  test("an appended item's members are held to the item type's own fields", async function (assert) {
    let { field, contains, containsMany, CardDef } = api;
    let { operation, params } = operations;

    // An item is checked the way an `append` value and a `fill` are, and by
    // the same two layers. A reference to a param the schema does not declare
    // is structure the declaration API reads, so it refuses the declaration
    // where the class is defined.
    assert.throws(
      () => {
        class Flawed extends CardDef {
          static displayName = 'Flawed';
          @field events = containsMany(fixtures.Comment);
          @operation static log = {
            base: 'appendContainsMany',
            params: { body: StringField },
            field: 'events',
            item: { body: params('note' as 'body') },
          } satisfies OperationsModule.OperationDeclaration;
        }
        return Flawed;
      },
      /references the param "note", which the `params` schema does not declare/,
      'an undeclared param inside an item never reaches lowering',
    );

    // Which members the item type declares is what only the definition
    // reveals, so a misspelled one is lowering's to record.
    class EventLog extends CardDef {
      static displayName = 'EventLog';
      @field title = contains(StringField);
      @field events = containsMany(fixtures.Comment);
      @field slug = contains(StringField, {
        computeVia: function (this: EventLog) {
          return this.title;
        },
      });
      @operation static log: OperationsModule.OperationDeclaration = {
        base: 'appendContainsMany',
        params: { body: StringField },
        field: 'events',
        item: { bdy: params('body') },
      };
      @operation static logComputed: OperationsModule.OperationDeclaration = {
        base: 'appendContainsMany',
        field: 'slug',
        item: 'x',
      };
    }
    shim({ EventLog });

    let result = await lower(EventLog);
    assert.deepEqual(codes(result), ['unknown-field', 'computed-write']);
    assert.strictEqual(
      result.issues[0].path,
      'item.bdy',
      'the finding names where in the item the author wrote it',
    );
    assert.true(
      result.issues[0].message.includes('Comment'),
      'and the item type the member was checked against',
    );
    assert.deepEqual(
      result.operations.log.items,
      { events: { bdy: { $ref: 'params', key: 'body' } } },
      'the item is stored as written, so invoking it reports the finding rather than appending something else',
    );
  });

  test('a program declared on a base that runs none is recorded', async function (assert) {
    let { field, containsMany, CardDef, FileDef } = api;
    class EventLog extends CardDef {
      static displayName = 'EventLog';
      @field events = containsMany(StringField);
    }
    class LogFile extends FileDef {
      static displayName = 'LogFile';
    }
    shim({ EventLog, LogFile });

    // Each names work of its own as well, so the only thing left to report is
    // the program that would never run.
    for (let [def, base, clauses] of [
      [
        EventLog as unknown as typeof BaseDef,
        'appendContainsMany',
        { field: 'events', item: 'x' },
      ],
      [LogFile as unknown as typeof BaseDef, 'update', {}],
    ] as const) {
      let result = await lowerOperationDeclarations(
        {
          doIt: {
            base,
            ...clauses,
            transformations: { $bxl: '.status = "closed";' },
          },
        } as unknown as Record<string, OperationsModule.OperationDeclaration>,
        {
          definition: buildDefinition(def),
          lookupDefinition,
          identifyCard: (target) => identifyCard(target),
        },
      );
      assert.deepEqual(
        codes(result),
        ['unrunnable-program'],
        `a "${base}" writes to the stored file rather than running a program`,
      );
      assert.strictEqual(
        result.operations.doIt.program,
        undefined,
        'and nothing is stored that could later be mistaken for one that runs',
      );
    }
  });

  test('a link strategy is carried onto a read or a query and recorded on anything else', async function (assert) {
    let { field, contains, CardDef } = api;
    class Roster extends CardDef {
      static displayName = 'Roster';
      @field title = contains(StringField);
    }
    shim({ Roster });

    let read = await lowerOperationDeclarations(
      {
        summary: { base: 'read', links: 'ids' },
      } as unknown as Record<string, OperationsModule.OperationDeclaration>,
      {
        definition: buildDefinition(Roster as unknown as typeof BaseDef),
        lookupDefinition,
        identifyCard: (target) => identifyCard(target),
      },
    );
    assert.deepEqual(codes(read), [], 'a read may declare one');
    assert.strictEqual(
      read.operations.summary.links,
      'ids',
      'and the realm executes it from the stored entry',
    );

    // The decorator refuses this where it is written, so one only ever reaches
    // a stored entry — which outlives the code that built it, and where a
    // narrowing that is never applied reads as one that is.
    let write = await lowerOperationDeclarations(
      {
        rename: { base: 'transform', set: { title: 'Renamed' }, links: 'none' },
      } as unknown as Record<string, OperationsModule.OperationDeclaration>,
      {
        definition: buildDefinition(Roster as unknown as typeof BaseDef),
        lookupDefinition,
        identifyCard: (target) => identifyCard(target),
      },
    );
    assert.deepEqual(
      codes(write),
      ['links-without-assembly'],
      'a base that assembles no link closure has nothing to narrow',
    );
    assert.strictEqual(
      write.operations.rename.links,
      undefined,
      'and nothing is stored that a serving path would read as a narrowing',
    );

    // A query assembles a closure for each row it answers with, so it narrows
    // those the way a read narrows its document.
    let query = await lowerOperationDeclarations(
      {
        roll: {
          base: 'query',
          query: { filter: { on: Roster, eq: { title: 'x' } } },
          links: 'ids',
        },
      } as unknown as Record<string, OperationsModule.OperationDeclaration>,
      {
        definition: buildDefinition(Roster as unknown as typeof BaseDef),
        lookupDefinition,
        identifyCard: (target) => identifyCard(target),
      },
    );
    assert.deepEqual(codes(query), [], 'a query may declare one');
    assert.strictEqual(
      query.operations.roll.links,
      'ids',
      'and the realm serves its results from the stored entry',
    );

    let unknown = await lowerOperationDeclarations(
      {
        summary: { base: 'read', links: 'some' },
      } as unknown as Record<string, OperationsModule.OperationDeclaration>,
      {
        definition: buildDefinition(Roster as unknown as typeof BaseDef),
        lookupDefinition,
        identifyCard: (target) => identifyCard(target),
      },
    );
    assert.deepEqual(
      codes(unknown),
      ['invalid-link-strategy'],
      'a value that names no strategy is its own finding',
    );
    assert.strictEqual(
      unknown.operations.summary.links,
      undefined,
      'and is not stored for the serving path to read as the narrowest one',
    );
  });

  test('`none` is a query strategy, and a read declaring it is recorded', async function (assert) {
    let { field, contains, CardDef } = api;
    class Roster extends CardDef {
      static displayName = 'Roster';
      @field title = contains(StringField);
    }
    shim({ Roster });
    let lower = (
      declarations: Record<string, unknown>,
    ): ReturnType<typeof lowerOperationDeclarations> =>
      lowerOperationDeclarations(
        declarations as unknown as Record<
          string,
          OperationsModule.OperationDeclaration
        >,
        {
          definition: buildDefinition(Roster as unknown as typeof BaseDef),
          lookupDefinition,
          identifyCard: (target) => identifyCard(target),
        },
      );

    // The decorator refuses this where it is written, so one only ever reaches
    // a stored entry. A read's strategy governs the card's plain GET, which the
    // host loads the card with to render and edit it, so a read served without
    // its links would have them replaced by the first edit to a link field.
    for (let name of ['read', 'summary']) {
      let none = await lower({ [name]: { base: 'read', links: 'none' } });
      assert.deepEqual(
        codes(none),
        ['invalid-link-strategy'],
        `a read named "${name}" may not withhold its links`,
      );
      assert.true(
        none.operations[name].invalid,
        `and "${name}" is refused rather than served without them`,
      );
      assert.strictEqual(
        none.operations[name].links,
        undefined,
        `and no narrowing is stored for "${name}"`,
      );
    }

    for (let links of ['full', 'ids']) {
      let narrowed = await lower({ read: { base: 'read', links } });
      assert.deepEqual(codes(narrowed), [], `a read may declare "${links}"`);
      assert.strictEqual(
        narrowed.operations.read.links,
        links,
        `and "${links}" is stored for the realm to serve`,
      );
    }

    let query = await lower({
      roll: {
        base: 'query',
        query: { filter: { on: Roster, eq: { title: 'x' } } },
        links: 'none',
      },
    });
    assert.deepEqual(codes(query), [], 'a query may declare "none"');
    assert.strictEqual(
      query.operations.roll.links,
      'none',
      'and its rows are served under it',
    );
  });

  test('an html declaration is carried onto a read or a query and recorded on anything else', async function (assert) {
    let { field, contains, CardDef } = api;
    class Roster extends CardDef {
      static displayName = 'Roster';
      @field title = contains(StringField);
    }
    shim({ Roster });
    let lower = (
      declarations: Record<string, unknown>,
    ): ReturnType<typeof lowerOperationDeclarations> =>
      lowerOperationDeclarations(
        declarations as unknown as Record<
          string,
          OperationsModule.OperationDeclaration
        >,
        {
          definition: buildDefinition(Roster as unknown as typeof BaseDef),
          lookupDefinition,
          identifyCard: (target) => identifyCard(target),
        },
      );

    let read = await lower({
      summary: {
        base: 'read',
        html: { embedded: 'unshareable', fitted: 'shareable' },
      },
    });
    assert.deepEqual(codes(read), [], 'a read may declare one');
    assert.deepEqual(
      read.operations.summary.html,
      { embedded: 'unshareable', fitted: 'shareable' },
      'and the realm serves reads of the card from the stored entry',
    );

    let query = await lower({
      roll: {
        base: 'query',
        query: { filter: { on: Roster, eq: { title: 'x' } } },
        html: { isolated: 'unshareable' },
      },
    });
    assert.deepEqual(codes(query), [], 'a query may declare one');
    assert.deepEqual(
      query.operations.roll.html,
      { isolated: 'unshareable' },
      'and the realm serves its rows from the stored entry',
    );

    // The decorator refuses this where it is written, so one only ever reaches
    // a stored entry — which outlives the code that built it, and where a
    // withholding that is never applied reads as one that is.
    let write = await lower({
      rename: {
        base: 'transform',
        set: { title: 'Renamed' },
        html: { embedded: 'unshareable' },
      },
    });
    assert.deepEqual(
      codes(write),
      ['html-without-rendering'],
      'a base that serves no prerendered HTML has nothing to withhold',
    );
    assert.strictEqual(
      write.operations.rename.html,
      undefined,
      'and nothing is stored that a serving path would read as a withholding',
    );

    for (let [label, html] of [
      ['a format the realm does not prerender', { edit: 'unshareable' }],
      ['a value that says neither', { embedded: 'hidden' }],
      ['something other than a record of formats', ['embedded']],
    ] as const) {
      let unknown = await lower({ summary: { base: 'read', html } });
      assert.deepEqual(
        codes(unknown),
        ['invalid-html-declaration'],
        `${label} is its own finding`,
      );
      assert.strictEqual(
        unknown.operations.summary.html,
        undefined,
        `${label} is not stored for the serving path to read as withholding every format`,
      );
    }
  });

  test('an append that says nothing to append is recorded rather than stored as work', async function (assert) {
    // The decorator refuses each of these, so one only ever arrives on a
    // stored entry — where appending nothing, or a literal `null`, or picking
    // between two spellings that disagree, is worse than refusing.
    let { field, containsMany, CardDef } = api;
    class Ledger extends CardDef {
      static displayName = 'Ledger';
      @field entries = containsMany(StringField);
    }
    shim({ Ledger });

    let cases: [string, Record<string, unknown>, string][] = [
      ['no field named', { base: 'appendContainsMany' }, 'field'],
      [
        'an empty fields map',
        { base: 'appendContainsMany', fields: {} },
        'field',
      ],
      [
        'a field with no item',
        { base: 'appendContainsMany', field: 'entries' },
        'item',
      ],
      [
        'both spellings at once',
        {
          base: 'appendContainsMany',
          field: 'entries',
          item: 'a',
          fields: { entries: 'b' },
        },
        'fields',
      ],
    ];
    for (let [label, declaration, path] of cases) {
      let result = await lowerOperationDeclarations(
        { log: declaration } as unknown as Record<
          string,
          OperationsModule.OperationDeclaration
        >,
        {
          definition: buildDefinition(Ledger),
          lookupDefinition,
          identifyCard: (target) => identifyCard(target),
        },
      );
      assert.deepEqual(
        result.issues.map((issue) => [issue.code, issue.path]),
        [['incomplete-append', path]],
        `${label} is recorded`,
      );
      assert.strictEqual(
        result.operations.log.items,
        undefined,
        `${label} stores nothing to append`,
      );
      assert.true(result.operations.log.invalid, `${label} is flagged`);
    }
  });

  test('a finding under the fields spelling names the field it was written at', async function (assert) {
    let { field, containsMany, CardDef } = api;
    let { operation } = operations;
    class EventLog extends CardDef {
      static displayName = 'EventLog';
      @field events = containsMany(fixtures.Comment);
      @field labels = containsMany(StringField);
      @operation static log: OperationsModule.OperationDeclaration = {
        base: 'appendContainsMany',
        fields: { notes: 'x', events: { bdy: 'y' } },
      };
    }
    shim({ EventLog });

    let result = await lower(EventLog);
    assert.deepEqual(
      result.issues.map((issue) => [issue.code, issue.path]),
      [
        ['unknown-field', 'fields.notes'],
        ['unknown-field', 'fields.events.bdy'],
      ],
      'the plural spelling carries its own clause path, at the field and inside its item',
    );
  });

  test("a file def's read keeps the program its output lowers to", async function (assert) {
    // The two appends and a file's `update` write to the stored file and run
    // no program. A `read` is not one of them whatever it is declared on: its
    // `output` projects the document the read serves.
    let { FileDef } = api;
    let { operation, bxl } = operations;
    class Attachment extends FileDef {
      static displayName = 'Attachment';
      @operation static readRedacted: OperationsModule.OperationDeclaration = {
        base: 'read',
        output: bxl`{ name: .name }`,
      };
    }
    shim({ Attachment });

    let result = await lower(Attachment);
    assert.deepEqual(codes(result), [], 'the projection is not refused');
    assert.deepEqual(result.operations.readRedacted.output, {
      source: '{name:.name}',
      syntax: 'solidified',
    });
  });

  test('a realmConfig reference with no setting named cannot stand for a card identity', async function (assert) {
    let { field, contains, linksTo, CardDef } = api;
    let { operation, realmConfig } = operations;
    class Report extends CardDef {
      static displayName = 'Report';
      @field title = contains(StringField);
      @field owner = linksTo(() => fixtures.Author);
      @operation static assign: OperationsModule.OperationDeclaration = {
        base: 'transform',
        set: { owner: realmConfig() },
      };
    }
    shim({ Report });

    let result = await lower(Report);
    assert.deepEqual(codes(result), ['link-requires-identity']);
    assert.strictEqual(
      result.operations.assign.program?.source,
      '.owner=card(realmConfig());',
      'the refused form is stored as the executor would read it, so nothing quietly writes something else',
    );
  });

  test('a reserved name is refused rather than lowered', async function (assert) {
    // The decorator refuses these names, so no class can carry one and this
    // branch is unreachable through a real declaration — which is why it is
    // driven from a raw record. It is worth driving: a type's entry outlives
    // the code that built it, and this refusal is the only thing standing
    // between a stored entry under a definition-free name and the built-in
    // running in place of it. The realm resolves the name before reading any
    // definition, so a lowered entry here would be dispatched straight past
    // rather than reported.
    let { field, contains, CardDef } = api;
    class Reserved extends CardDef {
      static displayName = 'Reserved';
      @field title = contains(StringField);
    }
    shim({ Reserved });

    for (let name of DEFINITION_FREE_BASE_OPERATIONS) {
      let result = await lowerOperationDeclarations(
        { [name]: { base: 'read' } } as Record<
          string,
          OperationsModule.OperationDeclaration
        >,
        {
          definition: buildDefinition(Reserved),
          lookupDefinition,
          identifyCard: (target) => identifyCard(target),
        },
      );
      assert.deepEqual(
        codes(result),
        ['reserved-name'],
        `${name} is recorded as reserved`,
      );
      assert.true(
        result.operations[name]?.invalid,
        `${name} is marked invalid rather than dropped, so a consumer reading the entry sees the refusal`,
      );
    }
  });

  test('a stored saved search under the name `query` is refused rather than lowered', async function (assert) {
    // The decorator refuses the name, so this is driven from a raw record: a
    // stored entry outlives the code that built it. An ad-hoc search is
    // invoked and granted under this name, so an entry lowered under it would
    // share its grant with every filter a caller writes over the type.
    let { field, contains, CardDef } = api;
    class Listed extends CardDef {
      static displayName = 'Listed';
      @field title = contains(StringField);
    }
    shim({ Listed });

    let result = await lowerOperationDeclarations(
      {
        query: {
          base: 'transform',
          set: { title: 'x' },
        },
      } as unknown as Record<string, OperationsModule.OperationDeclaration>,
      {
        definition: buildDefinition(Listed),
        lookupDefinition,
        identifyCard: (target) => identifyCard(target),
      },
    );
    assert.deepEqual(codes(result), ['reserved-name']);
    assert.true(result.operations.query?.invalid, 'stored invalid');
    assert.strictEqual(
      result.operations.query?.base,
      'query',
      'on the base the name means, whatever base the entry named',
    );
  });
  // -------------------------------------------------------------------------
  // callApi: a declared request to a service outside the realm
  //
  // Lowered from plain data, as the stored entry it becomes: every check here
  // is lowering's, and holds for an entry whatever produced it.
  // -------------------------------------------------------------------------

  async function lowerRequest(
    request: Record<string, unknown>,
    extra: Record<string, unknown> = {},
  ): Promise<LowerOperationDeclarationsResult> {
    let { field, contains, CardDef } = api;
    class Repo extends CardDef {
      static displayName = 'Repo';
      @field owner = contains(StringField);
    }
    shim({ Repo });
    return await lowerOperationDeclarations(
      {
        fetch: { base: 'callApi', ...request, ...extra },
      } as unknown as Record<string, OperationsModule.OperationDeclaration>,
      {
        definition: buildDefinition(Repo),
        lookupDefinition,
        identifyCard: (target) => identifyCard(target),
      },
    );
  }

  const ownerParam = { $ref: 'params', key: 'owner' };

  test('a keyless request lowers to the request it sends, its values still markers', async function (assert) {
    let result = await lowerRequest(
      {
        url: 'https://api.example.com/repos/{owner}/{repo}/issues',
        path: { owner: ownerParam, repo: { $ref: 'instance', key: 'owner' } },
        query: { state: 'open' },
        headers: { accept: 'application/json' },
      },
      { params: { owner: StringField } },
    );
    assert.deepEqual(codes(result), []);
    assert.deepEqual(result.operations.fetch, {
      base: 'callApi',
      params: { owner: { kind: 'field', codeRef: identifyCard(StringField)! } },
      callApi: {
        method: 'GET',
        url: 'https://api.example.com/repos/{owner}/{repo}/issues',
        destination: 'https://api.example.com/repos/',
        path: { owner: ownerParam, repo: { $ref: 'instance', key: 'owner' } },
        headers: { accept: 'application/json' },
        query: { state: 'open' },
        slots: [],
      },
      deterministic: true,
    });
  });

  test('an operation approved per instance says so in its lowered request', async function (assert) {
    let perInstance = await lowerRequest({
      url: 'https://hooks.example.com/services/{hook}',
      path: { hook: '{{apiKey:hook}}' },
      perInstance: true,
    });
    assert.deepEqual(codes(perInstance), []);
    assert.true(perInstance.operations.fetch.callApi?.perInstance);

    let perRealm = await lowerRequest({
      url: 'https://api.example.com/items',
      perInstance: false,
    });
    assert.deepEqual(codes(perRealm), []);
    assert.false(
      'perInstance' in (perRealm.operations.fetch.callApi ?? {}),
      'false is the same as leaving it out',
    );

    let notABoolean = await lowerRequest({
      url: 'https://api.example.com/items',
      perInstance: 'yes',
    });
    assert.deepEqual(codes(notABoolean), ['invalid-request']);
  });

  test('a declared key kind is kept on the slots it names', async function (assert) {
    let everySlot = await lowerRequest({
      url: 'https://sheets.googleapis.com/v4/spreadsheets/abc',
      headers: { authorization: 'Bearer {{userKey}}' },
      keyKind: 'google-service-account',
    });
    assert.deepEqual(codes(everySlot), []);
    assert.deepEqual(everySlot.operations.fetch.callApi?.slots, [
      {
        name: 'userKey',
        key: 'userKey',
        placement: 'header',
        at: 'headers.authorization',
        keyKind: 'google-service-account',
      },
    ]);

    let bySlot = await lowerRequest({
      url: 'https://api.example.com/items',
      headers: {
        authorization: 'Bearer {{userKey:token}}',
        'x-tenant': '{{userKey:tenant}}',
      },
      keyKind: { token: 'oauth' },
    });
    assert.deepEqual(codes(bySlot), []);
    assert.deepEqual(
      bySlot.operations.fetch.callApi?.slots.map((slot) => slot.keyKind),
      ['oauth', undefined],
      'a slot the declaration leaves out has no declared kind',
    );

    let unknownKind = await lowerRequest({
      url: 'https://api.example.com/items',
      headers: { authorization: 'Bearer {{userKey}}' },
      keyKind: 'password',
    });
    assert.deepEqual(codes(unknownKind), ['invalid-request']);
    assert.strictEqual(unknownKind.issues[0]?.path, 'keyKind');

    let unknownSlot = await lowerRequest({
      url: 'https://api.example.com/items',
      headers: { authorization: 'Bearer {{userKey}}' },
      keyKind: { token: 'oauth' },
    });
    assert.deepEqual(codes(unknownSlot), ['invalid-request']);
    assert.strictEqual(unknownSlot.issues[0]?.path, 'keyKind.token');

    let badSlotKind = await lowerRequest({
      url: 'https://api.example.com/items',
      headers: { authorization: 'Bearer {{userKey}}' },
      keyKind: { userKey: 'jwt' },
    });
    assert.deepEqual(codes(badSlotKind), ['invalid-request']);
    assert.strictEqual(badSlotKind.issues[0]?.path, 'keyKind.userKey');

    let basicEverySlot = await lowerRequest({
      url: 'https://api.example.com/items',
      headers: { authorization: 'Basic {{userKey|basic}}' },
      keyKind: 'oauth',
    });
    assert.deepEqual(
      codes(basicEverySlot),
      ['invalid-request'],
      'a minted token is never sent as Basic credentials',
    );
    assert.strictEqual(basicEverySlot.issues[0]?.path, 'keyKind');

    let basicBySlot = await lowerRequest({
      url: 'https://api.example.com/items',
      headers: {
        authorization: 'Basic {{userKey:login|basic}}',
        'x-token': '{{userKey:token}}',
      },
      keyKind: { login: 'google-service-account', token: 'oauth' },
    });
    assert.deepEqual(codes(basicBySlot), ['invalid-request']);
    assert.strictEqual(basicBySlot.issues[0]?.path, 'keyKind.login');

    let basicStatic = await lowerRequest({
      url: 'https://api.example.com/items',
      headers: { authorization: 'Basic {{userKey|basic}}' },
      keyKind: 'static',
    });
    assert.deepEqual(codes(basicStatic), [], 'a pasted key is');
  });

  test('the kinds of key a slot takes are its declared one, or every kind that can work where it stands', async function (assert) {
    let kindsOf = async (request: Record<string, unknown>) => {
      let result = await lowerRequest(request);
      assert.deepEqual(codes(result), []);
      let callApi = result.operations.fetch.callApi!;
      return callApi.slots.map((slot) => slotKeyKinds(slot, callApi));
    };
    assert.deepEqual(
      await kindsOf({
        url: 'https://api.github.com/user',
        headers: { authorization: 'Bearer {{userKey}}' },
      }),
      [['static', 'oauth']],
      'a pasted key or a connected account',
    );
    assert.deepEqual(
      await kindsOf({
        url: 'https://api.github.com/user',
        headers: { Authorization: ' token {{ userKey }} ' },
      }),
      [['static', 'oauth']],
      'whatever the scheme',
    );
    assert.deepEqual(
      await kindsOf({
        url: 'https://www.googleapis.com/drive/v3/files',
        headers: { authorization: 'Bearer {{userKey}}' },
      }),
      [['static', 'google-service-account', 'oauth']],
      'a Google API also takes a service account',
    );
    assert.deepEqual(
      await kindsOf({
        url: 'https://example-db.firebaseio.com/items.json',
        query: { access_token: '{{userKey}}' },
      }),
      [['static', 'google-service-account', 'oauth']],
      'and so does the Firebase Realtime Database',
    );
    assert.deepEqual(
      await kindsOf({
        url: 'https://api.weather.example/v1/current',
        query: { appid: '{{userKey}}' },
      }),
      [['static', 'oauth']],
      'a minted token fills a query value too',
    );
    assert.deepEqual(
      await kindsOf({
        url: 'https://api.example.com/items',
        headers: {
          authorization: 'Basic {{userKey|basic}}',
          'x-api-key': '{{apiKey}}',
        },
        json: { token: '{{apiKey:body}}' },
      }),
      [['static'], ['static', 'oauth'], ['static', 'oauth']],
      'a Basic credential is never a minted token, but another header or the body may be',
    );
    assert.deepEqual(
      await kindsOf({
        url: 'https://api.example.com/items',
        query: { access_token: '{{userKey}}' },
        keyKind: 'oauth',
      }),
      [['oauth']],
      'a declared kind stands wherever the slot does',
    );
  });

  test('the URL lowers to its normalized form and its destination', async function (assert) {
    let result = await lowerRequest(
      { url: 'https://API.openai.com:443/v1/../chat/{id}', path: { id: '7' } },
      {},
    );
    assert.deepEqual(codes(result), []);
    assert.strictEqual(
      result.operations.fetch.callApi?.url,
      'https://api.openai.com/chat/{id}',
      'the host is lower-cased, the default port dropped and the dot segment resolved, the `{name}` segment kept',
    );
    assert.strictEqual(
      result.operations.fetch.callApi?.destination,
      'https://api.openai.com/chat/',
      'the destination ends at the last `/` before the first `{name}` segment',
    );

    let twoSpellings = await Promise.all(
      [
        'https://API.example.com:443/v1/../x/',
        'https://api.example.com/x/',
      ].map((url) => lowerRequest({ url })),
    );
    assert.deepEqual(
      twoSpellings.map(({ operations }) => [
        operations.fetch.callApi?.url,
        operations.fetch.callApi?.destination,
      ]),
      [
        ['https://api.example.com/x/', 'https://api.example.com/x/'],
        ['https://api.example.com/x/', 'https://api.example.com/x/'],
      ],
      'two spellings of one place lower alike',
    );
  });

  test('a URL with no `{name}` segment has the destination its path has up to the last `/`', async function (assert) {
    let cases: [string, string][] = [
      [
        'https://api.example.com/v1/chat/completions',
        'https://api.example.com/v1/chat/',
      ],
      [
        'https://api.example.com/v1/models/',
        'https://api.example.com/v1/models/',
      ],
      ['https://api.example.com', 'https://api.example.com/'],
      ['https://api.example.com/items?page=2#top', 'https://api.example.com/'],
      [
        'https://api.example.com//evil.net/x',
        'https://api.example.com//evil.net/',
      ],
      ['http://localhost:4519/echo', 'http://localhost:4519/'],
    ];
    for (let [url, destination] of cases) {
      let result = await lowerRequest({ url });
      assert.deepEqual(codes(result), [], url);
      assert.strictEqual(
        result.operations.fetch.callApi?.destination,
        destination,
        url,
      );
    }

    let laterParameter = await lowerRequest({
      url: 'https://api.example.com/repos/{owner}/issues/{n}',
      path: { owner: 'o', n: '1' },
    });
    assert.strictEqual(
      laterParameter.operations.fetch.callApi?.destination,
      'https://api.example.com/repos/',
      'the first `{name}` segment ends it, whatever follows',
    );
  });

  test('a wildcard host is refused', async function (assert) {
    for (let url of [
      'https://*.example.com/items',
      'https://%2A.example.com/items',
      'https://api.*/items',
    ]) {
      let result = await lowerRequest({ url });
      assert.deepEqual(codes(result), ['invalid-request'], url);
      assert.strictEqual(result.operations.fetch.callApi, undefined, url);
    }
  });

  test("a URL's own text that reads like lowering's stand-in for a segment stays where it is written", async function (assert) {
    for (let literal of [
      'boxel-path-parameter-0-',
      '%62oxel-path-parameter-0-',
    ]) {
      let result = await lowerRequest({
        url: `https://api.example.com/${literal}/{id}`,
        path: { id: '7' },
      });
      assert.deepEqual(codes(result), [], literal);
      assert.strictEqual(
        result.operations.fetch.callApi?.url,
        `https://api.example.com/${literal}/{id}`,
        literal,
      );
      assert.strictEqual(
        result.operations.fetch.callApi?.destination,
        `https://api.example.com/${literal}/`,
        literal,
      );
    }
  });

  test('a host with a trailing dot is refused', async function (assert) {
    let result = await lowerRequest({
      url: 'https://api.example.com./v1/{id}',
      path: { id: '7' },
    });
    assert.deepEqual(codes(result), ['invalid-request']);
    assert.strictEqual(result.operations.fetch.callApi, undefined);
  });

  test('an http URL lowers, for the outbound guard to judge when it is sent', async function (assert) {
    let result = await lowerRequest({ url: 'http://api.example.com/items' });
    assert.deepEqual(codes(result), []);
    assert.strictEqual(
      result.operations.fetch.callApi?.destination,
      'http://api.example.com/',
    );
  });

  test('a request with a body defaults to POST, and a GraphQL document travels with its variables', async function (assert) {
    let result = await lowerRequest(
      {
        url: 'https://api.example.com/graphql',
        graphql: {
          document: 'query($owner: String!) { repo(owner: $owner) { id } }',
          variables: { owner: ownerParam },
        },
      },
      { params: { owner: StringField } },
    );
    assert.deepEqual(codes(result), []);
    assert.strictEqual(result.operations.fetch.callApi?.method, 'POST');
    assert.deepEqual(result.operations.fetch.callApi?.body, {
      kind: 'graphql',
      document: 'query($owner: String!) { repo(owner: $owner) { id } }',
      variables: { owner: ownerParam },
    });
  });

  test('a form body lowers to its fields, values still markers, and makes the request a POST', async function (assert) {
    let result = await lowerRequest(
      {
        url: 'https://api.example.com/v1/messages',
        form: {
          To: ownerParam,
          From: { $ref: 'actor' },
          metadata: { order: ownerParam },
          'expand[]': ['line_items'],
          Key: '{{apiKey}}',
        },
      },
      { params: { owner: StringField } },
    );
    assert.deepEqual(codes(result), []);
    let { callApi, readsActor } = result.operations.fetch;
    assert.strictEqual(callApi?.method, 'POST');
    assert.deepEqual(callApi?.body, {
      kind: 'form',
      fields: {
        To: ownerParam,
        From: { $ref: 'actor' },
        metadata: { order: ownerParam },
        'expand[]': ['line_items'],
        Key: '{{apiKey}}',
      },
    });
    assert.deepEqual(callApi?.slots, [
      { name: 'apiKey', key: 'apiKey', placement: 'body', at: 'form.Key' },
    ]);
    assert.true(readsActor, 'a form value reading the caller counts');
  });

  test('a request carries one body: a form beside a JSON body or a GraphQL request is refused, as is one on a GET', async function (assert) {
    for (let other of [
      { json: { a: 1 } },
      { graphql: { document: 'query { viewer { id } }' } },
      { method: 'GET' },
    ]) {
      let result = await lowerRequest({
        url: 'https://api.example.com/v1/messages',
        form: { To: 'x' },
        ...other,
      });
      assert.deepEqual(
        codes(result),
        ['invalid-request'],
        JSON.stringify(other),
      );
      assert.strictEqual(result.operations.fetch.callApi, undefined);
    }
  });

  test('a form that is not an object of named fields is refused', async function (assert) {
    for (let form of [['To', 'x'], 'To=x', { '': 'x' }, ownerParam]) {
      let result = await lowerRequest(
        { url: 'https://api.example.com/v1/messages', form },
        { params: { owner: StringField } },
      );
      assert.deepEqual(
        codes(result),
        ['invalid-request'],
        JSON.stringify(form),
      );
    }
  });

  test('each slot is indexed with its key, its name, its transform and where it is sent', async function (assert) {
    let result = await lowerRequest({
      url: 'https://api.example.com/hooks/{secret}',
      path: { secret: '{{apiKey:hook}}' },
      headers: { authorization: 'Basic {{userKey|basic}}' },
      query: { key: '{{apiKey}}' },
      json: { auth: { token: 'tok {{ apiKey : body }}' } },
    });
    assert.deepEqual(codes(result), []);
    assert.deepEqual(result.operations.fetch.callApi?.slots, [
      { name: 'hook', key: 'apiKey', placement: 'path', at: 'path.secret' },
      {
        name: 'userKey',
        key: 'userKey',
        transform: 'basic',
        placement: 'header',
        at: 'headers.authorization',
      },
      { name: 'apiKey', key: 'apiKey', placement: 'query', at: 'query.key' },
      {
        name: 'body',
        key: 'apiKey',
        placement: 'body',
        at: 'json.auth.token',
      },
    ]);
    assert.strictEqual(
      result.operations.fetch.callApi?.headers?.authorization,
      'Basic {{userKey|basic}}',
      'the slot stays where it was written, for the sender to fill',
    );
  });

  test('a slot placed twice is refused', async function (assert) {
    let result = await lowerRequest({
      url: 'https://api.example.com/items',
      headers: { authorization: 'Bearer {{apiKey}}' },
      query: { key: '{{apiKey|basic}}' },
    });
    assert.deepEqual(codes(result), ['slot-placed-twice']);
    assert.true(result.operations.fetch.invalid, 'stored invalid');
    assert.strictEqual(result.operations.fetch.callApi, undefined);
  });

  test('a slot name reused for a different key is refused', async function (assert) {
    let result = await lowerRequest({
      url: 'https://api.example.com/items',
      headers: {
        authorization: 'Bearer {{apiKey:token}}',
        'x-user': '{{userKey:token}}',
      },
    });
    assert.deepEqual(codes(result), ['slot-name-reused']);
  });

  test('a path parameter that is not filled through `path` is refused', async function (assert) {
    let unfilled = await lowerRequest({
      url: 'https://api.example.com/repos/{owner}',
    });
    assert.deepEqual(codes(unfilled), ['unencoded-path-parameter']);

    let partial = await lowerRequest({
      url: 'https://api.example.com/v{version}/items',
      path: { version: '2' },
    });
    assert.deepEqual(
      codes(partial),
      ['unencoded-path-parameter', 'invalid-request'],
      'part of a segment is not a segment the request fills, so `path` has nothing to fill',
    );

    let inHost = await lowerRequest({
      url: 'https://{tenant}.example.com/items',
      path: { tenant: 'acme' },
    });
    assert.deepEqual(
      codes(inHost),
      ['unencoded-path-parameter', 'invalid-request'],
      'a parameter in the host is refused',
    );

    let spliced = await lowerRequest({
      url: `https://api.example.com/repos/${String({})}`,
    });
    assert.deepEqual(
      codes(spliced),
      ['unencoded-path-parameter'],
      'a reference spliced into the URL text is refused',
    );

    let splicedValue = await lowerRequest({
      url: 'https://api.example.com/repos/{owner}',
      path: { owner: `team-${String({})}` },
    });
    assert.deepEqual(codes(splicedValue), ['unencoded-path-parameter']);
  });

  for (let value of [
    'org/name',
    'org\\name',
    '{{apiKey}}/v2',
    '',
    '.',
    '..',
    'a\ud800',
  ]) {
    test(`a path value written as ${JSON.stringify(value)}, which no request can send, is refused`, async function (assert) {
      let result = await lowerRequest({
        url: 'https://api.example.com/models/{model}',
        path: { model: value },
      });
      assert.deepEqual(codes(result), ['invalid-request']);
      assert.strictEqual(result.issues[0].path, 'path.model');
      assert.true(
        result.issues[0].message.includes('`url`'),
        'the message points the author to the URL',
      );
      assert.true(result.operations.fetch.invalid, 'stored invalid');
    });
  }

  test('a path value written as text that fills one segment lowers', async function (assert) {
    let result = await lowerRequest({
      url: 'https://api.example.com/models/{model}',
      path: { model: 'gpt-4.1' },
    });
    assert.deepEqual(codes(result), []);
    assert.deepEqual(result.operations.fetch.callApi?.path, {
      model: 'gpt-4.1',
    });

    let paired = await lowerRequest({
      url: 'https://api.example.com/tags/{tag}',
      path: { tag: 'party-🎉' },
    });
    assert.deepEqual(codes(paired), [], 'a surrogate pair is valid Unicode');
  });

  test('a slot outside a header value, a query value, a path value and the body is refused', async function (assert) {
    let inURL = await lowerRequest({
      url: 'https://api.example.com/items?key={{apiKey}}',
    });
    assert.deepEqual(codes(inURL), ['slot-out-of-place']);

    let inHeaderName = await lowerRequest({
      url: 'https://api.example.com/items',
      headers: { '{{apiKey}}': 'x' },
    });
    assert.true(codes(inHeaderName).includes('slot-out-of-place'));

    let inQueryName = await lowerRequest({
      url: 'https://api.example.com/items',
      query: { '{{apiKey}}': 'x' },
    });
    assert.deepEqual(codes(inQueryName), ['slot-out-of-place']);

    let inBodyKey = await lowerRequest({
      url: 'https://api.example.com/items',
      json: { auth: { '{{apiKey}}': 'x' } },
    });
    assert.deepEqual(
      codes(inBodyKey),
      ['slot-out-of-place'],
      "a member's name is sent as written",
    );

    let inVariableName = await lowerRequest({
      url: 'https://api.example.com/graphql',
      graphql: {
        document: 'query { viewer { id } }',
        variables: { '{{apiKey}}': 'x' },
      },
    });
    assert.deepEqual(codes(inVariableName), ['slot-out-of-place']);

    let inDocument = await lowerRequest({
      url: 'https://api.example.com/graphql',
      graphql: { document: 'query { viewer(token: "{{apiKey}}") { id } }' },
    });
    assert.deepEqual(codes(inDocument), ['slot-out-of-place']);
  });

  test('a GraphQL document built from values is refused', async function (assert) {
    let computed = await lowerRequest(
      {
        url: 'https://api.example.com/graphql',
        graphql: { document: ownerParam },
      },
      { params: { owner: StringField } },
    );
    assert.deepEqual(codes(computed), ['string-built-graphql']);

    let spliced = await lowerRequest({
      url: 'https://api.example.com/graphql',
      graphql: { document: `query { repo(owner: "${String({})}") { id } }` },
    });
    assert.deepEqual(codes(spliced), ['string-built-graphql']);
  });

  test('a malformed slot is refused rather than sent as text', async function (assert) {
    let result = await lowerRequest({
      url: 'https://api.example.com/items',
      headers: { authorization: 'Bearer {{apiKey|rot13}}' },
    });
    assert.deepEqual(codes(result), ['invalid-slot']);

    let foreign = await lowerRequest({
      url: 'https://api.example.com/items',
      json: { template: 'Hello {{name}}' },
    });
    assert.deepEqual(
      codes(foreign),
      [],
      "a vendor's own template text is not a slot",
    );
  });

  test('a callApi runs no program', async function (assert) {
    let result = await lowerRequest(
      { url: 'https://api.example.com/items' },
      { transformations: { $bxl: '.x=1;' } },
    );
    assert.deepEqual(codes(result), ['unrunnable-program']);
  });

  test('a callApi is built on a card, not on a file', async function (assert) {
    let { FileDef } = api;
    class Notes extends FileDef {
      static displayName = 'Notes';
    }
    shim({ Notes });
    let result = await lowerOperationDeclarations(
      {
        fetch: { base: 'callApi', url: 'https://api.example.com/items' },
      } as unknown as Record<string, OperationsModule.OperationDeclaration>,
      {
        definition: buildDefinition(Notes),
        lookupDefinition,
        identifyCard: (target) => identifyCard(target),
      },
    );
    assert.deepEqual(codes(result), ['base-not-carried']);
  });
});
