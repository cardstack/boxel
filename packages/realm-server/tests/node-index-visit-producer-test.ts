import QUnit from 'qunit';
const { module, test } = QUnit;
import { writeFileSync } from 'fs';
import { basename, join } from 'path';

import type {
  InstanceEntry,
  InstanceErrorIndexEntry,
  JobInfo,
  LooseCardResource,
  Realm,
  VirtualNetwork,
} from '@cardstack/runtime-common';
import { performCardIndexing } from '@cardstack/runtime-common/index-runner/card-indexer';
import type { AllowedDifferenceCode } from '@cardstack/runtime-common/index-runner/compare-index-results';
import { IndexRunnerDependencyManager } from '@cardstack/runtime-common/index-runner/dependency-resolver';
import type { LinkedCardReader } from '@cardstack/runtime-common/index-runner/linked-card-reader';
import type { IndexVisitRenderResult } from '@cardstack/runtime-common/index-runner/visit-file';
import type { PgAdapter } from '@cardstack/postgres';
import { setupPermissionedRealmCached, testPort } from './helpers/index.ts';
import { IndexVisits } from './helpers/index-visits.ts';
import { testRowParity, type KnownGap } from './helpers/row-parity.ts';

const REALM = `http://127.0.0.1:${testPort(4463)}/node-visit/`;
const OWNER = '@node-test_realm:localhost';

