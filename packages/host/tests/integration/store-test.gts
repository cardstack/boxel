import { destroy } from '@ember/destroyable';
import { service } from '@ember/service';
import {
  type RenderingTestContext,
  find,
  waitUntil,
  waitFor,
  click,
  typeIn,
  settled,
} from '@ember/test-helpers';

import GlimmerComponent from '@glimmer/component';
import { cached, tracked } from '@glimmer/tracking';

import BooleanField from '@cardstack/base/boolean';
import {
  CardDef,
  contains,
  field,
  linksTo,
  linksToMany,
  Component,
} from '@cardstack/base/card-api';
import { FileDef } from '@cardstack/base/file-api';
import StringField from '@cardstack/base/string';
import { getService } from '@universal-ember/test-support';
import { cloneDeep } from 'lodash-es';
import { module, test } from 'qunit';

import {
  annotationsFor,
  CardError,
  isCardInstance,
  isFileDefInstance,
  localId,
  baseCardRef,
  realmURL,
  Deferred,
  SupportedMimeType,
  type Loader,
  type Realm,
  type SingleCardDocument,
  type LooseSingleCardDocument,
  type StoreReadType,
} from '@cardstack/runtime-common';
import { APP_BOXEL_REALM_EVENT_TYPE } from '@cardstack/runtime-common/matrix-constants';

import OperatorMode from '@cardstack/host/components/operator-mode/container';
import type CardStore from '@cardstack/host/lib/gc-card-store';
import { getCardCollection } from '@cardstack/host/resources/card-collection';
import { getCard } from '@cardstack/host/resources/card-resource';
import type LoaderService from '@cardstack/host/services/loader-service';
import type OperatorModeStateService from '@cardstack/host/services/operator-mode-state-service';
import type RealmService from '@cardstack/host/services/realm';
import type StoreService from '@cardstack/host/services/store';
import type { CardErrorJSONAPI } from '@cardstack/host/services/store';

import {
  withCachedRealmSetup,
  setupRealmCacheTeardown,
  testRealmURL,
  testRRI,
  setupLocalIndexing,
  setupOnSave,
  setupCardLogs,
  setupIntegrationTestRealm,
  type TestContextWithSave,
  withSavesHeldOpen,
  withSlowSave,
  setupOperatorModeStateCleanup,
} from '../helpers';
import { setupMockMatrix } from '../helpers/mock-matrix';
import {
  registerDefaultRoutes,
  registerRealmServerRoute,
  unregisterRealmServerRoute,
} from '../helpers/realm-server-mock/routes';
import { renderComponent } from '../helpers/render-component';
import { setupRenderingTest } from '../helpers/setup';

import type { TestRealmAdapter } from '../helpers/adapter';
import type * as CardAPI from '@cardstack/base/card-api';
import type {
  IncrementalIndexEventContent,
  RealmWideIncrementalIndexEventContent,
  RealmEventContent,
} from '@cardstack/base/matrix-event';

