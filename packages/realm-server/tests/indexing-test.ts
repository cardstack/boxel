import QUnit from 'qunit';
const { module, test } = QUnit;
import {
  ALL_TYPES_KEY,
  internalKeyFor,
  param,
  query,
  rri,
  SupportedMimeType,
  Deferred,
  IndexWriter,
  mintRealmLoaderEpoch,
  readRealmLoaderEpoch,
  VirtualNetwork,
  userInitiatedPriority,
  diffDoc,
  markVisitRequestFailure,
  sweepUnreferencedScopedCSS,
} from '@cardstack/runtime-common';
import type {
  DBAdapter,
  DefinitionLookup,
  ExecuteOptions,
  Expression,
  LooseCardResource,
  LooseSingleCardDocument,
  SerializedError,
  Query,
  Prerenderer,
  Realm,
  RealmPermissions,
  RealmAdapter,
} from '@cardstack/runtime-common';
import type {
  IndexedInstance,
  QueuePublisher,
  QueueRunner,
} from '@cardstack/runtime-common';
import type { runTestRealmServer } from './helpers/index.ts';
import {
  cleanWhiteSpace,
  waitUntil,
  cardInfo,
  getTestPrerenderer,
  logUnreadableFileRows,
  setupPermissionedRealmCached,
  setupPermissionedRealmsCached,
  searchCardsForTest,
} from './helpers/index.ts';
import {
  depsForIndexEntry,
  errorDocForIndexEntry,
  maxPrerenderHtmlJobId,
  prerenderedHtmlRowFor,
  settlePrerenderHtmlJobs,
  typeForIndexEntry,
} from './helpers/indexing.ts';
import { testRowParity } from './helpers/row-parity.ts';
import stripScopedCSSAttributes from '@cardstack/runtime-common/helpers/strip-scoped-css-attributes';
import { basename, join } from 'path';
import { utimesSync } from 'fs';
import { createHash } from 'crypto';
import type { PgAdapter } from '@cardstack/postgres';

function trimCardContainer(text: string) {
  return cleanWhiteSpace(text)
    .replace(/=""/g, '')
    .replace(
      /<div .*? data-test-field-component-card>\s?[<!---->]*? (.*?) <\/div>/g,
      '$1',
    );
}

let testDbAdapter: DBAdapter;
const testRealm = new URL('http://127.0.0.1:4445/test/');

type TestRealmServerResult = Awaited<ReturnType<typeof runTestRealmServer>>;

function makeTestRealmFileSystem(): Record<
  string,
  string | LooseSingleCardDocument
> {
  return {
    'person.gts': `
      import { contains, field, CardDef, Component } from "@cardstack/base/card-api";
      import StringField from "@cardstack/base/string";
      import NumberField from "@cardstack/base/number";

      export class Person extends CardDef {
        @field firstName = contains(StringField);
        @field hourlyRate = contains(NumberField);
        static isolated = class Isolated extends Component<typeof this> {
          <template>
            <h1><@fields.firstName /> \${{@model.hourlyRate}}</h1>
          </template>
        }
        static embedded = class Embedded extends Component<typeof this> {
          <template>
            <h1> Embedded Card Person: <@fields.firstName/></h1>

            <style scoped>
              h1 { color: red }
            </style>
          </template>
        }
        static fitted = class Fitted extends Component<typeof this> {
          <template>
            <h1> Fitted Card Person: <@fields.firstName/></h1>

            <style scoped>
              h1 { color: red }
            </style>
          </template>
        }
      }
    `,
    'pet-person.gts': `
      import { contains, linksTo, field, CardDef, Component, StringField } from "@cardstack/base/card-api";
      import { Pet } from "./pet";
      import { bxl, jq } from "@cardstack/bxl";

      export class PetPerson extends CardDef {
        @field firstName = contains(StringField);
        @field pet = linksTo(() => Pet, { searchable: true });
        @field nickName = contains(StringField, {
          computeVia: bxl(jq\`if js_truthy(.pet.firstName) then js_add(.pet.firstName; "'s buddy") else "buddy" end\`),
        });
      }
    `,
    'pet.gts': `
      import { contains, field, CardDef } from "@cardstack/base/card-api";
      import StringField from "@cardstack/base/string";

      export class Pet extends CardDef {
        @field firstName = contains(StringField);
      }
    `,
    'fancy-person.gts': `
      import { contains, field, Component } from "@cardstack/base/card-api";
      import StringField from "@cardstack/base/string";
      import { Person } from "./person";

      export class FancyPerson extends Person {
        @field favoriteColor = contains(StringField);

        static embedded = class Embedded extends Component<typeof this> {
          <template>
            <h1> Embedded Card Fancy Person: <@fields.firstName/></h1>

            <style scoped>
              h1 { color: pink }
            </style>
          </template>
        }
      }
    `,
    'post.gts': `
      import { contains, field, linksTo, CardDef, Component } from "@cardstack/base/card-api";
      import StringField from "@cardstack/base/string";
      import { Person } from "./person";

      export class Post extends CardDef {
        static displayName = 'Post';
        @field author = linksTo(Person, { searchable: true });
        @field message = contains(StringField);
        static isolated = class Isolated extends Component<typeof this> {
          <template>
            <h1><@fields.message/></h1>
            <h2><@fields.author/></h2>
          </template>
        }
      }
    `,
    'boom.gts': `
      import { contains, field, CardDef, Component } from "@cardstack/base/card-api";
      import StringField from "@cardstack/base/string";

      export class Boom extends CardDef {
        @field firstName = contains(StringField);
        static isolated = class Isolated extends Component<typeof this> {
          <template>
            <h1><@fields.firstName/>{{this.boom}}</h1>
          </template>
          get boom() {
            throw new Error('intentional error');
          }
        }
      }
    `,
    'boom2.gts': `
      import { contains, field, CardDef, Component } from "@cardstack/base/card-api";
      import StringField from "@cardstack/base/string";

      export class Boom extends CardDef {
        @field firstName = contains(StringField);
        boom = () => {};
        static isolated = class Isolated extends Component<typeof this> {
          <template>
            {{! From CS-7216 we are using a modifier in a strict mode template that is not imported }}
            <h1 {{did-insert this.boom}}><@fields.firstName/></h1>
          </template>
        }
      }
    `,
    'atom-boom.gts': `
      import { contains, field, CardDef, Component } from "@cardstack/base/card-api";
      import StringField from "@cardstack/base/string";

      export class Boom extends CardDef {
        @field firstName = contains(StringField);
        static atom = class Atom extends Component<typeof this> {
          <template>
            <h1><@fields.firstName/>{{this.boom}}</h1>
          </template>
          get boom() {
            throw new Error('intentional error');
          }
        }
      }
    `,
    'embedded-boom.gts': `
      import { contains, field, CardDef, Component } from "@cardstack/base/card-api";
      import StringField from "@cardstack/base/string";

      export class Boom extends CardDef {
        @field firstName = contains(StringField);
        static embedded = class Embedded extends Component<typeof this> {
          <template>
            <h1><@fields.firstName/>{{this.boom}}</h1>
          </template>
          get boom() {
            throw new Error('intentional error');
          }
        }
      }
    `,
    'fitted-boom.gts': `
      import { contains, field, CardDef, Component } from "@cardstack/base/card-api";
      import StringField from "@cardstack/base/string";

      export class Boom extends CardDef {
        @field firstName = contains(StringField);
        static fitted = class Fitted extends Component<typeof this> {
          <template>
            <h1><@fields.firstName/>{{this.boom}}</h1>
          </template>
          get boom() {
            throw new Error('intentional error');
          }
        }
      }
    `,
    'mango.json': {
      data: {
        attributes: {
          firstName: 'Mango',
        },
        meta: {
          adoptsFrom: {
            module: rri('./person'),
            name: 'Person',
          },
        },
      },
    },
    'vangogh.json': {
      data: {
        attributes: {
          firstName: 'Van Gogh',
          hourlyRate: 50,
        },
        meta: {
          adoptsFrom: {
            module: rri('./person'),
            name: 'Person',
          },
        },
      },
    },
    'hassan.json': {
      data: {
        attributes: {
          firstName: 'Hassan',
        },
        relationships: {
          pet: { links: { self: './ringo' } },
        },
        meta: {
          adoptsFrom: {
            module: rri('./pet-person'),
            name: 'PetPerson',
          },
        },
      },
    },
    'ringo.json': {
      data: {
        attributes: {
          firstName: 'Ringo',
        },
        meta: {
          adoptsFrom: {
            module: rri('./pet'),
            name: 'Pet',
          },
        },
      },
    },
    'post-1.json': {
      data: {
        attributes: {
          message: 'Who wants to fetch?!',
        },
        relationships: {
          author: {
            links: {
              self: './vangogh',
            },
          },
        },
        meta: {
          adoptsFrom: {
            module: rri('./post'),
            name: 'Post',
          },
        },
      },
    },
    'bad-link.json': {
      data: {
        attributes: {
          message: 'I have a bad link',
        },
        relationships: {
          author: {
            links: {
              self: 'http://localhost:9000/this-is-a-link-to-nowhere',
            },
          },
        },
        meta: {
          adoptsFrom: {
            module: rri('./post'),
            name: 'Post',
          },
        },
      },
    },
    'boom.json': {
      data: {
        attributes: {
          firstName: 'Boom!',
        },
        meta: {
          adoptsFrom: {
            module: rri('./boom'),
            name: 'Boom',
          },
        },
      },
    },
    'boom2.json': {
      data: {
        attributes: {
          firstName: 'Boom!',
        },
        meta: {
          adoptsFrom: {
            module: rri('./boom2'),
            name: 'Boom',
          },
        },
      },
    },
    'atom-boom.json': {
      data: {
        attributes: {
          firstName: 'Boom!',
        },
        meta: {
          adoptsFrom: {
            module: rri('./atom-boom'),
            name: 'Boom',
          },
        },
      },
    },
    'embedded-boom.json': {
      data: {
        attributes: {
          firstName: 'Boom!',
        },
        meta: {
          adoptsFrom: {
            module: rri('./embedded-boom'),
            name: 'Boom',
          },
        },
      },
    },
    'fitted-boom.json': {
      data: {
        attributes: {
          firstName: 'Boom!',
        },
        meta: {
          adoptsFrom: {
            module: rri('./fitted-boom'),
            name: 'Boom',
          },
        },
      },
    },
    'empty.json': {
      data: {
        attributes: {},
        meta: {
          adoptsFrom: {
            module: rri('@cardstack/base/card-api'),
            name: 'CardDef',
          },
        },
      },
    },
    'address.gts': `
      import { contains, field, FieldDef } from "@cardstack/base/card-api";
      import StringField from "@cardstack/base/string";

      export class Address extends FieldDef {
        @field street = contains(StringField);
        @field city = contains(StringField);
      }
    `,
    'order-page.gts': `
      import { contains, field, CardDef } from "@cardstack/base/card-api";
      import { Address } from "./address";

      export class OrderPage extends CardDef {
        @field shippingAddress = contains(Address);
      }
    `,
    'fieldof-address.json': {
      data: {
        attributes: {
          street: '123 Main St',
          city: 'Anytown',
        },
        meta: {
          adoptsFrom: {
            type: 'fieldOf',
            field: 'shippingAddress',
            card: {
              module: rri('./order-page'),
              name: 'OrderPage',
            },
          },
        },
      },
    },
    'filedef-mismatch.gts': `
      import {
        FileDef as BaseFileDef,
        FileContentMismatchError,
      } from "@cardstack/base/file-api";

      export class FileDef extends BaseFileDef {
        static async extractAttributes() {
          throw new FileContentMismatchError('content mismatch');
        }
      }
    `,
    'random-file.txt': 'hello',
    'random-file.mismatch': 'mismatch content',
    'random-image.png': 'i am an image',
    '🎉hello.txt': 'emoji filename content',
    '.DS_Store':
      'In  macOS, .DS_Store is a file that stores custom attributes of its containing folder',
  };
}