const MODULES: Record<string, string> = {
  'person.gts': `
import { CardDef, Component, StringField, field, contains, linksTo } from '@cardstack/base/card-api';
import { Avatar } from './avatar';
import { City } from './city';
export class Person extends CardDef {
  static displayName = 'Person';
  @field nick = contains(StringField);
  @field city = linksTo(() => City);
  static embedded = class Embedded extends Component<typeof this> {
    <template><Avatar @name={{@model.nick}} /></template>
  };
}
`,
  'avatar.gts': `export const Avatar = <template><b>{{@name}}</b></template>;`,
  // Its formula reads the mayor's city, which can be the city itself.
  'city.gts': `
import { CardDef, StringField, field, contains, linksTo } from '@cardstack/base/card-api';
import { bxl, jq } from '@cardstack/bxl';
import { Person } from './person';
export class City extends CardDef {
  static displayName = 'City';
  @field label = contains(StringField);
  @field mayor = linksTo(() => Person);
  @field mayorCity = contains(StringField, { computeVia: bxl(jq\`.mayor.city.label\`) });
}
`,
  'money.ts': `
import { fx } from '@cardstack/bxl';
export const netOf = fx\`def netOf(amount; pct): amount - amount * pct / 100;\`;
`,
  'price.gts': `
import { FieldDef, field, contains } from '@cardstack/base/card-api';
import NumberField from '@cardstack/base/number';
import { bxl } from '@cardstack/bxl';
export class Price extends FieldDef {
  @field amount = contains(NumberField);
  @field doubled = contains(NumberField, { computeVia: bxl\`Amount * 2\` });
}
`,
  'order.gts': `
import { CardDef, StringField, field, contains, containsMany, linksTo, linksToMany } from '@cardstack/base/card-api';
import NumberField from '@cardstack/base/number';
import { FileDef } from '@cardstack/base/file-api';
import { bxl, jq } from '@cardstack/bxl';
import { Person } from './person';
import { Price } from './price';
import { netOf } from './money';
export class Order extends CardDef {
  static displayName = 'Order';
  @field title = contains(StringField);
  @field subtotal = contains(NumberField);
  @field prices = containsMany(Price);
  @field total = contains(NumberField, { computeVia: bxl.with({ netOf })\`netOf(Subtotal; 10)\` });
  @field customer = linksTo(() => Person, { searchable: ['city'] });
  @field watchers = linksToMany(() => Person, { searchable: true });
  @field seller = linksTo(() => Person);
  @field sellerNick = contains(StringField, { computeVia: bxl(jq\`.seller.nick\`) });
  @field sellerCity = contains(StringField, { computeVia: bxl(jq\`.seller.city.label\`) });
  @field unread = linksTo(() => Person);
  @field receipt = linksTo(() => FileDef, { searchable: true });
}
`,
  // Computed fields written in JavaScript.
  'badge.gts': `
import { CardDef, StringField, field, contains } from '@cardstack/base/card-api';
import { Price } from './price';
export class Badge extends CardDef {
  static displayName = 'Badge';
  @field name = contains(StringField);
  @field price = contains(Price);
  @field label = contains(StringField, {
    computeVia: function (this: Badge) { return this.name ? 'Badge: ' + this.name : 'Nameless'; },
  });
  @field loud = contains(StringField, {
    computeVia: function (this: Badge) {
      try { return this.name.toUpperCase(); } catch { return 'No name'; }
    },
  });
}
`,
  // Reads the names of its own realm and of a linked card's.
  'branch.gts': `
import { CardDef, StringField, field, contains, linksTo, realmInfo } from '@cardstack/base/card-api';
import { bxl } from '@cardstack/bxl';
export class Branch extends CardDef {
  static displayName = 'Branch';
  @field partner = linksTo(() => Branch);
  @field office = contains(StringField, { computeVia: bxl\`realmName() & " office"\` });
  @field partnerOffice = contains(StringField, { computeVia: bxl\`Partner | realmName()\` });
  @field written = contains(StringField, {
    computeVia: function (this: Branch) { return this[realmInfo]?.name; },
  });
}
`,
  'poster.gts': `
import { CardDef, StringField, field, contains } from '@cardstack/base/card-api';
export class Poster extends CardDef {
  static displayName = 'Poster';
  static captures = {
    hero: { format: 'isolated', width: 80, height: 60, useAsThumbnail: true },
  };
  @field headline = contains(StringField);
}
`,
  // The translator takes no body that reads the clock.
  'clock.gts': `
import { CardDef, field, contains } from '@cardstack/base/card-api';
import NumberField from '@cardstack/base/number';
export class Clock extends CardDef {
  @field now = contains(NumberField, { computeVia: function () { return Date.now(); } });
}
`,
  // One of its links can be to a card of any type.
  'watch.gts': `
import { CardDef, StringField, field, contains, linksTo } from '@cardstack/base/card-api';
import { bxl, jq } from '@cardstack/bxl';
import { Person } from './person';
export class Watch extends CardDef {
  @field clock = linksTo(() => CardDef);
  @field owner = linksTo(() => Person);
  @field clockTitle = contains(StringField, { computeVia: bxl(jq\`.clock.cardTitle\`) });
}
`,
  // A formula that fails, and one long enough for its run to check the clock.
  'faulty.gts': `
import { CardDef, StringField, field, contains } from '@cardstack/base/card-api';
import NumberField from '@cardstack/base/number';
import { bxl, jq } from '@cardstack/bxl';
export class Failing extends CardDef {
  @field name = contains(StringField);
  @field failing = contains(StringField, { computeVia: bxl(jq\`0 | keys\`) });
}
export class Slow extends CardDef {
  @field slow = contains(NumberField, { computeVia: bxl(jq\`[range(30000)] | length\`) });
}
`,
  'unparsable.gts': `
import { CardDef } from '@cardstack/base/card-api';
export class Unparsable extends CardDef {
`,
  // Its own module is sound, and the type of one of its links isn't.
  'reaches-broken.gts': `
import { CardDef, StringField, field, contains, linksTo } from '@cardstack/base/card-api';
import { Unparsable } from './unparsable';
export class ReachesBroken extends CardDef {
  @field label = contains(StringField);
  @field other = linksTo(() => Unparsable);
}
`,
};