module('Integration | Store', function (hooks) {
  setupRenderingTest(hooks);
  setupOperatorModeStateCleanup(hooks);
  let api: typeof CardAPI;
  let loader: Loader;
  let loaderService: LoaderService;
  let testRealm: Realm;
  let testRealmAdapter: TestRealmAdapter;
  let storeService: StoreService;
  let operatorModeStateService: OperatorModeStateService;
  let cardStore: CardStore;
  let PersonDef: typeof CardDef;
  let BoomPersonDef: typeof CardDef;
  let EmployeeDef: typeof CardDef;
  let ManagerDef: typeof CardDef;
  let realmService: RealmService;

  setupLocalIndexing(hooks);
  setupRealmCacheTeardown(hooks);
  setupOnSave(hooks);
  setupCardLogs(
    hooks,
    async () => await loader.import('@cardstack/base/card-api'),
  );

  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: '@testuser:localhost',
    activeRealms: [testRealmURL],
    autostart: true,
  });

  function forceGC() {
    // it takes 2 sweeps to trigger GC
    cardStore.sweep(api);
    cardStore.sweep(api);
  }

  function setCardInOperatorModeState(
    cardURL?: string,
    format: 'isolated' | 'edit' = 'isolated',
  ) {
    operatorModeStateService.restore({
      stacks: cardURL ? [[{ id: cardURL, format }]] : [[]],
    });
  }

  const noop = () => {};

  async function writePerson(path: string, name: string) {
    await testRealm.write(
      path,
      JSON.stringify({
        data: {
          attributes: { name },
          meta: {
            adoptsFrom: { module: testRRI('person'), name: 'Person' },
          },
        },
      } as LooseSingleCardDocument),
    );
  }

  // Take the realm's broadcasts into a list instead of delivering them, so a
  // test decides which events the store sees and how many times it sees each
  // one. Replaying the realm's own event rather than a hand-built one is what
  // keeps these tests honest about the generation and the versions a realm
  // actually reports.
  function interceptRealmEvents() {
    let messageService = getService('message-service');
    let deliver = messageService.relayRealmEvent.bind(messageService);
    let captured: RealmEventContent[] = [];
    messageService.relayRealmEvent = (event: RealmEventContent) => {
      captured.push(event);
    };
    function find(url: string) {
      return captured.find(
        (event): event is IncrementalIndexEventContent =>
          event.eventName === 'index' &&
          (event as IncrementalIndexEventContent).indexType === 'incremental' &&
          Array.isArray(
            (event as IncrementalIndexEventContent).invalidations,
          ) &&
          (event as IncrementalIndexEventContent).invalidations.includes(url),
      );
    }
    return {
      deliver,
      // The realm's next incremental event naming `url`, once it arrives.
      // Matrix hands a broadcast over some time after the write that caused
      // it, so this waits rather than reading the list once; the list is
      // emptied afterwards so a later call cannot answer with this event
      // again.
      async nextEventFor(url: string): Promise<IncrementalIndexEventContent> {
        await waitUntil(() => find(url) !== undefined, {
          timeout: 10_000,
          timeoutMessage: `the realm broadcast no incremental index event naming ${url}; observed events: ${JSON.stringify(captured)}`,
        });
        let event = find(url)!;
        captured.length = 0;
        return event;
      },
      restore() {
        messageService.relayRealmEvent = deliver;
      },
    };
  }

  // Count the card+json reads of one card. A reload is exactly one of these,
  // so the count says how many times an event was acted on — which is what
  // these tests are about, since a reload overwrites the in-memory instance
  // with server state and so is the window an unwanted one opens.
  function countCardReads(pathFragment: string) {
    let cardService = getService('card-service') as any;
    let originalFetchJSON = cardService.fetchJSON.bind(cardService);
    let count = 0;
    cardService.fetchJSON = async (fetchUrl: string | URL, args?: any) => {
      if (
        String(fetchUrl).includes(pathFragment) &&
        (args?.method ?? 'GET') === 'GET'
      ) {
        count++;
      }
      return originalFetchJSON(fetchUrl, args);
    };
    return {
      get count() {
        return count;
      },
      stop() {
        delete cardService.fetchJSON;
      },
    };
  }

  // Make the store's read of a card's stored source fail, as it does when the
  // file is gone or unreadable. A card the realm has not indexed is built from
  // that source, so this is what leaves the awaiting-index placeholder as the
  // store's answer.
  function withholdSource(pathFragment: string) {
    let loadCardDocument = cardStore.loadCardDocument.bind(cardStore);
    (cardStore as any).loadCardDocument = async (url: string, opts?: any) => {
      if (url.includes(pathFragment)) {
        return new CardError(`${url} is withheld by this test`, {
          status: 404,
        });
      }
      return loadCardDocument(url, opts);
    };
  }

  hooks.afterEach(function () {
    // Undo any test's stub of the source read; the method lives on the class.
    if (cardStore) {
      delete (cardStore as any).loadCardDocument;
    }
  });

  // Wait for a resource's card or file to load and render. The resource's read
  // is a realm round trip whose length has no bound on a loaded runner, and it
  // holds a store test waiter for its whole length (for both read types), so
  // `settled()` covers it where a selector poll with a fixed timeout does not.
  // When the item is still not in the DOM after the store settles, log what the
  // store holds for it, so a failure tells a read that ended as an error or
  // never landed in the identity map apart from a slow one.
  async function settleCardRender(
    assert: Assert,
    id: string,
    selector: string,
    opts?: { type?: StoreReadType },
  ) {
    let start = performance.now();
    await settled();
    let elapsedMs = Math.round(performance.now() - start);
    if (!find(selector)) {
      let held = storeService.peek(id, { type: opts?.type });
      let error = storeService.peekError(id, { type: opts?.type });
      console.error(
        [
          `[card-render-diag] ${selector} is not rendered after settled() (${elapsedMs}ms)`,
          `reference count: ${storeService.getReferenceCount(id)}`,
          `peek: ${
            held === undefined
              ? '<nothing>'
              : isCardInstance(held) || isFileDefInstance(held)
                ? `instance ${held.id}`
                : `error ${JSON.stringify(held)}`
          }`,
          `peekError: ${error ? JSON.stringify(error) : '<none>'}`,
        ].join('\n'),
      );
    } else if (elapsedMs > 1000) {
      console.warn(
        `[card-render-diag] ${selector} took ${elapsedMs}ms to load and render`,
      );
    }
    assert.dom(selector).exists(`${id} is rendered`);
  }

  hooks.beforeEach(async function (this: RenderingTestContext) {
    class Person extends CardDef {
      @field name = contains(StringField);
      @field hasError = contains(BooleanField);
      @field bestFriend = linksTo(() => Person);
      @field friends = linksToMany(() => Person);
      @field boom = contains(StringField, {
        computeVia: function (this: Person) {
          if (this.hasError) {
            throw new Error('intentional error thrown');
          }
          return 'boom';
        },
      });
    }
    PersonDef = Person;

    class BoomPerson extends CardDef {
      static displayName = 'Boom Person';
      @field name = contains(StringField);
      static isolated = class Isolated extends Component<typeof this> {
        <template>
          Hello
          <@fields.name />!
          {{this.boom}}
        </template>
        // @ts-ignore intentional error
        boom = () => intentionallyNotDefined();
      };
    }
    BoomPersonDef = BoomPerson;

    class Employee extends CardDef {
      static displayName = 'Employee';
      @field name = contains(StringField);
      static isolated = class Isolated extends Component<typeof this> {
        <template>
          <div data-test-employee-badge>Employee: <@fields.name /></div>
        </template>
      };
    }
    EmployeeDef = Employee;

    class Manager extends Employee {
      static displayName = 'Manager';
      static isolated = class Isolated extends Component<typeof this> {
        <template>
          <div data-test-manager-badge>Manager: <@fields.name /></div>
        </template>
      };
    }
    ManagerDef = Manager;
    loaderService = getService('loader-service');
    loader = loaderService.loader;
    api = await loader.import('@cardstack/base/card-api');
    storeService = getService('store');
    operatorModeStateService = getService('operator-mode-state-service');
    cardStore = (storeService as any).store as CardStore;
    realmService = getService('realm');

    // Every test builds these fixtures identically, so the indexed result is
    // cached for the module and restored rather than rebuilt. Tests here do
    // write; that stays with the test that wrote it, since each test restores
    // the snapshot rather than continuing from the previous one.
    await withCachedRealmSetup(async () => {
      ({ adapter: testRealmAdapter, realm: testRealm } =
        await setupIntegrationTestRealm({
          mockMatrixUtils,
          contents: {
            'person.gts': { Person },
            'boom-person.gts': { BoomPerson },
            'employee.gts': { Employee },
            'manager.gts': { Manager },
            'Person/hassan.json': new Person({ name: 'Hassan' }),
            'Person/jade.json': new Person({ name: 'Jade' }),
            'Person/queenzy.json': new Person({ name: 'Queenzy' }),
            'Person/germaine.json': new Person({ name: 'Germaine' }),
            'Person/boris.json': new Person({ name: 'Boris' }),
          },
        }));
    });
    await realmService.login(testRealmURL);
  });

  hooks.afterEach(function () {
    getService('network').virtualNetwork.removeRealmMapping('@test-prefix/');
  });

  test('can peek a card instance', async function (assert) {
    storeService.addReference(`${testRealmURL}Person/hassan`);
    await storeService.flush();
    let instance = storeService.peek(`${testRealmURL}Person/hassan`);
    assert.true(isCardInstance(instance), 'peeked item is a card instance');
  });

  test('can peek a card by local id', async function (assert) {
    storeService.addReference(`${testRealmURL}Person/hassan`);
    await storeService.flush();
    let instanceA = storeService.peek(`${testRealmURL}Person/hassan`);
    let instanceB = storeService.peek((instanceA as CardDef)[localId]);
    assert.true(isCardInstance(instanceB), 'peeked item is a card instance');
    assert.strictEqual(
      instanceA,
      instanceB,
      'the same instance is returned by both remote ID and local ID',
    );
  });

  test('can peek a card error when no stale instance exists', async function (assert) {
    await testRealm.write(
      'Person/hassan.json',
      JSON.stringify({
        data: {
          attributes: {
            name: 'Hassan',
            hasError: true,
          },
          meta: {
            adoptsFrom: {
              module: testRRI('person'),
              name: 'Person',
            },
          },
        },
      } as LooseSingleCardDocument),
    );
    storeService.addReference(`${testRealmURL}Person/hassan`);
    await storeService.flush();
    let error = storeService.peek(`${testRealmURL}Person/hassan`);
    assert.false(isCardInstance(error), 'error is not a card instance');
    assert.ok(
      (error as CardErrorJSONAPI).message.includes('intentional error thrown'),
      'error message is correct',
    );
  });

  test('peek returns a stale instance when the server state reflects an error', async function (assert) {
    storeService.addReference(`${testRealmURL}Person/hassan`);
    await storeService.flush();

    await testRealm.write(
      'Person/hassan.json',
      JSON.stringify({
        data: {
          attributes: {
            name: 'Hassan',
            hasError: true,
          },
          meta: {
            adoptsFrom: {
              module: testRRI('person'),
              name: 'Person',
            },
          },
        },
      } as LooseSingleCardDocument),
    );

    await waitUntil(() =>
      storeService.peekError(`${testRealmURL}Person/hassan`),
    );

    let staleInstance = storeService.peek(`${testRealmURL}Person/hassan`);
    assert.true(
      isCardInstance(staleInstance),
      'the peek-ed instance is not an error',
    );
  });

  test('peek for an uncached returns undefined', async function (assert) {
    let instance = storeService.peek(`${testRealmURL}Person/does-not-exist`);
    assert.strictEqual(instance, undefined, 'instance is undefined');
  });

  test<TestContextWithSave>('can use registered prefix ids across store APIs', async function (assert) {
    getService('network').virtualNetwork.addRealmMapping(
      '@test-prefix/',
      testRealmURL,
    );

    storeService.addReference('@test-prefix/Person/hassan');
    await storeService.flush();

    let byPrefix = storeService.peek('@test-prefix/Person/hassan');
    let byUrl = storeService.peek(`${testRealmURL}Person/hassan`);

    assert.true(isCardInstance(byPrefix), 'prefix id resolves to a card');
    assert.strictEqual(
      byPrefix,
      byUrl,
      'prefix id and resolved URL return the same instance',
    );
    assert.strictEqual(
      storeService.getReferenceCount('@test-prefix/Person/hassan'),
      1,
      'prefix id and resolved URL share a single reference count',
    );
    assert.strictEqual(
      storeService.getReferenceCount(`${testRealmURL}Person/hassan`),
      1,
      'resolved URL sees the same reference count',
    );

    storeService.dropReference('@test-prefix/Person/hassan');

    assert.strictEqual(
      storeService.getReferenceCount(`${testRealmURL}Person/hassan`),
      0,
      'dropping a prefix reference clears the resolved URL reference count',
    );

    // A running save holds a reference to its card until it lands, so the
    // counts are read while the save is in flight and again once it settles.
    let countsDuringSave: { url: number; prefix: number } | undefined;
    this.onSave((url) => {
      if (url.href === `${testRealmURL}Person/hassan`) {
        countsDuringSave = {
          url: storeService.getReferenceCount(`${testRealmURL}Person/hassan`),
          prefix: storeService.getReferenceCount('@test-prefix/Person/hassan'),
        };
      }
    });

    storeService.save('@test-prefix/Person/hassan');
    // The save's test waiters span it from the call until its hold is
    // released.
    await settled();

    let saveError = storeService.getSaveState(
      (byPrefix as CardDef)[localId],
    )?.lastSaveError;
    assert.strictEqual(
      saveError,
      undefined,
      `save() persists the card${
        saveError
          ? `: ${saveError instanceof Error ? saveError.message : JSON.stringify(saveError)}`
          : ''
      }`,
    );
    assert.deepEqual(
      countsDuringSave,
      { url: 1, prefix: 1 },
      'save() holds exactly one reference while it runs, read the same through the prefix id and the resolved URL',
    );
    assert.strictEqual(
      storeService.getReferenceCount('@test-prefix/Person/hassan'),
      0,
      'save() releases its hold once it lands',
    );

    storeService.addReference('@test-prefix/Person/boris');
    await storeService.flush();

    await storeService.delete('@test-prefix/Person/boris');

    assert.strictEqual(
      storeService.peek('@test-prefix/Person/boris'),
      undefined,
      'delete() clears the prefix-form card identity from the store',
    );
    assert.strictEqual(
      storeService.peek(`${testRealmURL}Person/boris`),
      undefined,
      'delete() clears the resolved card identity from the store',
    );

    let file = await testRealmAdapter.openFile(`Person/boris.json`);
    assert.strictEqual(file, undefined, 'delete() removes the remote card');
  });

  test('deleting a linked target rewrites a loaded consumer linksTo slot to a broken-link sentinel', async function (assert) {
    // Load the consumer and the target, then link them so the consumer holds
    // the target as a resolved (present) link — the state a user is looking at
    // when they delete the linked card. The delete must flip that slot to a
    // broken-link sentinel in place, so the placeholder render takes over
    // without a reload. (delete() evicts the target from the store before its
    // own invalidation event arrives, so the realm-event reload path never
    // sees it; the rewrite has to happen here.)
    storeService.addReference(`${testRealmURL}Person/hassan`);
    storeService.addReference(`${testRealmURL}Person/boris`);
    await storeService.flush();
    let hassan = storeService.peek(`${testRealmURL}Person/hassan`) as CardDef;
    let boris = storeService.peek(`${testRealmURL}Person/boris`) as CardDef;
    (hassan as any).bestFriend = boris;
    await settled();

    assert.strictEqual(
      api.getRelationshipMembershipState(hassan, 'bestFriend').membership![0]
        .kind,
      'present',
      'the consumer link resolves to the target before the delete',
    );

    await storeService.delete(`${testRealmURL}Person/boris`);

    let after = api.getRelationshipMembershipState(hassan, 'bestFriend')
      .membership![0];
    assert.strictEqual(
      after.kind,
      'not-found',
      'deleting the target rewrites the consumer slot to a broken-link sentinel without a reload',
    );
    assert.strictEqual(
      after.reference,
      `${testRealmURL}Person/boris`,
      'the sentinel preserves the deleted target reference for the placeholder',
    );
  });

  test('deleting a linked target rewrites only the matching element of a loaded consumer linksToMany slot', async function (assert) {
    storeService.addReference(`${testRealmURL}Person/hassan`);
    storeService.addReference(`${testRealmURL}Person/boris`);
    storeService.addReference(`${testRealmURL}Person/jade`);
    await storeService.flush();
    let hassan = storeService.peek(`${testRealmURL}Person/hassan`) as CardDef;
    let boris = storeService.peek(`${testRealmURL}Person/boris`) as CardDef;
    let jade = storeService.peek(`${testRealmURL}Person/jade`) as CardDef;
    (hassan as any).friends = [jade, boris];
    await settled();

    let before = api.getRelationshipMembershipState(
      hassan,
      'friends',
    ).membership!;
    assert.deepEqual(
      before.map((s) => s.kind),
      ['present', 'present'],
      'both linksToMany elements resolve before the delete',
    );

    await storeService.delete(`${testRealmURL}Person/boris`);

    let after = api.getRelationshipMembershipState(
      hassan,
      'friends',
    ).membership!;
    let borisEntry = after.find(
      (s) => s.reference === `${testRealmURL}Person/boris`,
    );
    let jadeEntry = after.find(
      (s) => s.reference === `${testRealmURL}Person/jade`,
    );
    assert.strictEqual(
      borisEntry?.kind,
      'not-found',
      'the deleted element becomes a broken-link sentinel',
    );
    assert.strictEqual(
      jadeEntry?.kind,
      'present',
      'the surviving element is left untouched',
    );
  });

  test('peekError returns the server state error when a stale instance exists', async function (assert) {
    storeService.addReference(`${testRealmURL}Person/hassan`);
    await storeService.flush();

    await testRealm.write(
      'Person/hassan.json',
      JSON.stringify({
        data: {
          attributes: {
            name: 'Hassan',
            hasError: true,
          },
          meta: {
            adoptsFrom: {
              module: testRRI('person'),
              name: 'Person',
            },
          },
        },
      } as LooseSingleCardDocument),
    );

    await waitUntil(() =>
      storeService.peekError(`${testRealmURL}Person/hassan`),
    );

    let error = storeService.peekError(`${testRealmURL}Person/hassan`);
    assert.false(isCardInstance(error), 'error is not a card instance');
    assert.ok(
      (error as CardErrorJSONAPI).message.includes('intentional error thrown'),
      'error message is correct',
    );
  });

  test('can add reference to a card url', async function (assert) {
    let instance = storeService.peek(`${testRealmURL}hassan`);
    assert.strictEqual(instance, undefined, 'instance is not in store yet');

    storeService.addReference(`${testRealmURL}Person/hassan`);

    await storeService.flush();
    instance = storeService.peek(`${testRealmURL}Person/hassan`);
    if (isCardInstance(instance)) {
      assert.strictEqual(
        (instance as any).name,
        'Hassan',
        'instance is cached in store',
      );
    } else {
      assert.ok(
        false,
        `expected instance to be a card:${JSON.stringify(instance, null, 2)}`,
      );
    }

    forceGC();

    instance = storeService.peek(`${testRealmURL}Person/hassan`);
    if (isCardInstance(instance)) {
      assert.strictEqual(
        (instance as any).name,
        'Hassan',
        'instance is cached in store after GC',
      );
    } else {
      assert.ok(
        false,
        `expected instance to be a card:${JSON.stringify(
          instance,
          null,
          2,
        )} after GC`,
      );
    }
  });

  test('can add reference to a local id', async function (assert) {
    let instance = new PersonDef({ name: 'Andrea' });
    await storeService.addWithoutPersisting(instance);
    storeService.addReference(instance[localId]);

    forceGC();

    let peekedInstance = storeService.peek(instance[localId]);
    assert.strictEqual(
      peekedInstance,
      instance,
      'instance is not garbage collected',
    );
  });

  test('a render-context load does not set up the autosave change subscription', async function (assert) {
    // The card-api module's exports are read-only, so we count `subscribeToChanges`
    // by interposing on `cardService.getAPI()` — which the store re-reads each time
    // it sets up autosave — and handing back a proxy that tallies the call.
    let cardService = getService('card-service');
    let originalGetAPI = cardService.getAPI.bind(cardService);
    let realApi = await originalGetAPI();
    let trueSubscribe = realApi.subscribeToChanges;
    let subscribeCount = 0;
    (cardService as any).getAPI = async () =>
      new Proxy(realApi, {
        get(target, prop, receiver) {
          if (prop === 'subscribeToChanges') {
            return (...args: unknown[]) => {
              subscribeCount++;
              return (trueSubscribe as any)(...args);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });

    try {
      // The live store wires up the change subscription that drives autosave.
      await storeService.addWithoutPersisting(new PersonDef({ name: 'Mango' }));
      assert.true(
        subscribeCount > 0,
        'the live store subscribes a loaded instance for autosave',
      );

      // A render store blocks persistence, so autosave can never fire — it must
      // not pay for the per-instance subscribe/unsubscribe churn that drives it.
      subscribeCount = 0;
      (globalThis as any).__boxelRenderContext = true;
      let renderStore = getService('render-store');
      await renderStore.addWithoutPersisting(
        new PersonDef({ name: 'Van Gogh' }),
      );
      assert.strictEqual(
        subscribeCount,
        0,
        'the render store does not subscribe a loaded instance for autosave',
      );
    } finally {
      (cardService as any).getAPI = originalGetAPI;
      delete (globalThis as any).__boxelRenderContext;
    }
  });

  test('a card render absorbs a blocked write, a headless command reports it', async function (assert) {
    // `__boxelPrerenderApp` blocks every store's writes in the prerender app.
    // A card render absorbs the block: the prerenderer is not an avenue for
    // mutations, so a card that writes from a template or computed still
    // renders, with the write dropped.
    (globalThis as any).__boxelPrerenderApp = true;
    try {
      let rendered = new PersonDef({ name: 'Andrea' });
      assert.strictEqual(
        await storeService.add(rendered),
        rendered,
        'a render keeps the instance rather than failing',
      );

      // A command is the one caller whose write must land, so the block being
      // up here means the command route did not drop it — and an instance
      // with no id reads as a saved card to every caller.
      (globalThis as any).__boxelHeadlessCommand = true;
      await assert.rejects(
        storeService.add(new PersonDef({ name: 'Van Gogh' })),
        /persistence block still raised/,
        'a command reports the blocked write',
      );

      let ephemeral = new PersonDef({ name: 'Mango' });
      assert.strictEqual(
        await storeService.addWithoutPersisting(ephemeral),
        ephemeral,
        'a memory-only add is served as asked',
      );
    } finally {
      delete (globalThis as any).__boxelHeadlessCommand;
      delete (globalThis as any).__boxelPrerenderApp;
    }
  });

  test('restoring sessions from storage skips the re-walk when the session blob is unchanged', function (assert) {
    // `restoreSessionsFromStorage` is synchronous, so the walk-count delta
    // measured immediately around each call is exactly that call's work — other
    // realm activity can only run at async boundaries, never mid-call. The realms
    // already in storage (from login) are resolved with their own tokens, so the
    // walk has no token-setter side effects.
    let walks = 0;
    let originalGetOrCreate = (
      realmService as any
    ).getOrCreateRealmResource.bind(realmService);
    (realmService as any).getOrCreateRealmResource = (...args: unknown[]) => {
      walks++;
      return originalGetOrCreate(...args);
    };

    try {
      (realmService as any).lastRestoredSessionsString = undefined;

      let before = walks;
      realmService.restoreSessionsFromStorage();
      assert.true(
        walks - before > 0,
        'the first restore walks the stored sessions',
      );

      before = walks;
      realmService.restoreSessionsFromStorage();
      assert.strictEqual(
        walks - before,
        0,
        'a restore with an unchanged blob does not re-walk',
      );

      // When a newly seeded realm session changes the stored blob, the memo no
      // longer matches it, so the next restore re-reads and re-walks.
      (realmService as any).lastRestoredSessionsString = 'stale-sentinel';
      before = walks;
      realmService.restoreSessionsFromStorage();
      assert.true(
        walks - before > 0,
        'a restore re-walks once the stored blob no longer matches the memo',
      );
    } finally {
      (realmService as any).getOrCreateRealmResource = originalGetOrCreate;
    }
  });

  test('getFields is memoized per instance in the render context and invalidates as the instance grows', function (assert) {
    let person = new PersonDef({ name: 'Mango' });
    try {
      (globalThis as any).__boxelRenderContext = true;

      let first = api.getFields(person, { usedLinksToFieldsOnly: true });
      let second = api.getFields(person, { usedLinksToFieldsOnly: true });
      assert.strictEqual(
        first,
        second,
        'a repeat call in the render context returns the memoized field map',
      );
      assert.notOk(
        'bestFriend' in first,
        'an unused linksTo field is absent before it is populated',
      );

      // Populating a linksTo field grows the data bucket, so the memo token no
      // longer matches and the next call recomputes.
      (person as any).bestFriend = new PersonDef({ name: 'Van Gogh' });
      let third = api.getFields(person, { usedLinksToFieldsOnly: true });
      assert.notStrictEqual(
        third,
        first,
        'growing the instance invalidates the memo',
      );
      assert.ok(
        'bestFriend' in third,
        'the now-used linksTo field appears after the bucket grows',
      );

      // Outside the render context the result is never memoized.
      delete (globalThis as any).__boxelRenderContext;
      let live1 = api.getFields(person, { usedLinksToFieldsOnly: true });
      let live2 = api.getFields(person, { usedLinksToFieldsOnly: true });
      assert.notStrictEqual(
        live1,
        live2,
        'the live app always gets a fresh field map',
      );
    } finally {
      delete (globalThis as any).__boxelRenderContext;
    }
  });

  test('can drop reference to a card url', async function (assert) {
    storeService.addReference(`${testRealmURL}Person/hassan`);
    await storeService.flush();
    let instance = storeService.peek(`${testRealmURL}Person/hassan`);
    assert.ok(instance, 'instance is in store');
    storeService.dropReference(`${testRealmURL}Person/hassan`);

    forceGC();

    assert.strictEqual(
      storeService.peek(`${testRealmURL}Person/hassan`),
      undefined,
      'instance has been garbage collected from the store',
    );
  });

  test('can drop reference to a local id', async function (assert) {
    let instance = new PersonDef({ name: 'Andrea' });
    await storeService.addWithoutPersisting(instance);
    storeService.addReference(instance[localId]);
    storeService.dropReference(instance[localId]);
    forceGC();

    let peekedInstance = storeService.peek(instance[localId]);
    assert.strictEqual(
      peekedInstance,
      undefined,
      'instance is garbage collected',
    );
  });

  test('file-meta instance is retained when referenced', async function (assert) {
    await testRealm.write('hero.png', 'mock hero image');
    let fileUrl = `${testRealmURL}hero.png`;

    let fileInstance = await storeService.get(fileUrl, { type: 'file-meta' });
    assert.ok(fileInstance, 'file meta instance is loaded');
    assert.ok(
      (fileInstance as any).constructor?.isFileDef,
      'file meta instance is a FileDef',
    );

    storeService.addReference(fileUrl);
    forceGC();

    let peekedInstance = cardStore.getFileMeta(fileUrl) as unknown;
    assert.strictEqual(
      peekedInstance,
      fileInstance,
      'file meta instance is retained after GC with reference',
    );
  });

  test('file-meta instance is garbage collected when references drop', async function (assert) {
    await testRealm.write('hero.png', 'mock hero image');
    let fileUrl = `${testRealmURL}hero.png`;

    await storeService.get(fileUrl, { type: 'file-meta' });
    storeService.addReference(fileUrl);
    storeService.dropReference(fileUrl);
    forceGC();

    assert.strictEqual(
      cardStore.getFileMeta(fileUrl),
      undefined,
      'file meta instance is garbage collected after reference drop',
    );
  });

  test('realm subscription is removed when file-meta reference count drops to zero', async function (assert) {
    await testRealm.write('hero.png', 'mock hero image');
    let fileUrl = `${testRealmURL}hero.png`;
    let subscriptions = (storeService as any).subscriptions as Map<
      string,
      { unsubscribe: () => void }
    >;

    assert.false(
      subscriptions.has(testRealmURL),
      'realm is not subscribed before adding file-meta reference',
    );

    storeService.addReference(fileUrl, { type: 'file-meta' });
    assert.true(
      subscriptions.has(testRealmURL),
      'realm subscription is created for file-meta reference',
    );

    storeService.dropReference(fileUrl);
    assert.false(
      subscriptions.has(testRealmURL),
      'realm subscription is removed when file-meta reference reaches zero',
    );
  });

  test('add stores FileDef dependencies', async function (assert) {
    class FileCard extends CardDef {
      @field attachment = linksTo(FileDef);
    }

    let fileUrl = `${testRealmURL}hero.png`;
    let fileDef = new FileDef({
      id: fileUrl,
      sourceUrl: fileUrl,
      url: fileUrl,
      name: 'hero.png',
      contentType: 'image/png',
    });
    let card = new FileCard({ attachment: fileDef });

    await storeService.addWithoutPersisting(card);

    assert.strictEqual(
      storeService.peek(fileUrl, { type: 'file-meta' }),
      fileDef,
      'file meta dependency is cached in file-meta store',
    );
  });

  test('card read of a binary file URL is rerouted to file-meta', async function (assert) {
    await testRealm.write('hero.png', 'mock hero image');
    let fileUrl = `${testRealmURL}hero.png`;

    let result = await storeService.get(fileUrl);
    assert.ok(
      (result as any).constructor?.isFileDef,
      'card read returns a FileDef via the safety-net reroute',
    );

    let fileInstance = await storeService.get(fileUrl, { type: 'file-meta' });
    assert.ok(
      (fileInstance as any).constructor?.isFileDef,
      'file-meta read returns a FileDef',
    );

    assert.strictEqual(
      storeService.peekError(fileUrl),
      undefined,
      'no error cached on the card bucket',
    );
    assert.strictEqual(
      storeService.peekError(fileUrl, { type: 'file-meta' }),
      undefined,
      'no error cached on the file-meta bucket',
    );
  });

  test('a file the realm does not hold is reported as a missing file', async function (assert) {
    let missingFileUrl = `${testRealmURL}missing.png`;

    let error = (await storeService.get(missingFileUrl, {
      type: 'file-meta',
    })) as CardErrorJSONAPI;

    assert.strictEqual(error.status, 404, 'the error carries the HTTP status');
    assert.strictEqual(
      error.title,
      'File Not Found',
      'a missing file is titled as a missing file, not a missing card',
    );
    assert.strictEqual(
      error.message,
      `The file ${missingFileUrl} does not exist`,
      'the message names a file, not a card',
    );
  });

  test('garbage collects cards that only consume each other', async function (assert) {
    let alpha = new PersonDef({ name: 'Alpha' });
    let beta = new PersonDef({ name: 'Beta' });
    (alpha as any).bestFriend = beta;
    (beta as any).bestFriend = alpha;

    await storeService.addWithoutPersisting(alpha);
    await storeService.addWithoutPersisting(beta);

    assert.strictEqual(
      storeService.peek(alpha[localId]),
      alpha,
      'alpha is present before GC',
    );
    assert.strictEqual(
      storeService.peek(beta[localId]),
      beta,
      'beta is present before GC',
    );

    forceGC();

    assert.strictEqual(
      storeService.peek(alpha[localId]),
      undefined,
      'alpha is garbage collected',
    );
    assert.strictEqual(
      storeService.peek(beta[localId]),
      undefined,
      'beta is garbage collected',
    );
  });

  test<TestContextWithSave>('can manually save an instance', async function (assert) {
    assert.expect(2);
    storeService.addReference(`${testRealmURL}Person/hassan`);
    await storeService.flush();

    this.onSave((url, doc) => {
      assert.strictEqual(
        url.href,
        `${testRealmURL}Person/hassan`,
        'the saved card id is correct',
      );
      assert.strictEqual(
        (doc as SingleCardDocument).data.attributes?.name,
        'Hassan',
        'save data is correct',
      );
    });

    storeService.save(`${testRealmURL}Person/hassan`);
  });

  test('can create an instance', async function (assert) {
    let url = await storeService.create({
      data: {
        attributes: {
          name: 'Andrea',
        },
        meta: {
          adoptsFrom: {
            module: testRRI('person'),
            name: 'Person',
          },
        },
      },
    });
    assert.strictEqual(typeof url, 'string', 'received a url for new instance');
    let instance = storeService.peek(url as string);
    assert.strictEqual((instance as CardDef).id, url);
    assert.strictEqual((instance as any).name, 'Andrea');

    let file = await testRealmAdapter.openFile(
      `${instance!.id!.substring(testRealmURL.length)}.json`,
    );
    assert.ok(file, 'file exists');
    let fileJSON = JSON.parse(file!.content as string);
    assert.strictEqual(fileJSON.data.attributes.name, 'Andrea', 'file exists');
  });

  test('can handle card error when creating an instance', async function (assert) {
    let error = await storeService.create({
      data: {
        attributes: {
          name: 'Andrea',
          hasError: true,
        },
        meta: {
          adoptsFrom: {
            module: testRRI('person'),
            name: 'Person',
          },
        },
      },
    });
    assert.strictEqual(
      typeof error,
      'object',
      'received a error for new instance',
    );
    assert.ok(
      (error as any).message.includes(
        'intentional error thrown',
        'the error message is correct',
      ),
    );
  });

  // note this is a unique kind of error where the error occurs after instance has
  // been written to the realm's file system, such that an instance with this error
  // can recover from this error and the host can be notified using the lid to correlate
  test('can handle a rendering card error when creating an instance', async function (assert) {
    let instance = new BoomPersonDef({ name: 'Andrea' });
    let error = await storeService.add(instance, { realm: testRealmURL });
    storeService.addReference(instance[localId]);
    await storeService.flush();

    let stale = storeService.peek(instance[localId])!;
    if (isCardInstance(stale)) {
      assert.strictEqual(
        (stale as any).name,
        'Andrea',
        'the stale card state is correct',
      );
    } else {
      assert.ok(
        false,
        `expected an instance but got a card error: "${stale.message}"`,
      );
    }

    let peekedError = storeService.peekError(instance[localId])!;
    assert.strictEqual(
      peekedError,
      error,
      'the output of store.add is the peek-ed error',
    );
    if (!isCardInstance(error)) {
      assert.strictEqual(
        error.id,
        instance[localId],
        'the error doc id is the local id of the instance',
      );
      assert.ok(
        error.message.includes('intentionallyNotDefined is not defined'),
      );

      // we do this because the loader in our test realm is shared with the loader of the
      // host app--otherwise the broken module stays cached in the loader and is not picked
      // up during re-indexing
      loaderService.resetLoader();

      await testRealm.write(
        `boom-person.gts`,
        `
        import { contains, field, CardDef, Component, StringField } from '@cardstack/base/card-api';

        export class BoomPerson extends CardDef {
          static displayName = 'Boom Person';
          @field name = contains(StringField);
          static isolated = class Isolated extends Component<typeof this> {
            <template>
              Hello
              <@fields.firstName />!
            </template>
          };
        }
      `.trim(),
      );

      await waitUntil(() => !storeService.peekError(instance[localId]), {
        timeout: 5_000,
      });

      await waitUntil(
        () => {
          let card = storeService.peek(instance[localId]);
          return Boolean(card && isCardInstance(card));
        },
        { timeout: 5_000 },
      );

      let peek = storeService.peek(instance[localId])!;
      assert.strictEqual(
        (peek as any).name,
        'Andrea',
        'peek-ed value has been updated to be the fixed card instance',
      );
    } else {
      assert.ok(false, 'expected a card error but got a running instance');
    }
  });

  test<TestContextWithSave>('can add a running instance to the store', async function (assert) {
    assert.expect(5);
    this.onSave((_, doc) => {
      assert.strictEqual(
        (doc as SingleCardDocument).data.attributes?.name,
        'Andrea',
        'card data is correct',
      );
    });
    let instance = new PersonDef({ name: 'Andrea' });
    await storeService.add(instance);
    assert.ok(instance.id, 'instance has been assigned remote id');
    let peekedInstance = storeService.peek(instance.id);
    assert.strictEqual(instance, peekedInstance, 'instance is the same');

    let file = await testRealmAdapter.openFile(
      `${instance.id.substring(testRealmURL.length)}.json`,
    );
    assert.ok(file, 'file exists');
    let fileJSON = JSON.parse(file!.content as string);
    assert.strictEqual(fileJSON.data.attributes.name, 'Andrea', 'file exists');
  });

  // The store's single write-permission check lives on the autosave path
  // (`useEphemeralState`, consulted by `doAutoSave`). `persistAndUpdate` has no
  // such guard, so a persist that bypasses the queue must re-apply the check or
  // it will PATCH a realm the user cannot write to.
  test<TestContextWithSave>('add() does not persist an existing card when the realm is read-only', async function (assert) {
    (storeService as any).realm.permissions = () => ({
      get canRead() {
        return true;
      },
      get canWrite() {
        return false;
      },
    });
    let instance = (await storeService.get(
      `${testRealmURL}Person/hassan`,
    )) as any;

    let writes: string[] = [];
    this.onSave((url) => writes.push(url.href));

    instance.name = 'Hassan Updated';
    let result = await storeService.add(instance);
    await settled();

    assert.deepEqual(writes, [], 'no write is attempted without permission');
    assert.true(
      isCardInstance(result),
      'add() still resolves with the instance rather than a permission error',
    );
    let file = await testRealmAdapter.openFile('Person/hassan.json');
    assert.strictEqual(
      JSON.parse(file!.content as string).data.attributes.name,
      'Hassan',
      'the durable document is untouched',
    );
  });

  test('add() reports its save in the card save state', async function (assert) {
    let instance = (await storeService.get(
      `${testRealmURL}Person/hassan`,
    )) as any;
    instance.name = 'Hassan Updated';

    await storeService.add(instance);

    // add() persists outside the autosave queue, so it has to fold its own
    // outcome into the save state the indicator renders.
    let saveState = storeService.getSaveState(instance.id)!;
    assert.false(
      saveState.hasUnsavedChanges,
      'the card no longer reports unsaved changes',
    );
    assert.ok(saveState.lastSaved, 'lastSaved reflects the add()-driven save');
    assert.strictEqual(
      saveState.lastSaveError,
      undefined,
      'no save error is reported',
    );
    assert.false(saveState.isSaving, 'the save is no longer in flight');
  });

  test('add() records a persistence failure in the card save state', async function (assert) {
    let instance = (await storeService.get(
      `${testRealmURL}Person/hassan`,
    )) as any;
    instance.name = 'Hassan Updated';

    let store = storeService as any;
    store.saveCardDocument = async () => {
      throw new Error('intentional persistence failure');
    };
    try {
      await storeService.add(instance);
    } finally {
      delete store.saveCardDocument;
    }

    let saveState = storeService.getSaveState(instance.id)!;
    assert.ok(
      saveState.lastSaveError,
      'the failure is visible to the save indicator, not only to the caller',
    );
    assert.false(saveState.isSaving, 'the save is no longer in flight');
  });

  test('add() awaits durable persistence for an existing card', async function (assert) {
    let queenzy = (await storeService.get(
      `${testRealmURL}Person/queenzy`,
    )) as any;
    let instance = (await storeService.get(
      `${testRealmURL}Person/hassan`,
    )) as any;
    // Mutate a scalar attribute and a relationship together: the two travel
    // through different serialization paths, so a persist that awaited only one
    // of them would still pass a scalar-only assertion.
    instance.name = 'Hassan Updated';
    instance.bestFriend = queenzy;

    let result = await storeService.add(instance);
    assert.true(
      isCardInstance(result),
      'add() resolves with the card instance',
    );

    // Read the backing JSON with no waitUntil: that is what makes this an
    // assertion about ordering rather than about eventual consistency. An
    // add() that resolved before the PATCH landed would still see the
    // pre-mutation state here.
    let file = await testRealmAdapter.openFile('Person/hassan.json');
    let fileJSON = JSON.parse(file!.content as string);
    assert.strictEqual(
      fileJSON.data.attributes.name,
      'Hassan Updated',
      'the scalar mutation is durable as soon as add() resolves',
    );
    assert.ok(
      (fileJSON.data.relationships.bestFriend.links.self as string).endsWith(
        'queenzy',
      ),
      'the link mutation is durable as soon as add() resolves',
    );
  });

  test('add() stays pending until an existing card is durably persisted', async function (assert) {
    let instance = (await storeService.get(
      `${testRealmURL}Person/hassan`,
    )) as any;
    instance.name = 'Hassan Updated';

    let store = storeService as any;
    let gate = new Deferred<void>();
    // Keep the unbound original and call it with an explicit receiver, so the
    // stub can be removed rather than replaced. `persistAndUpdate` lives on the
    // prototype, so deleting the shadowing own property below restores the
    // method exactly — assigning a bound copy back would leave a permanent own
    // property with a different identity and arity.
    let originalPersist = store.persistAndUpdate;
    store.persistAndUpdate = async (...args: any[]) => {
      await gate.promise;
      return await originalPersist.call(store, ...args);
    };

    try {
      let resolved = false;
      let addPromise = storeService.add(instance).then((r) => {
        resolved = true;
        return r;
      });

      // Give a fire-and-forget implementation every opportunity to resolve
      // early; a durable implementation must remain pending while the gate is
      // held closed.
      for (let i = 0; i < 10; i++) {
        await Promise.resolve();
      }
      assert.false(
        resolved,
        'add() has not resolved while persistence is gated',
      );

      gate.fulfill();
      await addPromise;
      assert.true(resolved, 'add() resolves once persistence completes');
    } finally {
      delete store.persistAndUpdate;
    }

    let file = await testRealmAdapter.openFile('Person/hassan.json');
    assert.strictEqual(
      JSON.parse(file!.content as string).data.attributes.name,
      'Hassan Updated',
      'the mutation is durably persisted',
    );
  });

  test('add() surfaces persistence failures for an existing card', async function (assert) {
    let instance = (await storeService.get(
      `${testRealmURL}Person/hassan`,
    )) as any;
    instance.name = 'Hassan Updated';

    // Removed rather than reassigned in `finally`, for the reason given on the
    // persistAndUpdate stub above.
    let store = storeService as any;
    store.saveCardDocument = async () => {
      throw new Error('intentional persistence failure');
    };

    let result;
    try {
      result = await storeService.add(instance);
    } finally {
      delete store.saveCardDocument;
    }

    assert.false(
      isCardInstance(result),
      'add() resolves with a card error rather than the instance when persistence fails',
    );
    assert.ok(
      (result as CardErrorJSONAPI).message.includes(
        'intentional persistence failure',
      ),
      'the persistence error propagates to the caller instead of being swallowed',
    );
  });

  test<TestContextWithSave>('can add a serialized instance to the store', async function (assert) {
    assert.expect(6);
    this.onSave((_, doc) => {
      assert.strictEqual(
        (doc as SingleCardDocument).data.attributes?.name,
        'Andrea',
        'card data is correct',
      );
    });
    let instance = (await storeService.add({
      data: {
        attributes: {
          name: 'Andrea',
        },
        meta: {
          adoptsFrom: {
            module: testRRI('person'),
            name: 'Person',
          },
        },
      },
    })) as CardDef;
    assert.ok(instance.id, 'instance has been assigned remote id');
    let peekedInstance = storeService.peek(instance.id);
    assert.strictEqual(instance, peekedInstance, 'instance is the same');
    assert.strictEqual(
      (instance as any).name,
      'Andrea',
      'instance data is correct',
    );

    let file = await testRealmAdapter.openFile(
      `${instance.id.substring(testRealmURL.length)}.json`,
    );
    assert.ok(file, 'file exists');
    let fileJSON = JSON.parse(file!.content as string);
    assert.strictEqual(fileJSON.data.attributes.name, 'Andrea', 'file exists');
  });

  test<TestContextWithSave>('can skip saving when adding to the store', async function (assert) {
    assert.expect(3);
    this.onSave(() => {
      assert.ok(false, 'save should not happen');
    });
    let instance = (await storeService.addWithoutPersisting(
      {
        data: {
          attributes: {
            name: 'Andrea',
          },
          meta: {
            adoptsFrom: {
              module: testRRI('person'),
              name: 'Person',
            },
          },
        },
      },
      {},
    )) as CardDef;
    assert.strictEqual(
      instance.id,
      undefined,
      'instance has NOT been assigned remote id',
    );
    let peekedInstance = storeService.peek(instance[localId]);
    assert.strictEqual(instance, peekedInstance, 'instance is the same');
    assert.strictEqual(
      (instance as any).name,
      'Andrea',
      'instance data is correct',
    );
  });

  test<TestContextWithSave>('can skip waiting for the save when adding to the store', async function (assert) {
    assert.expect(6);
    let didSave = false;
    this.onSave((_, doc) => {
      didSave = true;
      assert.strictEqual(
        (doc as SingleCardDocument).data.attributes?.name,
        'Andrea',
        'card data is correct',
      );
    });
    let instance = new PersonDef({ name: 'Andrea' });
    await storeService.addWithoutWaiting(instance);
    assert.false(didSave, 'the instance has not saved yet');

    await waitUntil(() => didSave, { timeout: 10000 });

    assert.ok(instance.id, 'instance has been assigned remote id');
    let peekedInstance = storeService.peek(instance.id);
    assert.strictEqual(instance, peekedInstance, 'instance is the same');

    let file = await testRealmAdapter.openFile(
      `${instance.id.substring(testRealmURL.length)}.json`,
    );
    assert.ok(file, 'file exists');
    let fileJSON = JSON.parse(file!.content as string);
    assert.strictEqual(fileJSON.data.attributes.name, 'Andrea', 'file exists');
  });

  test('can set realmURL when adding to the store', async function (assert) {
    let instance = new PersonDef({ name: 'Andrea' });
    assert.strictEqual(
      instance[realmURL]?.href,
      undefined,
      'realmURL meta is not set on the instance',
    );

    await storeService.addWithoutPersisting(instance, {
      realm: testRealmURL,
    });

    assert.strictEqual(
      instance[realmURL]?.href,
      testRealmURL,
      'realmURL meta was set on the instance',
    );
  });

  test('can add linked cards to the store when adding a card', async function (assert) {
    let wu = new PersonDef({ name: 'Wu' });
    let michael = new PersonDef({ name: 'Michael' });
    let lin = new PersonDef({
      name: 'Lin',
      bestFriend: wu,
      friends: [michael],
    });

    await storeService.addWithoutPersisting(lin);

    let peekedMichael = storeService.peek(michael[localId]);
    assert.strictEqual(
      peekedMichael,
      michael,
      'michael instance added to store',
    );
    let peekedWu = storeService.peek(wu[localId]);
    assert.strictEqual(peekedWu, wu, 'wu instance added to store');
  });

  test('can reject a card added to the store that has a conflicting local ID for a given URL', async function (assert) {
    storeService.addReference(`${testRealmURL}Person/hassan`);
    await storeService.flush();
    let doc: SingleCardDocument = {
      data: {
        type: 'card',
        id: testRRI('Person/hassan'),
        attributes: {
          name: 'Hassan',
        },
        meta: {
          adoptsFrom: {
            module: testRRI('person'),
            name: 'Person',
          },
        },
      },
    };
    let conflictingInstance = await api.createFromSerialized<typeof CardDef>(
      doc.data,
      doc,
      undefined,
    );
    try {
      await storeService.addWithoutPersisting(conflictingInstance);
      throw new Error('expected exception to be thrown');
    } catch (err: any) {
      assert.ok(
        err.message.includes('has conflicting instance id in store'),
        'the expected error was thrown',
      );
    }
  });

  test<TestContextWithSave>('added instance that was previously not saved will begin to auto save after being added', async function (assert) {
    assert.expect(2);
    let instance = new PersonDef({ name: 'Andrea' });
    await storeService.add(instance);

    this.onSave((url, doc) => {
      assert.strictEqual(url.href, instance.id, 'the instance URL is correct');
      assert.strictEqual(
        (doc as SingleCardDocument).data.attributes?.name,
        'Air',
        'card data is correct',
      );
    });
    (instance as any).name = 'Air';
  });

  test<TestContextWithSave>('an instance will auto save when its data changes', async function (assert) {
    assert.expect(2);
    let instance = await storeService.get(`${testRealmURL}Person/hassan`);

    this.onSave((url, doc) => {
      assert.strictEqual(url.href, instance.id, 'the instance URL is correct');
      assert.strictEqual(
        (doc as SingleCardDocument).data.attributes?.name,
        'Paper',
        'card data is correct',
      );
    });
    (instance as any).name = 'Paper';
  });

  test<TestContextWithSave>('an unsaved instance will auto save when its data changes', async function (assert) {
    assert.expect(2);
    let instance = new PersonDef({ name: 'Andrea' });
    await storeService.addWithoutPersisting(instance);

    this.onSave((url, doc) => {
      assert.strictEqual(
        url.href.split('/').pop()!,
        instance[localId],
        'the new card url ends with the local id',
      );
      assert.strictEqual(
        (doc as SingleCardDocument).data.attributes?.name,
        'Air',
        'card data is correct',
      );
    });

    (instance as any).name = 'Air';
  });

  test<TestContextWithSave>('an instance will NOT auto save when its data changes, if the user does not have write permissions', async function (assert) {
    (storeService as any).realm.permissions = () => ({
      get canRead() {
        return true;
      },
      get canWrite() {
        return false;
      },
    });
    let instance = await storeService.get(`${testRealmURL}Person/hassan`);
    this.onSave(() => {
      assert.ok(false, 'should not save');
    });
    (instance as any).name = 'Paper';
    assert.strictEqual((instance as any).name, 'Paper');
    let id = instance.id;
    assert.deepEqual(storeService.getSaveState(id!), {
      hasUnsavedChanges: true,
      isSaving: false,
      lastSaveError: undefined,
      lastSaved: undefined,
      lastSavedErrorMsg: undefined,
    });
  });

  test<TestContextWithSave>('an instance can debounce auto saves', async function (assert) {
    assert.expect(5);

    setCardInOperatorModeState(`${testRealmURL}Person/hassan`, 'edit');
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );

    let nameInput = `[data-test-stack-card="${testRealmURL}Person/hassan"] [data-test-field="name"] input`;
    let typedSoFar = () => (find(nameInput) as HTMLInputElement | null)?.value;

    // Each save records the keystrokes that had landed when it was issued, which
    // is the reading that names the keystroke a half-typed save caught. Saves
    // here are serialized one at a time, so the nth issue pairs with the nth
    // response.
    let typedWhenIssued: (string | undefined)[] = [];
    let saveLog: string[] = [];
    let saveTrace = () => `saves so far: ${saveLog.join(' | ')}`;

    let saveCount = 0;
    this.onSave((url, doc) => {
      saveCount++;
      let savedName = (doc as SingleCardDocument).data?.attributes?.name;
      saveLog.push(
        `#${saveCount} issuedAfter=${JSON.stringify(
          typedWhenIssued[saveCount - 1],
        )} saved=${JSON.stringify(savedName)}`,
      );
      assert.strictEqual(
        url.href,
        `${testRealmURL}Person/hassan`,
        'correct document is saved',
      );
      switch (saveCount) {
        case 1:
          assert.strictEqual(
            savedName,
            'Hassan ',
            `the initial instance mutation event is saved (${saveTrace()})`,
          );
          break;
        case 2:
          assert.strictEqual(
            savedName,
            'Hassan Paper',
            `the final instance mutation event is saved (${saveTrace()})`,
          );
          break;
        default:
          assert.ok(
            false,
            `unexpected number of saves: ${saveCount} (${saveTrace()})`,
          );
      }
    });

    // Hold the leading-edge save open until every keystroke has landed. The
    // autosave queue gates its next drain on the save in flight, so the
    // keystrokes typed behind the held save are all still queued when it
    // releases, and they coalesce into the one save that follows it.
    await withSavesHeldOpen(
      async (release) => {
        // typeIn fires an event per character, each of which is an instance
        // mutation event, and it settles only around them — before the first
        // character and after the last. waitUntil settles at no point, so the
        // keystrokes land while the held save still has the queue closed.
        let keystrokes = typeIn(nameInput, ' Paper');
        // The race is what lets typing that fails report its own error: the
        // keystrokes cannot resolve before the release, so the only way they
        // win is by rejecting. The bare catch keeps that rejection from also
        // being reported as an unhandled one when the wait is what settles the
        // race.
        keystrokes.catch(() => {});
        try {
          await Promise.race([
            keystrokes,
            // waitUntil budgets in polls rather than milliseconds — it charges
            // each poll the interval it asked for, capped at 10ms — so this is
            // thousands of polls, not seconds. Nothing else bounds the wait:
            // testem has no per-test or no-activity timeout and QUnit's
            // testTimeout is unset, so without this budget a lost keystroke
            // would hold the shard until the CI job's own timeout rather than
            // fail this test with the message below.
            waitUntil(() => typedSoFar() === 'Hassan Paper', {
              timeout: 3_000,
            }),
          ]);
        } catch (err) {
          throw new Error(
            `the keystrokes did not land, input holds ${JSON.stringify(
              typedSoFar(),
            )} (${saveTrace()})`,
            { cause: err },
          );
        }
        release();
        await keystrokes;
      },
      {
        onSaveIssued: () => typedWhenIssued.push(typedSoFar()),
      },
    );

    // the leading edge and trailing edge of the key events are saved and the intermediate events are dropped
    assert.strictEqual(
      saveCount,
      2,
      `the number of auto-saves is correct (${saveTrace()})`,
    );
  });

  // The debounce test above pins which mutations coalesce; this pins how long
  // the save they coalesce behind stays in flight. The two are separable and a
  // test that rides on both is a test that races the runner: the window is
  // `max(floor, realm round trip)`, and the round trip is the term a loaded
  // runner stretches.
  test<TestContextWithSave>('a non-immediate auto save stays in flight for the save-indicator floor', async function (assert) {
    let instance = await storeService.get(`${testRealmURL}Person/hassan`);
    let id = instance.id!;

    // With the round trip stubbed to resolve at once, the floor is the only
    // thing left that can hold the save — so the reading below measures it
    // rather than the realm. It is a lower bound, which a loaded runner can
    // only overshoot.
    let store = storeService as any;
    let originalPersist = store.persistAndUpdate;
    store.persistAndUpdate = async () => instance;
    try {
      let startedAt = Date.now();
      (instance as any).name = 'Paper';
      await waitUntil(() => storeService.getSaveState(id)?.lastSaved, {
        timeout: 5_000,
      });
      let heldMs = Date.now() - startedAt;
      assert.ok(
        heldMs >= 500,
        `the save is held in flight for the floor (held ${heldMs}ms)`,
      );
    } finally {
      store.persistAndUpdate = originalPersist;
    }
  });

  test<TestContextWithSave>('getSaveState works for initially unsaved instance', async function (assert) {
    let instance = new PersonDef({ name: 'Andrea' });
    await storeService.addWithoutPersisting(instance);

    assert.strictEqual(
      storeService.getSaveState(instance[localId]),
      undefined,
      'save state is undefined',
    );

    (instance as any).name = 'Air';

    assert.true(
      storeService.getSaveState(instance[localId])?.hasUnsavedChanges,
      'hasUnsavedChanges state is correct',
    );
    await waitUntil(
      () => storeService.getSaveState(instance[localId])?.isSaving,
      { timeout: 10000 },
    );

    await waitUntil(
      () => storeService.getSaveState(instance[localId])?.lastSaved,
      { timeout: 10000 },
    );

    assert.false(
      storeService.getSaveState(instance[localId])?.isSaving,
      'isSaving state is correct',
    );
    assert.false(
      storeService.getSaveState(instance.id)?.isSaving,
      'isSaving state is correct (by remote id)',
    );
    assert.ok(
      storeService.getSaveState(instance.id)?.lastSaved,
      'lastSaved state is correct (by remote id)',
    );
  });

  test('can capture error when auto saving', async function (assert) {
    let instance = await storeService.get(`${testRealmURL}Person/hassan`);
    try {
      (globalThis as any).__emulateServerPatchFailure = true;
      (instance as any).hasError = true; // instance mutation triggers auto save
      await waitUntil(
        () =>
          storeService.getSaveState(`${testRealmURL}Person/hassan`)
            ?.lastSaveError,
        { timeout: 10000 },
      );
      let saveState = storeService.getSaveState(`${testRealmURL}Person/hassan`);
      assert.ok(
        saveState!.lastSavedErrorMsg?.includes('intentional error thrown'),
        'error message is correct',
      );
    } finally {
      delete (globalThis as any).__emulateServerPatchFailure;
    }
  });

  // Watch the requests the app sends, and answer some of them in place of the
  // realm. `answer` gets each request first: a response it returns is the
  // request's answer; undefined sends the request on.
  function interceptFetches(
    answer?: (
      url: string,
      init: RequestInit | undefined,
      send: () => Promise<Response>,
    ) => Promise<Response | undefined> | Response | undefined,
  ) {
    let network = getService('network');
    let original = network.authedFetch;
    let sent: { url: string; method: string; body?: string }[] = [];
    Object.defineProperty(network, 'authedFetch', {
      configurable: true,
      get() {
        return async (input: RequestInfo | URL, init?: RequestInit) => {
          let url = input instanceof Request ? input.url : String(input);
          sent.push({
            url,
            method: (init?.method ?? 'GET').toUpperCase(),
            body: typeof init?.body === 'string' ? init.body : undefined,
          });
          let send = () => original(input, init);
          return (await answer?.(url, init, send)) ?? (await send());
        };
      },
    });
    return {
      sent,
      atomic: () => sent.filter(({ url }) => url.includes('/_atomic')),
      restore() {
        delete (network as any).authedFetch;
      },
    };
  }

  async function personFile(path: string) {
    let file = await testRealmAdapter.openFile(path);
    return JSON.parse(String(file?.content)).data;
  }

  test('updateMany changes many cards in one request, and they show the change before it is answered', async function (assert) {
    let hassanURL = `${testRealmURL}Person/hassan`;
    let jadeURL = `${testRealmURL}Person/jade`;
    let hassan = (await storeService.get(hassanURL)) as CardDef & {
      name: string;
    };
    let jade = (await storeService.get(jadeURL)) as CardDef & {
      name: string;
    };
    let held = new Deferred<void>();
    let answered = false;
    let requests = interceptFetches(async (url, _init, send) => {
      if (url.includes('/_atomic')) {
        await held.promise;
        let response = await send();
        answered = true;
        return response;
      }
      return undefined;
    });
    try {
      let done = storeService.updateMany(
        [
          { id: hassanURL, attributes: { name: 'Hassan Again' } },
          { id: jadeURL, attributes: { name: 'Jade Again' } },
        ],
        { skipIndexWait: true },
      );
      await waitUntil(() => requests.atomic().length === 1);
      await waitUntil(
        () => hassan.name === 'Hassan Again' && jade.name === 'Jade Again',
      );
      assert.false(answered, 'the request is still out');
      assert.deepEqual(
        [hassan.name, jade.name],
        ['Hassan Again', 'Jade Again'],
        'the instances hold the change while the request is out',
      );
      held.fulfill();
      await done;
      await settled();
      assert.strictEqual(requests.atomic().length, 1, 'one request is sent');
      assert.deepEqual(
        requests.sent
          .filter(({ method }) => method === 'PATCH' || method === 'POST')
          .filter(({ url }) => !url.includes('/_atomic'))
          .map(({ url }) => url),
        [],
        'no save of either card is sent besides it',
      );
      assert.true(
        requests.atomic()[0].url.includes('update=merge'),
        'the request asks for its updates to be merged',
      );
      let ops = JSON.parse(requests.atomic()[0].body!)['atomic:operations'];
      assert.deepEqual(
        ops.map((op: any) => [op.op, Object.keys(op.data.attributes)]),
        [
          ['update', ['name']],
          ['update', ['name']],
        ],
        'each update carries the field it changes',
      );
      assert.strictEqual(
        (await personFile('Person/hassan.json')).attributes.name,
        'Hassan Again',
      );
      assert.strictEqual(
        (await personFile('Person/jade.json')).attributes.name,
        'Jade Again',
      );
      assert.strictEqual(hassan.name, 'Hassan Again');
    } finally {
      held.fulfill();
      requests.restore();
    }
  });

  test('updateMany merges into the card: a field the update does not name keeps what the realm holds', async function (assert) {
    let url = `${testRealmURL}Person/hassan`;
    await storeService.get(url);
    // The realm moves another field on without the tab hearing of it.
    await testRealmAdapter.write(
      'Person/hassan.json',
      JSON.stringify({
        data: {
          attributes: { name: 'Hassan', hasError: false },
          relationships: {
            bestFriend: { links: { self: './jade' } },
          },
          meta: {
            adoptsFrom: { module: testRRI('person'), name: 'Person' },
          },
        },
      }),
    );
    await storeService.updateMany([
      { id: url, attributes: { name: 'Hassan Merged' } },
    ]);
    let stored = await personFile('Person/hassan.json');
    assert.strictEqual(stored.attributes.name, 'Hassan Merged');
    assert.strictEqual(
      stored.relationships?.bestFriend?.links?.self,
      './jade',
      'the link the update did not name is kept',
    );
  });

  test('updateMany puts every card back when the realm refuses the request', async function (assert) {
    let hassanURL = `${testRealmURL}Person/hassan`;
    let jadeURL = `${testRealmURL}Person/jade`;
    let hassan = (await storeService.get(hassanURL)) as CardDef & {
      name: string;
    };
    let jade = (await storeService.get(jadeURL)) as CardDef & {
      name: string;
    };
    let requests = interceptFetches((url) =>
      url.includes('/_atomic')
        ? new Response(
            JSON.stringify({
              errors: [{ title: 'Refused', detail: 'not today', status: 403 }],
            }),
            {
              status: 403,
              headers: { 'content-type': SupportedMimeType.JSONAPI },
            },
          )
        : undefined,
    );
    try {
      await assert.rejects(
        storeService.updateMany([
          { id: hassanURL, attributes: { name: 'Hassan Refused' } },
          { id: jadeURL, attributes: { name: 'Jade Refused' } },
        ]),
        /refused/,
      );
      await settled();
      assert.strictEqual(hassan.name, 'Hassan', 'the first card is put back');
      assert.strictEqual(jade.name, 'Jade', 'the second card is put back');
      assert.strictEqual(requests.atomic().length, 1);
      assert.deepEqual(
        requests.sent
          .filter(({ method }) => method === 'PATCH')
          .map(({ url }) => url),
        [],
        'nothing saves the refused change afterwards',
      );
    } finally {
      requests.restore();
    }
  });

  test('an unsaved edit of another field of an updated card survives the batch and its refusal', async function (assert) {
    let url = `${testRealmURL}Person/hassan`;
    let hassan = (await storeService.get(url)) as CardDef & {
      name: string;
      hasError: boolean;
    };
    let refuse = false;
    let requests = interceptFetches((fetchUrl) =>
      refuse && fetchUrl.includes('/_atomic')
        ? new Response(JSON.stringify({ errors: [{ title: 'Refused' }] }), {
            status: 403,
            headers: { 'content-type': SupportedMimeType.JSONAPI },
          })
        : undefined,
    );
    try {
      // Being typed: not saved yet.
      let jadeURL = `${testRealmURL}Person/jade`;
      let jade = (await storeService.get(jadeURL)) as CardDef;
      (hassan as any).bestFriend = jade;
      await storeService.updateMany([
        { id: url, attributes: { name: 'Hassan Batched' } },
      ]);
      let ops = JSON.parse(requests.atomic()[0].body!)['atomic:operations'];
      assert.deepEqual(
        Object.keys(ops[0].data.relationships ?? {}),
        [],
        'the batch does not send the edit of the other field',
      );
      assert.strictEqual(
        (hassan as any).bestFriend,
        jade,
        'the edit is still on the card',
      );
      refuse = true;
      await assert.rejects(
        storeService.updateMany([
          { id: url, attributes: { name: 'Hassan Refused' } },
        ]),
      );
      assert.strictEqual(hassan.name, 'Hassan Batched');
      assert.strictEqual(
        (hassan as any).bestFriend,
        jade,
        'the edit survives the refusal too',
      );
      refuse = false;
      await settled();
      let stored = await personFile('Person/hassan.json');
      assert.strictEqual(stored.attributes.name, 'Hassan Batched');
      assert.ok(
        String(stored.relationships?.bestFriend?.links?.self).endsWith('jade'),
        "the edit is saved by the card's own save",
      );
    } finally {
      requests.restore();
    }
  });

  test('a batch asks for its write answer once and takes the cards it brings', async function (assert) {
    let hassanURL = `${testRealmURL}Person/hassan`;
    let boris = `${testRealmURL}Person/boris`;
    await storeService.get(hassanURL);
    // Held by the page, so the store follows the realm's events for it.
    storeService.addReference(boris);
    await storeService.flush();
    let borisCard = storeService.peek(boris) as CardDef & { name: string };
    // What the realm's refresh of a card the batch moved would announce: a
    // change to the card, made here behind the store's back.
    let realmEvents = interceptRealmEvents();
    await writePerson('Person/boris.json', 'Boris Moved By The Batch');
    let borisEvent = await realmEvents.nextEventFor(boris);
    realmEvents.restore();
    let borisDoc = cloneDeep(
      await getService('card-service').fetchJSON(boris),
    ) as any;
    borisDoc.data.attributes.name = 'Boris Moved By The Batch';
    let answerAt = `${testRealmURL}_derived-write-result?request=test`;
    let asked = 0;
    let requests = interceptFetches(async (url, _init, send) => {
      if (url.includes('/_atomic')) {
        let response = await send();
        let headers = new Headers(response.headers);
        headers.set('X-Boxel-Derived-Write', answerAt);
        return new Response(await response.text(), {
          status: response.status,
          headers,
        });
      }
      if (url === answerAt) {
        asked++;
        return new Response(
          JSON.stringify({
            data: {
              type: 'derived-write-result',
              id: 'test',
              attributes: {
                // Announced after the batch's own commit.
                events: [
                  {
                    ...borisEvent,
                    clientRequestId: null,
                    generation: (borisEvent.generation ?? 0) + 100,
                  },
                ],
                cards: { [boris]: borisDoc },
              },
            },
          }),
          { headers: { 'content-type': SupportedMimeType.JSONAPI } },
        );
      }
      return undefined;
    });
    let reads = countCardReads('Person/boris');
    try {
      await storeService.updateMany(
        [{ id: hassanURL, attributes: { name: 'Hassan Answered' } }],
        { skipIndexWait: true },
      );
      await waitUntil(() => borisCard.name === 'Boris Moved By The Batch', {
        timeout: 5_000,
      });
      await settled();
      assert.strictEqual(asked, 1, 'the answer is asked once');
      assert.strictEqual(
        borisCard.name,
        'Boris Moved By The Batch',
        'the card the answer brings is applied',
      );
      assert.strictEqual(reads.count, 0, 'that card is not read on its own');
    } finally {
      reads.stop();
      requests.restore();
    }
  });

  test("a write answer read before the tab's next save does not take back what that save wrote", async function (assert) {
    let id = `${testRealmURL}Person/hassan`;
    // Held by the page, so the store follows the realm's events for it.
    storeService.addReference(id);
    await storeService.flush();
    let instance = storeService.peek(id) as CardDef & { name: string };
    let answerAt = `${testRealmURL}_derived-write-result?request=typing`;
    let releaseAnswer!: () => void;
    let answerHeld = new Promise<void>((resolve) => (releaseAnswer = resolve));
    // What the answer to the first save carries: the card as it was read just
    // after that save, and an event naming it.
    let answerBody: string | undefined;
    let asked = false;
    let patches = 0;
    let realmEvents = interceptRealmEvents();
    let requests = interceptFetches(async (url, init, send) => {
      if (url.startsWith(id) && init?.method === 'PATCH') {
        patches++;
        let response = await send();
        if (patches > 1) {
          return response;
        }
        let headers = new Headers(response.headers);
        headers.set('X-Boxel-Derived-Write', answerAt);
        return new Response(await response.text(), {
          status: response.status,
          headers,
        });
      }
      if (url === answerAt) {
        asked = true;
        await answerHeld;
        return new Response(answerBody, {
          headers: { 'content-type': SupportedMimeType.JSONAPI },
        });
      }
      return undefined;
    });
    try {
      instance.name = 'Bad';
      await storeService.flushSaves();
      await waitUntil(() => asked, { timeout: 5_000 });
      let event = await realmEvents.nextEventFor(id);
      let readThen = cloneDeep(
        await getService('card-service').fetchJSON(id),
      ) as any;
      assert.strictEqual(readThen.data.attributes.name, 'Bad');
      answerBody = JSON.stringify({
        data: {
          type: 'derived-write-result',
          id: 'typing',
          attributes: {
            // A refresh's event naming the card, after the save's commit.
            events: [
              {
                eventName: 'index',
                indexType: 'incremental',
                invalidations: [id],
                realmURL: event.realmURL,
                clientRequestId: null,
                generation: 1_000_000,
              },
            ],
            cards: { [id]: readThen },
          },
        },
      });
      // The next keystroke is saved, and the realm acknowledges it, before
      // the first save's answer arrives.
      instance.name = 'Badg';
      await storeService.flushSaves();
      assert.strictEqual(patches, 2, 'the second save went out');
      // The realm event stream stays held back, so nothing but the answer
      // brings the card: its events go past the hold. What each reload left
      // in the card is what the user's next keystroke would build on.
      let afterReloads: string[] = [];
      let stopWatching = storeService.onCardReloaded((reloaded) => {
        if (reloaded.id === id) {
          afterReloads.push((reloaded as CardDef & { name: string }).name);
        }
      });
      releaseAnswer();
      // The answer is read outside the test waiters.
      await waitUntil(() => afterReloads.length > 0, {
        timeout: 5_000,
        timeoutMessage: 'the answer did not reload the card',
      });
      await settled();
      stopWatching();
      assert.deepEqual(
        afterReloads.filter((name) => name !== 'Badg'),
        [],
        'no reload put back what the card held before its last save',
      );
      assert.false(
        getService('card-service').hasWriteDoc(id),
        "a reload took the answer's card",
      );
      assert.strictEqual(
        instance.name,
        'Badg',
        'the card keeps what its last save wrote',
      );
      await storeService.flushSaves();
      let stored = (await getService('card-service').fetchJSON(id)) as any;
      assert.strictEqual(
        stored.data.attributes.name,
        'Badg',
        'the realm holds it too',
      );
    } finally {
      releaseAnswer();
      realmEvents.restore();
      requests.restore();
      storeService.dropReference(id);
    }
  });

  test('a batch of more than 50 cards takes its events from the realm event stream, not the write answer', async function (assert) {
    let answerAt = `${testRealmURL}_derived-write-result?request=large`;
    let asked = 0;
    let requests = interceptFetches(async (url, _init, send) => {
      if (url.includes('/_atomic')) {
        let response = await send();
        let headers = new Headers(response.headers);
        headers.set('X-Boxel-Derived-Write', answerAt);
        return new Response(await response.text(), {
          status: response.status,
          headers,
        });
      }
      if (url === answerAt) {
        asked++;
      }
      return undefined;
    });
    try {
      await storeService.addMany(
        Array.from({ length: 51 }, (_, i) => ({
          data: {
            id: `${testRealmURL}Person/many-${i}`,
            type: 'card',
            attributes: { name: `Many ${i}` },
            meta: {
              adoptsFrom: { module: testRRI('person'), name: 'Person' },
            },
          },
        })),
        { realm: testRealmURL, skipIndexWait: true },
      );
      await settled();
      assert.strictEqual(requests.atomic().length, 1, 'one request is sent');
      assert.strictEqual(asked, 0, 'the write answer is not asked for');
    } finally {
      requests.restore();
    }
  });

  test('writeMany creates, changes and deletes cards in one request', async function (assert) {
    let hassanURL = `${testRealmURL}Person/hassan`;
    let borisURL = `${testRealmURL}Person/boris`;
    let hassan = (await storeService.get(hassanURL)) as CardDef & {
      name: string;
    };
    await storeService.get(borisURL);
    let requests = interceptFetches();
    try {
      let { added } = await storeService.writeMany(
        {
          add: [
            {
              data: {
                id: `${testRealmURL}Person/newcomer`,
                type: 'card',
                attributes: { name: 'Newcomer' },
                meta: {
                  adoptsFrom: { module: testRRI('person'), name: 'Person' },
                },
              },
            },
          ],
          update: [{ id: hassanURL, attributes: { name: 'Hassan Mixed' } }],
          remove: [borisURL],
        },
        { skipIndexWait: true },
      );
      assert.strictEqual(requests.atomic().length, 1, 'one request is sent');
      assert.deepEqual(
        JSON.parse(requests.atomic()[0].body!)['atomic:operations'].map(
          (op: any) => op.op,
        ),
        ['add', 'update', 'remove'],
      );
      assert.deepEqual(added, [
        `${testRealmURL}Person/newcomer`.replace(testRealmURL, testRealmURL),
      ]);
      assert.strictEqual(hassan.name, 'Hassan Mixed');
      assert.strictEqual(
        (await personFile('Person/newcomer.json')).attributes.name,
        'Newcomer',
      );
      assert.notOk(
        await testRealmAdapter.openFile('Person/boris.json'),
        'the removed card is gone',
      );
      assert.strictEqual(
        storeService.peek(borisURL),
        undefined,
        'the store lets go of it',
      );
    } finally {
      requests.restore();
    }
  });

  module('auto save waits for edits to pause', function (hooks) {
    let saves: { url: string; name: unknown }[];
    let originalQuietPeriodMs: number;
    let originalMaxWaitMs: number;

    function recordSave(url: URL, doc: SingleCardDocument | string) {
      saves.push({
        url: url.href,
        name: (doc as SingleCardDocument).data?.attributes?.name,
      });
    }

    hooks.beforeEach(function (this: TestContextWithSave) {
      saves = [];
      this.onSave(recordSave);
      let environment = getService('environment-service');
      originalQuietPeriodMs = environment.autoSaveQuietPeriodMs;
      originalMaxWaitMs = environment.autoSaveMaxWaitMs;
      // The suite runs with no quiet period, which would let a save sent by
      // its timer pass for one sent by the trigger under test. Every test here
      // starts from a quiet period nothing in it can outlast.
      setAutoSaveTiming(NEVER, NEVER);
    });

    hooks.afterEach(function () {
      let environment = getService('environment-service');
      environment.autoSaveQuietPeriodMs = originalQuietPeriodMs;
      environment.autoSaveMaxWaitMs = originalMaxWaitMs;
    });

    function setAutoSaveTiming(quietPeriodMs: number, maxWaitMs: number) {
      let environment = getService('environment-service');
      environment.autoSaveQuietPeriodMs = quietPeriodMs;
      environment.autoSaveMaxWaitMs = maxWaitMs;
    }

    // Long enough that a save which arrives inside a test's few-second budget
    // was sent by something other than the timer.
    const NEVER = 10 * 60_000;

    function pause(ms: number) {
      return new Promise((resolve) => setTimeout(resolve, ms));
    }

    async function waitForSaves(count: number, message: string) {
      try {
        await waitUntil(() => saves.length >= count, { timeout: 5_000 });
      } catch (err) {
        throw new Error(
          `${message}: expected ${count} save(s), saw ${JSON.stringify(saves)}`,
          { cause: err },
        );
      }
    }

    // Records the URL of every card write the store sends, and whether it was
    // sent with keepalive, without consuming the request.
    function recordWrites(onWrite?: (url: string) => void) {
      let virtualNetwork = getService('network').virtualNetwork;
      let originalFetch = virtualNetwork.fetch;
      let writes: { url: string; keepalive: boolean }[] = [];
      virtualNetwork.fetch = (async (
        input: RequestInfo | URL,
        init?: RequestInit,
      ) => {
        let request = input instanceof Request ? input : undefined;
        let method = init?.method ?? request?.method ?? 'GET';
        if (method === 'PATCH' || method === 'POST') {
          let url = request?.url ?? String(input);
          writes.push({
            url,
            keepalive: init?.keepalive ?? request?.keepalive ?? false,
          });
          onWrite?.(url);
        }
        return await originalFetch.call(virtualNetwork, input, init);
      }) as typeof virtualNetwork.fetch;
      return {
        writes,
        restore: () => (virtualNetwork.fetch = originalFetch),
      };
    }

    function hidePage() {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => 'hidden',
      });
      try {
        document.dispatchEvent(new Event('visibilitychange'));
      } finally {
        delete (document as any).visibilityState;
      }
    }

    test('edits are saved once, after they pause', async function (assert) {
      setAutoSaveTiming(300, NEVER);
      let id = `${testRealmURL}Person/hassan`;
      let instance = (await storeService.get(id)) as CardDef;

      for (let name of ['H', 'Ha', 'Has', 'Hass', 'Hassa']) {
        (instance as any).name = name;
        await pause(50);
      }
      assert.strictEqual(saves.length, 0, 'nothing is saved while editing');
      let saveState = storeService.getSaveState(id)!;
      assert.true(saveState.hasUnsavedChanges, 'the card has unsaved changes');
      assert.false(saveState.isSaving, 'the card is not saving yet');
      assert.strictEqual(
        saveState.lastSavedErrorMsg,
        'Unsaved changes',
        'the indicator reports unsaved changes',
      );

      await waitForSaves(1, 'the edits are saved once they pause');
      await storeService.flushSaves();
      assert.deepEqual(
        saves,
        [{ url: id, name: 'Hassa' }],
        'one save carries the last edit',
      );
      assert.false(
        storeService.getSaveState(id)!.hasUnsavedChanges,
        'nothing is left unsaved',
      );
      assert.ok(
        storeService.getSaveState(id)!.lastSavedErrorMsg?.startsWith('Saved'),
        'the indicator reports the save',
      );
    });

    test('editing without a pause is saved at the maximum wait', async function (this: TestContextWithSave, assert) {
      setAutoSaveTiming(300, 600);

      let id = `${testRealmURL}Person/hassan`;
      let instance = (await storeService.get(id)) as CardDef;

      let maxWaitMs = 600;
      let edits = 30;
      let startedAt = Date.now();
      // When each save left the store and when the realm answered it, in ms
      // from the first edit, so a failure shows whether the timer was late or
      // the realm was slow.
      let timeline: string[] = [];
      this.onSave((url, doc) => {
        recordSave(url, doc);
        timeline.push(`saved@${Date.now() - startedAt}`);
      });
      let { writes, restore } = recordWrites((url) =>
        timeline.push(
          `${url === id ? 'sent' : `sent ${url}`}@${Date.now() - startedAt}`,
        ),
      );
      let editingMs: number;
      let sentWhileEditing: number;
      try {
        for (let i = 1; i <= edits; i++) {
          (instance as any).name = `Hassan ${i}`;
          await pause(100);
        }
        editingMs = Date.now() - startedAt;
        // The maximum wait governs when a save is sent. When the realm
        // answers depends on how busy the runner is, so a save sent on time
        // can still be in flight when editing stops.
        sentWhileEditing = writes.filter((w) => w.url === id).length;
        timeline.push(`editing-ended@${editingMs}`);
        await storeService.flushSaves();
      } finally {
        restore();
      }

      assert.ok(
        sentWhileEditing >= 1,
        `edits are saved while editing goes on (${sentWhileEditing} sent; ${timeline.join(', ')})`,
      );
      // At most one save per maximum wait while editing, plus the one that
      // carries the last edit.
      let bound = Math.ceil(editingMs / maxWaitMs) + 1;
      assert.ok(
        saves.length <= bound,
        `${edits} edits over ${editingMs}ms take at most ${bound} saves (${saves.length} saved; ${timeline.join(', ')})`,
      );
      assert.ok(
        saves.length < edits / 3,
        `${edits} edits take far fewer saves than edits (${saves.length} saved; ${timeline.join(', ')})`,
      );
      assert.strictEqual(
        saves[saves.length - 1]?.name,
        `Hassan ${edits}`,
        'the last save carries the last edit',
      );
    });

    test('an edit made while its save runs stays unsaved until the next save', async function (assert) {
      let id = `${testRealmURL}Person/hassan`;
      let instance = (await storeService.get(id)) as CardDef;

      await withSavesHeldOpen(async (release) => {
        (instance as any).name = 'Paper';
        // Sends only the save pending now; `flushSaves` would go on to send
        // the next edit's save as soon as this one lands.
        document.body.dispatchEvent(
          new FocusEvent('focusout', { bubbles: true }),
        );
        await waitUntil(() => storeService.getSaveState(id)?.isSaving);
        (instance as any).name = 'Paper Hassan';
        release();
        await waitUntil(() => !storeService.getSaveState(id)?.isSaving);
        let saveState = storeService.getSaveState(id)!;
        assert.true(
          saveState.hasUnsavedChanges,
          'the edit made during the save is still unsaved',
        );
        assert.strictEqual(
          saveState.lastSavedErrorMsg,
          'Unsaved changes',
          'the indicator does not report the edit as saved',
        );
      });
      await storeService.flushSaves();
      assert.deepEqual(
        saves.map((s) => s.name),
        ['Paper', 'Paper Hassan'],
        'both edits are saved, in order',
      );
      assert.false(storeService.getSaveState(id)!.hasUnsavedChanges);
    });

    test('a pending save is sent when the last reference to its card is dropped', async function (assert) {
      let id = `${testRealmURL}Person/hassan`;
      storeService.addReference(id);
      await storeService.flush();
      let instance = storeService.peek(id) as CardDef;
      (instance as any).name = 'Paper';

      storeService.dropReference(id);
      await waitForSaves(1, 'dropping the last reference sends the save');
      assert.deepEqual(saves, [{ url: id, name: 'Paper' }]);
      await storeService.flushSaves();
      assert.strictEqual(
        storeService.getReferenceCount(id),
        0,
        "the save's hold on the card is released once it lands",
      );
    });

    test('a pending save is not sent early while something still shows its card', async function (assert) {
      let id = `${testRealmURL}Person/hassan`;
      storeService.addReference(id);
      storeService.addReference(id);
      await storeService.flush();
      let instance = storeService.peek(id) as CardDef;
      (instance as any).name = 'Paper';

      storeService.dropReference(id);
      await pause(1_000);
      assert.strictEqual(saves.length, 0, 'the save keeps waiting');

      storeService.dropReference(id);
      await waitForSaves(1, 'dropping the last reference sends the save');
      assert.deepEqual(saves, [{ url: id, name: 'Paper' }]);
    });

    test('garbage collection keeps a card whose save is pending', async function (assert) {
      let id = `${testRealmURL}Person/hassan`;
      let controlId = `${testRealmURL}Person/jade`;
      let instance = (await storeService.get(id)) as CardDef;
      let control = await storeService.get(controlId);
      assert.strictEqual(storeService.getReferenceCount(id), 0);
      assert.strictEqual(storeService.getReferenceCount(controlId), 0);
      (instance as any).name = 'Paper';

      forceGC();

      assert.strictEqual(
        storeService.peek(controlId),
        undefined,
        'an unreferenced card without a pending save is collected',
      );
      assert.notStrictEqual(control, undefined);
      assert.strictEqual(
        storeService.peek(id),
        instance,
        'the card with a pending save is kept',
      );
      await storeService.flushSaves();
      assert.deepEqual(saves, [{ url: id, name: 'Paper' }]);
    });

    test('flushSaves sends pending saves and waits for them', async function (assert) {
      let id = `${testRealmURL}Person/hassan`;
      let instance = (await storeService.get(id)) as CardDef;
      (instance as any).name = 'Paper';

      await storeService.flushSaves();
      assert.deepEqual(saves, [{ url: id, name: 'Paper' }]);
      assert.false(storeService.hasUnsavedEdits);
    });

    test('ending the session drops saves still waiting for typing to pause', async function (assert) {
      let id = `${testRealmURL}Person/hassan`;
      let instance = (await storeService.get(id)) as CardDef;
      (instance as any).name = 'Paper';

      storeService.resetState();
      storeService._onSave(recordSave);
      await pause(1_000);
      assert.deepEqual(saves, [], 'nothing is written after the session ends');
      assert.false(storeService.hasUnsavedEdits, 'nothing is left pending');
    });

    test('a save queued behind a running one does not write once the session ends', async function (assert) {
      let id = `${testRealmURL}Person/hassan`;
      let instance = (await storeService.get(id)) as CardDef;

      await withSavesHeldOpen(async (release) => {
        (instance as any).name = 'Paper';
        storeService.flushSaves();
        await waitUntil(() => storeService.getSaveState(id)?.isSaving);
        // Sent, but waiting for the running save to settle.
        (instance as any).name = 'Paper Hassan';
        storeService.flushSaves();

        storeService.resetState();
        storeService._onSave(recordSave);
        release();
        await waitUntil(() => !storeService.hasUnsavedEdits, {
          timeout: 5_000,
        });
      });
      assert.deepEqual(
        saves.map((s) => s.name),
        ['Paper'],
        'only the save that started before the session ended is written',
      );
    });

    test('logout saves pending edits before the session ends', async function (assert) {
      let id = `${testRealmURL}Person/hassan`;
      let instance = (await storeService.get(id)) as CardDef;
      (instance as any).name = 'Paper';

      // Logout stops at clearing auth, recording what had been saved by then;
      // the rest of a logout would tear down the session the test runs in.
      let matrixService = getService('matrix-service') as any;
      let originalClearAuth = matrixService.clearAuth;
      let originalResetState = matrixService.resetState;
      let savedWhenAuthCleared: typeof saves | undefined;
      matrixService.clearAuth = () => {
        savedWhenAuthCleared = [...saves];
        throw new Error('stop logout here');
      };
      matrixService.resetState = () => {};
      try {
        await matrixService.logout({ skipIndexTransition: true });
      } finally {
        matrixService.clearAuth = originalClearAuth;
        matrixService.resetState = originalResetState;
      }
      assert.deepEqual(
        savedWhenAuthCleared,
        [{ url: id, name: 'Paper' }],
        'the edit is saved before auth is cleared',
      );
    });

    test('resetting the store cache sends pending saves', async function (assert) {
      let id = `${testRealmURL}Person/hassan`;
      let instance = (await storeService.get(id)) as CardDef;
      (instance as any).name = 'Paper';

      storeService.resetCache();
      await waitForSaves(1, 'the reset sends the save');
      assert.deepEqual(saves, [{ url: id, name: 'Paper' }]);
      await storeService.flushSaves();
    });

    test('hiding the page sends pending saves as requests that outlive the page', async function (assert) {
      let id = `${testRealmURL}Person/hassan`;
      let instance = (await storeService.get(id)) as CardDef;
      (instance as any).name = 'Paper';

      let { writes, restore } = recordWrites();
      try {
        hidePage();
        await waitForSaves(1, 'hiding the page sends the save');
      } finally {
        restore();
      }
      assert.deepEqual(saves, [{ url: id, name: 'Paper' }]);
      assert.deepEqual(writes, [{ url: id, keepalive: true }]);
    });

    test('pagehide sends pending saves as requests that outlive the page', async function (assert) {
      let id = `${testRealmURL}Person/hassan`;
      let instance = (await storeService.get(id)) as CardDef;
      (instance as any).name = 'Paper';

      let { writes, restore } = recordWrites();
      try {
        window.dispatchEvent(new PageTransitionEvent('pagehide'));
        await waitForSaves(1, 'pagehide sends the save');
        await storeService.flushSaves();
      } finally {
        restore();
      }
      assert.deepEqual(saves, [{ url: id, name: 'Paper' }]);
      assert.deepEqual(writes, [{ url: id, keepalive: true }]);
    });

    test('saves past the keepalive budget are still sent, without keepalive', async function (assert) {
      let ids = [`${testRealmURL}Person/hassan`, `${testRealmURL}Person/jade`];
      // Each body fits the browser's 64 KiB keepalive limit; both together
      // do not.
      let longName = 'x'.repeat(40_000);
      for (let id of ids) {
        let instance = (await storeService.get(id)) as CardDef;
        (instance as any).name = longName;
      }

      let { writes, restore } = recordWrites();
      try {
        window.dispatchEvent(new PageTransitionEvent('pagehide'));
        await waitForSaves(2, 'pagehide sends both saves');
        await storeService.flushSaves();
      } finally {
        restore();
      }
      assert.deepEqual(
        saves.map((s) => s.url).sort(),
        [...ids].sort(),
        'both cards are saved',
      );
      assert.deepEqual(
        writes.map((w) => w.keepalive).sort(),
        [false, true],
        'one save fits the budget and the other is sent as an ordinary request',
      );
    });

    test('an edit after a flush gives up still waits for typing to pause', async function (assert) {
      let id = `${testRealmURL}Person/hassan`;
      let jade = `${testRealmURL}Person/jade`;
      let instance = (await storeService.get(id)) as CardDef;
      let other = (await storeService.get(jade)) as CardDef;

      await withSavesHeldOpen(async (release) => {
        (instance as any).name = 'Paper';
        await storeService.flushSaves({ timeoutMs: 100 });
        assert.true(storeService.hasUnsavedEdits, 'the held save is running');

        (other as any).name = 'Jade Paper';
        release();
        await waitUntil(() => saves.length === 1, { timeout: 5_000 });
        await pause(500);
      });
      assert.deepEqual(
        saves.map((s) => s.name),
        ['Paper'],
        "the later edit is not sent when the flush's save lands",
      );
      await storeService.flushSaves();
      assert.deepEqual(
        saves.map((s) => s.name),
        ['Paper', 'Jade Paper'],
      );
    });

    test('focus leaving a field sends pending saves', async function (assert) {
      let id = `${testRealmURL}Person/hassan`;
      let instance = (await storeService.get(id)) as CardDef;
      (instance as any).name = 'Paper';

      document.body.dispatchEvent(
        new FocusEvent('focusout', { bubbles: true }),
      );
      await waitForSaves(1, 'focus leaving sends the save');
      assert.deepEqual(saves, [{ url: id, name: 'Paper' }]);
    });

    test('closing a card in the stack sends the save its edit is waiting on', async function (assert) {
      let id = `${testRealmURL}Person/hassan`;
      setCardInOperatorModeState(id, 'edit');
      await renderComponent(
        class TestDriver extends GlimmerComponent {
          <template><OperatorMode @onClose={{noop}} /></template>
        },
      );

      // Typed without the test helpers, which wait for settled — and settled
      // includes the save waiting for typing to pause.
      let input = find(
        `[data-test-stack-card="${id}"] [data-test-field="name"] input`,
      ) as HTMLInputElement;
      input.value = 'Hassan Paper';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      assert.strictEqual(saves.length, 0, 'the edit waits to be saved');

      let closed = click(
        `[data-test-stack-card="${id}"] [data-test-close-button]`,
      );
      await waitForSaves(1, 'closing the card sends the save');
      await closed;
      assert.deepEqual(saves, [{ url: id, name: 'Hassan Paper' }]);
    });
  });

  test('can delete card from the store', async function (assert) {
    storeService.addReference(`${testRealmURL}Person/boris`);
    await storeService.flush();
    let instance = storeService.peek(`${testRealmURL}Person/boris`) as CardDef;

    await storeService.delete(`${testRealmURL}Person/boris`);
    assert.strictEqual(
      storeService.peek(instance.id),
      undefined,
      'the instance is no longer in the store',
    );
    assert.strictEqual(
      storeService.peek(instance[localId]),
      undefined,
      'the instance is no longer in the store (via local id)',
    );

    let file = await testRealmAdapter.openFile(`Person/boris.json`);
    assert.strictEqual(file, undefined, 'file no longer exists');
  });

  test('subscribeToCardInvalidation fires the callback when the card is deleted', async function (assert) {
    storeService.addReference(`${testRealmURL}Person/boris`);
    await storeService.flush();

    let fired = 0;
    let unsubscribe = storeService.subscribeToCardInvalidation(
      `${testRealmURL}Person/boris`,
      () => {
        fired += 1;
      },
    );

    await storeService.delete(`${testRealmURL}Person/boris`);

    assert.strictEqual(
      fired,
      1,
      'the invalidation subscriber fires exactly once on delete',
    );
    unsubscribe();
  });

  test('subscribeToCardInvalidation unsubscribe stops firing the callback', async function (assert) {
    storeService.addReference(`${testRealmURL}Person/boris`);
    await storeService.flush();

    let fired = 0;
    let unsubscribe = storeService.subscribeToCardInvalidation(
      `${testRealmURL}Person/boris`,
      () => {
        fired += 1;
      },
    );
    unsubscribe();

    await storeService.delete(`${testRealmURL}Person/boris`);

    assert.strictEqual(fired, 0, 'no callbacks fire after unsubscribe');
  });

  test('a synchronously throwing invalidation subscriber does not break siblings', async function (assert) {
    storeService.addReference(`${testRealmURL}Person/boris`);
    await storeService.flush();

    let originalError = console.error;
    let captured: unknown[] = [];
    console.error = (...args: unknown[]) => {
      // Scope the count to the invalidation-subscriber errors this test is
      // about. Setup can emit unrelated console.error noise whose timing is not
      // fixed relative to this window — e.g. the fixture realm has no
      // SystemCard, so matrix-service's async load of it 404s and reports here
      // — and that must not race into the assertion. Forward everything else so
      // genuine problems still surface.
      if (
        typeof args[0] === 'string' &&
        args[0].includes('card invalidation subscriber')
      ) {
        captured.push(args);
      } else {
        originalError(...args);
      }
    };

    let secondFired = 0;
    let unsubscribeA = storeService.subscribeToCardInvalidation(
      `${testRealmURL}Person/boris`,
      () => {
        throw new Error('intentional sync throw from invalidation subscriber');
      },
    );
    let unsubscribeB = storeService.subscribeToCardInvalidation(
      `${testRealmURL}Person/boris`,
      () => {
        secondFired += 1;
      },
    );

    try {
      await storeService.delete(`${testRealmURL}Person/boris`);

      assert.strictEqual(
        secondFired,
        1,
        'the second subscriber still runs after the first one throws',
      );
      assert.strictEqual(
        captured.length,
        1,
        'the synchronous throw is reported via console.error exactly once',
      );
    } finally {
      unsubscribeA();
      unsubscribeB();
      console.error = originalError;
    }
  });

  test('an async-rejecting invalidation subscriber does not break siblings and does not surface as an unhandled rejection', async function (assert) {
    storeService.addReference(`${testRealmURL}Person/boris`);
    await storeService.flush();

    let originalError = console.error;
    let captured: unknown[] = [];
    console.error = (...args: unknown[]) => {
      // Scope the count to the invalidation-subscriber errors this test is
      // about. Setup can emit unrelated console.error noise whose timing is not
      // fixed relative to this window — e.g. the fixture realm has no
      // SystemCard, so matrix-service's async load of it 404s and reports here
      // — and that must not race into the assertion. Forward everything else so
      // genuine problems still surface.
      if (
        typeof args[0] === 'string' &&
        args[0].includes('card invalidation subscriber')
      ) {
        captured.push(args);
      } else {
        originalError(...args);
      }
    };

    let secondFired = 0;
    let unsubscribeA = storeService.subscribeToCardInvalidation(
      `${testRealmURL}Person/boris`,
      async () => {
        await Promise.resolve();
        throw new Error(
          'intentional async rejection from invalidation subscriber',
        );
      },
    );
    let unsubscribeB = storeService.subscribeToCardInvalidation(
      `${testRealmURL}Person/boris`,
      () => {
        secondFired += 1;
      },
    );

    try {
      await storeService.delete(`${testRealmURL}Person/boris`);
      // Drain the microtask queue so the rejected promise's catch handler runs
      // and any unhandled-rejection event would have already fired.
      await settled();

      assert.strictEqual(
        secondFired,
        1,
        'the second subscriber still runs alongside the async-rejecting one',
      );
      assert.strictEqual(
        captured.length,
        1,
        'the async rejection is reported via console.error exactly once',
      );
    } finally {
      unsubscribeA();
      unsubscribeB();
      console.error = originalError;
    }
  });

  test('can patch an instance', async function (assert) {
    let instance = await storeService.patch(`${testRealmURL}Person/hassan`, {
      attributes: {
        name: 'Hassan Updated',
      },
      relationships: {
        bestFriend: {
          links: { self: `${testRealmURL}Person/jade` },
        },
        'friends.0': {
          links: { self: `${testRealmURL}Person/germaine` },
        },
      },
    });

    let peekedInstance = storeService.peek(`${testRealmURL}Person/hassan`);
    let jade = storeService.peek(`${testRealmURL}Person/jade`);
    let germaine = storeService.peek(`${testRealmURL}Person/germaine`);
    assert.strictEqual(
      peekedInstance,
      instance,
      'the patched instance is in the store',
    );
    assert.ok(isCardInstance(jade), 'jade is in the store');
    assert.ok(isCardInstance(germaine), 'germaine is in the store');

    assert.strictEqual(
      (instance as any).name,
      'Hassan Updated',
      'the contains field was patched',
    );
    assert.strictEqual(
      (instance as any).bestFriend,
      jade,
      'the linksTo field was patched',
    );
    assert.deepEqual(
      (instance as any).friends,
      [germaine],
      'the linksToMany field was patched',
    );
  });

  test('a patch that empties a linksToMany clears its links', async function (assert) {
    await testRealm.write(
      'Person/hassan.json',
      JSON.stringify({
        data: {
          attributes: { name: 'Hassan' },
          relationships: {
            bestFriend: { links: { self: `${testRealmURL}Person/jade` } },
            'friends.0': { links: { self: `${testRealmURL}Person/germaine` } },
          },
          meta: {
            adoptsFrom: { module: testRRI('person'), name: 'Person' },
          },
        },
      } as LooseSingleCardDocument),
    );

    let instance = (await storeService.patch(`${testRealmURL}Person/hassan`, {
      relationships: { friends: { links: { self: null } } },
    })) as any;

    assert.deepEqual(instance.friends, [], 'the instance has no friends');
    assert.strictEqual(
      instance.bestFriend?.name,
      'Jade',
      'a relationship the patch left out is kept',
    );
    let file = await testRealmAdapter.openFile('Person/hassan.json');
    let { relationships } = JSON.parse(file!.content as string).data;
    assert.deepEqual(
      relationships.friends,
      { links: { self: null } },
      'the saved file stores the linksToMany as empty',
    );
    assert.strictEqual(
      relationships['friends.0'],
      undefined,
      'the saved file drops the old link',
    );
  });

  test('a patch that clears a linksTo clears its link', async function (assert) {
    await testRealm.write(
      'Person/hassan.json',
      JSON.stringify({
        data: {
          attributes: { name: 'Hassan' },
          relationships: {
            bestFriend: { links: { self: `${testRealmURL}Person/jade` } },
            'friends.0': { links: { self: `${testRealmURL}Person/germaine` } },
          },
          meta: {
            adoptsFrom: { module: testRRI('person'), name: 'Person' },
          },
        },
      } as LooseSingleCardDocument),
    );

    let instance = (await storeService.patch(`${testRealmURL}Person/hassan`, {
      relationships: { bestFriend: { links: { self: null } } },
    })) as any;

    assert.strictEqual(
      instance.bestFriend,
      undefined,
      'the instance has no link',
    );
    assert.deepEqual(
      instance.friends.map((friend: any) => friend.name),
      ['Germaine'],
      'a relationship the patch left out is kept',
    );
    let file = await testRealmAdapter.openFile('Person/hassan.json');
    let { relationships } = JSON.parse(file!.content as string).data;
    assert.deepEqual(
      relationships.bestFriend,
      { links: { self: null } },
      'the saved file stores the linksTo as empty',
    );
  });

  test('a patch that gives a primitive field an object replaces its value', async function (assert) {
    // A JSON-valued primitive is one value: a key the patch leaves out is a
    // key the field no longer has, while a compound field beside it still
    // keeps the nested values the patch does not name.
    await testRealm.write(
      'Settings/one.json',
      JSON.stringify({
        data: {
          type: 'card',
          attributes: {
            cardInfo: { name: 'Settings', summary: 'Kept' },
            config: { approver: '@mae:localhost', retired: true },
          },
          meta: {
            adoptsFrom: {
              module: '@cardstack/base/realm-config',
              name: 'RealmConfig',
            },
          },
        },
      }),
    );
    let id = `${testRealmURL}Settings/one`;
    let instance = await storeService.patch(id, {
      attributes: {
        cardInfo: { name: 'Renamed' },
        config: { approvers: '@mae:localhost' },
      },
    });

    assert.deepEqual(
      (instance as any).config,
      { approvers: '@mae:localhost' },
      'the instance holds the map the patch sent',
    );
    let file = await testRealmAdapter.openFile('Settings/one.json');
    let { attributes } = JSON.parse(file!.content as string).data;
    assert.deepEqual(
      attributes.config,
      { approvers: '@mae:localhost' },
      'and so does the saved file, without the renamed or dropped keys',
    );
    assert.strictEqual(
      attributes.cardInfo.summary,
      'Kept',
      'the compound field keeps the nested value the patch leaves out',
    );
  });

  // Loading is a read. Resolving a linksTo assigns the loaded target back onto
  // the field, which notifies change subscribers — the same signal a user edit
  // produces — so without care the mere act of viewing a card can dirty it and
  // trigger an auto-save. That write is invisible to the user, bumps the
  // instance's version, and schedules a reindex.
  test<TestContextWithSave>('resolving a linksTo lazily issues no save', async function (assert) {
    let hassanId = `${testRealmURL}Person/hassan`;
    // A target of its own: deserialization resolves a link straight from the
    // identity map when the target is already in the store, which skips the
    // lazy path just as surely as side-loading does.
    await testRealm.write(
      'Person/ghost-friend.json',
      JSON.stringify({
        data: {
          attributes: { name: 'Ghost' },
          meta: { adoptsFrom: { module: testRRI('person'), name: 'Person' } },
        },
      }),
    );
    await testRealm.write(
      'Person/hassan.json',
      JSON.stringify({
        data: {
          attributes: { name: 'Hassan' },
          relationships: {
            bestFriend: {
              links: { self: `${testRealmURL}Person/ghost-friend` },
            },
          },
          meta: {
            adoptsFrom: { module: testRRI('person'), name: 'Person' },
          },
        },
      }),
    );

    // A card GET side-loads its linksTo targets into `included`, and
    // deserialization resolves the field from there synchronously — never
    // touching the lazy path this test is about. Writing the link unresolved
    // on disk does not change that. Drop the side-load for this one document
    // so the field deserializes to a not-loaded marker, and reading it drives
    // the real lazy load — the path that assigns the target onto the field.
    let cardService = getService('card-service');
    let fetchJSON = cardService.fetchJSON.bind(cardService);
    let intercepted = 0;
    cardService.fetchJSON = (async (
      url: string | URL,
      args?: Parameters<typeof fetchJSON>[1],
    ) => {
      let doc = await fetchJSON(url, args);
      if (String(url).replace(/\.json$/, '') === hassanId) {
        intercepted++;
        delete (doc as any)?.included;
      }
      return doc;
    }) as typeof cardService.fetchJSON;

    let saved: string[] = [];
    this.onSave((url) => {
      saved.push(url.href);
    });

    try {
      let instance = (await storeService.get(hassanId)) as any;

      // These two keep the test honest rather than describing behaviour: if
      // the fetch is never intercepted, or the link arrives already resolved,
      // the lazy path did not run and a save during it would go unnoticed.
      assert.ok(intercepted > 0, 'the card fetch was intercepted');
      assert.strictEqual(
        instance.bestFriend,
        undefined,
        'the link is not loaded yet, so reading it takes the lazy path',
      );

      await storeService.flush();
      await settled();

      assert.strictEqual(
        instance.bestFriend?.name,
        'Ghost',
        'the lazy load resolved the target and assigned it to the field',
      );
      assert.deepEqual(saved, [], 'no save was issued while loading');
    } finally {
      cardService.fetchJSON = fetchJSON;
    }
  });

  // The plural sibling of the test above. It resolves through a different
  // mechanism — a WatchedArray slot rather than a field setter — so suppressing
  // the change notification in one says nothing about the other.
  test<TestContextWithSave>('resolving a linksToMany lazily issues no save', async function (assert) {
    let hassanId = `${testRealmURL}Person/hassan`;
    await testRealm.write(
      'Person/ghost-friend.json',
      JSON.stringify({
        data: {
          attributes: { name: 'Ghost' },
          meta: { adoptsFrom: { module: testRRI('person'), name: 'Person' } },
        },
      }),
    );
    await testRealm.write(
      'Person/hassan.json',
      JSON.stringify({
        data: {
          attributes: { name: 'Hassan' },
          relationships: {
            'friends.0': {
              links: { self: `${testRealmURL}Person/ghost-friend` },
            },
          },
          meta: {
            adoptsFrom: { module: testRRI('person'), name: 'Person' },
          },
        },
      }),
    );

    let cardService = getService('card-service');
    let fetchJSON = cardService.fetchJSON.bind(cardService);
    let intercepted = 0;
    cardService.fetchJSON = (async (
      url: string | URL,
      args?: Parameters<typeof fetchJSON>[1],
    ) => {
      let doc = await fetchJSON(url, args);
      if (String(url).replace(/\.json$/, '') === hassanId) {
        intercepted++;
        delete (doc as any)?.included;
      }
      return doc;
    }) as typeof cardService.fetchJSON;

    let saved: string[] = [];
    this.onSave((url) => {
      saved.push(url.href);
    });

    try {
      let instance = (await storeService.get(hassanId)) as any;

      assert.ok(intercepted > 0, 'the card fetch was intercepted');
      // The proxy hides an unresolved slot, so an unloaded element reads as
      // absent. Seeing the target here instead would mean it arrived resolved
      // and the lazy path never ran.
      assert.deepEqual(
        instance.friends.map((f: any) => f?.name),
        [undefined],
        'the element is not loaded yet, so reading it takes the lazy path',
      );

      await storeService.flush();
      await settled();

      assert.deepEqual(
        instance.friends.map((f: any) => f?.name),
        ['Ghost'],
        'the lazy load resolved the target into its slot',
      );
      assert.deepEqual(saved, [], 'no save was issued while loading');
    } finally {
      cardService.fetchJSON = fetchJSON;
    }
  });

  test('a concurrent field write during store.patch is not clobbered by the patch’s stale snapshot', async function (assert) {
    let targetId = `${testRealmURL}Person/hassan`;
    let instance = (await storeService.get(targetId)) as any;

    let gate = new Deferred<void>();
    let enteredGate = new Deferred<void>();
    let originalLoadPatchedInstances = (storeService as any)
      .loadPatchedInstances;
    (storeService as any).loadPatchedInstances = async function (
      this: unknown,
      ...args: any[]
    ) {
      let result = await originalLoadPatchedInstances.apply(this, args);
      // simulate a slow relationship load (e.g. fetching a not-yet-cached
      // linked card) so a concurrent field write on the same live instance
      // can land in the window between the patch's snapshot and its
      // eventual write-back
      enteredGate.fulfill();
      await gate.promise;
      return result;
    };

    try {
      let patchPromise = storeService.patch(targetId, {
        relationships: {
          bestFriend: {
            links: { self: `${testRealmURL}Person/jade` },
          },
        },
      });

      // wait until the patch has actually reached the gated relationship
      // load before mutating a sibling field, so the write lands squarely in
      // the window the patch's snapshot needs to still be sensitive to
      await enteredGate.promise;

      // a sibling background task (e.g. an unrelated auto-linking step, as in
      // the catalog listing-create flow) mutates a different field on the
      // same live instance while the patch above is still in flight
      instance.name = 'Race Winner';

      gate.fulfill();
      await patchPromise;
    } finally {
      (storeService as any).loadPatchedInstances = originalLoadPatchedInstances;
    }

    assert.strictEqual(
      instance.name,
      'Race Winner',
      "the concurrent field write is not clobbered by the patch's stale snapshot",
    );
    assert.strictEqual(
      instance.bestFriend?.id,
      `${testRealmURL}Person/jade`,
      'the patch itself was still applied',
    );
  });

  test('a create gives the instance a remote identity the rest of the store can use', async function (assert) {
    // Deliberately not put in the store first: the identity-map registration
    // and the autosave subscription asserted below are the create's own doing,
    // and `add` would have supplied both before any save ran.
    let instance = new PersonDef({ name: 'Sequence' });
    let instanceLocalId = instance[localId];
    let subscriptions = (storeService as any).subscriptions as Map<
      string,
      { unsubscribe: () => void }
    >;
    assert.false(
      subscriptions.has(testRealmURL),
      'the realm is not subscribed before the create',
    );

    let result = await (storeService as any).persistAndUpdate(instance);
    assert.true(isCardInstance(result), 'the create resolved to the instance');

    // The realm named the card, and the store left it reachable under both the
    // id the browser picked and the one the realm assigned.
    assert.ok(
      instance.id?.startsWith(testRealmURL),
      'the instance took a remote id in the realm',
    );
    assert.strictEqual(
      storeService.peek(instanceLocalId),
      instance,
      'the local id still resolves to this instance',
    );
    assert.strictEqual(
      storeService.peek(instance.id!),
      instance,
      'the remote id resolves to the same instance',
    );
    assert.true(
      subscriptions.has(testRealmURL),
      "the store is listening for the realm's index events",
    );

    let cardPath = `${instance.id!.substring(testRealmURL.length)}.json`;
    assert.ok(
      await testRealmAdapter.openFile(cardPath),
      'the realm holds the created card',
    );

    // Autosave is live on the instance the create just named, so an edit
    // reaches the realm without anyone asking for a save.
    (instance as any).name = 'Sequence Edited';
    await waitUntil(
      () => storeService.getSaveState(instanceLocalId)?.lastSaved,
      { timeout: 10000 },
    );
    await settled();
    let file = await testRealmAdapter.openFile(cardPath);
    assert.strictEqual(
      JSON.parse(file!.content as string).data.attributes.name,
      'Sequence Edited',
      'an edit after the create autosaves to the realm',
    );
  });

  test('a small new card saves even when its resident linked graph would overflow the size limit if inlined', async function (assert) {
    // Regression: the client size check used to measure the whole POST body,
    // `included[]` and all. A new card that links to already-saved cards the
    // tab has loaded serialises those cards into `included` — which the realm
    // discards on write — so a tiny card could fail "Card size exceeds maximum"
    // purely because of how much of the realm the tab happened to have resident.
    let environmentService = getService('environment-service') as any;
    let originalMaxSize = environmentService.cardSizeLimitBytes;
    try {
      // A saved, resident linked card large enough that inlining it into
      // `included` would blow the limit, while the new card's own document is
      // tiny. Saved under the realm's default ceiling before the client limit
      // is lowered; the realm keeps its own (unchanged) ceiling throughout.
      let bigFriend = new PersonDef({ name: 'x'.repeat(6000) });
      let savedFriend = await (storeService as any).persistAndUpdate(bigFriend);
      assert.true(isCardInstance(savedFriend), 'the large linked card saved');

      environmentService.cardSizeLimitBytes = 2500;

      let instance = new PersonDef({ name: 'Small' });
      (instance as any).bestFriend = bigFriend;

      let result = await (storeService as any).persistAndUpdate(instance);
      assert.true(
        isCardInstance(result),
        "a new card whose own document is under the limit saves regardless of how large a graph it links to — the check measures what the realm stores, not the tab's loaded `included`",
      );
      let cardPath = `${(instance as any).id.substring(
        testRealmURL.length,
      )}.json`;
      assert.ok(
        await testRealmAdapter.openFile(cardPath),
        'the realm holds the created card',
      );
    } finally {
      environmentService.cardSizeLimitBytes = originalMaxSize;
    }
  });

  test('includedScope controls which link targets the serializer builds', async function (assert) {
    // The write path's saving lives in the serializer itself: an excluded
    // target contributes only its relationship entry, and neither it nor its
    // own linked graph is serialized.
    let cardService = getService('card-service') as any;
    let api = await cardService.getAPI();

    let saved = new PersonDef({ name: 'Saved' });
    await (storeService as any).persistAndUpdate(saved);
    let unsaved = new PersonDef({ name: 'Unsaved' });
    let instance = new PersonDef({ name: 'Consumer' });
    (instance as any).bestFriend = saved;
    (instance as any).friends = [unsaved];

    let all = api.serializeCard(instance, {
      useAbsoluteURL: true,
      includedScope: 'all',
    });
    assert.ok(
      (all.included ?? []).find((r: any) => r.id === (saved as any).id),
      "'all' serializes saved targets into included",
    );
    assert.ok(
      (all.included ?? []).find(
        (r: any) => r.lid === (unsaved as any)[localId],
      ),
      "'all' serializes local targets into included",
    );

    let local = api.serializeCard(instance, {
      useAbsoluteURL: true,
      includedScope: 'local',
    });
    assert.notOk(
      (local.included ?? []).find((r: any) => r.id === (saved as any).id),
      "'local' does not serialize saved targets",
    );
    assert.ok(
      (local.included ?? []).find(
        (r: any) => r.lid === (unsaved as any)[localId],
      ),
      "'local' serializes local targets — the write's co-creation manifest",
    );

    let none = api.serializeCard(instance, {
      useAbsoluteURL: true,
      includedScope: 'none',
    });
    assert.strictEqual(
      none.included,
      undefined,
      "'none' builds no included at all",
    );

    // What makes the narrower scopes safe wherever they replace 'all': the
    // primary resource is identical under every scope, because an excluded
    // target emits the same reference relationship the full walk's tail does
    // — `links.self` + `id` for a saved target, `lid` for a local one. Only
    // `included` differs.
    assert.deepEqual(
      local.data,
      all.data,
      "'local' leaves the primary resource identical to 'all'",
    );
    assert.deepEqual(
      none.data,
      all.data,
      "'none' leaves the primary resource identical to 'all'",
    );

    // The one write-path caller asks for the write shape by intent, and
    // CardService maps that intent onto the 'local' scope.
    let viaCardService = await cardService.serializeCard(instance, {
      useAbsoluteURL: true,
      withLocalResourcesIncluded: true,
    });
    assert.deepEqual(
      viaCardService,
      local,
      "withLocalResourcesIncluded serializes at the 'local' scope",
    );
  });

  test('an oversized unsaved link created alongside a card still fails the size check', async function (assert) {
    // The counterpart that makes the per-resource filter load-bearing: a
    // `lid`-bearing side-load becomes its own file on the realm, so it must
    // keep being measured. If the check stopped measuring included members
    // entirely, this save would sail through client-side and 413 on the
    // realm instead.
    let environmentService = getService('environment-service') as any;
    let originalMaxSize = environmentService.cardSizeLimitBytes;
    try {
      environmentService.cardSizeLimitBytes = 2500;

      let bigUnsaved = new PersonDef({ name: 'x'.repeat(6000) });
      let instance = new PersonDef({ name: 'Small' });
      (instance as any).bestFriend = bigUnsaved;

      let result = await (storeService as any).persistAndUpdate(instance);
      assert.false(
        isCardInstance(result),
        'the save is refused: the unsaved link is co-created as its own file and is over the ceiling',
      );
      assert.ok(
        String((result as any)?.message).includes(
          'exceeds maximum allowed size',
        ),
        `the error names the size limit (got: ${(result as any)?.message})`,
      );
    } finally {
      environmentService.cardSizeLimitBytes = originalMaxSize;
    }
  });

  test('a save overlapping a create PATCHes instead of issuing a second POST', async function (assert) {
    // Driven through `persistAndUpdate` rather than `save`, because the
    // autosave queue awaits the in-flight mutation before it saves at all —
    // it never reaches the window the mutation lock covers, which is the
    // window under test here.
    let instance = new PersonDef({ name: 'Overlap' });
    await storeService.addWithoutPersisting(instance);

    // Hold the POST open so the second save is guaranteed to arrive while the
    // create is still in flight — the window the per-instance mutation lock
    // exists to cover. Without it the second save serializes a card that still
    // has no remote id and issues a second create for a card the realm has
    // already named, rather than updating it.
    let cardService = getService('card-service') as any;
    let originalFetchJSON = cardService.fetchJSON.bind(cardService);
    let methods: string[] = [];
    let reachedPost = new Deferred<void>();
    let releasePost = new Deferred<void>();
    cardService.fetchJSON = async (url: string | URL, args?: any) => {
      if (args?.method !== 'POST' && args?.method !== 'PATCH') {
        return originalFetchJSON(url, args);
      }
      methods.push(args.method);
      if (args.method === 'POST') {
        reachedPost.fulfill();
        await releasePost.promise;
      }
      return originalFetchJSON(url, args);
    };

    try {
      let creating = (storeService as any).persistAndUpdate(instance);
      // `persistAndUpdate` absorbs its errors and resolves to a card error, so
      // a create that dies before its POST would otherwise leave this parked on
      // `reachedPost` until the qunit timeout, with nothing saying why. Racing
      // the two turns that into an assertion failure naming the error.
      let reachedPostFirst = await Promise.race([
        reachedPost.promise.then(() => true),
        creating.then(() => false),
      ]);
      assert.true(
        reachedPostFirst,
        `the create reached its POST (resolved early as: ${JSON.stringify(
          await Promise.race([creating, Promise.resolve('still in flight')]),
        )})`,
      );
      let overlapping = (storeService as any).persistAndUpdate(instance);
      releasePost.fulfill();
      await Promise.all([creating, overlapping]);
    } finally {
      releasePost.fulfill();
      delete cardService.fetchJSON;
    }
    await settled();

    assert.deepEqual(
      methods,
      ['POST', 'PATCH'],
      'the overlapping save waited for the remote id and updated the created card',
    );
    assert.ok(
      await testRealmAdapter.openFile(
        `${instance.id!.substring(testRealmURL.length)}.json`,
      ),
      'the realm holds the created card',
    );
  });

  // Holds back the response to the create of `held` once the realm has stored
  // it — the window in which the card is on disk but the tab has no id for it
  // yet — and records every card write the tab sends in the meantime. `fail`
  // makes the held create report an error instead of its response when it is
  // released.
  function holdCreateResponse(held: CardDef, opts?: { fail?: true }) {
    let cardService = getService('card-service') as any;
    let originalFetchJSON = cardService.fetchJSON.bind(cardService);
    let writes: { method: string; body: LooseSingleCardDocument }[] = [];
    let stored = new Deferred<void>();
    let release = new Deferred<void>();
    cardService.fetchJSON = async (url: string | URL, args?: any) => {
      if (args?.method !== 'POST' && args?.method !== 'PATCH') {
        return originalFetchJSON(url, args);
      }
      let body = JSON.parse(args.body) as LooseSingleCardDocument;
      writes.push({ method: args.method, body });
      if (args.method !== 'POST' || body.data.lid !== held[localId]) {
        return originalFetchJSON(url, args);
      }
      let response = await originalFetchJSON(url, args);
      stored.fulfill();
      await release.promise;
      if (opts?.fail) {
        throw new Error('the create response never arrived');
      }
      return response;
    };
    return {
      writes,
      stored: stored.promise,
      release: () => release.fulfill(),
      restore() {
        release.fulfill();
        delete cardService.fetchJSON;
      },
    };
  }

  function includedLids(body: LooseSingleCardDocument) {
    return (body.included ?? []).flatMap((resource) =>
      'lid' in resource && resource.lid ? [resource.lid] : [],
    );
  }

  test('a save does not send a linked card whose create is still in flight as a card to create', async function (assert) {
    let friend = new PersonDef({ name: 'Friend' });
    await storeService.addWithoutPersisting(friend);
    let person = new PersonDef({ name: 'Person' });
    (person as any).bestFriend = friend;
    await storeService.addWithoutPersisting(person);

    let hold = holdCreateResponse(friend);
    let personResult: unknown;
    try {
      let creatingFriend = (storeService as any).persistAndUpdate(friend);
      await hold.stored;
      let savingPerson = (storeService as any).persistAndUpdate(person);
      let personSettledWhileFriendHeld = await Promise.race([
        savingPerson.then(() => true),
        new Promise((r) => setTimeout(() => r(false), 500)),
      ]);
      assert.false(
        personSettledWhileFriendHeld,
        "the save waits while the linked card's create is unanswered",
      );
      assert.deepEqual(
        hold.writes.map((w) => w.method),
        ['POST'],
        "nothing but the linked card's own create went out while it was unanswered",
      );
      hold.release();
      [, personResult] = await Promise.all([creatingFriend, savingPerson]);
    } finally {
      hold.restore();
    }
    await settled();

    assert.true(
      isCardInstance(personResult),
      `the save succeeded (resolved as: ${JSON.stringify(personResult)})`,
    );
    let personWrite = hold.writes.find(
      (w) => w.body.data.lid === person[localId],
    );
    assert.ok(personWrite, 'the card linking to it was saved');
    assert.deepEqual(
      includedLids(personWrite!.body),
      [],
      'the save carried no card to create',
    );
    assert.strictEqual(
      (personWrite!.body.data.relationships as any)?.bestFriend?.links?.self,
      friend.id,
      'the save linked to the id the realm assigned the linked card',
    );
    let file = await testRealmAdapter.openFile(
      `${person.id!.substring(testRealmURL.length)}.json`,
    );
    assert.ok(file, 'the realm holds the saved card');
  });

  test("a save started in the same turn as a linked card's create does not send that card again", async function (assert) {
    let friend = new PersonDef({ name: 'Friend' });
    await storeService.addWithoutPersisting(friend);
    let person = new PersonDef({ name: 'Person' });
    (person as any).bestFriend = friend;
    await storeService.addWithoutPersisting(person);

    let hold = holdCreateResponse(friend);
    let results: unknown[];
    try {
      // Neither save has serialized by the time the other starts, so the
      // linked card's create is not yet on the wire when the second save
      // begins looking for it.
      let creatingFriend = (storeService as any).persistAndUpdate(friend);
      let savingPerson = (storeService as any).persistAndUpdate(person);
      await hold.stored;
      hold.release();
      results = await Promise.all([creatingFriend, savingPerson]);
    } finally {
      hold.restore();
    }
    await settled();

    assert.true(
      results.every((r) => isCardInstance(r)),
      `both saves succeeded (resolved as: ${JSON.stringify(results)})`,
    );
    assert.deepEqual(
      hold.writes.map((w) => includedLids(w.body)),
      [[], []],
      'neither request carried a card to create besides its own',
    );
  });

  test('a save still creates a linked card that was never saved alongside it', async function (assert) {
    let friend = new PersonDef({ name: 'Friend' });
    let person = new PersonDef({ name: 'Person' });
    (person as any).bestFriend = friend;
    await storeService.addWithoutPersisting(person);

    let hold = holdCreateResponse(friend);
    let personResult: unknown;
    try {
      personResult = await (storeService as any).persistAndUpdate(person);
    } finally {
      hold.restore();
    }
    await settled();

    assert.true(
      isCardInstance(personResult),
      `the save succeeded (resolved as: ${JSON.stringify(personResult)})`,
    );
    assert.deepEqual(
      hold.writes.map((w) => includedLids(w.body)),
      [[friend[localId]]],
      'one request carried the unsaved linked card as a card to create',
    );
    let personFile = await testRealmAdapter.openFile(
      `${person.id!.substring(testRealmURL.length)}.json`,
    );
    let friendPath = JSON.parse(personFile!.content as string).data
      .relationships.bestFriend.links.self;
    assert.ok(
      await testRealmAdapter.openFile(
        `${new URL(friendPath, person.id!).href.substring(testRealmURL.length)}.json`,
      ),
      'the realm holds the linked card, created with the save',
    );
  });

  test('a save waiting on a linked card whose create fails does not hang', async function (assert) {
    let friend = new PersonDef({ name: 'Friend' });
    await storeService.addWithoutPersisting(friend);
    let person = new PersonDef({ name: 'Person' });
    (person as any).bestFriend = friend;
    await storeService.addWithoutPersisting(person);

    let hold = holdCreateResponse(friend, { fail: true });
    let friendResult: unknown;
    let personResult: unknown;
    try {
      let creatingFriend = (storeService as any).persistAndUpdate(friend);
      await hold.stored;
      let savingPerson = (storeService as any).persistAndUpdate(person);
      let personSettledWhileFriendHeld = await Promise.race([
        savingPerson.then(() => true),
        new Promise((r) => setTimeout(() => r(false), 500)),
      ]);
      assert.false(
        personSettledWhileFriendHeld,
        "the save waits while the linked card's create is unanswered",
      );
      assert.deepEqual(
        hold.writes.map((w) => w.method),
        ['POST'],
        "nothing but the linked card's own create went out while it was unanswered",
      );
      hold.release();
      [friendResult, personResult] = await Promise.all([
        creatingFriend,
        savingPerson,
      ]);
    } finally {
      hold.restore();
    }
    await settled();

    assert.false(
      isCardInstance(friendResult),
      "the linked card's create reported its failure",
    );
    // The failed create left the card with no id, so the save sends it as a
    // card to create — and the realm, which did store it, links the saved
    // card to the stored one. What matters is that the save answers instead
    // of waiting on a create that will never deliver an id.
    assert.true(
      isCardInstance(personResult),
      `the save answered, linked to the already-stored card (resolved as: ${JSON.stringify(personResult)})`,
    );
    assert.deepEqual(
      includedLids(
        hold.writes.find((w) => w.body.data.lid === person[localId])!.body,
      ),
      [friend[localId]],
      'with no create left on the wire, the save sent the linked card as a card to create',
    );
  });

  test('loads FileDef links from included resources', async function (assert) {
    await testRealm.writeMany(
      new Map<string, string>([
        [
          'gallery.gts',
          `
            import { CardDef, field, linksTo, linksToMany } from "@cardstack/base/card-api";
            import { FileDef } from "@cardstack/base/file-api";

            export class Gallery extends CardDef {
              @field hero = linksTo(FileDef);
              @field attachments = linksToMany(FileDef);
            }
          `,
        ],
        [
          'Gallery/hero.json',
          JSON.stringify({
            data: {
              attributes: {
                cardInfo: {},
              },
              relationships: {
                hero: {
                  links: {
                    self: `${testRealmURL}hero.png`,
                  },
                  data: { type: 'file-meta', id: `${testRealmURL}hero.png` },
                },
                'attachments.0': {
                  links: {
                    self: `${testRealmURL}first.png`,
                  },
                  data: { type: 'file-meta', id: `${testRealmURL}first.png` },
                },
                'attachments.1': {
                  links: {
                    self: `${testRealmURL}second.png`,
                  },
                  data: { type: 'file-meta', id: `${testRealmURL}second.png` },
                },
              },
              meta: {
                adoptsFrom: {
                  module: testRRI('gallery'),
                  name: 'Gallery',
                },
              },
            },
            included: [
              {
                type: 'file-meta',
                id: `${testRealmURL}hero.png`,
                attributes: {
                  name: 'hero.png',
                  url: `${testRealmURL}hero.png`,
                  sourceUrl: `${testRealmURL}hero.png`,
                  contentType: 'image/png',
                },
                meta: {
                  adoptsFrom: {
                    module: '@cardstack/base/card-api',
                    name: 'FileDef',
                  },
                },
              },
              {
                type: 'file-meta',
                id: `${testRealmURL}first.png`,
                attributes: {
                  name: 'first.png',
                  url: `${testRealmURL}first.png`,
                  sourceUrl: `${testRealmURL}first.png`,
                  contentType: 'image/png',
                },
                meta: {
                  adoptsFrom: {
                    module: '@cardstack/base/card-api',
                    name: 'FileDef',
                  },
                },
              },
              {
                type: 'file-meta',
                id: `${testRealmURL}second.png`,
                attributes: {
                  name: 'second.png',
                  url: `${testRealmURL}second.png`,
                  sourceUrl: `${testRealmURL}second.png`,
                  contentType: 'image/png',
                },
                meta: {
                  adoptsFrom: {
                    module: '@cardstack/base/card-api',
                    name: 'FileDef',
                  },
                },
              },
            ],
          }),
        ],
        ['hero.png', 'mock hero image'],
        ['first.png', 'mock first image'],
        ['second.png', 'mock second image'],
      ]),
    );

    let gallery = (await storeService.get(
      `${testRealmURL}Gallery/hero`,
    )) as CardDef;

    assert.ok((gallery as any).hero, 'hero is loaded from included resources');
    assert.strictEqual(
      (gallery as any).hero?.id,
      `${testRealmURL}hero.png`,
      'hero FileDef has id set from file meta',
    );
    assert.strictEqual(
      (gallery as any).hero?.name,
      'hero.png',
      'hero FileDef uses file meta name',
    );
    assert.strictEqual(
      (gallery as any).hero?.url,
      `${testRealmURL}hero.png`,
      'hero FileDef uses file meta url',
    );

    let attachments = (gallery as any).attachments ?? [];
    assert.strictEqual(
      attachments.length,
      2,
      'attachments are loaded from included resources',
    );
    assert.strictEqual(
      attachments[0]?.id,
      `${testRealmURL}first.png`,
      'first attachment has id set from file meta',
    );
    assert.strictEqual(
      attachments[0]?.name,
      'first.png',
      'first attachment uses file meta name',
    );
    assert.strictEqual(
      attachments[1]?.id,
      `${testRealmURL}second.png`,
      'second attachment has id set from file meta',
    );
    assert.strictEqual(
      attachments[1]?.name,
      'second.png',
      'second attachment uses file meta name',
    );
  });

  test('uses cached FileDef for links.self when field expects FileDef', async function (assert) {
    await testRealm.writeMany(
      new Map<string, string>([
        [
          'gallery.gts',
          `
            import { CardDef, field, linksTo } from "@cardstack/base/card-api";
            import { FileDef } from "@cardstack/base/file-api";

            export class Gallery extends CardDef {
              @field hero = linksTo(FileDef);
            }
          `,
        ],
        [
          'Gallery/cached.json',
          JSON.stringify({
            data: {
              attributes: {
                cardInfo: {},
              },
              relationships: {
                hero: {
                  links: {
                    self: `${testRealmURL}hero.png`,
                  },
                  data: { type: 'file-meta', id: `${testRealmURL}hero.png` },
                },
              },
              meta: {
                adoptsFrom: {
                  module: testRRI('gallery'),
                  name: 'Gallery',
                },
              },
            },
          }),
        ],
        ['hero.png', 'mock hero image'],
      ]),
    );

    let cachedFile = (await storeService.get(`${testRealmURL}hero.png`, {
      type: 'file-meta',
    })) as unknown as FileDef;

    let gallery = (await storeService.get(
      `${testRealmURL}Gallery/cached`,
    )) as CardDef;

    assert.strictEqual(
      (gallery as any).hero,
      cachedFile,
      'links.self resolves to cached FileDef for FileDef fields',
    );
  });

  test<TestContextWithSave>('can skip waiting for the save when patching an instance', async function (assert) {
    assert.expect(4);

    let targetId = `${testRealmURL}Person/hassan`;
    let instance = await storeService.get(targetId);

    let didSave = false;
    this.onSave((url, doc) => {
      if (url.href === targetId) {
        didSave = true;
        assert.strictEqual(
          (doc as SingleCardDocument).data.attributes?.name,
          'Hassan Updated',
          'patched data is persisted',
        );
      }
    });

    await storeService.patch(
      targetId,
      {
        attributes: {
          name: 'Hassan Updated',
        },
      },
      { doNotWaitForPersist: true },
    );

    assert.strictEqual(
      (instance as any).name,
      'Hassan Updated',
      'local instance updated immediately',
    );
    assert.false(didSave, 'instance has not been persisted yet');

    // The fire-and-forget save (doNotWaitForPersist) completes a write +
    // incremental index round-trip before onSave fires — comfortably over the
    // 1s waitUntil default under load. Match the save slack the sibling
    // "adding to the store" test uses.
    await waitUntil(() => didSave, { timeout: 10000 });

    let file = await testRealmAdapter.openFile('Person/hassan.json');
    assert.strictEqual(
      JSON.parse(file!.content as string).data.attributes.name,
      'Hassan Updated',
      'remote document reflects patch after persistence completes',
    );
  });

  test('can patch an unsaved instance', async function (assert) {
    let instance = new PersonDef({ name: 'Andrea' });
    await storeService.addWithoutPersisting(instance, {
      realm: testRealmURL,
    });

    await storeService.patch(instance[localId], {
      attributes: {
        name: 'Andrea Updated',
      },
      relationships: {
        bestFriend: {
          links: { self: `${testRealmURL}Person/queenzy` },
        },
        'friends.0': {
          links: { self: `${testRealmURL}Person/germaine` },
        },
      },
    });

    let peekedInstance = storeService.peek(instance[localId]);
    let queenzy = storeService.peek(`${testRealmURL}Person/queenzy`);
    let germaine = storeService.peek(`${testRealmURL}Person/germaine`);
    assert.strictEqual(
      peekedInstance,
      instance,
      'the patched instance is in the store',
    );
    assert.ok(isCardInstance(queenzy), 'queenzy is in the store');
    assert.ok(isCardInstance(germaine), 'germaine is in the store');
    assert.strictEqual(
      instance[realmURL]?.href,
      testRealmURL,
      'the realm config on the instance is preserved',
    );

    assert.strictEqual(
      (instance as any).name,
      'Andrea Updated',
      'the contains field was patched',
    );
    assert.strictEqual(
      (instance as any).bestFriend,
      queenzy,
      'the linksTo field was patched',
    );
    assert.deepEqual(
      (instance as any).friends,
      [germaine],
      'the linksToMany field was patched',
    );

    await waitUntil(() => instance.id, {
      timeoutMessage: 'waiting for instance to get assigned an id',
    });
    assert.ok(instance.id, 'instance was assigned a remote id');
  });

  test<TestContextWithSave>('can skip save when patching an instance', async function (assert) {
    this.onSave(() => {
      assert.ok(false, 'should not save');
    });

    let instance = await storeService.patch(
      `${testRealmURL}Person/hassan`,
      {
        attributes: {
          name: 'Hassan Updated',
        },
        relationships: {
          bestFriend: {
            links: { self: `${testRealmURL}Person/jade` },
          },
          'friends.0': {
            links: { self: `${testRealmURL}Person/germaine` },
          },
        },
      },
      { doNotPersist: true },
    );

    let peekedInstance = storeService.peek(`${testRealmURL}Person/hassan`);
    let jade = storeService.peek(`${testRealmURL}Person/jade`);
    let germaine = storeService.peek(`${testRealmURL}Person/germaine`);
    assert.strictEqual(
      peekedInstance,
      instance,
      'the patched instance is in the store',
    );
    assert.ok(isCardInstance(jade), 'jade is in the store');
    assert.ok(isCardInstance(germaine), 'germaine is in the store');

    assert.strictEqual(
      (instance as any).name,
      'Hassan Updated',
      'the contains field was patched',
    );
    assert.strictEqual(
      (instance as any).bestFriend,
      jade,
      'the linksTo field was patched',
    );
    assert.deepEqual(
      (instance as any).friends,
      [germaine],
      'the linksToMany field was patched',
    );
  });

  test('can search', async function (assert) {
    let results = await storeService.search(
      {
        filter: {
          on: {
            module: testRRI('person'),
            name: 'Person',
          },
          eq: {
            name: 'Hassan',
          },
        },
      },
      [testRealmURL],
    );

    assert.strictEqual(
      results.length,
      1,
      'the correct number of results are returned',
    );
    assert.strictEqual(
      results[0].id,
      `${testRealmURL}Person/hassan`,
      'the result is correct',
    );
  });

  // A search result can resolve to prerendered HTML with no `item`
  // serialization (the engine's prefer-HTML branch). The instances-level
  // search must never fabricate or deposit anything for such an entry — an
  // attribute-less stub would misrepresent the instance and could clobber a
  // correctly-loaded full one. The route is overridden to return such a doc.
  function overrideSearchWith(doc: unknown) {
    registerRealmServerRoute({
      path: '/_federated-search',
      handler: async () =>
        new Response(JSON.stringify(doc), {
          status: 200,
          headers: { 'content-type': SupportedMimeType.CardJson },
        }),
    });
  }

  // An entry that carries only an `html` rendering — no `item`.
  function htmlOnlyEntryDoc(id: string, opts?: { isFileMeta?: boolean }) {
    let htmlId = opts?.isFileMeta
      ? `${id}#fitted`
      : `${id}#fitted#${testRealmURL}person/Person`;
    return {
      data: [
        {
          type: 'entry',
          id,
          relationships: {
            html: { data: [{ type: 'html', id: htmlId }] },
          },
        },
      ],
      included: [
        {
          type: 'html',
          id: htmlId,
          attributes: {
            html: '<div>prerendered</div>',
            cardType: 'Person',
            format: 'fitted',
          },
          relationships: { styles: { data: [] } },
        },
      ],
      meta: { page: { total: 1 } },
    };
  }

  let personQuery = {
    filter: {
      on: { module: testRRI('person'), name: 'Person' },
      eq: { name: 'Hassan' },
    },
  };

  test('a search result with no item serialization is not deposited into the Store', async function (assert) {
    let id = `${testRealmURL}Person/html-only`;
    overrideSearchWith(htmlOnlyEntryDoc(id));
    try {
      let results = await storeService.search(personQuery, [testRealmURL]);
      assert.strictEqual(
        results.length,
        0,
        'the html-only entry is not returned as a hydrated instance',
      );
      assert.notOk(
        isCardInstance(storeService.peek(id)),
        'the html-only entry is not deposited in the Store',
      );
    } finally {
      registerDefaultRoutes();
    }
  });

  test('a search result with no item serialization leaves a resident full instance untouched', async function (assert) {
    let id = `${testRealmURL}Person/hassan`;
    // Seed the full instance into the Store first.
    storeService.addReference(id);
    await storeService.flush();
    let before = storeService.peek(id);
    assert.true(
      isCardInstance(before),
      'the full instance is resident before the search',
    );

    overrideSearchWith(htmlOnlyEntryDoc(id));
    try {
      let results = await storeService.search(personQuery, [testRealmURL]);
      assert.strictEqual(
        results.length,
        0,
        'an entry with no serialization contributes no instance',
      );
      let after = storeService.peek(id);
      assert.strictEqual(
        after,
        before,
        'the html-only entry left the resident full instance untouched',
      );
      assert.true(isCardInstance(after), 'still a full card instance');
    } finally {
      registerDefaultRoutes();
    }
  });

  test('a file-meta search result with no item serialization leaves a resident FileDef untouched', async function (assert) {
    await testRealm.write('hero.png', 'mock hero image');
    let fileUrl = `${testRealmURL}hero.png`;
    // Seed the live FileDef into the Store and retain it across the search.
    let before = await storeService.get(fileUrl, { type: 'file-meta' });
    storeService.addReference(fileUrl, { type: 'file-meta' });
    assert.true(
      (before as any)?.constructor?.isFileDef,
      'the live FileDef is resident before the search',
    );

    overrideSearchWith(htmlOnlyEntryDoc(fileUrl, { isFileMeta: true }));
    try {
      let results = await storeService.search(personQuery, [testRealmURL]);
      assert.strictEqual(
        results.length,
        0,
        'an entry with no serialization contributes no instance',
      );
      assert.true(
        (storeService.peek(fileUrl, { type: 'file-meta' }) as any)?.constructor
          ?.isFileDef,
        'the resident live FileDef is untouched',
      );
      assert.ok(
        Object.is(storeService.peek(fileUrl, { type: 'file-meta' }), before),
        'still the same resident FileDef',
      );
    } finally {
      storeService.dropReference(fileUrl);
      registerDefaultRoutes();
    }
  });

  test<TestContextWithSave>('an instance live updates from indexing events for an instance update', async function (assert) {
    assert.expect(2);
    let url = `${testRealmURL}Person/hassan`;
    let didSave = false;
    this.onSave(() => {
      didSave = true;
    });
    setCardInOperatorModeState(url);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );

    let events = interceptRealmEvents();
    try {
      await testRealm.write(
        'Person/hassan.json',
        JSON.stringify({
          data: {
            attributes: {
              name: 'Hassan updated',
            },
            meta: {
              adoptsFrom: {
                module: testRRI('person'),
                name: 'Person',
              },
            },
          },
        } as LooseSingleCardDocument),
      );
      let event = await events.nextEventFor(url);
      events.deliver(event);
      await settled();
    } finally {
      events.restore();
    }
    await storeService.flushSaves();
    assert
      .dom('[data-test-stack-card] [data-test-field="name"]')
      .containsText('Hassan updated', 'card live updated');
    assert.false(didSave, 'indexing updates do not auto save instances');
  });

  test('an instance live updates from indexing events for a code update', async function (assert) {
    setCardInOperatorModeState(`${testRealmURL}Person/hassan`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    let instance = (await storeService.get(
      `${testRealmURL}Person/hassan`,
    )) as CardDef;
    await testRealm.write(
      `person.gts`,
      `
      import { contains, field, Component, CardDef, } from '@cardstack/base/card-api';
      import StringField from '@cardstack/base/string';

      export class Person extends CardDef {
        @field name = contains(StringField);
        static isolated = class Isolated extends Component<typeof this> {
          <template>
            <div test-update>Hello</div>
            <@fields.firstName />
          </template>
        };
      }`.trim(),
    );
    await waitFor('[test-update]', { timeout: 5_000 });
    assert
      .dom('[test-update]')
      .containsText('Hello', 'the instance rendered with the new code');
    let newInstance = storeService.peek(
      `${testRealmURL}Person/hassan`,
    ) as CardDef;
    assert.notStrictEqual(
      instance[localId],
      newInstance[localId],
      'the updated instance is a different object than the original instance',
    );
  });

  test('an instance live updates to a new type when its adoptsFrom changes', async function (assert) {
    setCardInOperatorModeState(`${testRealmURL}Person/hassan`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    let original = storeService.peek(`${testRealmURL}Person/hassan`) as CardDef;
    assert.true(
      original instanceof PersonDef,
      'the card starts out as a Person',
    );
    assert.dom('[data-test-employee-badge]').doesNotExist();

    // Re-point the card's meta.adoptsFrom at an unrelated type — mirrors a user
    // changing the adoptsFrom of a realm index card (CardsGrid) to a custom
    // index card by editing its JSON.
    await testRealm.write(
      'Person/hassan.json',
      JSON.stringify({
        data: {
          attributes: {
            name: 'Hassan',
          },
          meta: {
            adoptsFrom: {
              module: testRRI('employee'),
              name: 'Employee',
            },
          },
        },
      } as LooseSingleCardDocument),
    );

    await waitUntil(
      () =>
        storeService.peek(`${testRealmURL}Person/hassan`) instanceof
        EmployeeDef,
      { timeout: 5_000 },
    );
    let reloaded = storeService.peek(`${testRealmURL}Person/hassan`) as CardDef;
    assert.true(
      reloaded instanceof EmployeeDef,
      'the store now holds an Employee instance for the same id',
    );

    await waitFor('[data-test-employee-badge]', { timeout: 5_000 });
    assert
      .dom('[data-test-employee-badge]')
      .containsText(
        'Employee: Hassan',
        'the card re-rendered using the new type',
      );
  });

  test('an instance rebuilds when its adoptsFrom changes to an ancestor type', async function (assert) {
    await testRealm.write(
      'Manager/m1.json',
      JSON.stringify({
        data: {
          attributes: { name: 'Hassan' },
          meta: {
            adoptsFrom: { module: testRRI('manager'), name: 'Manager' },
          },
        },
      } as LooseSingleCardDocument),
    );
    setCardInOperatorModeState(`${testRealmURL}Manager/m1`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor('[data-test-manager-badge]');
    let original = storeService.peek(`${testRealmURL}Manager/m1`) as CardDef;
    assert.true(original instanceof ManagerDef, 'the card starts as a Manager');

    // Re-point at the ancestor type. A subtype check would treat the Manager
    // instance as already compatible and keep rendering the subclass; the
    // store must rebuild it as exactly Employee.
    await testRealm.write(
      'Manager/m1.json',
      JSON.stringify({
        data: {
          attributes: { name: 'Hassan' },
          meta: {
            adoptsFrom: { module: testRRI('employee'), name: 'Employee' },
          },
        },
      } as LooseSingleCardDocument),
    );

    await waitUntil(
      () => {
        let c = storeService.peek(`${testRealmURL}Manager/m1`);
        return c instanceof EmployeeDef && !(c instanceof ManagerDef);
      },
      { timeout: 5_000 },
    );
    await waitFor('[data-test-employee-badge]', { timeout: 5_000 });
    assert
      .dom('[data-test-employee-badge]')
      .containsText('Employee: Hassan', 'rebuilt as the ancestor type');
    assert
      .dom('[data-test-manager-badge]')
      .doesNotExist('no longer rendered as the Manager subclass');
  });

  test('an instance can live update thru an error state', async function (assert) {
    setCardInOperatorModeState(`${testRealmURL}Person/hassan`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );

    await testRealm.write(
      'Person/hassan.json',
      JSON.stringify({
        data: {
          attributes: {
            name: 'Hassan',
            hasError: true,
          },
          meta: {
            adoptsFrom: {
              module: testRRI('person'),
              name: 'Person',
            },
          },
        },
      } as LooseSingleCardDocument),
    );

    // Each write reaches the stack through the realm's index event, and
    // settling covers that event's delivery and the store's re-read of the
    // card rather than racing them against a clock.
    await settled();
    assert.dom('[data-test-card-error]').exists('the card error is shown');
    assert
      .dom('[data-test-error-message]')
      .containsText('intentional error thrown');
    await click('[data-test-toggle-details]');
    assert
      .dom('[data-test-error-details]')
      .includesText('Stack trace: Error: Encountered error rendering HTML');

    await testRealm.write(
      'Person/hassan.json',
      JSON.stringify({
        data: {
          attributes: {
            name: 'Hassan',
            hasError: false,
          },
          meta: {
            adoptsFrom: {
              module: testRRI('person'),
              name: 'Person',
            },
          },
        },
      } as LooseSingleCardDocument),
    );

    await settled();
    assert.dom('[data-test-card-error]').doesNotExist('the error is dismissed');
    assert
      .dom('[data-test-stack-card] [data-test-field="name"]')
      .containsText('Hassan', 'card is still rendered');
  });

  test('a card the realm has not indexed renders from its source, with its computed fields, and takes the indexed state once indexing lands', async function (assert) {
    let url = `${testRealmURL}Person/unindexed`;
    // Writing through the adapter puts the source on the realm without
    // enqueuing an indexing pass — the state a card+json read sees between a
    // write landing and the index catching up with it.
    await testRealmAdapter.write(
      'Person/unindexed.json',
      JSON.stringify({
        data: {
          attributes: { name: 'Unindexed' },
          meta: {
            adoptsFrom: { module: testRRI('person'), name: 'Person' },
          },
        },
      } as LooseSingleCardDocument),
    );

    setCardInOperatorModeState(url);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await settleCardRender(
      assert,
      url,
      `[data-stack-card="${url}"] [data-test-field="name"]`,
    );

    assert
      .dom('[data-test-card-awaiting-index]')
      .doesNotExist(
        'no placeholder stands in for a card whose source is there',
      );
    assert
      .dom(`[data-stack-card="${url}"] [data-test-field="name"]`)
      .containsText('Unindexed', 'the card renders from its source');
    let instance = storeService.peek(url);
    assert.true(isCardInstance(instance), 'the store holds a running card');
    assert.strictEqual(
      (instance as any).boom,
      'boom',
      'its computed field evaluates in the tab',
    );

    await writePerson('Person/unindexed.json', 'Indexed Person');
    await settled();

    assert
      .dom(`[data-stack-card="${url}"] [data-test-field="name"]`)
      .containsText(
        'Indexed Person',
        'the index event brings the indexed state',
      );
    assert.strictEqual(
      storeService.peek(url),
      instance,
      'into the same instance, so nothing the user holds is swapped out',
    );
  });

  test('a full reindex re-reads a card built from its source in place', async function (assert) {
    // A realm building a brand-new index announces it with a bare `full`
    // event, which names no cards. A card built from its source is running
    // rather than held as an error, so it needs its own way to be found.
    storeService.addReference(`${testRealmURL}Person/hassan`);
    await storeService.flush();

    let url = `${testRealmURL}Person/from-source`;
    await testRealmAdapter.write(
      'Person/from-source.json',
      JSON.stringify({
        data: {
          attributes: { name: 'From Source' },
          meta: {
            adoptsFrom: { module: testRRI('person'), name: 'Person' },
          },
        },
      } as LooseSingleCardDocument),
    );

    let instance = await storeService.get(url);
    assert.true(
      isCardInstance(instance),
      'the read returns a running card rather than a placeholder',
    );
    assert.strictEqual(
      storeService.peekError(url),
      undefined,
      'and records no error for it',
    );

    let events = interceptRealmEvents();
    try {
      await writePerson('Person/from-source.json', 'From Source Indexed');
      events.deliver({
        eventName: 'index',
        indexType: 'full',
        realmURL: testRealmURL,
      });
      await settled();
    } finally {
      events.restore();
    }

    assert.strictEqual(
      storeService.peek(url),
      instance,
      'the same instance is still the one the store hands out',
    );
    assert.strictEqual(
      (instance as any).name,
      'From Source Indexed',
      'and it now holds the indexed state',
    );
  });

  // Count the loader resets a test causes. The coalesced rebuild starts with
  // one, so the count tells a rebuild from a per-card re-read even where both
  // leave the card holding the same state.
  function countLoaderResets() {
    let loaderService = getService('loader-service');
    let original = loaderService.resetLoader.bind(loaderService);
    let count = 0;
    loaderService.resetLoader = ((...args: Parameters<typeof original>) => {
      count++;
      return original(...args);
    }) as typeof original;
    return {
      get count() {
        return count;
      },
      stop() {
        loaderService.resetLoader = original;
      },
    };
  }

  // What a realm sends when a pass invalidated more than one event can list.
  function realmWideEvent(
    extra: Partial<RealmWideIncrementalIndexEventContent> = {},
  ): RealmWideIncrementalIndexEventContent {
    return {
      eventName: 'index',
      indexType: 'incremental',
      realmWide: true,
      invalidatedModules: [],
      realmURL: testRealmURL,
      ...extra,
    };
  }

  test('a realm-wide index event re-reads every card the store holds from the realm', async function (assert) {
    let url = `${testRealmURL}Person/hassan`;
    storeService.addReference(url);
    await storeService.flush();
    let instance = storeService.peek(url);
    assert.true(isCardInstance(instance), 'the card is loaded');

    let events = interceptRealmEvents();
    try {
      // The realm's own event names the card; the store is shown the
      // realm-wide one in its place.
      await writePerson('Person/hassan.json', 'Hassan Realm Wide');
      await events.nextEventFor(url);
      events.deliver({
        eventName: 'index',
        indexType: 'incremental-index-initiation',
        updatedFile: `${testRealmURL}Person/hassan.json`,
        realmURL: testRealmURL,
      });
      // Read before settling: the initiation holds the indexing waiter open
      // until a completion arrives.
      assert.true(
        getService('realm').info(testRealmURL).isIndexing,
        'the realm reads as indexing once the pass starts',
      );
      let resets = countLoaderResets();
      try {
        events.deliver(realmWideEvent());
        await settled();
      } finally {
        resets.stop();
      }
      assert.false(
        getService('realm').info(testRealmURL).isIndexing,
        'and as done once its realm-wide completion arrives',
      );
      assert.strictEqual(
        resets.count,
        0,
        'an event naming no changed module re-reads cards rather than rebuilding',
      );
    } finally {
      events.restore();
    }

    assert.strictEqual(
      storeService.peek(url),
      instance,
      'the same instance is still the one the store hands out',
    );
    assert.strictEqual(
      (instance as any).name,
      'Hassan Realm Wide',
      'and it holds the indexed state',
    );
  });

  test("a realm-wide index event leaves a writer's own verbatim cards alone", async function (assert) {
    let url = `${testRealmURL}Person/hassan`;
    storeService.addReference(url);
    await storeService.flush();
    let instance = storeService.peek(url);
    let clientRequestId = 'instance:realm-wide-own-write';
    getService('card-service').clientRequestIds.add(clientRequestId);
    let reads = countCardReads('Person/hassan');
    let events = interceptRealmEvents();
    try {
      await writePerson('Person/hassan.json', 'Hassan Elsewhere');
      await events.nextEventFor(url);
      events.deliver(
        realmWideEvent({ clientRequestId, clientAuthored: [url] }),
      );
      await settled();
      assert.strictEqual(
        reads.count,
        0,
        'a card the writer sent verbatim is not re-read',
      );

      events.deliver(realmWideEvent({ clientRequestId, clientAuthored: [] }));
      await settled();
      assert.strictEqual(
        reads.count,
        1,
        'an emptied authorship list re-reads it',
      );
    } finally {
      events.restore();
      reads.stop();
    }
    assert.strictEqual(
      (instance as any).name,
      'Hassan Elsewhere',
      'the re-read brought the indexed state',
    );
  });

  test('a realm-wide index event that cannot name its modules rebuilds a tab that loaded code from the realm', async function (assert) {
    let url = `${testRealmURL}Person/hassan`;
    storeService.addReference(url);
    await storeService.flush();
    let events = interceptRealmEvents();
    try {
      await writePerson('Person/hassan.json', 'Hassan Rebuilt');
      await events.nextEventFor(url);
      let resets = countLoaderResets();
      try {
        events.deliver(realmWideEvent({ invalidatedModules: undefined }));
        await settled();
      } finally {
        resets.stop();
      }
      assert.ok(
        resets.count > 0,
        'the tab rebuilds, since a module it loaded from the realm may have changed',
      );
    } finally {
      events.restore();
    }
    let current = storeService.peek(url);
    assert.true(isCardInstance(current), 'the card is held after the rebuild');
    assert.strictEqual(
      (current as any).name,
      'Hassan Rebuilt',
      'and it holds the indexed state',
    );
  });

  test('a read that reports the index state answers awaiting-index without changing what other reads of the card get', async function (assert) {
    async function writeUnindexed(path: string, name: string) {
      await testRealmAdapter.write(
        path,
        JSON.stringify({
          data: {
            attributes: { name },
            meta: {
              adoptsFrom: { module: testRRI('person'), name: 'Person' },
            },
          },
        } as LooseSingleCardDocument),
      );
    }

    // Read for the index state first, then as the user opening the card.
    let readFirst = `${testRealmURL}Person/report-first`;
    await writeUnindexed('Person/report-first.json', 'Report First');
    let reported = await storeService.getWithoutCache(readFirst);
    assert.true(
      (reported as CardErrorJSONAPI).awaitingIndex,
      'the index-state read reports the card as awaiting index',
    );
    assert.strictEqual(
      storeService.peekError(readFirst),
      undefined,
      'and records nothing in the store',
    );
    assert.true(
      isCardInstance(await storeService.get(readFirst)),
      'so opening the card afterwards still builds it from its source',
    );

    // Opened first, then read for the index state.
    let openedFirst = `${testRealmURL}Person/opened-first`;
    await writeUnindexed('Person/opened-first.json', 'Opened First');
    let opened = await storeService.get(openedFirst);
    assert.true(isCardInstance(opened), 'the opened card is running');
    reported = await storeService.getWithoutCache(openedFirst);
    assert.true(
      (reported as CardErrorJSONAPI).awaitingIndex,
      'the index-state read is not handed the card built from source',
    );
    assert.strictEqual(
      storeService.peek(openedFirst),
      opened,
      'and the running card stays in place',
    );

    // Both at once: neither read is handed the other's answer.
    let concurrent = `${testRealmURL}Person/concurrent`;
    await writeUnindexed('Person/concurrent.json', 'Concurrent');
    let [got, reportedConcurrently] = await Promise.all([
      storeService.get(concurrent),
      storeService.getWithoutCache(concurrent),
    ]);
    assert.true(isCardInstance(got), 'the plain read gets the card');
    assert.true(
      (reportedConcurrently as CardErrorJSONAPI).awaitingIndex,
      'the index-state read gets the awaiting-index answer',
    );
  });

  test('a read that reports the index state is not handed a card still being built from its source', async function (assert) {
    let url = `${testRealmURL}Person/half-built`;
    await testRealmAdapter.write(
      'Person/half-built.json',
      JSON.stringify({
        data: {
          attributes: { name: 'Half Built' },
          meta: {
            adoptsFrom: { module: testRRI('person'), name: 'Person' },
          },
        },
      } as LooseSingleCardDocument),
    );

    // Hold the build of the card from its source once deserialization has
    // put the instance in the identity map, before the read that is building
    // it gets to finish.
    let reachedBuilt = new Deferred<void>();
    let releaseBuilt = new Deferred<void>();
    let service = storeService as any;
    let createFromSerialized = service.createFromSerialized.bind(service);
    service.createFromSerialized = async (resource: any, ...rest: any[]) => {
      let instance = await createFromSerialized(resource, ...rest);
      if (String(resource?.id ?? '').includes('Person/half-built')) {
        reachedBuilt.fulfill();
        await releaseBuilt.promise;
      }
      return instance;
    };

    let reported: CardDef | CardErrorJSONAPI | undefined;
    let opening: Promise<CardDef | CardErrorJSONAPI> | undefined;
    try {
      opening = storeService.get(url);
      await reachedBuilt.promise;
      assert.true(
        isCardInstance(storeService.peek(url)),
        'the card being built is already in the identity map',
      );
      reported = await storeService.getWithoutCache(url);
    } finally {
      releaseBuilt.fulfill();
      delete service.createFromSerialized;
    }

    assert.true(
      (reported as CardErrorJSONAPI)?.awaitingIndex,
      'the index-state read gets the awaiting-index answer, not the card being built',
    );
    assert.true(
      isCardInstance(await opening),
      'and the read that was building the card still gets it',
    );
  });

  test('an index event that lands while a card is being built from its source re-reads it once it is built', async function (assert) {
    storeService.addReference(`${testRealmURL}Person/hassan`);
    await storeService.flush();

    let url = `${testRealmURL}Person/source-racing`;
    await testRealmAdapter.write(
      'Person/source-racing.json',
      JSON.stringify({
        data: {
          attributes: { name: 'Source Racing' },
          meta: {
            adoptsFrom: { module: testRRI('person'), name: 'Person' },
          },
        },
      } as LooseSingleCardDocument),
    );

    // Hold the source read after it has the document but before the store
    // builds from it, so the write below lands after the source was read and
    // its event arrives while the read is still in flight.
    let reachedSource = new Deferred<void>();
    let releaseSource = new Deferred<void>();
    let loadCardDocument = cardStore.loadCardDocument.bind(cardStore);
    (cardStore as any).loadCardDocument = async (
      sourceURL: string,
      opts?: any,
    ) => {
      let doc = await loadCardDocument(sourceURL, opts);
      if (sourceURL.includes('Person/source-racing')) {
        reachedSource.fulfill();
        await releaseSource.promise;
      }
      return doc;
    };
    let events = interceptRealmEvents();

    try {
      let reading = storeService.get(url);
      await reachedSource.promise;

      await writePerson('Person/source-racing.json', 'Source Racing Person');
      events.deliver({
        eventName: 'index',
        indexType: 'incremental',
        invalidations: [url],
        realmURL: testRealmURL,
      });

      releaseSource.fulfill();
      await reading;
      await settled();
    } finally {
      releaseSource.fulfill();
      delete (cardStore as any).loadCardDocument;
      events.restore();
    }

    assert.strictEqual(
      (storeService.peek(url) as any)?.name,
      'Source Racing Person',
      'the store re-reads the card rather than keeping the source it read before the write',
    );
  });

  test('a card the realm has not indexed and whose source cannot be read shows as being prepared, then renders once indexing lands', async function (assert) {
    withholdSource('Person/pending');
    // Writing through the adapter puts the source on the realm without
    // enqueuing an indexing pass — the state a card+json read sees between a
    // write landing and the index catching up with it.
    await testRealmAdapter.write(
      'Person/pending.json',
      JSON.stringify({
        data: {
          attributes: { name: 'Pending' },
          meta: {
            adoptsFrom: { module: testRRI('person'), name: 'Person' },
          },
        },
      } as LooseSingleCardDocument),
    );

    setCardInOperatorModeState(`${testRealmURL}Person/pending`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );

    await waitFor('[data-test-card-awaiting-index]');
    assert
      .dom('[data-test-card-awaiting-index]')
      .containsText(
        'Preparing this card',
        'the card reads as on its way rather than missing',
      );
    assert
      .dom('[data-test-card-error]')
      .doesNotExist('no card error is reported');

    // The realm indexes the file and broadcasts the invalidation, which is
    // what the placeholder is waiting on. The event reaches the store through
    // the mock homeserver's dispatch and the matrix service's timeline drain,
    // and the store re-reads the card; each of those holds `settled()`, so
    // settling covers the whole chain rather than racing it against a clock.
    await testRealm.write(
      'Person/pending.json',
      JSON.stringify({
        data: {
          attributes: { name: 'Pending Person' },
          meta: {
            adoptsFrom: { module: testRRI('person'), name: 'Person' },
          },
        },
      } as LooseSingleCardDocument),
    );
    await settled();

    let id = `${testRealmURL}Person/pending`;
    if (document.querySelector('[data-test-card-awaiting-index]')) {
      // Tells apart an index event that never reached this tab, a store that
      // never re-read the card, and a card that re-read but never re-rendered.
      let realmEvents = mockMatrixUtils
        .getRoomIds()
        .flatMap((roomId) => mockMatrixUtils.getRoomEvents(roomId))
        .filter((event) => event.type === APP_BOXEL_REALM_EVENT_TYPE)
        .sort((a, b) => a.origin_server_ts - b.origin_server_ts)
        .slice(-5)
        .map((event) => event.content);
      console.warn(
        '[awaiting-index-placeholder flake-probe] placeholder still shown after settled(). ' +
          `store error=${JSON.stringify(storeService.peekError(id) ?? null)}; ` +
          `store holds instance=${isCardInstance(storeService.peek(id))}; ` +
          `last realm events in mock homeserver=${JSON.stringify(realmEvents)}.`,
      );
    }
    assert
      .dom('[data-test-card-awaiting-index]')
      .doesNotExist('the placeholder is gone once the card is indexed');
    assert
      .dom(
        `[data-stack-card="${testRealmURL}Person/pending"] [data-test-field="name"]`,
      )
      .containsText(
        'Pending Person',
        'the real card takes over once it is indexed',
      );
  });

  test('an index event that lands while the first read is in flight still resolves the placeholder', async function (assert) {
    withholdSource('Person/racing');
    // The store subscribes to a realm's index events when something first
    // references a card in it, so give it the same footing the app has by the
    // time it reads a brand-new card.
    storeService.addReference(`${testRealmURL}Person/hassan`);
    await storeService.flush();

    // On the realm's file system, never seen by the index: the read below
    // comes back as the awaiting-index 404.
    await testRealmAdapter.write(
      'Person/racing.json',
      JSON.stringify({
        data: {
          attributes: { name: 'Racing' },
          meta: {
            adoptsFrom: { module: testRRI('person'), name: 'Person' },
          },
        },
      } as LooseSingleCardDocument),
    );

    // Hold that 404 open after the realm has produced it but before the store
    // records it, so the invalidation below arrives in the gap. Without the
    // in-flight check the store finds nothing to reload, drops the event, and
    // then installs a placeholder that no later event ever clears.
    let cardService = getService('card-service') as any;
    let originalFetchJSON = cardService.fetchJSON.bind(cardService);
    let reached404 = new Deferred<void>();
    let release404 = new Deferred<void>();
    cardService.fetchJSON = async (url: string | URL, args?: any) => {
      if (!String(url).includes('Person/racing')) {
        return originalFetchJSON(url, args);
      }
      try {
        return await originalFetchJSON(url, args);
      } catch (err) {
        reached404.fulfill();
        await release404.promise;
        throw err;
      }
    };

    // Deliver exactly one index event, inside the window. The realm broadcasts
    // its own when it indexes the file below, and matrix hands that over some
    // time later — after the read has settled, where the ordinary error-reload
    // path would pick it up and the window would never be exercised.
    let messageService = getService('message-service');
    let deliverRealmEvents =
      messageService.relayRealmEvent.bind(messageService);
    messageService.relayRealmEvent = () => {};

    try {
      let reading = storeService.get(`${testRealmURL}Person/racing`);
      await reached404.promise;

      await testRealm.write(
        'Person/racing.json',
        JSON.stringify({
          data: {
            attributes: { name: 'Racing Person' },
            meta: {
              adoptsFrom: { module: testRRI('person'), name: 'Person' },
            },
          },
        } as LooseSingleCardDocument),
      );
      deliverRealmEvents({
        eventName: 'index',
        indexType: 'incremental',
        invalidations: [`${testRealmURL}Person/racing`],
        realmURL: testRealmURL,
      });

      release404.fulfill();
      await reading;
      await settled();
    } finally {
      // Released here too: if the read never reaches the 404, or the write
      // throws, the intercepted fetch would otherwise never return and the
      // test would hang to the qunit timeout instead of failing with a reason.
      release404.fulfill();
      delete cardService.fetchJSON;
      messageService.relayRealmEvent = deliverRealmEvents;
    }

    let instance = storeService.peek(`${testRealmURL}Person/racing`);
    assert.true(
      isCardInstance(instance),
      'the store holds the card rather than the stale placeholder',
    );
    assert.strictEqual(
      (instance as any).name,
      'Racing Person',
      'and it is the indexed state',
    );
  });

  test('a full reindex resolves a placeholder even though it names no cards', async function (assert) {
    withholdSource('Person/swept');
    // A realm reindexing at startup announces itself with a bare `full` event
    // and no per-card invalidations, so this is the only word the store gets
    // that the awaited row now exists.
    storeService.addReference(`${testRealmURL}Person/hassan`);
    await storeService.flush();

    await testRealmAdapter.write(
      'Person/swept.json',
      JSON.stringify({
        data: {
          attributes: { name: 'Swept' },
          meta: {
            adoptsFrom: { module: testRRI('person'), name: 'Person' },
          },
        },
      } as LooseSingleCardDocument),
    );

    let placeholder = await storeService.get(`${testRealmURL}Person/swept`);
    assert.true(
      (placeholder as CardErrorJSONAPI).awaitingIndex,
      'the read leaves an awaiting-index placeholder',
    );

    // Withhold the realm's own broadcasts so the only event the store sees is
    // the bare full one handed over below.
    let messageService = getService('message-service');
    let deliverRealmEvents =
      messageService.relayRealmEvent.bind(messageService);
    messageService.relayRealmEvent = () => {};
    try {
      await testRealm.write(
        'Person/swept.json',
        JSON.stringify({
          data: {
            attributes: { name: 'Swept Person' },
            meta: {
              adoptsFrom: { module: testRRI('person'), name: 'Person' },
            },
          },
        } as LooseSingleCardDocument),
      );
      deliverRealmEvents({
        eventName: 'index',
        indexType: 'full',
        realmURL: testRealmURL,
      });
      await settled();
    } finally {
      messageService.relayRealmEvent = deliverRealmEvents;
    }

    let instance = storeService.peek(`${testRealmURL}Person/swept`);
    assert.true(
      isCardInstance(instance),
      'the sweep replaced the placeholder with the card',
    );
    assert.strictEqual(
      (instance as any).name,
      'Swept Person',
      'and it is the indexed state',
    );
  });

  test('a reload that 404s while the row is being rebuilt keeps the card instead of deleting it', async function (assert) {
    let url = `${testRealmURL}Person/rebuilt`;
    await testRealm.write(
      'Person/rebuilt.json',
      JSON.stringify({
        data: {
          attributes: { name: 'Rebuilt' },
          meta: {
            adoptsFrom: { module: testRRI('person'), name: 'Person' },
          },
        },
      } as LooseSingleCardDocument),
    );
    storeService.addReference(url);
    await storeService.flush();
    assert.true(
      isCardInstance(storeService.peek(url)),
      'the card starts out loaded',
    );

    // Take the row away and put the file back, without the store hearing
    // either step — the state a reload meets when the index no longer has a
    // row but the realm still holds the source.
    let messageService = getService('message-service');
    let deliverRealmEvents =
      messageService.relayRealmEvent.bind(messageService);
    messageService.relayRealmEvent = () => {};
    try {
      await testRealm.delete('Person/rebuilt.json');
      await testRealmAdapter.write(
        'Person/rebuilt.json',
        JSON.stringify({
          data: {
            attributes: { name: 'Rebuilt' },
            meta: {
              adoptsFrom: { module: testRRI('person'), name: 'Person' },
            },
          },
        } as LooseSingleCardDocument),
      );
      deliverRealmEvents({
        eventName: 'index',
        indexType: 'incremental',
        invalidations: [url],
        realmURL: testRealmURL,
      });
      await settled();
    } finally {
      messageService.relayRealmEvent = deliverRealmEvents;
    }

    assert.true(
      isCardInstance(storeService.peek(url)),
      'the card is still in the store — nothing was deleted',
    );
    assert.strictEqual(
      storeService.peekError(url),
      undefined,
      'and it is left alone rather than covered by a placeholder',
    );
  });

  test('a card already running in the store is never displaced by the awaiting-index placeholder', async function (assert) {
    // A card created in this tab is live under its local id and editable long
    // before the realm has indexed it. The realm reporting that it has not
    // caught up says nothing about that instance, and must not put a
    // placeholder in front of it or detach its autosave.
    let instance = (await storeService.add(
      new PersonDef({ name: 'Brand New' }),
    )) as CardDef;
    let url = instance.id!;
    assert.ok(url, 'the new card was assigned a remote id');

    let messageService = getService('message-service');
    let deliverRealmEvents =
      messageService.relayRealmEvent.bind(messageService);
    messageService.relayRealmEvent = () => {};
    let cardService = getService('card-service') as any;
    let originalFetchJSON = cardService.fetchJSON.bind(cardService);
    // The realm has the file but no row for it yet, so a read of this card
    // comes back as the awaiting-index 404 while the instance stays live.
    cardService.fetchJSON = async (fetchUrl: string | URL, args?: any) => {
      if (String(fetchUrl).includes(url)) {
        let err = new Error('awaiting index') as any;
        err.status = 404;
        err.responseText = JSON.stringify({
          errors: [
            {
              id: url,
              status: 404,
              title: 'Not Found',
              message: `${url} has not finished indexing`,
              isCardError: true,
              awaitingIndex: true,
              additionalErrors: null,
            },
          ],
        });
        throw err;
      }
      return originalFetchJSON(fetchUrl, args);
    };

    try {
      deliverRealmEvents({
        eventName: 'index',
        indexType: 'incremental',
        invalidations: [url],
        realmURL: testRealmURL,
      });
      await settled();
    } finally {
      delete cardService.fetchJSON;
      messageService.relayRealmEvent = deliverRealmEvents;
    }

    assert.strictEqual(
      storeService.peek(url),
      instance,
      'the running instance is still the one the store hands out',
    );
    assert.strictEqual(
      storeService.peekError(url),
      undefined,
      'no placeholder stands in front of it',
    );
    assert.ok(
      storeService.getSaveState(url),
      'and it is still autosaving, so the user can keep editing',
    );
  });

  // The realm turns a card+json read away while the card's type definition is
  // still being rendered: a 503 carrying `Retry-After`, with an error that
  // says nothing about the card. This stands in for that answer to the first
  // `times` reads of `path`, and lets every other request through to the
  // realm.
  function turnAwayCardReads(path: string, times: number) {
    let routePath = `${new URL(testRealmURL).pathname}${path}`;
    let turnedAway = 0;
    registerRealmServerRoute({
      path: routePath,
      handler: async (req) => {
        if (
          req.method !== 'GET' ||
          !req.headers.get('Accept')?.includes(SupportedMimeType.CardJson) ||
          turnedAway >= times
        ) {
          return null;
        }
        turnedAway++;
        return new Response(
          JSON.stringify({
            errors: [
              {
                id: req.url,
                status: 503,
                title: 'Definition not ready',
                message: `the definition of {"module":"${testRealmURL}person","name":"Person"} is still being rendered after 20000 ms; retry shortly`,
                isCardError: true,
                additionalErrors: null,
                meta: { retryAfterSeconds: 0 },
              },
            ],
          }),
          {
            status: 503,
            headers: { 'content-type': 'application/json', 'Retry-After': '0' },
          },
        );
      },
    });
    return {
      get turnedAway() {
        return turnedAway;
      },
      restore() {
        unregisterRealmServerRoute(routePath);
      },
    };
  }

  test('a card read the realm turns away for now is sent again after the interval it names', async function (assert) {
    await writePerson('Person/turned-away.json', 'Turned Away');
    let url = `${testRealmURL}Person/turned-away`;
    let realm = turnAwayCardReads('Person/turned-away', 2);
    let card: CardDef | CardErrorJSONAPI;
    try {
      card = await storeService.get(url);
    } finally {
      realm.restore();
    }
    assert.strictEqual(realm.turnedAway, 2, 'the realm turned two reads away');
    assert.true(isCardInstance(card), 'and the read after them got the card');
    assert.strictEqual(
      storeService.peekError(url),
      undefined,
      'with no error recorded for it',
    );
  });

  test('a card read the realm keeps turning away surfaces its refusal after a bounded number of tries', async function (assert) {
    await writePerson('Person/still-rendering.json', 'Still Rendering');
    let url = `${testRealmURL}Person/still-rendering`;
    let realm = turnAwayCardReads('Person/still-rendering', Infinity);
    let refusal: any;
    try {
      await getService('card-service').fetchJSON(url);
    } catch (err) {
      refusal = err;
    } finally {
      realm.restore();
    }
    assert.strictEqual(
      realm.turnedAway,
      4,
      'the read was sent four times: once, and three retries',
    );
    assert.strictEqual(refusal?.status, 503, 'the refusal is the 503 it was');
    assert.strictEqual(
      refusal?.responseHeaders?.get('Retry-After'),
      '0',
      'with the interval the realm named',
    );
  });

  test('a card the realm keeps turning away is built from its source', async function (assert) {
    await writePerson('Person/built-while-rendering.json', 'From Source');
    let url = `${testRealmURL}Person/built-while-rendering`;
    let realm = turnAwayCardReads('Person/built-while-rendering', Infinity);
    let card: CardDef | CardErrorJSONAPI;
    try {
      card = await storeService.get(url);
    } finally {
      realm.restore();
    }
    assert.strictEqual(
      realm.turnedAway,
      4,
      'the card+json read was turned away on every try',
    );
    assert.true(isCardInstance(card), 'the card is served');
    assert.strictEqual(
      (card as CardDef & { name?: string }).name,
      'From Source',
      'built from its stored source',
    );
    assert.strictEqual(
      storeService.peekError(url),
      undefined,
      'with no error recorded for it',
    );
  });

  test('a cache-bypassing read the realm turns away records nothing over a card built from its source', async function (assert) {
    await writePerson('Person/bypass-turned-away.json', 'Bypassed');
    let url = `${testRealmURL}Person/bypass-turned-away`;
    let realm = turnAwayCardReads('Person/bypass-turned-away', Infinity);
    let card: CardDef | CardErrorJSONAPI;
    let bypassing: CardDef | CardErrorJSONAPI;
    try {
      card = await storeService.get(url);
      bypassing = await storeService.getWithoutCache(url);
    } finally {
      realm.restore();
    }
    assert.true(isCardInstance(card), 'the card was built from its source');
    assert.false(
      isCardInstance(bypassing),
      "the cache-bypassing read gets the realm's answer",
    );
    assert.strictEqual(
      (bypassing as CardErrorJSONAPI).status,
      503,
      'which is the refusal',
    );
    assert.strictEqual(
      storeService.peekError(url),
      undefined,
      'no error card stands in front of the running card',
    );
    assert.strictEqual(
      storeService.peek(url),
      card,
      'which is still the one the store hands out',
    );
  });

  test('a read in a render tab is not sent again when the realm turns it away', async function (assert) {
    await writePerson('Person/render-tab-read.json', 'Render Tab');
    let url = `${testRealmURL}Person/render-tab-read`;
    let realm = turnAwayCardReads('Person/render-tab-read', Infinity);
    let renderContext = globalThis as unknown as {
      __boxelRenderContext?: boolean;
    };
    let hadRenderContext = '__boxelRenderContext' in renderContext;
    let previousRenderContext = renderContext.__boxelRenderContext;
    renderContext.__boxelRenderContext = true;
    let refusal: any;
    try {
      await getService('card-service').fetchJSON(url);
    } catch (err) {
      refusal = err;
    } finally {
      if (hadRenderContext) {
        renderContext.__boxelRenderContext = previousRenderContext;
      } else {
        delete renderContext.__boxelRenderContext;
      }
      realm.restore();
    }
    assert.strictEqual(realm.turnedAway, 1, 'the read was sent once');
    assert.strictEqual(refusal?.status, 503, 'and the refusal reached it');
  });

  test('a running card stays in place when the realm turns its reload away for now', async function (assert) {
    await writePerson('Person/reload-turned-away.json', 'Running');
    let url = `${testRealmURL}Person/reload-turned-away`;
    storeService.addReference(url);
    await storeService.flush();
    let instance = storeService.peek(url);
    assert.true(isCardInstance(instance), 'the card is running');

    let messageService = getService('message-service');
    let deliverRealmEvents =
      messageService.relayRealmEvent.bind(messageService);
    messageService.relayRealmEvent = () => {};
    let realm = turnAwayCardReads('Person/reload-turned-away', Infinity);
    try {
      deliverRealmEvents({
        eventName: 'index',
        indexType: 'incremental',
        invalidations: [url],
        realmURL: testRealmURL,
      });
      await settled();
    } finally {
      realm.restore();
      messageService.relayRealmEvent = deliverRealmEvents;
    }

    assert.true(
      realm.turnedAway >= 4,
      `the reload was turned away on every try (${realm.turnedAway})`,
    );
    assert.strictEqual(
      storeService.peek(url),
      instance,
      'the running instance is still the one the store hands out',
    );
    assert.strictEqual(
      storeService.peekError(url),
      undefined,
      'no error card stands in front of it',
    );
  });

  test('a running card is read again after the interval the realm named, once its reload is turned away', async function (assert) {
    await writePerson('Person/reread-after-turn-away.json', 'Before');
    let url = `${testRealmURL}Person/reread-after-turn-away`;
    storeService.addReference(url);
    await storeService.flush();
    let instance = storeService.peek(url) as CardDef & { name?: string };
    assert.true(isCardInstance(instance), 'the card is running');

    // The realm's own broadcasts are held back, so the event below is the
    // only one the store sees for the write.
    let events = interceptRealmEvents();
    let realm: ReturnType<typeof turnAwayCardReads> | undefined;
    try {
      await writePerson('Person/reread-after-turn-away.json', 'After');
      // Every try of the reload the event starts is turned away, and the read
      // after them is answered.
      realm = turnAwayCardReads('Person/reread-after-turn-away', 4);
      events.deliver({
        eventName: 'index',
        indexType: 'incremental',
        invalidations: [url],
        realmURL: testRealmURL,
      });
      await waitUntil(() => instance.name === 'After', {
        timeout: 10_000,
        timeoutMessage: `the running card never took the state the event announced (turned away ${realm?.turnedAway} times)`,
      });
      await settled();
    } finally {
      realm?.restore();
      events.restore();
    }

    assert.strictEqual(
      realm!.turnedAway,
      4,
      'the reload was turned away on each of its tries',
    );
    assert.strictEqual(
      storeService.peek(url),
      instance,
      'the running instance took the new state in place',
    );
    assert.strictEqual(
      storeService.peekError(url),
      undefined,
      'with no error recorded for it',
    );
  });

  test('a full reindex resolves a placeholder whose read was still in flight when it landed', async function (assert) {
    withholdSource('Person/swept-inflight');
    // The sweep a bare `full` event triggers can only find placeholders the
    // store has already recorded. A read still in flight has recorded nothing
    // yet, and the placeholder it goes on to install is stale the moment it
    // lands — this pass is what it would be waiting for.
    storeService.addReference(`${testRealmURL}Person/hassan`);
    await storeService.flush();

    await testRealmAdapter.write(
      'Person/swept-inflight.json',
      JSON.stringify({
        data: {
          attributes: { name: 'Swept In Flight' },
          meta: {
            adoptsFrom: { module: testRRI('person'), name: 'Person' },
          },
        },
      } as LooseSingleCardDocument),
    );

    let url = `${testRealmURL}Person/swept-inflight`;
    let cardService = getService('card-service') as any;
    let originalFetchJSON = cardService.fetchJSON.bind(cardService);
    let reached404 = new Deferred<void>();
    let release404 = new Deferred<void>();
    cardService.fetchJSON = async (fetchUrl: string | URL, args?: any) => {
      if (!String(fetchUrl).includes('Person/swept-inflight')) {
        return originalFetchJSON(fetchUrl, args);
      }
      try {
        return await originalFetchJSON(fetchUrl, args);
      } catch (err) {
        reached404.fulfill();
        await release404.promise;
        throw err;
      }
    };

    let messageService = getService('message-service');
    let deliverRealmEvents =
      messageService.relayRealmEvent.bind(messageService);
    messageService.relayRealmEvent = () => {};

    try {
      let reading = storeService.get(url);
      await reached404.promise;

      // Indexing lands while the read is parked, and announces itself the way
      // a from-scratch pass at realm startup does: a bare `full` event naming
      // no cards at all.
      await testRealm.write(
        'Person/swept-inflight.json',
        JSON.stringify({
          data: {
            attributes: { name: 'Swept In Flight Person' },
            meta: {
              adoptsFrom: { module: testRRI('person'), name: 'Person' },
            },
          },
        } as LooseSingleCardDocument),
      );
      deliverRealmEvents({
        eventName: 'index',
        indexType: 'full',
        realmURL: testRealmURL,
      });

      release404.fulfill();
      await reading;
      await settled();
    } finally {
      release404.fulfill();
      delete cardService.fetchJSON;
      messageService.relayRealmEvent = deliverRealmEvents;
    }

    let instance = storeService.peek(url);
    assert.true(
      isCardInstance(instance),
      'the card takes over rather than the placeholder being stranded',
    );
    assert.strictEqual(
      (instance as any).name,
      'Swept In Flight Person',
      'and it is the indexed state',
    );
  });

  test('a duplicate incremental event does not reload a card the store already holds at that generation', async function (assert) {
    let url = `${testRealmURL}Person/echoed`;
    let events = interceptRealmEvents();
    let reads: ReturnType<typeof countCardReads> | undefined;
    try {
      await writePerson('Person/echoed.json', 'Echoed');
      await events.nextEventFor(url);
      storeService.addReference(url);
      await storeService.flush();

      // A second write, whose event the store does not get to hear until this
      // test hands it over — so what is replayed below is the realm's own
      // event, naming a generation a pass really reached and a card it really
      // wrote.
      await writePerson('Person/echoed.json', 'Echoed Again');
      let event = await events.nextEventFor(url);
      assert.strictEqual(
        typeof event.generation,
        'number',
        'the realm reported the generation its pass committed',
      );

      // Delivered without `versions` throughout, so the generation rule is the
      // only one that can answer. A card the store loaded from a read carries
      // the version its document was assembled from, so an event naming that
      // same version suppresses a reload on its own — correctly, and covered by
      // its own test. Leaving `versions` here would let either rule account for
      // the counts below, and the claim this test makes is about the
      // generation.
      let { versions: _versions, ...onGeneration } = event;
      reads = countCardReads('Person/echoed');
      events.deliver(onGeneration as RealmEventContent);
      await settled();
      assert.strictEqual(reads.count, 1, 'the event is acted on once');
      assert.strictEqual(
        (storeService.peek(url) as any).name,
        'Echoed Again',
        'and the store holds what the pass wrote',
      );

      events.deliver(onGeneration as RealmEventContent);
      await settled();
      assert.strictEqual(
        reads.count,
        1,
        'the same event delivered a second time is a no-op',
      );

      // The control, and the reason the count above is about the generation:
      // the same event with nothing but its generation removed. With no
      // generation there is no floor to compare against, which is what a realm
      // too old to report one gives every client.
      let { generation: _generation, ...withoutGeneration } = onGeneration;
      events.deliver(withoutGeneration as RealmEventContent);
      await settled();
      assert.strictEqual(
        reads.count,
        2,
        'while an otherwise identical event carrying no generation does reload',
      );
    } finally {
      reads?.stop();
      events.restore();
    }
  });

  test('a card a search delivered is not read again for an event at the generation the search read', async function (assert) {
    let url = `${testRealmURL}Person/found`;
    let events = interceptRealmEvents();
    let reads: ReturnType<typeof countCardReads> | undefined;
    try {
      // The store hears nothing of the write: the card reaches it through
      // the search alone.
      await writePerson('Person/found.json', 'Found By Search');
      let event = await events.nextEventFor(url);
      let results = await storeService.search(
        {
          filter: {
            on: { module: testRRI('person'), name: 'Person' },
            eq: { name: 'Found By Search' },
          },
        },
        [testRealmURL],
      );
      assert.strictEqual(results.length, 1, 'the search found the card');
      assert.true(
        isCardInstance(storeService.peek(url)),
        'and the store holds an instance made from its result',
      );

      // Without `versions`, so the generation is what answers.
      let { versions: _versions, ...onGeneration } = event;
      reads = countCardReads('Person/found');
      events.deliver(onGeneration as RealmEventContent);
      await settled();
      assert.strictEqual(
        reads.count,
        0,
        'the event that announced the row the search read does not read the card again',
      );
    } finally {
      reads?.stop();
      events.restore();
    }
  });

  test('a card a live search holds is brought up to date from its answer, without a read of its own', async function (assert) {
    let url = `${testRealmURL}Person/searched`;
    let events = interceptRealmEvents();
    let reads: ReturnType<typeof countCardReads> | undefined;
    let owner = {};
    try {
      await writePerson('Person/searched.json', 'Searched');
      await events.nextEventFor(url);
      events.restore();
      let search = storeService.getSearchResource(
        owner,
        () => ({
          filter: {
            type: { module: testRRI('person'), name: 'Person' },
          },
        }),
        () => [testRealmURL],
        { isLive: true },
      );
      await waitUntil(() => search.instances.some((card) => card.id === url), {
        timeout: 10_000,
      });
      let instance = search.instances.find((card) => card.id === url) as
        | (CardDef & { name: string })
        | undefined;
      assert.strictEqual(instance?.name, 'Searched');

      // The realm moves the card on, keeping it in the search's results.
      reads = countCardReads('Person/searched');
      let before = storeService.peek(url);
      await testRealm.write(
        'Person/searched.json',
        JSON.stringify({
          data: {
            attributes: { name: 'Moved On' },
            meta: {
              adoptsFrom: { module: testRRI('person'), name: 'Person' },
            },
          },
        } as LooseSingleCardDocument),
      );
      await waitUntil(() => instance?.name === 'Moved On', {
        timeout: 10_000,
      });
      await settled();
      assert.strictEqual(
        instance?.name,
        'Moved On',
        'the instance has the new value',
      );
      assert.strictEqual(
        reads.count,
        0,
        'the event for it does not read the card on its own',
      );
      assert.strictEqual(
        storeService.peek(url),
        before,
        'the store keeps the instance the search holds',
      );
    } finally {
      reads?.stop();
      events.restore();
      destroy(owner);
    }
  });

  test("a live search's answer read before the tab's next save does not take back what that save wrote", async function (assert) {
    let url = `${testRealmURL}Person/typing`;
    let owner = {};
    let realmEvents: ReturnType<typeof interceptRealmEvents> | undefined;
    let restoreFetch: (() => void) | undefined;
    let releaseSearch!: () => void;
    let searchHeld = new Promise<void>((resolve) => (releaseSearch = resolve));
    try {
      let events = interceptRealmEvents();
      await writePerson('Person/typing.json', 'Bad');
      let written = await events.nextEventFor(url);
      events.restore();
      let search = storeService.getSearchResource(
        owner,
        () => ({
          filter: {
            type: { module: testRRI('person'), name: 'Person' },
          },
        }),
        () => [testRealmURL],
        { isLive: true },
      );
      await waitUntil(() => search.instances.some((card) => card.id === url), {
        timeout: 10_000,
      });
      let instance = search.instances.find((card) => card.id === url) as
        | (CardDef & { name: string })
        | undefined;
      assert.strictEqual(instance?.name, 'Bad');
      await settled();

      // An event naming the card: the live search runs again for it, and
      // the realm answers it with the card as it is now. The answer then
      // waits while the user types and the save of that is acknowledged.
      let searchRead = false;
      let generation = 1_000_000;
      let network = getService('network');
      let originalFetch = network.fetch;
      Object.defineProperty(network, 'fetch', {
        configurable: true,
        get() {
          return async (input: RequestInfo | URL, init?: RequestInit) => {
            let fetchUrl = input instanceof Request ? input.url : String(input);
            if (!fetchUrl.includes('_federated-search') || searchRead) {
              return await originalFetch(input, init);
            }
            searchRead = true;
            let response = await originalFetch(input, init);
            let json = await response.json();
            for (let entry of json.data ?? []) {
              entry.meta = { ...entry.meta, generation };
            }
            await searchHeld;
            return new Response(JSON.stringify(json), {
              status: response.status,
              headers: response.headers,
            });
          };
        },
      });
      restoreFetch = () => delete (network as any).fetch;
      realmEvents = interceptRealmEvents();
      realmEvents.deliver({
        ...written,
        clientRequestId: null,
        generation,
      });
      await waitUntil(() => searchRead, { timeout: 5_000 });
      instance!.name = 'Badg';
      await storeService.flushSaves();
      releaseSearch();
      await settled();
      assert.strictEqual(
        instance?.name,
        'Badg',
        'the card keeps what its last save wrote',
      );
      let stored = (await getService('card-service').fetchJSON(url)) as any;
      assert.strictEqual(
        stored.data.attributes.name,
        'Badg',
        'the realm holds it too',
      );
    } finally {
      releaseSearch();
      realmEvents?.restore();
      restoreFetch?.();
      destroy(owner);
    }
  });

  test('a card an event says its commit removed is let go of without being read', async function (assert) {
    let url = `${testRealmURL}Person/leaving`;
    let events = interceptRealmEvents();
    let reads: ReturnType<typeof countCardReads> | undefined;
    try {
      await writePerson('Person/leaving.json', 'Leaving');
      let { versions: _versions, ...event } = await events.nextEventFor(url);
      storeService.addReference(url);
      await storeService.flush();
      assert.true(isCardInstance(storeService.peek(url)), 'the card is held');

      // The same card named at a later generation, first as changed and then
      // as removed.
      let later = {
        ...event,
        generation: event.generation! + 1,
        atRowCommit: true,
      } as RealmEventContent;
      reads = countCardReads('Person/leaving');
      events.deliver(later);
      await settled();
      assert.strictEqual(reads.count, 1, 'an event that names it reads it');
      assert.true(isCardInstance(storeService.peek(url)), 'and it stays');

      events.deliver({
        ...later,
        generation: event.generation! + 2,
        removed: [url],
      } as RealmEventContent);
      await settled();
      assert.strictEqual(
        reads.count,
        1,
        'an event that says it was removed does not read it',
      );
      assert.strictEqual(
        storeService.peek(url),
        undefined,
        'and the store has let go of it',
      );
    } finally {
      reads?.stop();
      events.restore();
    }
  });

  test('an event that carries the state of derived fields sets their annotations on a card the store holds, and does not read it', async function (assert) {
    let url = `${testRealmURL}Person/due`;
    let events = interceptRealmEvents();
    let reads: ReturnType<typeof countCardReads> | undefined;
    try {
      await writePerson('Person/due.json', 'Due');
      let { versions: _versions, ...event } = await events.nextEventFor(url);
      storeService.addReference(url);
      await storeService.flush();
      assert.strictEqual(annotationsFor(url, 'name').derived, undefined);

      reads = countCardReads('Person/due');
      // As the realm sends it when a field becomes due and no row moved.
      events.deliver({
        ...event,
        clientRequestId: null,
        invalidatedTypes: [],
        generation: event.generation! + 1,
        derivedStates: { [url]: { name: { pending: true, lag: '5s' } } },
      } as RealmEventContent);
      await settled();
      assert.strictEqual(reads.count, 0, 'the card is not read');
      assert.deepEqual(
        annotationsFor(url, 'name').derived,
        { pending: true, lag: '5s' },
        "the field's derived annotation is the state the event carried",
      );
      assert.true(annotationsFor(url, 'name').status.pending);

      // An event of the same kind without states for the card reads it.
      events.deliver({
        ...event,
        clientRequestId: null,
        invalidatedTypes: [],
        generation: event.generation! + 2,
      } as RealmEventContent);
      await settled();
      assert.strictEqual(reads.count, 1, 'one without states reads the card');
    } finally {
      reads?.stop();
      events.restore();
    }
  });

  test('a card held while one of its derived fields is due is read again for an event at the generation it holds', async function (assert) {
    let url = `${testRealmURL}Person/settling`;
    let events = interceptRealmEvents();
    let reads: ReturnType<typeof countCardReads> | undefined;
    try {
      await writePerson('Person/settling.json', 'Settling');
      let { versions: _versions, ...event } = await events.nextEventFor(url);
      storeService.addReference(url);
      await storeService.flush();

      reads = countCardReads('Person/settling');
      events.deliver(event as RealmEventContent);
      await settled();
      assert.strictEqual(
        reads.count,
        0,
        'an event at the generation the card holds does not read it',
      );

      // The field became due, as the realm says without moving the row.
      events.deliver({
        ...event,
        clientRequestId: null,
        invalidatedTypes: [],
        derivedStates: { [url]: { name: { pending: true, lag: '0' } } },
      } as RealmEventContent);
      await settled();
      assert.true(annotationsFor(url, 'name').status.pending);

      // The realm settles the field at the same generation.
      events.deliver(event as RealmEventContent);
      await settled();
      assert.strictEqual(
        reads.count,
        1,
        'the card is read, since what it holds was read while a field was due',
      );
    } finally {
      reads?.stop();
      events.restore();
    }
  });

  test('events naming a card while its reload is out are answered by one more read', async function (assert) {
    let url = `${testRealmURL}Person/burst`;
    let events = interceptRealmEvents();
    let cardService = getService('card-service') as any;
    let originalFetchJSON = cardService.fetchJSON.bind(cardService);
    let reads = 0;
    let firstReadOut = new Deferred<void>();
    let letReadsThrough = new Deferred<void>();
    try {
      await writePerson('Person/burst.json', 'Burst');
      await events.nextEventFor(url);
      storeService.addReference(url);
      await storeService.flush();

      await writePerson('Person/burst.json', 'Burst Again');
      let { versions: _versions, ...event } = await events.nextEventFor(url);
      let generation = event.generation!;

      cardService.fetchJSON = async (fetchUrl: string | URL, args?: any) => {
        if (
          String(fetchUrl).includes('Person/burst') &&
          (args?.method ?? 'GET') === 'GET'
        ) {
          reads++;
          firstReadOut.fulfill();
          await letReadsThrough.promise;
        }
        return originalFetchJSON(fetchUrl, args);
      };

      events.deliver(event as RealmEventContent);
      await firstReadOut.promise;
      // Three more events for the same card, each at a higher generation, as
      // a card that depends on many changed cards gets them.
      for (let later of [1, 2, 3]) {
        events.deliver({
          ...event,
          generation: generation + later,
        } as RealmEventContent);
      }
      assert.strictEqual(reads, 1, 'no second read starts while one is out');

      letReadsThrough.fulfill();
      await settled();
      assert.strictEqual(
        reads,
        2,
        'the three events that waited are answered by one read, not one each',
      );
      assert.strictEqual(
        (storeService.peek(url) as any).name,
        'Burst Again',
        'and the store holds what the realm has',
      );

      events.deliver({
        ...event,
        generation: generation + 4,
      } as RealmEventContent);
      await settled();
      assert.strictEqual(reads, 3, 'an event after the burst reloads as usual');
    } finally {
      letReadsThrough.fulfill();
      delete cardService.fetchJSON;
      events.restore();
    }
  });

  test('a duplicate arriving while the first reload is still in flight is coalesced into it', async function (assert) {
    // The rules read the instance, and an instance does not reflect a reload
    // until that reload returns — so a second delivery inside that window is
    // the one case a comparison against the card alone cannot answer. It is
    // also the one that costs something: the first reload lands, the user
    // types, and the second lands on top of what they typed.
    let url = `${testRealmURL}Person/coalesced`;
    let events = interceptRealmEvents();
    let reads: ReturnType<typeof countCardReads> | undefined;
    try {
      await writePerson('Person/coalesced.json', 'Coalesced');
      await events.nextEventFor(url);
      storeService.addReference(url);
      await storeService.flush();

      await writePerson('Person/coalesced.json', 'Coalesced Again');
      let event = await events.nextEventFor(url);

      // Both deliveries before anything settles, so the second is decided
      // while the first reload's fetch is still out.
      reads = countCardReads('Person/coalesced');
      events.deliver(event);
      events.deliver(event);
      await settled();
      assert.strictEqual(
        reads.count,
        1,
        'the duplicate is answered by the reload already in flight',
      );
      assert.strictEqual(
        (storeService.peek(url) as any).name,
        'Coalesced Again',
        'and that reload still brought the state the pass wrote',
      );

      // The control: the same back-to-back pair with both members removed, so
      // neither rule has anything to answer with. Two reloads — which is what
      // the count above is measuring the absence of.
      let { generation: _generation, versions: _versions, ...bare } = event;
      events.deliver(bare as RealmEventContent);
      events.deliver(bare as RealmEventContent);
      await settled();
      assert.strictEqual(
        reads.count,
        3,
        'while a pair carrying neither member reloads twice',
      );
    } finally {
      reads?.stop();
      events.restore();
    }
  });

  // One pass that wrote every card in `names`, and the realm's event for it,
  // which the store has not heard. The store holds each card from before it.
  async function heldThenRewritten(names: string[]) {
    let urls = names.map((name) => `${testRealmURL}Person/${name}`);
    let files = (suffix: string) =>
      new Map(
        names.map((name) => [
          `Person/${name}.json`,
          JSON.stringify({
            data: {
              attributes: { name: `${name}${suffix}` },
              meta: {
                adoptsFrom: { module: testRRI('person'), name: 'Person' },
              },
            },
          } as LooseSingleCardDocument),
        ]),
      );
    let events = interceptRealmEvents();
    await testRealm.writeMany(files(''));
    await events.nextEventFor(urls[urls.length - 1]);
    for (let url of urls) {
      storeService.addReference(url);
    }
    await storeService.flush();
    await testRealm.writeMany(files(' Again'));
    let event = await events.nextEventFor(urls[urls.length - 1]);
    return { urls, event, events };
  }

  test('the cards one event re-reads are applied together, in one render pass', async function (assert) {
    let names = ['batch-a', 'batch-b', 'batch-c', 'batch-d', 'batch-e'];
    let { urls, event, events } = await heldThenRewritten(names);
    let cardService = getService('card-service') as any;
    let originalFetchJSON = cardService.fetchJSON.bind(cardService);
    try {
      assert.deepEqual(
        urls.filter((url) => event.invalidations.includes(url)),
        urls,
        'the one event names every card',
      );
      let cards = urls.map((url) => storeService.peek(url) as any);
      let passes = 0;
      let shown = (held: any[]) => {
        passes++;
        return held.map((card) => card.name).join(', ');
      };
      await renderComponent(
        class TestDriver extends GlimmerComponent {
          <template>
            <div data-test-batch-names>{{shown cards}}</div>
          </template>
        },
      );
      assert.dom('[data-test-batch-names]').hasText(names.join(', '));
      let before = passes;

      // Each read answers in a task of its own, a little after the one
      // before it, as a page's many reads come back from a realm.
      let reads = 0;
      cardService.fetchJSON = async (fetchUrl: string | URL, args?: any) => {
        if (
          String(fetchUrl).includes('Person/batch-') &&
          (args?.method ?? 'GET') === 'GET'
        ) {
          let delay = 20 * ++reads;
          let doc = await originalFetchJSON(fetchUrl, args);
          await new Promise((resolve) => setTimeout(resolve, delay));
          return doc;
        }
        return originalFetchJSON(fetchUrl, args);
      };
      events.deliver(event);
      await settled();

      assert.strictEqual(reads, names.length, 'each card is read once');
      assert
        .dom('[data-test-batch-names]')
        .hasText(names.map((name) => `${name} Again`).join(', '));
      assert.strictEqual(
        passes - before,
        1,
        'the page renders the five new documents in one pass, not one per card',
      );
    } finally {
      delete cardService.fetchJSON;
      events.restore();
    }
  });

  test('a card two overlapping events name is read once', async function (assert) {
    let names = ['overlap-a', 'overlap-b', 'overlap-c', 'overlap-d'];
    let { urls, event, events } = await heldThenRewritten(names);
    let cardService = getService('card-service') as any;
    let originalFetchJSON = cardService.fetchJSON.bind(cardService);
    let readsOf = new Map<string, number>();
    let readsOut = new Deferred<void>();
    let letReadsThrough = new Deferred<void>();
    try {
      cardService.fetchJSON = async (fetchUrl: string | URL, args?: any) => {
        let name = names.find((name) => String(fetchUrl).includes(name));
        if (name && (args?.method ?? 'GET') === 'GET') {
          readsOf.set(name, (readsOf.get(name) ?? 0) + 1);
          if (readsOf.size === 3) {
            readsOut.fulfill();
          }
          await letReadsThrough.promise;
        }
        return originalFetchJSON(fetchUrl, args);
      };
      // The pass is announced twice, as overlapping events naming some of
      // the same cards: the first three cards, then the last three, while
      // the first event's reads are still out.
      events.deliver({
        ...event,
        invalidations: urls.slice(0, 3),
      } as RealmEventContent);
      await readsOut.promise;
      events.deliver({
        ...event,
        invalidations: urls.slice(1),
      } as RealmEventContent);
      letReadsThrough.fulfill();
      await settled();

      assert.deepEqual(
        names.map((name) => readsOf.get(name)),
        [1, 1, 1, 1],
        'every card is read once, the two both events name included',
      );
      assert.deepEqual(
        urls.map((url) => (storeService.peek(url) as any).name),
        names.map((name) => `${name} Again`),
        'and the store holds what the pass wrote',
      );
    } finally {
      letReadsThrough.fulfill();
      delete cardService.fetchJSON;
      events.restore();
    }
  });

  test('an incremental event overtaken by a newer one does not reload', async function (assert) {
    let url = `${testRealmURL}Person/overtaken`;
    let events = interceptRealmEvents();
    let reads: ReturnType<typeof countCardReads> | undefined;
    try {
      await writePerson('Person/overtaken.json', 'Overtaken');
      await events.nextEventFor(url);
      storeService.addReference(url);
      await storeService.flush();

      await writePerson('Person/overtaken.json', 'Second');
      let earlier = await events.nextEventFor(url);
      await writePerson('Person/overtaken.json', 'Third');
      let later = await events.nextEventFor(url);
      assert.true(
        later.generation! > earlier.generation!,
        'the two passes are ordered by generation',
      );

      reads = countCardReads('Person/overtaken');
      events.deliver(later);
      await settled();
      assert.strictEqual(reads.count, 1, 'the newer event is acted on');
      assert.strictEqual(
        (storeService.peek(url) as any).name,
        'Third',
        'and the store holds the state that pass wrote',
      );

      events.deliver(earlier);
      await settled();
      assert.strictEqual(
        reads.count,
        1,
        'the older event arriving after it is ignored',
      );
    } finally {
      reads?.stop();
      events.restore();
    }
  });

  test("a write's echo is recognized by its version once the request id has aged out of this client's memory", async function (assert) {
    let url = `${testRealmURL}Person/aged-out`;
    let events = interceptRealmEvents();
    let reads: ReturnType<typeof countCardReads> | undefined;
    try {
      await writePerson('Person/aged-out.json', 'Aged Out');
      await events.nextEventFor(url);
      storeService.addReference(url);
      await storeService.flush();

      let instance = storeService.peek(url) as CardDef;
      (instance as any).name = 'Aged Out Edit';
      storeService.save(url);
      await settled();
      let event = await events.nextEventFor(url);

      // Which rule can answer for this event, established before asking
      // whether it was answered: the pass moved past the generation the store
      // last read this card at, so the ordering rule cannot suppress it, and
      // the version the write returned is the one the event reports.
      assert.true(
        event.generation! > api.getCardMeta(instance, 'generation')!,
        'the event names a generation past the one the store holds',
      );
      assert.strictEqual(
        api.getCardMeta(instance, 'version'),
        event.versions?.[url],
        'and the store recorded the version its own write returned',
      );

      // The echo, arriving with a request id this client no longer recognizes
      // — what a tab is handed once 250 writes have pushed the id that caused
      // this one out of `clientRequestIds`.
      let agedOut = {
        ...event,
        clientRequestId: 'instance:aged-out-of-this-clients-memory',
      };
      reads = countCardReads('Person/aged-out');
      events.deliver(agedOut as RealmEventContent);
      await settled();
      assert.strictEqual(
        reads.count,
        0,
        'the echo of our own write is not read back',
      );
      assert.strictEqual(
        (storeService.peek(url) as any).name,
        'Aged Out Edit',
        'and the edit stands',
      );

      // The control: the same unrecognized event with its versions map taken
      // away — an older realm, or a map dropped whole because the event it rode
      // in would not otherwise fit. Absence is not a statement about what a
      // request wrote, so it reloads.
      let { versions: _versions, ...withoutVersions } = agedOut;
      events.deliver(withoutVersions as RealmEventContent);
      await settled();
      assert.strictEqual(
        reads.count,
        1,
        'while the same event without the map does reload',
      );
    } finally {
      reads?.stop();
      events.restore();
    }
  });

  test('a reload still in flight when the store is reset leaves the replacement identity map alone', async function (assert) {
    // An in-browser index pass resets the store on its first visit, and the
    // realm holds a reload's read until the reader's own pending indexing
    // settles — so a reload begun from one pass's event routinely resumes
    // after the next pass has replaced the identity map and loaded its own
    // instance of the same card. The resumed reload must not bring its
    // pre-reset instance into the replacement, where it would be a second
    // local id for a remote id that already has one.
    let url = `${testRealmURL}Person/reset-mid-reload`;
    let events = interceptRealmEvents();
    let cardService = getService('card-service') as any;
    let originalFetchJSON = cardService.fetchJSON.bind(cardService);
    let readHeld = new Deferred<void>();
    let releaseRead = new Deferred<void>();
    let holding = false;
    try {
      await writePerson('Person/reset-mid-reload.json', 'Before Reset');
      await events.nextEventFor(url);
      storeService.addReference(url);
      await storeService.flush();
      let preReset = storeService.peek(url) as CardDef;

      await writePerson('Person/reset-mid-reload.json', 'After Reset');
      let event = await events.nextEventFor(url);

      holding = true;
      cardService.fetchJSON = async (fetchUrl: string | URL, args?: any) => {
        if (
          holding &&
          String(fetchUrl).includes('Person/reset-mid-reload') &&
          (args?.method ?? 'GET') === 'GET'
        ) {
          holding = false;
          readHeld.fulfill();
          await releaseRead.promise;
        }
        return originalFetchJSON(fetchUrl, args);
      };
      events.deliver(event);
      await readHeld.promise;

      storeService.resetCache();
      let replacement = (await storeService.get(url)) as CardDef;
      assert.notStrictEqual(
        replacement[localId],
        preReset[localId],
        'the replacement identity map loads its own instance of the card',
      );

      releaseRead.fulfill();
      await settled();

      assert.strictEqual(
        storeService.peek(url),
        replacement,
        'the resumed reload leaves the replacement instance in place',
      );
      assert.strictEqual(
        storeService.peekError(url)?.message,
        undefined,
        'and records no error for the card',
      );
      assert.strictEqual(
        (replacement as any).name,
        'After Reset',
        'the replacement holds the state the realm wrote',
      );
    } finally {
      releaseRead.fulfill();
      delete cardService.fetchJSON;
      events.restore();
    }
  });

  test('a reload still in flight when a code change resets identity in place leaves the re-established instance alone', async function (assert) {
    // The interactive app resets identity for a code change without replacing
    // the identity map: it clears the map and re-establishes every referenced
    // card as a fresh instance. A reload whose read straddles that must not
    // bring its pre-reset instance back alongside the re-established one.
    let url = `${testRealmURL}Person/code-change-mid-reload`;
    let events = interceptRealmEvents();
    let cardService = getService('card-service') as any;
    let originalFetchJSON = cardService.fetchJSON.bind(cardService);
    let readHeld = new Deferred<void>();
    let releaseRead = new Deferred<void>();
    let holding = false;
    try {
      await writePerson('Person/code-change-mid-reload.json', 'Before Reset');
      await events.nextEventFor(url);
      storeService.addReference(url);
      await storeService.flush();
      let preReset = storeService.peek(url) as CardDef;

      await writePerson('Person/code-change-mid-reload.json', 'After Reset');
      let event = await events.nextEventFor(url);

      holding = true;
      cardService.fetchJSON = async (fetchUrl: string | URL, args?: any) => {
        if (
          holding &&
          String(fetchUrl).includes('Person/code-change-mid-reload') &&
          (args?.method ?? 'GET') === 'GET'
        ) {
          holding = false;
          readHeld.fulfill();
          await releaseRead.promise;
        }
        return originalFetchJSON(fetchUrl, args);
      };
      events.deliver(event);
      await readHeld.promise;

      storeService.refreshReferencesForCodeChange('test code change');
      // Joins the re-establishing read rather than polling for its result: that
      // read is a realm round trip, with no bound on how long it takes under load.
      let reestablished = (await storeService.get(url)) as CardDef;
      assert.strictEqual(
        storeService.peek(url),
        reestablished,
        'the store holds the instance the code change re-established',
      );
      assert.notStrictEqual(
        reestablished[localId],
        preReset[localId],
        'the code change re-establishes the card as a fresh instance',
      );

      releaseRead.fulfill();
      await settled();

      assert.strictEqual(
        storeService.peek(url),
        reestablished,
        'the resumed reload leaves the re-established instance in place',
      );
      assert.strictEqual(
        storeService.peekError(url)?.message,
        undefined,
        'and records no error for the card',
      );
      assert.strictEqual(
        (reestablished as any).name,
        'After Reset',
        'the re-established instance holds the state the realm wrote',
      );
    } finally {
      releaseRead.fulfill();
      delete cardService.fetchJSON;
      events.restore();
    }
  });

  // Holds the in-browser queue on a job of its own, so index publishes that
  // arrive meanwhile fold into one pending pass — how concurrent writers' saves
  // meet in a realm under load.
  async function holdIndexQueue() {
    let { queue } = getService('queue');
    let started = new Deferred<void>();
    let release = new Deferred<void>();
    queue.register('hold-index-queue', async () => {
      started.fulfill();
      await release.promise;
      return null;
    });
    let holder = await queue.publish<null>({
      jobType: 'hold-index-queue',
      concurrencyGroup: null,
      timeout: 30,
      args: null,
    });
    await started.promise;
    let pendingCallers = (): (string | null)[] =>
      ((queue as any).jobs as { jobType: string; args: any }[])
        .filter((job) => job.jobType === 'incremental-index')
        .flatMap((job) =>
          (job.args?.coalescedCallers ?? []).map(
            (caller: { clientRequestId: string | null }) =>
              caller.clientRequestId,
          ),
        );
    // A writer reaches the held pass when its publish lands on the queue, and
    // how long its write takes to get there varies with the machine. So a
    // test waits on the publish itself rather than polling against a clock.
    let published: { jobType: string; at: number }[] = [];
    let arrivals: { ready: () => boolean; deferred: Deferred<void> }[] = [];
    let heldAt = performance.now();
    let publish = queue.publish.bind(queue);
    queue.publish = (async (args: Parameters<typeof queue.publish>[0]) => {
      let job = await publish(args);
      published.push({
        jobType: args.jobType,
        at: Math.round(performance.now() - heldAt),
      });
      for (let arrival of [...arrivals]) {
        if (arrival.ready()) {
          arrivals.splice(arrivals.indexOf(arrival), 1);
          arrival.deferred.fulfill();
        }
      }
      return job;
    }) as typeof queue.publish;
    let callersArrive = async (
      description: string,
      ready: (callers: (string | null)[]) => boolean,
    ) => {
      if (ready(pendingCallers())) {
        return;
      }
      let deferred = new Deferred<void>();
      let arrival = { ready: () => ready(pendingCallers()), deferred };
      arrivals.push(arrival);
      // Only a guard, so a lost publish fails with what the hold saw instead
      // of hanging until the test times out.
      let guard = setTimeout(() => {
        arrivals.splice(arrivals.indexOf(arrival), 1);
        deferred.reject(
          new Error(
            `the held index pass never had ${description}: ` +
              `callers=${JSON.stringify(pendingCallers())} ` +
              `publishes=${JSON.stringify(published)}`,
          ),
        );
      }, 20_000);
      try {
        await deferred.promise;
      } finally {
        clearTimeout(guard);
      }
    };
    return { holder, release, pendingCallers, callersArrive };
  }

  test("this client's own write, announced under another writer's id in a pass they shared, is not read back", async function (assert) {
    let mine = `${testRealmURL}Person/shared-mine`;
    let theirs = `${testRealmURL}Person/shared-theirs`;
    let events = interceptRealmEvents();
    let reads: ReturnType<typeof countCardReads> | undefined;
    let theirReads: ReturnType<typeof countCardReads> | undefined;
    let hold: Awaited<ReturnType<typeof holdIndexQueue>> | undefined;
    try {
      await writePerson('Person/shared-mine.json', 'Mine');
      await events.nextEventFor(mine);
      await writePerson('Person/shared-theirs.json', 'Theirs');
      await events.nextEventFor(theirs);
      storeService.addReference(mine);
      storeService.addReference(theirs);
      await storeService.flush();

      hold = await holdIndexQueue();
      // The other writer's publish opens the pass, so it is the one that
      // announces it and this client's write reaches the event only as one of
      // the pass's coalesced writes.
      let theirWrite = testRealm.write(
        'Person/shared-theirs.json',
        JSON.stringify({
          data: {
            attributes: { name: 'Theirs Edited' },
            meta: {
              adoptsFrom: { module: testRRI('person'), name: 'Person' },
            },
          },
        } as LooseSingleCardDocument),
        { clientRequestId: 'instance:another-tab' },
      );
      await hold.callersArrive("the other writer's write", (callers) =>
        callers.includes('instance:another-tab'),
      );
      let instance = storeService.peek(mine) as CardDef;
      (instance as any).name = 'Mine Edited';
      let ownSave = storeService.save(mine);
      await hold.callersArrive(
        "this client's save",
        (callers) => callers.length === 2,
      );
      hold.release.fulfill();
      await Promise.all([theirWrite, ownSave, hold.holder.done]);
      await settled();

      let event = await events.nextEventFor(mine);
      assert.strictEqual(
        event.clientRequestId,
        'instance:another-tab',
        "the pass is announced under the other writer's id",
      );
      assert.deepEqual(
        [...event.invalidations].sort(),
        [mine, theirs].sort(),
        'and it carries both writes',
      );
      assert.strictEqual(
        event.coalescedWrites?.length,
        2,
        'with both writers among its coalesced writes',
      );

      reads = countCardReads('Person/shared-mine');
      theirReads = countCardReads('Person/shared-theirs');
      events.deliver(event as RealmEventContent);
      await settled();
      assert.strictEqual(
        reads.count,
        0,
        'the card this client wrote is not read back',
      );
      assert.strictEqual(
        (storeService.peek(mine) as any).name,
        'Mine Edited',
        'and its edit stands',
      );
      assert.strictEqual(
        theirReads.count,
        1,
        'while the card the other writer changed is',
      );
      assert.strictEqual(
        (storeService.peek(theirs) as any).name,
        'Theirs Edited',
        'and the store holds what that writer wrote',
      );

      // The control: the same event without the list, which is what a client
      // is handed when the realm cannot report who shared the pass. Nothing
      // in it names this client's write, so the card is read back.
      let { coalescedWrites: _coalescedWrites, ...announcedAlone } = event;
      events.deliver(announcedAlone as RealmEventContent);
      await settled();
      assert.strictEqual(
        reads.count,
        1,
        'while the same event without its coalesced writes reads it back',
      );
    } finally {
      hold?.release.fulfill();
      reads?.stop();
      theirReads?.stop();
      events.restore();
    }
  });

  test('an instance can be restored after a loader reset', async function (assert) {
    setCardInOperatorModeState(`${testRealmURL}Person/hassan`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    assert
      .dom(
        `[data-stack-card="${testRealmURL}Person/hassan"] [data-test-field="name"]`,
      )
      .containsText('Hassan', 'the card data is correct');

    // write something that will trigger a loader reset that doesn't invalidate the instance being rendered
    await testRealm.write(
      `foo.gts`,
      `
        import { contains, CardDef } from '@cardstack/base/card-api';
        export class Foo extends CardDef {}
      `.trim(),
    );

    await waitFor('[data-test-stack-item-loading-card]', {
      count: 0,
      timeout: 5_000,
    });

    assert
      .dom('[data-test-stack-item-loading-card]')
      .doesNotExist('loading state is not displayed');
    assert
      .dom(
        `[data-stack-card="${testRealmURL}Person/hassan"] [data-test-field="name"]`,
      )
      .containsText('Hassan', 'the card data is correct');
  });

  test('an instance that started out with a local ID can be restored after a loader reset', async function (assert) {
    let newInstance = new PersonDef({ name: 'Andrea' });
    await storeService.add(newInstance, { realm: testRealmURL });
    setCardInOperatorModeState(newInstance[localId]);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    assert
      .dom(`[data-stack-card="${newInstance.id}"] [data-test-field="name"]`)
      .containsText('Andrea', 'the card data is correct');

    // write something that will trigger a loader reset that doesn't invalidate the instance being rendered
    await testRealm.write(
      `foo.gts`,
      `
        import { contains, CardDef } from '@cardstack/base/card-api';
        export class Foo extends CardDef {}
      `.trim(),
    );

    await waitFor('[data-test-stack-item-loading-card]', {
      count: 0,
      timeout: 5_000,
    });

    assert
      .dom('[data-test-stack-item-loading-card]')
      .doesNotExist('loading state is not displayed');
    assert
      .dom(`[data-stack-card="${newInstance.id}"] [data-test-field="name"]`)
      .containsText('Andrea', 'the card data is correct');
  });

  test('an unsaved instance live updates when realm event matching local ID is received', async function (assert) {
    let newInstance = new PersonDef({ name: 'Andrea' });
    await storeService.addWithoutPersisting(newInstance);

    storeService.addReference(`${testRealmURL}Person/hassan`);
    await storeService.flush();
    let instance = storeService.peek(`${testRealmURL}Person/hassan`) as CardDef;

    (instance as any).friends = [newInstance];

    await waitUntil(() => newInstance.id, {
      timeout: 5_000,
    });

    assert.strictEqual(
      newInstance.id.split('/').pop()!,
      newInstance[localId],
      'the new instance was live updated with a remote id',
    );
  });

  test<TestContextWithSave>('an unsaved instance will auto save after it has been assigned a remote ID', async function (assert) {
    assert.expect(2);
    let newInstance = new PersonDef({ name: 'Andrea' });
    await storeService.addWithoutPersisting(newInstance);

    storeService.addReference(`${testRealmURL}Person/hassan`);
    await storeService.flush();
    let instance = storeService.peek(`${testRealmURL}Person/hassan`) as CardDef;

    (instance as any).friends = [newInstance];

    await waitUntil(() => newInstance.id, {
      timeout: 5_000,
    });

    this.onSave((url, doc) => {
      // hassan may also save around this time - only assert on newInstance's save
      if (url.href === newInstance.id) {
        assert.strictEqual(url.href, newInstance.id, 'the save url is correct');
        assert.strictEqual(
          (doc as SingleCardDocument).data.attributes?.name,
          'Air',
          'card data is correct',
        );
      }
    });
    (newInstance as any).name = 'Air';
  });

  test('reference count is balanced when used with CardResource that is destroyed', async function (assert) {
    class Driver {
      @tracked showComponent = false;
      @tracked id: string | undefined;
    }

    let driver = new Driver();

    class ResourceConsumer extends GlimmerComponent {
      resource = getCard(this, () => driver.id);
      get renderedCard() {
        return this.resource.card?.constructor.getComponent(this.resource.card);
      }
      <template>
        {{#if this.resource.card}}
          <this.renderedCard data-test-rendered-card={{this.resource.id}} />
        {{/if}}
      </template>
    }

    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template>
          {{#if driver.showComponent}}
            <ResourceConsumer />
          {{/if}}
        </template>
      },
    );

    driver.showComponent = true;
    let jade = `${testRealmURL}Person/jade`;
    let hassan = `${testRealmURL}Person/hassan`;

    driver.id = hassan;
    await settleCardRender(
      assert,
      hassan,
      `[data-test-rendered-card="${hassan}"]`,
    );
    assert.strictEqual(
      storeService.getReferenceCount(jade),
      0,
      `reference count for ${jade} is 0`,
    );
    assert.strictEqual(
      storeService.getReferenceCount(hassan),
      1,
      `reference count for ${hassan} is 1`,
    );

    driver.id = jade;
    await settleCardRender(assert, jade, `[data-test-rendered-card="${jade}"]`);
    assert.strictEqual(
      storeService.getReferenceCount(jade),
      1,
      `reference count for ${jade} is 1`,
    );
    assert.strictEqual(
      storeService.getReferenceCount(hassan),
      0,
      `reference count for ${hassan} is 0`,
    );

    driver.showComponent = false;
    await waitFor(`[data-test-rendered-card]`, { count: 0 });
    assert.strictEqual(
      storeService.getReferenceCount(jade),
      0,
      `reference count for ${jade} is 0`,
    );
    assert.strictEqual(
      storeService.getReferenceCount(hassan),
      0,
      `reference count for ${hassan} is 0`,
    );
  });

  test('reference count is balanced when used with CardResource for file-meta that is destroyed', async function (assert) {
    class Driver {
      @tracked showComponent = false;
      @tracked id: string | undefined;
    }

    let driver = new Driver();
    let firstFile = `${testRealmURL}notes.txt`;
    let secondFile = `${testRealmURL}README.txt`;
    await testRealm.write('notes.txt', 'notes');
    await testRealm.write('README.txt', 'readme');

    class ResourceConsumer extends GlimmerComponent {
      resource = getCard(this, () => driver.id, { type: 'file-meta' });
      <template>
        {{#if this.resource.card}}
          <div data-test-rendered-file={{this.resource.id}} />
        {{/if}}
      </template>
    }

    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template>
          {{#if driver.showComponent}}
            <ResourceConsumer />
          {{/if}}
        </template>
      },
    );

    driver.showComponent = true;
    driver.id = firstFile;
    await settleCardRender(
      assert,
      firstFile,
      `[data-test-rendered-file="${firstFile}"]`,
      { type: 'file-meta' },
    );
    assert.strictEqual(
      storeService.getReferenceCount(firstFile),
      1,
      `reference count for ${firstFile} is 1`,
    );
    assert.strictEqual(
      storeService.getReferenceCount(secondFile),
      0,
      `reference count for ${secondFile} is 0`,
    );

    driver.id = secondFile;
    await settleCardRender(
      assert,
      secondFile,
      `[data-test-rendered-file="${secondFile}"]`,
      { type: 'file-meta' },
    );
    assert.strictEqual(
      storeService.getReferenceCount(firstFile),
      0,
      `reference count for ${firstFile} is 0`,
    );
    assert.strictEqual(
      storeService.getReferenceCount(secondFile),
      1,
      `reference count for ${secondFile} is 1`,
    );

    driver.showComponent = false;
    await waitFor(`[data-test-rendered-file]`, { count: 0 });
    assert.strictEqual(
      storeService.getReferenceCount(firstFile),
      0,
      `reference count for ${firstFile} is 0`,
    );
    assert.strictEqual(
      storeService.getReferenceCount(secondFile),
      0,
      `reference count for ${secondFile} is 0`,
    );
  });

  test<TestContextWithSave>('reference count is balanced during auto saving', async function (assert) {
    let hassan = `${testRealmURL}Person/hassan`;

    setCardInOperatorModeState(hassan, 'edit');
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );

    // the stack holds one reference, and the opened card is in Recents, whose
    // cards interact mode loads for its New menu
    assert.strictEqual(
      storeService.getReferenceCount(hassan),
      2,
      `reference count for ${hassan} is 2`,
    );
    // slow down the save so we can get deterministic results
    await withSlowSave(1000, async () => {
      // typeIn will fire an event for each character, which in turn results in multiple instance updated events
      await typeIn(
        `[data-test-stack-card="${testRealmURL}Person/hassan"] [data-test-field="name"] input`,
        ' Paper',
      );
      assert.strictEqual(
        storeService.getReferenceCount(hassan),
        2,
        `reference count for ${hassan} is 2`,
      );
    });
    assert.strictEqual(
      storeService.getReferenceCount(hassan),
      2,
      `reference count for ${hassan} is 2`,
    );
  });

  test('reference count is balanced when used with CardCollectionResource that is destroyed', async function (assert) {
    class Driver {
      @tracked showComponent = false;
      @tracked id: string | undefined;
    }

    let driver = new Driver();

    class ResourceConsumer extends GlimmerComponent {
      resource = getCardCollection(this, () => (driver.id ? [driver.id] : []));
      get card() {
        return this.resource.cards[0];
      }
      get renderedCard() {
        return this.card?.constructor.getComponent(this.card);
      }
      <template>
        {{#if this.card}}
          <this.renderedCard data-test-rendered-card={{this.card.id}} />
        {{/if}}
      </template>
    }

    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template>
          {{#if driver.showComponent}}
            <ResourceConsumer />
          {{/if}}
        </template>
      },
    );

    driver.showComponent = true;
    let jade = `${testRealmURL}Person/jade`;
    let hassan = `${testRealmURL}Person/hassan`;

    driver.id = hassan;
    await settleCardRender(
      assert,
      hassan,
      `[data-test-rendered-card="${hassan}"]`,
    );
    assert.strictEqual(
      storeService.getReferenceCount(jade),
      0,
      `reference count for ${jade} is 0`,
    );
    assert.strictEqual(
      storeService.getReferenceCount(hassan),
      1,
      `reference count for ${hassan} is 1`,
    );

    driver.id = jade;
    await settleCardRender(assert, jade, `[data-test-rendered-card="${jade}"]`);
    assert.strictEqual(
      storeService.getReferenceCount(jade),
      1,
      `reference count for ${jade} is 1`,
    );
    assert.strictEqual(
      storeService.getReferenceCount(hassan),
      0,
      `reference count for ${hassan} is 0`,
    );

    driver.showComponent = false;
    await waitFor(`[data-test-rendered-card]`, { count: 0 });
    assert.strictEqual(
      storeService.getReferenceCount(jade),
      0,
      `reference count for ${jade} is 0`,
    );
    assert.strictEqual(
      storeService.getReferenceCount(hassan),
      0,
      `reference count for ${hassan} is 0`,
    );
  });

  test('reference count is balanced when used with SearchResource that is destroyed', async function (assert) {
    class Driver {
      @tracked showComponent = false;
      @tracked id: string | undefined;
    }

    let driver = new Driver();

    class ResourceConsumer extends GlimmerComponent {
      @service declare store: StoreService;
      @cached
      get resource() {
        return this.store.getSearchResource(this, () =>
          driver.id
            ? {
                filter: {
                  on: baseCardRef,
                  eq: {
                    id: driver.id,
                  },
                },
              }
            : undefined,
        );
      }
      get card() {
        return this.resource.instances[0];
      }
      <template>
        {{#if this.card}}
          <div data-test-rendered-card={{this.card.id}}>
            {{this.card.id}}
          </div>
        {{/if}}
      </template>
    }

    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template>
          {{#if driver.showComponent}}
            <ResourceConsumer />
          {{/if}}
        </template>
      },
    );

    driver.showComponent = true;
    let jade = `${testRealmURL}Person/jade`;
    let hassan = `${testRealmURL}Person/hassan`;

    driver.id = hassan;
    await waitUntil(
      () =>
        storeService.getReferenceCount(hassan) === 1 &&
        storeService.getReferenceCount(jade) === 0,
      { timeout: 10_000 },
    );
    assert.strictEqual(
      storeService.getReferenceCount(jade),
      0,
      `reference count for ${jade} is 0`,
    );
    assert.strictEqual(
      storeService.getReferenceCount(hassan),
      1,
      `reference count for ${hassan} is 1`,
    );

    driver.id = jade;
    await waitUntil(
      () =>
        storeService.getReferenceCount(jade) === 1 &&
        storeService.getReferenceCount(hassan) === 0,
      { timeout: 10_000 },
    );
    assert.strictEqual(
      storeService.getReferenceCount(jade),
      1,
      `reference count for ${jade} is 1`,
    );
    assert.strictEqual(
      storeService.getReferenceCount(hassan),
      0,
      `reference count for ${hassan} is 0`,
    );

    driver.showComponent = false;
    await waitUntil(
      () =>
        storeService.getReferenceCount(jade) === 0 &&
        storeService.getReferenceCount(hassan) === 0,
      { timeout: 10_000 },
    );
    assert.strictEqual(
      storeService.getReferenceCount(jade),
      0,
      `reference count for ${jade} is 0`,
    );
    assert.strictEqual(
      storeService.getReferenceCount(hassan),
      0,
      `reference count for ${hassan} is 0`,
    );
  });

  test('reference count is balanced when used with SearchResource that live updates when there is a index event', async function (assert) {
    class Driver {
      @tracked id: string | undefined;
    }

    let driver = new Driver();

    class ResourceConsumer extends GlimmerComponent {
      @service declare store: StoreService;
      @cached
      get resource() {
        return this.store.getSearchResource(
          this,
          () =>
            driver.id
              ? {
                  filter: {
                    on: baseCardRef,
                    eq: {
                      id: driver.id,
                    },
                  },
                }
              : undefined,
          undefined,
          { isLive: true },
        );
      }
      get card() {
        return this.resource.instances[0];
      }
      get renderedCard() {
        return this.card?.constructor.getComponent(this.card);
      }
      <template>
        {{#if this.card}}
          <this.renderedCard data-test-rendered-card={{this.card.id}} />
        {{/if}}
      </template>
    }

    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><ResourceConsumer /></template>
      },
    );

    let jade = `${testRealmURL}Person/jade`;

    driver.id = jade;
    await waitFor(`[data-test-rendered-card="${jade}"]`, { timeout: 5_000 });
    assert.strictEqual(
      storeService.getReferenceCount(jade),
      1,
      `reference count for ${jade} is 1`,
    );

    let deferred = new Deferred<void>();
    let unsubscribe = getService('message-service').subscribe(
      testRealmURL,
      (ev: RealmEventContent) => {
        if (ev.eventName === 'index' && ev.indexType === 'incremental') {
          unsubscribe();
          deferred.fulfill();
        }
      },
    );

    await testRealm.write(
      'Person/hassan.json',
      JSON.stringify({
        data: {
          attributes: {
            name: 'Paper',
          },
          meta: {
            adoptsFrom: {
              module: testRRI('person'),
              name: 'Person',
            },
          },
        },
      } as LooseSingleCardDocument),
    );

    await deferred.promise;
    deferred = new Deferred();

    // for CS-8632, 2 events triggered the reference count leak
    await testRealm.write(
      'Person/hassan.json',
      JSON.stringify({
        data: {
          attributes: {
            name: 'Paper',
          },
          meta: {
            adoptsFrom: {
              module: testRRI('person'),
              name: 'Person',
            },
          },
        },
      } as LooseSingleCardDocument),
    );

    assert.strictEqual(
      storeService.getReferenceCount(jade),
      1,
      `reference count for ${jade} is 1`,
    );
  });

  test('reference count is balanced when used with CardCollectionResource when there is a index event', async function (assert) {
    class Driver {
      @tracked id: string | undefined;
    }

    let driver = new Driver();

    class ResourceConsumer extends GlimmerComponent {
      resource = getCardCollection(this, () => (driver.id ? [driver.id] : []));
      get card() {
        return this.resource.cards[0];
      }
      get renderedCard() {
        return this.card?.constructor.getComponent(this.card);
      }
      <template>
        {{#if this.card}}
          <this.renderedCard data-test-rendered-card={{this.card.id}} />
        {{/if}}
      </template>
    }

    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><ResourceConsumer /></template>
      },
    );

    let jade = `${testRealmURL}Person/jade`;

    driver.id = jade;
    await waitFor(`[data-test-rendered-card="${jade}"]`, { timeout: 5_000 });
    assert.strictEqual(
      storeService.getReferenceCount(jade),
      1,
      `reference count for ${jade} is 1`,
    );

    let deferred = new Deferred<void>();
    let unsubscribe = getService('message-service').subscribe(
      testRealmURL,
      (ev: RealmEventContent) => {
        if (ev.eventName === 'index' && ev.indexType === 'incremental') {
          unsubscribe();
          deferred.fulfill();
        }
      },
    );

    await testRealm.write(
      'Person/hassan.json',
      JSON.stringify({
        data: {
          attributes: {
            name: 'Paper',
          },
          meta: {
            adoptsFrom: {
              module: testRRI('person'),
              name: 'Person',
            },
          },
        },
      } as LooseSingleCardDocument),
    );

    await deferred.promise;
    deferred = new Deferred();

    // for CS-8632, 2 events triggered the reference count leak
    await testRealm.write(
      'Person/hassan.json',
      JSON.stringify({
        data: {
          attributes: {
            name: 'Paper',
          },
          meta: {
            adoptsFrom: {
              module: testRRI('person'),
              name: 'Person',
            },
          },
        },
      } as LooseSingleCardDocument),
    );

    assert.strictEqual(
      storeService.getReferenceCount(jade),
      1,
      `reference count for ${jade} is 1`,
    );
  });

  test('reference count is balanced when used with CardResource when there is a index event', async function (assert) {
    class Driver {
      @tracked id: string | undefined;
    }

    let driver = new Driver();

    class ResourceConsumer extends GlimmerComponent {
      resource = getCard(this, () => driver.id);
      get renderedCard() {
        return this.resource.card?.constructor.getComponent(this.resource.card);
      }
      <template>
        {{#if this.resource.card}}
          <this.renderedCard data-test-rendered-card={{this.resource.id}} />
        {{/if}}
      </template>
    }

    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><ResourceConsumer /></template>
      },
    );

    let jade = `${testRealmURL}Person/jade`;

    driver.id = jade;
    await waitFor(`[data-test-rendered-card="${jade}"]`, { timeout: 5_000 });
    assert.strictEqual(
      storeService.getReferenceCount(jade),
      1,
      `reference count for ${jade} is 1`,
    );

    let deferred = new Deferred<void>();
    let unsubscribe = getService('message-service').subscribe(
      testRealmURL,
      (ev: RealmEventContent) => {
        if (ev.eventName === 'index' && ev.indexType === 'incremental') {
          unsubscribe();
          deferred.fulfill();
        }
      },
    );

    await testRealm.write(
      'Person/hassan.json',
      JSON.stringify({
        data: {
          attributes: {
            name: 'Paper',
          },
          meta: {
            adoptsFrom: {
              module: testRRI('person'),
              name: 'Person',
            },
          },
        },
      } as LooseSingleCardDocument),
    );

    await deferred.promise;
    deferred = new Deferred();

    // for CS-8632, 2 events triggered the reference count leak
    await testRealm.write(
      'Person/hassan.json',
      JSON.stringify({
        data: {
          attributes: {
            name: 'Paper',
          },
          meta: {
            adoptsFrom: {
              module: testRRI('person'),
              name: 'Person',
            },
          },
        },
      } as LooseSingleCardDocument),
    );

    assert.strictEqual(
      storeService.getReferenceCount(jade),
      1,
      `reference count for ${jade} is 1`,
    );
  });
});
