import {
  waitFor,
  waitUntil,
  click,
  fillIn,
  settled,
  triggerEvent,
} from '@ember/test-helpers';
import GlimmerComponent from '@glimmer/component';

import { getService } from '@universal-ember/test-support';

import { module, test } from 'qunit';

import {
  baseRealm,
  CLIENT_IP_HEADER,
  PermissionsContextName,
  rri,
  type LooseSingleCardDocument,
  type Permissions,
} from '@cardstack/runtime-common';

import OperatorMode from '@cardstack/host/components/operator-mode/container';

import {
  testRealmURL,
  provideConsumeContext,
  setupLocalIndexing,
  setupIntegrationTestRealm,
  setupOperatorModeStateCleanup,
} from '../../helpers';
import { setupCatalogTestSubset } from '../../helpers/catalog-test-subset';
import { setupFeatureFlag } from '../../helpers/feature-flags';
import { setupMockMatrix } from '../../helpers/mock-matrix';
import { renderCard, renderComponent } from '../../helpers/render-component';
import { setupRenderingTest } from '../../helpers/setup';

// Picks the option of a route dropdown whose text is `text`, or else the
// first option whose text starts with it.
function triggerOf(selector: string): Element {
  let element = document.querySelector(selector);
  let trigger =
    element?.closest('.ember-power-select-trigger') ??
    element?.querySelector('.ember-power-select-trigger') ??
    element;
  if (!trigger) {
    throw new Error(`no dropdown at ${selector}`);
  }
  return trigger;
}

// The option texts of a route dropdown. The dropdown is closed again after.
async function optionsOf(selector: string): Promise<string[]> {
  let trigger = triggerOf(selector);
  await click(trigger);
  let texts = [...document.querySelectorAll('.ember-power-select-option')].map(
    (o) => o.textContent?.trim() ?? '',
  );
  await click(trigger);
  return texts;
}

async function choose(selector: string, text: string) {
  let trigger = triggerOf(selector);
  await click(trigger);
  let find = () => {
    let options = [
      ...document.querySelectorAll('.ember-power-select-option'),
    ] as HTMLElement[];
    return (
      options.find((o) => o.textContent?.trim() === text) ??
      options.find((o) => o.textContent?.trim().startsWith(text))
    );
  };
  await waitUntil(() => find(), { timeout: 5000 });
  await click(find()!);
}

const realmName = 'Local Workspace';
const noop = () => {};