function card(
  module: string,
  name: string,
  attributes: Record<string, unknown> = {},
  links: Record<string, string> = {},
): { data: LooseCardResource } {
  return {
    data: {
      type: 'card',
      attributes,
      relationships: Object.fromEntries(
        Object.entries(links).map(([field, self]) => [
          field,
          { links: { self } },
        ]),
      ),
      meta: { adoptsFrom: { module, name } },
    },
  } as { data: LooseCardResource };
}

const CARDS: Record<string, { data: LooseCardResource }> = {
  'people/ann.json': card(
    '../person',
    'Person',
    { nick: 'Ann' },
    { city: '../cities/nyc' },
  ),
  'people/bob.json': card(
    '../person',
    'Person',
    { nick: 'Bob' },
    { city: '../cities/rome' },
  ),
  // Ann's city, whose mayor is Ann.
  'cities/nyc.json': card(
    '../city',
    'City',
    { label: 'NYC' },
    { mayor: '../people/ann' },
  ),
  'cities/rome.json': card('../city', 'City', { label: 'Rome' }),
  'orders/bare.json': card('../order', 'Order', { title: 'bare' }),
  'orders/linked.json': card(
    '../order',
    'Order',
    { subtotal: 10, prices: [{ amount: 1 }, { amount: 2.5 }] },
    {
      customer: '../people/ann',
      seller: '../people/bob',
      'watchers.0': '../people/bob',
      unread: '../people/ann',
      receipt: '../files/receipt.txt',
    },
  ),
  'orders/dangling.json': card(
    '../order',
    'Order',
    {},
    { customer: '../people/none', seller: '../people/gone' },
  ),
  'badges/named.json': card('../badge', 'Badge', {
    name: 'Gold',
    price: { amount: 3 },
  }),
  'badges/nameless.json': card('../badge', 'Badge'),
  'branches/east.json': card(
    '../branch',
    'Branch',
    {},
    { partner: '../branches/west' },
  ),
  'branches/west.json': card('../branch', 'Branch'),
  'posters/show.json': card('../poster', 'Poster', { headline: 'Tonight' }),
  'plain.json': card('@cardstack/base/card-api', 'CardDef', {
    cardInfo: { name: 'Plain' },
  }),
};

const REALM_CONFIG = card('@cardstack/base/realm-config', 'RealmConfig', {
  cardInfo: { name: 'Harbor' },
});

const BROKEN_CARDS: Record<string, { data: LooseCardResource }> = {
  'broken/unparsable.json': card('../unparsable', 'Unparsable'),
  'broken/reaches.json': card('../reaches-broken', 'ReachesBroken', {
    label: 'sound',
  }),
  'broken/missing-module.json': card('../no-such-module', 'Nothing'),
  'broken/missing-export.json': card('../person', 'Nobody'),
  // Only the browser fails to index it. Node gives the field `null`.
  'faulty/failing.json': card('../faulty', 'Failing', { name: 'Kept' }),
};

// Cards the Node producer has no row for, or one the browser doesn't give.
const UNCOMPARED_CARDS: Record<string, { data: LooseCardResource }> = {
  'clocks/now.json': card('../clock', 'Clock'),
  'watches/one.json': card(
    '../watch',
    'Watch',
    {},
    { clock: '../clocks/now', owner: '../people/ann' },
  ),
  // Links to a card whose own type holds a compound field.
  'watches/badge.json': card(
    '../watch',
    'Watch',
    {},
    { clock: '../badges/named' },
  ),
  'faulty/slow.json': card('../faulty', 'Slow'),
};

