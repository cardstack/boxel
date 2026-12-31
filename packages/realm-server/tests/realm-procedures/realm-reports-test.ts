import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { isResolvedCodeRef, rri } from '@cardstack/runtime-common';
import type {
  CodeRef,
  CompiledRealmPolicy,
  RealmResourceIdentifier,
  ResolvedCodeRef,
} from '@cardstack/runtime-common';
import {
  OperationFailure,
  type OperationCore,
  type OperationError,
} from '@cardstack/runtime-common/card-operations';
import { ArchivedRealmError } from '@cardstack/runtime-common/router';
import type { Clearance } from '@cardstack/runtime-common/realm-procedures/clearance';
import {
  executeProcedure,
  mint,
  noLimits,
  type ClearCall,
  type Executed,
  type ProcedureHost,
} from '@cardstack/runtime-common/realm-procedures/contract';
import type {
  RealmDescriptor,
  RealmProcedure,
  RealmProcedureHost,
  RealmTarget,
} from '@cardstack/runtime-common/realm-procedures/procedure';
import { readInfo } from '@cardstack/runtime-common/realm-procedures/procedures/realm-info';
import { realmMtimes } from '@cardstack/runtime-common/realm-procedures/procedures/mtimes';
import {
  readinessCheck,
  READINESS_REQUEST_BUDGET_MS,
} from '@cardstack/runtime-common/realm-procedures/procedures/readiness';
import { readHostRoutes } from '@cardstack/runtime-common/realm-procedures/procedures/host-routes';
import {
  publishability,
  type PublishabilityScan,
} from '@cardstack/runtime-common/realm-procedures/procedures/publishability';
import {
  SearchFailure,
  searchRealm,
  type SearchInput,
} from '@cardstack/runtime-common/realm-procedures/procedures/search';
import {
  isRefusal,
  type Refusal,
} from '@cardstack/runtime-common/realm-procedures/refusal';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import { HostRoutesReadError } from '@cardstack/runtime-common/host-routes';
import { RealmPaths } from '@cardstack/runtime-common/paths';
import type {
  AutomationRunCall,
  RealmInfo,
} from '@cardstack/runtime-common/realm';
import { SearchBoundError } from '@cardstack/runtime-common/search-bounds';
import type { EntryCollectionDocument } from '@cardstack/runtime-common/document-types';

// The realm's info, mtimes, readiness check, host routes, publishability report
// and search, as procedures run without HTTP: each through
// `executeProcedure`, with a stub Clear that grants the facts a test names and
// a stub host holding only the members the procedure declares. The tests pin
// the decisions each procedure's work makes from its clearance and what it
// asks of the realm.

const REALM = 'http://realm.test/';
const USER = '@reports-user:example.test';

const requester: UserRequester = {
  kind: 'user',
  bearer: USER,
  via: 'session',
  limits: {},
};

const RUN: AutomationRunCall = {
  runId: 'run-1',
  attempt: 1,
  automationId: `${REALM}automations/nightly` as RealmResourceIdentifier,
  actsAs: USER,
  readOnly: false,
  ownRealm: true,
  realm: REALM,
  writesCap: 10,
};

const paths = new RealmPaths(new URL(REALM));

// The ACL declined the caller outright: the realm hands them to its policy.
const DECLINED = {
  declined: 'all',
  kind: 'unauthenticated',
  refusal: {},
} as unknown as Clearance['coarse'];

// What the stub Clear grants beyond the requester and the level.
interface Facts {
  coarse?: Clearance['coarse'];
  run?: AutomationRunCall;
  anonymousCaller?: Clearance['anonymousCaller'];
  seal?: Clearance['seal'];
}

function admit(
  facts: Facts,
  cleared: string[],
): ClearCall<Clearance, RealmDescriptor, RealmTarget> {
  return async (caller, descriptor, _target, transport) => {
    cleared.push(`${descriptor.name} at ${descriptor.level}`);
    return mint<Clearance>({
      requester: caller,
      effectiveUser: facts.anonymousCaller ? undefined : USER,
      level: descriptor.level,
      transport,
      coarse: facts.coarse ?? 'allowed',
      rows: {},
      gateInputs: {},
      ...(facts.run ? { run: facts.run } : {}),
      ...(facts.anonymousCaller
        ? { anonymousCaller: facts.anonymousCaller }
        : {}),
      ...(facts.seal ? { seal: facts.seal } : {}),
    });
  };
}

