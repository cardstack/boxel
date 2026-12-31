import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type { RealmResourceIdentifier } from '@cardstack/runtime-common';
import type { Clearance } from '@cardstack/runtime-common/realm-procedures/clearance';
import {
  executeProcedure,
  mint,
  noLimits,
  type ClearCall,
  type Executed,
  type Level,
  type ProcedureHost,
  type Transport,
} from '@cardstack/runtime-common/realm-procedures/contract';
import type {
  RealmDescriptor,
  RealmProcedure,
  RealmProcedureHost,
  RealmTarget,
} from '@cardstack/runtime-common/realm-procedures/procedure';
import {
  createCard,
  updateCard,
  type CardWritten,
  type WriteCall,
} from '@cardstack/runtime-common/realm-procedures/procedures/card-write';
import { cardTypeSummary } from '@cardstack/runtime-common/realm-procedures/procedures/card-type-summary';
import {
  cardDependencies,
  dependencies,
} from '@cardstack/runtime-common/realm-procedures/procedures/dependencies';
import {
  entryHtml,
  entryHtmlPermissionsPath,
  fileMetaHtml,
  fileMetaHtmlPermissionsPath,
  type EntryHtmlInput,
} from '@cardstack/runtime-common/realm-procedures/procedures/entry-html';
import {
  entryMarkdown,
  entryMarkdownPermissionsPath,
} from '@cardstack/runtime-common/realm-procedures/procedures/entry-markdown';
import {
  fileMeta,
  fileMetaPermissionsPath,
} from '@cardstack/runtime-common/realm-procedures/procedures/file-meta';
import { listDirectory } from '@cardstack/runtime-common/realm-procedures/procedures/list-directory';
import {
  discoveryHead,
  discoveryHeadPermissionsPath,
  readinessHead,
  searchHead,
} from '@cardstack/runtime-common/realm-procedures/procedures/realm-identity';
import type { StagedRendering } from '@cardstack/runtime-common/realm-procedures/procedures/staged-rendering';
import {
  isRefusal,
  type Refusal,
} from '@cardstack/runtime-common/realm-procedures/refusal';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import type { SingleFileMetaDocument } from '@cardstack/runtime-common/document-types';
import { RealmPaths, type LocalPath } from '@cardstack/runtime-common/paths';
import type { AutomationRunCall } from '@cardstack/runtime-common/realm';
import { RequestTimings } from '@cardstack/runtime-common/request-timings';
import type {
  CardResource,
  HtmlQuery,
} from '@cardstack/runtime-common/resource-types';
import type { SearchEntryFieldset } from '@cardstack/runtime-common/search-entry';

// The realm's card and file views, and its identity `HEAD`s, as procedures
// run without HTTP: each through `executeProcedure`, with a stub Clear that
// admits the call and a stub host holding only the members the procedure
// declares. The tests pin the decisions each procedure's work makes and what
// it asks of the realm.

const REALM = 'http://realm.test/';

// What a write's adapter decodes of its call (`WriteCall`): here a `POST`
// whose caller asked not to wait for indexing, with no `If-Match`.
const CALL: WriteCall = {
  method: 'POST',
  url: `${REALM}people/`,
  accept: 'application/vnd.card+json',
  ifMatch: null,
  clientRequestId: 'client-request-1',
  skipsIndexWait: true,
  writeContext: { channel: 'api' },
  policyAuditConfirmation: null,
  anonymousSource: {
    authorization: true,
    clientIP: null,
    infra: false,
    loggedRoute: 'POST /people/',
    correlationId: null,
  },
};
const USER = '@views-user:example.test';

const requester: UserRequester = {
  kind: 'user',
  bearer: USER,
  via: 'session',
  limits: {},
};

const RUN: AutomationRunCall = {
  runId: 'run-1',
  attempt: 1,
  automationId: rri(`${REALM}automations/nightly`),
  actsAs: USER,
  readOnly: false,
  ownRealm: true,
  realm: REALM,
  writesCap: 10,
};

const paths = new RealmPaths(new URL(REALM));

function rri(identifier: string): RealmResourceIdentifier {
  return identifier as RealmResourceIdentifier;
}

// What the stub Clear grants beyond the requester, the level and the
// transport.
interface Facts {
  effectiveUser?: string;
  anonymous?: true;
  run?: AutomationRunCall;
}

// What the stub Clear was asked.
interface Cleared {
  descriptor: string;
  level: Level;
  posture: RealmDescriptor['posture'];
  target: string;
  transport: Transport;
}

// A Clear that admits every call at the descriptor's level, granting the
// facts given. The clearance carries only what the work reads.
function admit(
  log: Cleared[],
  facts: Facts,
): ClearCall<Clearance, RealmDescriptor, RealmTarget> {
  return async (caller, descriptor, target, transport) => {
    log.push({
      descriptor: descriptor.name,
      level: descriptor.level,
      posture: descriptor.posture,
      target: target.url,
      transport,
    });
    return mint<Clearance>({
      requester: caller,
      effectiveUser:
        'effectiveUser' in facts
          ? facts.effectiveUser
          : caller.kind === 'user'
            ? caller.bearer
            : undefined,
      level: descriptor.level,
      transport,
      coarse: 'allowed',
      rows: {},
      gateInputs: {},
      ...(facts.anonymous ? { anonymous: facts.anonymous } : {}),
      ...(facts.run ? { run: facts.run } : {}),
    });
  };
}