const FILES: Record<string, string> = {
  'files/receipt.txt': 'paid in full\n',
  'files/notes.md': '---\ntitle: Notes\n---\n# Notes\n\nSome *text*.\n',
  'files/bad-frontmatter.md': '---\ntitle: [unclosed\n---\n# Still a file\n',
  'files/rows.csv': 'name,age\nAnn,30\nBob,41\n',
  'files/data.json': '{"plain": ["json", 1]}',
  'files/page.html': '<html><head><title>Page</title></head><body>Hi</body>',
  'files/dot.svg':
    '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="2"></svg>',
  'files/helper.ts': 'export function help(a: number) { return a; }\n',
  'files/unknown.xyz': 'no type has this extension',
  // Its extension's type refuses the bytes, so a supertype describes it.
  'files/not-a.png': 'this is text',
  'files/skill.md':
    '---\nname: Greeter\ndescription: Greets\nboxel:\n  kind: skill\n---\n# Greet\n',
  'files/tooled-skill.md':
    '---\nname: Tooled\ndescription: Has a tool\nboxel:\n  kind: skill\n  tools:\n    - codeRef:\n        module: ./no-such-tool\n        name: default\n---\n# Tooled\n',
};
// Files whose bytes no text holds, in base64, written to the realm as they are.
const BINARY_FILES: Record<string, string> = {
  'files/dot.png':
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  // A twentieth of a second of a tone, which the browser decodes.
  'files/tone.flac':
    'ZkxhQ4AAACICQAJAAADGAADGAfQA8AAAAZCbGfA0kXS+fHG2JaA4ABUG//h0CAABjyROAAAFawoyDcUPtg/NDgUKlOYyIIeAiUOT8KO+ruIW/lKAKatRQTEhGE5WmJiLIWUk11JSFlFKkYRlqFkUTCcplyiSJKEavLiYVCkUtGJzCMSkUJieWy1QoklSmWtSUEYWUmXrEYlIWSl10mFIiyWI0mrUUExIRhOVpiYiyFlJNdSUhZRSpGEZahZFEwnKZcokiShGry4mFQpFLRicwjEpFCYnlstUKJJUplrUlBGFlJl6xGJSFkpddJhSIHIt',
};

// The allowed differences each card is expected to have, beside the
// `narrower-index-edge` that a card whose types render other modules has.
const EXPECTED_CODES: Record<string, AllowedDifferenceCode[]> = {
  'badges/nameless.json': ['fallback-null'],
};

const KNOWN_GAPS: Record<string, KnownGap> = {
  'broken/reaches.json': {
    why: 'the tab stops at the module that does not parse, before it records what the others import; the Node dep only re-indexes the card more often',
    differences: ['deps (whole column) @cardstack/base/card-api, only in Node'],
  },
  'faulty/failing.json': {
    why: 'a formula that fails is `null` in Node, which names the field in `failedFields`, and fails the whole card in the browser',
    differences: [
      'error_doc (whole column), browser: instance-error 500, Node: none',
    ],
  },
  'files/tone.flac': {
    why: 'only the browser’s audio decoder gives a FLAC’s waveform, so the producer reports the extract as one it can’t make',
    differences: [
      'file extract refused: audio-waveform',
      ...['search_doc waveform', 'pristine_doc attributes.waveform'].flatMap(
        (waveform) =>
          [
            'algorithm',
            'barCount',
            'barsJson',
            'channelCount',
            'decodeError',
            'decodeStatus',
            'durationSeconds',
            'peakAmplitude',
            'rmsAmplitude',
            'sampleRateHz',
          ].map((path) => `file row ${waveform}.${path}`),
      ),
    ],
  },
  'files/tooled-skill.md': {
    why: 'a tool’s definition takes running its module, so the producer reports the extract as one it can’t make',
    differences: [
      'file extract refused: skill-tool-definitions',
      'file row diagnostics toolSchemaErrors',
      ...[
        '@cardstack/base/big-integer',
        '@cardstack/base/boolean',
        '@cardstack/base/code-ref',
        '@cardstack/base/commands/search-card-result',
        '@cardstack/base/date',
        '@cardstack/base/datetime',
        '@cardstack/base/number',
        '@cardstack/base/string',
        `${REALM}files/no-such-tool`,
      ].map(
        (dep) => `file row deps (whole column) ${dep}, only in the browser`,
      ),
    ],
  },
};