async function execute<I, O, H extends Partial<RealmProcedureHost>>(
  procedure: RealmProcedure<I, O, H>,
  input: I,
  host: H,
  facts: Facts = {},
): Promise<{ executed: Executed<O, Clearance>; cleared: string[] }> {
  let cleared: string[] = [];
  let executed = await executeProcedure(
    procedure,
    {
      requester,
      target: { url: REALM },
      input: async () => input,
      transport: 'http',
    },
    admit(facts, cleared),
    noLimits,
    host,
    { realm: () => REALM, admittedAs: () => 'allowed' },
  );
  return { executed, cleared };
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
  module('readInfo', function () {
    const INFO: RealmInfo = {
      name: 'Reports',
      backgroundURL: 'https://example.test/bg.png',
      iconURL: 'https://example.test/icon.png',
      showAsCatalog: true,
      visibility: 'shared',
      publishable: true,
      lastPublishedAt: { 'https://published.test/': '2026-12-01' },
    } as unknown as RealmInfo;
    const host: ProcedureHost<typeof readInfo> = {
      realmURL: REALM,
      realmInfo: async () => structuredClone(INFO),
    };

    test('a caller the ACL lets read the realm is shown all of its info', async function (assert) {
      let { executed, cleared } = await execute(readInfo, {}, host);
      assert.deepEqual(resultOf(executed), {
        data: { id: REALM, type: 'realm-info', attributes: INFO },
      });
      assert.deepEqual(cleared, ['info.read at read']);
    });

    test('a caller the ACL declined is shown only how the realm presents itself', async function (assert) {
      let { executed } = await execute(readInfo, {}, host, {
        coarse: DECLINED,
      });
      assert.deepEqual(resultOf(executed).data.attributes, {
        name: 'Reports',
        backgroundURL: 'https://example.test/bg.png',
        iconURL: 'https://example.test/icon.png',
        showAsCatalog: null,
        visibility: 'private',
        publishable: null,
        lastPublishedAt: null,
      });
    });
  });

  module('realmMtimes', function () {
    function hostWith(staged: { files: string[]; removed: string[] }) {
      let asked: string[] = [];
      let host: ProcedureHost<typeof realmMtimes> = {
        paths,
        realmURL: REALM,
        fileMtimes: async () => ({
          [`${REALM}a.gts`]: 100,
          [`${REALM}b.json`]: 200,
        }),
        stagedPathsUnder: async (run, dir) => {
          asked.push(`staged ${run.runId} ${JSON.stringify(dir)}`);
          return staged.files;
        },
        stagedRemovalsUnder: async (run, dir) => {
          asked.push(`removed ${run.runId} ${JSON.stringify(dir)}`);
          return staged.removed;
        },
      };
      return { host, asked };
    }

    test('a caller that is no run is answered from the files alone', async function (assert) {
      let { host, asked } = hostWith({ files: ['c.md'], removed: ['a.gts'] });
      let { executed, cleared } = await execute(realmMtimes, {}, host);
      assert.deepEqual(resultOf(executed), {
        data: {
          id: REALM,
          type: 'mtimes',
          attributes: {
            mtimes: { [`${REALM}a.gts`]: 100, [`${REALM}b.json`]: 200 },
          },
        },
      });
      assert.deepEqual(asked, [], 'no overlay is read');
      assert.deepEqual(cleared, ['mtimes.read at read']);
    });

    test('a run sees what it staged as written now, and not what it removed', async function (assert) {
      let { host, asked } = hostWith({ files: ['c.md'], removed: ['a.gts'] });
      let before = Math.floor(Date.now() / 1000);
      let { executed } = await execute(realmMtimes, {}, host, { run: RUN });
      let { mtimes } = resultOf(executed).data.attributes;
      assert.deepEqual(Object.keys(mtimes).sort(), [
        `${REALM}b.json`,
        `${REALM}c.md`,
      ]);
      assert.strictEqual(mtimes[`${REALM}b.json`], 200);
      let stagedAt = mtimes[`${REALM}c.md`];
      assert.ok(stagedAt >= before, 'a staged file was modified now');
      assert.ok(
        stagedAt <= Math.floor(Date.now() / 1000),
        'in seconds, not milliseconds',
      );
      assert.deepEqual(asked.sort(), ['removed run-1 ""', 'staged run-1 ""']);
    });
  });

  module('readinessCheck', function () {
    type Host = ProcedureHost<typeof readinessCheck>;
    function hostWith(overrides: Partial<Host>) {
      let warnings: string[] = [];
      let deadlines: number[] = [];
      let host: Host = {
        realmURL: REALM,
        warn: (message) => warnings.push(message),
        startupSettledBy: async (deadline) => {
          deadlines.push(deadline);
          return true;
        },
        indexingSettledBy: async (deadline) => {
          deadlines.push(deadline);
          return true;
        },
        describeIndexing: () => [],
        indexLaneSettled: async () => true,
        indexLaneHolders: unexpected('indexLaneHolders'),
        unbuiltIndexFailure: async () => undefined,
        publishedHtmlReady: unexpected('publishedHtmlReady'),
        ...overrides,
      };
      return { host, warnings, deadlines };
    }

    test('a realm whose gates all clear is ready, and the HTML is not waited on unless asked', async function (assert) {
      let { host, warnings, deadlines } = hostWith({});
      let started = Date.now();
      let { executed, cleared } = await execute(
        readinessCheck,
        { awaitPrerenderHtml: false },
        host,
      );
      assert.deepEqual(resultOf(executed), { ready: true });
      assert.deepEqual(warnings, []);
      assert.deepEqual(cleared, ['readiness.read at read']);
      assert.strictEqual(deadlines.length, 2);
      assert.strictEqual(
        deadlines[0],
        deadlines[1],
        'the startup and indexing gates share one deadline',
      );
      assert.ok(
        deadlines[0] >= started + READINESS_REQUEST_BUDGET_MS,
        'the deadline is one budget from when the check began',
      );
      assert.ok(deadlines[0] <= Date.now() + READINESS_REQUEST_BUDGET_MS);
    });

    test('a realm still starting up is not ready at startup, and later gates are not asked', async function (assert) {
      let { host, warnings } = hostWith({
        startupSettledBy: async () => false,
        indexingSettledBy: unexpected('indexingSettledBy'),
        indexLaneSettled: unexpected('indexLaneSettled'),
      });
      let { executed } = await execute(
        readinessCheck,
        { awaitPrerenderHtml: true },
        host,
      );
      assert.deepEqual(resultOf(executed), { ready: false, stage: 'startup' });
      assert.strictEqual(warnings.length, 1);
      assert.ok(
        warnings[0].startsWith(
          `readiness check for ${REALM} is still waiting on realm startup after `,
        ),
        warnings[0],
      );
    });

    test('in-flight indexing is not ready at index, naming the passes', async function (assert) {
      let { host, warnings } = hostWith({
        indexingSettledBy: async () => false,
        describeIndexing: () => ['incremental job 7', 'full job 9'],
        indexLaneSettled: unexpected('indexLaneSettled'),
      });
      let { executed } = await execute(
        readinessCheck,
        { awaitPrerenderHtml: false },
        host,
      );
      assert.deepEqual(resultOf(executed), { ready: false, stage: 'index' });
      assert.ok(
        warnings[0].endsWith(
          `ms of the ${READINESS_REQUEST_BUDGET_MS}ms budget): incremental job 7, full job 9`,
        ),
        warnings[0],
      );
    });

    test('a lane that never drained is not ready at index, naming the jobs that held it', async function (assert) {
      let { host, warnings } = hostWith({
        indexLaneSettled: async () => false,
        indexLaneHolders: async () => ({
          outcome: 'read',
          holders: [
            { id: 3, jobType: 'incremental-index', claimed: true },
            { id: 4, jobType: 'from-scratch-index', claimed: false },
          ],
        }),
        unbuiltIndexFailure: unexpected('unbuiltIndexFailure'),
      });
      let { executed } = await execute(
        readinessCheck,
        { awaitPrerenderHtml: false },
        host,
      );
      assert.deepEqual(resultOf(executed), { ready: false, stage: 'index' });
      assert.ok(
        warnings[0].endsWith(
          ': job 3 (incremental-index, claimed), job 4 (from-scratch-index, waiting)',
        ),
        warnings[0],
      );
    });

    test('an index that was never built is terminal, and says why', async function (assert) {
      let { host } = hostWith({
        unbuiltIndexFailure: async () => 'the worker ran out of memory',
      });
      let { executed } = await execute(
        readinessCheck,
        { awaitPrerenderHtml: true },
        host,
      );
      assert.deepEqual(resultOf(executed), {
        ready: false,
        stage: 'index-failed',
        detail: `No full index of ${REALM} has completed; the last one failed: the worker ran out of memory. Reindex the realm to clear this; a write or a restart won't.`,
      });
    });

    test('asked to, it waits for the published HTML, with what is left of the budget', async function (assert) {
      let timeouts: number[] = [];
      let { host, warnings } = hostWith({
        publishedHtmlReady: async (timeoutMs) => {
          timeouts.push(timeoutMs);
          return false;
        },
      });
      let { executed } = await execute(
        readinessCheck,
        { awaitPrerenderHtml: true },
        host,
      );
      assert.deepEqual(resultOf(executed), {
        ready: false,
        stage: 'prerender-html',
      });
      assert.ok(timeouts[0] > 0, `${timeouts[0]}ms is left of the budget`);
      assert.ok(timeouts[0] <= READINESS_REQUEST_BUDGET_MS);
      assert.ok(
        warnings[0].startsWith(
          `readiness check for ${REALM} is still waiting on prerendered HTML after `,
        ),
      );
    });
  });

  module('readHostRoutes', function () {
    type Host = ProcedureHost<typeof readHostRoutes>;
    const VALIDATION = {
      routes: [{ path: '/', card: `${REALM}home` }],
      warnings: [{ path: '/x', message: 'no such card' }],
    } as unknown as Awaited<ReturnType<Host['hostRoutes']>>;
    function hostWith(overrides: Partial<Host> = {}) {
      let warnings: string[] = [];
      let fresh: boolean[] = [];
      let host: Host = {
        realmURL: REALM,
        warn: (message) => warnings.push(message),
        runHasStaged: async () => false,
        hostRoutes: async (f) => {
          fresh.push(f);
          return VALIDATION;
        },
        ...overrides,
      };
      return { host, warnings, fresh };
    }
    const INPUT = { url: `${REALM}_host-routes`, fresh: true };

    test('a reader is answered the routes with their warnings, read as asked', async function (assert) {
      let { host, fresh } = hostWith();
      let { executed, cleared } = await execute(readHostRoutes, INPUT, host);
      assert.deepEqual(resultOf(executed), {
        kind: 'routes',
        routes: VALIDATION.routes,
        warnings: VALIDATION.warnings,
      });
      assert.deepEqual(fresh, [true]);
      assert.deepEqual(cleared, ['host-routes.read at read']);
    });

    test('a signed-in caller the ACL declined is answered as a realm with no routes', async function (assert) {
      let { host } = hostWith({ hostRoutes: unexpected('hostRoutes') });
      let { executed } = await execute(readHostRoutes, INPUT, host, {
        coarse: DECLINED,
      });
      assert.deepEqual(resultOf(executed), { kind: 'none' });
    });

    test('a caller who is not signed in is answered the routes without their warnings', async function (assert) {
      let { host } = hostWith();
      let { executed } = await execute(readHostRoutes, INPUT, host, {
        coarse: DECLINED,
        anonymousCaller: {} as Clearance['anonymousCaller'],
      });
      assert.deepEqual(resultOf(executed), {
        kind: 'routes',
        routes: VALIDATION.routes,
        warnings: [],
      });
    });

    test('an index that cannot be read is unavailable, never an empty tree', async function (assert) {
      let { host, warnings } = hostWith({
        hostRoutes: async () => {
          throw new HostRoutesReadError('the index is locked');
        },
      });
      let { executed } = await execute(readHostRoutes, INPUT, host);
      assert.deepEqual(resultOf(executed), { kind: 'unavailable' });
      assert.deepEqual(warnings, [
        `${REALM}_host-routes answers 503: the index is locked`,
      ]);
    });

    test('a run that staged a file is refused, before anything is read', async function (assert) {
      let { host } = hostWith({
        runHasStaged: async () => true,
        hostRoutes: unexpected('hostRoutes'),
      });
      let { executed } = await execute(readHostRoutes, INPUT, host, {
        run: RUN,
      });
      let refusal = refusalOf(executed);
      assert.deepEqual(refusal.reason, { code: 'run-staged', id: INPUT.url });
      assert.ok(refusal.message.startsWith('host routes unavailable: '));
    });
  });

  module('publishability', function () {
    type Host = ProcedureHost<typeof publishability>;
    const PRIVATE = {
      kind: 'private-dependency',
      resource: `${REALM}card`,
    } as unknown as PublishabilityScan['privateDependencyViolations'][number];
    const ERRORED = {
      kind: 'error-document',
      resource: `${REALM}broken`,
      errorDocUrl: `${REALM}broken`,
    } as unknown as PublishabilityScan['errorViolations'][number];
    function hostWith(scan: Partial<PublishabilityScan>, indexPending = false) {
      let logged: string[] = [];
      let waits: unknown[] = [];
      let host: Host = {
        realmURL: REALM,
        info: (message) => logged.push(message),
        runHasStaged: async () => false,
        drainForIndexReport: async (wait) => {
          waits.push(wait);
          return { indexPending };
        },
        publishabilityScan: async () => ({
          instances: 3,
          errorRows: 0,
          privateDependencyViolations: [],
          errorViolations: [],
          ...scan,
        }),
      };
      return { host, logged, waits };
    }
    const INPUT = { url: `${REALM}_publishability`, skipIndexWait: false };

    test('a realm with nothing in the way is publishable, after waiting on the caller', async function (assert) {
      let { host, logged, waits } = hostWith({});
      let { executed, cleared } = await execute(publishability, INPUT, host);
      assert.deepEqual(resultOf(executed), {
        data: {
          type: 'realm-publishability',
          id: REALM,
          attributes: {
            publishable: true,
            realmURL: REALM,
            violations: [],
            warningTypes: undefined,
          },
        },
      });
      assert.deepEqual(waits, [
        { user: USER, anonymous: false, skipWait: false },
      ]);
      assert.ok(
        /^publishability for http:\/\/realm\.test\/: drained incremental indexing in \d+ms; 3 instances scanned, 0 error rows, 0 private-dependency violations, publishable=true indexPending=false$/.test(
          logged[0],
        ),
        logged[0],
      );
      assert.deepEqual(cleared, ['publishability.read at read']);
    });

    test('each kind of violation is listed and warned of, private dependencies first', async function (assert) {
      let { host } = hostWith({
        errorRows: 1,
        privateDependencyViolations: [PRIVATE],
        errorViolations: [ERRORED],
      });
      let { executed } = await execute(publishability, INPUT, host);
      let { attributes } = resultOf(executed).data;
      assert.false(attributes.publishable);
      assert.deepEqual(attributes.violations, [PRIVATE, ERRORED]);
      assert.deepEqual(attributes.warningTypes, [
        'has-private-dependencies',
        'has-error-card-documents',
      ]);
    });

    test('a report answered while indexing is in flight says so, and is not publishable', async function (assert) {
      let { host } = hostWith({}, true);
      let { executed } = await execute(publishability, INPUT, host);
      let report = resultOf(executed);
      assert.deepEqual(report.meta, { indexPending: true });
      assert.false(report.data.attributes.publishable);
      assert.deepEqual(report.data.attributes.warningTypes, ['index-pending']);
    });

    test('a run that staged a file is refused, before anything is read', async function (assert) {
      let { host } = hostWith({});
      host.runHasStaged = async () => true;
      host.drainForIndexReport = unexpected('drainForIndexReport');
      let { executed } = await execute(publishability, INPUT, host, {
        run: RUN,
      });
      let refusal = refusalOf(executed);
      assert.deepEqual(refusal.reason, { code: 'run-staged', id: INPUT.url });
      assert.ok(
        refusal.message.startsWith('publishability report unavailable: '),
      );
    });
  });

  module('searchRealm', function () {
    type Host = ProcedureHost<typeof searchRealm>;
    const DOC: EntryCollectionDocument = {
      data: [],
      meta: { page: { total: 0 } },
    } as unknown as EntryCollectionDocument;
    const PERSON: ResolvedCodeRef = {
      module: rri(`${REALM}person`),
      name: 'Person',
    };
    // An ad-hoc search on `PERSON`, which a policy judges as `query` on it.
    const PERSON_SEARCH = { filter: { 'item.on': PERSON } };
    const SEAL = new ArchivedRealmError(`Realm ${REALM} is archived`);
    // A realm policy with one rule on `PERSON`, granting `query` on the cards
    // whose owner is the caller.
    function policyCore(
      overrides: { compiledPolicy?: () => Promise<CompiledRealmPolicy> } = {},
    ): OperationCore {
      let key = `${PERSON.module}/${PERSON.name}`;
      let policy = {
        card: `${REALM}policies/policy`,
        version: '1',
        rules: [
          {
            targetType: PERSON,
            path: 'rules[0]',
            grants: [
              {
                operation: 'query',
                path: 'rules[0].grants[0]',
                filter: {
                  'item.on': PERSON,
                  eq: { 'item.ownerId': { $ref: 'actor' } },
                },
              },
            ],
          },
        ],
        issues: [],
      } as unknown as CompiledRealmPolicy;
      return {
        realmURL: REALM,
        realmConfig: async () => ({}),
        resolveCodeRef: (codeRef: CodeRef) =>
          isResolvedCodeRef(codeRef) ? codeRef : undefined,
        definitionLookup: {
          async lookupDefinition() {
            return { type: 'card-def', codeRef: PERSON, operations: {} };
          },
          async lookupDefinitionEntry() {
            return {
              definition: { type: 'card-def', codeRef: PERSON, operations: {} },
              types: [key],
            };
          },
        },
        policy: {
          compiledPolicy: overrides.compiledPolicy ?? (async () => policy),
          typeKeys: async () => [key],
          resolvedLink: (selfLink: string) => selfLink,
          policyCard: async () => policy.card,
        },
      } as unknown as OperationCore;
    }
    function hostWith(overrides: Partial<Host> = {}) {
      let searched: {
        duringPrerender: boolean;
        links: unknown;
        budgeted: boolean;
      }[] = [];
      let host: Host = {
        realmURL: REALM,
        operationCore: unexpected('operationCore'),
        hasPolicy: async () => false,
        runHasStagedAnywhere: async () => false,
        withStagedCards: unexpected('withStagedCards'),
        answersWithARow: unexpected('answersWithARow'),
        searchIndex: async (_clearance, _query, read) => {
          searched.push({
            duringPrerender: read.duringPrerender,
            links: read.links,
            budgeted: read.signal !== undefined,
          });
          return structuredClone(DOC);
        },
        ...overrides,
      };
      return { host, searched };
    }
    function input(
      body: SearchInput['body'],
      opts: Partial<SearchInput> = {},
    ): SearchInput {
      return {
        url: `${REALM}_search`,
        body,
        correlationId: null,
        duringPrerender: false,
        linksOnly: () => false,
        ...opts,
      };
    }

    test('a body that is no search is invalid, and serves nothing', async function (assert) {
      let { host } = hostWith({ searchIndex: unexpected('searchIndex') });
      let { executed, cleared } = await execute(
        searchRealm,
        input({ malformed: 'method must be QUERY' }),
        host,
      );
      assert.deepEqual(resultOf(executed), {
        kind: 'invalid',
        message: 'method must be QUERY',
        served: false,
      });
      assert.deepEqual(cleared, ['search.read at read']);
    });

    test('a reader is searched with the link shape the realm decides for the page', async function (assert) {
      let { host, searched } = hostWith();
      let rowClasses: string[] = [];
      let { executed } = await execute(
        searchRealm,
        input(
          { payload: {} },
          {
            linksOnly: (rowClass) => {
              rowClasses.push(rowClass);
              return true;
            },
          },
        ),
        host,
      );
      let read = resultOf(executed);
      assert.deepEqual(
        { kind: read.kind, served: 'served' in read ? read.served : undefined },
        { kind: 'entries', served: false },
      );
      assert.deepEqual(rowClasses, ['multi-row']);
      assert.deepEqual(searched, [
        { duringPrerender: false, links: 'ids', budgeted: true },
      ]);
    });

    test('a caller the ACL declined, in a realm with no policy, is answered no rows without a search', async function (assert) {
      let { host } = hostWith({ searchIndex: unexpected('searchIndex') });
      let { executed } = await execute(
        searchRealm,
        input({ payload: {} }),
        host,
        { coarse: DECLINED },
      );
      let read = resultOf(executed);
      if (read.kind !== 'entries') {
        throw new Error(`expected entries, got ${read.kind}`);
      }
      assert.deepEqual(
        { data: read.doc.data, served: read.served },
        { data: [], served: false },
      );
    });

    test('a caller the ACL declined is searched within what the realm policy grants them, and is served', async function (assert) {
      let queries: unknown[] = [];
      let { host } = hostWith({
        hasPolicy: async () => true,
        operationCore: () => policyCore(),
        searchIndex: async (_clearance, query) => {
          queries.push(query.itemQuery.filter);
          return structuredClone(DOC);
        },
      });
      let { executed } = await execute(
        searchRealm,
        input({ payload: PERSON_SEARCH }),
        host,
        { coarse: DECLINED },
      );
      let read = resultOf(executed);
      if (read.kind !== 'entries') {
        throw new Error(`expected entries, got ${read.kind}`);
      }
      assert.true(read.served, 'a search the policy scoped is served');
      assert.deepEqual(read.doc.meta.policyScopedRealms, [REALM]);
      assert.strictEqual(queries.length, 1);
      assert.true(
        JSON.stringify(queries[0]).includes(USER),
        "the search carries the grant's filter, bound to the caller",
      );
    });

    test('an archived realm answers a declined caller its policy would give a row with its seal', async function (assert) {
      let { host } = hostWith({
        hasPolicy: async () => true,
        operationCore: () => policyCore(),
        answersWithARow: async () => true,
        searchIndex: unexpected('searchIndex'),
      });
      let { executed } = await execute(
        searchRealm,
        input({ payload: PERSON_SEARCH }),
        host,
        { coarse: DECLINED, seal: SEAL },
      );
      let refusal = refusalOf(executed);
      assert.deepEqual(refusal.reason, { code: 'archived' });
      assert.strictEqual(refusal.message, SEAL.message);
    });

    test('an archived realm answers a declined caller its policy would give no row with no rows, served', async function (assert) {
      let { host } = hostWith({
        hasPolicy: async () => true,
        operationCore: () => policyCore(),
        answersWithARow: async () => false,
        searchIndex: unexpected('searchIndex'),
      });
      let { executed } = await execute(
        searchRealm,
        input({ payload: PERSON_SEARCH }),
        host,
        { coarse: DECLINED, seal: SEAL },
      );
      let read = resultOf(executed);
      if (read.kind !== 'entries') {
        throw new Error(`expected entries, got ${read.kind}`);
      }
      assert.deepEqual(
        { data: read.doc.data, served: read.served },
        { data: [], served: true },
      );
    });

    test('a definition the policy needs that is not ready is told to a declined caller without naming it', async function (assert) {
      let { host } = hostWith({
        hasPolicy: async () => true,
        operationCore: () =>
          policyCore({
            compiledPolicy: async () => {
              throw new OperationFailure({
                status: 503,
                code: 'definition-not-ready',
                title: 'Definition not ready',
                detail: `${REALM}secret-module/Secret could not be read`,
                meta: { retryAfterSeconds: 5 },
              } as OperationError);
            },
          }),
        searchIndex: unexpected('searchIndex'),
      });
      let failure: unknown;
      try {
        await execute(searchRealm, input({ payload: PERSON_SEARCH }), host, {
          coarse: DECLINED,
        });
      } catch (e) {
        failure = e;
      }
      if (!(failure instanceof SearchFailure)) {
        throw new Error(`expected a SearchFailure, got ${String(failure)}`);
      }
      assert.strictEqual(failure.status, 503, 'the server failed the call');
      assert.strictEqual(failure.error.code, 'definition-not-ready');
      assert.false(
        failure.error.detail.includes('secret-module'),
        'the detail does not name the definition',
      );
      assert.deepEqual(failure.error.meta, { retryAfterSeconds: 5 });
    });

    test("a run's search answers each card it staged as staged", async function (assert) {
      let staged: unknown[] = [];
      let { host } = hostWith({
        withStagedCards: async <T>(run: AutomationRunCall, doc: T) => {
          staged.push(run.runId);
          return {
            ...(doc as object),
            data: [{ type: 'card', id: `${REALM}staged` }],
          } as T;
        },
      });
      let { executed } = await execute(
        searchRealm,
        input({ payload: { fields: { entry: ['item'] } } }),
        host,
        { run: RUN },
      );
      let read = resultOf(executed);
      if (read.kind !== 'entries') {
        throw new Error(`expected entries, got ${read.kind}`);
      }
      assert.deepEqual(staged, ['run-1']);
      assert.deepEqual(read.doc.data, [
        { type: 'card', id: `${REALM}staged` },
      ] as unknown as EntryCollectionDocument['data']);
    });

    test('a named query asked by a caller who is not signed in is told to sign in', async function (assert) {
      let { host } = hostWith({ searchIndex: unexpected('searchIndex') });
      let { executed } = await execute(
        searchRealm,
        input({
          payload: {
            operation: 'byName',
            on: { module: `${REALM}person`, name: 'Person' },
          },
        }),
        host,
        { anonymousCaller: {} as Clearance['anonymousCaller'] },
      );
      assert.deepEqual(resultOf(executed), { kind: 'sign-in' });
    });

    test("a run's search for html, once it has staged files, is refused", async function (assert) {
      let { host } = hostWith({
        runHasStagedAnywhere: async () => true,
        searchIndex: unexpected('searchIndex'),
      });
      let { executed } = await execute(
        searchRealm,
        input({ payload: {} }),
        host,
        { run: RUN },
      );
      let refusal = refusalOf(executed);
      assert.deepEqual(refusal.reason, {
        code: 'run-staged',
        id: `${REALM}_search`,
      });
      assert.ok(refusal.message.startsWith('html unavailable: '));
    });

    test('a live search cut off by its time budget is answered with the bound', async function (assert) {
      let bound = new SearchBoundError(408, 'too slow');
      let { host } = hostWith({
        searchIndex: async () => {
          throw bound;
        },
      });
      let { executed } = await execute(
        searchRealm,
        input({ payload: {} }),
        host,
      );
      assert.deepEqual(resultOf(executed), {
        kind: 'bound',
        error: bound,
        served: false,
      });
    });

    test("a render's search is not held to the time budget", async function (assert) {
      let { host, searched } = hostWith();
      let { executed } = await execute(
        searchRealm,
        input({ payload: {} }, { duringPrerender: true }),
        host,
      );
      assert.strictEqual(resultOf(executed).kind, 'entries');
      assert.deepEqual(searched, [
        { duringPrerender: true, links: 'full', budgeted: false },
      ]);
    });
  });
});