module(
  'Integration | realm-config | routing rule instance editor',
  function (hooks) {
    setupRenderingTest(hooks);
    setupOperatorModeStateCleanup(hooks);
    setupLocalIndexing(hooks);

    let mockMatrixUtils = setupMockMatrix(hooks, {
      loggedInAs: '@testuser:localhost',
      activeRealms: [baseRealm.url, testRealmURL],
      autostart: true,
    });

    let anonymousHandler:
      | ((request: Request) => Promise<Response | null>)
      | undefined;
    hooks.afterEach(function () {
      if (anonymousHandler) {
        getService('network').virtualNetwork.unmount(anonymousHandler);
        anonymousHandler = undefined;
      }
    });

    async function renderRealmConfigEdit(
      hostRoutingRules: Array<Record<string, unknown>>,
      relationships?: Record<string, unknown>,
      // `shop` adds a Category card and a Product card linked to it.
      // `publicRead` lets visitors who are not signed in read the realm.
      // `policy` is the policy card the realm config names. A realm with one
      // judges each request by its permissions and the policy.
      opts: {
        closed?: boolean;
        shop?: boolean;
        publicRead?: boolean;
        policy?: LooseSingleCardDocument;
      } = {},
    ) {
      let loader = getService('loader-service').loader;
      let cardApi: typeof import('@cardstack/base/card-api') =
        await loader.import('@cardstack/base/card-api');
      let string: typeof import('@cardstack/base/string') = await loader.import(
        '@cardstack/base/string',
      );
      let cardsGrid: typeof import('@cardstack/base/cards-grid') =
        await loader.import('@cardstack/base/cards-grid');

      let { field, contains, linksTo, CardDef } = cardApi;
      let { default: StringField } = string;
      let { default: BooleanField }: typeof import('@cardstack/base/boolean') =
        await loader.import('@cardstack/base/boolean');
      let { CardsGrid } = cardsGrid;

      class Pet extends CardDef {
        static displayName = 'Pet';
        @field name = contains(StringField);
        @field adopted = contains(BooleanField);
      }

      class Category extends CardDef {
        static displayName = 'Category';
        @field slug = contains(StringField);
      }

      class Product extends CardDef {
        static displayName = 'Product';
        @field slug = contains(StringField);
        @field category = linksTo(Category);
      }

      let { realm, adapter } = await setupIntegrationTestRealm({
        mockMatrixUtils,
        ...(opts.policy ? { enforcePermissions: true as const } : {}),
        permissions: {
          '@testuser:localhost': ['read', 'write', 'realm-owner'],
          ...(opts.publicRead ? { '*': ['read'] } : {}),
        },
        contents: {
          'pet.gts': { Pet },
          'site.gts': { Category, Product },
          '.realm.json': `{ "name": "${realmName}" }`,
          'Pet/mango.json': new Pet({ name: 'Mango' }),
          ...(opts.shop
            ? (() => {
                let shoes = new Category({ slug: 'shoes' });
                return {
                  'Category/shoes.json': shoes,
                  'Product/boot.json': new Product({
                    slug: 'boot',
                    category: shoes,
                  }),
                };
              })()
            : {}),
          'index.json': new CardsGrid(),
          ...(opts.policy ? { 'policies/site.json': opts.policy } : {}),
          'realm.json': {
            data: {
              type: 'card',
              attributes: {
                hostRoutingRules,
                ...(opts.policy
                  ? { policy: `${testRealmURL}policies/site` }
                  : {}),
              },
              ...(relationships ? { relationships } : {}),
              meta: {
                adoptsFrom: {
                  module: '@cardstack/base/realm-config',
                  name: 'RealmConfig',
                },
              },
            },
          },
        },
      });

      if (opts.policy) {
        // The realm server stamps each request with the caller's address,
        // which the realm needs to admit a visitor who isn't signed in. The
        // test network sends none, and a request sent while a render is under
        // way would be taken for the realm's own, so the request the editor
        // sends without a session goes to the realm as the server would send
        // it.
        anonymousHandler = async (request: Request) => {
          if (
            request.headers.has('Authorization') ||
            !request.url.startsWith(`${testRealmURL}Pet/`)
          ) {
            return null;
          }
          request.headers.set(CLIENT_IP_HEADER, '127.0.0.1');
          return await realm.handle(request);
        };
        getService('network').virtualNetwork.mount(anonymousHandler, {
          prepend: true,
        });
      }

      let operatorModeStateService = getService('operator-mode-state-service');
      operatorModeStateService.restore({
        stacks: [[{ id: `${testRealmURL}realm`, format: 'edit' }]],
      });

      await renderComponent(
        class TestDriver extends GlimmerComponent {
          <template><OperatorMode @onClose={{noop}} /></template>
        },
      );
      await waitFor(`[data-test-stack-card="${testRealmURL}realm"]`);
      if (!opts.closed) {
        await openAllRoutes();
      }
      return { adapter };
    }

    // Waits until `check` resolves to a truthy value. `waitUntil` can't wait
    // for an async check: it reads the Promise as a truthy value at once.
    async function waitForAsync(check: () => Promise<unknown>, timeout = 3000) {
      let start = Date.now();
      while (!(await check())) {
        if (Date.now() - start > timeout) {
          throw new Error('waitForAsync timed out');
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }

    // A saved route shows only its summary line until it is opened. Opens
    // every route, child routes included.
    async function openAllRoutes() {
      for (;;) {
        let closed = document.querySelector(
          '[data-test-route-toggle][aria-expanded="false"]',
        ) as HTMLElement | null;
        if (!closed) {
          return;
        }
        await click(closed);
      }
    }

    test('the card chooser is locked to the consuming realm', async function (assert) {
      await renderRealmConfigEdit([{ path: '/docs' }]);

      await click('[data-test-add-new="instance"]');
      await waitFor('[data-test-card-chooser-modal]');
      // Wait on `data-test-realm-url` (always present) rather than
      // `data-test-realm` (the user-visible name, which races
      // `realm.info()` and may show the "Unknown Workspace"
      // placeholder during initial render — search-result-section.gts
      // documents the race).
      await waitFor(
        `[data-test-card-chooser-modal] [data-test-realm-url="${testRealmURL}"]`,
      );
      // The realm picker is wrapped in WithKnownRealmsLoaded, which
      // renders a `<:loading>` block until the realms list resolves;
      // the actual picker trigger is only present in the `<:default>`
      // block. Wait for it. Scoping to `[data-test-card-chooser-modal]`
      // dodges the operator-mode SearchSheet, which renders its own
      // (unlocked) RealmPicker alongside the modal's.
      await waitFor('[data-test-card-chooser-modal] [data-test-realm-picker]');

      // power-select reflects `@disabled` on the trigger as
      // `aria-disabled="true"` — this is the reliable signal for
      // "the realm picker is locked". A custom dynamic data-test
      // attribute bound through Picker's `...attributes` does not
      // round-trip its reactivity through the BoxelMultiSelect →
      // PowerSelect → ember-basic-dropdown chain.
      assert
        .dom('[data-test-card-chooser-modal] [data-test-realm-picker]')
        .hasAttribute('aria-disabled', 'true', 'the realm picker is locked');
      // The picker's selected pill must NOT be the "All" / "Select All"
      // option. If `consumingRealm` doesn't reach the chooser,
      // `initialSelectedRealmsForPanel` returns undefined,
      // `selectedRealms` stays empty, and `pickerSelected` falls back
      // to the `Select All (...)` option (labeled "All") — meaning
      // search is unscoped (the original code-submode bug).
      // Check the selected-pill's own `data-test-boxel-picker-selected-item`
      // value rather than the realm name, because the user-visible
      // realm name comes from `realm.info()` and shows the
      // "Unnamed Workspace" placeholder until that async fetch resolves.
      assert
        .dom(
          '[data-test-card-chooser-modal] [data-test-realm-picker] [data-test-boxel-picker-selected-item="All"]',
        )
        .doesNotExist(
          'the realm picker is scoped to a specific realm, not the unscoped "All" select-all pill',
        );
      assert
        .dom(
          '[data-test-card-chooser-modal] [data-test-realm-picker] [data-test-boxel-picker-remove-button]',
        )
        .doesNotExist(
          'the consuming-realm pill does not offer a remove affordance when the picker is locked',
        );
      assert
        .dom(
          `[data-test-card-chooser-modal] [data-test-realm-url="${testRealmURL}"]`,
        )
        .exists('candidates from the consuming realm are shown');
      assert
        .dom(
          `[data-test-card-chooser-modal] [data-test-realm-url="${baseRealm.url}"]`,
        )
        .doesNotExist('cross-realm candidates are excluded by the lock');
    });

    test('pasting a full card URL from the consuming realm shows the result', async function (assert) {
      await renderRealmConfigEdit([{ path: '/docs' }]);

      await click('[data-test-add-new="instance"]');
      await waitFor('[data-test-card-chooser-modal]');

      // Paste the full URL of a card that lives in the consuming realm —
      // exactly the card the locked chooser is scoped to.
      await fillIn(
        '[data-test-card-chooser-modal] [data-test-search-field]',
        `${testRealmURL}Pet/mango`,
      );

      // The URL-paste result section renders once the card resolves.
      await waitFor(
        '[data-test-card-chooser-modal] [data-section-sid^="url:"]',
      );

      // The chooser opens with the consuming realm's section focused
      // ("show only"), which collapses every other section — but a pasted
      // URL is an explicit ask, so its section must not be collapsed
      // (collapse hides the result tile via display: none while the
      // summary still reports "1 result").
      assert
        .dom('[data-test-card-chooser-modal] [data-section-sid^="url:"]')
        .doesNotHaveClass(
          'search-result-block--collapsed',
          'the URL-paste section is not collapsed by the seeded realm focus',
        );
      assert
        .dom(
          '[data-test-card-chooser-modal] [data-section-sid^="url:"] [data-test-item-button]',
        )
        .isVisible('the pasted card result tile is visible');

      // The visible tile is actually usable: selecting it enables Go.
      await click(
        '[data-test-card-chooser-modal] [data-section-sid^="url:"] [data-test-item-button]',
      );
      assert
        .dom('[data-test-card-chooser-go-button]')
        .isNotDisabled('the pasted card can be chosen');
    });

    test('pasting a card URL from outside the consuming realm offers no result', async function (assert) {
      await renderRealmConfigEdit([{ path: '/docs' }]);

      await click('[data-test-add-new="instance"]');
      await waitFor('[data-test-card-chooser-modal]');

      // A real card, but in the base realm — outside the consuming realm
      // the chooser is locked to. The chooser's hard scope applies to
      // pasted URLs too: revealing this card would let Go return a
      // cross-realm selection.
      await fillIn(
        '[data-test-card-chooser-modal] [data-test-search-field]',
        `${baseRealm.url}types/card`,
      );

      await waitFor(
        '[data-test-card-chooser-modal] [data-test-search-sheet-empty]',
        { timeout: 10000 },
      );
      assert
        .dom('[data-test-card-chooser-modal] [data-section-sid^="url:"]')
        .doesNotExist(
          'no URL-paste section is offered for an out-of-scope card',
        );
      assert
        .dom('[data-test-card-chooser-modal] [data-test-search-sheet-empty]')
        .containsText(
          'is not in the realms this chooser is limited to',
          'the empty state explains the card is out of scope, not missing',
        );
      assert
        .dom('[data-test-card-chooser-modal] [data-test-search-label]')
        .containsText('0 results', 'the summary does not count the card');
      assert
        .dom(
          '[data-test-card-chooser-modal] [data-test-item-button]:not([data-test-recent-card-result])',
        )
        .doesNotExist('there is no tile to select besides Recents');
      assert
        .dom('[data-test-card-chooser-go-button]')
        .isDisabled('a cross-realm card cannot be returned by the chooser');
    });

    test('renders a per-rule warning when a path is malformed', async function (assert) {
      await renderRealmConfigEdit([
        { path: 'docs' }, // missing leading slash
        { path: '/foo bar' }, // disallowed character
      ]);

      let warningTexts = [
        ...document.querySelectorAll('[data-test-path-warning]'),
      ].map((el) => el.textContent?.trim() ?? '');

      assert.strictEqual(
        warningTexts.length,
        2,
        'one warning per malformed rule',
      );
      assert.ok(
        warningTexts.some((t) => t.includes('Path must start with /')),
        'missing-slash warning is rendered',
      );
      assert.ok(
        warningTexts.some((t) =>
          t.includes('Path may only contain letters, numbers'),
        ),
        'invalid-characters warning is rendered',
      );
    });

    test('a repeated path is warned about on the route that repeats it, once', async function (assert) {
      await renderRealmConfigEdit([
        { path: '/docs', redirectTo: '/a' },
        { path: '/docs', redirectTo: '/b' },
        { path: '/pricing', redirectTo: '/c' },
      ]);

      await waitFor('[data-test-route="2"] [data-test-route-warning]');
      assert
        .dom('[data-test-route="2"] [data-test-route-warning="duplicate-path"]')
        .containsText('/docs', 'the second route says its path is taken');
      assert
        .dom('[data-test-route-warning="duplicate-path"]')
        .exists({ count: 1 }, 'the warning is shown once, on that route');
      assert
        .dom('[data-test-duplicate-path-warning]')
        .doesNotExist('no second, realm-wide warning repeats it');
    });

    test('warns when a routing rule points to a card that no longer exists', async function (assert) {
      // The rule links to a card that was never created in the realm, so
      // its `instance` linksTo resolves to a 404 (not-found) once the
      // editor tries to load it. The aggregate warning names the path so
      // the owner can repair or remove the rule before publishing.
      await renderRealmConfigEdit([{ path: '/gone' }], {
        'hostRoutingRules.0.instance': {
          links: { self: './does-not-exist' },
        },
      });

      await waitFor('[data-test-route-warning="invalid-instance"]');
      assert
        .dom(
          '[data-test-route="1"] [data-test-route-warning="invalid-instance"]',
        )
        .containsText(
          'no longer exists',
          'the route with the dead target says so',
        );
    });

    test('a closed route finds out that its card no longer exists', async function (assert) {
      await renderRealmConfigEdit(
        [{ path: '/gone' }],
        {
          'hostRoutingRules.0.instance': {
            links: { self: './does-not-exist' },
          },
        },
        { closed: true },
      );

      await waitUntil(() =>
        document
          .querySelector('[data-test-route-summary]')
          ?.textContent?.includes('Card not found'),
      );
      assert
        .dom('[data-test-route-closed-problem]')
        .containsText('no longer exists');
      assert
        .dom('[data-test-route-status]')
        .hasAttribute('data-test-route-status', 'warned');
      assert.dom('[data-test-routes-warned]').exists();
    });

    test('a route with no path says so, and opening the editor writes nothing', async function (assert) {
      let { adapter } = await renderRealmConfigEdit(
        [{ path: '/', redirectTo: '/a' }, { redirectTo: '/b' }],
        undefined,
        { closed: true },
      );
      let before = JSON.stringify(
        (await adapter.openFile('realm.json'))?.content,
      );

      await openAllRoutes();
      await waitFor('[data-test-route="2"] [data-test-route-warning]');
      assert
        .dom('[data-test-route="2"] [data-test-route-warning="invalid-path"]')
        .containsText('This route has no address');
      await settled();
      assert.strictEqual(
        JSON.stringify((await adapter.openFile('realm.json'))?.content),
        before,
        'realm.json is not changed by opening the editor',
      );
    });

    test('the chooser gets a consuming realm even when no RealmURLContext is provided (code submode)', async function (assert) {
      // The interact-submode test above renders the realm config
      // through an operator-mode stack item, which provides
      // `RealmURLContext` — so LinksToEditor could derive
      // `consumingRealm` either from that context or from the
      // explicit `@consumingRealm` arg threaded by RoutingRuleEdit.
      // In code submode the realm config renders through the
      // playground / spec preview, OUTSIDE any stack item, so
      // `RealmURLContext` is absent.
      //
      // Reproduce that condition directly: load the realm config from
      // the realm (so its FieldDef instances have `[realmContext]`
      // populated by `propagateRealmContext`) and render it via
      // `renderCard`, which does not provide any operator-mode
      // context. Then stub the global card-chooser registration to
      // capture the opts that `chooseCard()` was invoked with, so the
      // test can prove `consumingRealm` (and a derived
      // `lockConsumingRealm`) flow through the model-level derivation
      // rather than the context fallback.
      await getService('loader-service').loader.import(
        '@cardstack/base/card-api',
      );

      await setupIntegrationTestRealm({
        mockMatrixUtils,
        permissions: {
          '@testuser:localhost': ['read', 'write', 'realm-owner'],
        },
        contents: {
          '.realm.json': `{ "name": "${realmName}" }`,
          'realm.json': {
            data: {
              type: 'card',
              attributes: { hostRoutingRules: [{ path: '/docs' }] },
              meta: {
                adoptsFrom: {
                  module: '@cardstack/base/realm-config',
                  name: 'RealmConfig',
                },
              },
            },
          },
        },
      });

      let store = getService('store');
      let realmConfig = await store.get(`${testRealmURL}realm`);

      let capturedOpts: any;
      let originalChooser = (globalThis as any)._CARDSTACK_CARD_CHOOSER;
      (globalThis as any)._CARDSTACK_CARD_CHOOSER = {
        chooseCard: async (_query: any, opts: any) => {
          capturedOpts = opts;
          return undefined;
        },
      };

      // LinksToEditor only renders its add-new affordance when
      // `permissions.canWrite` is truthy — that's normally provided by
      // the stack item (interact) or the playground panel (code) via
      // `PermissionsContext`. Without operator-mode mounted, the test
      // has to provide it explicitly, otherwise LinksToEditor renders
      // its "- Empty -" placeholder and `[data-test-add-new]` is
      // missing.
      let permissions: Permissions = { canRead: true, canWrite: true };
      provideConsumeContext(PermissionsContextName, permissions);

      try {
        await renderCard(
          getService('loader-service').loader,
          realmConfig as InstanceType<
            typeof import('@cardstack/base/card-api').CardDef
          >,
          'edit',
        );
        await openAllRoutes();
        await waitFor('[data-test-add-new="instance"]');
        await click('[data-test-add-new="instance"]');

        assert.ok(capturedOpts, 'chooseCard was invoked');
        assert.strictEqual(
          (capturedOpts?.consumingRealm as URL | undefined)?.href,
          testRealmURL,
          'consumingRealm reaches the chooser via @consumingRealm, not RealmURLContext',
        );
        assert.true(
          capturedOpts?.lockConsumingRealm,
          'lockConsumingRealm is honored when a consumingRealm is actually present',
        );
      } finally {
        (globalThis as any)._CARDSTACK_CARD_CHOOSER = originalChooser;
      }
    });

    test('a rule with a redirect target renders the redirect editor', async function (assert) {
      await renderRealmConfigEdit([
        { path: '/tos', redirectTo: '/terms', statusCode: 301 },
      ]);

      assert
        .dom(
          '[data-test-routing-rule-kind] [data-test-pretui-radio-option="redirect"] input[type="radio"]',
        )
        .isChecked('the kind toggle reflects the stored redirect');
      assert
        .dom('[data-test-redirect-input]')
        .hasValue('/terms', 'the stored target is shown');
      assert
        .dom('[data-test-status-code-select]')
        .containsText('301', 'the stored status code is selected');
      assert
        .dom('[data-test-add-new="instance"]')
        .doesNotExist('the card chooser is not shown for a redirect rule');
    });

    test('switching a rule to a redirect swaps the target editor and validates the target', async function (assert) {
      await renderRealmConfigEdit([{ path: '/docs' }]);

      assert
        .dom('[data-test-redirect-input]')
        .doesNotExist('a card rule shows no redirect editor');

      await click(
        '[data-test-routing-rule-kind] [data-test-pretui-radio-option="redirect"] input[type="radio"]',
      );
      assert.dom('[data-test-redirect-input]').exists();
      assert
        .dom('[data-test-add-new="instance"]')
        .doesNotExist('the card chooser is replaced by the redirect editor');

      await fillIn('[data-test-redirect-input]', 'terms');
      assert
        .dom('[data-test-redirect-warning]')
        .containsText(
          'Start the address with /, such as /about, or enter a full http(s) URL.',
          'a slash-less target warns',
        );

      await fillIn('[data-test-redirect-input]', 'https://example.com/terms');
      assert
        .dom('[data-test-redirect-warning]')
        .doesNotExist('an external http(s) URL is allowed');

      await fillIn('[data-test-redirect-input]', '/terms');
      assert
        .dom('[data-test-redirect-warning]')
        .doesNotExist('a realm-relative path is allowed');

      await click(
        '[data-test-routing-rule-kind] [data-test-pretui-radio-option="card"] input[type="radio"]',
      );
      assert
        .dom('[data-test-redirect-input]')
        .doesNotExist('switching back to card removes the redirect editor');
      assert
        .dom('[data-test-add-new="instance"]')
        .exists('switching back to card restores the chooser');
    });

    test('a card route switched to a redirect is saved only when the target field is left', async function (assert) {
      await renderRealmConfigEdit([{ path: '/docs' }], {
        'hostRoutingRules.0.instance': { links: { self: './Pet/mango' } },
      });
      let rule = async () =>
        ((await getService('store').get(`${testRealmURL}realm`)) as any)
          .hostRoutingRules[0];

      await click(
        '[data-test-routing-rule-kind] [data-test-pretui-radio-option="redirect"] input[type="radio"]',
      );
      let input = document.querySelector(
        '[data-test-redirect-input]',
      ) as HTMLInputElement;
      input.value = '/';
      await triggerEvent(input, 'input');
      assert.strictEqual(
        (await rule()).redirectTo,
        undefined,
        'a target typed so far does not remove the card',
      );
      assert
        .dom('[data-test-route-kind-kept]')
        .hasText(
          'Press Enter or leave the field to save the redirect. Until then, the route stays a one-card route.',
        );

      input.value = '/help';
      await triggerEvent(input, 'input');
      await triggerEvent(input, 'change');
      assert.strictEqual(
        (await rule()).redirectTo,
        '/help',
        'leaving the field saves the redirect',
      );
      assert.dom('[data-test-route-kind-kept]').doesNotExist();

      input.value = '/helpdesk';
      await triggerEvent(input, 'input');
      assert.strictEqual(
        (await rule()).redirectTo,
        '/helpdesk',
        'a saved redirect saves each change',
      );
    });

    test('the shown editor follows the model when the rule changes elsewhere', async function (assert) {
      // The same config card can be open in more than one place. The
      // editor derives which target editor to show from the rule itself,
      // so a change made elsewhere is reflected here; a copy of the
      // choice held in component state would shadow it forever, and the
      // next keystroke would write a `redirectTo` that silently beats
      // the instance the other editor had chosen.
      await renderRealmConfigEdit([{ path: '/tos', redirectTo: '/terms' }]);

      assert
        .dom('[data-test-redirect-input]')
        .exists('starts on the redirect editor');

      let store = getService('store');
      let realmConfig = (await store.get(`${testRealmURL}realm`)) as any;
      realmConfig.hostRoutingRules[0].redirectTo = undefined;
      await settled();

      assert
        .dom('[data-test-redirect-input]')
        .doesNotExist('clearing the target elsewhere flips this editor back');
      assert
        .dom(
          '[data-test-routing-rule-kind] [data-test-pretui-radio-option="card"] input[type="radio"]',
        )
        .isChecked('the toggle follows the model rather than a stale copy');
    });

    test('warns when redirect rules loop back on themselves', async function (assert) {
      // The realm drops looping rules when it reads the config, so
      // without this banner the path would just stop routing with no
      // explanation.
      await renderRealmConfigEdit([
        { path: '/tos', redirectTo: '/tos' },
        { path: '/a', redirectTo: '/b' },
        { path: '/b', redirectTo: '/a' },
        { path: '/fine', redirectTo: '/terms' },
      ]);

      await waitFor('[data-test-route-warning="redirect-cycle"]');
      assert
        .dom('[data-test-route="1"] [data-test-route-warning="redirect-cycle"]')
        .exists('the self-redirect is flagged');
      assert
        .dom('[data-test-route="2"] [data-test-route-warning="redirect-cycle"]')
        .exists('one half of the ring is flagged');
      assert
        .dom('[data-test-route="3"] [data-test-route-warning="redirect-cycle"]')
        .exists('the other half of the ring is flagged');
      assert
        .dom('[data-test-route="4"] [data-test-route-warning="redirect-cycle"]')
        .doesNotExist('a terminating redirect is not flagged as a loop');
    });

    test('no redirect-loop warning for rules that terminate', async function (assert) {
      await renderRealmConfigEdit([
        { path: '/tos', redirectTo: '/terms' },
        { path: '/blog', redirectTo: 'https://example.com/blog' },
      ]);

      await waitFor('[data-test-route="1"] [data-test-route-status]');
      assert
        .dom('[data-test-route-warning="redirect-cycle"]')
        .doesNotExist('no warning when nothing loops');
    });

    test('typing into the path input always stores a leading slash', async function (assert) {
      await renderRealmConfigEdit([{}]);

      assert
        .dom('[data-test-path-warning]')
        .doesNotExist('no warning before any input');

      await fillIn('[data-test-path-input] input', 'docs');
      assert
        .dom('[data-test-path-warning]')
        .doesNotExist(
          'typed text is stored with a leading slash, so the missing-slash warning does not fire',
        );

      await fillIn('[data-test-path-input] input', '/foo');
      assert
        .dom('[data-test-path-warning]')
        .doesNotExist(
          'a typed leading slash is not doubled — the accessory remains the only slash',
        );

      await fillIn('[data-test-path-input] input', '//foo');
      assert
        .dom('[data-test-path-warning]')
        .doesNotExist('multiple leading slashes collapse to one');
    });

    test('each route shows its number, full path, form and status', async function (assert) {
      await renderRealmConfigEdit([
        { path: '/docs' },
        {
          path: '/pets/:slug',
          type: { module: './pet', name: 'Pet' },
          match: { name: ':slug' },
        },
        { path: '/p/:id', card: './Pet/:id' },
      ]);

      await waitFor('[data-test-route="2"] [data-test-route-status="served"]');
      assert
        .dom('[data-test-route="1"] [data-test-route-form]')
        .hasText('One card');
      assert
        .dom('[data-test-route="1"] [data-test-route-status]')
        .hasAttribute(
          'data-test-route-status',
          'dropped',
          'a fixed route with no card is not served',
        );
      assert
        .dom('[data-test-route="1"] [data-test-route-warning="missing-form"]')
        .exists('the validator says why');
      assert
        .dom('[data-test-route="2"] [data-test-route-full-path]')
        .hasText('/pets/:slug');
      assert
        .dom('[data-test-route="2"] [data-test-route-form]')
        .hasText('Card by field value');
      assert
        .dom('[data-test-route="2"] [data-test-route-match-field="slug"]')
        .containsText('name', 'the match row shows the field :slug matches');
      assert
        .dom('[data-test-route="2"] [data-test-route-order-note]')
        .hasText('Gives Pet cards their address.');
      assert
        .dom('[data-test-route="3"] [data-test-route-form]')
        .hasText('Card by file path');
      assert
        .dom('[data-test-route="3"] [data-test-route-status]')
        .hasAttribute('data-test-route-status', 'served');
      assert
        .dom('[data-test-route="3"] [data-test-route-order-note]')
        .hasText(
          'Gives the cards in Pet their address, except Pet cards, which route 2 gives an address first.',
          'a later route gives an address only to the cards an earlier one does not fit',
        );
      assert
        .dom('[data-test-routes-summary]')
        .containsText('3 routes', 'the summary counts every route');
      assert.dom('[data-test-routes-served]').hasText('2 served');
      assert.dom('[data-test-routes-dropped]').hasText('1 not served');
    });

    test('a card type and a folder share only the cards of that type in that folder', async function (assert) {
      await renderRealmConfigEdit([
        { path: '/posts/:id', card: './Post/:id' },
        { path: '/notes/:id', card: './Note/:id' },
        {
          path: '/pets/:slug',
          type: { module: './pet', name: 'Pet' },
          match: { name: ':slug' },
        },
      ]);

      await waitFor('[data-test-route="3"] [data-test-route-status="served"]');
      assert
        .dom('[data-test-route="2"] [data-test-route-order-note]')
        .hasText(
          'Gives the cards in Note their address.',
          'a route of another folder gives these cards no address',
        );
      assert
        .dom('[data-test-route="3"] [data-test-route-order-note]')
        .hasText(
          'Gives Pet cards their address, except the ones in Post and the ones in Note, which routes 1, 2 give an address first.',
          'a folder route takes only the cards of this type in its folder',
        );
    });

    test('dynamic siblings that match the same path say which is tried first', async function (assert) {
      await renderRealmConfigEdit([
        {
          path: '/:slug',
          type: { module: './pet', name: 'Pet' },
          match: { name: ':slug' },
        },
        { path: '/:id', card: './Pet/:id' },
      ]);

      await waitFor('[data-test-route="2"] [data-test-route-status="served"]');
      assert
        .dom('[data-test-route="2"]')
        .containsText(
          'Tried after route 1, for a path that both match.',
          'the later sibling says it is tried after the earlier one',
        );
      assert
        .dom('[data-test-route-warning="duplicate-path"]')
        .doesNotExist('dynamic siblings may share a path');
    });

    test('switching a route to a field match shows a match row for each :name', async function (assert) {
      await renderRealmConfigEdit([{ path: '/pets/:kind/:slug' }]);

      await click(
        '[data-test-routing-rule-kind] [data-test-pretui-radio-option="field-match"] input[type="radio"]',
      );
      assert
        .dom('[data-test-add-new="instance"]')
        .doesNotExist('the card chooser is gone');
      assert.dom('[data-test-route-match-field="kind"]').exists();
      assert.dom('[data-test-route-match-field="slug"]').exists();

      assert
        .dom('[data-test-route-match-field="kind"]')
        .containsText('Choose a card type first');

      await choose('[data-test-route-type-select]', 'Pet');
      assert.dom('[data-test-route-type-select]').containsText('Pet');
      await waitUntil(() =>
        document
          .querySelector('[data-test-route-match-field="kind"]')
          ?.textContent?.includes('Choose a card value'),
      );
      await choose('[data-test-route-match-field="kind"]', 'name');
      assert
        .dom('[data-test-route-match-field="kind"]')
        .containsText('name', 'the picked field is shown');
    });

    test('a filter is built from conditions', async function (assert) {
      let { adapter } = await renderRealmConfigEdit([
        {
          path: '/pets/:slug',
          type: { module: './pet', name: 'Pet' },
          match: { name: ':slug' },
        },
      ]);
      let storedWhere = async () => {
        let file = await adapter.openFile('realm.json');
        return JSON.parse(file!.content as string).data.attributes
          .hostRoutingRules[0].where;
      };

      await waitFor('[data-test-route-status="served"]');
      await waitUntil(() =>
        document
          .querySelector('[data-test-route-type-select]')
          ?.textContent?.includes('Pet (1 card)'),
      );
      assert
        .dom('[data-test-route-type-select]')
        .doesNotContainText('http', 'the saved type is shown by its name');
      assert
        .dom('[data-test-filter-hint]')
        .containsText('Every card of the type gets an address');
      assert.dom('[data-test-filter-condition]').doesNotExist();
      assert.dom('[data-test-filter-json-preview]').doesNotExist();

      await click('[data-test-filter-add]');
      assert
        .dom('[data-test-filter-condition="0"]')
        .containsText('Only cards where');
      assert.deepEqual(
        await optionsOf('[data-test-filter-field="0"]'),
        ['name', 'adopted'],
        'a condition offers the fields of the type, not the ones every card has',
      );
      assert
        .dom('[data-test-filter-hint]')
        .containsText('Fill in every condition');
      await choose('[data-test-filter-field="0"]', 'name');
      assert.strictEqual(
        await storedWhere(),
        undefined,
        'a condition with no value is not saved',
      );
      assert
        .dom('[data-test-filter-json-preview]')
        .doesNotExist('a condition with no value makes no filter');
      await fillIn('[data-test-filter-value="0"]', 'Mango');
      await waitForAsync(async () => (await storedWhere()) !== undefined);
      assert.deepEqual(await storedWhere(), { eq: { name: 'Mango' } });
      assert.deepEqual(
        JSON.parse(
          document.querySelector('[data-test-filter-json-preview]')!
            .textContent!,
        ),
        { eq: { name: 'Mango' } },
        'the conditions show the filter as JSON',
      );

      await choose('[data-test-filter-negate="0"]', 'is not');
      await waitForAsync(async () => (await storedWhere())?.not);
      assert.deepEqual(await storedWhere(), {
        not: { eq: { name: 'Mango' } },
      });

      // A yes or no field offers Yes and No, and saves true or false.
      await click('[data-test-filter-add]');
      await choose('[data-test-filter-field="1"]', 'adopted');
      await waitForAsync(async () => (await storedWhere())?.every);
      assert.deepEqual(await storedWhere(), {
        every: [{ not: { eq: { name: 'Mango' } } }, { eq: { adopted: true } }],
      });
      await choose('[data-test-filter-value="1"]', 'No');
      await waitUntil(
        async () => (await storedWhere())?.every?.[1]?.eq?.adopted === false,
      );

      await click('[data-test-filter-remove="1"]');
      await click('[data-test-filter-remove="0"]');
      await waitForAsync(async () => (await storedWhere()) === undefined);
      assert.dom('[data-test-filter-condition]').doesNotExist();
    });

    test('a route whose card type cannot be read says so and locks its filter', async function (assert) {
      await renderRealmConfigEdit([
        {
          path: '/stars/:id',
          type: { module: './star', name: 'Star' },
          where: { eq: { featured: true } },
        },
      ]);
      await waitUntil(() =>
        document
          .querySelector('[data-test-filter-hint]')
          ?.textContent?.includes('can’t be read'),
      );
      assert
        .dom('[data-test-address-value="1"]')
        .containsText('The card type can’t be read');
      assert.dom('[data-test-filter-add]').isDisabled();
      assert.dom('[data-test-filter-value="0"]').isDisabled();
      assert.dom('[data-test-filter-remove="0"]').exists();
      assert.dom('[data-test-route-type-select]').containsText('Star (./star)');
      await waitFor('[data-test-route-warning="type-unavailable"]');
      assert
        .dom('[data-test-route-warning="type-unavailable"]')
        .containsText('The card type Star in ./star can’t be read.');
      assert
        .dom('[data-test-route-warning="type-unavailable"]')
        .doesNotContainText('http://');
    });

    test('a filter the conditions cannot show is shown as JSON', async function (assert) {
      let { adapter } = await renderRealmConfigEdit([
        {
          path: '/pets/:slug',
          type: { module: './pet', name: 'Pet' },
          match: { name: ':slug' },
          where: { any: [{ eq: { name: 'Mango' } }, { eq: { name: 'Kiwi' } }] },
        },
      ]);
      let storedWhere = async () => {
        let file = await adapter.openFile('realm.json');
        return JSON.parse(file!.content as string).data.attributes
          .hostRoutingRules[0].where;
      };
      await waitFor('[data-test-route-status="served"]');
      assert.dom('[data-test-route-where-input]').exists();
      assert.dom('[data-test-filter-rows]').doesNotExist();

      await fillIn(
        '[data-test-route-where-input]',
        '{ "matches": { "name": "Mango" } }',
      );
      assert
        .dom('[data-test-route-where-status]')
        .hasAttribute('data-test-route-where-status', 'bad');
      assert
        .dom('[data-test-route-where-status]')
        .containsText('The route keeps the last filter that worked.');
      await settled();
      assert.deepEqual(
        await storedWhere(),
        { any: [{ eq: { name: 'Mango' } }, { eq: { name: 'Kiwi' } }] },
        'a filter the server would drop the route for is not saved',
      );
      assert
        .dom('[data-test-route-status]')
        .hasAttribute('data-test-route-status', 'served');

      await fillIn('[data-test-route-where-input]', '{ "eq": ');
      assert
        .dom('[data-test-route-where-status]')
        .containsText('Not valid JSON');
      assert
        .dom('[data-test-route-where-input]')
        .exists('JSON that is being typed stays JSON');

      await fillIn(
        '[data-test-route-where-input]',
        '{ "eq": { "name": "Kiwi" } }',
      );
      await waitForAsync(
        async () => (await storedWhere())?.eq?.name === 'Kiwi',
      );
      await click('[data-test-filter-rows]');
      assert.dom('[data-test-filter-condition="0"]').exists();
      assert.dom('[data-test-filter-value="0"]').hasValue('Kiwi');
      assert.deepEqual(
        await storedWhere(),
        { eq: { name: 'Kiwi' } },
        'showing the filter as conditions changes nothing',
      );
    });

    test('a new route is saved only with a finished filter', async function (assert) {
      let { adapter } = await renderRealmConfigEdit([
        { path: '/docs', redirectTo: '/a' },
      ]);
      let storedRules = async () => {
        let file = await adapter.openFile('realm.json');
        return JSON.parse(file!.content as string).data.attributes
          .hostRoutingRules;
      };
      let newRoute = '[data-test-new-route]';

      await click('[data-test-route-list] ~ [data-test-add-route]');
      await click(
        `${newRoute} [data-test-pretui-radio-option="field-match"] input[type="radio"]`,
      );
      assert
        .dom('[data-test-new-route-missing]')
        .hasText('Choose a card type, and add a card value to the address.');
      assert.dom(`${newRoute} [data-test-filter-add]`).isDisabled();
      assert
        .dom(`${newRoute} [data-test-filter-hint]`)
        .containsText('Choose a card type first');

      await choose(`${newRoute} [data-test-route-type-select]`, 'Pet');
      assert
        .dom('[data-test-new-route-missing]')
        .hasText('Add a card value to the address.');
      await fillIn(`${newRoute} [data-test-address-text="0"]`, 'pets');
      await waitUntil(() =>
        document
          .querySelector(`${newRoute} [data-test-address-value="1"]`)
          ?.textContent?.includes('Choose a card value'),
      );
      assert.deepEqual(
        await optionsOf(`${newRoute} [data-test-address-value="1"]`),
        ['name', 'adopted'],
        'a card value offers the fields of the type, not the ones every card has',
      );
      await choose(`${newRoute} [data-test-address-value="1"]`, 'name');
      assert.dom('[data-test-new-route-save]').isEnabled();

      await click(`${newRoute} [data-test-filter-add]`);
      await choose(`${newRoute} [data-test-filter-field="0"]`, 'adopted');
      await click(`${newRoute} [data-test-filter-add]`);
      await choose(`${newRoute} [data-test-filter-field="1"]`, 'name');
      assert.dom('[data-test-new-route-save]').isDisabled();
      assert
        .dom('[data-test-new-route-missing]')
        .hasText('Fill in every condition of the filter, or remove it.');
      await fillIn(`${newRoute} [data-test-filter-value="1"]`, 'Mango');
      assert.dom('[data-test-new-route-save]').isEnabled();

      await click('[data-test-new-route-save]');
      await waitForAsync(async () => (await storedRules())?.length === 2);
      assert.deepEqual((await storedRules())[1], {
        path: '/pets/:name',
        type: { module: './pet', name: 'Pet' },
        match: { name: ':name' },
        where: {
          every: [{ eq: { adopted: true } }, { eq: { name: 'Mango' } }],
        },
      });
    });

    test('a nested field match with one link to its parent leaves parent unset', async function (assert) {
      let { adapter } = await renderRealmConfigEdit([
        {
          path: '/c/:category',
          type: { module: './site', name: 'Category' },
          match: { slug: ':category' },
          routes: [
            {
              path: '/:product',
              type: { module: './site', name: 'Product' },
              match: { slug: ':product' },
            },
          ],
        },
      ]);
      let storedChild = async () => {
        let file = await adapter.openFile('realm.json');
        return JSON.parse(file!.content as string).data.attributes
          .hostRoutingRules[0].routes[0];
      };

      await waitFor('[data-test-route="1.1"]');
      assert
        .dom('[data-test-route="1.1"] [data-test-route-full-path]')
        .hasText('/c/:category/:product');
      await waitFor(
        '[data-test-route="1.1"] [data-test-route-status="served"]',
      );
      await waitUntil(() =>
        document
          .querySelector(
            '[data-test-route="1.1"] [data-test-route-parent-select]',
          )
          ?.textContent?.includes('Automatic (category, the only link)'),
      );
      assert
        .dom('[data-test-route="1.1"] [data-test-route-parent-select]')
        .containsText('Automatic', 'the only link is not written');
      assert
        .dom('[data-test-route="1.1"] [data-test-route-parent-hint]')
        .containsText('Not needed: category is the only link');

      await fillIn(
        '[data-test-route="1.1"] [data-test-route-name-input]',
        'product',
      );
      await waitForAsync(async () => (await storedChild())?.name === 'product');
      assert.notOk(
        'parent' in (await storedChild()),
        'an edit of the route does not write parent either',
      );
      assert
        .dom('[data-test-route="1.1"] [data-test-route-status]')
        .hasAttribute('data-test-route-status', 'served');
      // Route 1's element holds its child, so the count is the child's link.
      assert
        .dom('[data-test-route-parent]')
        .exists({ count: 1 }, 'only the child route has a parent link');
    });

    test('a card route whose saved type is {} is still a card route', async function (assert) {
      // An empty CodeRefField, as a realm.json written by hand can hold.
      await renderRealmConfigEdit([{ path: '/', type: {} }], {
        'hostRoutingRules.0.instance': {
          links: { self: './Pet/mango' },
        },
      });

      await waitFor('[data-test-route="1"] [data-test-route-status]');
      assert
        .dom('[data-test-route="1"] [data-test-route-form]')
        .hasText('One card', 'an empty type does not make a field match');
      assert
        .dom('[data-test-route="1"] [data-test-route-status]')
        .hasAttribute('data-test-route-status', 'served');
      assert
        .dom('[data-test-route="1"] [data-test-route-type-select]')
        .doesNotExist('the field-match controls are not shown');
    });

    test('a saved route keeps only the keys it uses', async function (assert) {
      let { adapter } = await renderRealmConfigEdit([
        { path: '/docs', redirectTo: '/a' },
      ]);
      let storedRule = async () => {
        let file = await adapter.openFile('realm.json');
        return JSON.parse(file!.content as string).data.attributes
          .hostRoutingRules[0];
      };

      await fillIn('[data-test-route-name-input]', 'docs');
      await waitForAsync(async () => (await storedRule())?.name === 'docs');
      assert.deepEqual(
        await storedRule(),
        { path: '/docs', redirectTo: '/a', name: 'docs' },
        'no null, empty type or empty child list is written',
      );
    });

    test('picking a route type saves nothing until its first value', async function (assert) {
      let { adapter } = await renderRealmConfigEdit(
        [{ path: '/', name: 'home' }],
        {
          'hostRoutingRules.0.instance': {
            links: { self: './Pet/mango' },
          },
        },
      );
      let stored = async () => {
        let file = await adapter.openFile('realm.json');
        let doc = JSON.parse(file!.content as string).data;
        return {
          rule: doc.attributes.hostRoutingRules[0],
          link: doc.relationships?.['hostRoutingRules.0.instance']?.links?.self,
        };
      };
      let cardIdRadio =
        '[data-test-routing-rule-kind] [data-test-pretui-radio-option="card-id"] input[type="radio"]';
      let cardRadio =
        '[data-test-routing-rule-kind] [data-test-pretui-radio-option="card"] input[type="radio"]';

      await waitFor('[data-test-route-change-card]');
      await click(cardIdRadio);
      assert
        .dom('[data-test-route-card-folder]')
        .containsText('Choose where the cards are');
      assert
        .dom('[data-test-route-form]')
        .hasText('Card by file path', 'the header shows the picked type');
      assert
        .dom('[data-test-route-kind-kept]')
        .hasText(
          'Choose where the cards are, and add the file name to the address. Until then, the route stays a one-card route.',
        );

      // A save for another reason writes the route as it was.
      await fillIn('[data-test-route-name-input]', 'start');
      await waitForAsync(async () => (await stored()).rule?.name === 'start');
      let saved = await stored();
      assert.deepEqual(
        saved.rule,
        { path: '/', name: 'start' },
        'no blank card file path is saved',
      );
      assert.ok(
        String(saved.link).endsWith('Pet/mango'),
        'the chosen card is kept',
      );

      // Picking the saved type again shows its settings again.
      await click(cardRadio);
      assert.dom('[data-test-route-change-card]').exists();
      assert.dom('[data-test-route-kind-kept]').doesNotExist();

      // The first value of the new type saves the type.
      await click(cardIdRadio);
      await fillIn('[data-test-address-text="0"]', 'p');
      await choose('[data-test-address-value="1"]', 'file name');
      await choose('[data-test-route-card-folder]', 'Pet');
      await waitForAsync(
        async () => (await stored()).rule?.card === './Pet/:id',
      );
      saved = await stored();
      assert.deepEqual(saved.rule, {
        path: '/p/:id',
        name: 'start',
        card: './Pet/:id',
      });
      assert.strictEqual(saved.link, null, 'the card link is cleared');
    });

    test('a route switched to a card by field value is saved only when complete', async function (assert) {
      let { adapter } = await renderRealmConfigEdit(
        [{ path: '/', name: 'home' }],
        {
          'hostRoutingRules.0.instance': {
            links: { self: './Pet/mango' },
          },
        },
      );
      let stored = async () => {
        let file = await adapter.openFile('realm.json');
        let doc = JSON.parse(file!.content as string).data;
        return {
          rule: doc.attributes.hostRoutingRules[0],
          link: doc.relationships?.['hostRoutingRules.0.instance']?.links?.self,
        };
      };

      await waitFor('[data-test-route-status="served"]');
      await click(
        '[data-test-routing-rule-kind] [data-test-pretui-radio-option="field-match"] input[type="radio"]',
      );
      assert
        .dom('[data-test-route-status]')
        .doesNotExist('the saved route’s status is not shown for another type');

      await choose('[data-test-route-type-select]', 'Pet');
      assert.dom('[data-test-route-type-select]').containsText('Pet');
      await fillIn('[data-test-address-text="0"]', 'pets');
      await waitUntil(() =>
        document
          .querySelector('[data-test-address-value="1"]')
          ?.textContent?.includes('Choose a card value'),
      );

      // A save for another reason writes the route as it was.
      await fillIn('[data-test-route-name-input]', 'start');
      await waitForAsync(async () => (await stored()).rule?.name === 'start');
      let saved = await stored();
      assert.deepEqual(
        saved.rule,
        { path: '/', name: 'start' },
        'neither the card type nor the address is saved yet',
      );
      assert.ok(String(saved.link).endsWith('Pet/mango'), 'the card is kept');

      await choose('[data-test-address-value="1"]', 'name');
      await waitUntil(
        async () => (await stored()).rule?.path === '/pets/:name',
      );
      saved = await stored();
      assert.deepEqual(saved.rule, {
        path: '/pets/:name',
        name: 'start',
        type: { module: './pet', name: 'Pet' },
        match: { name: ':name' },
      });
      assert.strictEqual(saved.link, null, 'the card link is cleared');
    });

    test('an address typed while the route type is not saved is saved with the type', async function (assert) {
      let { adapter } = await renderRealmConfigEdit([{ path: '/docs' }], {
        'hostRoutingRules.0.instance': { links: { self: './Pet/mango' } },
      });
      let storedRule = async () => {
        let file = await adapter.openFile('realm.json');
        return JSON.parse(file!.content as string).data.attributes
          .hostRoutingRules[0];
      };

      await waitFor('[data-test-route-status="served"]');
      await click(
        '[data-test-routing-rule-kind] [data-test-pretui-radio-option="redirect"] input[type="radio"]',
      );
      await fillIn('[data-test-path-input] input', 'old-docs');

      assert.deepEqual(
        await storedRule(),
        { path: '/docs' },
        'the one-card route keeps its address',
      );
      assert.dom('[data-test-path-input] input').hasValue('old-docs');

      await fillIn('[data-test-redirect-input]', '/help');
      await triggerEvent('[data-test-redirect-input]', 'change');
      await waitForAsync(
        async () => (await storedRule()).redirectTo === '/help',
      );
      assert.strictEqual(
        (await storedRule()).path,
        '/old-docs',
        'the address is saved with the redirect',
      );
    });

    test('a route switched to a card by field value waits for its filter to be filled in', async function (assert) {
      let { adapter } = await renderRealmConfigEdit([{ path: '/' }], {
        'hostRoutingRules.0.instance': { links: { self: './Pet/mango' } },
      });
      let storedRule = async () => {
        let file = await adapter.openFile('realm.json');
        return JSON.parse(file!.content as string).data.attributes
          .hostRoutingRules[0];
      };

      await waitFor('[data-test-route-status="served"]');
      await click(
        '[data-test-routing-rule-kind] [data-test-pretui-radio-option="field-match"] input[type="radio"]',
      );
      await choose('[data-test-route-type-select]', 'Pet');
      await fillIn('[data-test-address-text="0"]', 'pets');
      await click('[data-test-filter-add]');
      await choose('[data-test-filter-field="0"]', 'name');
      await waitUntil(() =>
        document
          .querySelector('[data-test-address-value="1"]')
          ?.textContent?.includes('Choose a card value'),
      );
      await choose('[data-test-address-value="1"]', 'name');
      await settled();
      assert.deepEqual(
        await storedRule(),
        { path: '/' },
        'a condition with no value keeps the route as it is',
      );

      await fillIn('[data-test-filter-value="0"]', 'Mango');
      await waitForAsync(
        async () => (await storedRule()).path === '/pets/:name',
      );
      assert.deepEqual(await storedRule(), {
        path: '/pets/:name',
        type: { module: './pet', name: 'Pet' },
        match: { name: ':name' },
        where: { eq: { name: 'Mango' } },
      });
    });

    test('a route switched to a card by field value waits for its JSON filter to be fixed', async function (assert) {
      let { adapter } = await renderRealmConfigEdit([{ path: '/' }], {
        'hostRoutingRules.0.instance': { links: { self: './Pet/mango' } },
      });
      let storedRule = async () => {
        let file = await adapter.openFile('realm.json');
        return JSON.parse(file!.content as string).data.attributes
          .hostRoutingRules[0];
      };

      await waitFor('[data-test-route-status="served"]');
      await click(
        '[data-test-routing-rule-kind] [data-test-pretui-radio-option="field-match"] input[type="radio"]',
      );
      await choose('[data-test-route-type-select]', 'Pet');
      await fillIn('[data-test-address-text="0"]', 'pets');
      await click('[data-test-filter-json]');
      await fillIn('[data-test-route-where-input]', '{ "eq": ');
      await waitUntil(() =>
        document
          .querySelector('[data-test-address-value="1"]')
          ?.textContent?.includes('Choose a card value'),
      );
      await choose('[data-test-address-value="1"]', 'name');
      await settled();
      assert.deepEqual(
        await storedRule(),
        { path: '/' },
        'a JSON filter that is not valid keeps the route as it is',
      );
      assert
        .dom('[data-test-route-kind-kept]')
        .hasText(
          'Fix the filter, or clear it. Until then, the route stays a one-card route.',
        );

      await fillIn(
        '[data-test-route-where-input]',
        '{ "eq": { "name": "Mango" } }',
      );
      await waitForAsync(
        async () => (await storedRule()).path === '/pets/:name',
      );
      assert.deepEqual(await storedRule(), {
        path: '/pets/:name',
        type: { module: './pet', name: 'Pet' },
        match: { name: ':name' },
        where: { eq: { name: 'Mango' } },
      });
    });

    test('a card by field value route switched to a redirect is saved without its card type', async function (assert) {
      let { adapter } = await renderRealmConfigEdit([
        {
          path: '/pets/:slug',
          type: { module: './pet', name: 'Pet' },
          match: { name: ':slug' },
          where: { eq: { name: 'Mango' } },
        },
      ]);
      let storedRule = async () => {
        let file = await adapter.openFile('realm.json');
        return JSON.parse(file!.content as string).data.attributes
          .hostRoutingRules[0];
      };

      await waitFor('[data-test-route-status="served"]');
      await click(
        '[data-test-routing-rule-kind] [data-test-pretui-radio-option="redirect"] input[type="radio"]',
      );
      await fillIn('[data-test-redirect-input]', '/animals/:slug');
      await triggerEvent('[data-test-redirect-input]', 'change');
      await waitForAsync(
        async () => (await storedRule()).redirectTo === '/animals/:slug',
      );
      assert.deepEqual(await storedRule(), {
        path: '/pets/:slug',
        redirectTo: '/animals/:slug',
      });
      assert.dom('[data-test-route-refused]').doesNotExist();
    });

    test('an address part the server would not serve is not saved', async function (assert) {
      let { adapter } = await renderRealmConfigEdit([
        {
          path: '/pets/:name',
          type: { module: './pet', name: 'Pet' },
          match: { name: ':name' },
        },
      ]);
      let storedRule = async () => {
        let file = await adapter.openFile('realm.json');
        return JSON.parse(file!.content as string).data.attributes
          .hostRoutingRules[0];
      };

      await waitFor('[data-test-route-status="served"]');
      await fillIn('[data-test-address-text="0"]', '..');

      assert.strictEqual(
        (await storedRule()).path,
        '/pets/:name',
        'the route keeps its address',
      );
      assert.dom('[data-test-route-refused]').containsText('Not saved:');
      assert.dom('[data-test-address-text="0"]').hasValue('..');

      await fillIn('[data-test-address-text="0"]', 'animals');
      await waitUntil(
        async () => (await storedRule()).path === '/animals/:name',
      );
      assert.dom('[data-test-route-refused]').doesNotExist();
    });

    test('a route with child routes is not saved as a redirect until they are removed', async function (assert) {
      let { adapter } = await renderRealmConfigEdit(
        [{ path: '/', routes: [{ path: '/old', redirectTo: '/' }] }],
        { 'hostRoutingRules.0.instance': { links: { self: './Pet/mango' } } },
        { closed: true },
      );
      let storedRule = async () => {
        let file = await adapter.openFile('realm.json');
        return JSON.parse(file!.content as string).data.attributes
          .hostRoutingRules[0];
      };
      let route = '[data-test-route="1"]';

      await click(`${route} [data-test-route-toggle]`);
      await waitFor(`${route} [data-test-route-status="served"]`);
      await click(
        `${route} [data-test-routing-rule-kind] [data-test-pretui-radio-option="redirect"] input[type="radio"]`,
      );
      await fillIn(`${route} [data-test-redirect-input]`, '/help');
      await triggerEvent(`${route} [data-test-redirect-input]`, 'change');

      assert.strictEqual(
        (await storedRule()).redirectTo,
        undefined,
        'the redirect is not saved',
      );
      assert
        .dom(`${route} [data-test-route-refused]`)
        .containsText(
          'Not saved: A redirect can’t have routes under it. Remove them first.',
        );
      assert
        .dom('[data-test-route="1.1"]')
        .exists('the child routes still show, to be removed');
      assert
        .dom(`${route} [data-test-child-routes] [data-test-add-route]`)
        .doesNotExist('a redirect gets no new child routes');

      await click(`${route} [data-test-child-routes] [data-test-remove-route]`);
      await waitForAsync(async () => !(await storedRule()).routes?.length);
      await triggerEvent(`${route} [data-test-redirect-input]`, 'change');
      await waitForAsync(
        async () => (await storedRule()).redirectTo === '/help',
      );
      assert.dom(`${route} [data-test-route-refused]`).doesNotExist();
    });

    test('a chosen card can be changed with a labeled button', async function (assert) {
      await renderRealmConfigEdit([{ path: '/' }], {
        'hostRoutingRules.0.instance': {
          links: { self: './Pet/mango' },
        },
      });

      await waitFor('[data-test-route-change-card]');
      assert
        .dom('[data-test-route-remove-card]')
        .doesNotExist('a one-card route always has a card: it can be changed');
      await click('[data-test-route-change-card]');
      await waitFor('[data-test-card-chooser-modal]');
      assert
        .dom('[data-test-card-chooser-modal]')
        .exists('the card chooser opens');
    });

    test('without Host Mode v2, the status pages are hidden and do not show as routes', async function (assert) {
      await renderRealmConfigEdit([
        { path: '/docs', redirectTo: '/a' },
        { path: '404', card: './Pet/mango' },
        { path: '500', card: './Pet/gone' },
      ]);

      await waitFor('[data-test-route-item]');
      assert
        .dom('[data-test-route-item]')
        .exists({ count: 1 }, 'only the route is in the list of routes');
      assert.dom('[data-test-routes-count]').hasText('1 route');
      assert
        .dom('[data-test-status-pages]')
        .doesNotExist('status pages are part of Host Mode v2');
    });

    module('with Host Mode v2', function (hooks) {
      setupFeatureFlag(hooks, 'hostModeV2');
      setupCatalogTestSubset(hooks);

      // A policy that lets visitors who are not signed in read a pet when
      // `anonymousRead`, and otherwise lets only signed-in callers read one.
      function petPolicy(anonymousRead: boolean): LooseSingleCardDocument {
        return {
          data: {
            type: 'card',
            attributes: {
              rules: [
                {
                  targetType: { module: `${testRealmURL}pet`, name: 'Pet' },
                  grants: [
                    anonymousRead
                      ? { operation: 'read', where: 'actor() == "anonymous"' }
                      : { operation: 'read' },
                  ],
                },
              ],
            },
            meta: {
              adoptsFrom: {
                module: rri('@cardstack/catalog/realm-policy/realm-policy'),
                name: 'RealmPolicy',
              },
            },
          },
        };
      }

      test('the not found page is chosen with the card chooser, and removed', async function (assert) {
        let { adapter } = await renderRealmConfigEdit([
          { path: '/docs', redirectTo: '/a' },
        ]);
        let storedRules = async () => {
          let file = await adapter.openFile('realm.json');
          return JSON.parse(file!.content as string).data.attributes
            .hostRoutingRules;
        };

        assert
          .dom('[data-test-status-page="404"]')
          .containsText('Not found page');
        assert.dom('[data-test-status-page="500"]').containsText('Error page');
        assert
          .dom('[data-test-status-page="404"] [data-test-status-page-remove]')
          .doesNotExist('a page with no card has nothing to remove');

        await click(
          '[data-test-status-page="404"] [data-test-status-page-choose]',
        );
        await waitFor('[data-test-card-chooser-modal]');
        await waitFor(
          `[data-test-card-chooser-modal] [data-test-item-button="${testRealmURL}Pet/mango"]`,
        );
        assert
          .dom(
            `[data-test-card-chooser-modal] [data-test-realm-url="${baseRealm.url}"]`,
          )
          .doesNotExist('the chooser offers only the cards of this realm');
        await click(
          `[data-test-card-chooser-modal] [data-test-item-button="${testRealmURL}Pet/mango"]`,
        );
        await click('[data-test-card-chooser-go-button]');

        await waitForAsync(async () => (await storedRules()).length === 2);
        assert.deepEqual(
          await storedRules(),
          [
            { path: '/docs', redirectTo: '/a' },
            { path: '404', card: './Pet/mango' },
          ],
          'the page is saved as a rule with the path 404 and the id of the card',
        );
        await waitFor(
          '[data-test-status-page="404"] [data-test-status-page-card]',
        );
        assert
          .dom('[data-test-status-page="404"] [data-test-status-page-card]')
          .containsText('Pet', 'the field shows the chosen card');
        assert
          .dom('[data-test-route-item]')
          .exists({ count: 1 }, 'the page is not in the list of routes');
        assert.dom('[data-test-routes-count]').hasText('1 route');

        await click(
          '[data-test-status-page="404"] [data-test-status-page-remove]',
        );
        await waitForAsync(async () => (await storedRules()).length === 1);
        assert.deepEqual(
          await storedRules(),
          [{ path: '/docs', redirectTo: '/a' }],
          'removing the card removes the rule',
        );
        assert
          .dom('[data-test-status-page="404"] [data-test-status-page-card]')
          .doesNotExist();
      });

      test('a new card for a status page keeps what else the rule holds', async function (assert) {
        let { adapter } = await renderRealmConfigEdit([
          {
            path: '404',
            card: './Pet/gone',
            name: 'lost',
            routes: [{ path: '/more', redirectTo: '/a' }],
          },
          { path: '500' },
        ]);
        let storedRules = async () => {
          let file = await adapter.openFile('realm.json');
          return JSON.parse(file!.content as string).data.attributes
            .hostRoutingRules;
        };

        assert
          .dom(
            '[data-test-status-page="404"] [data-test-status-page-other-fields]',
          )
          .containsText(
            'name, routes',
            'the field names what the rule holds besides its card',
          );
        assert
          .dom('[data-test-status-page="500"] [data-test-status-page-no-card]')
          .exists('a rule with no card says so');
        assert
          .dom('[data-test-status-page="500"] [data-test-status-page-missing]')
          .doesNotExist(
            'a rule with no card has no card that cannot be loaded',
          );
        assert
          .dom(
            '[data-test-status-page="500"] [data-test-status-page-other-fields]',
          )
          .doesNotExist();

        await click(
          '[data-test-status-page="404"] [data-test-status-page-choose]',
        );
        await waitFor(
          `[data-test-card-chooser-modal] [data-test-item-button="${testRealmURL}Pet/mango"]`,
        );
        await click(
          `[data-test-card-chooser-modal] [data-test-item-button="${testRealmURL}Pet/mango"]`,
        );
        await click('[data-test-card-chooser-go-button]');

        await waitForAsync(
          async () => (await storedRules())[0]?.card === './Pet/mango',
        );
        assert.deepEqual(
          (await storedRules())[0],
          {
            path: '404',
            card: './Pet/mango',
            name: 'lost',
            routes: [{ path: '/more', redirectTo: '/a' }],
          },
          'only the card of the rule changes',
        );
      });

      test('removing a status page removes every rule that names it, and keeps the focus', async function (assert) {
        let { adapter } = await renderRealmConfigEdit([
          { path: '404', card: './Pet/mango' },
          { path: '/docs', redirectTo: '/a' },
          { path: '404', card: './Pet/gone' },
        ]);
        let storedRules = async () => {
          let file = await adapter.openFile('realm.json');
          return JSON.parse(file!.content as string).data.attributes
            .hostRoutingRules;
        };

        await click(
          '[data-test-status-page="404"] [data-test-status-page-remove]',
        );
        await waitForAsync(async () => (await storedRules()).length === 1);
        assert.deepEqual(await storedRules(), [
          { path: '/docs', redirectTo: '/a' },
        ]);
        await waitUntil(
          () =>
            document.activeElement ===
            document.querySelector(
              '[data-test-status-page="404"] [data-test-status-page-choose]',
            ),
        );
        assert.ok(true, 'the focus is on the button that is left');
      });

      test('a status page rule shows in its field, not as a route', async function (assert) {
        let { adapter } = await renderRealmConfigEdit([
          { path: '404', card: './Pet/mango' },
          { path: '/docs', redirectTo: '/a' },
          { path: '500', card: './Pet/gone' },
        ]);
        let storedRules = async () => {
          let file = await adapter.openFile('realm.json');
          return JSON.parse(file!.content as string).data.attributes
            .hostRoutingRules;
        };

        assert
          .dom('[data-test-route-item]')
          .exists({ count: 1 }, 'only the route is in the list of routes');
        assert.dom('[data-test-route-full-path]').hasText('/docs');
        assert.dom('[data-test-route-number]').hasText('1');
        assert.dom('[data-test-routes-count]').hasText('1 route');
        assert
          .dom('[data-test-routes-dropped]')
          .doesNotExist('a status page is not counted as a route not served');

        await waitFor(
          '[data-test-status-page="404"] [data-test-status-page-card]',
        );
        assert
          .dom('[data-test-status-page="404"] [data-test-status-page-card]')
          .containsText('Pet');
        await waitFor(
          '[data-test-status-page="500"] [data-test-status-page-missing]',
        );
        assert
          .dom('[data-test-status-page="500"] [data-test-status-page-card-id]')
          .hasText(
            './Pet/gone',
            'a card that cannot be loaded shows by its id',
          );

        // A change to the routes keeps the status pages.
        await fillIn('[data-test-route-name-input]', 'docs');
        await waitForAsync(async () =>
          (await storedRules()).some(
            (rule: { name?: string }) => rule.name === 'docs',
          ),
        );
        await click('[data-test-remove-route="0"]');
        await waitForAsync(async () => (await storedRules()).length === 2);
        assert.deepEqual(
          await storedRules(),
          [
            { path: '404', card: './Pet/mango' },
            { path: '500', card: './Pet/gone' },
          ],
          'removing the last route keeps the status pages',
        );
        assert.dom('[data-test-routes-empty]').exists();

        await click(
          '[data-test-status-page="500"] [data-test-status-page-remove]',
        );
        await waitForAsync(async () => (await storedRules()).length === 1);
        assert.deepEqual(await storedRules(), [
          { path: '404', card: './Pet/mango' },
        ]);
      });

      test('a status page warns when visitors who are not signed in cannot read its card', async function (assert) {
        await renderRealmConfigEdit(
          [
            { path: '404', card: './Pet/mango' },
            { path: '500', card: './Pet/gone' },
          ],
          undefined,
          { policy: petPolicy(false) },
        );

        await waitFor(
          '[data-test-status-page="404"] [data-test-status-page-not-public]',
        );
        assert
          .dom(
            '[data-test-status-page="404"] [data-test-status-page-not-public]',
          )
          .containsText(
            'Visitors who aren’t signed in can’t see this card',
            'the policy opens the card only to signed-in callers',
          );
        assert
          .dom('[data-test-status-page="404"] [data-test-status-page-card]')
          .exists('the chosen card still shows');
        await waitFor(
          '[data-test-status-page="500"] [data-test-status-page-missing]',
        );
        assert
          .dom(
            '[data-test-status-page="500"] [data-test-status-page-not-public]',
          )
          .doesNotExist(
            'a card that cannot be loaded has its own warning only',
          );
      });

      test('a status page does not warn when the realm has public read', async function (assert) {
        await renderRealmConfigEdit(
          [{ path: '404', card: './Pet/mango' }],
          undefined,
          { publicRead: true },
        );

        await waitFor(
          '[data-test-status-page="404"] [data-test-status-page-card]',
        );
        assert
          .dom('[data-test-status-page-not-public]')
          .doesNotExist('visitors can read every card of the realm');
        assert
          .dom(
            '[data-test-status-page="500"] [data-test-status-page-not-public]',
          )
          .doesNotExist('a page with no card has no warning');
      });

      test('a status page does not warn when the realm policy lets visitors who are not signed in read its card', async function (assert) {
        await renderRealmConfigEdit(
          [{ path: '404', card: './Pet/mango' }],
          undefined,
          { policy: petPolicy(true) },
        );

        await waitFor(
          '[data-test-status-page="404"] [data-test-status-page-card]',
        );
        // The editor asks the realm as such a visitor once the card loads.
        await settled();
        assert
          .dom('[data-test-status-page-not-public]')
          .doesNotExist('the policy opens the card to visitors');
      });
    });

    test('a card by file path route shows an example address and card', async function (assert) {
      await renderRealmConfigEdit([{ path: '/p/:id', card: './Pet/:id' }]);

      await waitUntil(() =>
        document
          .querySelector('[data-test-route-card-folder]')
          ?.textContent?.includes('Pet (1 card)'),
      );
      assert
        .dom('[data-test-route-card-folder]')
        .containsText('mango', 'the choice names cards of the folder');
      assert.dom('[data-test-route-card-custom]').doesNotExist();

      assert
        .dom('[data-test-route-card-example]')
        .hasText(
          'With these settings, a visitor to /p/mango sees the card in Pet/mango.json.',
        );
      assert
        .dom('[data-test-route-kind-description]')
        .containsText('Shows a card from a folder of card files');
      assert
        .dom('[data-test-route-card-how]')
        .containsText(
          'A visitor to /posts/hello sees the card in Post/hello.json',
        );
      assert.dom('[data-test-address-text="0"]').hasValue('p');
      assert.dom('[data-test-address-value="1"]').containsText('file name');
      assert
        .dom('[data-test-address-add-value]')
        .doesNotExist('a file path route has one card value');

      await click('[data-test-address-remove="1"]');
      assert
        .dom('[data-test-route-card-example]')
        .doesNotExist('no example while the address is not complete');
      assert
        .dom('[data-test-address-kept]')
        .containsText('keeps the address /p/:id');

      await click('[data-test-address-add-value]');
      await choose('[data-test-address-value="1"]', 'file name');
      assert
        .dom('[data-test-route-card-example]')
        .hasText(
          'With these settings, a visitor to /p/mango sees the card in Pet/mango.json.',
        );
    });

    test('the address of a card by field value route is built from parts', async function (assert) {
      let { adapter } = await renderRealmConfigEdit([
        { path: '/', type: { module: './pet', name: 'Pet' } },
      ]);
      let storedRule = async () => {
        let file = await adapter.openFile('realm.json');
        return JSON.parse(file!.content as string).data.attributes
          .hostRoutingRules[0];
      };

      assert
        .dom('[data-test-address-text="0"]')
        .hasValue('', 'a route with no address starts with fixed text');
      assert.dom('[data-test-address-value="1"]').exists('and a card value');
      assert.dom('[data-test-path-input]').doesNotExist();

      await fillIn('[data-test-address-text="0"]', 'pets');
      assert.strictEqual(
        (await storedRule()).path,
        '/',
        'the address is not saved while a part is empty',
      );
      await waitUntil(() =>
        document
          .querySelector('[data-test-address-value="1"]')
          ?.textContent?.includes('Choose a card value'),
      );
      await choose('[data-test-address-value="1"]', 'name');
      await waitForAsync(
        async () => (await storedRule()).path === '/pets/:name',
      );
      let rule = await storedRule();
      assert.deepEqual(rule.match, { name: ':name' });
      assert
        .dom('[data-test-route-match-example]')
        .hasText(
          'With these settings, a visitor to /pets/example-name sees the Pet card whose name is example-name.',
        );

      await click('[data-test-address-remove="0"]');
      await waitForAsync(async () => (await storedRule()).path === '/:name');
      assert.deepEqual((await storedRule()).match, { name: ':name' });
    });

    test('a card by field value route shows how it works and an example', async function (assert) {
      await renderRealmConfigEdit([
        {
          path: '/pets/:slug',
          type: { module: './pet', name: 'Pet' },
          match: { name: ':slug' },
        },
      ]);

      assert
        .dom('[data-test-route-match-how]')
        .containsText(
          'A visitor to /posts/hello-world sees the Post card whose slug is hello-world',
        );
      assert.dom('[data-test-route-card-how]').doesNotExist();
      assert
        .dom('[data-test-route-match-example]')
        .hasText(
          'With these settings, a visitor to /pets/example-slug sees the Pet card whose name is example-slug.',
        );
    });

    test('a file path the dropdowns cannot show is shown as text', async function (assert) {
      await renderRealmConfigEdit([{ path: '/p/:id', card: 'Pet/:id' }]);
      assert.dom('[data-test-route-card-custom]').hasText('Pet/:id');
      assert
        .dom('[data-test-route-card-folder]')
        .containsText('Choose where the cards are');
    });

    test('the file path example is shown only for a card by file path route', async function (assert) {
      await renderRealmConfigEdit([{ path: '/tos', redirectTo: '/terms' }]);
      assert.dom('[data-test-route-card-how]').doesNotExist();
      await click(
        '[data-test-routing-rule-kind] [data-test-pretui-radio-option="card-id"] input[type="radio"]',
      );
      assert
        .dom('[data-test-route-card-how]')
        .exists('picking the type shows how it works before any value');
    });

    test('moving a route saves its card link with it', async function (assert) {
      let { adapter } = await renderRealmConfigEdit(
        [{ path: '/' }, { path: '/go', redirectTo: '/' }],
        {
          'hostRoutingRules.0.instance': {
            links: { self: './Pet/mango' },
          },
        },
      );
      let stored = async () => {
        let file = await adapter.openFile('realm.json');
        return JSON.parse(file!.content as string).data;
      };

      await click('[data-test-move-route-down="0"]');
      await waitUntil(
        async () =>
          (await stored()).attributes.hostRoutingRules[0]?.path === '/go',
      );
      let data = await stored();
      assert.ok(
        String(
          data.relationships['hostRoutingRules.1.instance']?.links?.self,
        ).endsWith('Pet/mango'),
        'the link moved with its route',
      );
      assert.strictEqual(
        data.relationships['hostRoutingRules.0.instance']?.links?.self,
        null,
        'the route now in the first place clears the link stored there',
      );

      await click('[data-test-remove-route="1"]');
      await waitUntil(
        async () => (await stored()).attributes.hostRoutingRules.length === 1,
      );
      data = await stored();
      assert.deepEqual(
        Object.keys(data.relationships ?? {}).filter((key) =>
          key.startsWith('hostRoutingRules.'),
        ),
        ['hostRoutingRules.0.instance'],
        'a removed route leaves no link behind',
      );
      assert.strictEqual(
        data.relationships['hostRoutingRules.0.instance']?.links?.self,
        null,
        'the route that is left has no card',
      );
    });

    test('routes can be reordered, and the numbers follow', async function (assert) {
      await renderRealmConfigEdit([
        { path: '/first', redirectTo: '/a' },
        { path: '/second', redirectTo: '/b' },
      ]);

      assert
        .dom('[data-test-route="1"] [data-test-route-full-path]')
        .hasText('/first');
      await click('[data-test-move-route-down="0"]');
      assert
        .dom('[data-test-route="1"] [data-test-route-full-path]')
        .hasText('/second', 'the moved route takes the first place');
      assert
        .dom('[data-test-route="2"] [data-test-route-full-path]')
        .hasText('/first');
      assert
        .dom('[data-test-move-route-up="0"]')
        .isDisabled('the first route cannot move up');
      // The moved route is last, so it can't move down again: the focus is
      // on its other move button.
      await waitUntil(
        () =>
          document.activeElement ===
          document.querySelector('[data-test-move-route-up="1"]'),
      );
      assert.ok(true, 'the moved route keeps the focus');
    });

    test('a child route can be added under a card route but not a redirect', async function (assert) {
      await renderRealmConfigEdit([
        { path: '/docs', redirectTo: '/a' },
        { path: '/c/:category', card: './Category/:category' },
      ]);

      assert
        .dom('[data-test-route="1"] [data-test-child-routes]')
        .doesNotExist('a redirect has no child routes');
      await click(
        '[data-test-route="2"] [data-test-child-routes] [data-test-add-route]',
      );
      let newChild = '[data-test-route="2"] [data-test-new-route]';
      await waitFor(newChild);
      assert
        .dom(`${newChild} [data-test-route-form]`)
        .hasText(
          'Card by field value',
          'a child of a dynamic route starts as a field match',
        );
      assert
        .dom(`${newChild} [data-test-route-full-path]`)
        .hasText('/c/:category/…', 'the new child continues its parent path');

      assert
        .dom(`${newChild} [data-test-new-route-save]`)
        .isDisabled('it is saved only when it is complete');
      await choose(`${newChild} [data-test-route-type-select]`, 'Pet');
      await fillIn(`${newChild} [data-test-address-text="0"]`, 'pets');
      await choose(`${newChild} [data-test-address-value="1"]`, 'name');
      // The parent has no card type, so the server can't find the link by
      // itself: the form has no automatic choice, and asks for one.
      assert
        .dom(`${newChild} [data-test-new-route-save]`)
        .isDisabled('it waits for the parent link');
      assert
        .dom(`${newChild} [data-test-route-warning="invalid-parent-link"]`)
        .containsText('Choose the parent link');
      assert
        .dom(`${newChild} [data-test-route-parent-select]`)
        .containsText('Choose the link');
      await choose(`${newChild} [data-test-route-parent-select]`, 'cardTheme');
      await click(`${newChild} [data-test-new-route-save]`);
      await waitFor('[data-test-route="2.1"]');
      await openAllRoutes();
      assert
        .dom('[data-test-route="2.1"] [data-test-route-parent]')
        .exists('a dynamic child of a dynamic route asks for its parent link');
    });

    test('a new route is saved only when it is complete', async function (assert) {
      let { adapter } = await renderRealmConfigEdit([
        { path: '/docs', redirectTo: '/a' },
      ]);
      let storedRules = async () => {
        let file = await adapter.openFile('realm.json');
        return JSON.parse(file!.content as string).data.attributes
          .hostRoutingRules;
      };
      let addButton = '[data-test-route-list] ~ [data-test-add-route]';
      let newRoute = '[data-test-new-route]';

      await click(addButton);
      await waitFor(newRoute);
      assert.dom(addButton).doesNotExist('one new route is open at a time');
      assert.dom('[data-test-new-route-save]').isDisabled();
      assert.dom('[data-test-new-route-missing]').hasText('Choose a card.');
      assert.dom('[data-test-route-item]').exists({ count: 1 });

      await click(
        `${newRoute} [data-test-pretui-radio-option="redirect"] input[type="radio"]`,
      );
      await fillIn(`${newRoute} [data-test-path-input] input`, 'help');
      assert.dom('[data-test-new-route-save]').isDisabled();
      await fillIn(`${newRoute} [data-test-redirect-input]`, '/docs');
      assert.dom('[data-test-new-route-save]').isEnabled();
      assert.deepEqual(
        await storedRules(),
        [{ path: '/docs', redirectTo: '/a' }],
        'nothing is saved before the route is saved',
      );

      await click('[data-test-new-route-save]');
      assert.dom(newRoute).doesNotExist();
      assert.dom('[data-test-route-item]').exists({ count: 2 });
      await waitForAsync(async () => (await storedRules())?.length === 2);
      assert.deepEqual((await storedRules())[1], {
        path: '/help',
        redirectTo: '/docs',
      });

      await click(addButton);
      await click('[data-test-new-route-cancel]');
      assert.dom(newRoute).doesNotExist('a cancelled route is gone');
      assert.dom('[data-test-route-item]').exists({ count: 2 });
    });
    test('a card by file path route is saved only when its address is complete', async function (assert) {
      let { adapter } = await renderRealmConfigEdit([
        { path: '/docs', redirectTo: '/a' },
      ]);
      let storedRules = async () => {
        let file = await adapter.openFile('realm.json');
        return JSON.parse(file!.content as string).data.attributes
          .hostRoutingRules;
      };
      let newRoute = '[data-test-new-route]';

      await click('[data-test-route-list] ~ [data-test-add-route]');
      await click(
        `${newRoute} [data-test-pretui-radio-option="card-id"] input[type="radio"]`,
      );
      await choose(`${newRoute} [data-test-route-card-folder]`, 'Pet');
      await choose(`${newRoute} [data-test-address-value="1"]`, 'file name');
      assert
        .dom('[data-test-new-route-save]')
        .isDisabled('the fixed text of the address is still empty');
      assert
        .dom('[data-test-new-route-missing]')
        .hasText('Fill in every part of the address.');

      await fillIn(`${newRoute} [data-test-address-text="0"]`, 'pets');
      assert.dom('[data-test-new-route-save]').isEnabled();
      await click('[data-test-new-route-save]');
      await waitForAsync(async () => (await storedRules())?.length === 2);
      assert.deepEqual((await storedRules())[1], {
        path: '/pets/:id',
        card: './Pet/:id',
      });

      // A saved route switched to this type is saved only when its address
      // is complete too.
      await click(
        '[data-test-route="1"] [data-test-routing-rule-kind] [data-test-pretui-radio-option="card-id"] input[type="radio"]',
      );
      await choose(
        '[data-test-route="1"] [data-test-route-card-folder]',
        'Pet',
      );
      await click('[data-test-route="1"] [data-test-address-add-text]');
      await click('[data-test-route="1"] [data-test-address-add-value]');
      await choose(
        '[data-test-route="1"] [data-test-address-value="2"]',
        'file name',
      );
      assert.deepEqual(
        (await storedRules())[0],
        { path: '/docs', redirectTo: '/a' },
        'the route keeps its redirect while a part of the address is empty',
      );
      await fillIn('[data-test-route="1"] [data-test-address-text="1"]', 'p');
      await waitForAsync(async () => (await storedRules())[0]?.card);
      assert.deepEqual((await storedRules())[0], {
        path: '/docs/p/:id',
        card: './Pet/:id',
      });
    });

    test('a child of a dynamic route asks for its parent link only once it has a card type', async function (assert) {
      let { adapter } = await renderRealmConfigEdit(
        [
          {
            path: '/shop/:slug',
            type: { module: './site', name: 'Category' },
            match: { slug: ':slug' },
          },
        ],
        undefined,
        { shop: true },
      );
      let storedRules = async () => {
        let file = await adapter.openFile('realm.json');
        return JSON.parse(file!.content as string).data.attributes
          .hostRoutingRules;
      };
      let newRoute = '[data-test-new-route]';

      await click('[data-test-child-routes] [data-test-add-route]');
      assert
        .dom(`${newRoute} [data-test-route-parent]`)
        .doesNotExist('no parent link before the card type is chosen');
      assert.dom(`${newRoute} [data-test-address-value]`).exists();

      await choose(`${newRoute} [data-test-route-type-select]`, 'Product');
      await waitFor(`${newRoute} [data-test-route-parent]`);
      assert
        .dom(`${newRoute} [data-test-route-parent-hint]`)
        .containsText('category is the only link');
      await fillIn(`${newRoute} [data-test-address-text="0"]`, 'p');
      await waitUntil(() =>
        document
          .querySelector(`${newRoute} [data-test-address-value="1"]`)
          ?.textContent?.includes('Choose a card value'),
      );
      await choose(`${newRoute} [data-test-address-value="1"]`, 'slug');
      await click('[data-test-new-route-save]');
      await waitUntil(
        async () => (await storedRules())[0]?.routes?.length === 1,
      );
      assert.deepEqual((await storedRules())[0].routes, [
        {
          // The parent's address already uses :slug.
          path: '/p/:slug2',
          type: { module: './site', name: 'Product' },
          match: { slug: ':slug2' },
        },
      ]);
    });

    test('an address with no card value is not saved, and the route says what it keeps', async function (assert) {
      let { adapter } = await renderRealmConfigEdit([
        {
          path: '/pets/:slug',
          type: { module: './pet', name: 'Pet' },
          match: { name: ':slug' },
        },
      ]);
      let storedRule = async () => {
        let file = await adapter.openFile('realm.json');
        return JSON.parse(file!.content as string).data.attributes
          .hostRoutingRules[0];
      };
      await waitFor('[data-test-route-status="served"]');
      assert.dom('[data-test-address-kept]').doesNotExist();

      await click('[data-test-address-remove="1"]');
      assert
        .dom('[data-test-address-kept]')
        .hasText(
          'Until the address is complete, the route keeps the address /pets/:slug.',
        );
      await fillIn('[data-test-route-name-input]', 'pets');
      await waitForAsync(async () => (await storedRule())?.name === 'pets');
      assert.deepEqual(
        await storedRule(),
        {
          path: '/pets/:slug',
          name: 'pets',
          type: { module: './pet', name: 'Pet' },
          match: { name: ':slug' },
        },
        'the saved address and match are kept',
      );

      await click('[data-test-address-add-value]');
      await choose('[data-test-address-value="1"]', 'name');
      await waitForAsync(
        async () => (await storedRule())?.path === '/pets/:name',
      );
      assert.dom('[data-test-address-kept]').doesNotExist();
      assert.deepEqual((await storedRule()).match, { name: ':name' });
    });

    test('another card type is saved only when the address and the filter fit it', async function (assert) {
      let saved = {
        path: '/stars/:slug',
        type: { module: './pet', name: 'Pet' },
        where: {
          every: [{ eq: { name: 'published' } }, { eq: { adopted: true } }],
        },
        match: { name: ':slug' },
      };
      let { adapter } = await renderRealmConfigEdit([saved], undefined, {
        shop: true,
      });
      let storedRule = async () => {
        let file = await adapter.openFile('realm.json');
        return JSON.parse(file!.content as string).data.attributes
          .hostRoutingRules[0];
      };
      await waitFor('[data-test-route-status="served"]');
      assert.dom('[data-test-route-type-kept]').doesNotExist();

      // Category has a slug, but no name and no adopted.
      await choose('[data-test-route-type-select]', 'Category');
      await waitFor('[data-test-route-type-kept]');
      assert
        .dom('[data-test-route-type-kept]')
        .hasText(
          'Until the address and the filter use fields of Category, the route keeps showing Pet cards.',
        );
      assert.dom('[data-test-route-type-select]').containsText('Category');
      assert
        .dom('[data-test-address-value="1"]')
        .containsText(
          'Choose a card value',
          'a card value that the type does not have is cleared',
        );
      assert.dom('[data-test-filter-value="0"]').hasValue('');
      assert
        .dom('[data-test-filter-hint]')
        .containsText('Fill in every condition');
      await settled();
      assert.deepEqual(await storedRule(), saved, 'nothing is saved');
      assert
        .dom('[data-test-route-status]')
        .hasAttribute('data-test-route-status', 'served');

      // The saved type again: the form shows the saved route again.
      await choose('[data-test-route-type-select]', 'Pet');
      assert.dom('[data-test-route-type-kept]').doesNotExist();
      assert.dom('[data-test-address-value="1"]').containsText('name');
      assert.dom('[data-test-filter-value="0"]').hasValue('published');

      await choose('[data-test-route-type-select]', 'Category');
      await waitFor('[data-test-route-type-kept]');
      await choose('[data-test-address-value="1"]', 'slug');
      await click('[data-test-filter-remove="1"]');
      await choose('[data-test-filter-field="0"]', 'slug');
      await settled();
      assert.deepEqual(
        await storedRule(),
        saved,
        'nothing is saved while the filter has a condition to fill in',
      );
      assert.dom('[data-test-route-type-kept]').exists();

      await fillIn('[data-test-filter-value="0"]', 'shoes');
      await waitUntil(
        async () => (await storedRule())?.type?.name === 'Category',
      );
      let fitted = {
        path: '/stars/:slug',
        type: { module: './site', name: 'Category' },
        where: { eq: { slug: 'shoes' } },
        match: { slug: ':slug' },
      };
      assert.deepEqual(
        await storedRule(),
        fitted,
        'the type, the address and the filter are saved together',
      );
      assert.dom('[data-test-route-type-kept]').doesNotExist();

      // Product has a slug too: the address and the filter fit it.
      await choose('[data-test-route-type-select]', 'Product');
      await waitUntil(
        async () => (await storedRule())?.type?.name === 'Product',
      );
      assert.deepEqual(await storedRule(), {
        ...fitted,
        type: { module: './site', name: 'Product' },
      });
      assert.dom('[data-test-route-type-kept]').doesNotExist();
    });

    test('a saved route shows a summary line until it is opened', async function (assert) {
      await renderRealmConfigEdit(
        [
          { path: '/old', redirectTo: '/new', statusCode: 301 },
          { path: '/p/:id', card: './Pet/:id' },
        ],
        undefined,
        { closed: true },
      );

      await waitFor('[data-test-route="1"] [data-test-route-status]');
      assert
        .dom('[data-test-route="1"] [data-test-route-summary]')
        .hasText('To /new (permanent)');
      assert
        .dom('[data-test-route="2"] [data-test-route-summary]')
        .hasText('Cards in Pet');
      assert
        .dom('[data-test-route="1"] [data-test-redirect-input]')
        .doesNotExist('the form is closed');

      await click('[data-test-route="1"] [data-test-route-toggle]');
      assert
        .dom('[data-test-route="1"] [data-test-redirect-input]')
        .hasValue('/new', 'Edit opens the form');
      assert
        .dom('[data-test-route="2"] [data-test-redirect-input]')
        .doesNotExist('the other route stays closed');
      await click('[data-test-route="1"] [data-test-route-toggle]');
      assert
        .dom('[data-test-route="1"] [data-test-redirect-input]')
        .doesNotExist('Close closes it again');
    });

    test('a closed route with a problem shows the problem under its summary', async function (assert) {
      await renderRealmConfigEdit(
        [
          { path: '/docs', redirectTo: '/a' },
          { path: '/docs', redirectTo: '/b' },
        ],
        undefined,
        { closed: true },
      );

      await waitFor('[data-test-route="2"] [data-test-route-closed-problem]');
      assert
        .dom('[data-test-route="2"] [data-test-route-closed-problem]')
        .containsText('Another route already uses the address /docs');
      assert
        .dom('[data-test-route="1"] [data-test-route-closed-problem]')
        .doesNotExist();
    });

    test('an address that is not valid is not saved, and the route says what it keeps', async function (assert) {
      let { adapter } = await renderRealmConfigEdit([
        { path: '/go/:id', redirectTo: '/p/:id' },
      ]);
      let storedRules = async () => {
        let file = await adapter.openFile('realm.json');
        return JSON.parse(file!.content as string).data.attributes
          .hostRoutingRules;
      };

      await fillIn('[data-test-path-input] input', 'go/:id/:id');
      assert.dom('[data-test-path-warning]').exists();
      assert
        .dom('[data-test-path-kept]')
        .hasText('Until then, the route keeps the address /go/:id.');
      assert.dom('[data-test-path-input] input').hasValue('go/:id/:id');

      await fillIn('[data-test-path-input] input', 'go me');
      assert.dom('[data-test-path-warning]').exists();
      await settled();
      assert.deepEqual(
        await storedRules(),
        [{ path: '/go/:id', redirectTo: '/p/:id' }],
        'realm.json keeps the last address that works',
      );
      assert
        .dom('[data-test-route-warning]')
        .doesNotExist('the route is still served');

      await fillIn('[data-test-path-input] input', 'go2/:id');
      assert.dom('[data-test-path-warning]').doesNotExist();
      assert.dom('[data-test-path-kept]').doesNotExist();
      await waitForAsync(
        async () => (await storedRules())[0].path === '/go2/:id',
      );
    });

    test('a name that another route has is not saved', async function (assert) {
      let { adapter } = await renderRealmConfigEdit([
        { path: '/about', redirectTo: '/a', name: 'about' },
        { path: '/go', redirectTo: '/b', name: 'go' },
      ]);
      let storedRules = async () => {
        let file = await adapter.openFile('realm.json');
        return JSON.parse(file!.content as string).data.attributes
          .hostRoutingRules;
      };
      let nameInput = '[data-test-route="2"] [data-test-route-name-input]';

      await fillIn(nameInput, 'about');
      assert
        .dom('[data-test-route="2"] [data-test-route-name-taken]')
        .hasText(
          'Route 1 already has this name. Until then, the route keeps the name go.',
        );
      assert.dom(nameInput).hasValue('about');
      await settled();
      assert.strictEqual((await storedRules())[1].name, 'go');
      assert
        .dom('[data-test-route="2"] [data-test-route-warning]')
        .doesNotExist('the route is still served');

      await fillIn(nameInput, 'about-us');
      assert
        .dom('[data-test-route="2"] [data-test-route-name-taken]')
        .doesNotExist();
      await waitForAsync(
        async () => (await storedRules())[1].name === 'about-us',
      );
    });

    test('a wrong redirect target is not saved, and the route says what it keeps', async function (assert) {
      let { adapter } = await renderRealmConfigEdit([
        { path: '/go/:id', redirectTo: '/p/:id' },
      ]);
      let storedRules = async () => {
        let file = await adapter.openFile('realm.json');
        return JSON.parse(file!.content as string).data.attributes
          .hostRoutingRules;
      };

      await fillIn('[data-test-redirect-input]', 'foo');
      assert
        .dom('[data-test-redirect-warning]')
        .hasText(
          'Start the address with /, such as /about, or enter a full http(s) URL.',
        );
      assert
        .dom('[data-test-redirect-kept]')
        .hasText('Until then, the route keeps sending visitors to /p/:id.');
      assert
        .dom('[data-test-route-warning]')
        .doesNotExist('the route is still served');

      await fillIn('[data-test-redirect-input]', '/p/:nope');
      assert
        .dom('[data-test-redirect-warning]')
        .hasText('The address /go/:id has no :nope part to use.');
      await settled();
      assert.deepEqual(
        await storedRules(),
        [{ path: '/go/:id', redirectTo: '/p/:id' }],
        'realm.json keeps the last target that works',
      );

      await fillIn('[data-test-redirect-input]', '/q/:id');
      assert.dom('[data-test-redirect-warning]').doesNotExist();
      assert.dom('[data-test-redirect-kept]').doesNotExist();
      await waitUntil(
        async () => (await storedRules())[0].redirectTo === '/q/:id',
      );
      assert.deepEqual(await storedRules(), [
        { path: '/go/:id', redirectTo: '/q/:id' },
      ]);
    });

    test('an emptied redirect target is not saved, and the route says what it keeps', async function (assert) {
      let { adapter } = await renderRealmConfigEdit([
        { path: '/old', redirectTo: '/new' },
      ]);

      await fillIn('[data-test-redirect-input]', '');
      assert
        .dom('[data-test-redirect-kept]')
        .containsText('keeps sending them to /new');
      await settled();
      let file = await adapter.openFile('realm.json');
      assert.deepEqual(
        JSON.parse(file!.content as string).data.attributes.hostRoutingRules,
        [{ path: '/old', redirectTo: '/new' }],
        'realm.json keeps the last target, with no blank one',
      );

      await fillIn('[data-test-redirect-input]', '/newer');
      assert.dom('[data-test-redirect-kept]').doesNotExist();
      await waitForAsync(async () => {
        let f = await adapter.openFile('realm.json');
        return (
          JSON.parse(f!.content as string).data.attributes.hostRoutingRules[0]
            .redirectTo === '/newer'
        );
      });
      assert.ok(true, 'a new target is saved');
    });

    test('a new route shows a problem before it is saved', async function (assert) {
      await renderRealmConfigEdit([{ path: '/docs', redirectTo: '/a' }]);

      await click('[data-test-add-route]');
      let newRoute = '[data-test-new-route]';
      await click(
        `${newRoute} [data-test-pretui-radio-option="redirect"] input[type="radio"]`,
      );
      assert
        .dom(`${newRoute} [data-test-route-warning]`)
        .doesNotExist('an empty new route shows no warning');
      await fillIn(`${newRoute} [data-test-path-input] input`, 'docs');
      await fillIn(`${newRoute} [data-test-redirect-input]`, '/b');
      await waitFor(`${newRoute} [data-test-route-warning="duplicate-path"]`);
      assert
        .dom('[data-test-new-route-save]')
        .isDisabled('a route that would not be served is not saved');
      assert
        .dom('[data-test-new-route-missing]')
        .hasText('This route would not be served. Fix the problem above.');
      assert
        .dom(`${newRoute} [data-test-route-warning="duplicate-path"]`)
        .containsText('Another route already uses the address /docs');
      assert
        .dom(`${newRoute} [data-test-route-status]`)
        .hasAttribute('data-test-route-status', 'dropped');
      assert
        .dom(`${newRoute} [data-test-route-status]`)
        .hasText(
          'Would not be served',
          'a route that is not saved is not served',
        );

      await fillIn(`${newRoute} [data-test-path-input] input`, 'help');
      await waitUntil(
        () =>
          !document.querySelector(
            `${newRoute} [data-test-route-warning="duplicate-path"]`,
          ),
      );
      assert
        .dom(`${newRoute} [data-test-route-status]`)
        .hasText('Ready to save', 'a complete new route says it can be saved');
      assert.dom('[data-test-new-route-save]').isEnabled();
    });

    test('a new route does not start with an address that another route has', async function (assert) {
      await renderRealmConfigEdit([{ path: '/', redirectTo: '/a' }]);
      let newRoute = '[data-test-new-route]';

      await click('[data-test-route-list] ~ [data-test-add-route]');
      await waitFor(newRoute);
      assert
        .dom(`${newRoute} [data-test-route-no-address]`)
        .hasText('New route');
      assert.dom(`${newRoute} [data-test-route-full-path]`).doesNotExist();
      assert.dom(`${newRoute} [data-test-path-input] input`).hasValue('');
      assert
        .dom(`${newRoute} [data-test-path-input] input`)
        .hasAttribute('placeholder', 'about');
      assert
        .dom('[data-test-new-route-missing]')
        .hasText('Enter an address. Choose a card.');

      await click(
        `${newRoute} [data-test-pretui-radio-option="redirect"] input[type="radio"]`,
      );
      await fillIn(`${newRoute} [data-test-redirect-input]`, '/b');
      assert
        .dom('[data-test-new-route-missing]')
        .hasText('Enter the old address.');
      await fillIn(`${newRoute} [data-test-path-input] input`, 'old');
      assert.dom(`${newRoute} [data-test-route-full-path]`).hasText('/old');
      assert.dom('[data-test-new-route-save]').isEnabled();
    });
  },
);