module(basename(import.meta.filename), function () {
  module('indexing (read only)', function (hooks) {
    let realm: Realm;

    async function getInstance(
      realm: Realm,
      url: URL,
    ): Promise<IndexedInstance | undefined> {
      let maybeInstance = await realm.realmIndexQueryEngine.instance(url);
      if (maybeInstance?.type === 'instance-error') {
        return undefined;
      }
      return maybeInstance as IndexedInstance | undefined;
    }

    setupPermissionedRealmCached(hooks, {
      mode: 'before',
      realmURL: testRealm,
      permissions: {
        '*': ['read'],
      },
      fileSystem: makeTestRealmFileSystem(),
      onRealmSetup({ dbAdapter, testRealm }) {
        testDbAdapter = dbAdapter;
        realm = testRealm;
      },
    });

    // The tests below share one realm, and several read the same file rows.
    // When one fails, name the file rows a file read cannot see, so the log
    // says whether a row was tombstoned or errored, and in which channel.
    hooks.afterEach(async function () {
      let current = QUnit.config.current as
        | { assertions?: { result: boolean }[]; testName?: string }
        | undefined;
      if (current?.assertions?.some((a) => !a.result)) {
        await logUnreadableFileRows(
          testDbAdapter,
          testRealm.href,
          `read-only failure: ${current.testName}`,
        );
      }
    });

    // Guards the contract that a brand-new realm (empty boxel_index state)
    // always full-indexes on first boot — independent of
    // REALM_SERVER_FULL_INDEX_ON_STARTUP. `createRealm` (the test helper)
    // never passes `fullIndexOnStartup`, so the realm here has it set to
    // false; the from-scratch job below is produced by the `isNewIndex`
    // branch in Realm.start(), not by the env-var-driven branch.
    test('newly-created realm full-indexes on first boot', async function (assert) {
      let jobs = await testDbAdapter.execute('select * from jobs order by id');
      assert.strictEqual(
        jobs.length,
        2,
        'the boot produced an index job and its spawned prerender_html job',
      );
      let [indexJob, prerenderJob] = jobs;
      assert.strictEqual(
        indexJob.job_type,
        'from-scratch-index',
        'the first job is a from scratch index job',
      );
      assert.strictEqual(
        indexJob.concurrency_group,
        `indexing:${testRealm}`,
        'the job is an index of the test realm',
      );
      assert.strictEqual(
        indexJob.status,
        'resolved',
        'the job completed successfully',
      );
      assert.ok(indexJob.finished_at, 'the job was marked with a finish time');

      // The between-visit phase decomposition rides on the job result so the
      // ~one-in-four of the wall the job spends outside the per-row server
      // render is queryable per job (`jobs.result.phaseTimings`).
      let indexResult = indexJob.result as {
        phaseTimings?: Record<string, unknown>;
      } | null;
      let phaseTimings = indexResult?.phaseTimings;
      assert.ok(
        phaseTimings,
        `the from-scratch index job result carries a phaseTimings breakdown, got: ${JSON.stringify(
          indexResult,
        )}`,
      );
      // The module pre-warm sweep runs on the from-scratch-spawned
      // prerender_html job, not the index job, so `preWarmMs` is absent here
      // and asserted on the prerender job's result below.
      for (let phase of [
        'totalMs',
        'setupMs',
        'mtimesMs',
        'discoverMs',
        'orderMs',
        'visitLoopMs',
        'writeMs',
        'swapMs',
      ]) {
        assert.strictEqual(
          typeof phaseTimings?.[phase],
          'number',
          `phaseTimings.${phase} is measured on the from-scratch job result, got: ${JSON.stringify(
            phaseTimings?.[phase],
          )}`,
        );
      }
      assert.strictEqual(
        (phaseTimings as Record<string, unknown>)?.preWarmMs,
        undefined,
        'the index job does not record preWarmMs — the sweep runs on the prerender job',
      );
      // The realm's full-reindex time: from the job's enqueue to its commit.
      // The visits all run before the commit, and the commit lands before the
      // job finishes, so it falls between the two.
      let enqueueToCommitMs = phaseTimings?.enqueueToCommitMs as number;
      let indexJobWallMs =
        new Date(indexJob.finished_at as string).getTime() -
        new Date(indexJob.created_at as string).getTime();
      assert.true(
        enqueueToCommitMs >= (phaseTimings?.visitLoopMs as number),
        `enqueueToCommitMs (${enqueueToCommitMs}) covers the visit loop (${phaseTimings?.visitLoopMs})`,
      );
      assert.true(
        enqueueToCommitMs <= indexJobWallMs + 50,
        `enqueueToCommitMs (${enqueueToCommitMs}) ends before the job finished (${indexJobWallMs} ms after its enqueue)`,
      );

      assert.strictEqual(
        prerenderJob.job_type,
        'prerender_html',
        'the index pass spawned an HTML prerender job',
      );
      assert.strictEqual(
        prerenderJob.concurrency_group,
        `prerender-html:${testRealm}`,
        "a from-scratch pass's HTML runs in the exclusive lane of the realm's prerender-html family",
      );
      assert.strictEqual(
        prerenderJob.status,
        'resolved',
        'the prerender_html job completed successfully',
      );
      let prerenderArgs = prerenderJob.args as {
        spawningIndexPasses: { jobId: number; passId: string }[];
        generation: number;
        spawningJobId: number | null;
        changes: { url: string; operation: string }[];
      };
      assert.deepEqual(
        prerenderArgs.spawningIndexPasses.map((pass) => pass.jobId),
        [indexJob.id],
        'the job waits on the pass of the index job that spawned it',
      );
      let ledger = (await testDbAdapter.execute(
        `SELECT job_id FROM realm_index_commits WHERE pass_id = $1`,
        { bind: [prerenderArgs.spawningIndexPasses[0].passId] },
      )) as { job_id: number }[];
      assert.deepEqual(
        ledger.map((row) => Number(row.job_id)),
        [indexJob.id],
        'identified by the pass id that pass committed under',
      );
      assert.strictEqual(
        prerenderArgs.generation,
        1,
        'and carries the generation that pass anticipated, for older workers',
      );
      assert.strictEqual(
        prerenderArgs.spawningJobId,
        indexJob.id,
        'the job is correlated back to the index pass that spawned it',
      );
      assert.true(
        prerenderArgs.changes.every((change) => change.operation === 'update'),
        'the job carries the invalidation set as update operations',
      );
      assert.true(
        prerenderArgs.changes.some(
          (change) => change.url === `${testRealm}mango.json`,
        ),
        'the invalidation set covers the realm content',
      );
      assert.true(
        (prerenderJob.args as { preWarm?: boolean }).preWarm,
        'a from-scratch-spawned prerender job carries the pre-warm bit',
      );

      // The module pre-warm sweep's wall-clock is attributed to the job that
      // pays it: the prerender job records `preWarmMs`, the index job does not.
      let prerenderResult = prerenderJob.result as {
        spawningIndexJobIds?: unknown;
        phaseTimings?: { preWarmMs?: unknown; spawnGateMs?: unknown } | null;
      } | null;
      assert.strictEqual(
        typeof prerenderResult?.phaseTimings?.preWarmMs,
        'number',
        `the prerender job result records the pre-warm wall-clock, got: ${JSON.stringify(
          prerenderResult,
        )}`,
      );
      // And the wait for its spawning pass's commit, together with which
      // passes it waited on, so a slow render can be split into waiting and
      // rendering from the job row alone.
      assert.strictEqual(
        typeof prerenderResult?.phaseTimings?.spawnGateMs,
        'number',
        'the prerender job result records the spawning-pass wait',
      );
      assert.deepEqual(
        prerenderResult?.spawningIndexJobIds,
        [indexJob.id],
        'the prerender job result names the index passes it waited on',
      );
      // The HTML channel's lag behind the index: from the spawning pass's
      // commit to this job's commit of its rows. Every HTML visit runs after
      // that commit and before this one, one at a time, so the lag covers
      // their server render times; and it ends before the job finished. A
      // card's instance and file rows share their visit's diagnostics, so the
      // renders are summed over the file rows, one per visit.
      let indexCommitToHtmlMs = (
        prerenderResult?.phaseTimings as Record<string, unknown> | null
      )?.indexCommitToHtmlMs as number;
      let [{ committed_at: indexCommittedAt }] = (await testDbAdapter.execute(
        `SELECT committed_at FROM realm_index_commits WHERE pass_id = $1`,
        { bind: [prerenderArgs.spawningIndexPasses[0].passId] },
      )) as { committed_at: string | number }[];
      // `finished_at` holds no time zone, so its epoch is read in SQL rather
      // than parsed in the test's own time zone.
      let [{ finished_ms: prerenderFinishedMs }] = (await testDbAdapter.execute(
        `SELECT (extract(epoch FROM finished_at AT TIME ZONE current_setting('TimeZone')) * 1000)::bigint AS finished_ms
           FROM jobs WHERE id = $1`,
        { bind: [prerenderJob.id] },
      )) as { finished_ms: string | number }[];
      let [{ render_ms: htmlRenderMs }] = (await testDbAdapter.execute(
        `SELECT coalesce(sum((diagnostics->>'totalElapsedMs')::numeric), 0) AS render_ms
           FROM prerendered_html WHERE realm_url = $1 AND type = 'file'`,
        { bind: [realm.url] },
      )) as { render_ms: string | number }[];
      assert.true(
        indexCommitToHtmlMs >= Number(htmlRenderMs),
        `indexCommitToHtmlMs (${indexCommitToHtmlMs}) covers the HTML visits rendered after the commit (${htmlRenderMs} ms)`,
      );
      assert.true(
        indexCommitToHtmlMs <=
          Number(prerenderFinishedMs) - Number(indexCommittedAt) + 50,
        `indexCommitToHtmlMs (${indexCommitToHtmlMs}) ends before the prerender job finished`,
      );
    });

    test('can store card pre-rendered html in the index', async function (assert) {
      let entry = await realm.realmIndexQueryEngine.instance(
        new URL(`${testRealm}mango`),
      );
      if (entry?.type === 'instance') {
        assert.strictEqual(
          trimCardContainer(stripScopedCSSAttributes(entry!.isolatedHtml!)),
          cleanWhiteSpace(`<h1> Mango $</h1>`),
          'pre-rendered isolated format html is correct',
        );
        assert.strictEqual(
          trimCardContainer(
            stripScopedCSSAttributes(
              entry!.embeddedHtml![`${testRealm}person/Person`],
            ),
          ),
          cleanWhiteSpace(`<h1> Embedded Card Person: Mango </h1>`),
          'pre-rendered embedded format html is correct',
        );

        let cleanedHead = cleanWhiteSpace(entry.headHtml!);
        assert.ok(entry.headHtml, 'pre-rendered head format html is present');
        assert.ok(
          cleanedHead.includes('<title data-test-card-head-title>'),
          `head html includes cardTitle: ${cleanedHead}`,
        );

        assert.strictEqual(
          trimCardContainer(
            stripScopedCSSAttributes(
              entry!.fittedHtml![`${testRealm}person/Person`],
            ),
          ),
          cleanWhiteSpace(`<h1> Fitted Card Person: Mango </h1>`),
          'pre-rendered fitted format html is correct',
        );
      } else {
        assert.ok(false, 'expected index entry not to be an error');
      }
    });

    // A card whose format template throws is indexed, and only its render
    // fails: its data read serves the card and reports the render's error,
    // and the full error document — with the deps error repair fans out
    // over — is stored on its prerendered_html row.
    async function assertRenderFailed(
      assert: Assert,
      name: string,
      message: RegExp,
    ) {
      let entry = await realm.realmIndexQueryEngine.cardDocument(
        new URL(`${testRealm}${name}`),
      );
      if (entry?.type === 'doc') {
        assert.ok(
          message.test(entry.renderError?.message ?? ''),
          `the data read reports the render error: ${entry.renderError?.message}`,
        );
      } else {
        assert.ok(
          false,
          `expected ${name} to read as its data, but it read as an error: ${entry?.error.errorDetail.message}`,
        );
      }
      let [row] = (await testDbAdapter.execute(
        `SELECT error_doc FROM prerendered_html WHERE url = $1 AND type = 'instance'`,
        {
          bind: [`${testRealm}${name}.json`],
          coerceTypes: { error_doc: 'JSON' },
        },
      )) as { error_doc: { deps?: string[] } | null }[];
      assert.ok(
        row?.error_doc?.deps?.includes(`${testRealm}${name}`),
        `the stored render error's deps include ${name}`,
      );
    }

    test('can store error doc in the index when atom view throws error', async function (assert) {
      await assertRenderFailed(assert, 'atom-boom', /^intentional error$/);
    });

    test('can store error doc in the index when embedded view throws error', async function (assert) {
      await assertRenderFailed(assert, 'embedded-boom', /^intentional error$/);
    });

    test('can store error doc in the index when fitted view throws error', async function (assert) {
      await assertRenderFailed(assert, 'fitted-boom', /^intentional error$/);
    });

    test('rendering a card that has a template error does not affect indexing other instances', async function (assert) {
      await assertRenderFailed(assert, 'boom', /^intentional error$/);
      {
        // A template that does not compile fails the card's index visit too,
        // so it reads as an index error rather than as a render error.
        let entry = await realm.realmIndexQueryEngine.cardDocument(
          new URL(`${testRealm}boom2`),
        );
        if (entry?.type === 'error') {
          assert.ok(
            /Attempted to resolve a modifier in a strict mode template, but that value was not in scope: did-insert/.test(
              entry.error.errorDetail.message,
            ),
            'error text is about did-insert not being in scope',
          );
          assert.ok(
            entry.error.errorDetail.deps?.includes(`${testRealm}boom2`),
            'error deps include boom2',
          );
        } else {
          assert.ok(false, 'expected search entry to be an error document');
        }
      }
      {
        let entry = await realm.realmIndexQueryEngine.cardDocument(
          new URL(`${testRealm}vangogh`),
        );
        if (entry?.type === 'doc') {
          assert.deepEqual(entry.doc.data.attributes?.firstName, 'Van Gogh');
          let item = await realm.realmIndexQueryEngine.instance(
            new URL(`${testRealm}vangogh`),
          );
          if (item?.type === 'instance') {
            assert.strictEqual(
              trimCardContainer(stripScopedCSSAttributes(item.isolatedHtml!)),
              cleanWhiteSpace(`<h1> Van Gogh $50</h1>`),
            );
            assert.strictEqual(
              trimCardContainer(
                stripScopedCSSAttributes(
                  item.embeddedHtml![`${testRealm}person/Person`]!,
                ),
              ),
              cleanWhiteSpace(`<h1> Embedded Card Person: Van Gogh </h1>`),
            );
            assert.strictEqual(
              trimCardContainer(
                stripScopedCSSAttributes(
                  item.fittedHtml![`${testRealm}person/Person`]!,
                ),
              ),
              cleanWhiteSpace(`<h1> Fitted Card Person: Van Gogh </h1>`),
            );
          } else {
            assert.ok(false, 'expected index entry not to be an error');
          }
        } else {
          assert.ok(
            false,
            `expected search entry to be a document but was: ${entry?.error.errorDetail.message}`,
          );
        }
      }
    });

    test('a card whose linksTo target fails to load indexes successfully with the broken target captured in deps', async function (assert) {
      let entry = await realm.realmIndexQueryEngine.instance(
        new URL(`${testRealm}bad-link`),
      );
      assert.strictEqual(
        entry?.type,
        'instance',
        'card with an unreachable linksTo target indexes as a clean instance — the broken slot renders the placeholder, the entry itself is not in error',
      );
      let deps = (entry?.deps ?? []).map((d) =>
        d.endsWith('.json') ? d.slice(0, -5) : d,
      );
      assert.ok(deps.includes(`${testRealm}post`), 'deps include post module');
      assert.ok(
        deps.includes(`http://localhost:9000/this-is-a-link-to-nowhere`),
        'deps include the unreachable link target so invalidation can reach this card if it becomes reachable',
      );

      // The broken slot is also recorded as searchable metadata on the
      // (successful) index row: the render.meta scan runs getBrokenLinks
      // after the store settles and the finding rides the diagnostics
      // channel into `boxel_index.diagnostics.brokenLinks`. This is
      // the direct, indexed signal that lets a consumer enumerate
      // cards-with-broken-links without parsing HTML or re-running the scan.
      let [diagRow] = (await testDbAdapter.execute(
        `SELECT diagnostics FROM boxel_index WHERE realm_url = $1 AND url = $2 AND type = 'instance'`,
        { bind: [realm.url, `${testRealm}bad-link.json`] },
      )) as { diagnostics: { brokenLinks?: unknown } | null }[];
      let brokenLinks = diagRow?.diagnostics?.brokenLinks as
        | { fieldName: string; reference: string; kind: string }[]
        | undefined;
      assert.strictEqual(
        brokenLinks?.length,
        1,
        `diagnostics.brokenLinks records the single broken slot, got: ${JSON.stringify(
          brokenLinks,
        )}`,
      );
      assert.strictEqual(
        brokenLinks?.[0]?.fieldName,
        'author',
        'broken-link finding names the linksTo field',
      );
      assert.strictEqual(
        brokenLinks?.[0]?.reference,
        'http://localhost:9000/this-is-a-link-to-nowhere',
        'broken-link finding carries the unreachable reference',
      );
      // An unreachable external host fails as a generic fetch error rather
      // than a 404; either is a valid terminal broken-link kind.
      assert.ok(
        ['error', 'not-found'].includes(brokenLinks?.[0]?.kind ?? ''),
        `broken-link finding carries a terminal kind, got: ${brokenLinks?.[0]?.kind}`,
      );

      // The search-doc settle aggregates ride the same channel onto the
      // persisted row: render.meta stamps them on every card visit.
      let diagnostics = diagRow?.diagnostics as
        | { searchDocSettleMs?: unknown; searchDocSettlePasses?: unknown }
        | null
        | undefined;
      assert.strictEqual(
        typeof diagnostics?.searchDocSettleMs,
        'number',
        `diagnostics.searchDocSettleMs persists on boxel_index, got: ${JSON.stringify(diagnostics?.searchDocSettleMs)}`,
      );
      assert.strictEqual(
        typeof diagnostics?.searchDocSettlePasses,
        'number',
        `diagnostics.searchDocSettlePasses persists on boxel_index, got: ${JSON.stringify(diagnostics?.searchDocSettlePasses)}`,
      );

      // The per-visit client overhead (file read, render round-trip transport,
      // post-render bookkeeping) rides the same channel — the part of the index
      // job's between-render wall attributable to this row.
      let clientMs = (
        diagRow?.diagnostics as {
          indexVisitClientMs?: {
            read?: unknown;
            renderRpc?: unknown;
            bookkeeping?: unknown;
          };
        } | null
      )?.indexVisitClientMs;
      for (let bucket of ['read', 'renderRpc', 'bookkeeping'] as const) {
        assert.strictEqual(
          typeof clientMs?.[bucket],
          'number',
          `diagnostics.indexVisitClientMs.${bucket} persists on boxel_index, got: ${JSON.stringify(clientMs?.[bucket])}`,
        );
      }
      // The browser indexer's per-card cost: the index visit's whole round
      // trip as the pass waited on it, so it holds the server's own time for
      // the visit; and on this split pipeline the index visit is the only
      // visit, so it is the server's time plus the transport at most.
      let indexVisit = (
        diagRow?.diagnostics as {
          indexVisitClientMs?: { indexVisit?: number };
        } | null
      )?.indexVisitClientMs?.indexVisit as number;
      let serverMs = (diagRow?.diagnostics as { totalElapsedMs?: number })
        ?.totalElapsedMs as number;
      let renderRpc = clientMs?.renderRpc as number;
      assert.true(
        indexVisit > 0,
        `indexVisitClientMs.indexVisit is measured, got: ${indexVisit}`,
      );
      assert.true(
        indexVisit >= serverMs,
        `indexVisitClientMs.indexVisit (${indexVisit}) holds the server's time for the visit (${serverMs})`,
      );
      assert.true(
        indexVisit <= serverMs + renderRpc,
        `indexVisitClientMs.indexVisit (${indexVisit}) is the server render (${serverMs}) plus transport (${renderRpc}) at most`,
      );
      // The visit's start, which the row's own write time can't give.
      let { visitStartedAt, indexedAt } = diagRow!.diagnostics as {
        visitStartedAt: number;
        indexedAt: number;
      };
      assert.true(
        visitStartedAt + indexVisit <= indexedAt,
        `the visit started (${visitStartedAt}) at least its own time (${indexVisit}) before the row was written (${indexedAt})`,
      );

      // The model build's four stages ride the same channel. They are the
      // dominant part of a card-instance visit's `indexRoutesMs.card.meta`
      // bucket — the parent `render` route's model() runs inside the
      // transition the runner times — so without them that bucket has no
      // breakdown at all.
      let buildModelMs = (
        diagRow?.diagnostics as {
          buildModelMs?: {
            fetchSource?: unknown;
            deriveType?: unknown;
            hydrate?: unknown;
            storeSettle?: unknown;
          };
        } | null
      )?.buildModelMs;
      for (let stage of [
        'fetchSource',
        'deriveType',
        'hydrate',
        'storeSettle',
      ] as const) {
        assert.strictEqual(
          typeof buildModelMs?.[stage],
          'number',
          `diagnostics.buildModelMs.${stage} persists on boxel_index, got: ${JSON.stringify(buildModelMs?.[stage])}`,
        );
      }

      // The meta route's own waits, which sit inside the same route bucket
      // as the model build and are not part of it.
      for (let phase of [
        'cardApiLoadMs',
        'readySettleMs',
        'searchableLoadMs',
      ] as const) {
        let ms = (diagRow?.diagnostics as Record<string, unknown> | null)?.[
          phase
        ];
        assert.strictEqual(
          typeof ms,
          'number',
          `diagnostics.${phase} persists on boxel_index, got: ${JSON.stringify(ms)}`,
        );
      }

      // The uncapped module-evaluation totals, which a reader needs in order
      // to tell an empty `moduleEvaluationsMs` apart from a warm graph.
      for (let field of [
        'moduleEvaluationCount',
        'moduleEvaluationTotalMs',
      ] as const) {
        let value = (diagRow?.diagnostics as Record<string, unknown> | null)?.[
          field
        ];
        assert.strictEqual(
          typeof value,
          'number',
          `diagnostics.${field} persists on boxel_index, got: ${JSON.stringify(value)}`,
        );
      }

      // The residual: what the visit's wall-clock has left after every
      // recorded step bucket. Emitted as a field so a reader accounting for
      // a visit sees a complete set rather than doing the subtraction.
      assert.strictEqual(
        typeof (diagRow?.diagnostics as { unattributedMs?: unknown } | null)
          ?.unattributedMs,
        'number',
        `diagnostics.unattributedMs persists on boxel_index, got: ${JSON.stringify(
          (diagRow?.diagnostics as { unattributedMs?: unknown } | null)
            ?.unattributedMs,
        )}`,
      );
    });

    test("an index visit's meta step and file read carry measured sub-step spans", async function (assert) {
      let [diagRow] = (await testDbAdapter.execute(
        `SELECT diagnostics FROM boxel_index WHERE realm_url = $1 AND url = $2 AND type = 'instance'`,
        { bind: [realm.url, `${testRealm}bad-link.json`] },
      )) as { diagnostics: Record<string, any> | null }[];
      let diagnostics = diagRow?.diagnostics ?? {};
      // Each span is rounded to a whole millisecond on its own, so a sum of
      // n spans can drift up to n/2 ms past the total measured around them.
      let roundingSlack = (spans: number) => Math.ceil(spans / 2);
      let sum = (values: unknown[]) =>
        values.reduce<number>(
          (total, v) => total + (typeof v === 'number' ? v : 0),
          0,
        );

      // The runner's sub-steps of the `render.meta` step: each is measured
      // around its own span, so together they fit inside the step's bucket.
      let metaStepMs = diagnostics.metaStepMs ?? {};
      for (let step of [
        'transition',
        'transition2',
        'routeWait',
        'settle',
        'captureWait',
        'captureRead',
        'parse',
      ]) {
        assert.strictEqual(
          typeof metaStepMs[step],
          'number',
          `diagnostics.metaStepMs.${step} persists on boxel_index, got: ${JSON.stringify(metaStepMs[step])}`,
        );
      }
      let metaBucket = diagnostics.indexRoutesMs?.card?.meta;
      assert.strictEqual(typeof metaBucket, 'number', 'the meta bucket exists');
      let stepSpans = Object.values(metaStepMs);
      assert.ok(
        sum(stepSpans) <= metaBucket + roundingSlack(stepSpans.length),
        `the meta step's sub-steps (${JSON.stringify(metaStepMs)}) fit inside its bucket (${metaBucket})`,
      );
      assert.ok(
        diagnostics.metaPayloadBytes > 0,
        `diagnostics.metaPayloadBytes measures the captured payload, got: ${JSON.stringify(diagnostics.metaPayloadBytes)}`,
      );
      for (let field of ['passes', 'storeLoadMs', 'frameWaitMs', 'totalMs']) {
        assert.strictEqual(
          typeof diagnostics.metaSettle?.[field],
          'number',
          `diagnostics.metaSettle.${field} carries the page's settle report, got: ${JSON.stringify(diagnostics.metaSettle)}`,
        );
      }

      // The meta route's own phases fit inside its model hook's wall-clock.
      for (let field of [
        'metaModelMs',
        'routerToModelMs',
        'depsUnionMs',
        'depsUnresolveMs',
        'depsCount',
        'typesMs',
        'brokenLinksMs',
      ]) {
        assert.strictEqual(
          typeof diagnostics[field],
          'number',
          `diagnostics.${field} persists on boxel_index, got: ${JSON.stringify(diagnostics[field])}`,
        );
      }
      let hookPhases = [
        diagnostics.cardApiLoadMs,
        diagnostics.readySettleMs,
        diagnostics.searchableLoadMs,
        diagnostics.searchDocMs,
        diagnostics.searchDocSettleMs,
        diagnostics.depsUnionMs,
        diagnostics.serializeMs,
        diagnostics.typesMs,
        diagnostics.brokenLinksMs,
        diagnostics.depsUnresolveMs,
        diagnostics.fileExtractMs,
      ];
      assert.ok(
        sum(hookPhases) <=
          diagnostics.metaModelMs + roundingSlack(hookPhases.length),
        `the meta hook's phases (${sum(hookPhases)}) fit inside metaModelMs (${diagnostics.metaModelMs})`,
      );
      // The router's share and the hook both run between the step's first
      // transition request and the route wait ending.
      assert.ok(
        diagnostics.routerToModelMs + diagnostics.metaModelMs <=
          metaStepMs.transition +
            metaStepMs.transition2 +
            metaStepMs.routeWait +
            roundingSlack(5),
        `the router (${diagnostics.routerToModelMs}) and the meta hook (${diagnostics.metaModelMs}) run inside the transitions and route wait (${JSON.stringify(metaStepMs)})`,
      );
      assert.ok(
        diagnostics.depsCount > 0,
        'depsCount counts the dependency list',
      );

      // The indexer's file read, split into its serial spans.
      let read = diagnostics.indexVisitClientMs?.read;
      let readSteps = diagnostics.indexVisitReadMs ?? {};
      for (let step of [
        'fileRead',
        'fetchHeaders',
        'fetchBody',
        'fetchMetadata',
        'fetches',
        'createdAt',
        'parse',
        'contentMeta',
        'prep',
        'readStage',
        'readAhead',
        'readWait',
      ]) {
        assert.strictEqual(
          typeof readSteps[step],
          'number',
          `diagnostics.indexVisitReadMs.${step} persists on boxel_index, got: ${JSON.stringify(readSteps[step])}`,
        );
      }
      assert.strictEqual(
        readSteps.reread,
        undefined,
        'a file served on the first read has no re-read span',
      );
      assert.ok(readSteps.fetches >= 1, 'the read made at least one request');
      assert.ok(
        readSteps.fetchHeaders +
          readSteps.fetchBody +
          readSteps.fetchMetadata <=
          readSteps.fileRead,
        `the read's HTTP spans (${JSON.stringify(readSteps)}) fit inside fileRead`,
      );
      // The read runs ahead of the visit, so its spans reconcile against the
      // read's own wall, and the visit's critical-path `read` against the
      // wait on that read plus building the render options.
      let serialReadSpans = [
        readSteps.fileRead,
        readSteps.reread,
        readSteps.createdAt,
        readSteps.parse,
        readSteps.contentMeta,
      ];
      assert.ok(
        sum(serialReadSpans) <= readSteps.readStage,
        `the read's serial spans (${JSON.stringify(readSteps)}) fit inside readStage`,
      );
      assert.ok(
        readSteps.readWait + readSteps.prep <= read,
        `the wait on the read and the prep (${JSON.stringify(readSteps)}) fit inside indexVisitClientMs.read (${read})`,
      );
    });

    // Note this particular test should only be a server test as the nature of
    // the TestAdapter in the host tests will trigger the linked card to be
    // already loaded when in fact in the real world it is not.
    test('it can index a card with a contains computed that consumes a linksTo field', async function (assert) {
      const hassanId = `${testRealm}hassan`;
      let queryEngine = realm.realmIndexQueryEngine;
      let hassan = await queryEngine.cardDocument(new URL(hassanId));
      if (hassan?.type === 'doc') {
        assert.deepEqual(
          hassan.doc.data.attributes,
          {
            cardTitle: 'Untitled Card',
            nickName: "Ringo's buddy",
            firstName: 'Hassan',
            cardDescription: null,
            cardThumbnailURL: null,
            cardInfo,
          },
          'doc attributes are correct',
        );
        assert.deepEqual(
          hassan.doc.data.relationships,
          {
            // Only `pet` appears: it is the relationship this card actually
            // has (a set target). The base-card `cardInfo.theme` /
            // `cardInfo.cardThumbnail` links are never authored here, so they
            // drop from the pristine doc — this filtering is data-driven, not
            // searchable-driven (they still appear in the search doc, which
            // enumerates every declared field).
            pet: {
              links: {
                self: './ringo',
              },
            },
          },
          'doc relationships are correct',
        );
      } else {
        assert.ok(
          false,
          `search entry was an error: ${hassan?.error.errorDetail.message}`,
        );
      }

      let hassanEntry = await getInstance(realm, new URL(`${testRealm}hassan`));
      if (hassanEntry) {
        // The searchable-driven generator is authoritative: every relationship
        // is present (an unset link is `null`, a set one expands per its
        // `searchable` annotation), and every card carries its base-card fields
        // (`cardTheme`, `cardInfo.cardThumbnail`). The expected doc is the exact
        // generator output; `diffDoc(..., false)` reports any deviation.
        assert.deepEqual(
          diffDoc(
            {
              id: hassanId,
              pet: {
                id: `${testRealm}ringo`,
                cardTitle: 'Untitled Card',
                firstName: 'Ringo',
                cardTheme: null,
                cardInfo: {
                  cardThumbnail: null,
                  theme: null,
                },
              },
              nickName: "Ringo's buddy",
              _cardType: 'PetPerson',
              firstName: 'Hassan',
              cardTitle: 'Untitled Card',
              cardTheme: null,
              cardInfo: {
                cardThumbnail: null,
                theme: null,
              },
            },
            hassanEntry.searchDoc ?? {},
            false,
          ),
          [],
          'searchData is correct',
        );
      } else {
        assert.ok(false, `could not find ${hassanId} in the index`);
      }
    });

    test('it can index a card whose adoptsFrom is a fieldOf CodeRef', async function (assert) {
      const cardId = `${testRealm}fieldof-address`;
      let entry = await getInstance(realm, new URL(cardId));
      if (entry) {
        assert.strictEqual(entry.searchDoc?.street, '123 Main St');
        assert.strictEqual(entry.searchDoc?.city, 'Anytown');
      } else {
        assert.ok(false, `could not find ${cardId} in the index`);
      }
    });

    test('sets resource_created_at for files and instances', async function (assert) {
      let entry = await realm.realmIndexQueryEngine.file(
        new URL(`${testRealm}fancy-person.gts`),
      );

      assert.ok(entry?.resourceCreatedAt, 'resourceCreatedAt is set');

      let instance = (await realm.realmIndexQueryEngine.instance(
        new URL(`${testRealm}mango`),
      )) as { resourceCreatedAt: number };

      assert.ok(instance!.resourceCreatedAt, 'resourceCreatedAt is set');
    });

    // The stylesheets an instance's code imports are dependencies of its HTML,
    // which is served with them, and not of its index row, whose deps exist
    // for invalidation and keep the realm's modules the card is built from.
    test('keeps scoped CSS deps on an instance HTML row and out of its index row', async function (assert) {
      let baseline = await maxPrerenderHtmlJobId(testDbAdapter, realm.url);
      await realm.write(
        'fancy.json',
        JSON.stringify({
          data: {
            attributes: {
              firstName: 'Fancy',
            },
            meta: {
              adoptsFrom: {
                module: rri('./fancy-person'),
                name: 'FancyPerson',
              },
            },
          },
        }),
      );

      await settlePrerenderHtmlJobs(testDbAdapter, realm.url, {
        afterJobId: baseline,
      });

      let fancyURL = new URL(`${testRealm}fancy`);
      let entry = await realm.realmIndexQueryEngine.instance(fancyURL);
      assert.strictEqual(entry?.type, 'instance', 'fancy instance is indexed');
      let indexDeps = entry?.type === 'instance' ? (entry.deps ?? []) : [];
      assert.deepEqual(
        indexDeps.filter((dep) => dep.endsWith('.glimmer-scoped.css')),
        [],
        'the index row has no scoped CSS deps',
      );
      for (let module of [/\/fancy-person(\.gts)?$/, /\/person(\.gts)?$/]) {
        assert.true(
          indexDeps.some((dep) => module.test(dep)),
          `the index row keeps the module ${module} as a dep`,
        );
      }

      let deps = await realm.realmIndexQueryEngine.instanceRenderDeps(fancyURL);

      let assertCssDependency = (
        deps: string[],
        pattern: RegExp,
        fileName: string,
      ) => {
        assert.true(
          !!deps.find((dep) => pattern.test(dep)),
          `css for ${fileName} is in the HTML row's deps`,
        );
      };

      let dependencies = [
        {
          pattern: /fancy-person\.gts.*\.glimmer-scoped\.css$/,
          fileName: 'fancy-person.gts',
        },
        {
          pattern: /\/person\.gts.*\.glimmer-scoped\.css$/,
          fileName: 'person.gts',
        },
        {
          pattern:
            /@cardstack\/base\/default-templates\/embedded\.gts.*\.glimmer-scoped\.css$/,
          fileName: 'default-templates/embedded.gts',
        },
        {
          pattern:
            /@cardstack\/base\/default-templates\/isolated-and-edit\.gts.*\.glimmer-scoped\.css$/,
          fileName: 'default-templates/isolated-and-edit.gts',
        },
        {
          pattern:
            /@cardstack\/base\/default-templates\/missing-template\.gts.*\.glimmer-scoped\.css$/,
          fileName: 'default-templates/missing-template.gts',
        },
        {
          pattern:
            /@cardstack\/base\/default-templates\/field-edit\.gts.*\.glimmer-scoped\.css$/,
          fileName: 'default-templates/field-edit.gts',
        },
        {
          pattern:
            /@cardstack\/base\/links-to-many-component.gts.*\.glimmer-scoped\.css$/,
          fileName: 'links-to-many-component.gts',
        },
        {
          pattern:
            /@cardstack\/base\/links-to-editor.gts.*\.glimmer-scoped\.css$/,
          fileName: 'links-to-editor.gts',
        },
        {
          pattern:
            /@cardstack\/base\/contains-many-component.gts.*\.glimmer-scoped\.css$/,
          fileName: 'contains-many-component.gts',
        },
        {
          pattern:
            /@cardstack\/base\/field-component.gts.*\.glimmer-scoped\.css$/,
          fileName: 'field-component.gts',
        },
      ];

      dependencies.forEach(({ pattern, fileName }) => {
        assertCssDependency(deps, pattern, fileName);
      });
    });

    test("an errored instance's error carries the stylesheets of its last good render", async function (assert) {
      let instance = (module: string) =>
        JSON.stringify({
          data: {
            attributes: { firstName: 'Fancy' },
            meta: { adoptsFrom: { module, name: 'FancyPerson' } },
          },
        });
      let baseline = await maxPrerenderHtmlJobId(testDbAdapter, realm.url);
      await realm.write('fancy-breaks.json', instance(rri('./fancy-person')));
      await settlePrerenderHtmlJobs(testDbAdapter, realm.url, {
        afterJobId: baseline,
      });
      baseline = await maxPrerenderHtmlJobId(testDbAdapter, realm.url);
      await realm.write('fancy-breaks.json', instance('./no-such-module'));
      await settlePrerenderHtmlJobs(testDbAdapter, realm.url, {
        afterJobId: baseline,
      });

      let result = await realm.realmIndexQueryEngine.cardDocument(
        new URL(`${testRealm}fancy-breaks`),
      );
      assert.strictEqual(result?.type, 'error', 'the card reads as an error');
      let error = result?.type === 'error' ? result.error : undefined;
      assert.ok(
        error?.lastKnownGoodHtml,
        'the error keeps the last good render',
      );
      assert.true(
        (error?.scopedCssUrls ?? []).some((href) =>
          /fancy-person\.gts.*\.glimmer-scoped\.css$/.test(href),
        ),
        `the error's stylesheets include the card's own: ${error?.scopedCssUrls.join(', ')}`,
      );
    });

    test('will not invalidate non-json/non-executable files', async function (assert) {
      // A live row rules out both ways a file can drop out of the index: a
      // tombstone, and a row that was never written.
      let liveUrls = (
        (await testDbAdapter.execute(
          `SELECT url FROM boxel_index
           WHERE realm_url = $1 AND type = 'file' AND is_deleted IS NOT TRUE`,
          { bind: [testRealm.href] },
        )) as { url: string }[]
      ).map((row) => row.url);

      ['random-file.txt', 'random-image.png', '.DS_Store'].forEach((file) => {
        assert.ok(
          liveUrls.includes(`${testRealm}${file}`),
          `${file} has a live file row`,
        );
      });
    });

    test('indexes non-card files as file entries', async function (assert) {
      let rows = (await testDbAdapter.execute(
        `SELECT url, type, last_modified FROM boxel_index WHERE url = '${testRealm}random-file.txt'`,
      )) as { url: string; type: string; last_modified: string | null }[];
      assert.strictEqual(rows.length, 1, 'file entry is in the index');
      assert.strictEqual(rows[0].type, 'file', 'file entry type is file');
      assert.ok(rows[0].last_modified, 'file entry has last_modified');
    });

    test('indexes files with emoji in filename', async function (assert) {
      let entry = await realm.realmIndexQueryEngine.file(
        new URL(`${testRealm}%F0%9F%8E%89hello.txt`),
      );
      assert.ok(entry, 'file entry exists for emoji filename');
      assert.strictEqual(entry?.type, 'file', 'file entry type is file');
      assert.strictEqual(
        entry?.searchDoc?.name,
        '🎉hello.txt',
        'search_doc name contains decoded emoji filename',
      );
      assert.strictEqual(
        entry?.searchDoc?.contentType,
        'text/plain',
        'search_doc includes contentType',
      );
      assert.ok(
        entry?.searchDoc?.contentHash,
        'search_doc includes contentHash',
      );
      assert.strictEqual(
        typeof entry?.searchDoc?.contentSize,
        'number',
        'search_doc includes contentSize',
      );
    });

    test('indexes executable files as file entries too', async function (assert) {
      let entry = await realm.realmIndexQueryEngine.file(
        new URL(`${testRealm}person.gts`),
      );
      assert.ok(entry, 'file entry exists for executable file');
      assert.strictEqual(
        entry?.searchDoc?.name,
        'person.gts',
        'file entry includes name',
      );
      assert.strictEqual(
        entry?.searchDoc?.contentType,
        'text/typescript+glimmer',
        'file entry includes contentType',
      );

      // CS-11171: executable modules are FileDef subclasses — `person.gts`
      // resolves to GtsFileDef, which inherits the four shared FileDef shells
      // (marked `data-test-file-*`) and their code renderer from TsFileDef.
      // CardsGrid's "All Files" group renders those formats. Before the
      // fix, the fused visit gated fileRender behind `!isModule`, so every
      // HTML column on these rows was NULL and the grid showed nothing.
      // The FileDef FileRender pass now runs for modules too.
      assert.ok(
        entry?.isolatedHtml?.includes('data-test-file-isolated'),
        'executable file entry has FileDef isolated HTML (GtsFileDef, via the shared shell)',
      );
      // The shared shell mounts GtsFileDef's code renderer, and that renderer
      // syntax-highlights the source: a `.gts` module has keywords, so the
      // rendered HTML carries both the preview hook and highlight spans.
      assert.ok(
        entry?.isolatedHtml?.includes('data-test-ts-preview'),
        'isolated HTML mounts the code preview renderer',
      );
      assert.ok(
        entry?.isolatedHtml?.includes('ts-keyword'),
        'code preview syntax-highlights the source',
      );
      let fittedHtml = Object.values(entry?.fittedHtml ?? {}).join('');
      assert.ok(
        fittedHtml.includes('data-test-file-fitted'),
        'executable file entry has FileDef fitted HTML (GtsFileDef, via the shared shell)',
      );
    });

    test('file fitted HTML renders the modified time a file-meta read reports', async function (assert) {
      // The FileDef shells render `· <relative date>` from `meta.lastModified`.
      // The prerendered rendering hydrates from the extract's resource rather
      // than from a served file-meta document, so that resource has to carry
      // the row's timestamps — otherwise the baked HTML silently omits a
      // segment a live render of the same file shows, and the two disagree
      // on screen.
      let entry = await realm.realmIndexQueryEngine.file(
        new URL(`${testRealm}random-file.txt`),
      );
      assert.ok(entry?.lastModified, 'the file row carries last_modified');
      let fittedHtml = Object.values(entry?.fittedHtml ?? {}).join('');
      assert.ok(
        fittedHtml.includes('data-test-file-fitted'),
        'the file entry has FileDef fitted HTML',
      );
      // The date may sit inside a wrapping element (the shell hides it from
      // Percy with a `data-test-percy-hide` span), so skip opening tags between
      // the `·` and the text. Closing tags are not skipped, so an empty wrapper
      // cannot let the match run on into later markup.
      assert.ok(
        /class="sub-mod"[^>]*>·\s*(?:<[^/>][^>]*>\s*)*[^\s<]/.test(fittedHtml),
        `the fitted HTML renders a modified time, got: ${fittedHtml.slice(0, 2000)}`,
      );
    });

    test('indexes card json resources as file entries too', async function (assert) {
      let entry = await realm.realmIndexQueryEngine.file(
        new URL(`${testRealm}mango.json`),
      );
      assert.ok(entry, 'file entry exists for card json resource');
      assert.strictEqual(
        entry?.searchDoc?.name,
        'mango.json',
        'file entry includes name',
      );
      assert.ok(
        entry?.searchDoc?.contentHash,
        'file entry includes contentHash',
      );
      assert.strictEqual(
        typeof entry?.searchDoc?.contentSize,
        'number',
        'file entry includes contentSize',
      );
      assert.true(
        entry?.searchDoc?._isCardInstanceFile,
        'file entry for a card instance json is marked _isCardInstanceFile',
      );
      assert.strictEqual(
        entry?.searchDoc?._title,
        'mango.json',
        'file entry _title is the file name',
      );
    });

    test('keeps instance entries when indexing card json files as file entries', async function (assert) {
      let instanceEntry = await getInstance(
        realm,
        new URL(`${testRealm}mango`),
      );
      let fileEntry = await realm.realmIndexQueryEngine.file(
        new URL(`${testRealm}mango.json`),
      );
      assert.ok(instanceEntry, 'instance entry exists for card json resource');
      assert.ok(fileEntry, 'file entry exists for card json resource');
      assert.strictEqual(
        instanceEntry?.canonicalURL,
        fileEntry?.canonicalURL,
        'instance and file entries can share the same url',
      );
      assert.strictEqual(
        instanceEntry?.type,
        'instance',
        'instance entry keeps instance type',
      );
      assert.strictEqual(fileEntry?.type, 'file', 'file entry keeps file type');
    });

    test('file extractor populates search_doc', async function (assert) {
      let rows = (await testDbAdapter.execute(
        `SELECT search_doc FROM boxel_index WHERE url = '${testRealm}random-file.txt'`,
      )) as { search_doc: Record<string, unknown> | string | null }[];
      let raw = rows[0]?.search_doc;
      let searchDoc = typeof raw === 'string' ? JSON.parse(raw) : (raw ?? {});
      assert.strictEqual(
        searchDoc.name,
        'random-file.txt',
        'search_doc includes name',
      );
      assert.strictEqual(
        searchDoc.contentType,
        'text/plain',
        'search_doc includes contentType',
      );
      assert.ok(searchDoc.contentHash, 'search_doc includes contentHash');
      assert.strictEqual(
        typeof searchDoc.contentSize,
        'number',
        'search_doc includes contentSize',
      );
      assert.strictEqual(
        searchDoc._title,
        'random-file.txt',
        'search_doc _title is the file name',
      );
      assert.false(
        '_isCardInstanceFile' in searchDoc,
        'non-card file search_doc does not carry _isCardInstanceFile',
      );
    });

    test('file extractor mismatch falls back to base extractor', async function (assert) {
      let rows = (await testDbAdapter.execute(
        `SELECT search_doc, deps FROM boxel_index WHERE url = '${testRealm}random-file.mismatch'`,
      )) as {
        search_doc: Record<string, unknown> | string | null;
        deps: string[] | string | null;
      }[];
      let rawDoc = rows[0]?.search_doc;
      let searchDoc =
        typeof rawDoc === 'string' ? JSON.parse(rawDoc) : (rawDoc ?? {});
      assert.strictEqual(
        searchDoc.name,
        'random-file.mismatch',
        'fallback search_doc includes name',
      );
      assert.ok(
        searchDoc.contentHash,
        'fallback search_doc includes contentHash',
      );
      assert.strictEqual(
        typeof searchDoc.contentSize,
        'number',
        'fallback search_doc includes contentSize',
      );

      let rawDeps = rows[0]?.deps ?? [];
      let deps = Array.isArray(rawDeps)
        ? rawDeps
        : typeof rawDeps === 'string'
          ? JSON.parse(rawDeps)
          : [];
      assert.ok(
        deps.includes(`${testRealm}filedef-mismatch`),
        'deps include mismatch extractor module',
      );
      assert.ok(
        deps.includes('@cardstack/base/file-api'),
        'deps include base file-api for fallback',
      );
    });

    // `random-image.png` is not a PNG, so `PngDef`'s extractor throws and the
    // extractor falls back up the class chain to the first ancestor whose
    // extraction succeeds (`RasterImageDef`). The row is indexed as that
    // ancestor: its `types` are the ancestor's full chain, so type filters on
    // any class above it match and a filter on the failed class does not.
    test('a file whose extraction errored is a member of the ancestor it fell back to', async function (assert) {
      let imageURL = `${testRealm}random-image.png`;
      let idsMatching = async (filter: Query['filter']) =>
        (
          await searchCardsForTest(realm.realmIndexQueryEngine, { filter })
        ).data.map((resource) => String(resource.id));
      let imageDef = {
        module: rri('@cardstack/base/card-api'),
        name: 'ImageDef',
      };

      assert.deepEqual(
        await idsMatching({ type: imageDef }),
        [imageURL],
        'a type filter on an intermediate class of the fallback chain matches the file',
      );
      assert.deepEqual(
        await idsMatching({
          type: {
            module: rri('@cardstack/base/image-file-def'),
            name: 'RasterImageDef',
          },
        }),
        [imageURL],
        'a type filter on the class it fell back to matches the file',
      );
      assert.deepEqual(
        await idsMatching({
          type: {
            module: rri('@cardstack/base/png-image-def'),
            name: 'PngDef',
          },
        }),
        [],
        'a type filter on the class whose extraction failed does not match the file',
      );
      let nonImageFileIds = await idsMatching({
        every: [
          {
            type: {
              module: rri('@cardstack/base/card-api'),
              name: 'FileDef',
            },
          },
          { not: { type: imageDef } },
        ],
      });
      assert.true(
        nonImageFileIds.includes(`${testRealm}random-file.txt`),
        'the exclusion keeps files outside the excluded class',
      );
      assert.false(
        nonImageFileIds.includes(imageURL),
        'excluding an intermediate class of the fallback chain drops the file',
      );
    });

    test('serves FileMeta from index entries', async function (assert) {
      // Mutate the index row so we can validate that the response must come from the index,
      // not from filesystem metadata.
      await testDbAdapter.execute(
        `UPDATE boxel_index SET search_doc = '{"name":"from-index.txt","contentType":"application/x-index-test"}'::jsonb, pristine_doc = '{"id":"${testRealm}random-file.txt","type":"file-meta","attributes":{"name":"from-pristine.txt","contentType":"application/x-pristine","custom":"present"},"meta":{"adoptsFrom":{"module":"https://cardstack.com/base/card-api","name":"FileDef"}}}'::jsonb WHERE url = '${testRealm}random-file.txt'`,
      );
      let response = await fetch(`${testRealm}random-file.txt`, {
        headers: { Accept: SupportedMimeType.FileMeta },
      });
      assert.strictEqual(response.status, 200, 'file meta response is ok');
      let doc = (await response.json()) as LooseSingleCardDocument;
      assert.strictEqual(doc.data.id, `${testRealm}random-file.txt`);
      assert.strictEqual(doc.data.type, 'file-meta');
      assert.strictEqual(
        doc.data.attributes?.name,
        'from-pristine.txt',
        'name sourced from pristine file resource',
      );
      assert.strictEqual(
        doc.data.attributes?.contentType,
        'application/x-pristine',
        'contentType sourced from pristine file resource',
      );
      assert.strictEqual(
        doc.data.attributes?.custom,
        'present',
        'custom attributes sourced from pristine file resource',
      );
      assert.deepEqual(
        doc.data.meta?.adoptsFrom,
        {
          module: rri('@cardstack/base/text-file-def'),
          name: 'TextFileDef',
        },
        'adoptsFrom sourced from pristine file resource',
      );
      assert.ok(
        doc.data.attributes?.lastModified,
        'lastModified sourced from response attributes',
      );
      // Timestamps also ride in `meta` (mirroring a card), the canonical home a
      // hydrated FileDef reads through `getCardMeta` / its getters. They are
      // stamped from the index columns and agree with the legacy attributes.
      assert.strictEqual(
        typeof doc.data.meta?.lastModified,
        'number',
        'file-meta GET carries meta.lastModified',
      );
      assert.strictEqual(
        typeof doc.data.meta?.resourceCreatedAt,
        'number',
        'file-meta GET carries meta.resourceCreatedAt',
      );
      assert.strictEqual(
        doc.data.meta?.lastModified,
        doc.data.attributes?.lastModified,
        'meta.lastModified agrees with the legacy attributes spelling',
      );
      assert.strictEqual(
        doc.data.meta?.resourceCreatedAt,
        doc.data.attributes?.createdAt,
        'meta.resourceCreatedAt agrees with the legacy attributes.createdAt',
      );
    });

    test('serves FileMeta with meta timestamps from the filesystem fallback', async function (assert) {
      // Drop the index row so getFileMeta finds no entry and falls through to
      // the filesystem fallback (fileMetaDocument), which builds the doc from
      // disk metadata. The timestamps must land in `meta` there too, so a
      // hydrated FileDef reads them the same way it does for an indexed file —
      // the value must not hinge on whether the row is in the index yet.
      await realm.write('unindexed-note.txt', 'not yet indexed');
      await testDbAdapter.execute(
        `DELETE FROM boxel_index WHERE url = '${testRealm}unindexed-note.txt'`,
      );
      // Assert the discriminator: with no index row, getFileMeta must take the
      // filesystem fallback. Without this the test still passes if a row exists
      // when the fetch runs (both GET branches now stamp the same meta keys), so
      // it would silently stop covering the fallback it names.
      let [{ count: indexRowCount }] = (await testDbAdapter.execute(
        `SELECT count(*)::int AS count FROM boxel_index WHERE url = '${testRealm}unindexed-note.txt'`,
      )) as { count: number }[];
      assert.strictEqual(
        indexRowCount,
        0,
        'no index row remains, so the GET must take the filesystem fallback',
      );
      let response = await fetch(`${testRealm}unindexed-note.txt`, {
        headers: { Accept: SupportedMimeType.FileMeta },
      });
      assert.strictEqual(response.status, 200, 'file meta response is ok');
      let doc = (await response.json()) as LooseSingleCardDocument;
      assert.strictEqual(doc.data.type, 'file-meta');
      assert.strictEqual(
        typeof doc.data.meta?.lastModified,
        'number',
        'fallback file-meta GET carries meta.lastModified',
      );
      assert.strictEqual(
        typeof doc.data.meta?.resourceCreatedAt,
        'number',
        'fallback file-meta GET carries meta.resourceCreatedAt',
      );
      assert.strictEqual(
        doc.data.meta?.lastModified,
        doc.data.attributes?.lastModified,
        'meta.lastModified agrees with the legacy attributes spelling',
      );
      assert.strictEqual(
        doc.data.meta?.resourceCreatedAt,
        doc.data.attributes?.createdAt,
        'meta.resourceCreatedAt agrees with the legacy attributes.createdAt',
      );
    });

    test('file meta adoptsFrom prefers index types', async function (assert) {
      let fileDefModule = new URL('filedef-mismatch', testRealm).href;
      let fileDefKey = internalKeyFor(
        { module: rri(fileDefModule), name: 'FileDef' },
        undefined,
        realm.virtualNetwork,
      );
      await testDbAdapter.execute(
        `UPDATE boxel_index SET types = '${JSON.stringify([
          fileDefKey,
        ])}'::jsonb, pristine_doc = NULL WHERE url = '${testRealm}random-file.txt'`,
      );

      let response = await fetch(`${testRealm}random-file.txt`, {
        headers: { Accept: SupportedMimeType.FileMeta },
      });
      assert.strictEqual(response.status, 200, 'file meta response is ok');
      let doc = (await response.json()) as LooseSingleCardDocument;
      let adoptsFrom = doc.data.meta?.adoptsFrom as
        | { module?: string; name?: string }
        | undefined;
      assert.strictEqual(
        adoptsFrom?.module,
        fileDefModule,
        'adoptsFrom module sourced from index types',
      );
      assert.strictEqual(
        adoptsFrom?.name,
        'FileDef',
        'adoptsFrom name sourced from index types',
      );
    });

    // Last of the tests on this realm: it writes to the realm's permissions.
    testRowParity(() => ({ realm, dbAdapter: testDbAdapter as PgAdapter }), {
      knownGaps: {
        'boom2.json': {
          why: 'a template that does not compile fails the whole module in the browser, and Node compiles none',
          differences: [
            'error_doc (whole column), browser: instance-error 406, Node: none',
          ],
        },
        'random-file.mismatch': {
          why: 'the extension’s type is one of the realm’s own, as only tests have, and Node does not run its extractor',
          differences: [
            'file row error_doc (whole column), browser: instance-error 500, Node: none',
          ],
        },
      },
      unansweredLinks: {
        'bad-link.json': ['http://localhost:9000/this-is-a-link-to-nowhere'],
      },
    });

    module('permissioned realm', function () {
      let testRealm1URL = 'http://127.0.0.1:4447/test/';
      let testRealm2URL = 'http://127.0.0.1:4448/test/';
      let permissionedDbAdapter: PgAdapter;
      let consumer: Realm;

      function setupRealms(
        hooks: NestedHooks,
        permissions: {
          consumer: RealmPermissions;
          provider: RealmPermissions;
        },
      ) {
        setupPermissionedRealmsCached(hooks, {
          mode: 'before',
          // provider
          realms: [
            {
              realmURL: testRealm1URL,
              permissions: permissions.provider,
              fileSystem: {
                'article.gts': `
                import { contains, field, CardDef, Component } from "@cardstack/base/card-api";
                import StringField from "@cardstack/base/string";
                export class Article extends CardDef {
                  @field title = contains(StringField);
                }
              `,
              },
            },
            // consumer
            {
              realmURL: testRealm2URL,
              permissions: permissions.consumer,
              fileSystem: {
                'website.gts': `
                import { contains, field, CardDef, linksTo } from "@cardstack/base/card-api";
                import { Article } from "${testRealm1URL}article" // importing from another realm;
                export class Website extends CardDef {
                  @field linkedArticle = linksTo(Article);
                }`,
                'website-1.json': {
                  data: {
                    attributes: {},
                    meta: {
                      adoptsFrom: {
                        module: rri('./website'),
                        name: 'Website',
                      },
                    },
                  },
                },
              },
            },
          ],
          onRealmSetup({ dbAdapter, realms }) {
            permissionedDbAdapter = dbAdapter;
            consumer = realms[1].realm;
          },
        });
      }

      module('readable realm', function (hooks) {
        setupRealms(hooks, {
          provider: {
            ['@node-test_realm:localhost']: ['read'],
          },
          consumer: {
            '*': ['read', 'write'],
            '@node-test_realm:localhost': ['read', 'realm-owner'],
          },
        });

        test('indexes a card from another realm when it has permission to read', async function (assert) {
          let rows = (await permissionedDbAdapter.execute(
            `SELECT type, has_error
             FROM boxel_index
             WHERE realm_url = $1
               AND (is_deleted = FALSE OR is_deleted IS NULL)`,
            { bind: [testRealm2URL] },
          )) as { type: string; has_error: boolean | null }[];
          let fileRows = rows.filter((row) => row.type === 'file');
          let instanceRows = rows.filter((row) => row.type === 'instance');

          assert.true(
            rows.every((row) => !row.has_error),
            'no index rows have errors',
          );
          assert.strictEqual(fileRows.length, 2, 'indexed all files');
          assert.strictEqual(instanceRows.length, 1, 'indexed instances');
          assert.strictEqual(rows.length, 3, 'total entries are correct');
        });

        testRowParity(() => ({
          realm: consumer,
          dbAdapter: permissionedDbAdapter,
        }));
      });

      module('un-readable realm', function (hooks) {
        setupRealms(hooks, {
          provider: {
            nobody: ['read', 'write'], // Consumer's matrix user not authorized to read from provider
          },
          consumer: {
            '*': ['read', 'write'],
          },
        });

        test('surfaces instance errors when lacking permission to read from another realm', async function (assert) {
          // Error during indexing will be: "Authorization error: Insufficient
          // permissions to perform this action"
          let rows = (await permissionedDbAdapter.execute(
            `SELECT type, has_error
             FROM boxel_index
             WHERE realm_url = $1
               AND (is_deleted = FALSE OR is_deleted IS NULL)`,
            { bind: [testRealm2URL] },
          )) as { type: string; has_error: boolean | null }[];
          let instanceRows = rows.filter((row) => row.type === 'instance');
          let erroredInstanceRows = instanceRows.filter((row) =>
            Boolean(row.has_error),
          );

          assert.strictEqual(
            erroredInstanceRows.length,
            1,
            'instance errors surfaced',
          );
          assert.strictEqual(
            instanceRows.length - erroredInstanceRows.length,
            0,
            'no successfully indexed instances',
          );
        });

        testRowParity(
          () => ({ realm: consumer, dbAdapter: permissionedDbAdapter }),
          {
            knownGaps: {
              'website-1.json': {
                why: 'a module its realm may not read is missing (404) to Node and unauthorized (401) to the browser, which stops there, and fails the file’s extract too',
                differences: [
                  'error_doc (whole column), browser: instance-error 401, Node: instance-error 404',
                  'file row error_doc (whole column), browser: instance-error 401, Node: none',
                ],
              },
            },
          },
        );
      });
    });
  });

  module('indexing (mutating)', function () {
    function hasErrorDetail(
      error: {
        message?: string;
        additionalErrors?: { message?: string }[] | null;
      },
      needle: string,
    ): boolean {
      let additionalErrors = Array.isArray(error.additionalErrors)
        ? error.additionalErrors
        : [];
      return (
        String(error.message ?? '').includes(needle) ||
        additionalErrors.some((additionalError) =>
          String(additionalError.message ?? '').includes(needle),
        )
      );
    }

    module('batch and incremental operations', function (hooks) {
      let realm: Realm;
      let queuePublisher: QueuePublisher;
      let queueRunner: QueueRunner;
      let testRealmServer: TestRealmServerResult | undefined;
      let virtualNetwork: VirtualNetwork;

      hooks.beforeEach(function () {
        virtualNetwork = new VirtualNetwork();
      });

      setupPermissionedRealmCached(hooks, {
        mode: 'beforeEach',
        realmURL: testRealm,
        permissions: {
          '*': ['read'],
        },
        fileSystem: makeTestRealmFileSystem(),
        onRealmSetup({
          dbAdapter,
          publisher,
          runner,
          testRealmServer: server,
          testRealm: r,
        }) {
          testDbAdapter = dbAdapter;
          queuePublisher = publisher;
          queueRunner = runner;
          testRealmServer = server;
          realm = r;
        },
      });

      async function startIndexingGroupBlocker() {
        let started = new Deferred<void>();
        let release = new Deferred<void>();
        queueRunner.register('blocking-indexing-group', async () => {
          started.fulfill();
          await release.promise;
          return null;
        });
        let blocker = await queuePublisher.publish<void>({
          jobType: 'blocking-indexing-group',
          concurrencyGroup: `indexing:${realm.url}`,
          timeout: 30,
          args: null,
        });
        await started.promise;
        return { blocker, release };
      }

      test('batch invalidation resolves alias-like seeds via file_alias matching', async function (assert) {
        let batch = await new IndexWriter(testDbAdapter).createBatch(
          new URL(realm.url),
          virtualNetwork,
        );

        await batch.invalidate([new URL(`${testRealm}mango`)]);

        assert.ok(
          batch.invalidations.includes(`${testRealm}mango.json`),
          'instance-id style seed resolves to concrete indexed URL',
        );

        let jsonSeedBatch = await new IndexWriter(testDbAdapter).createBatch(
          new URL(realm.url),
          virtualNetwork,
        );
        await jsonSeedBatch.invalidate([new URL(`${testRealm}mango.json`)]);
        assert.ok(
          jsonSeedBatch.invalidations.includes(`${testRealm}mango.json`),
          '.json seed resolves to concrete indexed URL',
        );
      });

      test('a retry reports the adoption chain the attempt it resumes wrote', async function (assert) {
        // A job that dies before its swap leaves real rows in the pending
        // table, and the retry resumes them rather than re-visiting — so the
        // write path never sees them a second time. For a card that dead
        // attempt created there is no production row to read a chain from
        // either, which would leave its type unreported by the pass that
        // ultimately publishes it.
        let jobInfo = {
          jobId: 4242,
          reservationId: 1,
          priority: 0,
          queueWaitMs: null,
          concurrencyGroup: null,
          laneFamily: null,
        };
        let url = new URL(`${testRealm}resumed-only.json`);
        let resumedType = `${testRealm}resumed-only/ResumedOnly`;

        let attempt1 = await new IndexWriter(testDbAdapter).createBatch(
          new URL(realm.url),
          virtualNetwork,
          jobInfo,
        );
        await attempt1.updateEntry(url, {
          type: 'file',
          deps: new Set<string>(),
          lastModified: Date.now(),
          resourceCreatedAt: Date.now(),
          types: [resumedType],
        });
        await attempt1.flushWriteBuffer();
        // No done() — the attempt dies before its swap.

        let attempt2 = await new IndexWriter(testDbAdapter).createBatch(
          new URL(realm.url),
          virtualNetwork,
          jobInfo,
        );
        assert.true(
          attempt2.resumedRows.has(url.href),
          "the retry resumes the prior attempt's row",
        );
        assert.true(
          attempt2.touchedTypes.includes(resumedType),
          `the resumed row's chain is reported by the retry: ${attempt2.touchedTypes.join(', ')}`,
        );
      });

      test('an invalidation pass records the adoption chains it touched, and only those', async function (assert) {
        let keyFor = (module: string, name: string) =>
          internalKeyFor(
            { module: rri(`${testRealm}${module}`), name },
            undefined,
            realm.virtualNetwork,
          );
        let batch = await new IndexWriter(testDbAdapter).createBatch(
          new URL(realm.url),
          virtualNetwork,
        );

        // `ringo` is a Pet, and `hassan` is the PetPerson that links to it —
        // so the fan-out reaches a second type, whose search doc genuinely can
        // move. Nothing here is a Person or a Post.
        await batch.invalidate([new URL(`${testRealm}ringo.json`)]);

        let touched = batch.touchedTypes;
        assert.true(
          touched.includes(keyFor('pet', 'Pet')),
          `the invalidated card's own type is recorded: ${touched.join(', ')}`,
        );
        assert.true(
          touched.includes(keyFor('pet-person', 'PetPerson')),
          `a dependent card's type is recorded too: ${touched.join(', ')}`,
        );
        assert.false(
          touched.includes(keyFor('person', 'Person')),
          'an untouched type is absent',
        );
        assert.false(
          touched.includes(keyFor('post', 'Post')),
          'a second untouched type is absent',
        );
      });

      // The read side of these watermarks is the live-search cache key: a
      // query anchored on a type reads that type's row, so a write only
      // unreaches the cached searches whose types it could have moved.
      test('an incremental pass stamps a watermark for the chains it touched, and only those', async function (assert) {
        let keyFor = (module: string, name: string) =>
          internalKeyFor(
            { module: rri(`${testRealm}${module}`), name },
            undefined,
            realm.virtualNetwork,
          );
        let watermarks = async () => {
          let rows = (await query(testDbAdapter, [
            `SELECT type_key, index_generation FROM realm_type_generations WHERE realm_url =`,
            param(realm.url),
          ] as Expression)) as {
            type_key: string;
            index_generation: number;
          }[];
          return new Map(
            rows.map(({ type_key, index_generation }) => [
              type_key,
              Number(index_generation),
            ]),
          );
        };

        let before = await watermarks();
        // `ringo` is a Pet and stays one, so this pass has no departed type to
        // stamp: the only chains it can move are Pet's and that of `hassan`,
        // the PetPerson that links to it. A card that changes what it adopts
        // from also stamps the type it left, which is the next test's subject
        // rather than this one's — writing one here would move a type this
        // test asserts is untouched.
        await realm.write(
          'ringo.json',
          JSON.stringify({
            data: {
              type: 'card',
              attributes: { firstName: 'Ringo Starr' },
              meta: {
                adoptsFrom: { module: rri('./pet'), name: 'Pet' },
              },
            },
          }),
        );
        let after = await watermarks();

        let petKey = keyFor('pet', 'Pet');
        assert.notStrictEqual(
          after.get(petKey),
          before.get(petKey),
          `the written card's own type moves: ${after.get(petKey)}`,
        );
        assert.strictEqual(
          after.get(keyFor('person', 'Person')),
          before.get(keyFor('person', 'Person')),
          'a type the pass never touched keeps its watermark, so a query anchored on it stays cached',
        );
        assert.strictEqual(
          after.get(ALL_TYPES_KEY),
          before.get(ALL_TYPES_KEY),
          'a pass that can name its types leaves the catch-all key alone',
        );
      });

      test('an instance-only pass leaves the prerender tab its evaluated module graph', async function (assert) {
        // The tab a pass lands on caches every module it has evaluated, and
        // the card the pass renders reaches most of them. Dropping that graph
        // costs a re-fetch and re-evaluation of the whole reachable set, which
        // a pass over one card has nothing to amortize it against — so a pass
        // that changed no module must not ask for the drop.
        //
        // `loaderResetReason` is the direct reading and
        // `moduleReEvaluationCount` is its consequence, and the two are
        // asserted over different sets of passes. The reason is the pass's own
        // doing, so every pass is held to it. The re-evaluations are only the
        // pass's doing on a tab already synchronized to this realm's epoch
        // series: a pass routed onto a tab that is not rebuilds the reachable
        // set whatever it asks for, and says so by naming `firstEpoch`.
        //
        // A reset is named on the row of the visit that made it, and a pass
        // renders `hassan.json`, the PetPerson linking to `ringo`, as well as
        // `ringo.json` itself. So reasons are read off every row the pass
        // wrote, and only a pass none of whose rows names one counts as warm.
        //
        // Re-evaluations rather than all evaluations, because a tab's page is
        // not always the one that rendered this card before. The pool replaces
        // a tab it evicts with a newly opened page, and the first visit of a
        // pass that lands there names `firstEpoch`. A pass that lands there
        // after another one has synchronized the page names nothing, yet can
        // still evaluate `pet.gts` for the first time on that page. That
        // evaluation is the page's first, not a dropped graph; only a module
        // evaluated again counts against the pass.
        type Diagnostics = {
          passId?: string;
          loaderResetReason?: string;
          loaderReplacedBy?: string;
          moduleEvaluationCount?: number;
          moduleReEvaluationCount?: number;
          evaluatedModules?: string[];
          tabReused?: boolean;
        };
        type Pass = {
          ringo: Diagnostics | undefined;
          rows: { url: string; diagnostics: Diagnostics }[];
        };
        let readPass = async (): Promise<Pass> => {
          let [ringoRow] = (await testDbAdapter.execute(
            `SELECT diagnostics FROM boxel_index WHERE realm_url = $1 AND url = $2 AND type = 'instance'`,
            { bind: [realm.url, `${testRealm}ringo.json`] },
          )) as { diagnostics: Diagnostics | null }[];
          let ringo = ringoRow?.diagnostics ?? undefined;
          let rows = ringo?.passId
            ? ((await testDbAdapter.execute(
                `SELECT url, diagnostics FROM boxel_index WHERE realm_url = $1 AND type = 'instance' AND diagnostics->>'passId' = $2`,
                { bind: [realm.url, ringo.passId] },
              )) as { url: string; diagnostics: Diagnostics }[])
            : [];
          return { ringo, rows };
        };
        let reasonsOf = (pass: Pass) =>
          pass.rows.flatMap(({ diagnostics }) =>
            diagnostics?.loaderResetReason
              ? [diagnostics.loaderResetReason]
              : [],
          );
        // Summed over every row of the pass: a lost graph is paid on whichever
        // row first renders against it, which can be `hassan.json`'s, since
        // the PetPerson it adopts from imports `pet.gts` too.
        let reEvaluationsOf = (pass: Pass) =>
          pass.rows.reduce(
            (sum, { diagnostics }) =>
              sum + (diagnostics?.moduleReEvaluationCount ?? 0),
            0,
          );
        // What a failure needs to say about each pass: the resets its rows
        // named and who made them, which rows evaluated a module again, what
        // `ringo.json` evaluated, and whether the pool handed it a warm tab.
        let describePasses = (passes: Pass[]) =>
          JSON.stringify(
            passes.map((pass, index) => ({
              pass: index + 1,
              resets: pass.rows
                .filter(({ diagnostics }) => diagnostics?.loaderResetReason)
                .map(({ url, diagnostics }) => ({
                  url,
                  loaderResetReason: diagnostics.loaderResetReason,
                  loaderReplacedBy: diagnostics.loaderReplacedBy ?? null,
                })),
              reEvaluations: pass.rows
                .filter(
                  ({ diagnostics }) =>
                    (diagnostics?.moduleReEvaluationCount ?? 0) > 0,
                )
                .map(({ url, diagnostics }) => ({
                  url,
                  moduleReEvaluationCount: diagnostics.moduleReEvaluationCount,
                })),
              moduleEvaluationCount: pass.ringo?.moduleEvaluationCount ?? null,
              moduleReEvaluationCount:
                pass.ringo?.moduleReEvaluationCount ?? null,
              evaluatedModules: pass.ringo?.evaluatedModules ?? null,
              tabReused: pass.ringo?.tabReused ?? null,
            })),
          );

        let write = (firstName: string) =>
          realm.write(
            'ringo.json',
            JSON.stringify({
              data: {
                type: 'card',
                attributes: { firstName },
                meta: { adoptsFrom: { module: rri('./pet'), name: 'Pet' } },
              },
            }),
          );

        // Each write is its own isolated pass, so a per-pass drop is paid
        // again on every one of them rather than once. At least three passes
        // run, so the reason is read on more than whichever tab came first,
        // and more run until one lands on a tab that named nothing; the cap
        // leaves room for every tab in the pool to take its `firstEpoch`.
        let minPasses = 3;
        let maxPasses = 12;
        let isWarm = (pass: Pass) => reasonsOf(pass).length === 0;
        let passes: Pass[] = [];
        while (passes.length < maxPasses) {
          await write(`Ringo ${passes.length + 1}`);
          passes.push(await readPass());
          if (passes.length >= minPasses && passes.some(isWarm)) {
            break;
          }
        }

        // `firstEpoch` says the tab a visit landed on had never synchronized
        // to this realm's epoch series, which is a fact about where the pool
        // ran it. `betweenVisits` is the same fact about the module route,
        // which keeps an epoch of its own: a module render that lands on a
        // page before that page has synchronized it replaces the loader on
        // its first sync, and the next card visit names that replacement.
        // Only that replacer is accepted; any other replacement between two
        // visits of a pass that changed no module is a graph lost for no
        // reason. An invalidation set holding no executable is the condition
        // under which a pass may record nothing else: not `loaderEpoch` or
        // `clearCache`, which the pass would have asked for.
        let moduleRouteEpochSync = 'module-route loader epoch changed';
        for (let [index, pass] of passes.entries()) {
          assert.ok(
            pass.rows.some(({ url }) => url === `${testRealm}ringo.json`),
            `pass ${index + 1}'s rows are read by the pass id on ringo.json's own row; passes: ${describePasses(passes)}`,
          );
          for (let { url, diagnostics } of pass.rows) {
            let reason = diagnostics?.loaderResetReason;
            if (reason === undefined || reason === 'firstEpoch') {
              continue;
            }
            assert.strictEqual(
              reason,
              'betweenVisits',
              `pass ${index + 1} holds no executable in its invalidation set, so nothing the pass did can have cleared the loader, on ${url}; passes: ${describePasses(passes)}`,
            );
            assert.strictEqual(
              diagnostics.loaderReplacedBy,
              moduleRouteEpochSync,
              `and a replacement between its visits can only be a page's first module-route synchronization, on ${url}; passes: ${describePasses(passes)}`,
            );
          }
        }

        let warmPasses = passes.filter(isWarm);
        assert.ok(
          warmPasses.length > 0,
          `at least one pass ran on a tab that already held this realm's epoch, so the count below measures something; passes: ${describePasses(passes)}`,
        );
        for (let pass of warmPasses) {
          assert.strictEqual(
            reEvaluationsOf(pass),
            0,
            `a pass on a tab synchronized to this realm's epoch evaluates no module again; passes: ${describePasses(passes)}`,
          );
        }

        // The mirror: a pass that rewrites the module the card adopts from
        // must still drop the graph. Without this, the assertions above would
        // hold just as well for a version that never asks for the drop at all.
        //
        // Read as the re-evaluation rather than as a recorded reason: modules
        // are visited before the instances that adopt from them, so `pet.gts`
        // consumes the pass's one-shot and drops the graph, and by the time
        // `ringo.json` renders there is no reset left for its own row to name.
        // What its row can say is that the graph it rendered against had to be
        // rebuilt, which is the thing a pass that never armed the drop could
        // not produce.
        await realm.write(
          'pet.gts',
          `
          import { contains, field, CardDef } from "@cardstack/base/card-api";
          import StringField from "@cardstack/base/string";

          export class Pet extends CardDef {
            @field firstName = contains(StringField);
            @field nickName = contains(StringField);
          }
        `,
        );
        let modulePass = await readPass();
        assert.ok(
          (modulePass.ringo?.moduleEvaluationCount ?? 0) > 0,
          `a pass carrying an executable drops the graph, so the card that adopts from it re-evaluates, got: ${JSON.stringify(modulePass.ringo?.moduleEvaluationCount)}; pass: ${describePasses([modulePass])}`,
        );
        // And the re-evaluation counter sees it, so the warm passes' zeros
        // above are a reading rather than a counter that never counts. Summed
        // over the pass's rows for the same reason as there. A pass that
        // landed on a newly opened page evaluates everything for the first
        // time and has nothing to count again, which its `firstEpoch` says.
        if (!reasonsOf(modulePass).includes('firstEpoch')) {
          assert.ok(
            reEvaluationsOf(modulePass) > 0,
            `a pass that drops the graph on a page that had evaluated it counts the evaluations again; pass: ${describePasses([modulePass])}`,
          );
        }
      });

      test('a write that changes what a card adopts from stamps the type it left', async function (assert) {
        // The type a row departs is the one a cached search anchored on it
        // still holds the row as a member of, and nothing else in the pass
        // names it — so the pass has to read the row it is overwriting, not
        // just the chain it writes.
        let keyFor = (module: string, name: string) =>
          internalKeyFor(
            { module: rri(`${testRealm}${module}`), name },
            undefined,
            realm.virtualNetwork,
          );
        let watermarks = async () => {
          let rows = (await query(testDbAdapter, [
            `SELECT type_key, index_generation FROM realm_type_generations WHERE realm_url =`,
            param(realm.url),
          ] as Expression)) as {
            type_key: string;
            index_generation: number;
          }[];
          return new Map(
            rows.map(({ type_key, index_generation }) => [
              type_key,
              Number(index_generation),
            ]),
          );
        };
        let asPet = JSON.stringify({
          data: {
            type: 'card',
            attributes: { firstName: 'Van Gogh' },
            meta: { adoptsFrom: { module: rri('./pet'), name: 'Pet' } },
          },
        });
        let asPerson = JSON.stringify({
          data: {
            type: 'card',
            attributes: { firstName: 'Van Gogh' },
            meta: { adoptsFrom: { module: rri('./person'), name: 'Person' } },
          },
        });

        await realm.write('vangogh.json', asPet);
        let afterPet = await watermarks();
        await realm.write('vangogh.json', asPerson);
        let afterPerson = await watermarks();

        assert.notStrictEqual(
          afterPerson.get(keyFor('pet', 'Pet')),
          afterPet.get(keyFor('pet', 'Pet')),
          `the departed type moves: ${afterPerson.get(keyFor('pet', 'Pet'))}`,
        );
        assert.notStrictEqual(
          afterPerson.get(keyFor('person', 'Person')),
          afterPet.get(keyFor('person', 'Person')),
          'and so does the type it joined',
        );
        assert.strictEqual(
          afterPerson.get(ALL_TYPES_KEY),
          afterPet.get(ALL_TYPES_KEY),
          'a pass that read the row it overwrote needs no catch-all bump',
        );
      });

      // A batch reads the realm's loader epoch when it starts, and with no
      // executable in its invalidation set its own epoch getter returns that
      // same token. Committing it unconditionally would write the read-at-start
      // value back over anything minted in between — including the epoch a
      // module write mints for the definition it invalidates, whose whole
      // point is to be current for the populate that follows the write. Those
      // two overlap on the deferred-indexing paths: a `waitForIndex: false`
      // write skips the drain, so an instance batch for the realm can be
      // in flight when a module lands.
      test('an instance-only batch commit leaves an epoch minted after it started', async function (assert) {
        let batch = await new IndexWriter(testDbAdapter).createBatch(
          new URL(realm.url),
          virtualNetwork,
        );
        await batch.invalidate([new URL(`${testRealm}mango.json`)]);
        assert.false(
          batch.invalidations.some((url) => url.endsWith('.gts')),
          'precondition: nothing executable is in this batch, so it mints no epoch of its own',
        );

        let mintedMidBatch = await mintRealmLoaderEpoch(
          testDbAdapter,
          realm.url,
        );

        await batch.done();

        assert.strictEqual(
          await readRealmLoaderEpoch(testDbAdapter, realm.url),
          mintedMidBatch,
          'the commit left the newer epoch standing rather than restoring the one it read at start',
        );
      });

      test('a batch that invalidates an executable commits an epoch of its own', async function (assert) {
        let before = await readRealmLoaderEpoch(testDbAdapter, realm.url);
        let batch = await new IndexWriter(testDbAdapter).createBatch(
          new URL(realm.url),
          virtualNetwork,
        );
        await batch.invalidate([new URL(`${testRealm}person.gts`)]);
        assert.true(
          batch.invalidations.some((url) => url.endsWith('.gts')),
          'precondition: the batch carries an executable',
        );

        await batch.done();

        // The other half of the contract the test above pins: skipping the
        // write when nothing was minted must not skip it when something was,
        // or an index pass would stop clearing warm tabs entirely.
        assert.notStrictEqual(
          await readRealmLoaderEpoch(testDbAdapter, realm.url),
          before,
          'the executable invalidation advanced the realm epoch',
        );
      });

      test("batch invalidation resolves alias-like seeds from the pass's own staged rows, not a peer's", async function (assert) {
        let stagedOnlyURL = new URL(`${testRealm}staged-only.json`);
        let stagedAliasURL = new URL(`${testRealm}staged-only`);
        let stagedFile = {
          type: 'file' as const,
          deps: new Set<string>(),
          lastModified: Date.now(),
          resourceCreatedAt: Date.now(),
        };
        // A committed row that depends on the staged file by its concrete
        // `.json` URL. The fan-out matches a dependency string exactly, so it
        // reaches this row only when the alias seed resolved to that URL.
        let dependentURL = `${testRealm}staged-only-dependent.json`;
        await testDbAdapter.execute(
          `INSERT INTO boxel_index (url, file_alias, type, generation, realm_url, deps, is_deleted, has_error)
           VALUES ($1, $2, 'instance', 1, $3, $4::jsonb, false, false)`,
          {
            bind: [
              dependentURL,
              dependentURL.replace(/\.json$/, ''),
              realm.url,
              JSON.stringify([stagedOnlyURL.href]),
            ],
          },
        );

        let otherBatch = await new IndexWriter(testDbAdapter).createBatch(
          new URL(realm.url),
          virtualNetwork,
        );
        let stagingBatch = await new IndexWriter(testDbAdapter).createBatch(
          new URL(realm.url),
          virtualNetwork,
        );
        // A batch's first `invalidate()` fixes the URLs it treats as already
        // handled, and a URL it wrote before then is one of them. So the file
        // each batch reaches through a staged row is one staged after that.
        for (let batch of [otherBatch, stagingBatch]) {
          await batch.invalidate([new URL(`${testRealm}unrelated-seed.json`)]);
        }

        let peerBatch = await new IndexWriter(testDbAdapter).createBatch(
          new URL(realm.url),
          virtualNetwork,
        );
        await peerBatch.updateEntry(stagedOnlyURL, stagedFile);
        await otherBatch.invalidate([stagedAliasURL]);
        assert.false(
          otherBatch.invalidations.includes(dependentURL),
          "a peer pass's staged row does not resolve the seed, so its dependents are not reached",
        );

        await stagingBatch.updateEntry(stagedOnlyURL, stagedFile);
        await stagingBatch.invalidate([stagedAliasURL]);
        assert.true(
          stagingBatch.invalidations.includes(dependentURL),
          "the pass's own staged row resolves the seed, and the fan-out reaches its dependents",
        );
      });

      test('batch invalidation tombstones all rows that share a matching file_alias', async function (assert) {
        let batch = await new IndexWriter(testDbAdapter).createBatch(
          new URL(realm.url),
          virtualNetwork,
        );

        await batch.invalidate([new URL(`${testRealm}mango`)]);
        await batch.done();

        let rows = (await testDbAdapter.execute(
          `SELECT type, is_deleted
         FROM boxel_index
         WHERE realm_url = $1
           AND url = $2
           AND type IN ('instance', 'file')
         ORDER BY type`,
          {
            bind: [realm.url, `${testRealm}mango.json`],
          },
        )) as { type: 'instance' | 'file'; is_deleted: boolean }[];

        assert.deepEqual(
          rows.map((row) => row.type),
          ['file', 'instance'],
          'both file and instance rows were selected',
        );
        assert.true(
          rows.every((row) => row.is_deleted === true),
          'all matching rows were tombstoned',
        );
      });

      // The sweep runs from the scheduled `scoped-css-gc` job, whose task
      // shell adds nothing to the scan, so this direct test is what turns a
      // broken scan or delete red.
      test("sweepUnreferencedScopedCSS drops this realm's unreferenced rows and nothing else", async function (assert) {
        let referencedRows = (await testDbAdapter.execute(
          `SELECT hash FROM scoped_css WHERE realm_url = $1`,
          { bind: [realm.url] },
        )) as { hash: string }[];
        assert.ok(
          referencedRows.length > 0,
          'precondition: indexing interned scoped CSS for the fixture realm',
        );

        let orphanHash = 'a'.repeat(32);
        let freshOrphanHash = 'c'.repeat(32);
        let foreignHash = 'b'.repeat(32);
        let foreignRealmURL = 'http://example.com/other-realm/';
        let sweepable = Date.now() - 2 * 24 * 60 * 60 * 1000;
        await testDbAdapter.execute(
          `INSERT INTO scoped_css (realm_url, hash, css, last_interned_at)
           VALUES ($1, $2, $3, $4), ($5, $6, $7, $8), ($9, $10, $11, $12)`,
          {
            bind: [
              realm.url,
              orphanHash,
              '.superseded {}',
              sweepable,
              realm.url,
              freshOrphanHash,
              '.just-interned {}',
              Date.now(),
              foreignRealmURL,
              foreignHash,
              '.foreign {}',
              sweepable,
            ],
          },
        );

        let swept = await sweepUnreferencedScopedCSS(testDbAdapter, realm.url);

        assert.strictEqual(swept, 1, 'exactly the stale orphan row was swept');
        let remaining = (await testDbAdapter.execute(
          `SELECT realm_url, hash FROM scoped_css ORDER BY realm_url, hash`,
        )) as { realm_url: string; hash: string }[];
        assert.false(
          remaining.some(
            (row) => row.realm_url === realm.url && row.hash === orphanHash,
          ),
          'the unreferenced row is gone',
        );
        assert.true(
          remaining.some(
            (row) =>
              row.realm_url === realm.url && row.hash === freshOrphanHash,
          ),
          'an unreferenced row still inside the grace window survived',
        );
        assert.strictEqual(
          remaining.filter((row) => row.realm_url === realm.url).length,
          referencedRows.length + 1,
          'every referenced row survived (plus the within-grace orphan)',
        );
        assert.true(
          remaining.some(
            (row) =>
              row.realm_url === foreignRealmURL && row.hash === foreignHash,
          ),
          "another realm's rows are untouched, even unreferenced ones",
        );
      });

      // The sweep's scan is a snapshot, so a hash it selected can be interned
      // again — and referenced — before the delete reaches it. Interning
      // refreshes `last_interned_at`, which is what the grace window reads, so
      // the delete has to re-apply the cutoff rather than trust the scan's
      // list. This drives that ordering by interleaving the intern on the
      // adapter, between the scan's SELECT and the delete.
      test('sweepUnreferencedScopedCSS keeps a row re-interned after its scan', async function (assert) {
        let racedHash = 'd'.repeat(32);
        let sweepable = Date.now() - 2 * 24 * 60 * 60 * 1000;
        await testDbAdapter.execute(
          `INSERT INTO scoped_css (realm_url, hash, css, last_interned_at)
           VALUES ($1, $2, $3, $4)`,
          { bind: [realm.url, racedHash, '.raced {}', sweepable] },
        );

        let interned = false;
        let interleavingAdapter = new Proxy(testDbAdapter, {
          get(target, prop, receiver) {
            if (prop !== 'execute') {
              return Reflect.get(target, prop, receiver);
            }
            return async (sql: string, opts?: ExecuteOptions) => {
              let result = await target.execute(sql, opts);
              // The scan that builds the delete list; everything before it is
              // the reference scan over the index tables.
              if (!interned && /SELECT hash FROM scoped_css/i.test(sql)) {
                interned = true;
                await target.execute(
                  `UPDATE scoped_css SET last_interned_at = $1
                     WHERE realm_url = $2 AND hash = $3`,
                  { bind: [Date.now(), realm.url, racedHash] },
                );
              }
              return result;
            };
          },
        }) as DBAdapter;

        let swept = await sweepUnreferencedScopedCSS(
          interleavingAdapter,
          realm.url,
        );

        assert.true(
          interned,
          'precondition: the intern was interleaved on the scan',
        );
        let survived = (await testDbAdapter.execute(
          `SELECT hash FROM scoped_css WHERE realm_url = $1 AND hash = $2`,
          { bind: [realm.url, racedHash] },
        )) as { hash: string }[];
        assert.deepEqual(
          { swept, survived: survived.length },
          { swept: 0, survived: 1 },
          'the re-interned row is withheld from the delete and not counted as swept',
        );
      });

      test('batch invalidation clears has_error and error_doc when tombstoning a previously-errored row', async function (assert) {
        // A tombstone is staged over a copy of the URL's production row, so
        // any column NOT in the tombstone upsert's SET list keeps its
        // production value. Before this guard, `has_error` and `error_doc`
        // were not in that list, so an errored row stayed errored across
        // every subsequent reindex even after the file was deleted —
        // producing a "has_error = true, error_doc = jsonb null" shape
        // that propagates forever and is invisible to UI / DB triage.
        let mangoURL = new URL(`${testRealm}mango.json`);

        // 1. Plant an error row in boxel_index by writing an
        //    instance-error entry and committing the batch.
        let errorBatch = await new IndexWriter(testDbAdapter).createBatch(
          new URL(realm.url),
          virtualNetwork,
        );
        await errorBatch.updateEntry(mangoURL, {
          type: 'instance-error',
          error: {
            id: mangoURL.href,
            status: 500,
            title: 'synthetic test error',
            message: 'synthetic test error to verify tombstone clears it',
            additionalErrors: null,
          },
        });
        await errorBatch.done();

        let plantedRows = (await testDbAdapter.execute(
          `SELECT has_error, error_doc
             FROM boxel_index
             WHERE realm_url = $1 AND url = $2 AND type = 'instance'`,
          { bind: [realm.url, mangoURL.href] },
        )) as { has_error: boolean; error_doc: unknown }[];
        assert.strictEqual(plantedRows.length, 1, 'planted row is present');
        assert.true(
          plantedRows[0].has_error,
          'planted row carries has_error = true',
        );
        assert.ok(plantedRows[0].error_doc, 'planted row has an error_doc');

        // 2. Tombstone the URL.
        let tombstoneBatch = await new IndexWriter(testDbAdapter).createBatch(
          new URL(realm.url),
          virtualNetwork,
        );
        await tombstoneBatch.invalidate([mangoURL]);
        await tombstoneBatch.done();

        // 3. The resulting row must be tombstoned AND have the stale
        //    error state cleared, not preserved by the upsert.
        let postRows = (await testDbAdapter.execute(
          `SELECT is_deleted, has_error, error_doc
             FROM boxel_index
             WHERE realm_url = $1 AND url = $2 AND type = 'instance'`,
          { bind: [realm.url, mangoURL.href] },
        )) as {
          is_deleted: boolean;
          has_error: boolean;
          error_doc: unknown;
        }[];
        assert.strictEqual(postRows.length, 1, 'tombstone row is present');
        assert.true(postRows[0].is_deleted, 'row is marked is_deleted');
        assert.false(
          postRows[0].has_error,
          'tombstone clears has_error from prior errored state',
        );
        assert.strictEqual(
          postRows[0].error_doc,
          null,
          'tombstone clears error_doc from prior errored state',
        );
      });

      test('updateEntry refuses to write an instance-error entry with no error.message', async function (assert) {
        // Defense at the write boundary: a row with `has_error = true`
        // and `error_doc` that lacks a human-readable message is a
        // black hole for triage (the UI surface, the worker stderr,
        // and the DB all show nothing useful). Throw here so the
        // worker reservation can finalize against the per-job cap
        // instead of silently writing the unusable row.
        let batch = await new IndexWriter(testDbAdapter).createBatch(
          new URL(realm.url),
          virtualNetwork,
        );

        for (let badError of [
          undefined,
          {},
          { status: 500, additionalErrors: null },
          { message: '', status: 500, additionalErrors: null },
        ]) {
          await assert.rejects(
            batch.updateEntry(new URL(`${testRealm}mango.json`), {
              type: 'instance-error',
              // The cast is required because the type system already
              // forbids these shapes — the runtime guard exists for
              // the path where bad data slips past TypeScript.
              error: badError as never,
            }),
            /indexer refused instance-error entry/,
            `rejected error shape: ${JSON.stringify(badError)}`,
          );
        }
      });

      test('can incrementally index updated instance', async function (assert) {
        await realm.write(
          'mango.json',
          JSON.stringify({
            data: {
              attributes: {
                firstName: 'Mang-Mang',
              },
              meta: {
                adoptsFrom: {
                  module: rri('./person.gts'),
                  name: 'Person',
                },
              },
            },
          } as LooseSingleCardDocument),
        );

        let { data: result } = await searchCardsForTest(
          realm.realmIndexQueryEngine,
          {
            filter: {
              on: {
                module: rri(`${testRealm}person`),
                name: 'Person',
              },
              eq: { firstName: 'Mang-Mang' },
            },
          },
        );
        assert.strictEqual(result.length, 1, 'found updated document');
        assert.strictEqual(
          realm.realmIndexUpdater.stats.instancesIndexed,
          1,
          'indexed updated instance',
        );
      });

      test('changing the realm’s config, or deleting it, indexes the cards that link to it, with the new settings', async function (assert) {
        let instance = (
          name: string,
          relationships: Record<string, { links: { self: string } }> = {},
        ) =>
          JSON.stringify({
            data: {
              type: 'card',
              attributes: {},
              relationships,
              meta: { adoptsFrom: { module: './branch', name } },
            },
          });
        let config = (name: string, iconURL: string) =>
          JSON.stringify({
            data: {
              type: 'card',
              attributes: { cardInfo: { name }, iconURL },
              meta: {
                adoptsFrom: {
                  module: '@cardstack/base/realm-config',
                  name: 'RealmConfig',
                },
              },
            },
          });
        await realm.writeMany(
          new Map([
            ['realm.json', config('Harbor', 'https://i.test/a.png')],
            [
              'branch.gts',
              `
              import { contains, field, linksTo, realmInfo, CardDef, Component, StringField } from "@cardstack/base/card-api";
              import { RealmConfig } from "@cardstack/base/realm-config";
              import { bxl, jq } from "@cardstack/bxl";
              export class Branch extends CardDef {
                @field realmConfig = linksTo(() => RealmConfig, { ownRealm: true });
                @field office = contains(StringField, { computeVia: bxl(jq\`(.realmConfig.cardInfo.name // "Unnamed") + " office"\`) });
                @field icon = contains(StringField, { computeVia: bxl(jq\`.realmConfig.iconURL\`) });
              }
              export class Tour extends CardDef {
                @field stop = linksTo(() => Branch);
                @field stopName = contains(StringField, { computeVia: bxl\`Stop.Office\` });
                @field stopRealm = contains(StringField, { computeVia: bxl(jq\`.stop.realmConfig.cardInfo.name\`) });
              }
              export class Sign extends CardDef {
                static isolated = class Isolated extends Component<typeof this> {
                  get name() { return this.args.model[realmInfo]?.name; }
                  <template>Welcome to {{this.name}}</template>
                };
              }
            `,
            ],
            ['east.json', instance('Branch')],
            [
              'tour.json',
              instance('Tour', { stop: { links: { self: './east' } } }),
            ],
            ['sign.json', instance('Sign')],
          ]),
        );
        let rowOf = async (file: string) => {
          let [row] = (await testDbAdapter.execute(
            `SELECT pristine_doc, generation FROM boxel_index WHERE url = '${testRealm}${file}' AND type = 'instance'`,
            {
              coerceTypes: { pristine_doc: 'JSON' },
            },
          )) as unknown as {
            pristine_doc: LooseCardResource;
            generation: number;
          }[];
          return {
            attributes: row.pristine_doc.attributes!,
            generation: Number(row.generation),
          };
        };
        let east = (await rowOf('east.json')).attributes;
        assert.deepEqual(
          { office: east.office, icon: east.icon },
          { office: 'Harbor office', icon: 'https://i.test/a.png' },
        );
        let sign = await rowOf('sign.json');
        await settlePrerenderHtmlJobs(testDbAdapter, testRealm);
        let signHTML = await prerenderedHtmlRowFor(
          testDbAdapter,
          `${testRealm}sign.json`,
        );
        assert.true(
          signHTML!.isolated_html!.includes('Welcome to Harbor'),
          'the template reads the name',
        );
        assert.false(
          signHTML!.deps!.includes(`${testRealm}realm.json`),
          'a template’s read of the name is not a dependency',
        );

        await realm.write(
          'realm.json',
          config('Airport', 'https://i.test/a.png'),
        );

        assert.strictEqual(
          (await rowOf('east.json')).attributes.office,
          'Airport office',
        );
        let { stopName, stopRealm } = (await rowOf('tour.json')).attributes;
        assert.deepEqual(
          { stopName, stopRealm },
          { stopName: 'Airport office', stopRealm: 'Airport' },
        );
        assert.strictEqual(
          (await rowOf('sign.json')).generation,
          sign.generation,
          'a card that doesn’t link to the config isn’t indexed again',
        );

        await realm.write(
          'realm.json',
          config('Airport', 'https://i.test/b.png'),
        );

        assert.strictEqual(
          (await rowOf('east.json')).attributes.icon,
          'https://i.test/b.png',
          'a setting other than the name is current too',
        );
        assert.false(
          (await realm.operationCore.readFileAsText('east.json'))!.includes(
            'realmConfig',
          ),
          'the card’s file doesn’t hold the link',
        );

        await realm.delete('realm.json');

        assert.strictEqual(
          (await rowOf('east.json')).attributes.office,
          'Unnamed office',
        );
        assert.strictEqual(
          (await rowOf('tour.json')).attributes.stopRealm,
          null,
        );
      });

      test('a linked card’s computed field reads its realm’s name when only the card linking to it is indexed', async function (assert) {
        let instance = (
          name: string,
          relationships: Record<string, { links: { self: string } }> = {},
        ) =>
          JSON.stringify({
            data: {
              type: 'card',
              attributes: {},
              relationships,
              meta: { adoptsFrom: { module: './office', name } },
            },
          });
        await realm.writeMany(
          new Map([
            [
              'realm.json',
              JSON.stringify({
                data: {
                  type: 'card',
                  attributes: { cardInfo: { name: 'Harbor' } },
                  meta: {
                    adoptsFrom: {
                      module: '@cardstack/base/realm-config',
                      name: 'RealmConfig',
                    },
                  },
                },
              }),
            ],
            [
              'office.gts',
              `
              import { contains, field, linksTo, realmInfo, CardDef, Component, StringField } from "@cardstack/base/card-api";
              export class Office extends CardDef {
                @field sign = contains(StringField, {
                  computeVia: function (this: Office) { return this[realmInfo]?.name ?? 'NO NAME'; },
                });
              }
              export class Tour extends CardDef {
                @field stop = linksTo(() => Office);
                @field stopSign = contains(StringField, {
                  computeVia: function (this: Tour) { return this.stop?.sign; },
                });
                static isolated = class Isolated extends Component<typeof this> {
                  <template>Stops at {{@model.stop.sign}}</template>
                };
              }
            `,
            ],
            ['office.json', instance('Office')],
          ]),
        );

        // On its own, so that nothing in the pass indexes the office.
        await realm.write(
          'tour.json',
          instance('Tour', { stop: { links: { self: './office' } } }),
        );

        let [row] = (await testDbAdapter.execute(
          `SELECT pristine_doc FROM boxel_index WHERE url = '${testRealm}tour.json' AND type = 'instance'`,
          { coerceTypes: { pristine_doc: 'JSON' } },
        )) as unknown as { pristine_doc: LooseCardResource }[];
        assert.strictEqual(row.pristine_doc.attributes!.stopSign, 'Harbor');
        await settlePrerenderHtmlJobs(testDbAdapter, testRealm);
        let html = await prerenderedHtmlRowFor(
          testDbAdapter,
          `${testRealm}tour.json`,
        );
        assert.true(
          html!.isolated_html!.includes('Stops at Harbor'),
          'the prerendered HTML has the name too',
        );
      });

      test("an incremental job records its write's time to queryable, queue wait included", async function (assert) {
        let { blocker, release } = await startIndexingGroupBlocker();
        let heldMs: number;
        let jobId: number;
        try {
          let update = realm.realmIndexUpdater.update(
            [new URL(`${testRealm}mango`)],
            { clientRequestId: 'write-to-queryable' },
          );
          jobId = (await waitUntil(
            async () => {
              let [row] = (await testDbAdapter.execute(
                `SELECT id FROM jobs
                  WHERE job_type = 'incremental-index'
                    AND (concurrency_group = $1 OR lane_family = $1)
                    AND status = 'unfulfilled'`,
                { bind: [`indexing:${realm.url}`] },
              )) as { id: number }[];
              return row?.id;
            },
            {
              timeout: 3000,
              interval: 50,
              timeoutMessage: 'expected a pending incremental job',
            },
          )) as number;
          // The write's job waits behind the blocker for this long at least.
          let heldFrom = Date.now();
          await new Promise((resolve) => setTimeout(resolve, 1000));
          heldMs = Date.now() - heldFrom;
          release.fulfill();
          await Promise.all([blocker.done, update]);
        } finally {
          release.fulfill();
        }
        let [job] = (await testDbAdapter.execute(
          `SELECT result, created_at, finished_at FROM jobs WHERE id = $1`,
          { bind: [jobId] },
        )) as {
          result: {
            phaseTimings?: { enqueueToCommitMs?: number; visitLoopMs?: number };
            queueClaim?: { queueWaitMs?: number };
          };
          created_at: string;
          finished_at: string;
        }[];
        let enqueueToCommitMs = job.result.phaseTimings
          ?.enqueueToCommitMs as number;
        assert.true(
          enqueueToCommitMs >=
            heldMs + (job.result.phaseTimings?.visitLoopMs as number),
          `enqueueToCommitMs (${enqueueToCommitMs}) counts the ${heldMs} ms the job waited in the queue and its visits (${job.result.phaseTimings?.visitLoopMs} ms)`,
        );
        assert.true(
          enqueueToCommitMs >= (job.result.queueClaim?.queueWaitMs as number),
          `enqueueToCommitMs (${enqueueToCommitMs}) holds the queue wait the claim measured (${job.result.queueClaim?.queueWaitMs})`,
        );
        let jobWallMs =
          new Date(job.finished_at).getTime() -
          new Date(job.created_at).getTime();
        assert.true(
          enqueueToCommitMs <= jobWallMs + 50,
          `enqueueToCommitMs (${enqueueToCommitMs}) ends before the job finished (${jobWallMs} ms after its enqueue)`,
        );
      });

      test('burst incremental updates coalesce into one pending canonical job payload', async function (assert) {
        let { blocker, release } = await startIndexingGroupBlocker();
        try {
          let update1 = realm.realmIndexUpdater.update(
            [new URL(`${testRealm}mango`)],
            {
              clientRequestId: 'burst-1',
            },
          );
          let update2 = realm.realmIndexUpdater.update(
            [new URL(`${testRealm}vangogh`), new URL(`${testRealm}post-1`)],
            { clientRequestId: 'burst-2' },
          );

          let expectedUrls = [
            `${testRealm}mango`,
            `${testRealm}post-1`,
            `${testRealm}vangogh`,
          ];
          let row = (await waitUntil(
            async () => {
              let rows = (await testDbAdapter.execute(
                `SELECT id, priority, args
             FROM jobs
             WHERE job_type = 'incremental-index'
               AND (concurrency_group = $1 OR lane_family = $1)
               AND status = 'unfulfilled'`,
                { bind: [`indexing:${realm.url}`] },
              )) as {
                id: number;
                priority: number;
                args: {
                  changes: { url: string; operation: 'update' | 'delete' }[];
                };
              }[];
              if (rows.length !== 1) {
                return undefined;
              }
              let urls = rows[0].args.changes
                .map((change) => change.url)
                .sort();
              return urls.length === expectedUrls.length &&
                urls.every((url, i) => url === expectedUrls[i])
                ? rows[0]
                : undefined;
            },
            {
              timeout: 3000,
              interval: 50,
              timeoutMessage:
                'expected exactly one pending incremental canonical job with all coalesced URLs',
            },
          )) as {
            id: number;
            priority: number;
            args: {
              changes: { url: string; operation: 'update' | 'delete' }[];
            };
          };

          let urls = row.args.changes.map((change) => change.url).sort();
          assert.deepEqual(
            urls,
            expectedUrls,
            'pending canonical incremental args include union of burst invalidations',
          );
          assert.strictEqual(
            row.priority,
            userInitiatedPriority,
            'incremental indexing enqueues canonical pending job at user-initiated priority',
          );

          release.fulfill();
          await Promise.all([blocker.done, update1, update2]);
        } finally {
          release.fulfill();
        }
      });

      test('mixed incremental operations coalesce with delete dominance in pending canonical payload', async function (assert) {
        let { blocker, release } = await startIndexingGroupBlocker();
        try {
          let update = realm.realmIndexUpdater.update(
            [new URL(`${testRealm}mango`)],
            {
              clientRequestId: 'mixed-update',
            },
          );
          let remove = realm.realmIndexUpdater.update(
            [new URL(`${testRealm}mango`)],
            {
              delete: true,
              clientRequestId: 'mixed-delete',
            },
          );

          // Both enqueues coalesce into a single pending job, but they land in
          // two steps: `mixed-update` publishes the job (changes carry
          // operation `update`), then `mixed-delete` joins and merges its
          // delete in. Waiting for `rows.length === 1` alone races that second
          // step — the poll can observe the update-only job before the delete
          // has been folded in and read a spurious `update`. The job's
          // `coalescedCallers` records one entry per joined caller, so gate on
          // both clientRequestIds being present: that proves the delete has
          // coalesced before we assert which operation won. Dominance stays
          // under test — were it broken, `mixed-delete` would still merge (both
          // callers present) yet leave the change as `update`, failing the
          // assertion below rather than the wait.
          let row = (await waitUntil(
            async () => {
              let rows = (await testDbAdapter.execute(
                `SELECT args
             FROM jobs
             WHERE job_type = 'incremental-index'
               AND (concurrency_group = $1 OR lane_family = $1)
               AND status = 'unfulfilled'`,
                { bind: [`indexing:${realm.url}`] },
              )) as {
                args: {
                  changes: { url: string; operation: 'update' | 'delete' }[];
                  coalescedCallers?: { clientRequestId: string | null }[];
                };
              }[];
              if (rows.length !== 1) {
                return undefined;
              }
              let clientRequestIds = new Set(
                (rows[0].args.coalescedCallers ?? []).map(
                  (caller) => caller.clientRequestId,
                ),
              );
              let bothCoalesced =
                clientRequestIds.has('mixed-update') &&
                clientRequestIds.has('mixed-delete');
              return bothCoalesced ? rows[0] : undefined;
            },
            {
              timeout: 3000,
              interval: 50,
              timeoutMessage:
                'expected one pending incremental job carrying both the update and delete callers during mixed-op burst',
            },
          )) as {
            args: {
              changes: { url: string; operation: 'update' | 'delete' }[];
            };
          };

          let operationByUrl = new Map(
            row.args.changes.map((change) => [change.url, change.operation]),
          );
          assert.strictEqual(
            operationByUrl.get(`${testRealm}mango`),
            'delete',
            'delete dominates update for same URL in canonical pending payload',
          );

          release.fulfill();
          await Promise.all([blocker.done, update, remove]);
        } finally {
          release.fulfill();
        }
      });

      test('pending incremental followed by full index keeps separate pending jobs by type', async function (assert) {
        let { blocker, release } = await startIndexingGroupBlocker();
        try {
          let incremental = realm.realmIndexUpdater.update(
            [new URL(`${testRealm}mango`)],
            { clientRequestId: 'mixed-types-incremental' },
          );
          let full = realm.realmIndexUpdater.fullIndex();

          let rows = (await waitUntil(
            async () => {
              let rows = (await testDbAdapter.execute(
                `SELECT job_type
             FROM jobs
             WHERE (concurrency_group = $1 OR lane_family = $1)
               AND status = 'unfulfilled'
               AND job_type IN ('incremental-index', 'from-scratch-index')`,
                { bind: [`indexing:${realm.url}`] },
              )) as { job_type: string }[];
              return rows.length === 2 ? rows : undefined;
            },
            {
              timeout: 3000,
              interval: 50,
              timeoutMessage:
                'expected separate pending incremental/from-scratch jobs',
            },
          )) as { job_type: string }[];

          assert.deepEqual(
            rows.map((row) => row.job_type).sort(),
            ['from-scratch-index', 'incremental-index'],
            'mixed indexing job types remain separate pending jobs',
          );

          release.fulfill();
          await Promise.all([blocker.done, incremental, full]);
        } finally {
          release.fulfill();
        }
      });

      test('realm.indexing waits for all queued indexing operations', async function (assert) {
        let { blocker, release } = await startIndexingGroupBlocker();
        try {
          let incremental = realm.realmIndexUpdater.update(
            [new URL(`${testRealm}mango`)],
            { clientRequestId: 'indexing-race-incremental' },
          );
          let indexingDuringIncremental = realm.indexing();
          let full = realm.realmIndexUpdater.fullIndex();
          let indexingAfterFull = realm.indexing();
          let indexingDuringIncrementalResolved = false;
          let indexingAfterFullResolved = false;
          indexingDuringIncremental?.then(() => {
            indexingDuringIncrementalResolved = true;
          });
          indexingAfterFull?.then(() => {
            indexingAfterFullResolved = true;
          });

          assert.ok(
            indexingDuringIncremental,
            'indexing promise is exposed for the first queued operation',
          );
          assert.ok(
            indexingAfterFull,
            'indexing promise is exposed for the later queued operation',
          );

          release.fulfill();
          await Promise.all([
            blocker.done,
            incremental,
            full,
            indexingDuringIncremental,
            indexingAfterFull,
          ]);
          assert.true(
            indexingDuringIncrementalResolved,
            'indexing promise captured before a later queued operation still resolves',
          );
          assert.true(
            indexingAfterFullResolved,
            'indexing promise captured after the later queued operation resolves too',
          );
        } finally {
          release.fulfill();
        }
      });

      test('realm.incrementalIndexing does not block on a queued from-scratch job', async function (assert) {
        // Regression: the realm write-path gate uses incrementalIndexing(),
        // not indexing(). A from-scratch job sitting in the queue (e.g.
        // behind a system-wide reindex storm) must not block PATCHes — it
        // has no file/index race with realm-server writes, and can be queued
        // for hours.
        let { blocker, release } = await startIndexingGroupBlocker();
        try {
          let full = realm.realmIndexUpdater.fullIndex();

          await waitUntil(
            async () => {
              let rows = (await testDbAdapter.execute(
                `SELECT id
               FROM jobs
               WHERE concurrency_group = $1
                 AND status = 'unfulfilled'
                 AND job_type = 'from-scratch-index'`,
                { bind: [`indexing:${realm.url}`] },
              )) as { id: number }[];
              return rows.length === 1 ? rows[0] : undefined;
            },
            {
              timeout: 3000,
              interval: 50,
              timeoutMessage: 'expected one pending from-scratch job',
            },
          );

          assert.ok(
            realm.realmIndexUpdater.indexing(),
            'indexing() still tracks the queued from-scratch (callers wanting "all settled" semantics rely on this)',
          );
          assert.strictEqual(
            realm.realmIndexUpdater.incrementalIndexing(),
            undefined,
            'incrementalIndexing() returns undefined while only a from-scratch job is queued',
          );

          release.fulfill();
          await Promise.all([blocker.done, full]);
        } finally {
          release.fulfill();
        }
      });

      test('realm.incrementalIndexing tracks only the incremental when both incremental and from-scratch are queued', async function (assert) {
        let { blocker, release } = await startIndexingGroupBlocker();
        try {
          let incremental = realm.realmIndexUpdater.update(
            [new URL(`${testRealm}mango`)],
            { clientRequestId: 'indexing-mixed-incremental' },
          );
          let full = realm.realmIndexUpdater.fullIndex();

          // Wait until both jobs are pending so the queue state is stable.
          await waitUntil(
            async () => {
              let rows = (await testDbAdapter.execute(
                `SELECT job_type
               FROM jobs
               WHERE (concurrency_group = $1 OR lane_family = $1)
                 AND status = 'unfulfilled'
                 AND job_type IN ('incremental-index', 'from-scratch-index')`,
                { bind: [`indexing:${realm.url}`] },
              )) as { job_type: string }[];
              return rows.length === 2 ? rows : undefined;
            },
            {
              timeout: 3000,
              interval: 50,
              timeoutMessage:
                'expected one pending incremental and one pending from-scratch',
            },
          );

          let incrementalGate = realm.realmIndexUpdater.incrementalIndexing();
          assert.ok(
            incrementalGate,
            'incrementalIndexing() exposes a promise driven by the incremental',
          );

          release.fulfill();
          await Promise.all([blocker.done, incremental, incrementalGate]);

          // After the incremental drains, the from-scratch may still be
          // running; incrementalIndexing() should already be resolved while
          // indexing() continues to track the from-scratch.
          assert.strictEqual(
            realm.realmIndexUpdater.incrementalIndexing(),
            undefined,
            'incrementalIndexing() returns undefined after the incremental drains, regardless of from-scratch state',
          );

          await full;
        } finally {
          release.fulfill();
        }
      });

      test('burst full-index requests dedupe to one pending canonical from-scratch job', async function (assert) {
        let { blocker, release } = await startIndexingGroupBlocker();
        try {
          let full1 = realm.realmIndexUpdater.fullIndex();
          let full2 = realm.realmIndexUpdater.fullIndex();

          let row = (await waitUntil(
            async () => {
              let rows = (await testDbAdapter.execute(
                `SELECT id, job_type
               FROM jobs
               WHERE concurrency_group = $1
                 AND status = 'unfulfilled'
                 AND job_type = 'from-scratch-index'`,
                { bind: [`indexing:${realm.url}`] },
              )) as { id: number; job_type: string }[];
              return rows.length === 1 ? rows[0] : undefined;
            },
            {
              timeout: 3000,
              interval: 50,
              timeoutMessage:
                'expected one pending canonical from-scratch job during full-index burst',
            },
          )) as {
            id: number;
            job_type: string;
          };
          assert.strictEqual(
            row.job_type,
            'from-scratch-index',
            'canonical pending full-index job remains from-scratch',
          );

          release.fulfill();
          await Promise.all([blocker.done, full1, full2]);
        } finally {
          release.fulfill();
        }
      });

      test('can recover from a card error after error is removed from card source', async function (assert) {
        // introduce errors into 2 cards and observe that invalidation doesn't
        // blindly invalidate all cards are in an error state
        await realm.write(
          'pet.gts',
          `
          import { contains, field, CardDef } from "@cardstack/base/card-api";
          import StringField from "@cardstack/base/string";
          export class Pet extends CardDef {
            @field firstName = contains(StringField);
          }
          throw new Error('boom!');
        `,
        );
        await realm.write(
          'person.gts',
          `
          // syntax error
          export class Intentionally Thrown Error {}
        `,
        );
        await settlePrerenderHtmlJobs(testDbAdapter, realm.url);
        let { data: result } = await searchCardsForTest(
          realm.realmIndexQueryEngine,
          {
            filter: {
              type: {
                module: rri(`${testRealm}person`),
                name: 'Person',
              },
            },
          },
        );
        assert.deepEqual(
          result,
          [],
          'the broken type results in no instance results',
        );
        await realm.write(
          'person.gts',
          `
          import { contains, field, CardDef } from "@cardstack/base/card-api";
          import StringField from "@cardstack/base/string";

          export class Person extends CardDef {
            @field firstName = contains(StringField);
          }
        `,
        );
        await settlePrerenderHtmlJobs(testDbAdapter, realm.url);
        result = (
          await searchCardsForTest(realm.realmIndexQueryEngine, {
            filter: {
              type: {
                module: rri(`${testRealm}person`),
                name: 'Person',
              },
            },
          })
        ).data;
        assert.strictEqual(
          result.length,
          2,
          'correct number of instances returned',
        );
      });

      test('expands file deps using module cache for file defs', async function (assert) {
        await realm.write(
          'filedef-helper.gts',
          `
          export function buildName(name: string) {
            return name.toUpperCase();
          }
        `,
        );

        await realm.write(
          'filedef-mismatch.gts',
          `
          import { FileDef as BaseFileDef } from "@cardstack/base/file-api";
          import { buildName } from "./filedef-helper";

          export class FileDef extends BaseFileDef {
            static async extractAttributes(url: string) {
              let name = new URL(url).pathname.split('/').pop() ?? url;
              return { name: buildName(name) };
            }
          }
        `,
        );

        let visibility = await realm.visibility();
        assert.strictEqual(visibility, 'public', 'realm is public');

        let fileDefAlias = `${testRealm}filedef-mismatch`;
        let helperUrl = `${testRealm}filedef-helper`;
        let definitionLookup = (testRealmServer?.testRealmServer as any)
          ?.definitionLookup as DefinitionLookup | undefined;
        if (definitionLookup) {
          await definitionLookup.lookupDefinition({
            module: rri(fileDefAlias),
            name: 'FileDef',
          });
        } else {
          assert.ok(false, 'definition lookup is available');
        }

        let moduleRows = (await testDbAdapter.execute(
          `SELECT url, file_alias, deps, cache_scope, auth_user_id, resolved_realm_url
         FROM modules
         WHERE url = $1 OR file_alias = $1`,
          {
            bind: [fileDefAlias],
            coerceTypes: { deps: 'JSON' },
          },
        )) as {
          url: string;
          file_alias: string | null;
          deps: string[] | string | null;
          cache_scope: string | null;
          auth_user_id: string | null;
          resolved_realm_url: string | null;
        }[];
        assert.ok(
          moduleRows.length > 0,
          'module cache entry exists for file def',
        );
        assert.strictEqual(
          moduleRows[0]?.url,
          `${fileDefAlias}.gts`,
          'module cache entry URL matches file def module URL',
        );
        assert.strictEqual(
          moduleRows[0]?.file_alias,
          fileDefAlias,
          'module cache entry file_alias matches file def alias',
        );
        let moduleDeps = moduleRows[0]?.deps;
        assert.ok(Array.isArray(moduleDeps), 'module cache deps are an array');
        assert.ok(
          moduleDeps?.includes(helperUrl),
          'module cache deps include helper module',
        );
        assert.strictEqual(
          moduleRows[0]?.cache_scope,
          'public',
          'module cache entry uses public scope',
        );
        assert.strictEqual(
          moduleRows[0]?.auth_user_id,
          '',
          'module cache entry uses empty auth_user_id for public scope',
        );
        assert.strictEqual(
          moduleRows[0]?.resolved_realm_url,
          `${testRealm}`,
          'module cache entry uses resolved realm URL',
        );
        let moduleQueryRows = (await testDbAdapter.execute(
          `SELECT url FROM modules
         WHERE resolved_realm_url = $1
           AND cache_scope = $2
           AND auth_user_id = $3
           AND (url = $4 OR file_alias = $4)`,
          {
            bind: [`${testRealm}`, 'public', '', fileDefAlias],
          },
        )) as { url: string }[];
        assert.ok(
          moduleQueryRows.length > 0,
          'module cache entry is returned for indexer query context',
        );

        if (definitionLookup) {
          let moduleEntries = await definitionLookup.getCachedDefinitionsBatch({
            moduleUrls: [fileDefAlias],
            cacheScope: 'public',
            authUserId: '',
            resolvedRealmURL: `${testRealm}`,
          });
          assert.ok(
            moduleEntries[fileDefAlias],
            'definition lookup can read module cache entry',
          );
        } else {
          assert.ok(false, 'definition lookup is available');
        }

        await realm.write('random-file.mismatch', 'mismatch content updated');

        let rows = (await testDbAdapter.execute(
          `SELECT deps FROM boxel_index WHERE url = '${testRealm}random-file.mismatch' AND type = 'file'`,
        )) as { deps: string[] | string | null }[];
        let rawDeps = rows[0]?.deps ?? [];
        let deps = Array.isArray(rawDeps)
          ? rawDeps
          : typeof rawDeps === 'string'
            ? JSON.parse(rawDeps)
            : [];
        assert.ok(
          deps.includes(`${testRealm}filedef-mismatch`),
          'deps include filedef module',
        );
        assert.ok(
          deps.includes(`${testRealm}filedef-helper`),
          `deps include helper module (deps: ${JSON.stringify(deps)})`,
        );
      });

      test('the full-realm module pre-warm sweep runs on the from-scratch-spawned prerender job but not on incrementals', async function (assert) {
        // `fancy-person.gts` is an orphan card module: it defines a CardDef
        // (FancyPerson) but no instance adopts it and no other module
        // imports it. Because nothing ever invalidates it, the only code
        // path that can land it in the module cache is the realm-wide
        // pre-warm sweep — which runs on the prerender_html job a from-scratch
        // index spawns, and is skipped on incremental-spawned prerender jobs.
        // Its presence in the `modules` table is therefore a deterministic
        // signal of whether the sweep ran.
        let orphanAlias = `${testRealm}fancy-person`;

        async function isCached(moduleAlias: string): Promise<boolean> {
          let rows = (await testDbAdapter.execute(
            `SELECT url FROM modules WHERE url = $1 OR file_alias = $1`,
            { bind: [moduleAlias] },
          )) as { url: string }[];
          return rows.length > 0;
        }

        // The realm was from-scratch indexed during setup, and its spawned
        // prerender job (drained before the template snapshot) ran the
        // realm-wide sweep, warming every card module — including the orphan
        // that no instance references.
        await settlePrerenderHtmlJobs(testDbAdapter, realm.url);
        assert.true(
          await isCached(orphanAlias),
          'the from-scratch-spawned prerender job caches the orphan module via the full-realm sweep',
        );

        // Clear the cache, then run an incremental on an unrelated instance.
        // The incremental-spawned prerender job has no realm-wide sweep, and
        // the orphan is neither rendered nor a dependency of the change, so it
        // does not come back — only the realm-wide sweep (from-scratch) would
        // re-cache a module that no instance consumes.
        await testDbAdapter.execute('DELETE FROM modules');
        // Baseline the HTML channel before the write so the settle below waits
        // for the job this incremental spawns (fire-and-forget enqueue),
        // rather than racing ahead past the already-resolved template jobs.
        let prerenderBaseline = await maxPrerenderHtmlJobId(
          testDbAdapter,
          realm.url,
        );
        await realm.write(
          'vangogh.json',
          JSON.stringify({
            data: {
              attributes: { firstName: 'Van Gogh', hourlyRate: 51 },
              meta: {
                adoptsFrom: { module: rri('./person'), name: 'Person' },
              },
            },
          }),
        );
        // Drain the incremental-spawned prerender job so its renders have had
        // every chance to touch the cache: it re-warms only what vangogh
        // consumes (Person), never the orphan.
        await settlePrerenderHtmlJobs(testDbAdapter, realm.url, {
          afterJobId: prerenderBaseline,
        });
        assert.false(
          await isCached(orphanAlias),
          'incremental skips the full-realm sweep, leaving the orphan module uncached',
        );
      });

      test('propagates module errors to dependent instances and recovers after missing modules are added', async function (assert) {
        await testDbAdapter.execute('DELETE FROM modules');

        await realm.write(
          'deep-card.json',
          JSON.stringify({
            data: {
              attributes: {
                middle: {
                  leaf: {
                    value: 'Root',
                  },
                },
              },
              meta: {
                adoptsFrom: {
                  module: rri('./deep-card'),
                  name: 'DeepCard',
                },
              },
            },
          } as LooseSingleCardDocument),
        );

        await settlePrerenderHtmlJobs(testDbAdapter, realm.url);
        let brokenInstance = await realm.realmIndexQueryEngine.instance(
          new URL(`${testRealm}deep-card`),
        );
        assert.strictEqual(
          brokenInstance?.type,
          'instance-error',
          'instance is in an error state when DeepCard module is missing',
        );
        if (brokenInstance?.type === 'instance-error') {
          assert.ok(
            brokenInstance.error.deps?.includes(`${testRealm}deep-card`),
            'error deps include missing DeepCard module',
          );
        } else {
          assert.ok(false, 'expected instance error details');
        }

        await realm.write(
          'deep-card.gts',
          `
          import { contains, field, CardDef } from "@cardstack/base/card-api";
          import { MiddleField } from "./middle-field";

          export class DeepCard extends CardDef {
            @field middle = contains(MiddleField);
          }
        `,
        );

        await settlePrerenderHtmlJobs(testDbAdapter, realm.url);
        brokenInstance = await realm.realmIndexQueryEngine.instance(
          new URL(`${testRealm}deep-card`),
        );
        assert.strictEqual(
          brokenInstance?.type,
          'instance-error',
          'instance is in an error state when MiddleField module is missing',
        );
        if (brokenInstance?.type === 'instance-error') {
          let additionalErrors = Array.isArray(
            brokenInstance.error.additionalErrors,
          )
            ? brokenInstance.error.additionalErrors
            : [];
          assert.ok(
            additionalErrors.some((error: { message?: string }) =>
              String(error.message ?? '').includes('middle-field'),
            ),
            'missing MiddleField details are included in dependency errors',
          );
        } else {
          assert.ok(false, 'expected instance error details');
        }

        try {
          await searchCardsForTest(realm.realmIndexQueryEngine, {
            filter: {
              on: {
                module: rri(`${testRealm}deep-card`),
                name: 'DeepCard',
              },
              eq: { 'middle.leaf.value': 'Root' },
            },
          });
        } catch (_error) {
          // definition lookup errors are expected while dependencies are missing
        }

        let definitionLookup = (testRealmServer?.testRealmServer as any)
          ?.definitionLookup as DefinitionLookup | undefined;
        if (!definitionLookup) {
          assert.ok(false, 'definition lookup is available');
        } else {
          let deepModuleEntry = await definitionLookup.getCachedDefinitions(
            `${testRealm}deep-card`,
          );
          assert.strictEqual(
            deepModuleEntry?.error?.type,
            'module-error',
            'deep-card module error is cached',
          );
          if (deepModuleEntry?.error?.error) {
            let additionalErrors = Array.isArray(
              deepModuleEntry.error.error.additionalErrors,
            )
              ? deepModuleEntry.error.error.additionalErrors
              : [];
            assert.ok(
              additionalErrors.some((error: { message?: string }) =>
                String(error.message ?? '').includes('middle-field'),
              ),
              'deep-card module error includes middle-field error details',
            );
          } else {
            assert.ok(false, 'expected deep-card module error details');
          }

          await realm.write(
            'middle-field.gts',
            `
          import { contains, field, FieldDef } from "@cardstack/base/card-api";
          import { LeafField } from "./leaf-field";

          export class MiddleField extends FieldDef {
            @field leaf = contains(LeafField);
          }
        `,
          );

          try {
            await definitionLookup.lookupDefinition({
              module: rri(`${testRealm}middle-field`),
              name: 'MiddleField',
            });
          } catch (_error) {
            // expected while dependencies are missing
          }

          await settlePrerenderHtmlJobs(testDbAdapter, realm.url);
          brokenInstance = await realm.realmIndexQueryEngine.instance(
            new URL(`${testRealm}deep-card`),
          );
          assert.strictEqual(
            brokenInstance?.type,
            'instance-error',
            'instance is in an error state when LeafField module is missing',
          );
          if (brokenInstance?.type === 'instance-error') {
            let additionalErrors = Array.isArray(
              brokenInstance.error.additionalErrors,
            )
              ? brokenInstance.error.additionalErrors
              : [];
            assert.ok(
              additionalErrors.some((error: { message?: string }) =>
                String(error.message ?? '').includes('leaf-field'),
              ),
              'missing LeafField details are included in dependency errors',
            );
          } else {
            assert.ok(false, 'expected instance error details');
          }

          try {
            await searchCardsForTest(realm.realmIndexQueryEngine, {
              filter: {
                on: {
                  module: rri(`${testRealm}deep-card`),
                  name: 'DeepCard',
                },
                eq: { 'middle.leaf.value': 'Root' },
              },
            });
          } catch (_error) {
            // definition lookup errors are expected while dependencies are missing
          }

          deepModuleEntry = await definitionLookup.getCachedDefinitions(
            `${testRealm}deep-card`,
          );
          if (deepModuleEntry?.error?.error) {
            let additionalErrors = Array.isArray(
              deepModuleEntry.error.error.additionalErrors,
            )
              ? deepModuleEntry.error.error.additionalErrors
              : [];
            assert.ok(
              additionalErrors.some((error: { message?: string }) =>
                String(error.message ?? '').includes('leaf-field'),
              ),
              'deep-card module error includes leaf-field error details',
            );
          } else {
            assert.ok(false, 'expected deep-card module error details');
          }

          let middleModuleEntry = await definitionLookup.getCachedDefinitions(
            `${testRealm}middle-field`,
          );
          assert.strictEqual(
            middleModuleEntry?.error?.type,
            'module-error',
            'middle-field module error is cached',
          );
          if (middleModuleEntry?.error?.error) {
            let additionalErrors = Array.isArray(
              middleModuleEntry.error.error.additionalErrors,
            )
              ? middleModuleEntry.error.error.additionalErrors
              : [];
            assert.ok(
              additionalErrors.some((error: { message?: string }) =>
                String(error.message ?? '').includes('leaf-field'),
              ),
              'middle-field module error includes leaf-field error details',
            );
          } else {
            assert.ok(false, 'expected middle-field module error details');
          }
        }

        await realm.write(
          'leaf-field.gts',
          `
          import { contains, field, FieldDef } from "@cardstack/base/card-api";
          import StringField from "@cardstack/base/string";

          export class LeafField extends FieldDef {
            @field value = contains(StringField);
          }
        `,
        );

        let healedInstance = await realm.realmIndexQueryEngine.instance(
          new URL(`${testRealm}deep-card`),
        );
        assert.strictEqual(
          healedInstance?.type,
          'instance',
          'instance is repaired when missing module is added',
        );
        let rows = (await testDbAdapter.execute(
          `SELECT error_doc IS NULL AS is_sql_null
         FROM boxel_index
         WHERE realm_url = '${testRealm}'
           AND (
             url = '${testRealm}deep-card.json'
             OR file_alias = '${testRealm}deep-card'
           )
           AND type = 'instance'`,
        )) as { is_sql_null: boolean }[];
        assert.strictEqual(
          rows.length,
          1,
          'index row exists for deep-card instance',
        );
        assert.true(
          rows[0].is_sql_null,
          'error_doc is SQL NULL after recovery',
        );
      });

      test('handles babel duplicate-export error in a consumed module without crashing', async function (assert) {
        await testDbAdapter.execute('DELETE FROM modules');

        // The consumed module has the same top-level class declared twice.
        // Babel rejects this with "Identifier 'X' has already been declared" —
        // this is the exact failure shape we see in staging job 388477 against
        // crypto-portfolio.gts.
        await realm.write(
          'address.gts',
          `
          import { contains, field, FieldDef } from "@cardstack/base/card-api";
          import StringField from "@cardstack/base/string";
          export class AddressField extends FieldDef {
            @field address = contains(StringField);
          }
          // duplicate top-level declaration — Babel parse error
          export class AddressField extends FieldDef {
            @field other = contains(StringField);
          }
        `,
        );

        await realm.write(
          'trade.json',
          JSON.stringify({
            data: {
              attributes: {
                title: 'Trade card depending on broken AddressField module',
              },
              meta: {
                adoptsFrom: {
                  module: rri('./address'),
                  name: 'AddressField',
                },
              },
            },
          } as LooseSingleCardDocument),
        );

        // Instance should be in an error state, not stale / missing.
        let entry = await realm.realmIndexQueryEngine.instance(
          new URL(`${testRealm}trade`),
        );
        assert.strictEqual(
          entry?.type,
          'instance-error',
          'instance is in error state when its consumed module has a Babel parse error',
        );
        if (entry?.type === 'instance-error') {
          let combinedMessages = [
            String(entry.error.message ?? ''),
            ...(Array.isArray(entry.error.additionalErrors)
              ? entry.error.additionalErrors.map((e: { message?: string }) =>
                  String(e?.message ?? ''),
                )
              : []),
          ].join(' || ');
          assert.ok(
            combinedMessages.includes('already been declared'),
            `error chain mentions the duplicate declaration. saw: ${combinedMessages}`,
          );
          assert.ok(
            entry.error.deps?.some((d) => d.includes('address')),
            'error deps include the broken module',
          );
        }

        // The broken module file lands in boxel_index as a healthy `file`
        // row (has_error=false), not as a `file-error`. fileExtract's
        // metadata-level parse succeeds on the module — the duplicate-
        // declaration only blows up in full Babel transform during card
        // render. The compilation failure surfaces on the consumer card's
        // error doc (asserted above), not on the module's own file row.
        // Pin the current behavior so a future change to where module
        // errors are recorded surfaces here rather than silently
        // downstream.
        let moduleRows = (await testDbAdapter.execute(
          `SELECT type, has_error
             FROM boxel_index
            WHERE realm_url = '${testRealm}'
              AND (
                url = '${testRealm}address.gts'
                OR file_alias = '${testRealm}address'
              )`,
        )) as { type: string; has_error: boolean | null }[];
        assert.strictEqual(
          moduleRows.length,
          1,
          'broken module has exactly one row in boxel_index',
        );
        assert.strictEqual(
          moduleRows[0].type,
          'file',
          'broken module is indexed as a `file` row (not `file-error`) — see comment',
        );
        assert.notOk(
          moduleRows[0].has_error,
          'broken module file row currently has has_error=false — see comment',
        );
      });
    });

    module('additive writes', function (hooks) {
      let realm: Realm;
      let testRealmServer: TestRealmServerResult | undefined;

      async function depsFor(
        url: string,
        type: 'instance' | 'file' = 'instance',
      ): Promise<string[]> {
        return depsForIndexEntry(testDbAdapter, url, type);
      }

      // The generation a card's HTML was last rendered at, read once the
      // realm's prerender channel has settled. A consumer that only renders
      // a changed card is re-rendered by the prerender-html job rather than
      // re-indexed, so its HTML generation — not its index row — is what
      // shows it was invalidated.
      async function renderedGenerationFor(url: string, afterJobId?: number) {
        await settlePrerenderHtmlJobs(
          testDbAdapter,
          realm.url,
          afterJobId !== undefined ? { afterJobId } : undefined,
        );
        return (await prerenderedHtmlRowFor(testDbAdapter, url))?.generation;
      }

      // Writes a file and returns the consumer's rendered generation before
      // and after the write.
      async function renderedGenerationsAround(
        consumerURL: string,
        write: () => Promise<unknown>,
      ) {
        let before = await renderedGenerationFor(consumerURL);
        let baseline = await maxPrerenderHtmlJobId(testDbAdapter, realm.url);
        await write();
        let after = await renderedGenerationFor(consumerURL, baseline);
        return { before: before ?? -1, after: after ?? -1 };
      }

      setupPermissionedRealmCached(hooks, {
        mode: 'before',
        realmURL: testRealm,
        permissions: {
          '*': ['read'],
        },
        fileSystem: makeTestRealmFileSystem(),
        onRealmSetup({ dbAdapter, testRealmServer: server, testRealm: r }) {
          testDbAdapter = dbAdapter;
          testRealmServer = server;
          realm = r;
        },
      });

      test('propagates module cache errors through intermediate modules to instances', async function (assert) {
        await realm.write(
          'module-b.gts',
          `
          export const value = (() => {
            throw new Error('module-b exploded');
          })();
        `,
        );

        await realm.write(
          'module-a.gts',
          `
          import { contains, field, CardDef } from "@cardstack/base/card-api";
          import StringField from "@cardstack/base/string";
          import { value } from "./module-b";

          export class ModuleCard extends CardDef {
            static moduleBValue = value;
            @field title = contains(StringField);
          }
        `,
        );

        await realm.write(
          'module-a.json',
          JSON.stringify({
            data: {
              attributes: {
                title: 'Hello',
              },
              meta: {
                adoptsFrom: {
                  module: rri('./module-a'),
                  name: 'ModuleCard',
                },
              },
            },
          } as LooseSingleCardDocument),
        );

        let definitionLookup = (testRealmServer?.testRealmServer as any)
          ?.definitionLookup as DefinitionLookup | undefined;
        if (definitionLookup) {
          let moduleBEntry = await definitionLookup.getCachedDefinitions(
            `${testRealm}module-b`,
          );
          assert.strictEqual(
            moduleBEntry?.error?.type,
            'module-error',
            'module-b error is cached',
          );
          if (moduleBEntry?.error?.error) {
            assert.ok(
              String(moduleBEntry.error.error.message ?? '').includes(
                'module-b exploded',
              ),
              'module-b error message is cached',
            );
          } else {
            assert.ok(false, 'expected module-b error details');
          }

          let moduleAEntry = await definitionLookup.getCachedDefinitions(
            `${testRealm}module-a`,
          );
          assert.strictEqual(
            moduleAEntry?.error?.type,
            'module-error',
            'module-a error is cached',
          );
          if (moduleAEntry?.error?.error) {
            let additionalErrors = Array.isArray(
              moduleAEntry.error.error.additionalErrors,
            )
              ? moduleAEntry.error.error.additionalErrors
              : [];
            let hasModuleBDetail =
              String(moduleAEntry.error.error.message ?? '').includes(
                'module-b exploded',
              ) ||
              additionalErrors.some((error: { message?: string }) =>
                String(error.message ?? '').includes('module-b exploded'),
              );
            assert.ok(
              hasModuleBDetail,
              'module-a error includes module-b error details',
            );
          } else {
            assert.ok(false, 'expected module-a error details');
          }
        } else {
          assert.ok(false, 'definition lookup is available');
        }

        let instanceEntry = await realm.realmIndexQueryEngine.instance(
          new URL(`${testRealm}module-a`),
        );
        assert.strictEqual(
          instanceEntry?.type,
          'instance-error',
          'instance is in an error state when module-b explodes',
        );
        if (instanceEntry?.type === 'instance-error') {
          let additionalErrors = Array.isArray(
            instanceEntry.error.additionalErrors,
          )
            ? instanceEntry.error.additionalErrors
            : [];
          let hasModuleBDetail =
            String(instanceEntry.error.message ?? '').includes(
              'module-b exploded',
            ) ||
            additionalErrors.some((error: { message?: string }) =>
              String(error.message ?? '').includes('module-b exploded'),
            );
          assert.ok(
            hasModuleBDetail,
            'instance error includes module-b error details',
          );
        } else {
          assert.ok(false, 'expected instance error details');
        }
      });

      test('editing a card re-indexes every card whose search doc embeds it', async function (assert) {
        let writer = (name: string) =>
          JSON.stringify({
            data: {
              attributes: { name },
              meta: { adoptsFrom: { module: rri('./story'), name: 'Writer' } },
            },
          } as LooseSingleCardDocument);
        let story = JSON.stringify({
          data: {
            relationships: { writer: { links: { self: './writer-1' } } },
            meta: { adoptsFrom: { module: rri('./story'), name: 'Story' } },
          },
        } as LooseSingleCardDocument);
        // No template shows the writer, so only the search doc reads it.
        await realm.write(
          'story.gts',
          `
          import { CardDef, Component, contains, field, linksTo } from "@cardstack/base/card-api";
          import StringField from "@cardstack/base/string";

          export class Writer extends CardDef {
            @field name = contains(StringField);
          }
          export class Story extends CardDef {
            @field writer = linksTo(Writer, { searchable: true });
            static isolated = class Isolated extends Component<typeof this> {
              <template>story</template>
            }
            static embedded = this.isolated;
            static fitted = this.isolated;
            static atom = this.isolated;
          }
          `,
        );
        await realm.write('writer-1.json', writer('Jane'));
        // One index pass covers both stories. Its tab holds the writer once it
        // has indexed one of them, so the other's search doc embeds the writer
        // without loading it.
        await realm.writeMany(
          new Map([
            ['story-1.json', story],
            ['story-2.json', story],
          ]),
        );

        let embeddedNames = async () => {
          let rows = (await testDbAdapter.execute(
            `SELECT search_doc->'writer'->>'name' AS name FROM boxel_index
             WHERE type = 'instance' AND url IN ($1, $2) ORDER BY url`,
            {
              bind: [`${testRealm}story-1.json`, `${testRealm}story-2.json`],
            },
          )) as { name: string }[];
          return rows.map(({ name }) => name);
        };
        for (let name of ['story-1', 'story-2']) {
          let deps = await depsFor(`${testRealm}${name}.json`);
          assert.deepEqual(
            deps.filter((dep) => dep.includes('writer-1')),
            [`${testRealm}writer-1.json`],
            `${name} depends on the writer by its row URL`,
          );
        }
        assert.deepEqual(await embeddedNames(), ['Jane', 'Jane']);

        await realm.write('writer-1.json', writer('Janet'));
        assert.deepEqual(await embeddedNames(), ['Janet', 'Janet']);
      });

      test('collects deep relationship deps from rendered links including field-def linksToMany', async function (assert) {
        await realm.write(
          'person-rel.gts',
          `
          import { CardDef, Component, contains, field, linksTo } from "@cardstack/base/card-api";
          import StringField from "@cardstack/base/string";

          export class PersonRel extends CardDef {
            @field name = contains(StringField);
            @field next = linksTo(() => PersonRel);

            static atom = class Atom extends Component<typeof this> {
              <template>
                <p><@fields.name /></p>
              </template>
            }
            static embedded = class Embedded extends Component<typeof this> {
              <template>
                <p><@fields.name /></p>
              </template>
            }
            static isolated = class Isolated extends Component<typeof this> {
              <template>
                <p><@fields.name /></p>
              </template>
            }
            static fitted = class Fitted extends Component<typeof this> {
              <template>
                <p><@fields.name /></p>
                <@fields.next />
              </template>
            }
          }
        `,
        );

        await realm.write(
          'connection-field.gts',
          `
          import { Component, FieldDef, field, linksTo, linksToMany } from "@cardstack/base/card-api";
          import { PersonRel } from "./person-rel";

          export class ConnectionField extends FieldDef {
            @field bestFriend = linksTo(() => PersonRel);
            @field teammates = linksToMany(() => PersonRel);
            @field hiddenFriend = linksTo(() => PersonRel);

            static atom = class Atom extends Component<typeof this> {
              <template>
                <@fields.bestFriend />
                <@fields.teammates />
              </template>
            }
            static isolated = class Isolated extends Component<typeof this> {
              <template>
                <@fields.bestFriend />
                <@fields.teammates />
              </template>
            }
            static embedded = class Embedded extends Component<typeof this> {
              <template>
                <@fields.bestFriend />
                <@fields.teammates />
              </template>
            }
            static fitted = class Fitted extends Component<typeof this> {
              <template>
                <@fields.bestFriend />
                <@fields.teammates />
              </template>
            }
          }
        `,
        );

        await realm.write(
          'relationship-consumer.gts',
          `
          import { CardDef, Component, contains, field } from "@cardstack/base/card-api";
          import { ConnectionField } from "./connection-field";

          export class RelationshipConsumer extends CardDef {
            @field connection = contains(ConnectionField);

            static isolated = class Isolated extends Component<typeof this> {
              <template>
                <@fields.connection />
              </template>
            }
          }
        `,
        );

        let personType = {
          module: rri('./person-rel'),
          name: 'PersonRel',
        };

        await realm.write(
          'deep-1.json',
          JSON.stringify({
            data: {
              attributes: { name: 'Deep One' },
              meta: { adoptsFrom: personType },
            },
          } as LooseSingleCardDocument),
        );
        await realm.write(
          'hidden-deep.json',
          JSON.stringify({
            data: {
              attributes: { name: 'Hidden Deep' },
              meta: { adoptsFrom: personType },
            },
          } as LooseSingleCardDocument),
        );
        await realm.write(
          'friend-a.json',
          JSON.stringify({
            data: {
              attributes: { name: 'Friend A' },
              relationships: {
                next: { links: { self: './deep-1' } },
              },
              meta: { adoptsFrom: personType },
            },
          } as LooseSingleCardDocument),
        );
        await realm.write(
          'friend-b.json',
          JSON.stringify({
            data: {
              attributes: { name: 'Friend B' },
              meta: { adoptsFrom: personType },
            },
          } as LooseSingleCardDocument),
        );
        await realm.write(
          'friend-c.json',
          JSON.stringify({
            data: {
              attributes: { name: 'Friend C' },
              meta: { adoptsFrom: personType },
            },
          } as LooseSingleCardDocument),
        );
        await realm.write(
          'hidden-friend.json',
          JSON.stringify({
            data: {
              attributes: { name: 'Hidden Friend' },
              relationships: {
                next: { links: { self: './hidden-deep' } },
              },
              meta: { adoptsFrom: personType },
            },
          } as LooseSingleCardDocument),
        );
        await realm.write(
          'consumer-relationship.json',
          JSON.stringify({
            data: {
              attributes: {
                connection: {},
              },
              relationships: {
                'connection.bestFriend': { links: { self: './friend-a' } },
                'connection.teammates.0': { links: { self: './friend-b' } },
                'connection.teammates.1': { links: { self: './friend-c' } },
                'connection.hiddenFriend': {
                  links: { self: './hidden-friend' },
                },
              },
              meta: {
                adoptsFrom: {
                  module: rri('./relationship-consumer'),
                  name: 'RelationshipConsumer',
                },
              },
            },
          } as LooseSingleCardDocument),
        );

        let deps = await depsFor(`${testRealm}consumer-relationship.json`);
        let entryType = await typeForIndexEntry(
          testDbAdapter,
          `${testRealm}consumer-relationship.json`,
        );
        assert.ok(true, `consumer-relationship entry type: ${entryType}`);
        assert.ok(true, `relationship deps debug: ${JSON.stringify(deps)}`);
        assert.ok(
          deps.includes(`${testRealm}friend-a.json`),
          `deps include first-degree linksTo relationship (deps: ${JSON.stringify(
            deps,
          )})`,
        );
        assert.ok(
          deps.includes(`${testRealm}friend-b.json`),
          'deps include first linksToMany relationship target',
        );
        assert.ok(
          deps.includes(`${testRealm}friend-c.json`),
          'deps include second linksToMany relationship target',
        );
        assert.ok(
          deps.includes(`${testRealm}deep-1.json`),
          'deps include second-degree relationship exposed by first-degree embedded template',
        );
        assert.notOk(
          deps.includes(`${testRealm}hidden-friend.json`),
          `deps do not include hidden first-degree relationship that is not rendered (type=${entryType}; deps: ${JSON.stringify(
            deps,
          )})`,
        );
        assert.notOk(
          deps.includes(`${testRealm}hidden-deep.json`),
          `deps do not include hidden second-degree relationship that is not rendered (type=${entryType}; deps: ${JSON.stringify(
            deps,
          )})`,
        );
        assert.notOk(
          deps.includes(`${testRealm}friend-a`),
          'instance relationship deps use concrete .json URL form',
        );

        let linksToRender = await renderedGenerationsAround(
          `${testRealm}consumer-relationship.json`,
          () =>
            realm.write(
              'friend-a.json',
              JSON.stringify({
                data: {
                  attributes: { name: 'Friend A Updated' },
                  relationships: {
                    next: { links: { self: './deep-1' } },
                  },
                  meta: { adoptsFrom: personType },
                },
              } as LooseSingleCardDocument),
            ),
        );
        assert.ok(
          linksToRender.after > linksToRender.before,
          `updating linksTo relationship target re-renders consumer instance (${JSON.stringify(linksToRender)})`,
        );

        let linksToManyRender = await renderedGenerationsAround(
          `${testRealm}consumer-relationship.json`,
          () =>
            realm.write(
              'friend-b.json',
              JSON.stringify({
                data: {
                  attributes: { name: 'Friend B Updated' },
                  meta: { adoptsFrom: personType },
                },
              } as LooseSingleCardDocument),
            ),
        );
        assert.ok(
          linksToManyRender.after > linksToManyRender.before,
          `updating linksToMany relationship target re-renders consumer instance (${JSON.stringify(linksToManyRender)})`,
        );
      });

      test('invalidates a consumer when the dotted-id instance it links to is written', async function (assert) {
        await realm.write(
          'dotted-link.gts',
          `
          import { CardDef, Component, contains, field, linksTo } from "@cardstack/base/card-api";
          import StringField from "@cardstack/base/string";

          export class DottedTarget extends CardDef {
            @field name = contains(StringField);

            static atom = class Atom extends Component<typeof this> {
              <template>
                <p><@fields.name /></p>
              </template>
            }
            static embedded = class Embedded extends Component<typeof this> {
              <template>
                <p><@fields.name /></p>
              </template>
            }
            static fitted = class Fitted extends Component<typeof this> {
              <template>
                <p><@fields.name /></p>
              </template>
            }
            static isolated = class Isolated extends Component<typeof this> {
              <template>
                <p><@fields.name /></p>
              </template>
            }
          }

          export class DottedConsumer extends CardDef {
            @field target = linksTo(() => DottedTarget);

            static atom = class Atom extends Component<typeof this> {
              <template>
                <@fields.target />
              </template>
            }
            static embedded = class Embedded extends Component<typeof this> {
              <template>
                <@fields.target />
              </template>
            }
            static fitted = class Fitted extends Component<typeof this> {
              <template>
                <@fields.target />
              </template>
            }
            static isolated = class Isolated extends Component<typeof this> {
              <template>
                <@fields.target />
              </template>
            }
          }
        `,
        );

        // A dot in a card id is part of the name: this instance's id is
        // `hello.test`, and its index row is keyed on `hello.test.json`.
        let dottedTarget = (name: string) =>
          JSON.stringify({
            data: {
              attributes: { name },
              meta: {
                adoptsFrom: {
                  module: rri('./dotted-link'),
                  name: 'DottedTarget',
                },
              },
            },
          } as LooseSingleCardDocument);

        await realm.write('hello.test.json', dottedTarget('Dotted Target'));
        await realm.write(
          'dotted-consumer.json',
          JSON.stringify({
            data: {
              relationships: {
                target: { links: { self: './hello.test' } },
              },
              meta: {
                adoptsFrom: {
                  module: rri('./dotted-link'),
                  name: 'DottedConsumer',
                },
              },
            },
          } as LooseSingleCardDocument),
        );

        let deps = await depsFor(`${testRealm}dotted-consumer.json`);
        assert.ok(
          deps.includes(`${testRealm}hello.test.json`),
          `deps include the dotted target's row URL (deps: ${JSON.stringify(
            deps,
          )})`,
        );
        assert.notOk(
          deps.includes(`${testRealm}hello.test`),
          'the dotted target is recorded at its row URL rather than its bare id',
        );

        let render = await renderedGenerationsAround(
          `${testRealm}dotted-consumer.json`,
          () =>
            realm.write(
              'hello.test.json',
              dottedTarget('Dotted Target Updated'),
            ),
        );
        assert.ok(
          render.after > render.before,
          `writing the dotted-id instance re-renders the consumer linking to it (${JSON.stringify(render)})`,
        );
      });

      // remove this once we have a query based relationship invalidation strategy
      test('does not capture deps from query-backed relationships', async function (assert) {
        await realm.write(
          'query-rel-target.gts',
          `
            import { CardDef, Component, contains, field } from "@cardstack/base/card-api";
            import StringField from "@cardstack/base/string";

            export class QueryRelTarget extends CardDef {
              @field cardTitle = contains(StringField);

              static embedded = class Embedded extends Component<typeof this> {
                <template>
                  <span><@fields.cardTitle /></span>
                </template>
              }
            }
          `,
        );

        await realm.write(
          'query-rel-consumer.gts',
          `
            import { CardDef, Component, contains, field, linksTo, linksToMany } from "@cardstack/base/card-api";
            import StringField from "@cardstack/base/string";

            export class QueryRelConsumer extends CardDef {
              @field cardTitle = contains(StringField);
              @field favorite = linksTo(() => CardDef, {
                query: {
                  filter: {
                    eq: {
                      cardTitle: 'target',
                    },
                  },
                },
              });
              @field matches = linksToMany(() => CardDef, {
                query: {
                  filter: {
                    eq: {
                      cardTitle: 'target',
                    },
                  },
                  page: {
                    size: 10,
                    number: 0,
                  },
                },
              });

              static isolated = class Isolated extends Component<typeof this> {
                <template>
                  <@fields.favorite />
                  <@fields.matches />
                </template>
              }
            }
          `,
        );

        await realm.write(
          'query-rel-target-1.json',
          JSON.stringify({
            data: {
              attributes: { cardTitle: 'target' },
              meta: {
                adoptsFrom: {
                  module: rri('./query-rel-target'),
                  name: 'QueryRelTarget',
                },
              },
            },
          } as LooseSingleCardDocument),
        );

        await realm.write(
          'query-rel-consumer-1.json',
          JSON.stringify({
            data: {
              attributes: { cardTitle: 'consumer' },
              meta: {
                adoptsFrom: {
                  module: rri('./query-rel-consumer'),
                  name: 'QueryRelConsumer',
                },
              },
            },
          } as LooseSingleCardDocument),
        );

        let queryConsumerDoc = await realm.realmIndexQueryEngine.cardDocument(
          new URL(`${testRealm}query-rel-consumer-1`),
          { loadLinks: true },
        );
        if (queryConsumerDoc?.type === 'doc') {
          let relationships = queryConsumerDoc.doc.data.relationships ?? {};
          let favorite = relationships.favorite as
            | {
                links?: Record<string, string | null>;
                data?: { type: string; id: string } | null;
              }
            | undefined;
          let matches = relationships.matches as
            | {
                links?: Record<string, string | null>;
                data?: { type: string; id: string }[];
              }
            | undefined;
          assert.strictEqual(
            typeof favorite?.links?.search,
            'string',
            'query linksTo relationship is present',
          );
          assert.deepEqual(
            favorite?.data,
            {
              type: 'card',
              id: `${testRealm}query-rel-target-1`,
            },
            'query linksTo relationship contains matched target',
          );
          assert.strictEqual(
            typeof matches?.links?.search,
            'string',
            'query linksToMany relationship is present',
          );
          assert.deepEqual(
            matches?.data,
            [
              {
                type: 'card',
                id: `${testRealm}query-rel-target-1`,
              },
            ],
            'query linksToMany relationship contains matched targets',
          );
        } else {
          assert.ok(false, 'expected query-backed consumer document');
        }

        let deps = await depsFor(`${testRealm}query-rel-consumer-1.json`);
        assert.true(deps.length > 0, 'consumer instance has deps');
        assert.notOk(
          deps.includes(`${testRealm}query-rel-target-1.json`),
          'query-backed relationship target is not tracked as a dependency',
        );
        assert.notOk(
          deps.includes(`${testRealm}query-rel-target`),
          'query-backed relationship target module is not tracked as a dependency',
        );
      });

      test('retains deps that are consumed in both query and non-query contexts', async function (assert) {
        await realm.write(
          'query-rel-overlap-target.gts',
          `
            import { CardDef, Component, contains, field } from "@cardstack/base/card-api";
            import StringField from "@cardstack/base/string";

            export class QueryRelOverlapTarget extends CardDef {
              @field cardTitle = contains(StringField);

              static embedded = class Embedded extends Component<typeof this> {
                <template>
                  <span><@fields.cardTitle /></span>
                </template>
              }
            }
          `,
        );

        await realm.write(
          'query-rel-overlap-consumer.gts',
          `
            import { CardDef, Component, field, linksTo, linksToMany } from "@cardstack/base/card-api";

            export class QueryRelOverlapConsumer extends CardDef {
              @field direct = linksTo(() => CardDef);
              @field matches = linksToMany(() => CardDef, {
                query: {
                  filter: {
                    eq: {
                      cardTitle: 'overlap-target',
                    },
                  },
                  page: {
                    size: 10,
                    number: 0,
                  },
                },
              });

              static isolated = class Isolated extends Component<typeof this> {
                <template>
                  <@fields.direct />
                  <@fields.matches />
                </template>
              }
            }
          `,
        );

        await realm.write(
          'query-rel-overlap-target-1.json',
          JSON.stringify({
            data: {
              attributes: { cardTitle: 'overlap-target' },
              meta: {
                adoptsFrom: {
                  module: rri('./query-rel-overlap-target'),
                  name: 'QueryRelOverlapTarget',
                },
              },
            },
          } as LooseSingleCardDocument),
        );

        await realm.write(
          'query-rel-overlap-consumer-1.json',
          JSON.stringify({
            data: {
              relationships: {
                direct: { links: { self: './query-rel-overlap-target-1' } },
              },
              meta: {
                adoptsFrom: {
                  module: rri('./query-rel-overlap-consumer'),
                  name: 'QueryRelOverlapConsumer',
                },
              },
            },
          } as LooseSingleCardDocument),
        );

        let overlapConsumerDoc = await realm.realmIndexQueryEngine.cardDocument(
          new URL(`${testRealm}query-rel-overlap-consumer-1`),
          { loadLinks: true },
        );
        if (overlapConsumerDoc?.type === 'doc') {
          let relationships = overlapConsumerDoc.doc.data.relationships ?? {};
          let direct = relationships.direct as
            | {
                data?: { type: string; id: string } | null;
              }
            | undefined;
          let matches = relationships.matches as
            | {
                links?: Record<string, string | null>;
                data?: { type: string; id: string }[];
              }
            | undefined;
          assert.deepEqual(
            direct?.data,
            {
              type: 'card',
              id: `${testRealm}query-rel-overlap-target-1`,
            },
            'non-query linksTo relationship contains target',
          );
          assert.strictEqual(
            typeof matches?.links?.search,
            'string',
            'query linksToMany relationship is present',
          );
          assert.deepEqual(
            matches?.data,
            [
              {
                type: 'card',
                id: `${testRealm}query-rel-overlap-target-1`,
              },
            ],
            'query linksToMany relationship matched the overlapping target',
          );
        } else {
          assert.ok(false, 'expected overlap consumer document');
        }

        let deps = await depsFor(
          `${testRealm}query-rel-overlap-consumer-1.json`,
        );
        assert.ok(
          deps.includes(`${testRealm}query-rel-overlap-target-1.json`),
          'target instance is retained in deps because it is also consumed via non-query relationship',
        );
        assert.ok(
          deps.includes(`${testRealm}query-rel-overlap-target`),
          'target module is retained in deps because it is also consumed via non-query relationship',
        );
      });

      test('collects glimmer scoped CSS deps from first-degree and second-degree relationship instances', async function (assert) {
        await realm.write(
          'second-rel.gts',
          `
          import { CardDef, Component, contains, field } from "@cardstack/base/card-api";
          import StringField from "@cardstack/base/string";

          export class SecondRel extends CardDef {
            @field name = contains(StringField);

            static atom = class Atom extends Component<typeof this> {
              <template>
                <span class="second-name"><@fields.name /></span>
                <style scoped>
                  .second-name {
                    color: teal;
                  }
                </style>
              </template>
            }
            static embedded = class Embedded extends Component<typeof this> {
              <template>
                <span class="second-name"><@fields.name /></span>
                <style scoped>
                  .second-name {
                    color: teal;
                  }
                </style>
              </template>
            }
            static isolated = class Isolated extends Component<typeof this> {
              <template>
                <span class="second-name"><@fields.name /></span>
                <style scoped>
                  .second-name {
                    color: teal;
                  }
                </style>
              </template>
            }
            static fitted = class Fitted extends Component<typeof this> {
              <template>
                <span class="second-name"><@fields.name /></span>
                <style scoped>
                  .second-name {
                    color: teal;
                  }
                </style>
              </template>
            }
          }
        `,
        );

        await realm.write(
          'first-rel.gts',
          `
          import { CardDef, Component, contains, field, linksTo } from "@cardstack/base/card-api";
          import StringField from "@cardstack/base/string";
          import { SecondRel } from "./second-rel";

          export class FirstRel extends CardDef {
            @field name = contains(StringField);
            @field next = linksTo(() => SecondRel);

            static atom = class Atom extends Component<typeof this> {
              <template>
                <span class="first-name"><@fields.name /></span>
                <@fields.next />
                <style scoped>
                  .first-name {
                    color: olive;
                  }
                </style>
              </template>
            }
            static embedded = class Embedded extends Component<typeof this> {
              <template>
                <span class="first-name"><@fields.name /></span>
                <@fields.next />
                <style scoped>
                  .first-name {
                    color: olive;
                  }
                </style>
              </template>
            }
            static isolated = class Isolated extends Component<typeof this> {
              <template>
                <span class="first-name"><@fields.name /></span>
                <@fields.next />
                <style scoped>
                  .first-name {
                    color: olive;
                  }
                </style>
              </template>
            }
            static fitted = class Fitted extends Component<typeof this> {
              <template>
                <span class="first-name"><@fields.name /></span>
                <@fields.next />
                <style scoped>
                  .first-name {
                    color: olive;
                  }
                </style>
              </template>
            }
          }
        `,
        );

        await realm.write(
          'css-relationship-consumer.gts',
          `
          import { CardDef, Component, field, linksTo } from "@cardstack/base/card-api";
          import { FirstRel } from "./first-rel";

          export class CssRelationshipConsumer extends CardDef {
            @field first = linksTo(() => FirstRel);

            static isolated = class Isolated extends Component<typeof this> {
              <template>
                <@fields.first />
              </template>
            }
          }
        `,
        );

        await realm.write(
          'second-rel-1.json',
          JSON.stringify({
            data: {
              attributes: { name: 'Second One' },
              meta: {
                adoptsFrom: {
                  module: rri('./second-rel'),
                  name: 'SecondRel',
                },
              },
            },
          } as LooseSingleCardDocument),
        );

        await realm.write(
          'first-rel-1.json',
          JSON.stringify({
            data: {
              attributes: { name: 'First One' },
              relationships: {
                next: { links: { self: './second-rel-1' } },
              },
              meta: {
                adoptsFrom: {
                  module: rri('./first-rel'),
                  name: 'FirstRel',
                },
              },
            },
          } as LooseSingleCardDocument),
        );

        await realm.write(
          'css-relationship-consumer-1.json',
          JSON.stringify({
            data: {
              relationships: {
                first: { links: { self: './first-rel-1' } },
              },
              meta: {
                adoptsFrom: {
                  module: rri('./css-relationship-consumer'),
                  name: 'CssRelationshipConsumer',
                },
              },
            },
          } as LooseSingleCardDocument),
        );

        let deps = await depsFor(
          `${testRealm}css-relationship-consumer-1.json`,
        );
        assert.ok(
          deps.includes(`${testRealm}first-rel-1.json`),
          'deps include first-degree relationship instance',
        );
        assert.ok(
          deps.includes(`${testRealm}second-rel-1.json`),
          'deps include second-degree relationship instance via delegated first-degree rendering',
        );

        let assertCssDependency = (
          depList: string[],
          pattern: RegExp,
          fileName: string,
        ) => {
          assert.true(
            depList.some((dep) => pattern.test(dep)),
            `deps include glimmer scoped css for ${fileName}`,
          );
        };

        assertCssDependency(
          deps,
          /first-rel\.gts.*\.glimmer-scoped\.css$/,
          'first-rel.gts',
        );
        assertCssDependency(
          deps,
          /second-rel\.gts.*\.glimmer-scoped\.css$/,
          'second-rel.gts',
        );
      });

      test('handles relationship cycles in deps and invalidation', async function (assert) {
        await realm.write(
          'loop-card.gts',
          `
          import { CardDef, Component, contains, field, linksTo } from "@cardstack/base/card-api";
          import StringField from "@cardstack/base/string";

          export class LoopCard extends CardDef {
            @field name = contains(StringField);
            @field next = linksTo(() => LoopCard);

            static atom = class Atom extends Component<typeof this> {
              <template>
                <p><@fields.name /></p>
              </template>
            }
            static embedded = class Embedded extends Component<typeof this> {
              <template>
                <p><@fields.name /></p>
                <p>next <@fields.next @format='atom'/></p>
              </template>
            }
            static fitted = class Fitted extends Component<typeof this> {
              <template>
                <p><@fields.name /></p>
                <p>next <@fields.next @format='atom'/></p>
              </template>
            }
            static isolated = class Isolated extends Component<typeof this> {
              <template>
                <p><@fields.name /></p>
                <@fields.next />
              </template>
            }
          }
        `,
        );

        await realm.write(
          'loop-consumer.gts',
          `
          import { CardDef, Component, field, linksTo } from "@cardstack/base/card-api";
          import { LoopCard } from "./loop-card";

          export class LoopConsumer extends CardDef {
            @field root = linksTo(() => LoopCard);

            static isolated = class Isolated extends Component<typeof this> {
              <template>
                <@fields.root />
              </template>
            }
          }
        `,
        );

        await realm.write(
          'loop-a.json',
          JSON.stringify({
            data: {
              attributes: { name: 'Loop A' },
              relationships: {
                next: { links: { self: './loop-b' } },
              },
              meta: {
                adoptsFrom: {
                  module: rri('./loop-card'),
                  name: 'LoopCard',
                },
              },
            },
          } as LooseSingleCardDocument),
        );
        await realm.write(
          'loop-b.json',
          JSON.stringify({
            data: {
              attributes: { name: 'Loop B' },
              relationships: {
                next: { links: { self: './loop-a' } },
              },
              meta: {
                adoptsFrom: {
                  module: rri('./loop-card'),
                  name: 'LoopCard',
                },
              },
            },
          } as LooseSingleCardDocument),
        );
        await realm.write(
          'loop-consumer.json',
          JSON.stringify({
            data: {
              relationships: {
                root: { links: { self: './loop-a' } },
              },
              meta: {
                adoptsFrom: {
                  module: rri('./loop-consumer'),
                  name: 'LoopConsumer',
                },
              },
            },
          } as LooseSingleCardDocument),
        );

        let deps = await depsFor(`${testRealm}loop-consumer.json`);
        assert.ok(
          deps.includes(`${testRealm}loop-a.json`),
          'deps include first node in relationship cycle',
        );
        assert.ok(
          deps.includes(`${testRealm}loop-b.json`),
          'deps include second node in relationship cycle',
        );

        let render = await renderedGenerationsAround(
          `${testRealm}loop-consumer.json`,
          () =>
            realm.write(
              'loop-b.json',
              JSON.stringify({
                data: {
                  attributes: { name: 'Loop B Updated' },
                  relationships: {
                    next: { links: { self: './loop-a' } },
                  },
                  meta: {
                    adoptsFrom: {
                      module: rri('./loop-card'),
                      name: 'LoopCard',
                    },
                  },
                },
              } as LooseSingleCardDocument),
            ),
        );
        assert.ok(
          render.after > render.before,
          `updating one cycle node invalidates and re-renders consumer (${JSON.stringify(render)})`,
        );

        let loopA = await realm.realmIndexQueryEngine.instance(
          new URL(`${testRealm}loop-a`),
        );
        assert.strictEqual(
          loopA?.type,
          'instance',
          'first cycle node remains indexable after cycle invalidation',
        );
        let loopB = await realm.realmIndexQueryEngine.instance(
          new URL(`${testRealm}loop-b`),
        );
        assert.strictEqual(
          loopB?.type,
          'instance',
          'second cycle node remains indexable after cycle invalidation',
        );

        let loopConsumer = await realm.realmIndexQueryEngine.instance(
          new URL(`${testRealm}loop-consumer`),
        );
        assert.strictEqual(
          loopConsumer?.type,
          'instance',
          'consumer remains indexable after cycle invalidation',
        );
      });

      test('repairs relationship consumers when an errored relationship target is fixed', async function (assert) {
        await realm.write(
          'relationship-parent.gts',
          `
          import { CardDef, Component, field, linksTo } from "@cardstack/base/card-api";

          export class RelationshipParent extends CardDef {
            @field child = linksTo(() => CardDef);

            static atom = class Atom extends Component<typeof this> {
              <template>
                <@fields.child />
              </template>
            }
            static isolated = class Isolated extends Component<typeof this> {
              <template>
                <@fields.child />
              </template>
            }
            static embedded = class Embedded extends Component<typeof this> {
              <template>
                <@fields.child />
              </template>
            }
            static fitted = class Fitted extends Component<typeof this> {
              <template>
                <@fields.child />
              </template>
            }
          }
        `,
        );

        await realm.write(
          'relationship-grandparent.gts',
          `
          import { CardDef, Component, field, linksTo } from "@cardstack/base/card-api";

          export class RelationshipGrandParent extends CardDef {
            @field parent = linksTo(() => CardDef);

            static atom = class Atom extends Component<typeof this> {
              <template>
                <@fields.parent />
              </template>
            }
            static isolated = class Isolated extends Component<typeof this> {
              <template>
                <@fields.parent />
              </template>
            }
            static embedded = class Embedded extends Component<typeof this> {
              <template>
                <@fields.parent />
              </template>
            }
            static fitted = class Fitted extends Component<typeof this> {
              <template>
                <@fields.parent />
              </template>
            }
          }
        `,
        );

        await realm.write(
          'child-error.json',
          JSON.stringify({
            data: {
              attributes: {
                title: 'Broken Child',
              },
              meta: {
                adoptsFrom: {
                  module: rri('./missing-child'),
                  name: 'MissingChild',
                },
              },
            },
          } as LooseSingleCardDocument),
        );
        await realm.write(
          'parent-rel.json',
          JSON.stringify({
            data: {
              relationships: {
                child: { links: { self: './child-error' } },
              },
              meta: {
                adoptsFrom: {
                  module: rri('./relationship-parent'),
                  name: 'RelationshipParent',
                },
              },
            },
          } as LooseSingleCardDocument),
        );
        await realm.write(
          'grandparent-rel.json',
          JSON.stringify({
            data: {
              relationships: {
                parent: { links: { self: './parent-rel' } },
              },
              meta: {
                adoptsFrom: {
                  module: rri('./relationship-grandparent'),
                  name: 'RelationshipGrandParent',
                },
              },
            },
          } as LooseSingleCardDocument),
        );

        // child-error is the only entry in indexing-error state — its
        // adoptsFrom module is missing, so module → instance propagation
        // demotes it. parent-rel and grandparent-rel each linksTo a
        // downstream card; instance → instance propagation terminates at
        // the first hop, so the consumers stay indexable. The broken slot
        // renders the placeholder inline.
        await settlePrerenderHtmlJobs(testDbAdapter, realm.url);
        let childError = await realm.realmIndexQueryEngine.instance(
          new URL(`${testRealm}child-error`),
        );
        assert.strictEqual(
          childError?.type,
          'instance-error',
          'child-error inherits its missing adoptsFrom module via module → instance propagation',
        );
        let parentBefore = await realm.realmIndexQueryEngine.instance(
          new URL(`${testRealm}parent-rel`),
        );
        assert.strictEqual(
          parentBefore?.type,
          'instance',
          'parent stays indexable while its linksTo target is broken — broken slot renders the placeholder',
        );
        let grandParentBefore = await realm.realmIndexQueryEngine.instance(
          new URL(`${testRealm}grandparent-rel`),
        );
        assert.strictEqual(
          grandParentBefore?.type,
          'instance',
          'grandparent stays indexable while its downstream linksTo chain reaches a broken card',
        );

        await realm.write(
          'missing-child.gts',
          `
          import { CardDef, contains, field } from "@cardstack/base/card-api";
          import StringField from "@cardstack/base/string";

          export class MissingChild extends CardDef {
            @field title = contains(StringField);
          }
        `,
        );

        await settlePrerenderHtmlJobs(testDbAdapter, realm.url);
        let childErrorAfter = await realm.realmIndexQueryEngine.instance(
          new URL(`${testRealm}child-error`),
        );
        assert.strictEqual(
          childErrorAfter?.type,
          'instance',
          'child-error recovers once the missing adoptsFrom module is created',
        );
        let parentAfter = await realm.realmIndexQueryEngine.instance(
          new URL(`${testRealm}parent-rel`),
        );
        assert.strictEqual(
          parentAfter?.type,
          'instance',
          'parent stays a clean instance after the relationship target recovers',
        );
        let grandParentAfter = await realm.realmIndexQueryEngine.instance(
          new URL(`${testRealm}grandparent-rel`),
        );
        assert.strictEqual(
          grandParentAfter?.type,
          'instance',
          'grandparent stays a clean instance after the downstream target recovers',
        );

        let parentDeps = await depsFor(`${testRealm}parent-rel.json`);
        assert.ok(
          parentDeps.includes(`${testRealm}child-error.json`),
          'parent deps include direct relationship target URL',
        );
        let grandParentDeps = await depsFor(`${testRealm}grandparent-rel.json`);
        assert.ok(
          grandParentDeps.includes(`${testRealm}parent-rel.json`),
          'grandparent deps include direct relationship target URL',
        );
        assert.ok(
          grandParentDeps.includes(`${testRealm}child-error.json`),
          'grandparent deps include transitive relationship target URL',
        );
      });
    });

    module('error recovery and deletion', function (hooks) {
      let realm: Realm;
      let adapter: RealmAdapter;
      let realmPath: string;

      async function depsFor(
        url: string,
        type: 'instance' | 'file' = 'instance',
      ): Promise<string[]> {
        return depsForIndexEntry(testDbAdapter, url, type);
      }

      // The generation a card's HTML was last rendered at, read once the
      // realm's prerender channel has settled. A consumer that only renders
      // a changed card is re-rendered by the prerender-html job rather than
      // re-indexed, so its HTML generation — not its index row — is what
      // shows it was invalidated.
      async function renderedGenerationFor(url: string, afterJobId?: number) {
        await settlePrerenderHtmlJobs(
          testDbAdapter,
          realm.url,
          afterJobId !== undefined ? { afterJobId } : undefined,
        );
        return (await prerenderedHtmlRowFor(testDbAdapter, url))?.generation;
      }

      // Writes a file and returns the consumer's rendered generation before
      // and after the write.
      async function renderedGenerationsAround(
        consumerURL: string,
        write: () => Promise<unknown>,
      ) {
        let before = await renderedGenerationFor(consumerURL);
        let baseline = await maxPrerenderHtmlJobId(testDbAdapter, realm.url);
        await write();
        let after = await renderedGenerationFor(consumerURL, baseline);
        return { before: before ?? -1, after: after ?? -1 };
      }

      setupPermissionedRealmCached(hooks, {
        mode: 'beforeEach',
        realmURL: testRealm,
        permissions: {
          '*': ['read'],
        },
        fileSystem: makeTestRealmFileSystem(),
        onRealmSetup({
          dbAdapter,
          testRealm: r,
          testRealmAdapter,
          testRealmPath,
        }) {
          testDbAdapter = dbAdapter;
          realm = r;
          adapter = testRealmAdapter;
          realmPath = testRealmPath;
        },
      });

      test('repairs relationship consumers when an errored second-degree FileDef target is fixed', async function (assert) {
        await realm.write(
          'filedef-mismatch.gts',
          `
          import { FileDef as BaseFileDef } from "@cardstack/base/file-api";
          import { MissingChild } from "./missing-child";

          export class FileDef extends BaseFileDef {
            static missingChild = MissingChild;
          }
        `,
        );

        await realm.write(
          'relationship-file-parent.gts',
          `
          import { CardDef, Component, field, linksTo, linksToMany } from "@cardstack/base/card-api";
          import { FileDef } from "@cardstack/base/file-api";

          export class RelationshipFileParent extends CardDef {
            @field attachment = linksTo(() => FileDef);
            @field attachments = linksToMany(() => FileDef);

            static isolated = class Isolated extends Component<typeof this> {
              <template>
                <@fields.attachment />
                <@fields.attachments />
              </template>
            }
            static embedded = class Embedded extends Component<typeof this> {
              <template>
                <@fields.attachment />
                <@fields.attachments />
              </template>
            }
            static fitted = class Fitted extends Component<typeof this> {
              <template>
                <@fields.attachment />
                <@fields.attachments />
              </template>
            }
          }
        `,
        );

        await realm.write(
          'relationship-file-grandparent.gts',
          `
          import { CardDef, Component, field, linksTo } from "@cardstack/base/card-api";

          export class RelationshipFileGrandParent extends CardDef {
            @field parent = linksTo(() => CardDef);

            static isolated = class Isolated extends Component<typeof this> {
              <template>
                <@fields.parent />
              </template>
            }
            static embedded = class Embedded extends Component<typeof this> {
              <template>
                <@fields.parent />
              </template>
            }
            static fitted = class Fitted extends Component<typeof this> {
              <template>
                <@fields.parent />
              </template>
            }
          }
        `,
        );

        await realm.write(
          'parent-file-rel.json',
          JSON.stringify({
            data: {
              relationships: {
                attachment: { links: { self: './random-file.mismatch' } },
                'attachments.0': {
                  links: { self: './random-file.mismatch' },
                },
              },
              meta: {
                adoptsFrom: {
                  module: rri('./relationship-file-parent'),
                  name: 'RelationshipFileParent',
                },
              },
            },
          } as LooseSingleCardDocument),
        );

        await realm.write(
          'grandparent-file-rel.json',
          JSON.stringify({
            data: {
              relationships: {
                parent: { links: { self: './parent-file-rel' } },
              },
              meta: {
                adoptsFrom: {
                  module: rri('./relationship-file-grandparent'),
                  name: 'RelationshipFileGrandParent',
                },
              },
            },
          } as LooseSingleCardDocument),
        );

        let fileTargetBeforeType = await typeForIndexEntry(
          testDbAdapter,
          `${testRealm}random-file.mismatch`,
        );
        assert.strictEqual(
          fileTargetBeforeType,
          'file',
          'FileDef relationship target keeps file type in the index while errored',
        );
        let fileTargetBeforeError = await errorDocForIndexEntry(
          testDbAdapter,
          `${testRealm}random-file.mismatch`,
          'file',
        );
        assert.true(
          Boolean(fileTargetBeforeError?.hasError),
          'FileDef relationship target is marked errored in the index',
        );
        let fileTargetHasExpectedErrorDetail =
          hasErrorDetail(
            (fileTargetBeforeError?.errorDoc ?? {}) as {
              message?: string;
              additionalErrors?: { message?: string }[] | null;
            },
            'Received HTTP 404 from server',
          ) ||
          hasErrorDetail(
            (fileTargetBeforeError?.errorDoc ?? {}) as {
              message?: string;
              additionalErrors?: { message?: string }[] | null;
            },
            'missing-child',
          );
        assert.ok(
          fileTargetHasExpectedErrorDetail,
          'FileDef target error doc includes file extract failure details',
        );

        // Relationship consumers stay indexable while a target is broken —
        // the same first-hop termination card targets have: the error lives
        // on the target's own rows and the consumer's broken slot renders
        // the placeholder inline.
        let parentBefore = await realm.realmIndexQueryEngine.instance(
          new URL(`${testRealm}parent-file-rel`),
        );
        assert.strictEqual(
          parentBefore?.type,
          'instance',
          'first-degree relationship consumer stays indexable while FileDef target is broken',
        );
        let grandParentBefore = await realm.realmIndexQueryEngine.instance(
          new URL(`${testRealm}grandparent-file-rel`),
        );
        assert.strictEqual(
          grandParentBefore?.type,
          'instance',
          'second-degree relationship consumer stays indexable while delegated FileDef target is broken',
        );

        await realm.write(
          'filedef-mismatch.gts',
          `
          import {
            FileDef as BaseFileDef,
            FileContentMismatchError,
          } from "@cardstack/base/file-api";

          export class FileDef extends BaseFileDef {
            static async extractAttributes() {
              throw new FileContentMismatchError('content mismatch');
            }
          }
        `,
        );

        let fileTargetAfterError = await errorDocForIndexEntry(
          testDbAdapter,
          `${testRealm}random-file.mismatch`,
          'file',
        );
        assert.false(
          Boolean(fileTargetAfterError?.hasError),
          'FileDef relationship target clears error state after FileDef module is fixed',
        );

        let parentAfter = await realm.realmIndexQueryEngine.instance(
          new URL(`${testRealm}parent-file-rel`),
        );
        assert.strictEqual(
          parentAfter?.type,
          'instance',
          'first-degree relationship consumer repairs after FileDef target is fixed',
        );
        let grandParentAfter = await realm.realmIndexQueryEngine.instance(
          new URL(`${testRealm}grandparent-file-rel`),
        );
        assert.strictEqual(
          grandParentAfter?.type,
          'instance',
          'delegated second-degree relationship consumer repairs after FileDef target is fixed',
        );

        let parentDeps = await depsFor(`${testRealm}parent-file-rel.json`);
        assert.ok(
          parentDeps.includes(`${testRealm}random-file.mismatch`),
          'first-degree consumer deps include direct FileDef linksTo target URL',
        );
        assert.ok(
          parentDeps.includes(`${testRealm}random-file.mismatch`),
          'first-degree consumer deps include direct FileDef linksToMany target URL',
        );

        let grandParentDeps = await depsFor(
          `${testRealm}grandparent-file-rel.json`,
        );
        assert.ok(
          grandParentDeps.includes(`${testRealm}parent-file-rel.json`),
          'delegated second-degree consumer deps include first-degree relationship target URL',
        );
        assert.ok(
          grandParentDeps.includes(`${testRealm}random-file.mismatch`),
          'delegated second-degree consumer deps include transitive FileDef linksTo target URL',
        );
        assert.ok(
          grandParentDeps.includes(`${testRealm}random-file.mismatch`),
          'delegated second-degree consumer deps include transitive FileDef linksToMany target URL',
        );
      });

      test('tracks and invalidates FileDef relationship deps for linksTo and linksToMany', async function (assert) {
        await realm.write(
          'file-relationship-consumer.gts',
          `
          import { CardDef, Component, field, linksTo, linksToMany } from "@cardstack/base/card-api";
          import { FileDef } from "@cardstack/base/file-api";

          export class FileRelationshipConsumer extends CardDef {
            @field primaryFile = linksTo(() => FileDef);
            @field attachments = linksToMany(() => FileDef);

            static isolated = class Isolated extends Component<typeof this> {
              <template>
                <@fields.primaryFile />
                <@fields.attachments />
              </template>
            }
            static embedded = class Embedded extends Component<typeof this> {
              <template>
                <@fields.primaryFile />
                <@fields.attachments />
              </template>
            }
          }
        `,
        );

        await realm.write('primary-note.txt', 'primary note v1');
        await realm.write('attachment-a.txt', 'attachment a v1');
        await realm.write('attachment-b.txt', 'attachment b v1');

        await realm.write(
          'file-relationship-consumer.json',
          JSON.stringify({
            data: {
              relationships: {
                primaryFile: { links: { self: './primary-note.txt' } },
                'attachments.0': { links: { self: './attachment-a.txt' } },
                'attachments.1': { links: { self: './attachment-b.txt' } },
              },
              meta: {
                adoptsFrom: {
                  module: rri('./file-relationship-consumer'),
                  name: 'FileRelationshipConsumer',
                },
              },
            },
          } as LooseSingleCardDocument),
        );

        let deps = await depsFor(`${testRealm}file-relationship-consumer.json`);
        assert.ok(
          deps.includes(`${testRealm}primary-note.txt`),
          'deps include FileDef linksTo relationship target URL',
        );
        assert.ok(
          deps.includes(`${testRealm}attachment-a.txt`),
          'deps include first FileDef linksToMany relationship target URL',
        );
        assert.ok(
          deps.includes(`${testRealm}attachment-b.txt`),
          'deps include second FileDef linksToMany relationship target URL',
        );

        let linksToRender = await renderedGenerationsAround(
          `${testRealm}file-relationship-consumer.json`,
          () => realm.write('primary-note.txt', 'primary note v2'),
        );
        assert.ok(
          linksToRender.after > linksToRender.before,
          `updating FileDef linksTo target re-renders consumer instance (${JSON.stringify(linksToRender)})`,
        );

        let linksToManyRender = await renderedGenerationsAround(
          `${testRealm}file-relationship-consumer.json`,
          () => realm.write('attachment-a.txt', 'attachment a v2'),
        );
        assert.ok(
          linksToManyRender.after > linksToManyRender.before,
          `updating FileDef linksToMany target re-renders consumer instance (${JSON.stringify(linksToManyRender)})`,
        );
      });

      test('file meta serves write-time contentHash/contentSize over indexed values', async function (assert) {
        let content = 'bytes behind the file meta doc';
        await realm.write('meta-note.txt', content);

        // Emulate the state a mid-batch render observes: the production
        // index row still carries the previous bytes' content values while
        // `realm_file_meta` (written in the same critical section as the
        // bytes) already has the current ones. The pristine resource is
        // dropped so the served doc must choose between the indexed search
        // doc and the persisted meta.
        await testDbAdapter.execute(
          `UPDATE boxel_index SET search_doc = COALESCE(search_doc, '{}'::jsonb) || '{"contentHash":"stale-hash","contentSize":1}'::jsonb, pristine_doc = NULL WHERE url = '${testRealm}meta-note.txt' AND type = 'file'`,
        );

        let response = await fetch(`${testRealm}meta-note.txt`, {
          headers: { Accept: SupportedMimeType.FileMeta },
        });
        assert.strictEqual(response.status, 200, 'file meta response is ok');
        let doc = (await response.json()) as LooseSingleCardDocument;
        assert.strictEqual(
          doc.data.attributes?.contentHash,
          createHash('md5').update(content).digest('hex'),
          'contentHash reflects the bytes on disk, not the indexed value',
        );
        assert.strictEqual(
          doc.data.attributes?.contentSize,
          content.length,
          'contentSize reflects the bytes on disk, not the indexed value',
        );
      });

      test('a file replaced on disk with a different length is indexed and served with its own contentHash/contentSize', async function (assert) {
        await realm.write('replaced-note.txt', 'written through the realm');
        // The write's render pass reads the file too, so it settles before
        // the file is replaced behind the realm's back.
        await settlePrerenderHtmlJobs(testDbAdapter, realm.url);

        // Replaced without the realm writing it, as a deploy or an operator
        // editing the volume would: the realm's record keeps the hash and size
        // of the bytes it wrote.
        let replacement = 'replaced on disk by something other than the realm';
        await adapter.write('replaced-note.txt', replacement);
        // A modification time apart from the realm's write, so the full
        // index sees the file changed even when both writes land in the same
        // second.
        let replacedAt = new Date('2026-01-01T00:00:00Z');
        utimesSync(
          join(realmPath, 'replaced-note.txt'),
          replacedAt,
          replacedAt,
        );
        realm.__testOnlyClearCaches();
        await realm.realmIndexUpdater.fullIndex();
        await settlePrerenderHtmlJobs(testDbAdapter, realm.url);

        let expectedHash = createHash('md5').update(replacement).digest('hex');
        let [row] = (await testDbAdapter.execute(
          `SELECT search_doc FROM boxel_index WHERE url = '${testRealm}replaced-note.txt' AND type = 'file'`,
        )) as { search_doc: Record<string, unknown> | string }[];
        let searchDoc =
          typeof row?.search_doc === 'string'
            ? JSON.parse(row.search_doc)
            : row?.search_doc;
        assert.strictEqual(
          searchDoc?.contentHash,
          expectedHash,
          'the index holds the hash of the bytes on disk',
        );
        assert.strictEqual(
          searchDoc?.contentSize,
          replacement.length,
          'the index holds the size of the bytes on disk',
        );

        let response = await fetch(`${testRealm}replaced-note.txt`, {
          headers: { Accept: SupportedMimeType.FileMeta },
        });
        assert.strictEqual(response.status, 200, 'file meta response is ok');
        let doc = (await response.json()) as LooseSingleCardDocument;
        assert.strictEqual(
          doc.data.attributes?.contentHash,
          expectedHash,
          'the file meta document carries the hash of the bytes on disk',
        );
        assert.strictEqual(
          doc.data.attributes?.contentSize,
          replacement.length,
          'the file meta document carries the size of the bytes on disk',
        );
      });

      test('a realm.json changed outside the realm is read again once its caches are invalidated', async function (assert) {
        // As the file watcher and a peer instance's notification do, before any
        // index pass.
        let nameAfterChange = async (name: string) => {
          await adapter.write(
            'realm.json',
            JSON.stringify({ data: { attributes: { cardInfo: { name } } } }),
          );
          realm.invalidateCache('realm.json');
          return (await realm.getRealmInfo()).name;
        };
        assert.strictEqual(await nameAfterChange('Harbor'), 'Harbor');
        assert.strictEqual(await nameAfterChange('Airport'), 'Airport');
      });

      test('can incrementally index deleted instance', async function (assert) {
        await realm.delete('mango.json');

        let { data: result } = await searchCardsForTest(
          realm.realmIndexQueryEngine,
          {
            filter: {
              on: {
                module: rri(`${testRealm}person`),
                name: 'Person',
              },
              eq: { firstName: 'Mango' },
            },
          },
        );
        assert.strictEqual(result.length, 0, 'found no documents');
        assert.strictEqual(
          realm.realmIndexUpdater.stats.instancesIndexed,
          0,
          'index did not touch any instance files',
        );
        assert.strictEqual(
          realm.realmIndexUpdater.stats.instanceErrors,
          0,
          'no instance errors occurred',
        );
      });

      test('can incrementally index instance that depends on updated card source', async function (assert) {
        await realm.write(
          'post.gts',
          `
        import { contains, linksTo, field, CardDef, Component } from "@cardstack/base/card-api";
        import StringField from "@cardstack/base/string";
        import { Person } from "./person";
        import { bxl, jq } from "@cardstack/bxl";

        export class Post extends CardDef {
          @field author = linksTo(Person);
          @field message = contains(StringField);
          @field nickName = contains(StringField, {
            computeVia: bxl(jq\`js_add(.author.firstName; "-poo")\`)
          })
          static isolated = class Isolated extends Component<typeof this> {
            <template>
              <h1><@fields.message/></h1>
              <h2><@fields.author/></h2>
            </template>
          }
        }
      `,
        );

        let { data: result } = await searchCardsForTest(
          realm.realmIndexQueryEngine,
          {
            filter: {
              on: {
                module: rri(`${testRealm}post`),
                name: 'Post',
              },
              eq: { nickName: 'Van Gogh-poo' },
            },
          },
        );
        assert.strictEqual(result.length, 1, 'found updated document');
      });

      test('can recover from a module sequence error', async function (assert) {
        await realm.write(
          'pet.gts',
          `
          import { contains, field, CardDef } from "@cardstack/base/card-api";
          import StringField from "@cardstack/base/string";
          import { Name } from "./name";

          export class Pet extends CardDef {
            @field name = contains(Name);
          }
        `,
        );

        await realm.write(
          'pet-apple.json',
          JSON.stringify({
            data: {
              attributes: {
                name: {
                  firstName: 'Apple',
                  lastName: 'Tangle',
                },
              },
              meta: {
                adoptsFrom: {
                  module: rri('./pet'),
                  name: 'Pet',
                },
              },
            },
          }),
        );

        await settlePrerenderHtmlJobs(testDbAdapter, realm.url);
        let response = await fetch(`${testRealm}pet-apple`, {
          headers: { Accept: SupportedMimeType.CardJson },
        });
        assert.strictEqual(
          response.status,
          500,
          'card endpoint returns error before dependency exists',
        );
        let errorDoc = await response.json();
        assert.strictEqual(
          errorDoc.errors?.[0]?.id,
          `${testRealm}pet-apple`,
          'error response references the card url',
        );

        await realm.write(
          'name.gts',
          `
          import { contains, field, FieldDef } from "@cardstack/base/card-api";
          import StringField from "@cardstack/base/string";

          export class Name extends FieldDef {
            @field firstName = contains(StringField);
            @field lastName = contains(StringField);
          }
        `,
        );

        await settlePrerenderHtmlJobs(testDbAdapter, realm.url);
        response = await fetch(`${testRealm}pet-apple`, {
          headers: { Accept: SupportedMimeType.CardJson },
        });
        assert.strictEqual(
          response.status,
          200,
          'card endpoint succeeds after dependency exists',
        );
        let doc = await response.json();
        assert.strictEqual(
          doc.data?.attributes?.name?.firstName,
          'Apple',
          'card response includes the resolved data',
        );
      });

      test('can successfully create instance after module sequence error is resolved', async function (assert) {
        await realm.write(
          'pet.gts',
          `
          import { contains, field, CardDef } from "@cardstack/base/card-api";
          import { Name } from "./name";

          export class Pet extends CardDef {
            @field name = contains(Name);
          }
        `,
        );

        await realm.write(
          'pet-ember.json',
          JSON.stringify({
            data: {
              attributes: {
                name: {
                  firstName: 'Ember',
                  lastName: 'Glow',
                },
              },
              meta: {
                adoptsFrom: {
                  module: rri('./pet'),
                  name: 'Pet',
                },
              },
            },
          }),
        );

        let response = await fetch(`${testRealm}pet-ember`, {
          headers: { Accept: SupportedMimeType.CardJson },
        });
        assert.strictEqual(
          response.status,
          500,
          'card endpoint returns error before dependency exists',
        );

        await realm.write(
          'name.gts',
          `
          import { contains, field, FieldDef } from "@cardstack/base/card-api";
          import StringField from "@cardstack/base/string";

          export class Name extends FieldDef {
            @field firstName = contains(StringField);
            @field lastName = contains(StringField);
          }
        `,
        );

        await realm.write(
          'pet-puffin.json',
          JSON.stringify({
            data: {
              attributes: {
                name: {
                  firstName: 'Puffin',
                  lastName: 'Light',
                },
              },
              meta: {
                adoptsFrom: {
                  module: rri('./pet'),
                  name: 'Pet',
                },
              },
            },
          }),
        );

        let createdResponse = await fetch(`${testRealm}pet-puffin`, {
          headers: { Accept: SupportedMimeType.CardJson },
        });
        assert.strictEqual(
          createdResponse.status,
          200,
          'created card can be fetched after dependency exists',
        );
        let fetchedDoc =
          (await createdResponse.json()) as LooseSingleCardDocument;
        assert.strictEqual(
          fetchedDoc.data?.attributes?.name?.lastName,
          'Light',
          'fetched card includes the expected attributes',
        );
      });

      test('can incrementally index instance that depends on updated card source consumed by other card sources', async function (assert) {
        await realm.write(
          'person.gts',
          `
          import { contains, field, Component, CardDef } from "@cardstack/base/card-api";
          import StringField from "@cardstack/base/string";
          import { bxl, jq } from "@cardstack/bxl";

          export class Person extends CardDef {
            @field firstName = contains(StringField);
            @field nickName = contains(StringField, {
              computeVia: bxl(jq\`js_add(.firstName; "-poo")\`)
            })
            static embedded = class Embedded extends Component<typeof this> {
              <template><@fields.firstName/> (<@fields.nickName/>)</template>
            }
            static fitted = class Fitted extends Component<typeof this> {
              <template><@fields.firstName/> (<@fields.nickName/>)</template>
            }
          }
        `,
        );

        await settlePrerenderHtmlJobs(testDbAdapter, realm.url);
        let { data: result } = await searchCardsForTest(
          realm.realmIndexQueryEngine,
          {
            filter: {
              on: {
                module: rri(`${testRealm}post`),
                name: 'Post',
              },
              eq: { 'author.nickName': 'Van Gogh-poo' },
            },
          },
        );
        assert.strictEqual(result.length, 1, 'found updated document');
      });

      test('can incrementally index instance that depends on deleted card source', async function (assert) {
        await realm.delete('post.gts');
        await settlePrerenderHtmlJobs(testDbAdapter, realm.url);
        {
          let { data: result } = await searchCardsForTest(
            realm.realmIndexQueryEngine,
            {
              filter: {
                type: {
                  module: rri(`${testRealm}post`),
                  name: 'Post',
                },
              },
            },
          );
          assert.deepEqual(
            result,
            [],
            'the deleted type results in no card instance results',
          );
        }
        let actual = await realm.realmIndexQueryEngine.cardDocument(
          new URL(`${testRealm}post-1`),
        );
        if (actual?.type === 'error') {
          assert.ok(actual.error.errorDetail.stack, 'stack trace is included');
          delete actual.error.errorDetail.stack;
          assert.strictEqual(
            actual.error.errorDetail.id,
            `${testRealm}post`,
            'error id is post module URL',
          );
          assert.true(
            actual.error.errorDetail.isCardError,
            'error is marked as a card error',
          );
          // The render surfaces the module 404 both as the primary error and
          // as a captured browser console entry; only the latter may ride in
          // additionalErrors — never a dependency error document.
          let additionalErrors = Array.isArray(
            actual.error.errorDetail.additionalErrors,
          )
            ? (actual.error.errorDetail.additionalErrors as {
                title?: string;
              }[])
            : [];
          assert.true(
            additionalErrors.every(
              (additionalError) => additionalError.title === 'Console error',
            ),
            `no additional dependency errors are present: ${JSON.stringify(
              additionalErrors,
            )}`,
          );
          assert.strictEqual(
            actual.error.errorDetail.message,
            `missing file ${testRealm}post`,
            'error message identifies missing module',
          );
          assert.strictEqual(
            actual.error.errorDetail.status,
            404,
            'error status is 404',
          );
          assert.strictEqual(
            actual.error.errorDetail.title,
            'Link Not Found',
            'error title is Link Not Found',
          );
          assert.ok(
            actual.error.errorDetail.deps?.includes(`${testRealm}post`),
            'error deps include missing module',
          );
        } else {
          assert.ok(false, 'search index entry is not an error document');
        }

        // when the definitions is created again, the instance should mend its broken link
        await realm.write(
          'post.gts',
          `
        import { contains, linksTo, field, CardDef, Component } from "@cardstack/base/card-api";
        import StringField from "@cardstack/base/string";
        import { Person } from "./person";
        import { bxl, jq } from "@cardstack/bxl";

        export class Post extends CardDef {
          @field author = linksTo(Person);
          @field message = contains(StringField);
          @field nickName = contains(StringField, {
            computeVia: bxl(jq\`js_add(.author.firstName; "-poo")\`)
          })
        }
      `,
        );
        {
          let { data: result } = await searchCardsForTest(
            realm.realmIndexQueryEngine,
            {
              filter: {
                on: {
                  module: rri(`${testRealm}post`),
                  name: 'Post',
                },
                eq: { nickName: 'Van Gogh-poo' },
              },
            },
          );
          assert.strictEqual(result.length, 1, 'found the post instance');
        }
      });

      test('terminates instance→instance error doc propagation at the first linksTo hop', async function (assert) {
        // Baseline: hassan (PetPerson, linksTo Pet, links to ringo) indexes
        // cleanly against the as-built fixture. Used as the post-recovery
        // reference state below.
        let hassanBaseline = await realm.realmIndexQueryEngine.instance(
          new URL(`${testRealm}hassan`),
        );
        assert.strictEqual(
          hassanBaseline?.type,
          'instance',
          'hassan is a clean instance before any breakage',
        );

        // Put ringo into instance-error state by pointing its `adoptsFrom` at
        // a module that does not exist. Pet.gts itself stays clean, so the
        // only error in play is at the instance level.
        await realm.write(
          'ringo.json',
          JSON.stringify({
            data: {
              attributes: { firstName: 'Ringo' },
              meta: {
                adoptsFrom: {
                  module: rri('./missing-pet-target'),
                  name: 'MissingPet',
                },
              },
            },
          } as LooseSingleCardDocument),
        );

        let ringoErrored = await realm.realmIndexQueryEngine.instance(
          new URL(`${testRealm}ringo`),
        );
        assert.strictEqual(
          ringoErrored?.type,
          'instance-error',
          'ringo is in error state once its adoptsFrom module is missing',
        );
        if (ringoErrored?.type === 'instance-error') {
          assert.ok(
            hasErrorDetail(ringoErrored.error, 'missing-pet-target'),
            'ringo error doc names the missing module — used below as the inheritance probe',
          );
        }

        // hassan (linksTo ringo) must NOT inherit ringo's error doc — and
        // critically, must NOT itself be in error. The broken slot renders
        // the placeholder inline; hassan stays a fully indexable instance.
        let hassanWithBrokenLink = await realm.realmIndexQueryEngine.instance(
          new URL(`${testRealm}hassan`),
        );
        assert.strictEqual(
          hassanWithBrokenLink?.type,
          'instance',
          'hassan with a broken linksTo target is a clean instance, not instance-error — broken slot renders the placeholder inline',
        );
        let hassanDeps = hassanWithBrokenLink?.deps ?? [];
        assert.ok(
          hassanDeps.some(
            (dep) =>
              dep === `${testRealm}ringo.json` || dep === `${testRealm}ringo`,
          ),
          'hassan deps still include ringo so invalidation fan-out continues to reach hassan when ringo changes',
        );

        // Recovery: restoring ringo re-indexes hassan via the
        // `itemsThatReference` fan-out, and hassan returns to a clean
        // instance entry.
        await realm.write(
          'ringo.json',
          JSON.stringify({
            data: {
              attributes: { firstName: 'Ringo' },
              meta: {
                adoptsFrom: { module: rri('./pet'), name: 'Pet' },
              },
            },
          } as LooseSingleCardDocument),
        );

        let hassanRecovered = await realm.realmIndexQueryEngine.instance(
          new URL(`${testRealm}hassan`),
        );
        assert.strictEqual(
          hassanRecovered?.type,
          'instance',
          'hassan recovers to a clean instance once ringo is restored',
        );
      });

      test('preserves module→instance error propagation alongside the instance→instance terminator', async function (assert) {
        // Companion to the instance→instance terminator above: when a module
        // breaks, instances backed by that module must still inherit the
        // module error in `additionalErrors`. Only the instance→instance hop
        // terminates.
        await realm.write(
          'pet.gts',
          `import { OnlyExistsInDreams } from "./does-not-exist";
           export class Pet extends OnlyExistsInDreams {}`,
        );

        await settlePrerenderHtmlJobs(testDbAdapter, realm.url);
        let ringoAfterModuleBreak = await realm.realmIndexQueryEngine.instance(
          new URL(`${testRealm}ringo`),
        );
        assert.strictEqual(
          ringoAfterModuleBreak?.type,
          'instance-error',
          'ringo cascades to instance-error via module→instance propagation',
        );
        if (ringoAfterModuleBreak?.type === 'instance-error') {
          assert.ok(
            hasErrorDetail(ringoAfterModuleBreak.error, 'does-not-exist'),
            'module→instance: ringo inherits Pet module error in additionalErrors',
          );
        }
      });

      test('the HTML render reports a broken module that only a template uses', async function (assert) {
        // A definition built from source doesn't reach such a module, so the
        // card's HTML row is where its error has to be.
        let htmlError = async (card: string) => {
          let [row] = (await testDbAdapter.execute(
            `SELECT error_doc FROM prerendered_html WHERE url = $1 AND type = 'instance'`,
            {
              bind: [`${testRealm}${card}.json`],
              coerceTypes: { error_doc: 'JSON' },
            },
          )) as { error_doc: SerializedError | null }[];
          return row.error_doc?.message;
        };
        // This card has the name of the module its template lacks.
        let missing = 'badge-missing';
        for (let { name, badge, message, card = `uses-${name}` } of [
          {
            name: 'missing',
            badge: undefined,
            message: /badge-missing/,
            card: missing,
          },
          {
            name: 'unparsable',
            badge: `export const Badge = <template>{{</template>;`,
            message: /badge-unparsable\.gts: Parse error/,
          },
          {
            name: 'throwing',
            badge: `throw new Error('badge exploded'); export const Badge = 1;`,
            message: /^badge exploded$/,
          },
        ]) {
          await realm.writeMany(
            new Map([
              ...(badge ? [[`badge-${name}.gts`, badge] as const] : []),
              [
                `uses-${name}.gts`,
                `
                import { CardDef, Component, StringField, contains, field } from "@cardstack/base/card-api";
                import { Badge } from "./badge-${name}";
                export class UsesBadge extends CardDef {
                  @field title = contains(StringField);
                  static isolated = class Isolated extends Component<typeof this> {
                    <template><Badge /></template>
                  };
                }
              `,
              ],
              [
                `${card}.json`,
                JSON.stringify({
                  data: {
                    type: 'card',
                    attributes: { title: 'Badge' },
                    meta: {
                      adoptsFrom: {
                        module: `./uses-${name}`,
                        name: 'UsesBadge',
                      },
                    },
                  },
                }),
              ],
            ]),
          );
          await settlePrerenderHtmlJobs(testDbAdapter, realm.url);
          assert.ok(
            message.test((await htmlError(card)) ?? ''),
            `${name}: ${await htmlError(card)}`,
          );
        }

        // The index row the Node indexer writes names no module that only a
        // template uses, so the HTML row has to.
        await testDbAdapter.execute(
          `UPDATE boxel_index SET has_error = false, error_doc = NULL, deps = $1 WHERE url = $2`,
          {
            bind: [
              JSON.stringify([`${testRealm}uses-missing`]),
              `${testRealm}${missing}.json`,
            ],
          },
        );
        await realm.write(
          'badge-missing.gts',
          `export const Badge = <template>ok</template>;`,
        );
        await settlePrerenderHtmlJobs(testDbAdapter, realm.url);
        assert.strictEqual(
          await htmlError(missing),
          undefined,
          'the card renders again once the module it lacked is there',
        );
      });

      test('can write several module files at once', async function (assert) {
        let mapOfWrites = new Map();
        mapOfWrites.set(
          'place.gts',
          `
        import { contains, field, CardDef } from "@cardstack/base/card-api";
        import StringField from "@cardstack/base/string";
        export class Place extends CardDef {
          @field name = contains(StringField);
        }
      `,
        );
        mapOfWrites.set(
          'country.gts',
          `
        import { contains, field, CardDef } from "@cardstack/base/card-api";
        import StringField from "@cardstack/base/string";
        export class Country extends CardDef {
          @field name = contains(StringField);
        }
      `,
        );
        mapOfWrites.set('notes.txt', 'Hello from writeMany');
        let result = await realm.writeMany(mapOfWrites);
        assert.strictEqual(result.length, 3, '3 files were written');
        assert.strictEqual(result[0].path, 'place.gts');
        assert.strictEqual(result[1].path, 'country.gts');
        assert.strictEqual(result[2].path, 'notes.txt');

        let place = await realm.realmIndexQueryEngine.file(
          new URL(`${testRealm}place.gts`),
        );
        assert.ok(place, 'place file is in the index');

        let country = await realm.realmIndexQueryEngine.file(
          new URL(`${testRealm}country.gts`),
        );
        assert.ok(country, 'country file is in the index');
        let fileEntry = await realm.realmIndexQueryEngine.file(
          new URL(`${testRealm}notes.txt`),
        );
        assert.ok(fileEntry, 'file entry is in the index');
        assert.strictEqual(
          realm.realmIndexUpdater.stats.filesIndexed,
          3,
          'indexed correct number of files',
        );
      });

      test('can write instances and module files and files at once', async function (assert) {
        let mapOfWrites = new Map();
        mapOfWrites.set(
          'city.gts',
          `
        import { contains, field, CardDef } from "@cardstack/base/card-api";
        import StringField from "@cardstack/base/string";
        export class City extends CardDef {
          @field name = contains(StringField);
        }
      `,
        );
        mapOfWrites.set(
          'city.json',
          JSON.stringify({
            data: {
              type: 'card',
              attributes: { name: 'Paris' },
              meta: {
                adoptsFrom: {
                  module: rri('./city'),
                  name: 'City',
                },
              },
            },
          }),
        );
        mapOfWrites.set('notes.txt', 'Hello from mixed writeMany');
        let result = await realm.writeMany(mapOfWrites);
        assert.strictEqual(result.length, 3, '3 files were written');
        assert.strictEqual(result[0].path, 'city.gts');
        assert.strictEqual(result[1].path, 'city.json');
        assert.strictEqual(result[2].path, 'notes.txt');

        let moduleFile = await realm.realmIndexQueryEngine.file(
          new URL(`${testRealm}city.gts`),
        );
        assert.ok(moduleFile, 'city file is in the index');

        let instance = await realm.realmIndexQueryEngine.instance(
          new URL(`${testRealm}city`),
        );
        assert.ok(instance, 'city instance is in the index');
        let fileEntry = await realm.realmIndexQueryEngine.file(
          new URL(`${testRealm}notes.txt`),
        );
        assert.ok(fileEntry, 'file entry for notes.txt is in the index');
        let instanceFileEntry = await realm.realmIndexQueryEngine.file(
          new URL(`${testRealm}city.json`),
        );
        assert.ok(
          instanceFileEntry,
          'file entry for city.json is in the index',
        );
        assert.deepEqual(
          {
            filesIndexed: realm.realmIndexUpdater.stats.filesIndexed,
            fileErrors: realm.realmIndexUpdater.stats.fileErrors,
            instancesIndexed: realm.realmIndexUpdater.stats.instancesIndexed,
            instanceErrors: realm.realmIndexUpdater.stats.instanceErrors,
          },
          {
            filesIndexed: 3,
            fileErrors: 0,
            instancesIndexed: 1,
            instanceErrors: 0,
          },
          'indexed correct number of files',
        );
      });

      test('can tombstone deleted files when running fromScratch indexing', async function (assert) {
        let prerenderBaseline = await maxPrerenderHtmlJobId(
          testDbAdapter,
          realm.url,
        );
        await realm.write(
          'test-file.json',
          JSON.stringify({
            data: {
              attributes: {
                firstName: 'Test Person',
              },
              meta: {
                adoptsFrom: {
                  module: rri('./person'),
                  name: 'Person',
                },
              },
            },
          }),
        );

        let testFile = await realm.realmIndexQueryEngine.instance(
          new URL(`${testRealm}test-file`),
        );
        assert.strictEqual(testFile?.type, 'instance', 'test file was indexed');
        // The write's render pass reads the file too. Removed behind the
        // realm's back, the file would read as missing while the realm still
        // records it as just created, and that pass would re-read it through
        // its whole re-read budget (see WrittenFileRereads).
        await settlePrerenderHtmlJobs(testDbAdapter, realm.url, {
          afterJobId: prerenderBaseline,
        });

        await adapter.remove('test-file.json'); // incremental doesn't get triggered (like in development) here bcos there is no filewatcher enabled
        realm.__testOnlyClearCaches();
        let fileExists = await adapter.exists('test-file.json');
        assert.false(fileExists);
        await realm.realmIndexUpdater.fullIndex();

        let deletedEntries = (await testDbAdapter.execute(
          `SELECT * FROM boxel_index where is_deleted = true and type = 'instance'`,
        )) as { url: string; is_deleted: boolean }[];

        assert.ok(
          deletedEntries.some(
            (entry) => entry.url === `${testRealm}test-file.json`,
          ),
          'found tombstone entry for deleted file',
        );
        assert.true(
          deletedEntries.every((entry) => entry.is_deleted),
          'all tombstones are marked as deleted',
        );

        // Verify the file is no longer retrievable through the query engine
        let deletedFile = await realm.realmIndexQueryEngine.instance(
          new URL(`${testRealm}test-file`),
        );
        assert.strictEqual(
          deletedFile,
          undefined,
          'deleted file is not retrievable',
        );
      });
    });

    module('per-file failure isolation', function (hooks) {
      let realm: Realm;
      let testDbAdapter: PgAdapter;
      // URL substring the wrapper fails prerender visits for; unset =
      // pass everything through to the real test prerenderer.
      let failVisitsFor: string | undefined;

      let delegatePromise: Promise<Prerenderer> | undefined;
      let delegate = () => (delegatePromise ??= getTestPrerenderer());
      // A transport-level failure (the prerender request aborting before a
      // response exists) can only be simulated at the Prerenderer seam —
      // the in-band error paths all require a response document.
      let interceptingPrerenderer: Prerenderer = {
        async prerenderModule(args) {
          return (await delegate()).prerenderModule(args);
        },
        async prerenderVisit(args) {
          if (failVisitsFor && args.url.includes(failVisitsFor)) {
            // As the prerender client throws it: marked a transient
            // request failure.
            throw markVisitRequestFailure(
              new Error(
                'Prerender request to /prerender-visit aborted after 120000ms (simulated transport failure)',
              ),
            );
          }
          return (await delegate()).prerenderVisit(args);
        },
        async runCommand(args) {
          return (await delegate()).runCommand(args);
        },
        async releaseBatch(args) {
          await (await delegate()).releaseBatch?.(args);
        },
      };

      hooks.beforeEach(function () {
        failVisitsFor = undefined;
      });

      setupPermissionedRealmCached(hooks, {
        mode: 'beforeEach',
        realmURL: testRealm,
        permissions: {
          '*': ['read'],
        },
        fileSystem: makeTestRealmFileSystem(),
        prerenderer: interceptingPrerenderer,
        onRealmSetup({ dbAdapter, testRealm: r }) {
          testDbAdapter = dbAdapter;
          realm = r;
        },
      });

      function mangoDoc(firstName: string): LooseSingleCardDocument {
        return {
          data: {
            attributes: { firstName },
            meta: {
              adoptsFrom: {
                module: rri('./person'),
                name: 'Person',
              },
            },
          },
        };
      }

      async function mangoIndexRows() {
        return (await testDbAdapter.execute(
          `SELECT type, has_error, is_deleted,
                  (pristine_doc IS NOT NULL) as has_pristine_doc,
                  error_doc->>'message' as error_message,
                  diagnostics->'transientRenderError'->>'message' as transient_message
           FROM boxel_index
           WHERE url = '${testRealm}mango.json'
           ORDER BY type`,
        )) as {
          type: string;
          has_error: boolean;
          is_deleted: boolean | null;
          has_pristine_doc: boolean;
          error_message: string | null;
          transient_message: string | null;
        }[];
      }

      test('a transport-level visit failure isolates to its file: the batch still commits and the card keeps its last-known-good rows', async function (assert) {
        failVisitsFor = 'mango.json';
        await realm.write('mango.json', JSON.stringify(mangoDoc('Mang-Mang')));

        let rows = await mangoIndexRows();
        assert.deepEqual(
          rows.map((row) => row.type).sort(),
          ['file', 'instance'],
          'both the file and instance rows exist for the failed card',
        );
        // The request failed, not the card: a transient failure with good
        // rows to keep is recorded in diagnostics, not as an error row.
        for (let row of rows) {
          assert.false(
            row.has_error,
            `the ${row.type} row is not stored as an error`,
          );
          assert.notOk(
            row.is_deleted,
            `the ${row.type} row is not tombstoned by the transient failure`,
          );
          assert.ok(
            row.transient_message?.includes('simulated transport failure'),
            `the ${row.type} row's diagnostics carry the underlying failure text`,
          );
        }
        let instanceRow = rows.find((row) => row.type === 'instance')!;
        assert.true(
          instanceRow.has_pristine_doc,
          'the instance row preserves the last-known-good serialization',
        );

        // The failure was isolated: the same job's other work still
        // committed. A sibling card written in the same realm version
        // remains searchable, proving batch.done() ran.
        let { data: others } = await searchCardsForTest(
          realm.realmIndexQueryEngine,
          {
            filter: {
              on: { module: rri(`${testRealm}person`), name: 'Person' },
              eq: { firstName: 'Van Gogh' },
            },
          },
        );
        assert.strictEqual(
          others.length,
          1,
          'sibling cards are still searchable after the failed visit',
        );

        // Recovery: once the transport failure clears, a rewrite indexes
        // normally and the error state washes out.
        failVisitsFor = undefined;
        await realm.write(
          'mango.json',
          JSON.stringify(mangoDoc('Mango Recovered')),
        );
        rows = await mangoIndexRows();
        assert.true(
          rows.every((row) => !row.has_error && !row.transient_message),
          'the recorded failure clears once the visit succeeds',
        );
        let { data: recovered } = await searchCardsForTest(
          realm.realmIndexQueryEngine,
          {
            filter: {
              on: { module: rri(`${testRealm}person`), name: 'Person' },
              eq: { firstName: 'Mango Recovered' },
            },
          },
        );
        assert.strictEqual(
          recovered.length,
          1,
          'the recovered card is searchable with its new content',
        );
      });

      test('a failed visit for a brand-new card records an instance error via the source-parse fallback', async function (assert) {
        // A brand-new file has no prior index row, so the batch's
        // tombstoned-types oracle can't identify it as a card — this is
        // the path where the source re-parse fallback must decide.
        failVisitsFor = 'pistachio.json';
        await realm.write(
          'pistachio.json',
          JSON.stringify({
            data: {
              attributes: { firstName: 'Pistachio' },
              meta: {
                adoptsFrom: {
                  module: rri('./person'),
                  name: 'Person',
                },
              },
            },
          } as LooseSingleCardDocument),
        );

        let rows = (await testDbAdapter.execute(
          `SELECT type, has_error, is_deleted,
                  error_doc->>'message' as error_message
           FROM boxel_index
           WHERE url = '${testRealm}pistachio.json'
           ORDER BY type`,
        )) as {
          type: string;
          has_error: boolean;
          is_deleted: boolean | null;
          error_message: string | null;
        }[];
        assert.deepEqual(
          rows.map((row) => row.type).sort(),
          ['file', 'instance'],
          'both file and instance error rows are recorded for the new card',
        );
        for (let row of rows) {
          assert.true(
            row.has_error,
            `the ${row.type} row carries the failure as an error`,
          );
          assert.notOk(row.is_deleted, `the ${row.type} row is not deleted`);
          assert.ok(
            row.error_message?.includes('simulated transport failure'),
            `the ${row.type} row's error_doc carries the underlying failure text`,
          );
        }
      });
    });
  });
});