// Runs a procedure for a call naming `target`, over `host`.
async function execute<I, O, H extends Partial<RealmProcedureHost>>(
  procedure: RealmProcedure<I, O, H>,
  input: I,
  host: H,
  options: Facts & { target?: string; transport?: Transport } = {},
): Promise<{ executed: Executed<O, Clearance>; cleared: Cleared[] }> {
  let cleared: Cleared[] = [];
  let executed = await executeProcedure(
    procedure,
    {
      requester,
      target: { url: options.target ?? REALM },
      input: async () => input,
      transport: options.transport ?? 'http',
    },
    admit(cleared, options),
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

const PERSON: CardResource = {
  type: 'card',
  attributes: { firstName: 'Ada' },
  meta: { adoptsFrom: { module: rri('./person'), name: 'Person' } },
};

const PET: CardResource = {
  type: 'card',
  lid: 'pet-1',
  attributes: { name: 'Mango' },
  meta: { adoptsFrom: { module: rri('./pet'), name: 'Pet' } },
};

const WRITTEN: CardWritten = {
  kind: 'created',
  body: '{"data":{}}',
  lastModified: 1,
  created: 1,
};

const NOT_CARD_JSON_API = 'Request body is not valid card JSON-API';

const DEFAULT_FIELDSET: SearchEntryFieldset = {
  html: true,
  item: { kind: 'none' },
  itemAsFallback: true,
};

const ISOLATED: HtmlQuery = { eq: { format: 'isolated' } };

const FILE_DOC: SingleFileMetaDocument = {
  data: {
    type: 'file-meta',
    attributes: { name: 'a.md' },
    meta: {
      adoptsFrom: {
        module: rri('https://cardstack.com/base/file-api'),
        name: 'FileDef',
      },
    },
  },
};

module(`realm-procedures/${basename(import.meta.filename)}`, function () {
  module('createCard', function () {
    type Host = ProcedureHost<typeof createCard>;
    const refusingHost: Host = {
      createCard: unexpected('createCard'),
      updateCard: unexpected('updateCard'),
    };

    async function refusedFor(body: string): Promise<Refusal> {
      let { executed } = await execute(
        createCard,
        {
          url: `${REALM}people/`,
          body,
          call: CALL,
          timings: new RequestTimings(),
        },
        refusingHost,
      );
      return refusalOf(executed);
    }

    test('a body that is not JSON is invalid input', async function (assert) {
      let refusal = await refusedFor('{ not json');
      assert.strictEqual(refusal.reason.code, 'invalid-input');
      assert.strictEqual(refusal.kind, 'final');
      assert.strictEqual(refusal.message, NOT_CARD_JSON_API);
      assert.strictEqual(refusal.effectiveUser, USER);
      assert.deepEqual(refusal.requester, requester);
    });

    test('JSON without a card resource in data is invalid input', async function (assert) {
      for (let body of [
        'null',
        '"a card"',
        '{}',
        JSON.stringify({ data: { type: 'card', attributes: {} } }),
        JSON.stringify({ data: { ...PERSON, type: 'file-meta' } }),
      ]) {
        let refusal = await refusedFor(body);
        assert.strictEqual(refusal.reason.code, 'invalid-input', body);
        assert.strictEqual(refusal.message, NOT_CARD_JSON_API, body);
      }
    });

    test('an included that is not an array is invalid input', async function (assert) {
      let refusal = await refusedFor(
        JSON.stringify({ data: PERSON, included: { 0: PET } }),
      );
      assert.strictEqual(refusal.reason.code, 'invalid-input');
      assert.strictEqual(
        refusal.message,
        `${NOT_CARD_JSON_API}: included is not array`,
      );
    });

    test('an included entry that is not a card resource is invalid input', async function (assert) {
      let refusal = await refusedFor(
        JSON.stringify({ data: PERSON, included: [PET, { type: 'card' }] }),
      );
      assert.strictEqual(refusal.reason.code, 'invalid-input');
      assert.strictEqual(
        refusal.message,
        `${NOT_CARD_JSON_API}: side-loaded data is not a valid card resource`,
      );
    });

    test('a card document reaches the realm parsed, with the url, the call and the timings', async function (assert) {
      let asked: Parameters<RealmProcedureHost['createCard']>[] = [];
      let host: Host = {
        createCard: async (...args) => {
          asked.push(args);
          return WRITTEN;
        },
        updateCard: unexpected('updateCard'),
      };
      let timings = new RequestTimings();
      let { executed, cleared } = await execute(
        createCard,
        {
          url: `${REALM}people/`,
          body: JSON.stringify({ data: PERSON, included: [PET] }),
          call: CALL,
          timings,
        },
        host,
        { target: `${REALM}people/` },
      );
      assert.strictEqual(resultOf(executed), WRITTEN);
      assert.deepEqual(
        cleared.map(({ descriptor, level }) => ({ descriptor, level })),
        [{ descriptor: 'card.create', level: 'write' }],
      );
      assert.strictEqual(asked.length, 1);
      let [clearance, write] = asked[0];
      if (!isRefusal(executed)) {
        assert.strictEqual(
          clearance,
          executed.clearance,
          'the realm writes under the clearance the call was granted',
        );
      }
      assert.strictEqual(write.url, `${REALM}people/`);
      assert.deepEqual(write.document, { data: PERSON, included: [PET] });
      assert.strictEqual(write.call, CALL);
      assert.strictEqual(write.timings, timings);
    });

    test('a document with no included reaches the realm without one', async function (assert) {
      let documents: unknown[] = [];
      let host: Host = {
        createCard: async (_clearance, write) => {
          documents.push(write.document);
          return WRITTEN;
        },
        updateCard: unexpected('updateCard'),
      };
      await execute(
        createCard,
        {
          url: REALM,
          body: JSON.stringify({ data: PERSON }),
          call: CALL,
          timings: new RequestTimings(),
        },
        host,
      );
      assert.deepEqual(documents, [{ data: PERSON }]);
      assert.false('included' in (documents[0] as object));
    });
  });

  module('updateCard', function () {
    type Host = ProcedureHost<typeof updateCard>;
    const PATCH_CALL: WriteCall = {
      ...CALL,
      method: 'PATCH',
      url: `${REALM}people/1`,
      ifMatch: '"abc"',
    };

    test('forwards the url, the body as sent, the call and the timings, and returns what the realm wrote', async function (assert) {
      let asked: Parameters<RealmProcedureHost['updateCard']>[] = [];
      let updated: CardWritten = {
        kind: 'updated',
        body: '{"data":{}}',
        lastModified: 2,
        created: 1,
        validator: '"abc"',
        validatorSuppressed: false,
      };
      let host: Host = {
        createCard: unexpected('createCard'),
        updateCard: async (...args) => {
          asked.push(args);
          return updated;
        },
      };
      let timings = new RequestTimings();
      // The update's document is the realm's to read, once its gate admits
      // the call, so a body that isn't JSON still reaches it.
      let { executed, cleared } = await execute(
        updateCard,
        {
          url: `${REALM}people/1`,
          body: '{ not json',
          call: PATCH_CALL,
          timings,
        },
        host,
        { target: `${REALM}people/1` },
      );
      assert.strictEqual(resultOf(executed), updated);
      assert.deepEqual(
        cleared.map(({ descriptor, level }) => ({ descriptor, level })),
        [{ descriptor: 'card.update', level: 'write' }],
      );
      assert.strictEqual(asked.length, 1);
      assert.deepEqual(asked[0][1], {
        url: `${REALM}people/1`,
        body: '{ not json',
        call: PATCH_CALL,
        timings,
      });
      assert.strictEqual(asked[0][1].call, PATCH_CALL);
      assert.strictEqual(asked[0][1].timings, timings);
    });

    test("the realm's refusal is the answer", async function (assert) {
      let refused: Refusal = {
        refusal: true,
        kind: 'insufficient',
        reason: { code: 'forbidden' },
        requester,
        effectiveUser: USER,
        message: 'the policy declines the write',
      };
      let host: Host = {
        createCard: unexpected('createCard'),
        updateCard: async () => refused,
      };
      let { executed } = await execute(
        updateCard,
        {
          url: `${REALM}people/1`,
          body: JSON.stringify({ data: PERSON }),
          call: CALL,
          timings: new RequestTimings(),
        },
        host,
      );
      assert.strictEqual(refusalOf(executed), refused);
    });
  });

  module('entryHtml and fileMetaHtml', function () {
    type Host = ProcedureHost<typeof entryHtml>;

    interface Asked {
      drained: Parameters<RealmProcedureHost['drainOwnIndexing']>[0][];
      staged: Parameters<RealmProcedureHost['stagedRendering']>[1][];
      unshareable: string[];
      searched: Parameters<RealmProcedureHost['searchEntry']>[];
    }

    function readingHost(
      options: {
        staged?: StagedRendering;
        unshareable?: ('isolated' | 'embedded' | 'fitted')[];
        missing?: true;
        // The realm's publicly readable prerender epoch, where it has a host
        // URL.
        epoch?: number;
      } = {},
    ): { host: Host; asked: Asked } {
      let asked: Asked = {
        drained: [],
        staged: [],
        unshareable: [],
        searched: [],
      };
      let host: Host = {
        paths,
        drainOwnIndexing: async (read) => {
          asked.drained.push(read);
        },
        stagedRendering: async (_run, stagedPaths) => {
          asked.staged.push(stagedPaths);
          return options.staged;
        },
        unshareableFormatsOf: async (url) => {
          asked.unshareable.push(url.href);
          return options.unshareable ?? [];
        },
        crossRealmReader: async () => ({ user: USER }),
        searchEntry: async (...args) => {
          asked.searched.push(args);
          return options.missing
            ? undefined
            : {
                data: {
                  id: args[0].href,
                  type: 'entry',
                  relationships: {},
                },
              };
        },
        realmInfoHash: () => 'realm-info-hash',
        publiclyReadablePrerenderEpoch: async () => options.epoch,
      };
      return { host, asked };
    }

    function inputFor(
      url: string,
      query: EntryHtmlInput['query'] = {
        htmlQuery: ISOLATED,
        fieldset: DEFAULT_FIELDSET,
      },
    ): EntryHtmlInput & { decided: () => number } {
      let decided = 0;
      return {
        url,
        query,
        duringPrerender: false,
        resolveLinksOnly: () => {
          decided++;
          return true;
        },
        decided: () => decided,
      };
    }

    test('a query that selects no known rendering is an invalid query, after the wait on own indexing', async function (assert) {
      let { host, asked } = readingHost();
      let { executed } = await execute(
        entryHtml,
        inputFor(`${REALM}cards/1`, { malformed: 'unknown format "poster"' }),
        host,
      );
      let refusal = refusalOf(executed);
      assert.strictEqual(refusal.reason.code, 'invalid-query');
      assert.strictEqual(refusal.kind, 'final');
      assert.strictEqual(refusal.message, 'unknown format "poster"');
      assert.deepEqual(asked.drained, [
        {
          url: `${REALM}cards/1`,
          user: USER,
          anonymous: false,
          duringPrerender: false,
        },
      ]);
      assert.deepEqual(asked.searched, [], 'the index is not read');
    });

    test("a run's read of a card it staged something for is the staged answer", async function (assert) {
      let staged: StagedRendering = { kind: 'depends', on: 'person.gts' };
      let { host, asked } = readingHost({ staged });
      let input = inputFor(`${REALM}cards/1`);
      let { executed } = await execute(entryHtml, input, host, { run: RUN });
      assert.deepEqual(resultOf(executed), { kind: 'staged', staged });
      assert.deepEqual(asked.staged, [['cards/1.json']]);
      assert.deepEqual(asked.searched, []);
      assert.strictEqual(
        input.decided(),
        0,
        'the link shape is decided only past the staged read',
      );
    });

    test("a run's read of a file it staged something for is the staged answer", async function (assert) {
      let staged: StagedRendering = {
        kind: 'removed',
        path: 'notes/a.md' as LocalPath,
      };
      let { host, asked } = readingHost({ staged });
      let { executed } = await execute(
        fileMetaHtml,
        inputFor(`${REALM}notes/a.md`),
        host,
        { run: RUN },
      );
      assert.deepEqual(resultOf(executed), { kind: 'staged', staged });
      assert.deepEqual(asked.staged, [['notes/a.md']]);
    });

    test('a card read answers what the index holds at its instance row', async function (assert) {
      let { host, asked } = readingHost({
        unshareable: ['isolated', 'embedded'],
      });
      let input = inputFor(`${REALM}cards/1`);
      let { executed, cleared } = await execute(entryHtml, input, host, {
        run: RUN,
      });
      let read = resultOf(executed);
      assert.deepEqual(
        cleared.map(({ descriptor, level }) => ({ descriptor, level })),
        [{ descriptor: 'card-html.read', level: 'read' }],
      );
      assert.deepEqual(
        asked.staged,
        [['cards/1.json']],
        "a run that staged nothing there reads the index's answer",
      );
      assert.deepEqual(asked.unshareable, [`${REALM}cards/1`]);
      assert.strictEqual(asked.searched.length, 1);
      let [url, query, how] = asked.searched[0];
      assert.strictEqual(url.href, `${REALM}cards/1.json`);
      assert.deepEqual(query, {
        htmlQuery: ISOLATED,
        fieldset: DEFAULT_FIELDSET,
        kind: 'instance',
      });
      assert.deepEqual(how, {
        crossRealmReader: { user: USER },
        duringPrerender: false,
        resolveLinksOnly: true,
        unshareableFormats: ['isolated', 'embedded'],
      });
      assert.strictEqual(input.decided(), 1);
      assert.strictEqual(read.kind, 'entry');
      if (read.kind === 'entry') {
        assert.strictEqual(read.doc.data.id, `${REALM}cards/1.json`);
        assert.deepEqual(read.validator, {
          realmInfoHash: 'realm-info-hash',
          resolveLinksOnly: true,
          duringPrerender: false,
          withheldFormats: ['isolated'],
          crossRealmReader: { user: USER },
        });
      }
    });

    test("a card's document URL and the realm root read the same rows as the card", async function (assert) {
      let { host, asked } = readingHost();
      await execute(entryHtml, inputFor(`${REALM}cards/1.json`), host);
      await execute(entryHtml, inputFor(REALM), host);
      assert.deepEqual(
        asked.searched.map(([url]) => url.href),
        [`${REALM}cards/1.json`, `${REALM}index.json`],
      );
      assert.deepEqual(asked.unshareable, [`${REALM}cards/1`, `${REALM}index`]);
    });

    test('the withheld formats are those the request selects', async function (assert) {
      let { host } = readingHost({ unshareable: ['isolated', 'fitted'] });
      let withheld = async (query: EntryHtmlInput['query']) => {
        let read = resultOf(
          (await execute(entryHtml, inputFor(`${REALM}cards/1`, query), host))
            .executed,
        );
        return read.kind === 'entry' ? read.validator.withheldFormats : null;
      };
      assert.deepEqual(
        await withheld({
          htmlQuery: { eq: { format: 'embedded' } },
          fieldset: DEFAULT_FIELDSET,
        }),
        [],
        'a format the read does not withhold',
      );
      assert.deepEqual(
        await withheld({
          htmlQuery: {
            any: [{ eq: { format: 'isolated' } }, { eq: { format: 'atom' } }],
          },
          fieldset: DEFAULT_FIELDSET,
        }),
        ['isolated'],
        'each format the query names',
      );
      assert.deepEqual(
        await withheld({
          htmlQuery: {
            eq: { renderType: { module: rri('./person'), name: 'Person' } },
          },
          fieldset: DEFAULT_FIELDSET,
        }),
        ['fitted'],
        'a query naming no format selects the default one',
      );
      assert.deepEqual(
        await withheld({
          htmlQuery: ISOLATED,
          fieldset: { ...DEFAULT_FIELDSET, html: false },
        }),
        [],
        'a fieldset without html selects none',
      );
    });

    test('a file read answers what the index holds at its file row', async function (assert) {
      let { host, asked } = readingHost();
      let { executed, cleared } = await execute(
        fileMetaHtml,
        inputFor(`${REALM}notes/a.md`),
        host,
      );
      assert.strictEqual(resultOf(executed).kind, 'entry');
      assert.deepEqual(
        cleared.map(({ descriptor, level }) => ({ descriptor, level })),
        [{ descriptor: 'file-meta-html.read', level: 'read' }],
      );
      assert.deepEqual(
        asked.staged,
        [],
        'a call that is no run stages nothing',
      );
      assert.deepEqual(asked.unshareable, [`${REALM}notes/a.md`]);
      let [url, query] = asked.searched[0];
      assert.strictEqual(url.href, `${REALM}notes/a.md`);
      assert.strictEqual(query.kind, 'file');
    });

    test('an entry the index does not hold is missing', async function (assert) {
      let { host } = readingHost({ missing: true });
      let { executed } = await execute(
        entryHtml,
        inputFor(`${REALM}cards/nobody`),
        host,
      );
      assert.deepEqual(resultOf(executed), { kind: 'missing' });
    });

    test('an anonymous caller waits as one, and a prerender says so', async function (assert) {
      let { host, asked } = readingHost();
      let input = { ...inputFor(`${REALM}cards/1`), duringPrerender: true };
      await execute(entryHtml, input, host, {
        effectiveUser: undefined,
        anonymous: true,
      });
      assert.deepEqual(asked.drained, [
        {
          url: `${REALM}cards/1`,
          user: undefined,
          anonymous: true,
          duringPrerender: true,
        },
      ]);
      assert.true(asked.searched[0][2].duringPrerender);
    });

    test("a caller who isn't signed in reads an entry's markup as a visitor where the realm has a host URL", async function (assert) {
      let { host, asked } = readingHost({ epoch: 3 });
      let anonymous = { effectiveUser: undefined, anonymous: true as const };
      let card = resultOf(
        (await execute(entryHtml, inputFor(`${REALM}cards/1`), host, anonymous))
          .executed,
      );
      await execute(
        fileMetaHtml,
        inputFor(`${REALM}notes/a.md`),
        host,
        anonymous,
      );
      await execute(entryHtml, inputFor(`${REALM}cards/1`), host);
      assert.deepEqual(
        asked.searched.map(([, , how]) => how.publiclyReadablePrerenderEpoch),
        [3, 3, undefined],
        'the card and file reads by a caller who is not signed in are served as a visitor',
      );
      assert.strictEqual(
        card.kind === 'entry'
          ? card.validator.publiclyReadablePrerenderEpoch
          : undefined,
        3,
        'and its validator names the epoch',
      );
    });

    test('the permissions-path twins run the same reads at administer', async function (assert) {
      let { host, asked } = readingHost();
      let card = await execute(
        entryHtmlPermissionsPath,
        inputFor(`${REALM}_permissions`),
        host,
      );
      let file = await execute(
        fileMetaHtmlPermissionsPath,
        inputFor(`${REALM}_permissions`),
        host,
      );
      for (let { cleared } of [card, file]) {
        assert.deepEqual(
          cleared.map(({ descriptor, level }) => ({ descriptor, level })),
          [{ descriptor: 'permissions-path.read', level: 'administer' }],
        );
      }
      assert.deepEqual(
        asked.searched.map(([url, query]) => [url.href, query.kind]),
        [
          [`${REALM}_permissions.json`, 'instance'],
          [`${REALM}_permissions`, 'file'],
        ],
      );
    });
  });

  module('dependencies', function () {
    type Host = ProcedureHost<typeof dependencies>;

    interface Asked {
      drained: Parameters<RealmProcedureHost['drainForIndexReport']>[0][];
      rows: Parameters<RealmProcedureHost['dependencyRows']>[0][];
      staged: Parameters<RealmProcedureHost['stagedRendering']>[1][];
    }

    function reportingHost(
      options: { staged?: StagedRendering; indexPending?: boolean } = {},
    ): { host: Host; asked: Asked } {
      let asked: Asked = { drained: [], rows: [], staged: [] };
      let host: Host = {
        paths,
        toURL: (href) => new URL(href),
        stagedRendering: async (_run, stagedPaths) => {
          asked.staged.push(stagedPaths);
          return options.staged;
        },
        drainForIndexReport: async (wait) => {
          asked.drained.push(wait);
          return { indexPending: options.indexPending ?? false };
        },
        dependencyRows: async (query) => {
          asked.rows.push(query);
          return [
            {
              url: `${REALM}cards/1.json`,
              realmURL: 'http://realm.test',
              type: 'instance',
              hasError: false,
              deps: [`${REALM}person.gts`],
            },
          ];
        },
      };
      return { host, asked };
    }

    test('a call without a url is invalid input', async function (assert) {
      let { host, asked } = reportingHost();
      let { executed } = await execute(
        dependencies,
        { href: undefined, type: undefined, skipIndexWait: false },
        host,
      );
      let refusal = refusalOf(executed);
      assert.strictEqual(refusal.reason.code, 'invalid-input');
      assert.strictEqual(
        refusal.message,
        'The request is missing the url query parameter',
      );
      assert.deepEqual(asked, { drained: [], rows: [], staged: [] });
    });

    test('an empty url is reported on, not refused', async function (assert) {
      // `?url=&url=x` decodes to an empty href, which the index is asked
      // about as it is.
      let { host, asked } = reportingHost();
      let { executed } = await execute(
        dependencies,
        { href: '', type: undefined, skipIndexWait: false },
        host,
        { run: RUN },
      );
      assert.strictEqual(resultOf(executed).kind, 'report');
      assert.deepEqual(
        asked.staged,
        [],
        "an href that doesn't parse touches nothing the run staged",
      );
      assert.deepEqual(asked.rows, [
        { url: '', types: ['instance', 'file'], errorsOnly: false },
      ]);
    });

    test('reports the rows for the url, after the wait on indexing', async function (assert) {
      let { host, asked } = reportingHost({ indexPending: true });
      let { executed, cleared } = await execute(
        dependencies,
        { href: `${REALM}cards/1`, type: undefined, skipIndexWait: true },
        host,
      );
      assert.deepEqual(
        cleared.map(({ descriptor, level }) => ({ descriptor, level })),
        [{ descriptor: 'dependencies.read', level: 'read' }],
      );
      assert.deepEqual(asked.drained, [
        { user: USER, anonymous: false, skipWait: true },
      ]);
      assert.deepEqual(resultOf(executed), {
        kind: 'report',
        report: {
          meta: { indexPending: true },
          data: [
            {
              type: 'dependencies',
              id: `${REALM}cards/1.json`,
              attributes: {
                canonicalUrl: `${REALM}cards/1.json`,
                realmUrl: REALM,
                entryType: 'instance',
                hasError: false,
                dependencies: [`${REALM}person.gts`],
              },
            },
          ],
        },
      });
    });

    test('a report with indexing settled carries no meta', async function (assert) {
      let { host } = reportingHost();
      let read = resultOf(
        (
          await execute(
            dependencies,
            { href: `${REALM}cards/1`, type: undefined, skipIndexWait: false },
            host,
          )
        ).executed,
      );
      assert.strictEqual(read.kind, 'report');
      if (read.kind === 'report') {
        assert.false('meta' in read.report);
      }
    });

    test('a type names the rows reported on, and an -error suffix asks for failed ones only', async function (assert) {
      let { host, asked } = reportingHost();
      for (let type of ['module', 'instance-error']) {
        await execute(
          dependencies,
          { href: `${REALM}cards/1`, type, skipIndexWait: false },
          host,
        );
      }
      assert.deepEqual(asked.rows, [
        { url: `${REALM}cards/1`, types: ['module'], errorsOnly: false },
        { url: `${REALM}cards/1`, types: ['instance'], errorsOnly: true },
      ]);
    });

    test("a run's report on what it staged is the staged answer", async function (assert) {
      let staged: StagedRendering = { kind: 'staged' };
      let { host, asked } = reportingHost({ staged });
      let { executed } = await execute(
        dependencies,
        { href: `${REALM}cards/1`, type: undefined, skipIndexWait: false },
        host,
        { run: RUN },
      );
      assert.deepEqual(resultOf(executed), {
        kind: 'staged',
        staged,
        href: `${REALM}cards/1`,
      });
      assert.deepEqual(asked.staged, [['cards/1.json', 'cards/1']]);
      assert.deepEqual(asked.drained, [], 'the index is not waited on');
      assert.deepEqual(asked.rows, []);
    });

    test("a run's report on a url outside the realm reads the index", async function (assert) {
      let { host, asked } = reportingHost({ staged: { kind: 'staged' } });
      let { executed } = await execute(
        dependencies,
        {
          href: 'http://elsewhere.test/cards/1',
          type: undefined,
          skipIndexWait: false,
        },
        host,
        { run: RUN },
      );
      assert.strictEqual(resultOf(executed).kind, 'report');
      assert.deepEqual(asked.staged, []);
    });
  });

  module('cardDependencies', function () {
    type Host = ProcedureHost<typeof cardDependencies>;

    function cardHost(
      options: {
        staged?: StagedRendering;
        dependencies?: (url: URL) => Promise<string[]>;
      } = {},
    ): { host: Host; asked: string[] } {
      let asked: string[] = [];
      let host: Host = {
        paths,
        toURL: (href) => new URL(href),
        stagedRendering: async () => options.staged,
        cardDependencies: async (url) => {
          asked.push(url.href);
          return options.dependencies
            ? options.dependencies(url)
            : [`${REALM}person.gts`];
        },
      };
      return { host, asked };
    }

    test('a call without a url is invalid input', async function (assert) {
      let { host, asked } = cardHost();
      let { executed } = await execute(
        cardDependencies,
        { href: undefined },
        host,
      );
      let refusal = refusalOf(executed);
      assert.strictEqual(refusal.reason.code, 'invalid-input');
      assert.strictEqual(
        refusal.message,
        'The request body is missing the url parameter',
      );
      assert.deepEqual(asked, []);
    });

    test('an empty url is not refused: it names no card', async function (assert) {
      let { host, asked } = cardHost();
      let { executed } = await execute(cardDependencies, { href: '' }, host);
      assert.deepEqual(resultOf(executed), { kind: 'missing' });
      assert.deepEqual(asked, [], 'an href that does not parse is no lookup');
    });

    test("reports the modules the card's instance depends on", async function (assert) {
      let { host, asked } = cardHost();
      let { executed, cleared } = await execute(
        cardDependencies,
        { href: `${REALM}cards/1` },
        host,
      );
      assert.deepEqual(
        cleared.map(({ descriptor, level }) => ({ descriptor, level })),
        [{ descriptor: 'card-dependencies.read', level: 'read' }],
      );
      assert.deepEqual(resultOf(executed), {
        kind: 'report',
        dependencies: [`${REALM}person.gts`],
      });
      assert.deepEqual(asked, [`${REALM}cards/1`]);
    });

    test('a card the index holds no instance for is missing', async function (assert) {
      let { host } = cardHost({
        dependencies: async () => {
          throw new Error('no instance');
        },
      });
      let { executed } = await execute(
        cardDependencies,
        { href: `${REALM}cards/nobody` },
        host,
      );
      assert.deepEqual(resultOf(executed), { kind: 'missing' });
    });

    test("a run's report on what it staged is the staged answer", async function (assert) {
      let staged: StagedRendering = { kind: 'depends', on: 'person.gts' };
      let { host, asked } = cardHost({ staged });
      let { executed } = await execute(
        cardDependencies,
        { href: `${REALM}cards/1` },
        host,
        { run: RUN },
      );
      assert.deepEqual(resultOf(executed), {
        kind: 'staged',
        staged,
        href: `${REALM}cards/1`,
      });
      assert.deepEqual(asked, []);
    });
  });

  module('entryMarkdown', function () {
    type Host = ProcedureHost<typeof entryMarkdown>;
    type InstanceRow = Awaited<
      ReturnType<RealmProcedureHost['instanceMarkdown']>
    >;

    interface Asked {
      staged: Parameters<RealmProcedureHost['stagedRendering']>[1][];
      instance: string[];
      file: string[];
      bytes: string[];
    }

    function markdownHost(
      options: {
        staged?: StagedRendering;
        instance?: InstanceRow;
        file?: { markdown: string | null };
        nonJson?: boolean;
      } = {},
    ): { host: Host; asked: Asked } {
      let asked: Asked = { staged: [], instance: [], file: [], bytes: [] };
      let host: Host = {
        paths,
        stagedRendering: async (_run, stagedPaths) => {
          asked.staged.push(stagedPaths);
          return options.staged;
        },
        instanceMarkdown: async (url) => {
          asked.instance.push(url.href);
          return options.instance;
        },
        fileMarkdown: async (url) => {
          asked.file.push(url.href);
          return options.file;
        },
        nonJsonFileExists: async (path) => {
          asked.bytes.push(path);
          return options.nonJson ?? false;
        },
      };
      return { host, asked };
    }

    async function read(host: Host, url: string, facts: Facts = {}) {
      return resultOf(
        (await execute(entryMarkdown, { url }, host, facts)).executed,
      );
    }

    test("a run's read of what it staged is the staged answer", async function (assert) {
      let staged: StagedRendering = {
        kind: 'removed',
        path: 'cards/1' as LocalPath,
      };
      let { host, asked } = markdownHost({ staged });
      assert.deepEqual(await read(host, `${REALM}cards/1.json`, { run: RUN }), {
        kind: 'staged',
        staged,
      });
      assert.deepEqual(asked.staged, [['cards/1.json', 'cards/1.json']]);
      assert.deepEqual(asked.instance, []);
    });

    test("a card's instance row answers its markdown, or why it has none", async function (assert) {
      let row = (instance: InstanceRow) => markdownHost({ instance }).host;
      assert.deepEqual(
        await read(
          row({ indexError: false, renderError: false, markdown: '# Ada' }),
          `${REALM}cards/1`,
        ),
        { kind: 'markdown', markdown: '# Ada' },
      );
      assert.deepEqual(
        await read(
          row({ indexError: true, renderError: true, markdown: '# Ada' }),
          `${REALM}cards/1`,
        ),
        { kind: 'index-error' },
      );
      assert.deepEqual(
        await read(
          row({ indexError: false, renderError: true, markdown: '# Ada' }),
          `${REALM}cards/1`,
        ),
        { kind: 'render-error' },
      );
      assert.deepEqual(
        await read(
          row({ indexError: false, renderError: false, markdown: null }),
          `${REALM}cards/1`,
        ),
        { kind: 'no-markdown' },
      );
      let { host, asked } = markdownHost({
        instance: { indexError: false, renderError: false, markdown: '' },
      });
      assert.deepEqual(
        await read(host, `${REALM}cards/1.json`, { run: RUN }),
        { kind: 'markdown', markdown: '' },
        'a run that staged nothing there reads the index',
      );
      assert.deepEqual(asked.instance, [`${REALM}cards/1`]);
      assert.deepEqual(asked.file, []);
    });

    test("a file's row answers where no instance row does", async function (assert) {
      let { host, asked } = markdownHost({ file: { markdown: 'a,b' } });
      assert.deepEqual(await read(host, `${REALM}data/a.csv`), {
        kind: 'markdown',
        markdown: 'a,b',
      });
      assert.deepEqual(asked.instance, [`${REALM}data/a.csv`]);
      assert.deepEqual(asked.file, [`${REALM}data/a.csv`]);
      assert.deepEqual(
        await read(
          markdownHost({ file: { markdown: null } }).host,
          `${REALM}data/a.csv`,
        ),
        { kind: 'no-markdown' },
      );
    });

    test('bytes that are no card are unsupported, and nothing is missing', async function (assert) {
      let { host, asked } = markdownHost({ nonJson: true });
      assert.deepEqual(await read(host, `${REALM}images/a.png`), {
        kind: 'unsupported',
      });
      assert.deepEqual(asked.bytes, ['images/a.png']);
      assert.deepEqual(await read(markdownHost().host, `${REALM}nothing`), {
        kind: 'missing',
      });
    });

    test('the permissions-path twin runs the same read at administer', async function (assert) {
      let { host, asked } = markdownHost();
      let { executed, cleared } = await execute(
        entryMarkdownPermissionsPath,
        { url: `${REALM}_permissions` },
        host,
      );
      assert.deepEqual(
        cleared.map(({ descriptor, level }) => ({ descriptor, level })),
        [{ descriptor: 'permissions-path.read', level: 'administer' }],
      );
      assert.deepEqual(resultOf(executed), { kind: 'missing' });
      assert.deepEqual(asked.instance, [`${REALM}_permissions`]);
      let plain = await execute(
        entryMarkdown,
        { url: `${REALM}cards/1` },
        markdownHost().host,
      );
      assert.deepEqual(
        plain.cleared.map(({ descriptor, level }) => ({ descriptor, level })),
        [{ descriptor: 'card-markdown.read', level: 'read' }],
      );
    });
  });

  module('fileMeta', function () {
    type Host = ProcedureHost<typeof fileMeta>;
    type Staged = Awaited<ReturnType<RealmProcedureHost['stagedFile']>>;

    interface Asked {
      staged: string[];
      described: { path: string; bytes: string }[];
      indexed: string[];
    }

    function metaHost(
      options: { staged?: Staged; indexed?: SingleFileMetaDocument } = {},
    ): { host: Host; asked: Asked } {
      let asked: Asked = { staged: [], described: [], indexed: [] };
      let host: Host = {
        paths,
        stagedFile: async (_run, path) => {
          asked.staged.push(path);
          return options.staged;
        },
        stagedFileMeta: async (path, bytes) => {
          asked.described.push({
            path,
            bytes: new TextDecoder().decode(bytes),
          });
          return FILE_DOC;
        },
        fileMeta: async (path) => {
          asked.indexed.push(path);
          return options.indexed;
        },
      };
      return { host, asked };
    }

    async function read(host: Host, url: string, facts: Facts = {}) {
      return resultOf((await execute(fileMeta, { url }, host, facts)).executed);
    }

    test('a file a run staged the removal of is not there for it', async function (assert) {
      let { host, asked } = metaHost({ staged: { kind: 'removed' } });
      assert.deepEqual(await read(host, `${REALM}notes/a.md`, { run: RUN }), {
        kind: 'run-removed',
        path: 'notes/a.md' as LocalPath,
      });
      assert.deepEqual(asked.staged, ['notes/a.md']);
      assert.deepEqual(asked.indexed, []);
    });

    test('a file a run staged is described from its staged bytes', async function (assert) {
      let { host, asked } = metaHost({
        staged: { kind: 'file', content: new TextEncoder().encode('# A') },
      });
      assert.deepEqual(await read(host, `${REALM}notes/a.md`, { run: RUN }), {
        kind: 'staged',
        doc: FILE_DOC,
      });
      assert.deepEqual(asked.described, [{ path: 'notes/a.md', bytes: '# A' }]);
      assert.deepEqual(asked.indexed, []);
    });

    test('otherwise the file is described as the realm holds it', async function (assert) {
      let { host, asked } = metaHost({ indexed: FILE_DOC });
      let { executed, cleared } = await execute(
        fileMeta,
        { url: `${REALM}notes/a.md` },
        host,
      );
      assert.deepEqual(resultOf(executed), { kind: 'file', doc: FILE_DOC });
      assert.deepEqual(
        cleared.map(({ descriptor, level }) => ({ descriptor, level })),
        [{ descriptor: 'file-meta.read', level: 'read' }],
      );
      assert.deepEqual(
        asked.staged,
        [],
        'a call that is no run stages nothing',
      );
      assert.deepEqual(asked.indexed, ['notes/a.md']);

      let forRun = metaHost({ indexed: FILE_DOC });
      assert.deepEqual(
        await read(forRun.host, `${REALM}notes/a.md`, { run: RUN }),
        { kind: 'file', doc: FILE_DOC },
        'a run that staged nothing there reads the realm',
      );
      assert.deepEqual(forRun.asked.staged, ['notes/a.md']);
    });

    test('no file is missing, and the realm root reads its index', async function (assert) {
      let { host, asked } = metaHost();
      assert.deepEqual(await read(host, REALM), { kind: 'missing' });
      assert.deepEqual(asked.indexed, ['index']);
    });

    test('the permissions-path twin runs the same read at administer', async function (assert) {
      let { host, asked } = metaHost({ indexed: FILE_DOC });
      let { executed, cleared } = await execute(
        fileMetaPermissionsPath,
        { url: `${REALM}_permissions` },
        host,
      );
      assert.deepEqual(
        cleared.map(({ descriptor, level }) => ({ descriptor, level })),
        [{ descriptor: 'permissions-path.read', level: 'administer' }],
      );
      assert.deepEqual(resultOf(executed), { kind: 'file', doc: FILE_DOC });
      assert.deepEqual(asked.indexed, ['_permissions']);
    });
  });

  module('cardTypeSummary', function () {
    type Host = ProcedureHost<typeof cardTypeSummary>;

    const SUMMARY = {
      instances: [
        {
          code_ref: `${REALM}person/Person`,
          display_name: 'Person',
          total: 2,
          icon_html: '<svg></svg>',
        },
      ],
      files: [
        {
          code_ref: 'https://cardstack.com/base/markdown-file-def/MarkdownDef',
          display_name: 'Markdown',
          total: 1,
          icon_html: '<svg></svg>',
        },
      ],
    };

    function summaryHost(staged: boolean): {
      host: Host;
      asked: { staged: number; summary: number };
    } {
      let asked = { staged: 0, summary: 0 };
      let host: Host = {
        runHasStaged: async () => {
          asked.staged++;
          return staged;
        },
        cardTypeSummary: async () => {
          asked.summary++;
          return SUMMARY;
        },
      };
      return { host, asked };
    }

    const EXPECTED = {
      data: [
        {
          type: 'card-type-summary',
          id: `${REALM}person/Person`,
          attributes: {
            displayName: 'Person',
            total: 2,
            iconHTML: '<svg></svg>',
            kind: 'instance',
          },
        },
        {
          type: 'card-type-summary',
          id: 'https://cardstack.com/base/markdown-file-def/MarkdownDef',
          attributes: {
            displayName: 'Markdown',
            total: 1,
            iconHTML: '<svg></svg>',
            kind: 'file',
          },
        },
      ],
    };

    test("summarizes the realm's types, instances then files", async function (assert) {
      let { host, asked } = summaryHost(false);
      let { executed, cleared } = await execute(
        cardTypeSummary,
        { url: `${REALM}_types` },
        host,
      );
      assert.deepEqual(resultOf(executed), EXPECTED);
      assert.deepEqual(
        cleared.map(({ descriptor, level }) => ({ descriptor, level })),
        [{ descriptor: 'types.read', level: 'read' }],
      );
      assert.deepEqual(asked, { staged: 0, summary: 1 });
    });

    test('a run that staged nothing in the realm reads the summary', async function (assert) {
      let { host, asked } = summaryHost(false);
      let { executed } = await execute(
        cardTypeSummary,
        { url: `${REALM}_types` },
        host,
        { run: RUN },
      );
      assert.deepEqual(resultOf(executed), EXPECTED);
      assert.deepEqual(asked, { staged: 1, summary: 1 });
    });

    test('a run that staged files in the realm is refused the summary', async function (assert) {
      let { host, asked } = summaryHost(true);
      let { executed } = await execute(
        cardTypeSummary,
        { url: `${REALM}_types` },
        host,
        { run: RUN },
      );
      let refusal = refusalOf(executed);
      assert.deepEqual(refusal.reason, {
        code: 'run-staged',
        id: `${REALM}_types`,
      });
      assert.strictEqual(refusal.kind, 'final');
      assert.strictEqual(
        refusal.message,
        'card type summary unavailable: this run has staged files, and the index holds only what the realm made from the committed ones',
      );
      assert.deepEqual(asked, { staged: 1, summary: 0 });
    });
  });

  module('listDirectory', function () {
    // A folder of 250 files and a `.history` folder, which the realm answers
    // unsorted, over a host that records each date it is asked for.
    const NAMES = Array.from(
      { length: 250 },
      (_, i) => `card-${String(i).padStart(3, '0')}.json`,
    );
    const FOLDER = `${REALM}people/`;

    function folderHost() {
      let reads: string[] = [];
      let host = {
        paths,
        directoryEntries: async (url: URL) =>
          url.href === FOLDER
            ? [
                { name: '.history', kind: 'directory' as const },
                ...NAMES.map((name) => ({ name, kind: 'file' as const })),
              ]
                .reverse()
                .map((entry) => ({ ...entry, path: `people/${entry.name}` }))
            : undefined,
        stagedPathsUnder: unexpected('stagedPathsUnder'),
        stagedRemovalsUnder: unexpected('stagedRemovalsUnder'),
        // Each file's date is its number, so a date names the file it is of.
        lastModified: async (path: LocalPath) => {
          reads.push(`lastModified ${path}`);
          return Number(path.slice(-8, -5));
        },
        createdAt: async (path: LocalPath) => {
          reads.push(`createdAt ${path}`);
          return 5000 + Number(path.slice(-8, -5));
        },
        warn: unexpected('warn'),
      };
      return { host, reads };
    }

    function datesOf(names: string[]) {
      return names.flatMap((name) => [
        `createdAt people/${name}`,
        `lastModified people/${name}`,
      ]);
    }

    function fileEntry(name: string, dated: boolean) {
      let number = Number(name.slice(-8, -5));
      return {
        links: { related: `${FOLDER}${name}` },
        meta: dated
          ? {
              kind: 'file',
              lastModified: number,
              resourceCreatedAt: 5000 + number,
            }
          : { kind: 'file' },
      };
    }

    test('without paging, lists the whole folder sorted, every file with its dates, and no total', async function (assert) {
      let { host, reads } = folderHost();
      let { executed } = await execute(listDirectory, { url: FOLDER }, host);
      let listing = resultOf(executed)!;
      assert.deepEqual(listing, {
        data: {
          id: FOLDER,
          type: 'directory',
          relationships: {
            '.history/': {
              links: { related: `${FOLDER}.history/` },
              meta: { kind: 'directory' },
            },
            ...Object.fromEntries(
              NAMES.map((name) => [name, fileEntry(name, true)]),
            ),
          },
        },
      });
      assert.deepEqual(
        Object.keys(listing.data.relationships!),
        ['.history/', ...NAMES],
        'in sorted order',
      );
      assert.deepEqual(reads, datesOf(NAMES));
    });

    test('a page without dates reads no dates, and counts the folder without the names left out', async function (assert) {
      let { host, reads } = folderHost();
      let { executed } = await execute(
        listDirectory,
        {
          url: FOLDER,
          page: { number: 1, size: 100 },
          omitDates: true,
          omitNames: ['.history'],
        },
        host,
      );
      let listing = resultOf(executed)!;
      assert.deepEqual(listing.meta, { total: 250 });
      assert.deepEqual(
        listing.data.relationships,
        Object.fromEntries(
          NAMES.slice(100, 200).map((name) => [name, fileEntry(name, false)]),
        ),
      );
      assert.deepEqual(
        Object.keys(listing.data.relationships!),
        NAMES.slice(100, 200),
        'in sorted order',
      );
      assert.deepEqual(reads, [], 'no date is read');
    });

    test('a page with dates reads only the dates of its own files', async function (assert) {
      let { host, reads } = folderHost();
      let { executed } = await execute(
        listDirectory,
        { url: FOLDER, page: { number: 2, size: 100 } },
        host,
      );
      let listing = resultOf(executed)!;
      // `.history/` sorts first, so it is counted and pushes the files on.
      assert.deepEqual(listing.meta, { total: 251 });
      let pageNames = NAMES.slice(199);
      assert.deepEqual(
        listing.data.relationships,
        Object.fromEntries(
          pageNames.map((name) => [name, fileEntry(name, true)]),
        ),
      );
      assert.deepEqual(
        Object.keys(listing.data.relationships!),
        pageNames,
        'in sorted order',
      );
      assert.deepEqual(reads, datesOf(pageNames));
    });
  });

  module('the realm-identity HEADs', function () {
    // They read nothing of the realm.
    const host: ProcedureHost<typeof discoveryHead> = {};

    test('each answers with nothing to read, at its own descriptor', async function (assert) {
      let answered: Cleared[] = [];
      for (let procedure of [
        discoveryHead,
        readinessHead,
        searchHead,
        discoveryHeadPermissionsPath,
      ]) {
        let { executed, cleared } = await execute(procedure, {}, host, {
          target: `${REALM}_permissions`,
          transport: 'mcp',
        });
        assert.true(resultOf(executed));
        answered.push(...cleared);
      }
      assert.deepEqual(answered, [
        {
          descriptor: 'discovery.head',
          level: 'read',
          posture: {},
          target: `${REALM}_permissions`,
          transport: 'mcp',
        },
        {
          descriptor: 'readiness.head',
          level: 'read',
          posture: { operationalEndpoint: true },
          target: `${REALM}_permissions`,
          transport: 'mcp',
        },
        {
          descriptor: 'search.head',
          level: 'read',
          posture: {},
          target: `${REALM}_permissions`,
          transport: 'mcp',
        },
        {
          descriptor: 'permissions-path.head',
          level: 'administer',
          posture: { aclOnly: true },
          target: `${REALM}_permissions`,
          transport: 'mcp',
        },
      ]);
    });

    test('the clearance it ran under is the one Clear granted', async function (assert) {
      let { executed } = await execute(discoveryHeadPermissionsPath, {}, host);
      assert.false(isRefusal(executed));
      if (!isRefusal(executed)) {
        assert.strictEqual(executed.clearance.level, 'administer');
        assert.strictEqual(executed.clearance.effectiveUser, USER);
        assert.strictEqual(executed.clearance.transport, 'http');
      }
    });
  });
});