module(basename(import.meta.filename), function (hooks) {
  let dbAdapter: PgAdapter;
  let virtualNetwork: VirtualNetwork;
  let realm: Realm;
  let visits: IndexVisits;

  setupPermissionedRealmCached(hooks, {
    realmURL: new URL(REALM),
    permissions: {
      '*': ['read'],
      [OWNER]: ['read', 'write', 'realm-owner'],
    },
    fileSystem: {
      ...MODULES,
      ...FILES,
      ...(CARDS as Record<string, any>),
      'realm.json': REALM_CONFIG as any,
      ...(BROKEN_CARDS as Record<string, any>),
      ...(UNCOMPARED_CARDS as Record<string, any>),
    },
    onRealmSetup(args) {
      ({ dbAdapter, virtualNetwork, testRealm: realm } = args);
      for (let [file, bytes] of Object.entries(BINARY_FILES)) {
        writeFileSync(
          join(args.testRealmPath, file),
          Buffer.from(bytes, 'base64'),
        );
      }
    },
  });

  hooks.beforeEach(async function () {
    visits = await IndexVisits.of({ realm, dbAdapter });
  });

  testRowParity(() => ({ realm, dbAdapter }), {
    files: [
      ...Object.keys(MODULES),
      ...Object.keys(FILES),
      ...Object.keys(BINARY_FILES),
      ...Object.keys(CARDS),
      ...Object.keys(BROKEN_CARDS),
    ],
    knownGaps: KNOWN_GAPS,
    expectedCodes: EXPECTED_CODES,
    // Only templates use the avatar, and the type a linked file gets from its
    // extension. A card whose type its module doesn't export depends on that
    // module alone.
    isRenderEdgeOnly: (file, dep) =>
      dep === `${REALM}avatar` ||
      dep === '@cardstack/base/text-file-def' ||
      (file === 'broken/missing-export.json' && dep !== `${REALM}person`),
  });

  const jobInfo: JobInfo = {
    jobId: 4_000_000,
    reservationId: 1,
    priority: 0,
    queueWaitMs: null,
    concurrencyGroup: null,
    laneFamily: null,
  };

  // The entry the worker would write for a card's result.
  async function entryFor(
    file: string,
    { card, diagnostics, ...result }: IndexVisitRenderResult,
  ): Promise<InstanceEntry | InstanceErrorIndexEntry> {
    let url = new URL(REALM + file);
    let entries: (InstanceEntry | InstanceErrorIndexEntry)[] = [];
    await performCardIndexing({
      path: file,
      lastModified: result.lastModified,
      resourceCreatedAt: result.resourceCreatedAt,
      resource: result.parsedCardResource!,
      fileURL: url.href,
      instanceURL: new URL(url.href.replace(/\.json$/, '')),
      realmURL: new URL(REALM),
      jobInfo,
      precomputedRenderResult: card!,
      diagnostics,
      dependencyResolver: new IndexRunnerDependencyManager({
        realmURL: new URL(REALM),
        virtualNetwork,
        readDefinitionCacheEntries: async (moduleUrls) =>
          await visits.definitions.lookup.getCachedDefinitionsBatch({
            moduleUrls,
            cacheScope: 'public',
            authUserId: '',
            resolvedRealmURL: REALM,
          }),
        getDependencyRows: async () => [],
        getOrderingDependencyRows: async () => [],
        getInvalidations: () => [],
      }),
      virtualNetwork,
      updateEntry: async (_url, entry) => {
        entries.push(entry);
      },
      logWarn() {},
    });
    return entries[0];
  }

  test('a card whose definition can’t be built has an error that names the broken module', async function (assert) {
    await visits.withLinks(async (links) => {
      let producer = visits.nodeProducer();
      for (let [file, module] of [
        ['broken/unparsable.json', 'unparsable'],
        ['broken/reaches.json', 'unparsable'],
      ]) {
        let result = await visits.visitInNode(producer, file, links);
        assert.strictEqual(result.card?.error?.type, 'instance-error', file);
        assert.strictEqual(result.rejected, undefined, file);
        assert.strictEqual(result.fileExtract?.status, 'ready', file);
        let entry = await entryFor(file, result);
        if (entry.type !== 'instance-error') {
          assert.ok(false, `${file}: ${entry.type}`);
          continue;
        }
        assert.true(
          entry.error.deps?.includes(REALM + module),
          `${file}: ${JSON.stringify(entry.error.deps)}`,
        );
        let { error } = (
          await visits.definitions.lookup.getCachedDefinitionsBatch({
            moduleUrls: [REALM + module],
            cacheScope: 'public',
            authUserId: '',
            resolvedRealmURL: REALM,
          })
        )[REALM + module];
        assert.true(
          [entry.error, ...(entry.error.additionalErrors ?? [])].some(
            ({ message }) => message === error!.error.message,
          ),
          `${file}: the worker forwards the module's own error`,
        );
      }
    });
  });

  test('a definition the Node indexer can’t compute is a rejection, with why', async function (assert) {
    await visits.withLinks(async (links) => {
      let result = await visits.visitInNode(
        visits.nodeProducer(),
        'clocks/now.json',
        links,
      );
      assert.true((result.rejected?.reasons.length ?? 0) > 0);
      assert.strictEqual(result.card?.error?.type, 'instance-error');
    });
  });

  test('an error’s deps don’t depend on the cards visited before', async function (assert) {
    let depsAfter = async (...before: string[]) =>
      await visits.withLinks(async (links) => {
        let producer = visits.nodeProducer();
        for (let file of before) {
          await visits.visitInNode(producer, file, links);
        }
        let { card, rejected } = await visits.visitInNode(
          producer,
          'watches/one.json',
          links,
        );
        assert.true(rejected!.reasons.length > 0, 'a linked type is rejected');
        return card!.error!.error.deps!;
      });
    let alone = await depsAfter();
    assert.true(alone.includes(`${REALM}clocks/now.json`), alone.join());
    assert.deepEqual(
      (await depsAfter('orders/linked.json', 'people/ann.json')).sort(),
      alone.sort(),
    );
  });

  test('the definitions a visit names don’t depend on the cards visited before', async function (assert) {
    await visits.withLinks(async (links) => {
      let namedBy = async (
        producer: ReturnType<typeof visits.nodeProducer>,
        file: string,
      ) =>
        (await visits.visitInNode(producer, file, links)).definitions
          .map(({ module, name }) => `${module}/${name}`)
          .sort();
      let shared = visits.nodeProducer();
      let files = [...Object.keys(CARDS), 'watches/badge.json'];
      for (let file of files) {
        await namedBy(shared, file);
      }
      for (let file of files) {
        assert.deepEqual(
          await namedBy(shared, file),
          await namedBy(visits.nodeProducer(), file),
          file,
        );
      }
      assert.true(
        (await namedBy(shared, 'watches/badge.json')).includes(
          `${REALM}price/Price`,
        ),
        'a linked card’s compound type is named',
      );
      assert.false(
        (await namedBy(shared, 'people/ann.json')).includes(
          `${REALM}city/City`,
        ),
        'the type of a link that is only stored isn’t',
      );
    });
  });

  test('names the fields whose formulas failed', async function (assert) {
    await visits.withLinks(async (links) => {
      let { card, failedFields } = await visits.visitInNode(
        visits.nodeProducer(),
        'faulty/failing.json',
        links,
      );
      assert.deepEqual(
        failedFields!.map(({ field }) => field),
        ['failing'],
      );
      assert.true(/keys/.test(failedFields![0].error), failedFields![0].error);
      let { attributes } = card!.serialized!.data;
      assert.strictEqual(attributes!.failing, null);
      assert.strictEqual(attributes!.name, 'Kept');
    });
  });

  test('a formula that runs out of time leaves the card without a result', async function (assert) {
    await visits.withLinks(async (links) => {
      let producer = visits.nodeProducer();
      // The clock a formula's time limit reads, as a stalled process sees it.
      let { now } = Date;
      let time = now();
      Date.now = () => (time += 100);
      let result: Awaited<ReturnType<typeof visits.visitInNode>>;
      try {
        result = await visits.visitInNode(producer, 'faulty/slow.json', links);
      } finally {
        Date.now = now;
      }
      assert.true(/runtime limit/.test(result.timedOut?.message ?? ''));
      assert.strictEqual(result.card, undefined);
      assert.strictEqual(result.fileExtract?.status, 'ready');
      let next = await visits.visitInNode(producer, 'people/ann.json', links);
      assert.strictEqual(next.timedOut, undefined);
      assert.ok(next.card?.serialized, 'the next visit is unaffected');
    });
  });

  test('a file that can’t be read to its end fails the visit', async function (assert) {
    let png = Buffer.from(BINARY_FILES['files/dot.png'], 'base64');
    await visits.withLinks(async (links) => {
      await assert.rejects(
        visits.visitInNode(visits.nodeProducer(), 'files/dot.png', links, {
          openFile: async () =>
            new ReadableStream<Uint8Array>(
              {
                start: (controller) =>
                  controller.enqueue(new Uint8Array(png.subarray(0, 8))),
                pull(controller) {
                  controller.error(new Error('the connection was reset'));
                },
              },
              { highWaterMark: 0 },
            ),
        }),
        /the connection was reset/,
      );
    });
  });

  // The reader, with one read of `id` answered by `answer` instead.
  function answeringOnce(
    links: LinkedCardReader,
    id: string,
    answer: () => ReturnType<LinkedCardReader['read']>,
  ): LinkedCardReader {
    let answered = false;
    return new Proxy(links, {
      get(target, property) {
        if (property === 'read') {
          return async (asked: string) => {
            if (asked === id && !answered) {
              answered = true;
              return await answer();
            }
            return await target.read(asked);
          };
        }
        let value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }

  // Each fails once, so that a visit which took the failure for the card's own
  // would go on to write its error.
  test('a linked-card read that throws fails the visit, and not the next one', async function (assert) {
    await visits.withLinks(async (links) => {
      let producer = visits.nodeProducer();
      let failing = answeringOnce(links, `${REALM}people/bob`, async () => {
        throw new Error('the database went away');
      });
      await assert.rejects(
        visits.visitInNode(producer, 'orders/linked.json', failing),
        /the database went away/,
      );
      let { card } = await visits.visitInNode(
        producer,
        'orders/linked.json',
        failing,
      );
      assert.strictEqual(card?.error, undefined);
      assert.strictEqual(card?.serialized?.data.attributes?.sellerNick, 'Bob');
    });
  });

  test('a definition lookup that throws fails the visit, and not the next one', async function (assert) {
    await visits.withLinks(async (links) => {
      // The card's own type, and one that only its links have.
      for (let name of ['Order', 'Person']) {
        let definitions = visits.definitions.definitionsFor(OWNER);
        let failed = false;
        let producer = visits.nodeProducer({
          ...definitions,
          async lookup(codeRef) {
            if ('name' in codeRef && codeRef.name === name && !failed) {
              failed = true;
              throw new Error('the database went away');
            }
            return await definitions.lookup(codeRef);
          },
        });
        await assert.rejects(
          visits.visitInNode(producer, 'orders/linked.json', links),
          /the database went away/,
          name,
        );
        let { card } = await visits.visitInNode(
          producer,
          'orders/linked.json',
          links,
        );
        assert.strictEqual(card?.error, undefined, name);
        assert.strictEqual(
          card?.serialized?.data.attributes?.sellerNick,
          'Bob',
          name,
        );
      }
    });
  });

  test('a linked card whose realm doesn’t answer is a broken link that the result names, and the next visit tries again', async function (assert) {
    await visits.withLinks(async (links) => {
      let producer = visits.nodeProducer();
      let failing = answeringOnce(links, `${REALM}people/bob`, async () => ({
        status: 'error',
        reason: 'read-failed',
      }));
      let { card, diagnostics, failedReads } = await visits.visitInNode(
        producer,
        'orders/linked.json',
        failing,
      );
      assert.deepEqual(failedReads, [`${REALM}people/bob`]);
      assert.strictEqual(card?.serialized?.data.attributes?.sellerNick, null);
      assert.deepEqual(
        diagnostics?.brokenLinks?.map(({ fieldName, kind }) => [
          fieldName,
          kind,
        ]),
        [
          ['watchers', 'error'],
          ['seller', 'error'],
        ],
      );

      let next = await visits.visitInNode(
        producer,
        'orders/linked.json',
        failing,
      );
      assert.deepEqual(next.failedReads, []);
      assert.strictEqual(
        next.card?.serialized?.data.attributes?.sellerNick,
        'Bob',
      );
    });
  });

  test('a card that reads its realm’s name depends on the realm’s config', async function (assert) {
    await visits.withLinks(async (links) => {
      let producer = visits.nodeProducer();
      let { card } = await visits.visitInNode(
        producer,
        'branches/east.json',
        links,
      );
      let { office, partnerOffice, written } =
        card!.serialized!.data.attributes!;
      assert.deepEqual(
        { office, partnerOffice, written },
        {
          office: 'Harbor office',
          partnerOffice: 'Harbor',
          written: 'Harbor',
        },
      );
      assert.true(card!.deps!.includes(`${REALM}realm.json`));

      let other = await visits.visitInNode(
        producer,
        'badges/named.json',
        links,
      );
      assert.false(other.card!.deps!.includes(`${REALM}realm.json`));
    });
  });

  test('refuses to read linked cards from a second snapshot', async function (assert) {
    let producer = visits.nodeProducer();
    await visits.withLinks(async (links) => {
      await visits.visitInNode(producer, 'people/ann.json', links);
    });
    await visits.withLinks(async (links) => {
      await assert.rejects(
        visits.visitInNode(producer, 'people/bob.json', links),
        /through one reader/,
      );
    });
  });

  test('a visit says where its time went', async function (assert) {
    await visits.withLinks(async (links) => {
      let producer = visits.nodeProducer();
      let first = (
        await visits.visitInNode(producer, 'orders/linked.json', links)
      ).diagnostics!.nodeVisit!;
      assert.true(first.definitionMisses > 0, 'builds the definitions');
      assert.true(first.evaluations > 0, 'evaluates formulas');
      // Ann, her city, Bob, his city and the receipt.
      assert.strictEqual(first.linkLoads, 5);
      let phases = [
        first.fileReadMs,
        first.definitionsMs,
        first.evaluationMs,
        first.linksMs,
        first.fileExtractMs,
      ];
      assert.deepEqual(
        phases.filter((ms) => ms < 0),
        [],
      );
      let sum = phases.reduce((sum, ms) => sum + ms, 0);
      assert.true(
        sum <= first.totalMs + 1,
        `no time is counted twice: ${JSON.stringify(first)}`,
      );

      // A pass builds a definition and reads a linked card once.
      let second = (
        await visits.visitInNode(producer, 'orders/linked.json', links)
      ).diagnostics!.nodeVisit!;
      assert.strictEqual(second.definitionMisses, 0);
      assert.true(second.definitionHits > 0);
      assert.strictEqual(second.linkLoads, 0);

      // A producer made later finds the definitions in the cache.
      let later = (
        await visits.visitInNode(
          visits.nodeProducer(),
          'people/ann.json',
          links,
        )
      ).diagnostics!.nodeVisit!;
      assert.strictEqual(later.definitionMisses, 0);
      assert.true(later.definitionHits > 0);
    });
  });
});
