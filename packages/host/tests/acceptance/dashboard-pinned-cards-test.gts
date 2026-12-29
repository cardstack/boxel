import {
  click,
  fillIn,
  find,
  findAll,
  focus,
  rerender,
  settled,
  triggerEvent,
  triggerKeyEvent,
  waitFor,
  waitUntil,
} from '@ember/test-helpers';

import { getService } from '@universal-ember/test-support';

import { module, test } from 'qunit';

import {
  param,
  query,
  ri,
  rri,
  SupportedMimeType,
} from '@cardstack/runtime-common';

import type MatrixService from '@cardstack/host/services/matrix-service';
import type NetworkService from '@cardstack/host/services/network';
import type RealmService from '@cardstack/host/services/realm';
import SetWorkspacePinTool from '@cardstack/host/tools/set-workspace-pin';

import {
  getDbAdapter,
  setupAcceptanceTestRealm,
  visitOperatorMode,
  realmConfigCardJSON,
  withholdRealmSession,
} from '../helpers';
import {
  assertHoverOnlyWhereHoverable,
  realmURL,
  setupDashboardTest,
  type DashboardRealm,
  operatorModeState,
} from '../helpers/dashboard';

module('Acceptance | dashboard pinned cards', function (hooks) {
  let mainRealm: DashboardRealm;
  let mockMatrixUtils = setupDashboardTest(hooks, {
    onRealm: (realm) => (mainRealm = realm),
  });

  const pinnedRealmURL = 'http://test-realm/testuser/pinned/';
  const unpinnedRealmURL = 'http://test-realm/testuser/unpinned/';
  // Where `@cardstack/catalog/` resolves, so a pin can name it either way.
  let catalogRealmURL: string;

  function cardJSON(name: string, summary?: string) {
    return {
      data: {
        attributes: { cardInfo: { name, summary } },
        meta: {
          adoptsFrom: {
            module: '@cardstack/base/card-api',
            name: 'CardDef',
          },
        },
      },
    };
  }

  function workspaceIndexJSON(relationships: Record<string, unknown>) {
    return {
      data: {
        relationships,
        meta: {
          adoptsFrom: {
            module: '@cardstack/base/workspace',
            name: 'Workspace',
          },
        },
      },
    };
  }

  hooks.beforeEach(async function () {
    catalogRealmURL = (
      getService('network') as NetworkService
    ).virtualNetwork.toURL('@cardstack/catalog/').href;
    await setupAcceptanceTestRealm({
      realmURL: pinnedRealmURL,
      mockMatrixUtils,
      permissions: {
        '@testuser:localhost': ['read', 'write', 'realm-owner'],
      },
      contents: {
        'realm.json': realmConfigCardJSON({ name: 'Pinned Workspace' }),
        'roadmap.json': cardJSON('Roadmap'),
        'launch-notes.json': cardJSON('Launch Notes'),
        'index.json': workspaceIndexJSON({
          'entryPoints.0': { links: { self: './roadmap' } },
          // No such card, so nothing to draw: the next pin takes its place.
          'entryPoints.1': { links: { self: './missing' } },
          'entryPoints.2': { links: { self: './launch-notes' } },
          'entryPoints.3': {
            links: { self: `${catalogRealmURL}style-guide` },
          },
          'entryPoints.4': {
            links: { self: '@cardstack/catalog/glossary' },
          },
          // Pinned twice: drawn and counted once.
          'entryPoints.5': { links: { self: './roadmap' } },
        }),
      },
    });
    await setupAcceptanceTestRealm({
      realmURL: unpinnedRealmURL,
      mockMatrixUtils,
      permissions: {
        '@testuser:localhost': ['read', 'write', 'realm-owner'],
      },
      contents: {
        'realm.json': realmConfigCardJSON({ name: 'Unpinned Workspace' }),
        'index.json': workspaceIndexJSON({}),
      },
    });
    await setupAcceptanceTestRealm({
      realmURL: catalogRealmURL,
      mockMatrixUtils,
      permissions: {
        '*': ['read'],
      },
      contents: {
        'realm.json': realmConfigCardJSON({ name: 'Catalog' }),
        'style-guide.json': cardJSON('Style Guide'),
        'glossary.json': cardJSON('Glossary'),
      },
    });
    mockMatrixUtils.setActiveRealms([
      realmURL,
      pinnedRealmURL,
      unpinnedRealmURL,
      catalogRealmURL,
    ]);
  });

  // The Pinned stat waits for the desk's index counts, which fixture
  // realms don't serve, so they're seeded on the realm service.
  async function visitWithFavorites(
    favorites: string[],
    beforeFavorites?: () => void,
  ) {
    let matrixService = getService('matrix-service') as MatrixService;
    await visitOperatorMode({ workspaceChooserOpened: true });
    beforeFavorites?.();
    let realmService = getService('realm') as any;
    for (let favorite of favorites) {
      realmService.indexCountsByRealm.set(favorite, {
        cardCount: 1,
        fileCount: 1,
        definitionCount: null,
      });
    }
    matrixService.workspaceFavorites = favorites;
    await settled();
  }

  const DESK_PINS =
    '[data-test-favorites-list] [data-test-workspace="Pinned Workspace"] [data-test-pinned-card]';

  test("a desk shows its Workspace card's pins in the workspace's order and counts them", async function (assert) {
    await visitWithFavorites([pinnedRealmURL]);
    await waitUntil(() => findAll(DESK_PINS).length === 4);

    assert.deepEqual(
      findAll(DESK_PINS).map((el) => el.getAttribute('aria-label')),
      [
        'Open Roadmap',
        'Open Launch Notes',
        'Open Style Guide',
        'Open Glossary',
      ],
      'a pin whose card is missing gives its place to the next, and pins in another realm, linked by URL or by its prefix, are read from that realm',
    );
    assert
      .dom(DESK_PINS)
      .hasAttribute(
        'data-test-pinned-card',
        `${pinnedRealmURL}roadmap`,
        'each pin is keyed by its own id',
      );
    let pinnedStat =
      '[data-test-favorites-list] [data-test-workspace="Pinned Workspace"] [data-test-workspace-stat="Pinned"]';
    await waitFor(pinnedStat);
    assert
      .dom(pinnedStat)
      .hasText('Pinned 5', 'every pinned card is counted once, drawn or not');
    assert
      .dom('[data-test-workspace="Pinned Workspace"]')
      .exists({ count: 2 }, 'it is listed as a desk and again below');
    assert
      .dom('[data-test-pinned-cards]')
      .exists({ count: 1 }, 'only the desk shows pins');
  });

  test("the pinned cards' own styles apply hover effects only where the device can hover", async function (assert) {
    await visitWithFavorites([pinnedRealmURL]);
    await waitUntil(() => findAll(DESK_PINS).length === 4);
    assertHoverOnlyWhereHoverable(assert, DESK_PINS, 'a pinned card');
  });

  test('a desk leaves out a pin naming its own Workspace card, by id or by the realm URL', async function (assert) {
    const deskPins =
      '[data-test-favorites-list] [data-test-workspace="Workspace A"] [data-test-pinned-card]';
    await mainRealm.write('notes.json', JSON.stringify(cardJSON('Notes')));
    await mainRealm.write(
      'index.json',
      JSON.stringify(
        workspaceIndexJSON({
          'entryPoints.0': { links: { self: './index' } },
          'entryPoints.1': { links: { self: './notes' } },
          'entryPoints.2': { links: { self: './' } },
          'entryPoints.3': { links: { self: './index.json' } },
        }),
      ),
    );
    await visitWithFavorites([realmURL]);
    await waitUntil(() => findAll(deskPins).length > 0);

    assert.deepEqual(
      findAll(deskPins).map((el) => el.getAttribute('aria-label')),
      ['Open Notes'],
    );
    let pinnedStat =
      '[data-test-favorites-list] [data-test-workspace="Workspace A"] [data-test-workspace-stat="Pinned"]';
    await waitFor(pinnedStat);
    assert.dom(pinnedStat).hasText('Pinned 1');
  });

  test('a pin saved to the Workspace card shows on its desk without a reload', async function (assert) {
    const deskPins =
      '[data-test-favorites-list] [data-test-workspace="Workspace A"] [data-test-pinned-card]';
    await mainRealm.write('notes.json', JSON.stringify(cardJSON('Notes')));
    await mainRealm.write('index.json', JSON.stringify(workspaceIndexJSON({})));
    await visitWithFavorites([realmURL]);
    assert.dom(deskPins).doesNotExist();

    await mainRealm.write(
      'index.json',
      JSON.stringify(
        workspaceIndexJSON({
          'entryPoints.0': { links: { self: './notes' } },
        }),
      ),
    );
    await waitUntil(() => findAll(deskPins).length === 1);

    assert
      .dom(deskPins)
      .hasAttribute('aria-label', 'Open Notes')
      .hasAttribute('data-test-pinned-card', `${realmURL}notes`);
  });

  test("a write to another card doesn't search for the desk's pins again", async function (assert) {
    await mainRealm.write('notes.json', JSON.stringify(cardJSON('Notes')));
    await mainRealm.write(
      'index.json',
      JSON.stringify(
        workspaceIndexJSON({
          'entryPoints.0': { links: { self: './notes' } },
        }),
      ),
    );
    let pinSearches = 0;
    let { virtualNetwork } = getService('network');
    let countPinSearches = async (request: Request) => {
      if (
        request.url.endsWith('/_federated-search') &&
        JSON.stringify(await request.clone().json()).includes(
          'item.entryPoints',
        )
      ) {
        pinSearches++;
      }
      return null;
    };
    virtualNetwork.mount(countPinSearches, { prepend: true });
    try {
      await visitWithFavorites([realmURL]);
      await waitUntil(
        () =>
          findAll(
            '[data-test-favorites-list] [data-test-workspace="Workspace A"] [data-test-pinned-card]',
          ).length === 1,
      );
      let searchesBefore = pinSearches;

      await mainRealm.write('other.json', JSON.stringify(cardJSON('Other')));
      await settled();

      assert.true(searchesBefore > 0, 'the desk searched for its pins');
      assert.strictEqual(
        pinSearches,
        searchesBefore,
        'the pins are not searched again',
      );
    } finally {
      virtualNetwork.unmount(countPinSearches);
    }
  });

  // The ids in the stack a pin opens, from the bottom.
  function openedStack() {
    let { stacks } = operatorModeState().state;
    return stacks.map((stack) => stack.map((item) => item.id));
  }

  test("a pinned card opens over its workspace's Home", async function (assert) {
    await visitWithFavorites([pinnedRealmURL]);
    await waitUntil(() => findAll(DESK_PINS).length === 4);

    await click(`[data-test-pinned-card="${pinnedRealmURL}roadmap"]`);

    assert.dom('[data-test-dashboard]').doesNotExist();
    assert.deepEqual(openedStack(), [
      [`${pinnedRealmURL}index`, `${pinnedRealmURL}roadmap`],
    ]);
  });

  test("a pin in another realm opens by its own id over its workspace's Home", async function (assert) {
    await visitWithFavorites([pinnedRealmURL]);
    await waitUntil(() => findAll(DESK_PINS).length === 4);

    await click('[data-test-pinned-card="@cardstack/catalog/glossary"]');

    assert.deepEqual(
      openedStack(),
      [[`${pinnedRealmURL}index`, '@cardstack/catalog/glossary']],
      'a prefix pin keeps its prefix, and the stack is the workspace the desk is for',
    );
  });

  test("a pin in a realm the app hasn't loaded is found and drawn with one search for each of its titles and previews", async function (assert) {
    const elsewhereRealmURL = 'http://test-realm/testuser/elsewhere/';
    // Readable by anyone and not one of the user's realms, so the app
    // learns of it only by looking it up.
    const unlistedRealmURL = 'http://test-realm/testuser/unlisted/';
    await setupAcceptanceTestRealm({
      realmURL: unlistedRealmURL,
      mockMatrixUtils,
      permissions: { '*': ['read'] },
      contents: {
        'realm.json': realmConfigCardJSON({ name: 'Unlisted' }),
        'notes.json': cardJSON('Notes'),
      },
    });
    withholdRealmSession(unlistedRealmURL);
    await setupAcceptanceTestRealm({
      realmURL: elsewhereRealmURL,
      mockMatrixUtils,
      permissions: {
        '@testuser:localhost': ['read', 'write', 'realm-owner'],
      },
      contents: {
        'realm.json': realmConfigCardJSON({ name: 'Elsewhere Workspace' }),
        'index.json': workspaceIndexJSON({
          'entryPoints.0': { links: { self: `${unlistedRealmURL}notes` } },
        }),
      },
    });
    mockMatrixUtils.setActiveRealms([
      realmURL,
      pinnedRealmURL,
      unpinnedRealmURL,
      catalogRealmURL,
      elsewhereRealmURL,
    ]);

    // The pinned cards' searches, by the realms each names.
    let pinnedCardSearches: string[][] = [];
    let { virtualNetwork } = getService('network');
    let recordPinnedCardSearches = async (request: Request) => {
      if (request.url.endsWith('/_federated-search')) {
        let body = await request.clone().json();
        if ((body.cardUrls ?? []).includes(`${unlistedRealmURL}notes.json`)) {
          pinnedCardSearches.push(body.realms ?? []);
        }
      }
      return null;
    };
    virtualNetwork.mount(recordPinnedCardSearches, { prepend: true });
    try {
      await visitWithFavorites([elsewhereRealmURL], () => {
        // Indexing its cards can already have taught the app the realm, so
        // it's forgotten here, and only the search's lookup can find it again.
        let realmService = getService('realm') as RealmService;
        realmService.removeRealm(unlistedRealmURL);
        assert.strictEqual(
          realmService.realmOf(rri(`${unlistedRealmURL}notes`)),
          undefined,
          "the pin's realm isn't known when the desk first searches",
        );
      });
      let pins =
        '[data-test-favorites-list] [data-test-workspace="Elsewhere Workspace"] [data-test-pinned-card]';
      await waitUntil(() => findAll(pins).length === 1);

      assert
        .dom(pins)
        .hasAttribute('data-test-pinned-card', `${unlistedRealmURL}notes`);
      assert.dom(pins).hasAttribute('aria-label', 'Open Notes');
      assert.deepEqual(
        pinnedCardSearches,
        [[unlistedRealmURL], [unlistedRealmURL]],
        "the pin's titles and previews are each searched once, in its own realm",
      );
    } finally {
      virtualNetwork.unmount(recordPinnedCardSearches);
    }
  });

  test("a pin whose realm doesn't answer doesn't hold back the desk's other pins, widens no search, and isn't looked up again on a refresh", async function (assert) {
    const nowhereRealmURL = 'http://test-realm/testuser/nowhere/';
    await mainRealm.write('notes.json', JSON.stringify(cardJSON('Notes')));
    await mainRealm.write(
      'index.json',
      JSON.stringify(
        workspaceIndexJSON({
          'entryPoints.0': { links: { self: './notes' } },
          'entryPoints.1': { links: { self: `${nowhereRealmURL}notes` } },
        }),
      ),
    );

    let pins =
      '[data-test-favorites-list] [data-test-workspace="Workspace A"] [data-test-pinned-card]';
    let lookups = 0;
    let drawnDuringLookup = false;
    // The pinned cards' searches, by the realms each names.
    let pinnedCardSearches: string[][] = [];
    let { virtualNetwork } = getService('network');
    let noRealmAnswers = async (request: Request) => {
      if (request.url.startsWith(nowhereRealmURL)) {
        if (request.method === 'HEAD') {
          let isFirstLookup = ++lookups === 1;
          // The first lookup answers only once the other pin is drawn, or
          // after five seconds.
          for (let i = 0; isFirstLookup && i < 100 && !drawnDuringLookup; i++) {
            drawnDuringLookup = findAll(pins).length === 1;
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
        }
        return new Response(null, { status: 404 });
      }
      if (request.url.endsWith('/_federated-search')) {
        let body = await request.clone().json();
        if ((body.cardUrls ?? []).includes(`${realmURL}notes.json`)) {
          pinnedCardSearches.push(body.realms ?? []);
        }
      }
      return null;
    };
    virtualNetwork.mount(noRealmAnswers, { prepend: true });
    try {
      await visitWithFavorites([realmURL]);
      await waitUntil(() => findAll(pins).length === 1);
      await settled();
      assert.true(
        drawnDuringLookup,
        "the other pin is drawn while the pin's realm is looked up",
      );
      let lookupsBefore = lookups;
      let searchesBefore = pinnedCardSearches.length;

      await mainRealm.write(
        'notes.json',
        JSON.stringify(cardJSON('Notes', 'Edited')),
      );
      await settled();

      assert
        .dom(pins)
        .hasAttribute('data-test-pinned-card', `${realmURL}notes`);
      assert.strictEqual(
        lookupsBefore,
        1,
        "the desk's two searches share one lookup of the pin's realm",
      );
      assert.true(
        pinnedCardSearches.length > searchesBefore,
        'the edit searched the pins again',
      );
      assert.strictEqual(
        lookups,
        lookupsBefore,
        "the pin's realm isn't looked up again",
      );
      assert.deepEqual(
        [...new Set(pinnedCardSearches.map((realms) => realms.join(' ')))],
        [realmURL],
        'every search names only the realm that answered',
      );
    } finally {
      virtualNetwork.unmount(noRealmAnswers);
    }
  });

  // The test realms index a card's data and render it in one pass, where a
  // failed render fails the data too. These set a card's renderings by hand
  // to the states a separate render can leave them in.
  async function failRenderingsOf(cardURL: string) {
    await query(await getDbAdapter(), [
      `UPDATE prerendered_html SET error_doc =`,
      param(JSON.stringify({ message: 'Render failed', status: 500 })),
      `WHERE url =`,
      param(`${cardURL}.json`),
    ]);
  }

  async function dropRenderingsOf(cardURL: string) {
    await query(await getDbAdapter(), [
      `DELETE FROM prerendered_html WHERE url =`,
      param(`${cardURL}.json`),
    ]);
  }

  function deskPin(workspaceName: string, cardId: string) {
    return `[data-test-favorites-list] [data-test-workspace="${workspaceName}"] [data-test-pinned-card="${cardId}"]`;
  }

  test('a pinned card whose render failed keeps its spot with a placeholder of its title and type icon, and opens its card', async function (assert) {
    const pins =
      '[data-test-favorites-list] [data-test-workspace="Workspace A"] [data-test-pinned-card]';
    const roadmap = deskPin('Workspace A', `${realmURL}roadmap`);
    await mainRealm.write('roadmap.json', JSON.stringify(cardJSON('Roadmap')));
    await mainRealm.write('notes.json', JSON.stringify(cardJSON('Notes')));
    await mainRealm.write(
      'index.json',
      JSON.stringify(
        workspaceIndexJSON({
          'entryPoints.0': { links: { self: './roadmap' } },
          'entryPoints.1': { links: { self: './notes' } },
        }),
      ),
    );
    await failRenderingsOf(`${realmURL}roadmap`);
    await visitWithFavorites([realmURL]);
    await waitUntil(() => findAll(pins).length === 2);

    assert.deepEqual(
      findAll(pins).map((el) => el.getAttribute('aria-label')),
      ['Open Roadmap', 'Open Notes'],
      'the pin keeps its place in the workspace order',
    );
    assert
      .dom(`${roadmap} [data-test-pinned-card-placeholder-title]`)
      .hasText('Roadmap');
    assert.dom(`${roadmap} [data-test-pinned-card-placeholder-icon]`).exists();
    assert
      .dom(`${roadmap} [data-test-pinned-card-preview]`)
      .doesNotExist('its last rendering is not drawn');
    assert
      .dom(
        `${deskPin('Workspace A', `${realmURL}notes`)} [data-test-pinned-card-preview]`,
      )
      .exists('a pin with a rendering draws it');

    await click(roadmap);

    assert.deepEqual(openedStack(), [
      [`${realmURL}index`, `${realmURL}roadmap`],
    ]);
  });

  test('a pinned card with no rendering yet shows a placeholder until its preview is rendered', async function (assert) {
    const notes = deskPin('Workspace A', `${realmURL}notes`);
    await mainRealm.write('notes.json', JSON.stringify(cardJSON('Notes')));
    await mainRealm.write(
      'index.json',
      JSON.stringify(
        workspaceIndexJSON({
          'entryPoints.0': { links: { self: './notes' } },
        }),
      ),
    );
    await dropRenderingsOf(`${realmURL}notes`);
    await visitWithFavorites([realmURL]);
    await waitFor(`${notes} [data-test-pinned-card-placeholder]`);

    assert
      .dom(`${notes} [data-test-pinned-card-placeholder-title]`)
      .hasText('Notes');

    // Any change to the card renders it again.
    await mainRealm.write(
      'notes.json',
      JSON.stringify(cardJSON('Notes', 'Weekly')),
    );
    await waitFor(`${notes} [data-test-pinned-card-preview]`);

    assert.dom(`${notes} [data-test-pinned-card-placeholder]`).doesNotExist();
  });

  test("while the pinned cards' titles can't be searched, the desk draws the pins whose previews loaded", async function (assert) {
    const pins =
      '[data-test-favorites-list] [data-test-workspace="Workspace A"] [data-test-pinned-card]';
    await mainRealm.write('roadmap.json', JSON.stringify(cardJSON('Roadmap')));
    await mainRealm.write('notes.json', JSON.stringify(cardJSON('Notes')));
    await mainRealm.write(
      'index.json',
      JSON.stringify(
        workspaceIndexJSON({
          'entryPoints.0': { links: { self: './roadmap' } },
          'entryPoints.1': { links: { self: './notes' } },
        }),
      ),
    );
    await failRenderingsOf(`${realmURL}roadmap`);
    let { virtualNetwork } = getService('network') as NetworkService;
    let failing = true;
    // No realm state fails the title search alone while the renderings
    // search, on the same endpoint, succeeds.
    let failTitleSearch = async (request: Request) => {
      if (
        !failing ||
        request.method !== 'QUERY' ||
        !request.url.endsWith('/_federated-search')
      ) {
        return null;
      }
      let body = await request.clone().text();
      return body.includes('item.cardTitle')
        ? new Response(
            JSON.stringify({
              errors: [{ status: 500, title: 'Search failed' }],
            }),
            { status: 500 },
          )
        : null;
    };
    virtualNetwork.mount(failTitleSearch, { prepend: true });
    try {
      await visitWithFavorites([realmURL]);
      await waitFor(
        `${deskPin('Workspace A', `${realmURL}notes`)} [data-test-pinned-card-preview]`,
      );

      assert.deepEqual(
        findAll(pins).map((el) => el.getAttribute('aria-label')),
        ['Open pinned card in Workspace A'],
        'only the pin with a preview is drawn, without its title',
      );

      failing = false;
      await mainRealm.write('other.json', JSON.stringify(cardJSON('Other')));
      await waitUntil(() => findAll(pins).length === 2);

      assert.deepEqual(
        findAll(pins).map((el) => el.getAttribute('aria-label')),
        ['Open Roadmap', 'Open Notes'],
        'once the search answers, every pin is drawn with its title',
      );
    } finally {
      virtualNetwork.unmount(failTitleSearch);
    }
  });

  const PIN = '[data-test-boxel-menu-item-text="Pin to Workspace"]';
  const UNPIN = '[data-test-boxel-menu-item-text="Unpin from Workspace"]';
  const COPY_URL = '[data-test-boxel-menu-item-text="Copy Card URL"]';
  const WORKSPACE_A_PINS =
    '[data-test-favorites-list] [data-test-workspace="Workspace A"] [data-test-pinned-card]';

  async function openCardMenu(cardId: string) {
    await click(
      `[data-test-stack-card="${cardId}"] [data-test-more-options-button]`,
    );
    await waitFor(COPY_URL);
  }

  const FAILURE_TOAST =
    '[data-test-action-failure-toaster] [data-test-pretui-toast-item]';
  const COPY_DETAILS = `${FAILURE_TOAST} [data-test-pretui-toast-action]`;

  // Records what is copied instead of writing the clipboard, until restored.
  // With `fail` set, a copy is refused, as a browser does without permission.
  function stubClipboard() {
    let clipboard = navigator.clipboard;
    let stub = {
      copied: [] as string[],
      fail: false,
      restore() {
        delete (clipboard as { writeText?: unknown }).writeText;
      },
    };
    clipboard.writeText = async (text: string) => {
      if (stub.fail) {
        throw new Error('clipboard refused');
      }
      stub.copied.push(text);
    };
    return stub;
  }

  // Fails every save of the Workspace card until the returned function runs.
  function failWorkspaceSaves(status = 500) {
    let { virtualNetwork } = getService('network') as NetworkService;
    let failIndexSave = async (request: Request) =>
      request.method === 'PATCH' &&
      request.url.replace(/\.json$/, '') === `${realmURL}index`
        ? new Response(
            JSON.stringify({
              errors: [{ status, title: 'Save failed' }],
            }),
            { status },
          )
        : null;
    virtualNetwork.mount(failIndexSave, { prepend: true });
    return () => virtualNetwork.unmount(failIndexSave);
  }

  async function openDashboard(favorites: string[]) {
    (getService('matrix-service') as MatrixService).workspaceFavorites =
      favorites;
    await click('[data-test-workspace-chooser-toggle]');
    await waitFor('[data-test-dashboard]');
  }

  // Records the realms each pins search names, until `stopRecording` is called.
  function recordPinSearches() {
    let searches: string[][] = [];
    let { virtualNetwork } = getService('network');
    let record = async (request: Request) => {
      if (request.url.endsWith('/_federated-search')) {
        let body = await request.clone().json();
        if (JSON.stringify(body).includes('item.entryPoints')) {
          searches.push([...(body.realms ?? [])].sort());
        }
      }
      return null;
    };
    virtualNetwork.mount(record, { prepend: true });
    return {
      searches,
      stopRecording: () => virtualNetwork.unmount(record),
    };
  }

  test("two desks' pins are read with one search", async function (assert) {
    await mainRealm.write('notes.json', JSON.stringify(cardJSON('Notes')));
    await mainRealm.write(
      'index.json',
      JSON.stringify(
        workspaceIndexJSON({
          'entryPoints.0': { links: { self: './notes' } },
        }),
      ),
    );
    let { searches, stopRecording } = recordPinSearches();
    try {
      await visitWithFavorites([realmURL, pinnedRealmURL]);
      await waitUntil(
        () =>
          findAll(DESK_PINS).length === 4 &&
          findAll(WORKSPACE_A_PINS).length === 1,
      );

      assert.deepEqual(
        searches.filter((realms) => realms.length !== 2),
        [],
        'no search reads one desk alone',
      );
      assert.deepEqual(
        searches[0],
        [pinnedRealmURL, realmURL].sort(),
        'one search reads both desks',
      );
    } finally {
      stopRecording();
    }
  });

  test('a deleted workspace is left out of the pins search, so the other desks keep their pins', async function (assert) {
    await mainRealm.write('notes.json', JSON.stringify(cardJSON('Notes')));
    await mainRealm.write(
      'index.json',
      JSON.stringify(
        workspaceIndexJSON({
          'entryPoints.0': { links: { self: './notes' } },
        }),
      ),
    );
    await visitWithFavorites([realmURL, pinnedRealmURL]);
    await waitUntil(
      () =>
        findAll(DESK_PINS).length === 4 &&
        findAll(WORKSPACE_A_PINS).length === 1,
    );

    // The server refuses a whole search that names a deleted realm. A realm
    // deleted elsewhere leaves the list but keeps its session in this tab.
    let { virtualNetwork } = getService('network');
    let refuseDeletedRealm = async (request: Request) => {
      if (!request.url.endsWith('/_federated-search')) {
        return null;
      }
      let body = await request.clone().json();
      return (body.realms ?? []).includes(pinnedRealmURL)
        ? new Response(
            JSON.stringify({
              errors: [{ status: 404, title: 'Realms not found' }],
            }),
            { status: 404 },
          )
        : null;
    };
    virtualNetwork.mount(refuseDeletedRealm, { prepend: true });
    let { searches, stopRecording } = recordPinSearches();
    try {
      let realmServer = getService('realm-server');
      await realmServer.setAvailableRealmIdentifiers(
        realmServer.userRealmIdentifiers.filter(
          (realm) => realm !== ri(pinnedRealmURL),
        ),
      );
      (getService('matrix-service') as MatrixService).workspaceFavorites = [
        realmURL,
        unpinnedRealmURL,
      ];
      await waitUntil(() =>
        searches.some((realms) => realms.includes(unpinnedRealmURL)),
      );
      await settled();

      assert.deepEqual(
        searches.filter((realms) => realms.includes(pinnedRealmURL)),
        [],
        'the deleted workspace is not searched',
      );
      assert
        .dom(WORKSPACE_A_PINS)
        .exists({ count: 1 }, "the other workspace's desk keeps its pin");
    } finally {
      stopRecording();
      virtualNetwork.unmount(refuseDeletedRealm);
    }
  });

  test('a workspace whose pins search fails leaves the other desks their pins, and one search reads them all once it answers again', async function (assert) {
    await mainRealm.write('notes.json', JSON.stringify(cardJSON('Notes')));
    await mainRealm.write(
      'index.json',
      JSON.stringify(
        workspaceIndexJSON({
          'entryPoints.0': { links: { self: './notes' } },
        }),
      ),
    );
    let { virtualNetwork } = getService('network');
    let failPinnedRealm = async (request: Request) => {
      if (!request.url.endsWith('/_federated-search')) {
        return null;
      }
      let body = await request.clone().json();
      return JSON.stringify(body).includes('item.entryPoints') &&
        (body.realms ?? []).includes(pinnedRealmURL)
        ? new Response(
            JSON.stringify({
              errors: [{ status: 500, title: 'Internal Server Error' }],
            }),
            { status: 500 },
          )
        : null;
    };
    virtualNetwork.mount(failPinnedRealm, { prepend: true });
    let { searches, stopRecording } = recordPinSearches();
    try {
      await visitWithFavorites([realmURL, pinnedRealmURL]);
      await waitUntil(() => findAll(WORKSPACE_A_PINS).length === 1);
      await settled();

      assert.true(
        searches.some((realms) => realms.length === 2),
        'both desks were read with one search first',
      );
      assert
        .dom(WORKSPACE_A_PINS)
        .exists({ count: 1 }, "the healthy workspace's desk keeps its pin");
      assert.dom(DESK_PINS).doesNotExist('the failing workspace has no pins');

      virtualNetwork.unmount(failPinnedRealm);
      (getService('matrix-service') as MatrixService).workspaceFavorites = [
        realmURL,
        pinnedRealmURL,
        unpinnedRealmURL,
      ];
      await waitUntil(() => findAll(DESK_PINS).length === 4);
      await settled();

      assert.true(
        searches.some((realms) => realms.length === 3),
        'once it answers, one search reads every desk again',
      );
      assert.dom(WORKSPACE_A_PINS).exists({ count: 1 });
    } finally {
      stopRecording();
      virtualNetwork.unmount(failPinnedRealm);
    }
  });

  test('a workspace the one search leaves out while the others answer is read on its own', async function (assert) {
    await mainRealm.write('notes.json', JSON.stringify(cardJSON('Notes')));
    await mainRealm.write(
      'index.json',
      JSON.stringify(
        workspaceIndexJSON({
          'entryPoints.0': { links: { self: './notes' } },
        }),
      ),
    );
    // As the server answers when one realm fails to mount or search and the
    // others answer: a success that leaves that realm out and is marked
    // incomplete.
    let { virtualNetwork } = getService('network');
    let leaveOutPinnedRealm = async (request: Request) => {
      if (!request.url.endsWith('/_federated-search')) {
        return null;
      }
      let body = await request.clone().json();
      let realms: string[] = body.realms ?? [];
      if (
        !JSON.stringify(body).includes('item.entryPoints') ||
        realms.length < 2 ||
        !realms.includes(pinnedRealmURL)
      ) {
        return null;
      }
      let response = await virtualNetwork.fetch(
        new Request(request.url, {
          method: request.method,
          headers: request.headers,
          body: JSON.stringify({
            ...body,
            realms: realms.filter((realm) => realm !== pinnedRealmURL),
          }),
        }),
      );
      let doc = await response.json();
      doc.meta = { ...doc.meta, incomplete: true };
      return new Response(JSON.stringify(doc), {
        status: 200,
        headers: response.headers,
      });
    };
    virtualNetwork.mount(leaveOutPinnedRealm, { prepend: true });
    let { searches, stopRecording } = recordPinSearches();
    try {
      await visitWithFavorites([realmURL, pinnedRealmURL]);
      await waitUntil(
        () =>
          findAll(DESK_PINS).length === 4 &&
          findAll(WORKSPACE_A_PINS).length === 1,
      );
      await settled();

      assert.true(
        searches.some((realms) => realms.length === 2),
        'both desks were read with one search first',
      );
      assert.true(
        searches.some(
          (realms) => realms.length === 1 && realms[0] === pinnedRealmURL,
        ),
        'the workspace left out is read on its own',
      );
      assert.dom(DESK_PINS).exists({ count: 4 });
      assert.dom(WORKSPACE_A_PINS).exists({ count: 1 });
    } finally {
      stopRecording();
      virtualNetwork.unmount(leaveOutPinnedRealm);
    }
  });

  test('a workspace a refresh leaves out after its Workspace card changes is read on its own', async function (assert) {
    await mainRealm.write('notes.json', JSON.stringify(cardJSON('Notes')));
    await mainRealm.write('plans.json', JSON.stringify(cardJSON('Plans')));
    await mainRealm.write(
      'index.json',
      JSON.stringify(
        workspaceIndexJSON({
          'entryPoints.0': { links: { self: './notes' } },
        }),
      ),
    );
    await visitWithFavorites([realmURL, pinnedRealmURL]);
    await waitUntil(
      () =>
        findAll(DESK_PINS).length === 4 &&
        findAll(WORKSPACE_A_PINS).length === 1,
    );

    // As the server answers a search of one realm that fails to mount or
    // search: a success with no rows, no per-realm totals, marked incomplete.
    let { virtualNetwork } = getService('network');
    let leftOut = false;
    let leaveOutRealmOnce = async (request: Request) => {
      if (leftOut || !request.url.endsWith('/_federated-search')) {
        return null;
      }
      let body = await request.clone().json();
      let realms: string[] = body.realms ?? [];
      if (
        !JSON.stringify(body).includes('item.entryPoints') ||
        realms.length !== 1 ||
        realms[0] !== realmURL
      ) {
        return null;
      }
      leftOut = true;
      return new Response(
        JSON.stringify({
          data: [],
          meta: { page: { total: 0 }, incomplete: true },
        }),
        {
          status: 200,
          headers: { 'content-type': SupportedMimeType.CardJson },
        },
      );
    };
    virtualNetwork.mount(leaveOutRealmOnce, { prepend: true });
    let { searches, stopRecording } = recordPinSearches();
    try {
      await mainRealm.write(
        'index.json',
        JSON.stringify(
          workspaceIndexJSON({
            'entryPoints.0': { links: { self: './notes' } },
            'entryPoints.1': { links: { self: './plans' } },
          }),
        ),
      );
      await waitUntil(() => findAll(WORKSPACE_A_PINS).length === 2);
      await settled();

      assert.true(leftOut, 'the refresh left the workspace out');
      assert.true(
        searches.filter(
          (realms) => realms.length === 1 && realms[0] === realmURL,
        ).length >= 2,
        'the workspace left out is then read on its own',
      );
      assert.dom(WORKSPACE_A_PINS).exists({ count: 2 });
      assert.dom(DESK_PINS).exists({ count: 4 });
    } finally {
      stopRecording();
      virtualNetwork.unmount(leaveOutRealmOnce);
    }
  });

  test("a workspace added once the desks' pins are read whose search fails never takes the other desks' pins", async function (assert) {
    await mainRealm.write('notes.json', JSON.stringify(cardJSON('Notes')));
    await mainRealm.write(
      'index.json',
      JSON.stringify(
        workspaceIndexJSON({
          'entryPoints.0': { links: { self: './notes' } },
        }),
      ),
    );
    await visitWithFavorites([realmURL, pinnedRealmURL]);
    await waitUntil(
      () =>
        findAll(DESK_PINS).length === 4 &&
        findAll(WORKSPACE_A_PINS).length === 1,
    );

    let { virtualNetwork } = getService('network');
    let failUnpinnedRealm = async (request: Request) => {
      if (!request.url.endsWith('/_federated-search')) {
        return null;
      }
      let body = await request.clone().json();
      return JSON.stringify(body).includes('item.entryPoints') &&
        (body.realms ?? []).includes(unpinnedRealmURL)
        ? new Response(
            JSON.stringify({
              errors: [{ status: 500, title: 'Internal Server Error' }],
            }),
            { status: 500 },
          )
        : null;
    };
    virtualNetwork.mount(failUnpinnedRealm, { prepend: true });
    // Notes whether either desk ever loses its pins, however briefly.
    let pinsLost = false;
    let observer = new MutationObserver(() => {
      if (
        findAll(DESK_PINS).length !== 4 ||
        findAll(WORKSPACE_A_PINS).length !== 1
      ) {
        pinsLost = true;
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
    let { searches, stopRecording } = recordPinSearches();
    try {
      (getService('matrix-service') as MatrixService).workspaceFavorites = [
        realmURL,
        pinnedRealmURL,
        unpinnedRealmURL,
      ];
      await waitUntil(() =>
        searches.some((realms) => realms.includes(unpinnedRealmURL)),
      );
      await settled();

      assert.false(pinsLost, 'the other desks keep their pins throughout');
      assert.strictEqual(
        searches.filter((realms) => realms.length === 3).length,
        1,
        'the failed search of every desk is not tried again right away',
      );
      assert.dom(DESK_PINS).exists({ count: 4 });
      assert.dom(WORKSPACE_A_PINS).exists({ count: 1 });
    } finally {
      observer.disconnect();
      stopRecording();
      virtualNetwork.unmount(failUnpinnedRealm);
    }
  });

  test('when the search that adds a workspace to the one search fails, the desks keep their pins while each workspace is read on its own', async function (assert) {
    await mainRealm.write('notes.json', JSON.stringify(cardJSON('Notes')));
    await mainRealm.write(
      'index.json',
      JSON.stringify(
        workspaceIndexJSON({
          'entryPoints.0': { links: { self: './notes' } },
        }),
      ),
    );
    await visitWithFavorites([realmURL, pinnedRealmURL]);
    await waitUntil(
      () =>
        findAll(DESK_PINS).length === 4 &&
        findAll(WORKSPACE_A_PINS).length === 1,
    );

    // Each workspace's own search answers, and only the search reading all
    // three fails.
    let { virtualNetwork } = getService('network');
    let failSearchOfThree = async (request: Request) => {
      if (!request.url.endsWith('/_federated-search')) {
        return null;
      }
      let body = await request.clone().json();
      return JSON.stringify(body).includes('item.entryPoints') &&
        (body.realms ?? []).length === 3
        ? new Response(
            JSON.stringify({
              errors: [{ status: 500, title: 'Internal Server Error' }],
            }),
            { status: 500 },
          )
        : null;
    };
    virtualNetwork.mount(failSearchOfThree, { prepend: true });
    // Notes whether either desk ever loses its pins, however briefly.
    let pinsLost = false;
    let observer = new MutationObserver(() => {
      if (
        findAll(DESK_PINS).length !== 4 ||
        findAll(WORKSPACE_A_PINS).length !== 1
      ) {
        pinsLost = true;
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
    let { searches, stopRecording } = recordPinSearches();
    try {
      (getService('matrix-service') as MatrixService).workspaceFavorites = [
        realmURL,
        pinnedRealmURL,
        unpinnedRealmURL,
      ];
      await waitUntil(() => searches.some((realms) => realms.length === 3));
      await settled();

      assert.false(pinsLost, 'the other desks keep their pins throughout');
      assert.true(
        searches.some(
          (realms) => realms.length === 1 && realms[0] === unpinnedRealmURL,
        ),
        'the new workspace is read on its own once the search of every desk fails',
      );
      assert.dom(DESK_PINS).exists({ count: 4 });
      assert.dom(WORKSPACE_A_PINS).exists({ count: 1 });
    } finally {
      observer.disconnect();
      stopRecording();
      virtualNetwork.unmount(failSearchOfThree);
    }
  });

  test("a card's menu offers its pin in a workspace the user can write to but doesn't list", async function (assert) {
    await mainRealm.write('notes.json', JSON.stringify(cardJSON('Notes')));
    await mainRealm.write(
      'index.json',
      JSON.stringify(
        workspaceIndexJSON({
          'entryPoints.0': { links: { self: './notes' } },
        }),
      ),
    );
    mockMatrixUtils.setActiveRealms([
      pinnedRealmURL,
      unpinnedRealmURL,
      catalogRealmURL,
    ]);
    await visitOperatorMode({
      stacks: [[{ id: `${realmURL}notes`, format: 'isolated' }]],
    });

    await openCardMenu(`${realmURL}notes`);
    await waitFor(UNPIN);
    assert.dom(UNPIN).exists();
  });

  test("a desk reads its pins from the search its workspace's card menus made", async function (assert) {
    await mainRealm.write('notes.json', JSON.stringify(cardJSON('Notes')));
    await mainRealm.write(
      'index.json',
      JSON.stringify(
        workspaceIndexJSON({
          'entryPoints.0': { links: { self: './notes' } },
        }),
      ),
    );
    let { searches, stopRecording } = recordPinSearches();
    try {
      await visitOperatorMode({
        stacks: [[{ id: `${realmURL}notes`, format: 'isolated' }]],
      });
      await openCardMenu(`${realmURL}notes`);
      await waitFor(UNPIN);
      await settled();
      let menuSearches = searches.length;

      await openDashboard([realmURL]);
      await waitUntil(() => findAll(WORKSPACE_A_PINS).length === 1);

      assert.true(menuSearches > 0, "the menu searched for the card's pins");
      assert.deepEqual(
        searches.slice(menuSearches),
        [],
        "the desk doesn't search again",
      );
    } finally {
      stopRecording();
    }
  });

  test("a card's menu pins it to its workspace, and its desk shows it without a reload", async function (assert) {
    await mainRealm.write('notes.json', JSON.stringify(cardJSON('Notes')));
    await mainRealm.write('index.json', JSON.stringify(workspaceIndexJSON({})));
    await visitOperatorMode({
      stacks: [[{ id: `${realmURL}notes`, format: 'isolated' }]],
    });

    await openCardMenu(`${realmURL}notes`);
    await waitFor(PIN);
    assert.dom(UNPIN).doesNotExist();
    await click(PIN);

    await openDashboard([realmURL]);
    await waitUntil(() => findAll(WORKSPACE_A_PINS).length === 1);
    assert
      .dom(WORKSPACE_A_PINS)
      .hasAttribute('data-test-pinned-card', `${realmURL}notes`);
  });

  test("pinning a card keeps the workspace's other pins, even one whose card is missing", async function (assert) {
    await mainRealm.write('notes.json', JSON.stringify(cardJSON('Notes')));
    await mainRealm.write('roadmap.json', JSON.stringify(cardJSON('Roadmap')));
    await mainRealm.write(
      'index.json',
      JSON.stringify(
        workspaceIndexJSON({
          'entryPoints.0': { links: { self: './roadmap' } },
          'entryPoints.1': { links: { self: './missing' } },
        }),
      ),
    );
    await visitOperatorMode({
      stacks: [[{ id: `${realmURL}notes`, format: 'isolated' }]],
    });

    await openCardMenu(`${realmURL}notes`);
    await waitFor(PIN);
    await click(PIN);
    // The menu offers Unpin once the saved pin is indexed.
    await openCardMenu(`${realmURL}notes`);
    await waitFor(UNPIN);

    let source = await (
      await (getService('network') as NetworkService).authedFetch(
        `${realmURL}index.json`,
        { headers: { Accept: SupportedMimeType.CardSource } },
      )
    ).json();
    let relationships = source.data.relationships;
    assert.deepEqual(
      [0, 1, 2].map((i) => relationships[`entryPoints.${i}`]?.links?.self),
      ['./roadmap', './missing', './notes'],
    );
  });

  test("a pinned card's menu unpins it, and its desk drops it without a reload", async function (assert) {
    await mainRealm.write('notes.json', JSON.stringify(cardJSON('Notes')));
    await mainRealm.write(
      'index.json',
      JSON.stringify(
        workspaceIndexJSON({
          'entryPoints.0': { links: { self: './notes' } },
        }),
      ),
    );
    await visitWithFavorites([realmURL]);
    await waitUntil(() => findAll(WORKSPACE_A_PINS).length === 1);
    await click(`[data-test-pinned-card="${realmURL}notes"]`);

    await openCardMenu(`${realmURL}notes`);
    await waitFor(UNPIN);
    assert.dom(PIN).doesNotExist();
    await click(UNPIN);

    await openDashboard([realmURL]);
    await waitFor(
      '[data-test-favorites-list] [data-test-workspace="Workspace A"]',
    );
    await waitUntil(() => findAll(WORKSPACE_A_PINS).length === 0);
    assert.dom(WORKSPACE_A_PINS).doesNotExist();
  });

  async function savedPins(count: number, card = 'index') {
    let source = await (
      await (getService('network') as NetworkService).authedFetch(
        `${realmURL}${card}.json`,
        { headers: { Accept: SupportedMimeType.CardSource } },
      )
    ).json();
    let relationships = source.data.relationships ?? {};
    return [...Array(count).keys()].map(
      (i) => relationships[`entryPoints.${i}`]?.links?.self,
    );
  }

  test('unpinning removes a pin whose card fails to load', async function (assert) {
    await mainRealm.write('roadmap.json', JSON.stringify(cardJSON('Roadmap')));
    await mainRealm.write(
      'broken.json',
      JSON.stringify({
        data: {
          meta: { adoptsFrom: { module: './no-such-module', name: 'Nothing' } },
        },
      }),
    );
    await mainRealm.write(
      'index.json',
      JSON.stringify(
        workspaceIndexJSON({
          'entryPoints.0': { links: { self: './roadmap' } },
          'entryPoints.1': { links: { self: './broken' } },
        }),
      ),
    );
    await visitOperatorMode({
      stacks: [[{ id: `${realmURL}roadmap`, format: 'isolated' }]],
    });

    let { toolContext } = getService('tool-service');
    await new SetWorkspacePinTool(toolContext).execute({
      cardId: `${realmURL}broken`,
      pinned: false,
    });

    assert.deepEqual(await savedPins(2), ['./roadmap', undefined]);
  });

  test("a pin that can't be saved reports the failure, and trying again saves it", async function (assert) {
    await mainRealm.write('notes.json', JSON.stringify(cardJSON('Notes')));
    await mainRealm.write('index.json', JSON.stringify(workspaceIndexJSON({})));
    await visitOperatorMode({
      stacks: [[{ id: `${realmURL}notes`, format: 'isolated' }]],
    });
    let { virtualNetwork } = getService('network') as NetworkService;
    let failing = true;
    let failIndexSave = async (request: Request) =>
      failing &&
      request.method === 'PATCH' &&
      request.url.replace(/\.json$/, '') === `${realmURL}index`
        ? new Response(
            JSON.stringify({
              errors: [{ status: 500, title: 'Save failed' }],
            }),
            { status: 500 },
          )
        : null;
    virtualNetwork.mount(failIndexSave, { prepend: true });
    try {
      let { toolContext } = getService('tool-service');
      await assert.rejects(
        new SetWorkspacePinTool(toolContext).execute({
          cardId: `${realmURL}notes`,
          pinned: true,
        }),
        /couldn't be saved/,
      );

      failing = false;
      await new SetWorkspacePinTool(toolContext).execute({
        cardId: `${realmURL}notes`,
        pinned: true,
      });
      assert.deepEqual(await savedPins(1), ['./notes']);
    } finally {
      virtualNetwork.unmount(failIndexSave);
    }
  });

  test("a card's menu shows why a pin couldn't be saved", async function (assert) {
    await mainRealm.write('notes.json', JSON.stringify(cardJSON('Notes')));
    await mainRealm.write('index.json', JSON.stringify(workspaceIndexJSON({})));
    await visitOperatorMode({
      stacks: [[{ id: `${realmURL}notes`, format: 'isolated' }]],
    });
    let restoreSaves = failWorkspaceSaves();
    try {
      await openCardMenu(`${realmURL}notes`);
      await waitFor(PIN);
      await click(PIN);

      await waitFor(FAILURE_TOAST);
      assert
        .dom('[data-test-action-failure-toaster]')
        .hasAttribute(
          'aria-label',
          'Notifications',
          'the region holds more than failures, so its name is general',
        );
      assert.dom(FAILURE_TOAST).exists({ count: 1 });
      assert
        .dom(FAILURE_TOAST)
        .containsText('Pin to Workspace failed for Notes');
      assert
        .dom(FAILURE_TOAST)
        .containsText('Something went wrong. Try again.');
      // The error itself, which can hold a server's stack trace, is only logged.
      assert.dom(FAILURE_TOAST).doesNotContainText('HTTP 500');
      assert.dom(FAILURE_TOAST).doesNotContainText("couldn't be saved");
      // Trying again from the toast could repeat an action that isn't safe to
      // repeat, or undo a choice made since, so its one action copies.
      assert.dom(COPY_DETAILS).exists({ count: 1 });
      assert
        .dom(COPY_DETAILS)
        .hasText('Copy details', "the toast's one action is Copy details");
    } finally {
      restoreSaves();
    }
  });

  test("a failed action's toast copies the action, card, status and error message", async function (assert) {
    await mainRealm.write('notes.json', JSON.stringify(cardJSON('Notes')));
    await mainRealm.write('index.json', JSON.stringify(workspaceIndexJSON({})));
    await visitOperatorMode({
      stacks: [[{ id: `${realmURL}notes`, format: 'isolated' }]],
    });
    let restoreSaves = failWorkspaceSaves();
    let clipboard = stubClipboard();
    try {
      await openCardMenu(`${realmURL}notes`);
      await waitFor(PIN);
      await click(PIN);
      await waitFor(COPY_DETAILS);

      // A copy the browser refuses says so, and brings the failure back as it
      // was.
      clipboard.fail = true;
      await click(COPY_DETAILS);
      await waitFor(COPY_DETAILS);
      assert.dom(FAILURE_TOAST).exists({ count: 2 });
      assert
        .dom('[data-test-action-failure-toaster]')
        .containsText("Couldn't copy the details")
        .containsText('Allow clipboard access for this site, then try again.')
        .containsText('Pin to Workspace failed for Notes')
        .containsText('Something went wrong. Try again.');
      let refusal = findAll(FAILURE_TOAST).find((toast) =>
        toast.textContent?.includes("Couldn't copy the details"),
      );
      assert.strictEqual(
        refusal?.getAttribute('role'),
        'status',
        'the refusal waits rather than interrupting the failure it follows',
      );
      assert.strictEqual(refusal?.getAttribute('aria-live'), 'polite');
      assert.deepEqual(clipboard.copied, [], 'nothing was copied');

      clipboard.fail = false;
      await click(COPY_DETAILS);
      await waitUntil(() => clipboard.copied.length > 0);
      await waitUntil(() => findAll(FAILURE_TOAST).length === 1);
      assert
        .dom(`${FAILURE_TOAST} [data-test-pretui-toast-title]`)
        .hasText(
          'Details copied',
          'the confirmation replaces the refusal, and the failure is gone',
        );
      let [title, status, error, ...rest] = clipboard.copied[0]!.split('\n');
      assert.strictEqual(title, 'Pin to Workspace failed for Notes');
      assert.strictEqual(status, 'Status: 500');
      assert.ok(
        error!.startsWith(
          `Error: The pins of ${realmURL} couldn't be saved: Received HTTP 500`,
        ),
        `the error's message is copied (${error})`,
      );
      assert.deepEqual(rest, [], 'nothing follows the error message');
    } finally {
      clipboard.restore();
      restoreSaves();
    }
  });

  test("a card's menu says when a pin is refused for lack of permission", async function (assert) {
    await mainRealm.write('notes.json', JSON.stringify(cardJSON('Notes')));
    await mainRealm.write('index.json', JSON.stringify(workspaceIndexJSON({})));
    await visitOperatorMode({
      stacks: [[{ id: `${realmURL}notes`, format: 'isolated' }]],
    });
    let restoreSaves = failWorkspaceSaves(403);
    try {
      await openCardMenu(`${realmURL}notes`);
      await waitFor(PIN);
      await click(PIN);

      await waitFor(FAILURE_TOAST);
      assert
        .dom(FAILURE_TOAST)
        .containsText(
          "You don't have permission to change this workspace. Ask its owner for access.",
        );
    } finally {
      restoreSaves();
    }
  });

  test("a failed action's toast is dark, cuts a long title off on screen, fits the window, and keeps its buttons inside it", async function (assert) {
    let longTitle = Array(10)
      .fill(
        'Quarterly planning notes for the platform and design teams, with every open question',
      )
      .join(', ');
    await mainRealm.write('notes.json', JSON.stringify(cardJSON(longTitle)));
    await mainRealm.write('index.json', JSON.stringify(workspaceIndexJSON({})));
    await visitOperatorMode({
      stacks: [[{ id: `${realmURL}notes`, format: 'isolated' }]],
    });
    let restoreSaves = failWorkspaceSaves();
    try {
      await openCardMenu(`${realmURL}notes`);
      await waitFor(PIN);
      await click(PIN);
      await waitFor(FAILURE_TOAST);

      assert
        .dom('[data-test-action-failure-toaster]')
        .hasAttribute('data-theme', 'dark');
      // The whole title stays in the page, for assistive tech, but is cut off
      // on screen.
      assert
        .dom(`${FAILURE_TOAST} [data-test-pretui-toast-title]`)
        .hasText(`Pin to Workspace failed for ${longTitle}`);
      let title = document.querySelector(
        `${FAILURE_TOAST} [data-test-pretui-toast-title]`,
      ) as HTMLElement;
      // The height of every line, while only three show.
      let fullHeight = title.scrollHeight;
      assert.ok(
        fullHeight > title.clientHeight,
        'the title is cut off on screen',
      );
      assert.strictEqual(
        getComputedStyle(title).getPropertyValue('-webkit-line-clamp'),
        '3',
        'the title stops at three lines',
      );
      let toast = document
        .querySelector(FAILURE_TOAST)!
        .getBoundingClientRect();
      assert.ok(toast.top >= 0, "the toast's top is inside the window");
      assert.ok(
        toast.height <= window.innerHeight,
        'the toast is no taller than the window',
      );
      assert.ok(
        toast.width <= window.innerWidth,
        'the toast is no wider than the window',
      );
      for (let control of ['action', 'dismiss']) {
        let rect = document
          .querySelector(
            `${FAILURE_TOAST} [data-test-pretui-toast-${control}]`,
          )!
          .getBoundingClientRect();
        assert.ok(
          rect.left >= toast.left,
          `the ${control} control starts inside the toast`,
        );
        assert.ok(
          rect.right <= toast.right,
          `the ${control} control ends inside the toast`,
        );
        assert.ok(
          rect.top >= toast.top,
          `the ${control} control's top is inside the toast`,
        );
        assert.ok(
          rect.bottom <= toast.bottom,
          `the ${control} control's bottom is inside the toast`,
        );
      }

      // Without a line limit a title shows every line, as a Pret UI toast
      // that sets none does.
      let toaster = document.querySelector(
        '[data-test-action-failure-toaster]',
      ) as HTMLElement;
      toaster.style.setProperty('--pretui-toast-title-lines', 'initial');
      assert.strictEqual(
        getComputedStyle(title).getPropertyValue('-webkit-line-clamp'),
        'none',
        'the title has no line limit',
      );
      // Layout heights, as fullHeight is: outside devmode the test container
      // is scaled, and a bounding rect would be too.
      assert.ok(title.offsetHeight >= fullHeight - 1, 'the whole title shows');
    } finally {
      restoreSaves();
    }
  });

  test("a failed action's toast sits above the AI Assistant's toast while both show", async function (assert) {
    await mainRealm.write('notes.json', JSON.stringify(cardJSON('Notes')));
    await mainRealm.write('index.json', JSON.stringify(workspaceIndexJSON({})));
    let roomId = mockMatrixUtils.createAndJoinRoom({
      sender: '@testuser:localhost',
      name: 'Planning Room',
    });
    await visitOperatorMode({
      stacks: [[{ id: `${realmURL}notes`, format: 'isolated' }]],
    });
    mockMatrixUtils.simulateRemoteMessage(roomId, '@aibot:localhost', {
      body: 'I linked each open question to the design review where it came up, and drafted owners for the first two. Want me to add dates next?',
      msgtype: 'm.text',
      format: 'org.matrix.custom.html',
      isStreamingFinished: true,
    });
    await waitFor('[data-test-ai-assistant-toast]');
    // The pointer over it keeps it from hiding itself during the test.
    await triggerEvent('[data-test-ai-assistant-toast-root]', 'mouseenter');

    let restoreSaves = failWorkspaceSaves();
    try {
      await openCardMenu(`${realmURL}notes`);
      await waitFor(PIN);
      await click(PIN);
      await waitFor(FAILURE_TOAST);

      let aiToast = document.querySelector(
        '[data-test-ai-assistant-toast-root]',
      ) as HTMLElement;
      // Once the AI toast has slid into place and the host's toaster has
      // moved up by its height.
      await waitUntil(
        () =>
          ['none', 'matrix(1, 0, 0, 1, 0, 0)'].includes(
            getComputedStyle(aiToast).transform,
          ) &&
          document.querySelector(FAILURE_TOAST)!.getBoundingClientRect()
            .bottom <= aiToast.getBoundingClientRect().top,
        { timeout: 3000 },
      );
      let failure = document
        .querySelector(FAILURE_TOAST)!
        .getBoundingClientRect();
      let ai = aiToast.getBoundingClientRect();
      assert.ok(ai.height > 0, 'the AI toast shows');
      assert.ok(
        failure.bottom <= ai.top,
        "the failed action's toast ends above the AI toast",
      );
      assert.ok(
        Math.abs(failure.right - ai.right) <= 1,
        `the two toasts share a right edge (${failure.right} vs ${ai.right})`,
      );
      assert.strictEqual(
        getComputedStyle(document.querySelector(FAILURE_TOAST)!)
          .backgroundColor,
        getComputedStyle(aiToast).backgroundColor,
        "the failed action's toast has the AI toast's color",
      );
    } finally {
      restoreSaves();
    }
  });

  test("a failed action's toast sits beside the open AI Assistant panel, not over it", async function (assert) {
    await mainRealm.write('notes.json', JSON.stringify(cardJSON('Notes')));
    await mainRealm.write('index.json', JSON.stringify(workspaceIndexJSON({})));
    await visitOperatorMode({
      stacks: [[{ id: `${realmURL}notes`, format: 'isolated' }]],
      aiAssistantOpen: true,
    });
    await waitFor('[data-test-ai-assistant-panel]');

    let restoreSaves = failWorkspaceSaves();
    try {
      await openCardMenu(`${realmURL}notes`);
      await waitFor(PIN);
      await click(PIN);
      await waitFor(FAILURE_TOAST);

      let panel = document
        .querySelector('[data-test-ai-assistant-panel]')!
        .getBoundingClientRect();
      await waitUntil(
        () =>
          document.querySelector(FAILURE_TOAST)!.getBoundingClientRect()
            .right <= panel.left,
        { timeout: 3000 },
      );
      let failure = document
        .querySelector(FAILURE_TOAST)!
        .getBoundingClientRect();
      assert.ok(
        failure.right <= panel.left,
        `the toast ends left of the panel (${failure.right} vs ${panel.left})`,
      );
      assert.ok(failure.left >= 0, 'the toast starts inside the window');
    } finally {
      restoreSaves();
    }
  });

  test('two pins made at once are both kept', async function (assert) {
    await mainRealm.write('notes.json', JSON.stringify(cardJSON('Notes')));
    await mainRealm.write('roadmap.json', JSON.stringify(cardJSON('Roadmap')));
    await mainRealm.write('index.json', JSON.stringify(workspaceIndexJSON({})));
    await visitOperatorMode({
      stacks: [[{ id: `${realmURL}notes`, format: 'isolated' }]],
    });

    let { toolContext } = getService('tool-service');
    await Promise.all([
      new SetWorkspacePinTool(toolContext).execute({
        cardId: `${realmURL}notes`,
        pinned: true,
      }),
      new SetWorkspacePinTool(toolContext).execute({
        cardId: `${realmURL}roadmap`,
        pinned: true,
      }),
    ]);

    assert.deepEqual((await savedPins(2)).sort(), ['./notes', './roadmap']);
  });

  test('cards pinned together are added in the order given, each once', async function (assert) {
    await mainRealm.write('roadmap.json', JSON.stringify(cardJSON('Roadmap')));
    await mainRealm.write('notes.json', JSON.stringify(cardJSON('Notes')));
    await mainRealm.write('plans.json', JSON.stringify(cardJSON('Plans')));
    await mainRealm.write(
      'index.json',
      JSON.stringify(
        workspaceIndexJSON({
          'entryPoints.0': { links: { self: './roadmap' } },
        }),
      ),
    );
    await visitOperatorMode({
      stacks: [[{ id: `${realmURL}notes`, format: 'isolated' }]],
    });

    let { toolContext } = getService('tool-service');
    await new SetWorkspacePinTool(toolContext).execute({
      cardIds: [
        `${realmURL}plans`,
        `${realmURL}roadmap`,
        `${realmURL}notes`,
        `${realmURL}plans`,
      ],
      pinned: true,
    });

    assert.deepEqual(await savedPins(4), [
      './roadmap',
      './plans',
      './notes',
      undefined,
    ]);
  });

  test('a card that fails to load is left out and named once, and the cards pinned with it are pinned', async function (assert) {
    await mainRealm.write('notes.json', JSON.stringify(cardJSON('Notes')));
    await mainRealm.write('plans.json', JSON.stringify(cardJSON('Plans')));
    await mainRealm.write(
      'broken.json',
      JSON.stringify({
        data: {
          meta: { adoptsFrom: { module: './no-such-module', name: 'Nothing' } },
        },
      }),
    );
    await mainRealm.write('index.json', JSON.stringify(workspaceIndexJSON({})));
    await visitOperatorMode({
      stacks: [[{ id: `${realmURL}notes`, format: 'isolated' }]],
    });

    let { toolContext } = getService('tool-service');
    let result = await new SetWorkspacePinTool(toolContext).execute({
      cardIds: [
        `${realmURL}notes`,
        `${realmURL}broken`,
        `${realmURL}plans`,
        `${realmURL}broken.json`,
      ],
      pinned: true,
    });
    assert.strictEqual(
      result?.leftOut,
      `Card not found: ${realmURL}broken. The other cards are pinned.`,
    );
    assert.deepEqual(await savedPins(3), ['./notes', './plans', undefined]);
  });

  test('cards unpinned together are all removed, and the other pins kept', async function (assert) {
    await mainRealm.write('roadmap.json', JSON.stringify(cardJSON('Roadmap')));
    await mainRealm.write('notes.json', JSON.stringify(cardJSON('Notes')));
    await mainRealm.write('plans.json', JSON.stringify(cardJSON('Plans')));
    await mainRealm.write(
      'index.json',
      JSON.stringify(
        workspaceIndexJSON({
          'entryPoints.0': { links: { self: './roadmap' } },
          'entryPoints.1': { links: { self: './missing' } },
          'entryPoints.2': { links: { self: './notes' } },
          'entryPoints.3': { links: { self: './plans' } },
        }),
      ),
    );
    await visitOperatorMode({
      stacks: [[{ id: `${realmURL}notes`, format: 'isolated' }]],
    });

    let { toolContext } = getService('tool-service');
    await new SetWorkspacePinTool(toolContext).execute({
      cardIds: [`${realmURL}notes`, `${realmURL}roadmap`],
      pinned: false,
    });

    assert.deepEqual(await savedPins(3), ['./missing', './plans', undefined]);
  });

  test("cards in two workspaces can't be pinned in one call", async function (assert) {
    await mainRealm.write('notes.json', JSON.stringify(cardJSON('Notes')));
    await mainRealm.write('index.json', JSON.stringify(workspaceIndexJSON({})));
    await visitOperatorMode({
      stacks: [[{ id: `${realmURL}notes`, format: 'isolated' }]],
    });

    let { toolContext } = getService('tool-service');
    await assert.rejects(
      new SetWorkspacePinTool(toolContext).execute({
        cardIds: [`${realmURL}notes`, `${pinnedRealmURL}launch-notes`],
        pinned: true,
      }),
      /in different workspaces/,
    );
    await assert.rejects(
      new SetWorkspacePinTool(toolContext).execute({
        cardIds: [`${realmURL}notes`, 'http://no-such-realm/notes'],
        pinned: true,
      }),
      /No known workspace holds http:\/\/no-such-realm\/notes/,
    );
    assert.deepEqual(await savedPins(1), [undefined]);
  });

  test("a workspace's root URL can't be pinned to it", async function (assert) {
    await mainRealm.write('notes.json', JSON.stringify(cardJSON('Notes')));
    await mainRealm.write('index.json', JSON.stringify(workspaceIndexJSON({})));
    await visitOperatorMode({
      stacks: [[{ id: `${realmURL}index`, format: 'isolated' }]],
    });

    let { toolContext } = getService('tool-service');
    await assert.rejects(
      new SetWorkspacePinTool(toolContext).execute({
        cardId: realmURL,
        pinned: true,
      }),
      /index card can't be one of its pins/,
    );
    assert.deepEqual(await savedPins(1), [undefined]);

    let result = await new SetWorkspacePinTool(toolContext).execute({
      cardIds: [`${realmURL}notes`, realmURL],
      pinned: true,
    });
    assert.strictEqual(
      result?.leftOut,
      `A workspace's index card can't be one of its pins: ${realmURL}. The other cards are pinned.`,
      'with other cards, the index card is left out and they are pinned',
    );
    assert.deepEqual(await savedPins(2), ['./notes', undefined]);
  });

  test('the Workspace Home and Library leave out a pin naming the Workspace card itself, by id or by the realm URL', async function (assert) {
    await mainRealm.write('notes.json', JSON.stringify(cardJSON('Notes')));
    await mainRealm.write(
      'index.json',
      JSON.stringify(
        workspaceIndexJSON({
          'entryPoints.0': { links: { self: './index' } },
          'entryPoints.1': { links: { self: './notes' } },
          'entryPoints.2': { links: { self: './' } },
        }),
      ),
    );
    await visitOperatorMode({
      stacks: [[{ id: `${realmURL}index`, format: 'isolated' }]],
    });

    await waitFor('[data-test-door-unpin="1"]');
    assert.dom('[data-test-door-unpin]').exists({ count: 1 });

    await click('[data-test-workspace-tab="library"]');
    const badge =
      '[data-test-library-filter="Entry points"] [data-test-pretui-sidebar-item-badge]';
    // The badge counts the pins whose card has loaded.
    await waitUntil(() => findAll(badge)[0]?.textContent?.trim() === '1');
    assert.dom(badge).hasText('1');
  });

  test("the Library's Entry points badge counts the cards it lists, not a pin whose card is missing", async function (assert) {
    await mainRealm.write('notes.json', JSON.stringify(cardJSON('Notes')));
    await mainRealm.write(
      'index.json',
      JSON.stringify(
        workspaceIndexJSON({
          'entryPoints.0': { links: { self: './notes' } },
          'entryPoints.1': { links: { self: './missing' } },
        }),
      ),
    );
    await visitOperatorMode({
      stacks: [[{ id: `${realmURL}index`, format: 'isolated' }]],
    });

    await waitFor('[data-test-workspace-tab="library"]');
    await click('[data-test-workspace-tab="library"]');
    await waitFor('[data-test-library-filter="Entry points"]');
    const badge =
      '[data-test-library-filter="Entry points"] [data-test-pretui-sidebar-item-badge]';
    // The badge counts the pins whose card has loaded.
    await waitUntil(() => findAll(badge)[0]?.textContent?.trim() === '1');
    assert.dom(badge).hasText('1');
  });

  test('a Workspace whose only pins name itself has no Pinned section and no Entry points filter', async function (assert) {
    await mainRealm.write(
      'index.json',
      JSON.stringify(
        workspaceIndexJSON({
          'entryPoints.0': { links: { self: './index' } },
          'entryPoints.1': { links: { self: './' } },
          'entryPoints.2': { links: { self: './index.json' } },
        }),
      ),
    );
    await visitOperatorMode({
      stacks: [[{ id: `${realmURL}index`, format: 'isolated' }]],
    });

    // Home shows its no-pins welcome, which only an editor gets a New card in.
    await waitFor('[data-test-welcome-new-card]');
    assert.dom('[data-test-door-add]').doesNotExist();
    assert.dom('[data-test-door-unpin]').doesNotExist();

    await click('[data-test-workspace-tab="library"]');
    await waitFor('[data-test-library-filter]');
    assert.dom('[data-test-library-filter="Entry points"]').doesNotExist();
  });

  test("a Workspace card that isn't the realm's index card keeps a pin to the realm URL", async function (assert) {
    await mainRealm.write('index.json', JSON.stringify(workspaceIndexJSON({})));
    await mainRealm.write(
      'side-workspace.json',
      JSON.stringify(
        workspaceIndexJSON({
          'entryPoints.0': { links: { self: './' } },
        }),
      ),
    );
    await visitOperatorMode({
      stacks: [[{ id: `${realmURL}side-workspace`, format: 'isolated' }]],
    });

    // The realm URL names the index card, not this one, so the pin shows.
    await waitFor('[data-test-door-unpin="0"]');
    assert.dom('[data-test-door-unpin]').exists({ count: 1 });
    assert.dom('[data-test-welcome-new-card]').doesNotExist();
  });

  test("the Workspace Home's unpin keeps the other pins, even one whose card is missing", async function (assert) {
    await mainRealm.write('roadmap.json', JSON.stringify(cardJSON('Roadmap')));
    await mainRealm.write(
      'index.json',
      JSON.stringify(
        workspaceIndexJSON({
          'entryPoints.0': { links: { self: './roadmap' } },
          'entryPoints.1': { links: { self: './missing' } },
        }),
      ),
    );
    await visitOperatorMode({
      stacks: [[{ id: `${realmURL}index`, format: 'isolated' }]],
    });

    await click('[data-test-door-unpin="0"]');

    assert.deepEqual(await savedPins(2), ['./missing', undefined]);
  });

  test("the Workspace Home's unpin that can't be saved shows the card's save error", async function (assert) {
    await mainRealm.write('roadmap.json', JSON.stringify(cardJSON('Roadmap')));
    await mainRealm.write(
      'index.json',
      JSON.stringify(
        workspaceIndexJSON({
          'entryPoints.0': { links: { self: './roadmap' } },
        }),
      ),
    );
    await visitOperatorMode({
      stacks: [[{ id: `${realmURL}index`, format: 'isolated' }]],
    });
    let restoreSaves = failWorkspaceSaves();
    try {
      await click('[data-test-door-unpin="0"]');

      let card = `[data-test-stack-card="${realmURL}index"]`;
      await waitFor(`${card} [data-test-card-error]`);
      assert
        .dom(`${card} [data-test-error-message]`)
        .containsText('Received HTTP 500');
    } finally {
      restoreSaves();
    }
  });

  test("the Workspace Home's pin adds the chosen card and keeps the other pins, even one whose card is missing", async function (assert) {
    await mainRealm.write('roadmap.json', JSON.stringify(cardJSON('Roadmap')));
    await mainRealm.write('notes.json', JSON.stringify(cardJSON('Notes')));
    await mainRealm.write(
      'index.json',
      JSON.stringify(
        workspaceIndexJSON({
          'entryPoints.0': { links: { self: './roadmap' } },
          'entryPoints.1': { links: { self: './missing' } },
        }),
      ),
    );
    await visitOperatorMode({
      stacks: [[{ id: `${realmURL}index`, format: 'isolated' }]],
    });

    await click('[data-test-door-add]');
    await waitFor(`[data-test-item-button="${realmURL}notes"]`);
    await click(`[data-test-item-button="${realmURL}notes"]`);
    await click('[data-test-card-chooser-go-button]');

    assert.deepEqual(await savedPins(3), ['./roadmap', './missing', './notes']);
    // The Home draws the new pin without a reload.
    await waitFor('[data-test-door-unpin="2"]');
    assert.dom('[data-test-door-unpin="2"]').exists();
  });

  test("the Workspace Home's pin adds every card chosen, in the order picked, and skips one already pinned", async function (assert) {
    await mainRealm.write('roadmap.json', JSON.stringify(cardJSON('Roadmap')));
    await mainRealm.write('notes.json', JSON.stringify(cardJSON('Notes')));
    await mainRealm.write('plans.json', JSON.stringify(cardJSON('Plans')));
    await mainRealm.write(
      'index.json',
      JSON.stringify(
        workspaceIndexJSON({
          'entryPoints.0': { links: { self: './roadmap' } },
        }),
      ),
    );
    await visitOperatorMode({
      stacks: [[{ id: `${realmURL}index`, format: 'isolated' }]],
    });

    await click('[data-test-door-add]');
    await waitFor(`[data-test-item-button="${realmURL}plans"]`);
    await click(`[data-test-item-button="${realmURL}plans"]`);
    await click(`[data-test-item-button="${realmURL}roadmap"]`);
    await click(`[data-test-item-button="${realmURL}notes"]`);
    assert.dom('[data-test-card-chooser-go-button]').hasText('Choose 3 Cards');
    await click('[data-test-card-chooser-go-button]');

    assert.deepEqual(await savedPins(4), [
      './roadmap',
      './plans',
      './notes',
      undefined,
    ]);
    await waitFor('[data-test-door-unpin="2"]');
    assert.dom('[data-test-door-unpin="2"]').exists();
  });

  test("the Workspace Home's pin chooser shows its realm as fixed and opens its type dropdown above the modal", async function (assert) {
    await mainRealm.write('roadmap.json', JSON.stringify(cardJSON('Roadmap')));
    // The Home draws the pin row, and its "Pin a card…" tile, once a pin exists.
    await mainRealm.write(
      'index.json',
      JSON.stringify(
        workspaceIndexJSON({
          'entryPoints.0': { links: { self: './roadmap' } },
        }),
      ),
    );
    await visitOperatorMode({
      stacks: [[{ id: `${realmURL}index`, format: 'isolated' }]],
    });

    await click('[data-test-door-add]');
    await waitFor('[data-test-card-chooser-modal]');

    // The tool pins a card to its own realm's workspace, so the chooser stays
    // locked to this workspace and says so instead of offering a dropdown.
    assert
      .dom('[data-test-realm-picker-fixed-name]')
      .hasText('Workspace A', 'the realm shows as fixed to this workspace');
    assert
      .dom('[data-test-realm-picker] [data-test-boxel-picker-trigger]')
      .doesNotExist('the fixed realm offers no dropdown');

    // The label is a tab stop that only reveals the URL, for keyboard users;
    // `focus` throws on an element that can't take focus.
    await focus(
      '[data-test-realm-picker-fixed] [data-test-realm-url-tooltip-trigger]',
    );
    assert
      .dom('[data-test-tooltip-content] [data-test-realm-url-tooltip]')
      .hasAnyText('keyboard focus on the fixed realm shows its URL');

    await click('[data-test-type-picker] [data-test-boxel-picker-trigger]');
    await waitFor('[data-test-boxel-picker-option-row]');
    let row = find('[data-test-boxel-picker-option-row]');
    if (!row) {
      throw new Error('the type menu rendered no option rows');
    }
    // elementFromPoint only sees the viewport, so keep the check about stacking.
    row.scrollIntoView({ block: 'nearest' });
    // The menu portals outside the modal at the modal's z-index; it has to
    // paint above the modal, or it opens hidden behind it.
    let { left, top, width, height } = row.getBoundingClientRect();
    let hit = document.elementFromPoint(left + width / 2, top + height / 2);
    assert.true(
      row.contains(hit),
      'the open type menu is the topmost element where it is drawn',
    );
  });

  const PINS_SETTING = '[data-test-links-to-many="entryPoints"]';

  // Opens the card's edit view with these cards linked as its pins.
  async function editPins(
    links: string[],
    card = 'index',
    beforeVisit?: () => void,
  ) {
    await mainRealm.write('notes.json', JSON.stringify(cardJSON('Notes')));
    await mainRealm.write('roadmap.json', JSON.stringify(cardJSON('Roadmap')));
    await mainRealm.write(
      `${card}.json`,
      JSON.stringify(
        workspaceIndexJSON(
          Object.fromEntries(
            links.map((self, i) => [`entryPoints.${i}`, { links: { self } }]),
          ),
        ),
      ),
    );
    beforeVisit?.();
    await visitOperatorMode({
      stacks: [[{ id: `${realmURL}${card}`, format: 'edit' }]],
    });
    await waitFor(`${PINS_SETTING} [data-test-add-new]`);
  }

  // Serves the Workspace card without its pinned cards, so each pin loads with
  // a request of its own, which `answer` can hold or fail.
  function loadPinsApart(answer: (url: string) => Promise<Response | null>) {
    let { virtualNetwork } = getService('network') as NetworkService;
    let handler = async (request: Request) => {
      if (/\/(roadmap|style-guide)\.json(\?|$)/.test(request.url)) {
        return await answer(request.url);
      }
      if (
        request.method !== 'GET' ||
        request.url !== `${realmURL}index` ||
        request.headers.has('x-test-pass')
      ) {
        return null;
      }
      let headers = new Headers(request.headers);
      headers.set('x-test-pass', 'true');
      let response = await virtualNetwork.fetch(request.url, { headers });
      let { included: _included, ...doc } = await response.json();
      return new Response(JSON.stringify(doc), response);
    };
    virtualNetwork.mount(handler, { prepend: true });
    return () => virtualNetwork.unmount(handler);
  }

  test("the Workspace edit view's pin chooser offers only this realm's unpinned cards, not the Workspace card", async function (assert) {
    await editPins(['./roadmap', './missing']);

    await click(`${PINS_SETTING} [data-test-add-new]`);
    await waitFor(`[data-test-item-button="${realmURL}notes"]`);

    assert
      .dom(`[data-test-realm-picker-fixed-name="${realmURL}"]`)
      .exists('the chooser is fixed to this realm');
    assert
      .dom('[data-test-realm-picker] [data-test-boxel-picker-trigger]')
      .doesNotExist('no other realm can be chosen');
    assert
      .dom(`[data-test-item-button="${realmURL}index"]`)
      .doesNotExist('the Workspace card is not offered');
    assert
      .dom(`[data-test-item-button="${realmURL}roadmap"]`)
      .doesNotExist('a pinned card is not offered again');

    await click(`[data-test-item-button="${realmURL}notes"]`);
    await click('[data-test-card-chooser-go-button]');

    assert.deepEqual(await savedPins(4), [
      './roadmap',
      './missing',
      './notes',
      undefined,
    ]);
  });

  test("the Workspace edit view doesn't pin the Workspace card when its URL is pasted in the chooser", async function (assert) {
    await editPins(['./roadmap']);

    await click(`${PINS_SETTING} [data-test-add-new]`);
    await waitFor(`[data-test-item-button="${realmURL}notes"]`);
    await click(`[data-test-item-button="${realmURL}notes"]`);
    await fillIn(
      '[data-test-card-chooser-modal] [data-test-search-field]',
      `${realmURL}index`,
    );
    await waitFor(`[data-test-item-button="${realmURL}index"]`);
    await click(`[data-test-item-button="${realmURL}index"]`);
    await click('[data-test-card-chooser-go-button]');

    assert.deepEqual(await savedPins(3), ['./roadmap', './notes', undefined]);
  });

  test('the Workspace edit view lists and removes a pin from another realm, a self-pin and one whose card is missing', async function (assert) {
    await editPins([
      `${catalogRealmURL}style-guide`,
      './index',
      './missing',
      './notes',
    ]);
    const REMOVE = `${PINS_SETTING} [data-test-remove]`;
    await waitUntil(() => findAll(REMOVE).length === 4);
    await waitFor(`${PINS_SETTING} [data-test-broken-link-state]`);
    assert.dom(PINS_SETTING).includesText('Style Guide');

    await click(`${PINS_SETTING} [data-test-remove="0"]`);
    assert.deepEqual(await savedPins(4), [
      './index',
      './missing',
      './notes',
      undefined,
    ]);
    assert
      .dom(`${PINS_SETTING} [data-test-remove="0"]`)
      .isFocused("focus moves to the pin now in the removed one's place");

    await click(`${PINS_SETTING} [data-test-remove="0"]`);
    assert.deepEqual(await savedPins(3), ['./missing', './notes', undefined]);

    const HANDLE = `${PINS_SETTING} [data-test-pretui-reorder-handle]`;
    await focus(HANDLE);
    await triggerKeyEvent(HANDLE, 'keydown', 'ArrowDown');
    await click(`${PINS_SETTING} [data-test-remove="1"]`);
    assert.deepEqual(await savedPins(2), ['./missing', undefined]);
    assert
      .dom(`${PINS_SETTING} [data-test-remove="0"]`)
      .isFocused('focus moves to the previous pin when the last is removed');
    assert
      .dom(HANDLE)
      .hasProperty('tabIndex', 0, 'the list keeps its tab stop');

    await click(REMOVE);
    assert.deepEqual(await savedPins(1), [undefined]);
    assert.dom(REMOVE).doesNotExist();
    assert
      .dom(`${PINS_SETTING} [data-test-add-new]`)
      .isFocused('focus moves to "Add cards" when no pin is left');
  });

  test('the Workspace edit view removes the pin being moved, not the one saved in that place', async function (assert) {
    await editPins(['./roadmap', './notes', './missing']);
    const HANDLE = `${PINS_SETTING} [data-test-pretui-reorder-handle]`;
    await waitUntil(() => findAll(HANDLE).length === 3);

    await focus(HANDLE);
    await triggerKeyEvent(HANDLE, 'keydown', 'Enter');
    await triggerKeyEvent(document.activeElement!, 'keydown', 'ArrowDown');
    await click(
      `${PINS_SETTING} [data-test-item="1"] [data-test-remove="1"][aria-label="Remove Roadmap"]`,
    );

    assert.deepEqual(await savedPins(3), ['./notes', './missing', undefined]);
    assert.deepEqual(
      findAll(HANDLE).map((handle) => [
        handle.getAttribute('aria-label'),
        handle.getAttribute('aria-pressed'),
      ]),
      [
        ['Reorder Notes, position 1 of 2', 'false'],
        [`Reorder ${realmURL}missing, position 2 of 2`, 'false'],
      ],
      'the list shows the pins left, none of them grabbed',
    );
    assert.dom(`${PINS_SETTING} [data-test-remove="0"]`).isFocused();
  });

  test("the Workspace edit view keeps a pin's move going while the pinned cards load", async function (assert) {
    let load!: () => void;
    let loading = new Promise<void>((resolve) => (load = resolve));
    let held = new Set<string>();
    let restore: (() => void) | undefined;
    const HANDLE = `${PINS_SETTING} [data-test-pretui-reorder-handle]`;
    let handles = () =>
      findAll(HANDLE).map((handle) => [
        handle.getAttribute('aria-label'),
        handle.getAttribute('aria-pressed'),
      ]);
    // Dispatched directly: the test helpers wait for the held loads.
    let press = async (key: string) => {
      document.activeElement!.dispatchEvent(
        new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
      );
      await rerender();
    };
    let edit = editPins(
      ['./roadmap', './notes', `${catalogRealmURL}style-guide`],
      'index',
      () => {
        restore = loadPinsApart(async (url) => {
          held.add(url);
          await loading;
          return null;
        });
      },
    );
    try {
      await waitUntil(() => findAll(HANDLE).length === 3 && held.size === 2, {
        timeout: 10000,
      });
      (find(HANDLE) as HTMLElement).focus();
      await press('Enter');
      await press('ArrowDown');
      assert.deepEqual(
        handles()[1],
        ['Reorder ./roadmap, position 2 of 3', 'true'],
        'the pin is moved before its card loads',
      );
    } finally {
      load();
      await edit;
      await settled();
      restore?.();
    }

    assert.deepEqual(
      handles(),
      [
        ['Reorder Notes, position 1 of 3', 'false'],
        ['Reorder Roadmap, position 2 of 3', 'true'],
        ['Reorder Style Guide, position 3 of 3', 'false'],
      ],
      'the pin is still being moved once the cards load',
    );
    assert
      .dom(`${PINS_SETTING} [data-test-item="1"]`)
      .includesText('Roadmap', 'its row shows the loaded card');
    await triggerKeyEvent(document.activeElement!, 'keydown', 'Enter');
    let [first, second] = await savedPins(2);
    assert.deepEqual([first, second], ['./notes', './roadmap']);
  });

  test("the Workspace edit view doesn't pin a card twice when its pin failed to load", async function (assert) {
    let restore: (() => void) | undefined;
    try {
      await editPins(['./roadmap'], 'index', () => {
        restore = loadPinsApart(
          async () =>
            new Response(
              JSON.stringify({ errors: [{ status: 500, title: 'Down' }] }),
              { status: 500 },
            ),
        );
      });
      await waitFor(`${PINS_SETTING} [data-test-broken-link-state="error"]`);
    } finally {
      restore?.();
    }

    await click(`${PINS_SETTING} [data-test-add-new]`);
    await waitFor(`[data-test-item-button="${realmURL}notes"]`);
    assert
      .dom(`[data-test-item-button="${realmURL}roadmap"]`)
      .doesNotExist('the card is not offered again');

    // A pasted URL gets past the chooser's filter.
    await click(`[data-test-item-button="${realmURL}notes"]`);
    await fillIn(
      '[data-test-card-chooser-modal] [data-test-search-field]',
      `${realmURL}roadmap`,
    );
    await waitFor(`[data-test-item-button="${realmURL}roadmap"]`);
    await click(`[data-test-item-button="${realmURL}roadmap"]`);
    await click('[data-test-card-chooser-go-button]');

    assert.deepEqual(await savedPins(3), ['./roadmap', './notes', undefined]);
  });

  test('the Workspace edit view reorders pins from the keyboard and keeps one whose card is missing', async function (assert) {
    await editPins(['./roadmap', './missing', './notes']);
    const HANDLE = `${PINS_SETTING} [data-test-pretui-reorder-handle]`;
    await waitUntil(() => findAll(HANDLE).length === 3);

    await focus(HANDLE);
    await triggerKeyEvent(HANDLE, 'keydown', 'Enter');
    await triggerKeyEvent(document.activeElement!, 'keydown', 'ArrowDown');
    await triggerKeyEvent(document.activeElement!, 'keydown', 'Enter');

    assert.deepEqual(await savedPins(3), ['./missing', './roadmap', './notes']);
    assert
      .dom(document.activeElement)
      .hasAria('label', /^Reorder Roadmap, position 2 of 3$/);

    await triggerKeyEvent(document.activeElement!, 'keydown', 'Enter');
    await triggerKeyEvent(document.activeElement!, 'keydown', 'ArrowDown');
    await triggerKeyEvent(document.activeElement!, 'keydown', 'Escape');

    assert
      .dom(document.activeElement)
      .hasAria(
        'label',
        /^Reorder Roadmap, position 2 of 3$/,
        'Escape cancels the move and stays in the edit view',
      );
  });

  test("adding a pin in the edit view of a Workspace card that isn't the realm's index pins to that card", async function (assert) {
    await editPins(['./roadmap'], 'side-workspace');

    await click(`${PINS_SETTING} [data-test-add-new]`);
    await waitFor(`[data-test-item-button="${realmURL}notes"]`);
    await click(`[data-test-item-button="${realmURL}notes"]`);
    await click('[data-test-card-chooser-go-button]');

    assert.deepEqual(await savedPins(2, 'side-workspace'), [
      './roadmap',
      './notes',
    ]);
  });

  test("the code mode preview's menu pins a card to its workspace", async function (assert) {
    await mainRealm.write('notes.json', JSON.stringify(cardJSON('Notes')));
    await mainRealm.write('index.json', JSON.stringify(workspaceIndexJSON({})));
    // A stack keeps the dashboard toggle enabled.
    await visitOperatorMode({
      stacks: [[{ id: `${realmURL}notes`, format: 'isolated' }]],
      submode: 'code',
      codePath: `${realmURL}notes.json`,
    });

    await click('[data-test-more-options-button]');
    await waitFor(PIN);
    await click(PIN);

    await openDashboard([realmURL]);
    await waitUntil(() => findAll(WORKSPACE_A_PINS).length === 1);
    assert
      .dom(WORKSPACE_A_PINS)
      .hasAttribute('data-test-pinned-card', `${realmURL}notes`);
  });

  test("a card's menu in its workspace's card grid pins it", async function (assert) {
    await mainRealm.write('notes.json', JSON.stringify(cardJSON('Notes')));
    await mainRealm.write('index.json', JSON.stringify(workspaceIndexJSON({})));
    await visitOperatorMode({
      stacks: [[{ id: `${realmURL}index`, format: 'isolated' }]],
    });

    let gridItem = `[data-test-cards-grid-item="${realmURL}notes"]`;
    await click('[data-test-workspace-tab="library"]');
    await waitFor(gridItem);
    await triggerEvent(`${gridItem} [data-test-hydratable-card]`, 'mouseenter');
    await click(
      `[data-test-overlay-card="${realmURL}notes"] [data-test-overlay-more-options]`,
    );
    await waitFor(PIN);
    await click(PIN);

    await openDashboard([realmURL]);
    await waitUntil(() => findAll(WORKSPACE_A_PINS).length === 1);
    assert
      .dom(WORKSPACE_A_PINS)
      .hasAttribute('data-test-pinned-card', `${realmURL}notes`);
  });

  test("a card's menu offers no pin to a user who can't write to its workspace", async function (assert) {
    const readOnlyRealmURL = 'http://test-realm/testuser/read-only/';
    await setupAcceptanceTestRealm({
      realmURL: readOnlyRealmURL,
      mockMatrixUtils,
      permissions: { '@testuser:localhost': ['read'] },
      contents: {
        'realm.json': realmConfigCardJSON({ name: 'Read-only Workspace' }),
        'notes.json': cardJSON('Notes'),
        'index.json': workspaceIndexJSON({}),
      },
    });
    await visitOperatorMode({
      stacks: [[{ id: `${readOnlyRealmURL}notes`, format: 'isolated' }]],
    });

    await openCardMenu(`${readOnlyRealmURL}notes`);
    await settled();
    assert.dom(PIN).doesNotExist();
    assert.dom(UNPIN).doesNotExist();
  });

  test("a card's menu offers no pin when its realm's index card isn't a Workspace", async function (assert) {
    await mainRealm.write('notes.json', JSON.stringify(cardJSON('Notes')));
    await mainRealm.write('index.json', JSON.stringify(cardJSON('Home')));
    await visitOperatorMode({
      stacks: [[{ id: `${realmURL}notes`, format: 'isolated' }]],
    });

    await openCardMenu(`${realmURL}notes`);
    await settled();
    assert.dom(PIN).doesNotExist();
    assert.dom(UNPIN).doesNotExist();
  });

  test("the Workspace card's own menu offers no pin", async function (assert) {
    await mainRealm.write('notes.json', JSON.stringify(cardJSON('Notes')));
    await mainRealm.write('index.json', JSON.stringify(workspaceIndexJSON({})));
    await visitOperatorMode({
      stacks: [
        [{ id: `${realmURL}index`, format: 'isolated' }],
        [{ id: `${realmURL}notes`, format: 'isolated' }],
      ],
    });
    // The other card in the workspace can be pinned, so the workspace's pins
    // have loaded by the time the index card's menu is read.
    await openCardMenu(`${realmURL}notes`);
    await waitFor(PIN);

    await openCardMenu(`${realmURL}index`);
    assert.dom(PIN).doesNotExist();
    assert.dom(UNPIN).doesNotExist();
  });

  test('a desk with no pins shows no collage and no pin count', async function (assert) {
    await visitWithFavorites([pinnedRealmURL, unpinnedRealmURL]);
    // `settled()` in `visitWithFavorites` waits for both desks' pin
    // searches, so the unpinned desk has had its answer.
    await waitUntil(() => findAll(DESK_PINS).length === 4);

    let desk =
      '[data-test-favorites-list] [data-test-workspace="Unpinned Workspace"]';
    assert.dom(desk).exists();
    assert.dom(`${desk} [data-test-pinned-cards]`).doesNotExist();
    assert.dom(`${desk} [data-test-workspace-stat="Pinned"]`).doesNotExist();
  });
});
