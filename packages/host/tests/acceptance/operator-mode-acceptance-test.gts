import {
  visit,
  currentURL,
  click,
  triggerKeyEvent,
  waitFor,
  fillIn,
  waitUntil,
  triggerEvent,
  settled,
} from '@ember/test-helpers';

import { getService } from '@universal-ember/test-support';
import { getPageTitle } from 'ember-page-title/test-support';
import window from 'ember-window-mock';
import { module, test } from 'qunit';

import { FieldContainer } from '@cardstack/boxel-ui/components';

import {
  ensureTrailingSlash,
  type Realm,
  type LooseSingleCardDocument,
  rri,
} from '@cardstack/runtime-common';

import { APP_BOXEL_REALM_SERVER_EVENT_MSGTYPE } from '@cardstack/runtime-common/matrix-constants';

import { Submodes } from '@cardstack/host/components/submode-switcher';
import ENV from '@cardstack/host/config/environment';

import {
  claimsFromRawToken,
  tokenRefreshPeriodSec,
} from '@cardstack/host/services/realm';

import {
  AiAssistantOpen,
  ScrollPositions,
  SessionLocalStorageKey,
} from '@cardstack/host/utils/local-storage-keys';
import { releaseSharedSessions } from '@cardstack/host/utils/realm-sessions';

import {
  withCachedRealmSetup,
  setupRealmCacheTeardown,
  percySnapshot,
  setupLocalIndexing,
  setupOnSave,
  testRealmURL,
  testRRI,
  setupAcceptanceTestRealm,
  SYSTEM_CARD_FIXTURE_CONTENTS,
  visitOperatorMode,
  createJWT,
  testRealmSecretSeed,
  setupAuthEndpoints,
  setupUserSubscription,
  setupRealmServerEndpoints,
  realmConfigCardJSON,
} from '../helpers';
import { setupFeatureFlag } from '../helpers/feature-flags';
import { setupMockMatrix } from '../helpers/mock-matrix';
import { MockClient } from '../helpers/mock-matrix/_client';
import {
  getPlaygroundSelections,
  setPlaygroundSelections,
} from '../helpers/playground';
import {
  getRecentCards,
  setRecentCards,
  getRecentFiles,
  setRecentFiles,
} from '../helpers/recent-files-cards';
import { signInThroughSecureOrigin } from '../helpers/secure-sign-in';
import { setupApplicationTest } from '../helpers/setup';
import { TEST_CLOCK_INSTANT } from '../helpers/test-clock';

const skillsRealmURL = ensureTrailingSlash(ENV.resolvedSkillsRealmURL);

let matrixRoomId: string;
let realm2URL = 'http://test-realm/user/test2/';
module('Acceptance | operator mode tests', function (hooks) {
  let testRealm: Realm;
  setupApplicationTest(hooks);
  setupLocalIndexing(hooks);
  setupRealmCacheTeardown(hooks);
  setupOnSave(hooks);

  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: '@testuser:localhost',
    activeRealms: [testRealmURL],
  });

  let {
    setActiveRealms,
    setExpiresInSec,
    createAndJoinRoom,
    simulateRemoteMessage,
    setRealmPermissions,
  } = mockMatrixUtils;

  hooks.beforeEach(async function () {
    matrixRoomId = createAndJoinRoom({
      sender: '@testuser:localhost',
      name: 'room-test',
    });
    setupUserSubscription();
    setupAuthEndpoints();

    setExpiresInSec(60 * 60);

    let loader = getService('loader-service').loader;
    let cardApi: typeof import('@cardstack/base/card-api');
    let string: typeof import('@cardstack/base/string');
    cardApi = await loader.import('@cardstack/base/card-api');
    string = await loader.import('@cardstack/base/string');

    let {
      field,
      contains,
      linksTo,
      linksToMany,
      Component,
      FieldDef,
      CardDef,
    } = cardApi;
    let { default: StringField } = string;

    class Pet extends CardDef {
      static displayName = 'Pet';
      static headerColor = '#355e3b';
      @field name = contains(StringField);
      @field cardTitle = contains(StringField, {
        computeVia: function (this: Pet) {
          return this.name;
        },
      });
      static embedded = class Embedded extends Component<typeof this> {
        <template>
          <h3 data-test-pet={{@model.name}}>
            <@fields.name />
          </h3>
        </template>
      };
      static isolated = class Isolated extends Component<typeof this> {
        <template>
          <div class='pet-isolated'>
            <h2 data-test-pet-isolated={{@model.name}}>
              <@fields.name />
            </h2>
          </div>
          <style scoped>
            .pet-isolated {
              height: 100%;
              background-color: #355e3b;
            }
            h2 {
              margin: 0;
              padding: 20px;
              color: white;
            }
          </style>
        </template>
      };
    }
    class ShippingInfo extends FieldDef {
      static displayName = 'Shipping Info';
      @field preferredCarrier = contains(StringField);
      @field remarks = contains(StringField);
      @field cardTitle = contains(StringField, {
        computeVia: function (this: ShippingInfo) {
          return this.preferredCarrier;
        },
      });
      static embedded = class Embedded extends Component<typeof this> {
        <template>
          <span data-test-preferredCarrier={{@model.preferredCarrier}}></span>
          <@fields.preferredCarrier />
        </template>
      };
    }

    class CountryWithNoEmbedded extends CardDef {
      static displayName = 'Country';
      @field name = contains(StringField);
      @field cardTitle = contains(StringField, {
        computeVia(this: CountryWithNoEmbedded) {
          return this.name;
        },
      });
    }

    class AddressWithNoEmbedded extends FieldDef {
      static displayName = 'Address';
      @field city = contains(StringField);
      @field country = contains(StringField);
      @field shippingInfo = contains(ShippingInfo);

      static edit = class Edit extends Component<typeof this> {
        <template>
          <FieldContainer @label='city' @tag='label' data-test-boxel-input-city>
            <@fields.city />
          </FieldContainer>
          <FieldContainer
            @label='country'
            @tag='label'
            data-test-boxel-input-country
          >
            <@fields.country />
          </FieldContainer>
          <div data-test-shippingInfo-field><@fields.shippingInfo /></div>
        </template>
      };
    }

    class Address extends FieldDef {
      static displayName = 'Address';
      @field city = contains(StringField);
      @field country = contains(StringField);
      @field shippingInfo = contains(ShippingInfo);
      static embedded = class Embedded extends Component<typeof this> {
        <template>
          <h3 data-test-city={{@model.city}}>
            <@fields.city />
          </h3>
          <h3 data-test-country={{@model.country}}>
            <@fields.country />
          </h3>
          <div data-test-shippingInfo-field><@fields.shippingInfo /></div>
        </template>
      };

      static edit = class Edit extends Component<typeof this> {
        <template>
          <FieldContainer @label='city' @tag='label' data-test-boxel-input-city>
            <@fields.city />
          </FieldContainer>
          <FieldContainer
            @label='country'
            @tag='label'
            data-test-boxel-input-country
          >
            <@fields.country />
          </FieldContainer>
          <div data-test-shippingInfo-field><@fields.shippingInfo /></div>
        </template>
      };
    }

    class Person extends CardDef {
      static displayName = 'Person';
      @field firstName = contains(StringField);
      @field pet = linksTo(Pet);
      @field friends = linksToMany(Pet);
      @field firstLetterOfTheName = contains(StringField, {
        computeVia: function (this: Person) {
          if (!this.firstName) {
            return;
          }
          return this.firstName[0];
        },
      });
      @field cardTitle = contains(StringField, {
        computeVia: function (this: Person) {
          return this.firstName;
        },
      });
      @field address = contains(Address);
      @field addressWithNoEmbedded = contains(AddressWithNoEmbedded);
      @field countryWithNoEmbedded = linksTo(CountryWithNoEmbedded);
      static isolated = class Isolated extends Component<typeof this> {
        <template>
          <h2 data-test-person={{@model.firstName}}>
            <@fields.firstName />
          </h2>
          <p data-test-first-letter-of-the-name={{@model.firstLetterOfTheName}}>
            <@fields.firstLetterOfTheName />
          </p>
          Pet:
          <@fields.pet />
          Friends:
          <@fields.friends />
          Address:
          <@fields.address />
          <div data-test-address-with-no-embedded>
            Address With No Embedded:
            <@fields.addressWithNoEmbedded />
          </div>
          <div data-test-country-with-no-embedded>Country With No Embedded:
            <@fields.countryWithNoEmbedded />
          </div>
        </template>
      };
    }

    class BoomPerson extends CardDef {
      static displayName = 'Boom Person';
      @field firstName = contains(StringField);
      @field boom = contains(StringField, {
        computeVia: function (this: BoomPerson) {
          throw new Error('Boom!');
        },
      });
      @field cardTitle = contains(StringField, {
        computeVia: function (this: BoomPerson) {
          return this.firstName;
        },
      });
    }

    // Throws during indexing when `status === 'boom'` so a seeded
    // fixture lands directly as instance-error with no last-known-good
    // HTML. cardTitle sits on the search-doc traversal, so the throw
    // fires whether the indexer is rendering or building the search doc.
    class ExplodingPerson extends CardDef {
      static displayName = 'Exploding Person';
      @field firstName = contains(StringField);
      @field status = contains(StringField);
      @field cardTitle = contains(StringField, {
        computeVia: function (this: ExplodingPerson) {
          if (this.status === 'boom') {
            throw new Error('Boom!');
          }
          return this.firstName;
        },
      });
    }

    // Both realms are the same for every test in this module, so the indexed
    // result is cached and restored rather than rebuilt.
    await withCachedRealmSetup(async () => {
      ({ realm: testRealm } = await setupAcceptanceTestRealm({
        mockMatrixUtils,
        contents: {
          ...SYSTEM_CARD_FIXTURE_CONTENTS,
          'address.gts': { Address },
          'boom-person.gts': { BoomPerson },
          'exploding-person.gts': { ExplodingPerson },
          'country-with-no-embedded-template.gts': { CountryWithNoEmbedded },
          'address-with-no-embedded-template.gts': { AddressWithNoEmbedded },
          'person.gts': { Person },
          'pet.gts': { Pet },
          'shipping-info.gts': { ShippingInfo },
          'README.txt': `Hello World`,
          'person-entry.json': {
            data: {
              type: 'card',
              attributes: {
                cardTitle: 'Person Card',
                cardDescription: 'Spec for Person Card',
                specType: 'card',
                ref: {
                  module: testRRI('person'),
                  name: 'Person',
                },
              },
              meta: {
                adoptsFrom: {
                  module: '@cardstack/base/spec',
                  name: 'Spec',
                },
              },
            },
          },
          'Pet/mango.json': {
            data: {
              attributes: {
                name: 'Mango',
              },
              meta: {
                adoptsFrom: {
                  module: testRRI('pet'),
                  name: 'Pet',
                },
              },
            },
          },
          'Pet/vangogh.json': {
            data: {
              attributes: {
                name: 'Van Gogh',
              },
              meta: {
                adoptsFrom: {
                  module: testRRI('pet'),
                  name: 'Pet',
                },
              },
            },
          },
          'Person/fadhlan.json': {
            data: {
              attributes: {
                firstName: 'Fadhlan',
                address: {
                  city: 'Bandung',
                  country: 'Indonesia',
                  shippingInfo: {
                    preferredCarrier: 'DHL',
                    remarks: `Don't let bob deliver the package--he's always bringing it to the wrong address`,
                  },
                },
              },
              relationships: {
                pet: {
                  links: {
                    self: `${testRealmURL}Pet/mango`,
                  },
                },
              },
              meta: {
                adoptsFrom: {
                  module: testRRI('person'),
                  name: 'Person',
                },
              },
            },
          },
          'Person/error.json': {
            // Lands as instance-error from the seed indexing pass — the
            // cardTitle compute throws on `status: 'boom'`, and there is
            // no prior clean render so the row has no last-known-good HTML.
            data: {
              attributes: {
                firstName: 'Error',
                status: 'boom',
              },
              meta: {
                adoptsFrom: {
                  module: testRRI('exploding-person'),
                  name: 'ExplodingPerson',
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
                  module: './boom-person',
                  name: 'BoomPerson',
                },
              },
            },
          },
          'grid.json': {
            data: {
              type: 'card',
              attributes: {},
              meta: {
                adoptsFrom: {
                  module: '@cardstack/base/cards-grid',
                  name: 'CardsGrid',
                },
              },
            },
          },
          'index.json': {
            data: {
              type: 'card',
              meta: {
                adoptsFrom: {
                  module: '@cardstack/base/cards-grid',
                  name: 'CardsGrid',
                },
              },
            },
          },
          'realm.json': realmConfigCardJSON({
            name: 'Test Workspace B',
            backgroundURL:
              '/test-fixtures/realm-images/pawel-czerwinski-Ly-ZLa-A5jti-Y-unsplash.jpg',
            iconURL: '/test-fixtures/realm-images/boxel-logo.png',
          }),
        },
      }));

      setActiveRealms([testRealmURL, realm2URL]);

      // The second realm's module declares a class of its own, as any two
      // modules do: one class object can only have been declared by one of
      // them.
      class SecondRealmPerson extends Person {}

      await setupAcceptanceTestRealm({
        mockMatrixUtils,
        realmURL: realm2URL,
        contents: {
          ...SYSTEM_CARD_FIXTURE_CONTENTS,
          'person.gts': { Person: SecondRealmPerson },
          'Person/1.json': {
            data: {
              attributes: {
                firstName: 'Fadhlan',
              },
              meta: {
                adoptsFrom: {
                  module: rri(`${realm2URL}person`),
                  name: 'Person',
                },
              },
            },
          },
        },
      });
    });

    setRealmPermissions({
      [realm2URL]: ['read', 'write'],
    });
  });

  test('visiting operator mode', async function (assert) {
    await visit('/');
    await click('[data-test-workspace-button="Test Workspace B"]');

    assert.dom('[data-test-operator-mode-stack]').exists();
    assert.dom('[data-test-stack-card-index="0"]').exists(); // Index card opens in the stack
    assert.strictEqual(getPageTitle(), 'Test Workspace B');
    await click('[data-test-boxel-filter-list-button="All Cards"]');

    await waitFor(`[data-test-cards-grid-item="${testRealmURL}Pet/mango"]`);

    assert
      .dom(`[data-test-cards-grid-item="${testRealmURL}Pet/mango"]`)
      .exists();
    assert
      .dom(`[data-test-cards-grid-item="${testRealmURL}Pet/vangogh"]`)
      .exists();
    assert
      .dom(`[data-test-cards-grid-item="${testRealmURL}Person/fadhlan"]`)
      .exists();
    assert
      .dom(`[data-test-cards-grid-item="${testRealmURL}index"]`)
      .doesNotExist('grid cards do not show other grid cards');
    // this was an unspelled, but very valid assertion that percy is making
    // that I'm now making concrete
    assert
      .dom(`[data-test-cards-grid-item="${testRealmURL}grid"]`)
      .doesNotExist('grid cards do not show other grid cards');
    await click('[data-test-open-ai-assistant]');
    await click('[data-test-close-ai-assistant]');

    await percySnapshot(assert);

    assert.operatorModeParametersMatch(currentURL(), {
      stacks: [
        [
          {
            id: `${testRealmURL}index`,
            format: 'isolated',
          },
        ],
      ],
      submode: Submodes.Interact,
    });

    await click(
      `[data-test-cards-grid-item="${testRealmURL}Pet/mango"] .field-component-card`,
    );
    await waitFor(`[data-test-stack-card="${testRealmURL}Pet/mango"]`);

    // This second snapshot covers the opened card's own isolated styling. Its
    // name is spelled out because `percySnapshot(assert)` derives a name from
    // the module and test name alone, so a second bare call would upload under
    // the same name as the snapshot above and Percy would keep only one of the
    // two.
    await percySnapshot(
      'Acceptance | operator mode tests | visiting operator mode - pet card opened in stack',
    );
    assert.operatorModeParametersMatch(currentURL(), {
      stacks: [
        [
          {
            id: `${testRealmURL}index`,
            format: 'isolated',
          },
          {
            id: `${testRealmURL}Pet/mango`,
            format: 'isolated',
          },
        ],
      ],
      submode: Submodes.Interact,
    });
    assert.strictEqual(getPageTitle(), 'Mango');
  });

  test('renaming a realm updates the index card title without a reload', async function (assert) {
    await visit('/');
    await click('[data-test-workspace-button="Test Workspace B"]');

    assert.dom('[data-test-stack-card-index="0"]').exists();
    assert.strictEqual(
      getPageTitle(),
      'Test Workspace B',
      'index card title shows the original realm name',
    );

    // Rename the realm by editing its RealmConfig card; the resulting re-index
    // should refresh the index card title reactively.
    await testRealm.write(
      'realm.json',
      realmConfigCardJSON({
        name: 'Renamed Workspace B',
        backgroundURL:
          '/test-fixtures/realm-images/pawel-czerwinski-Ly-ZLa-A5jti-Y-unsplash.jpg',
        iconURL: '/test-fixtures/realm-images/boxel-logo.png',
      }),
    );
    await settled();

    assert.strictEqual(
      getPageTitle(),
      'Renamed Workspace B',
      'index card title reflects the new realm name without a reload',
    );
  });

  module(
    'card with an error that has a last known good state',
    function (hooks) {
      // The realm-building beforeEach above runs for these tests too, and caches
      // under this module's name, so the top-level teardown's prefix — fixed at
      // registration from the outer name — cannot match it. Without this the
      // snapshot stays attached for the rest of the shard.
      setupRealmCacheTeardown(hooks);

      hooks.beforeEach(async function () {
        // Flip Person/fadhlan to ExplodingPerson with `status: 'boom'` so
        // the cardTitle compute throws on re-index. The card's
        // last-known-good HTML — captured by the prior clean indexing
        // pass — survives the flip and is what the tests below assert
        // against.
        await testRealm.write(
          'Person/fadhlan.json',
          JSON.stringify({
            data: {
              attributes: {
                firstName: 'Fadhlan',
                status: 'boom',
              },
              meta: {
                adoptsFrom: {
                  module: testRRI('exploding-person'),
                  name: 'ExplodingPerson',
                },
              },
            },
          } as LooseSingleCardDocument),
        );
      });

      test('index card shows last known good state for instances that have an error', async function (assert) {
        await visit('/');
        await click('[data-test-workspace-button="Test Workspace B"]');
        await click('[data-test-boxel-filter-list-button="All Cards"]');

        assert
          .dom(
            `[data-test-cards-grid-item="${testRealmURL}Person/fadhlan"][data-test-instance-error]`,
          )
          .exists('the instance with an error is displayed');
        assert
          .dom(
            `[data-test-cards-grid-item="${testRealmURL}Person/fadhlan"][data-test-instance-error] [data-test-card-title]`,
          )
          .containsText(
            'Fadhlan',
            'the last known good state of the instance is displayed',
          );

        await percySnapshot(assert);
        await click(
          `[data-test-cards-grid-item="${testRealmURL}Person/fadhlan"] .field-component-card`,
        );

        assert.dom(`[data-test-card-error]`).exists();
        assert.dom(`[data-test-error-message]`).includesText('Boom!');
      });

      test('can delete a card', async function (assert) {
        await visit('/');
        await click('[data-test-workspace-button="Test Workspace B"]');
        await click('[data-test-boxel-filter-list-button="All Cards"]');

        await triggerEvent(
          `[data-test-cards-grid-item="http://test-realm/test/Person/fadhlan"] .field-component-card`,
          'mouseenter',
        );
        await click(
          '[data-test-overlay-card="http://test-realm/test/Person/fadhlan"] [data-test-overlay-more-options]',
        );

        await click('[data-test-boxel-menu-item-text="Delete"]');

        await waitFor(`[data-test-delete-modal-container]`);
        assert
          .dom(`[data-test-delete-modal-container]`)
          .containsText('Delete the card Fadhlan?');

        await click('[data-test-confirm-delete-button]');

        assert
          .dom(`[data-test-cards-grid-item="${testRealmURL}Person/fadhlan"]`)
          .doesNotExist('the card is deleted');
      });
    },
  );

  test('index card shows default error tile for instances that have an error and no last known good state', async function (assert) {
    await visit('/');
    await click('[data-test-workspace-button="Test Workspace B"]');
    await click('[data-test-boxel-filter-list-button="All Cards"]');

    await waitFor(
      `[data-test-cards-grid-item="${testRealmURL}Person/error"][data-test-instance-error]`,
    );
    assert
      .dom(
        `[data-test-cards-grid-item="${testRealmURL}Person/error"][data-test-instance-error]`,
      )
      .exists('the instance with an error is displayed');
    assert
      .dom(
        `[data-test-cards-grid-item="${testRealmURL}Person/error"][data-test-instance-error] [data-test-instance-error-name]`,
      )
      .containsText('Person/error');
  });

  test('can visit a card in error state via canonical URL', async function (assert) {
    await visit('/test/Person/error');

    assert
      .dom(
        `[data-test-stack-card="${testRealmURL}Person/error"] [data-test-card-error]`,
      )
      .exists('the error state of the card is displayed');
    assert.dom('[data-test-error-message]').includesText('Boom!');
    await click('[data-test-toggle-details]');
    assert.dom('[data-test-error-details]').includesText('Boom!');
  });

  test('error card header more-options menu includes Copy Card URL', async function (assert) {
    await visit('/test/Person/error');

    await waitFor(
      `[data-test-stack-card="${testRealmURL}Person/error"] [data-test-card-error]`,
    );
    await click(
      `[data-test-stack-card="${testRealmURL}Person/error"] [data-test-more-options-button]`,
    );
    assert
      .dom('[data-test-boxel-menu-item-text="Copy Card URL"]')
      .exists('Copy Card URL is available even when the card is an error doc');
    assert
      .dom('[data-test-boxel-menu-item-text="Delete Card"]')
      .exists('Delete Card remains available on the error card menu');
  });

  test('can visit a card via canonical URL from second realm', async function (assert) {
    await visit(`/user/test2/Person/1`);

    assert.dom(`[data-test-stack-card="${realm2URL}Person/1"]`).exists();
    assert.dom('[data-test-person]').hasText('Fadhlan');
  });

  test('can open code submode when card or field has no embedded template', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}Person/fadhlan`,
            format: 'isolated',
          },
        ],
      ],
    });

    await waitFor(
      '[data-test-stack-card="http://test-realm/test/Person/fadhlan"]',
    );
    await waitFor('[data-test-address-with-no-embedded]');
    await waitFor(
      '[data-test-address-with-no-embedded] [data-test-open-code-submode]',
    );
    await percySnapshot(assert);
    assert
      .dom(
        '[data-test-address-with-no-embedded] [data-test-missing-template-text]',
      )
      .hasText('Missing embedded component for FieldDef: Address');
    assert
      .dom('[data-test-country-with-no-embedded] [data-test-empty-field]')
      .exists();

    await click(
      '[data-test-address-with-no-embedded] [data-test-open-code-submode]',
    );
    await waitUntil(() =>
      currentURL().includes('address-with-no-embedded-template.gts'),
    );
    assert.operatorModeParametersMatch(currentURL(), {
      codePath: `${testRealmURL}address-with-no-embedded-template.gts`,
    });
    assert.strictEqual(
      getPageTitle(),
      `address-with-no-embedded-template.gts in Test Workspace B`,
    );
  });

  test('open the dashboard when boxel icon is clicked', async function (assert) {
    getService('network').mount(
      async (req: Request) => {
        let isOnDashboard = document.querySelector('[data-test-dashboard]');
        if (isOnDashboard && req.url.includes('_info')) {
          assert
            .dom(
              `[data-test-workspace-list] [data-test-workspace-loading-indicator]`,
            )
            .exists();
        }
        return null;
      },
      { prepend: true },
    );

    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}Person/fadhlan`,
            format: 'isolated',
          },
        ],
      ],
    });

    assert
      .dom(`[data-test-stack-card="${testRealmURL}Person/fadhlan"]`)
      .exists();
    assert.dom('[data-test-submode-layout-title]').doesNotExist();
    assert.dom('[data-test-dashboard]').doesNotExist();
    let url = currentURL().split('?')[1].replace(/^\/\?/, '') ?? '';
    let urlParameters = new URLSearchParams(url);
    assert.false(Boolean(urlParameters.get('workspaceChooserOpened')));

    await click('[data-test-workspace-chooser-toggle]');

    assert.dom('[data-test-dashboard]').exists();
    // Wait for a workspace to actually render. Each tile renders either its
    // own loading indicator or its content, never both, so a list that has
    // finished loading and a list holding no tiles at all are alike in having
    // no indicator in them — and the second is what let a Percy snapshot of an
    // entirely empty dashboard through with the test still green. Only the
    // presence of a tile separates them.
    await waitFor(`[data-test-workspace="Test Workspace B"]`);
    // Still worth asserting after that wait: the wait settles one tile, this
    // covers the rest of the list being done too.
    assert
      .dom(`[data-test-workspace-list] [data-test-workspace-loading-indicator]`)
      .doesNotExist();

    url = currentURL().split('?')[1].replace(/^\/\?/, '') ?? '';
    urlParameters = new URLSearchParams(url);
    let operatorModeStateParam = urlParameters.get('operatorModeState');

    assert.ok(operatorModeStateParam);
    assert.true(
      JSON.parse(operatorModeStateParam ?? '{}').workspaceChooserOpened,
    );
    await percySnapshot(assert);
  });

  test('check code mode states when switching between workspaces', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}Person/fadhlan`,
            format: 'isolated',
          },
        ],
      ],
    });

    assert
      .dom(`[data-test-stack-card="${testRealmURL}Person/fadhlan"]`)
      .exists();

    await click('[data-test-submode-switcher] button');
    await click('[data-test-boxel-menu-item-text="Code"]');

    await click('[data-test-file-browser-toggle]');
    assert.dom(`[data-test-realm-name]`).hasText('In Test Workspace B');

    await click('[data-test-file="boom-person.gts"]');
    await click('[data-test-file="Person/fadhlan.json"]');
    await click('[data-test-directory="Pet/"]');
    await click('[data-test-file="Pet/mango.json"]');
    await click('[data-test-file="Pet/vangogh.json"]');
    assert.dom('[data-test-recent-file]').exists({ count: 3 });
    assert
      .dom(`[data-test-recent-file="${testRealmURL}Pet/mango.json"]`)
      .exists();
    assert
      .dom(`[data-test-recent-file="${testRealmURL}Person/fadhlan.json"]`)
      .exists();
    assert
      .dom(`[data-test-recent-file="${testRealmURL}boom-person.gts"]`)
      .exists();

    await click('[data-test-workspace-chooser-toggle]');

    await click('[data-test-workspace-button="Boxel Skills"]');
    await click('[data-test-submode-switcher] button');
    await click('[data-test-boxel-menu-item-text="Code"]');
    assert.dom(`[data-test-realm-name]`).includesText('In Boxel Skills');
    assert.dom(`[data-test-file="index.json"]`).hasClass('selected');
    assert.dom('[data-test-recent-file]').exists({ count: 4 });
    assert
      .dom(`[data-test-recent-file="${testRealmURL}Pet/vangogh.json"]`)
      .exists();
    assert
      .dom(`[data-test-recent-file="${testRealmURL}Pet/mango.json"]`)
      .exists();
    assert
      .dom(`[data-test-recent-file="${testRealmURL}Person/fadhlan.json"]`)
      .exists();
    assert
      .dom(`[data-test-recent-file="${testRealmURL}boom-person.gts"]`)
      .exists();

    await click('[data-test-workspace-chooser-toggle]');
    await click('[data-test-workspace-button="Test Workspace B"]');
    await click('[data-test-submode-switcher] button');
    await click('[data-test-boxel-menu-item-text="Code"]');
    assert.dom(`[data-test-realm-name]`).hasText('In Test Workspace B');
    assert.dom(`[data-test-file="index.json"]`).hasClass('selected');
    assert.dom('[data-test-recent-file]').exists({ count: 5 });
    assert
      .dom(`[data-test-recent-file="${testRealmURL}Pet/vangogh.json"]`)
      .exists();
    assert
      .dom(`[data-test-recent-file="${skillsRealmURL}index.json"]`)
      .exists();
    assert
      .dom(`[data-test-recent-file="${testRealmURL}Pet/mango.json"]`)
      .exists();
    assert
      .dom(`[data-test-recent-file="${testRealmURL}Person/fadhlan.json"]`)
      .exists();
    assert
      .dom(`[data-test-recent-file="${testRealmURL}boom-person.gts"]`)
      .exists();
  });

  test('should open interact mode with index card after choosing a workspace', async function (assert) {
    await visitOperatorMode({
      stacks: [
        [
          {
            id: `${testRealmURL}Person/fadhlan`,
            format: 'isolated',
          },
        ],
      ],
    });
    await click('[data-test-workspace-chooser-toggle]');
    await click('[data-test-workspace-button="Test Workspace B"]');
    assert.dom(`[data-test-stack-card="${testRealmURL}index"]`).exists();
    assert.dom('[data-test-submode-switcher] button').hasText('Interact');
    assert.dom('[data-test-code-mode]').doesNotExist();
  });

  module('2 stacks', function (hooks) {
    // The realm-building beforeEach above runs for these tests too, and caches
    // under this module's name, so the top-level teardown's prefix — fixed at
    // registration from the outer name — cannot match it. Without this the
    // snapshot stays attached for the rest of the shard.
    setupRealmCacheTeardown(hooks);

    test('Toggling submode will open code submode and toggling back will restore the stack', async function (assert) {
      await visitOperatorMode({
        stacks: [
          [
            {
              id: `${testRealmURL}Person/fadhlan`,
              format: 'isolated',
            },
          ],
          [
            {
              id: `${testRealmURL}Pet/mango`,
              format: 'isolated',
            },
          ],
        ],
      });

      // Toggle from interact (default) to code submode
      await waitFor('[data-test-submode-switcher]');
      await click('[data-test-submode-switcher] button');
      await click('[data-test-boxel-menu-item-text="Code"]');

      await waitFor('[data-test-submode-switcher]');
      assert.dom('[data-test-code-mode]').exists();
      assert.dom('[data-test-submode-switcher] button').hasText('Code');

      // Submode is reflected in the URL
      assert.operatorModeParametersMatch(currentURL(), {
        submode: Submodes.Code,
        codePath: `${testRealmURL}Pet/mango.json`,
        fileView: 'inspector',
        openDirs: { [testRealmURL]: ['Pet/'] },
      });

      // Toggle back to interactive mode
      await waitFor('[data-test-submode-switcher]');
      await click('[data-test-submode-switcher] button');
      await click('[data-test-boxel-menu-item-text="Interact"]');

      // Stacks are restored
      await waitFor('[data-test-operator-mode-stack]');
      assert.dom('[data-test-operator-mode-stack]').exists({ count: 2 });

      // Submode is reflected in the URL
      assert.operatorModeParametersMatch(currentURL(), {
        submode: Submodes.Interact,
      });
    });
  });

  module('realm session expiration', function (hooks) {
    // The realm-building beforeEach above runs for these tests too, and caches
    // under this module's name, so the top-level teardown's prefix — fixed at
    // registration from the outer name — cannot match it. Without this the
    // snapshot stays attached for the rest of the shard.
    setupRealmCacheTeardown(hooks);

    hooks.beforeEach(async function () {
      delete (globalThis as any).__boxelRenderContext;
      delete (globalThis as any).__renderInstance;
    });

    // A session already inside the refresh period when it is minted can't be
    // scheduled from its `exp`, so the refresher holds such a mint back. The
    // near-expiry session here is one the tab restores from storage instead,
    // and the mock mints its replacement with an hour to run.
    test('realm session refreshes within 5 minute window of expiration', async function (assert) {
      let originalToken = createJWT(
        {
          user: '@testuser:localhost',
          realm: testRealmURL,
          sessionRoom: 'test-session-room',
          permissions: ['read', 'write'],
          realmServerURL: ensureTrailingSlash(new URL(testRealmURL).origin),
        },
        `${tokenRefreshPeriodSec - 60}s`,
        testRealmSecretSeed,
      );
      window.localStorage.setItem(
        SessionLocalStorageKey,
        JSON.stringify({ [testRealmURL]: originalToken }),
      );

      await visit('/');

      let storedToken = () =>
        JSON.parse(window.localStorage.getItem(SessionLocalStorageKey) ?? '{}')[
          testRealmURL
        ];
      await waitUntil(() => storedToken() && storedToken() !== originalToken, {
        timeout: 5000,
      });

      let newToken = storedToken();
      assert.notEqual(
        newToken,
        originalToken,
        'the session inside the refresh period is replaced',
      );
      assert.ok(
        claimsFromRawToken(newToken).exp * 1000 >
          Date.now() + tokenRefreshPeriodSec * 1000,
        'the new session expires outside the refresh period',
      );
    });
  });

  module('account popover', function (hooks) {
    // The realm-building beforeEach above runs for these tests too, and caches
    // under this module's name, so the top-level teardown's prefix — fixed at
    // registration from the outer name — cannot match it. Without this the
    // snapshot stays attached for the rest of the shard.
    setupRealmCacheTeardown(hooks);

    type UserResponseAttributes = {
      matrixUserId: string;
      stripeCustomerId: string;
      creditsAvailableInPlanAllowance: number;
      creditsIncludedInPlanAllowance: number;
      extraCreditsAvailableInBalance: number;
      lowCreditThreshold?: number | null;
      nextDailyCreditGrantAt?: number | null;
      lastDailyCreditGrantAt?: number | null;
      stripeCustomerEmail?: string | null;
      dailyCreditGrantCount?: number;
    };

    type UserResponseBody = {
      data: {
        type: 'user';
        id: number;
        attributes: UserResponseAttributes;
        relationships: {
          subscription: {
            data: {
              type: 'subscription';
              id: number;
            };
          };
        };
      };
      included: Array<Record<string, unknown>>;
    };

    let userResponseBody: UserResponseBody = {
      data: {
        type: 'user',
        id: 1,
        attributes: {
          matrixUserId: '@testuser:localhost',
          stripeCustomerId: 'stripe-id-1',
          creditsAvailableInPlanAllowance: 1000,
          creditsIncludedInPlanAllowance: 1000,
          extraCreditsAvailableInBalance: 100,
        },
        relationships: {
          subscription: {
            data: {
              type: 'subscription',
              id: 1,
            },
          },
        },
      },
      included: [
        {
          type: 'subscription',
          id: 1,
          attributes: {
            startedAt: '2024-10-15T03:42:11.000Z',
            endedAt: '2025-10-15T03:42:11.000Z',
            status: 'active',
          },
          relationships: {
            plan: {
              data: {
                type: 'plan',
                id: 1,
              },
            },
          },
        },
        {
          type: 'plan',
          id: 1,
          attributes: {
            name: 'Starter',
            monthlyPrice: 0,
            creditsIncluded: 2500,
          },
        },
        {
          type: 'plan',
          id: 1,
          attributes: {
            name: 'Creator',
            monthlyPrice: 12,
            creditsIncluded: 6500,
          },
        },
        {
          type: 'plan',
          id: 1,
          attributes: {
            name: 'Power User',
            monthlyPrice: 49,
            creditsIncluded: 35000,
          },
        },
      ],
    };

    setupRealmServerEndpoints(hooks, [
      {
        route: '_user',
        getResponse: async (_req: Request) => {
          return new Response(JSON.stringify(userResponseBody));
        },
      },
      {
        route: '_server-session',
        getResponse: async (req: Request) => {
          let data = await req.json();
          if (!data.access_token) {
            return new Response(
              JSON.stringify({
                errors: [`Request body missing 'access_token' property`],
              }),
              { status: 400 },
            );
          }
          return new Response(null, {
            status: 201,
            headers: {
              Authorization: createJWT(
                {
                  user: '@testuser:localhost',
                  sessionRoom: matrixRoomId,
                },
                '1d',
                testRealmSecretSeed,
              ),
            },
          });
        },
      },
    ]);

    test('openProfileSettings deep link opens settings on the subscription section', async function (assert) {
      await visit('/?openProfileSettings=subscription');

      assert.dom('[data-test-settings-modal]').exists();
      assert.strictEqual(
        getService('operator-mode-state-service').profileSettingsSection,
        'subscription',
        'the modal opened targeting the subscription section',
      );

      assert.notOk(
        currentURL().includes('openProfileSettings'),
        'the param is consumed on arrival',
      );
    });

    test('a deep link arriving with the layout already mounted opens the modal', async function (assert) {
      await visitOperatorMode({
        stacks: [[{ id: `${testRealmURL}Person/fadhlan`, format: 'isolated' }]],
      })!;
      assert.dom('[data-test-settings-modal]').doesNotExist();

      // Arriving from an in-app link rather than a cold boot: the submode
      // layout is already mounted and is not rebuilt by this navigation, so
      // nothing tied to its construction can act on the param.
      await visit('/?openProfileSettings=subscription');

      assert.dom('[data-test-settings-modal]').exists();
      assert.strictEqual(
        getService('operator-mode-state-service').profileSettingsSection,
        'subscription',
        'the modal opened targeting the subscription section',
      );
      assert.notOk(
        currentURL().includes('openProfileSettings'),
        'the param is consumed on arrival',
      );
    });

    test('a closed settings modal stays closed when operator mode state persists', async function (assert) {
      await visit('/?openProfileSettings=subscription');
      assert.dom('[data-test-settings-modal]').exists();

      await click('[data-test-confirm-cancel-button]');
      assert.dom('[data-test-settings-modal]').doesNotExist();

      // Persisting re-runs the route's model hook
      getService('operator-mode-state-service').workspaceChooserOpened = true;
      await settled();

      assert.dom('[data-test-settings-modal]').doesNotExist();
    });

    test('a deep link arriving logged out waits for login, then opens the modal', async function (assert) {
      await visitOperatorMode({
        stacks: [[{ id: `${testRealmURL}Person/fadhlan`, format: 'isolated' }]],
      })!;
      await click('[data-test-profile-icon-button]');
      await click('[data-test-signout-button]');
      assert.dom('[data-test-secure-sign-in-landing]').exists();

      await visit('/?openProfileSettings=subscription');

      // The model hook returns before the signed-out landing renders, so
      // consuming the param there would swallow it with no modal to show.
      assert.dom('[data-test-secure-sign-in-landing]').exists();
      assert.dom('[data-test-settings-modal]').doesNotExist();
      assert.ok(
        currentURL().includes('openProfileSettings=subscription'),
        'the param must outlive the signed-out landing',
      );

      await signInThroughSecureOrigin();

      // Three things have to line up for the modal to be on screen, and the
      // assertion alone cannot say which one is missing. Report the session's
      // readiness, whether the request was acted on, and whether the URL still
      // carries it, so a failure names the stage rather than the symptom. A
      // diagnostic must never mask the failure it explains, so a snapshot that
      // cannot be read says so instead of throwing.
      let state: string;
      try {
        state = JSON.stringify({
          url: currentURL(),
          profileSettingsOpen: getService('operator-mode-state-service')
            .profileSettingsOpen,
          ...getService('matrix-service').loginReadinessDebug,
        });
      } catch (error) {
        state = `<unavailable: ${String(error)}>`;
      }

      // qunit-dom's own wording is lost when a message is supplied, and the
      // element it names is half the headline, so carry it through.
      assert
        .dom('[data-test-settings-modal]')
        .exists(
          `Element [data-test-settings-modal] exists — login state: ${state}`,
        );
      assert.strictEqual(
        getService('operator-mode-state-service').profileSettingsSection,
        'subscription',
        `the modal opened targeting the subscription section — login state: ${state}`,
      );
      assert.notOk(
        currentURL().includes('openProfileSettings'),
        'the param is consumed once it has been acted on',
      );
    });

    test('can access and save settings via profile info popover', async function (assert) {
      await visitOperatorMode({
        stacks: [
          [
            {
              id: `${testRealmURL}Person/fadhlan`,
              format: 'isolated',
            },
          ],
        ],
      })!;

      await click('[data-test-profile-icon-button]');
      await click('[data-test-settings-button]');

      assert.dom('[data-test-profile-popover]').doesNotExist();
      assert.dom('[data-test-settings-modal]').exists();
      assert.strictEqual(
        getService('operator-mode-state-service').profileSettingsSection,
        undefined,
        'a plain open does not target a section',
      );

      assert.dom('[data-test-profile-icon]').hasText('T'); // "T", from first letter of: @testuser:localhost
      assert.dom('[data-test-profile-display-name]').hasText(''); // No display name set yet
      assert
        .dom('[data-test-profile-icon]')
        .hasStyle({ backgroundColor: 'rgb(88, 226, 29)' });
      assert
        .dom('[data-test-profile-icon-handle]')
        .hasText('@testuser:localhost');

      await fillIn('[data-test-display-name-field]', '');
      assert
        .dom('[data-test-boxel-input-error-message]')
        .hasText('Name is required');

      await fillIn('[data-test-display-name-field]', 'MAKEMECRASH');

      assert.dom('[data-test-boxel-input-error-message]').doesNotExist();

      await click('[data-test-profile-settings-save-button]');

      assert
        .dom('[data-test-profile-save-error]')
        .hasText('Failed to save profile. Please try again.');

      await fillIn('[data-test-display-name-field]', 'John');
      await click('[data-test-profile-settings-save-button]');

      assert.dom('[data-test-profile-save-error]').doesNotExist();

      await waitUntil(
        () =>
          // @ts-ignore
          document
            .querySelector('[data-test-profile-display-name]')
            .textContent.trim() === 'John',
      );

      assert.dom('[data-test-profile-icon]').hasText('J'); // From display name "John"
    });

    test('buy/subscribe links redirect to stripe checkout', async function (assert) {
      await visitOperatorMode({
        submode: 'interact',
        codePath: `${testRealmURL}employee.gts`,
      });
      await waitFor('[data-test-profile-icon-button]');
      await click('[data-test-profile-icon-button]');
      await click('[data-test-buy-more-credits] button');

      let stripeCheckoutLinkExample =
        'https://checkout.stripe.com/c/pay/abcdef';

      // Stub realm server service
      let realmServerService = getService('realm-server');
      realmServerService.authedFetch = () => {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              url: stripeCheckoutLinkExample,
            }),
          ),
        );
      };

      let redirectedToUrl = '';
      let billingService = getService('billing-service');
      billingService.redirectToUrl = (url: string) => {
        redirectedToUrl = url;
      };

      stripeCheckoutLinkExample =
        'https://checkout.stripe.com/c/pay/2500-credits';
      await click('[data-test-buy-more-credits-button="2500"]');
      assert.strictEqual(redirectedToUrl, stripeCheckoutLinkExample);

      stripeCheckoutLinkExample =
        'https://checkout.stripe.com/c/pay/20000-credits';
      await click('[data-test-buy-more-credits-button="20000"]');
      assert.strictEqual(redirectedToUrl, stripeCheckoutLinkExample);

      stripeCheckoutLinkExample =
        'https://checkout.stripe.com/c/pay/80000-credits';
      await click('[data-test-buy-more-credits-button="80000"]');
      assert.strictEqual(redirectedToUrl, stripeCheckoutLinkExample);

      await click('[data-test-close-modal]');
      await click('[data-test-profile-icon-button]');
      await click('[data-test-upgrade-plan-button]');

      stripeCheckoutLinkExample =
        'https://checkout.stripe.com/c/pay/starter-plan';
      await click('[data-test-starter-plan-button]');
      assert.strictEqual(redirectedToUrl, stripeCheckoutLinkExample);

      stripeCheckoutLinkExample =
        'https://checkout.stripe.com/c/pay/creator-plan';
      await click('[data-test-creator-plan-button]');
      assert.strictEqual(redirectedToUrl, stripeCheckoutLinkExample);

      stripeCheckoutLinkExample =
        'https://checkout.stripe.com/c/pay/power-user-plan';
      await click('[data-test-power-user-plan-button]');
      assert.strictEqual(redirectedToUrl, stripeCheckoutLinkExample);
    });

    test(`displays credit info in account popover`, async function (assert) {
      await visitOperatorMode({
        submode: 'interact',
        codePath: `${testRealmURL}employee.gts`,
      });

      await waitFor('[data-test-profile-icon-button]');
      assert.dom('[data-test-profile-icon]').hasText('T');
      assert
        .dom('[data-test-profile-icon]')
        .hasStyle({ backgroundColor: 'rgb(88, 226, 29)' });

      assert.dom('[data-test-profile-popover]').doesNotExist();

      await click('[data-test-profile-icon-button]');

      assert.dom('[data-test-profile-popover]').exists();

      assert.dom('[data-test-subscription-data="plan"]').hasText('Starter');
      assert
        .dom('[data-test-subscription-data="monthly-credit"]')
        .hasText('1,000 of 1,000 left');
      assert
        .dom('[data-test-subscription-data="monthly-credit"]')
        .hasNoClass('out-of-credit');
      assert
        .dom('[data-test-subscription-data="additional-credit"]')
        .hasText('100');
      assert
        .dom('[data-test-subscription-data="additional-credit"]')
        .hasNoClass('out-of-credit');
      await click('[data-test-upgrade-plan-button]');

      assert.dom('[data-test-choose-subscription-plan-modal]').exists();
      assert.dom('[data-test-starter-plan-button]').exists();
      assert.dom('[data-test-creator-plan-button]').exists();
      assert.dom('[data-test-power-user-plan-button]').exists();

      assert
        .dom('[data-test-current-plan-badge]')
        .exists('starter plan has current plan badge');

      await click('[data-test-close-modal]');
      await click('[data-test-profile-icon-button]');

      assert.dom('[data-test-buy-more-credits]').exists();
      assert.dom('[data-test-buy-more-credits]').hasNoClass('out-of-credit');

      assert.dom('[data-test-profile-popover]').exists();
      await click('[data-test-buy-more-credits] button');
      assert.dom('[data-test-profile-popover]').doesNotExist();
      assert
        .dom('[data-test-boxel-card-container]')
        .hasClass('profile-settings');
      assert.dom('[data-test-subscription-data="plan"]').hasText('Starter');
      assert
        .dom('[data-test-subscription-data="monthly-credit"]')
        .hasText('1,000 of 1,000 left');
      assert
        .dom('[data-test-subscription-data="monthly-credit"]')
        .hasNoClass('out-of-credit');
      assert
        .dom('[data-test-subscription-data="additional-credit"]')
        .hasText('100');
      assert
        .dom('[data-test-subscription-data="additional-credit"]')
        .hasNoClass('out-of-credit');
      assert.dom('[data-test-manage-plan-button]').exists();

      // out of credit
      await click('[aria-label="close modal"]');

      // out of monthly credit
      userResponseBody.data.attributes.creditsAvailableInPlanAllowance = 0;
      simulateRemoteMessage(matrixRoomId, '@realm-server:localhost', {
        msgtype: APP_BOXEL_REALM_SERVER_EVENT_MSGTYPE,
        body: JSON.stringify({ eventType: 'billing-notification' }),
      });

      await click('[data-test-profile-icon-button]');
      assert.dom('[data-test-subscription-data="plan"]').hasText('Starter');
      assert
        .dom('[data-test-subscription-data="monthly-credit"]')
        .hasText('0 of 1,000 left');
      assert
        .dom('[data-test-subscription-data="monthly-credit"]')
        .hasClass('out-of-credit');
      assert
        .dom('[data-test-subscription-data="additional-credit"]')
        .hasText('100');
      assert
        .dom('[data-test-subscription-data="additional-credit"]')
        .hasNoClass('out-of-credit');
      assert.dom('[data-test-buy-more-credits]').hasNoClass('out-of-credit');
      await click('[data-test-profile-icon-button]');

      // out of monthly credit and additional credit
      userResponseBody.data.attributes.extraCreditsAvailableInBalance = 0;
      simulateRemoteMessage(matrixRoomId, '@realm-server:localhost', {
        msgtype: APP_BOXEL_REALM_SERVER_EVENT_MSGTYPE,
        body: JSON.stringify({ eventType: 'billing-notification' }),
      });
      await click('[data-test-profile-icon-button]');
      assert.dom('[data-test-subscription-data="plan"]').hasText('Starter');
      assert
        .dom('[data-test-subscription-data="monthly-credit"]')
        .hasText('0 of 1,000 left');
      assert
        .dom('[data-test-subscription-data="monthly-credit"]')
        .hasClass('out-of-credit');
      assert
        .dom('[data-test-subscription-data="additional-credit"]')
        .hasText('0');
      assert
        .dom('[data-test-subscription-data="additional-credit"]')
        .hasClass('out-of-credit');
      assert.dom('[data-test-buy-more-credits]').hasClass('out-of-credit');
      await click('[data-test-profile-icon-button]');

      // out of additional credit
      userResponseBody.data.attributes.creditsAvailableInPlanAllowance = 1000;
      simulateRemoteMessage(matrixRoomId, '@realm-server:localhost', {
        msgtype: APP_BOXEL_REALM_SERVER_EVENT_MSGTYPE,
        body: JSON.stringify({ eventType: 'billing-notification' }),
      });
      await click('[data-test-profile-icon-button]');
      assert.dom('[data-test-subscription-data="plan"]').hasText('Starter');
      assert
        .dom('[data-test-subscription-data="monthly-credit"]')
        .hasText('1,000 of 1,000 left');
      assert
        .dom('[data-test-subscription-data="monthly-credit"]')
        .hasNoClass('out-of-credit');
      assert
        .dom('[data-test-subscription-data="additional-credit"]')
        .hasText('0');
      assert
        .dom('[data-test-subscription-data="additional-credit"]')
        .hasNoClass('out-of-credit');
      assert.dom('[data-test-buy-more-credits]').hasNoClass('out-of-credit');

      // changes plan
      (userResponseBody.data.attributes as any).plan = 'Starter';
      simulateRemoteMessage(matrixRoomId, '@realm-server:localhost', {
        msgtype: APP_BOXEL_REALM_SERVER_EVENT_MSGTYPE,
        body: JSON.stringify({ eventType: 'billing-notification' }),
      });

      await click('[data-test-upgrade-plan-button]');
      assert
        .dom('[data-test-starter-plan-column] [data-test-current-plan-badge]')
        .exists();
      assert
        .dom('[data-test-creator-plan-column] [data-test-current-plan-badge]')
        .doesNotExist();
      assert
        .dom(
          '[data-test-power-user-plan-column] [data-test-current-plan-badge]',
        )
        .doesNotExist();
      assert.dom('[data-test-starter-plan-button]').hasText('Manage Plan');
      assert.dom('[data-test-creator-plan-button]').hasText('Get Started');
      assert.dom('[data-test-power-user-plan-button]').hasText('Get Started');
    });

    test('shows daily grant note when user is below threshold', async function (assert) {
      let originalAttributes = { ...userResponseBody.data.attributes };
      let nowSeconds = Math.floor(TEST_CLOCK_INSTANT / 1000);
      userResponseBody.data.attributes = {
        ...originalAttributes,
        creditsAvailableInPlanAllowance: 1000,
        creditsIncludedInPlanAllowance: 1000,
        extraCreditsAvailableInBalance: 100,
        lowCreditThreshold: 2000,
        nextDailyCreditGrantAt: nowSeconds + 3600,
        lastDailyCreditGrantAt: null,
      };
      try {
        await visitOperatorMode({
          submode: 'interact',
          codePath: `${testRealmURL}employee.gts`,
        });

        await waitFor('[data-test-profile-icon-button]');
        await click('[data-test-profile-icon-button]');

        assert.dom('[data-test-daily-grant-note]').exists();
        assert
          .dom('[data-test-daily-grant-note]')
          .includesText('top up your balance to 2,000 credits');
      } finally {
        userResponseBody.data.attributes = originalAttributes;
      }
    });

    test('shows last daily grant note when user is above threshold', async function (assert) {
      let originalAttributes = { ...userResponseBody.data.attributes };
      let nowSeconds = Math.floor(TEST_CLOCK_INSTANT / 1000);
      userResponseBody.data.attributes = {
        ...originalAttributes,
        creditsAvailableInPlanAllowance: 2000,
        creditsIncludedInPlanAllowance: 2000,
        extraCreditsAvailableInBalance: 200,
        lowCreditThreshold: 2000,
        nextDailyCreditGrantAt: null,
        lastDailyCreditGrantAt: nowSeconds - 3600,
        dailyCreditGrantCount: 2,
      };
      try {
        await visitOperatorMode({
          submode: 'interact',
          codePath: `${testRealmURL}employee.gts`,
        });

        await waitFor('[data-test-profile-icon-button]');
        await click('[data-test-profile-icon-button]');

        assert.dom('[data-test-daily-grant-note]').exists();
        assert
          .dom('[data-test-daily-grant-note]')
          .includesText(
            'We topped up your account to 2,000 credits since you were getting low.',
          );
        assert
          .dom('[data-test-daily-grant-note]')
          .includesText('Last daily credits grant:');
      } finally {
        userResponseBody.data.attributes = originalAttributes;
      }
    });

    test('does not show "getting low" for fresh users with only initial grant', async function (assert) {
      let originalAttributes = { ...userResponseBody.data.attributes };
      let nowSeconds = Math.floor(TEST_CLOCK_INSTANT / 1000);
      userResponseBody.data.attributes = {
        ...originalAttributes,
        creditsAvailableInPlanAllowance: 2000,
        creditsIncludedInPlanAllowance: 2000,
        extraCreditsAvailableInBalance: 2000,
        lowCreditThreshold: 2000,
        nextDailyCreditGrantAt: null,
        lastDailyCreditGrantAt: nowSeconds - 60,
        dailyCreditGrantCount: 1,
      };
      try {
        await visitOperatorMode({
          submode: 'interact',
          codePath: `${testRealmURL}employee.gts`,
        });

        await waitFor('[data-test-profile-icon-button]');
        await click('[data-test-profile-icon-button]');

        assert.dom('[data-test-daily-grant-note]').exists();
        assert
          .dom('[data-test-daily-grant-note]')
          .includesText('We topped up your account to 2,000 credits.');
        assert
          .dom('[data-test-daily-grant-note]')
          .doesNotIncludeText('getting low');
        assert
          .dom('[data-test-daily-grant-note]')
          .includesText('Last daily credits grant:');
      } finally {
        userResponseBody.data.attributes = originalAttributes;
      }
    });

    test(`ai panel continues being open when switching to code submode`, async function (assert) {
      await visitOperatorMode({
        stacks: [
          [
            {
              id: `${testRealmURL}Person/fadhlan`,
              format: 'isolated',
            },
          ],
        ],
      });

      await click('[data-test-open-ai-assistant]');
      assert.dom('[data-test-ai-assistant-panel]').exists();
      await click('[data-test-submode-switcher] button');
      await click('[data-test-boxel-menu-item-text="Code"]');
      assert.dom('[data-test-ai-assistant-panel]').exists();
      await click('[data-test-open-ai-assistant]');
      assert.dom('[data-test-ai-assistant-panel]').doesNotExist();
    });

    test(`removes local storage when logging out`, async function (assert) {
      await visitOperatorMode({
        stacks: [[{ id: `${testRealmURL}Person/fadhlan`, format: 'isolated' }]],
      });
      setRecentCards([[`${testRealmURL}Pet/mango.json`, Date.now()]]);
      setRecentFiles([
        [testRealmURL, 'Pet/mango.json', { line: 1, column: 2 }, Date.now()],
      ]);
      setPlaygroundSelections({
        [`${testRealmURL}Pet/mango.json`]: {
          cardId: rri(`${testRealmURL}Pet/mango.json`),
          format: 'edit',
        },
      });
      window.localStorage.setItem(
        ScrollPositions,
        JSON.stringify({ 'file-tree': [`${testRealmURL}Pet/mango.json`, 2] }),
      );
      window.localStorage.setItem(AiAssistantOpen, 'true');

      await click('[data-test-profile-icon-button]');
      await click('[data-test-signout-button]');
      assert.strictEqual(getRecentCards(), null);
      assert.strictEqual(getRecentFiles(), null);
      assert.strictEqual(window.localStorage.getItem(ScrollPositions), null);
      assert.strictEqual(getPlaygroundSelections(), null);
      assert.strictEqual(
        window.localStorage.getItem(AiAssistantOpen),
        null,
        'AI assistant open preference is cleared on logout',
      );

      assert.dom('[data-test-secure-sign-in-landing]').exists();
    });

    module('with the account switcher on', function (hooks) {
      setupFeatureFlag(hooks, 'ACCOUNT_SWITCHER');

      test('the profile button opens the account menu', async function (assert) {
        await visitOperatorMode({
          submode: 'interact',
          codePath: `${testRealmURL}employee.gts`,
        });
        await click('[data-test-profile-icon-button]');

        assert.dom('[data-test-account-menu]').exists();
        assert.dom('[data-test-account-box-id]').hasText('@testuser:localhost');
        assert.dom('[data-test-subscription-data="plan"]').hasText('Starter');
        assert.dom('[data-test-monthly-credit-meter]').exists();
        assert.dom('[data-test-settings-button]').exists();
        assert.dom('[data-test-signout-button]').hasText('Sign out');

        await click('[data-test-upgrade-plan-button]');
        assert.dom('[data-test-account-menu]').doesNotExist();
        assert.dom('[data-test-choose-subscription-plan-modal]').exists();
      });

      test('Add another account sends the user to the secure origin to add one, coming back to this page', async function (assert) {
        await visitOperatorMode({
          stacks: [
            [{ id: `${testRealmURL}Person/fadhlan`, format: 'isolated' }],
          ],
        });
        // The page to come back to, as the app names it: its query rewritten
        // by URLSearchParams, and no fragment.
        let page = new URL(window.location.href);
        page.searchParams.delete('loginToken');
        page.hash = '';
        await click('[data-test-profile-icon-button]');
        await click('[data-test-add-account-button]');

        let url = new URL(window.location.href);
        assert.strictEqual(
          `${url.origin}${url.pathname}`,
          new URL('sign-in', `${ENV.secureOriginURL.replace(/\/?$/, '/')}`)
            .href,
        );
        let fragment = new URLSearchParams(url.hash.slice(1));
        assert.strictEqual(fragment.get('switch'), 'add');
        let returnTo = new URL(fragment.get('return')!);
        assert.strictEqual(
          returnTo.searchParams.get('loginNonce'),
          window.sessionStorage.getItem('boxel-login-nonce'),
          'it carries the nonce the tab keeps for the sign-in',
        );
        returnTo.searchParams.delete('loginNonce');
        assert.strictEqual(returnTo.href, page.href);
        assert.strictEqual(
          fragment.get('current'),
          '@testuser:localhost',
          'names the account the app is on',
        );
      });

      test('a tab another tab switched to another account holds still, keeps its text, and offers to reload', async function (assert) {
        await visitOperatorMode({
          stacks: [
            [{ id: `${testRealmURL}Person/fadhlan`, format: 'isolated' }],
          ],
        });
        assert.dom('[data-test-other-tab-switched]').doesNotExist();

        globalThis.dispatchEvent(
          new StorageEvent('storage', {
            key: 'auth',
            newValue: JSON.stringify({ user_id: '@testuser:localhost' }),
          }),
        );
        await settled();
        assert
          .dom('[data-test-other-tab-switched]')
          .doesNotExist('the same account in another tab changes nothing');

        globalThis.dispatchEvent(
          new StorageEvent('storage', {
            key: 'auth',
            newValue: JSON.stringify({ user_id: '@someone-else:localhost' }),
          }),
        );
        await waitFor('[data-test-other-tab-switched]');
        assert
          .dom('[data-test-other-tab-account]')
          .hasText('@someone-else:localhost');
        assert.dom('[data-test-other-tab-switched]').isFocused();
        assert
          .dom('[data-test-stack-card]')
          .exists('the page stays on screen behind the alert');

        let clicked = false;
        let button = document.createElement('button');
        button.addEventListener('click', () => (clicked = true));
        document.querySelector('[data-test-stack-card]')!.append(button);
        await click(button);
        assert.false(clicked, 'nothing on the page acts any more');

        let input = document.createElement('input');
        input.value = 'typed before the switch';
        document.querySelector('[data-test-stack-card]')!.append(input);
        let typed = new InputEvent('beforeinput', {
          inputType: 'insertText',
          data: 'x',
          bubbles: true,
          cancelable: true,
        });
        input.dispatchEvent(typed);
        assert.true(typed.defaultPrevented, 'its fields take no typing');
        let press = new MouseEvent('mousedown', {
          bubbles: true,
          cancelable: true,
        });
        input.dispatchEvent(press);
        assert.false(
          press.defaultPrevented,
          'pressing on it still selects, so what was typed can be copied',
        );
        button.remove();
        input.remove();

        await assert.rejects(
          getService('network').fetch(`${testRealmURL}Person/fadhlan`, {
            headers: { Authorization: 'Bearer old-account-session' },
          }),
          /another tab switched accounts/,
          'no request goes out with the old account’s session',
        );

        let newAccountSessions = JSON.stringify({
          [testRealmURL]: 'new-account-session',
        });
        window.localStorage.setItem(SessionLocalStorageKey, newAccountSessions);
        getService('realm').removeRealm(testRealmURL);
        assert.strictEqual(
          window.localStorage.getItem(SessionLocalStorageKey),
          newAccountSessions,
          'dropping a session here leaves the new account’s stored ones',
        );
        // The module's teardown makes requests of its own.
        releaseSharedSessions();
      });

      test('a tab another tab switched while it was booting offers to reload, and is not sent to sign in', async function (assert) {
        let readAccountData = MockClient.prototype.getAccountDataFromServer;
        MockClient.prototype.getAccountDataFromServer = async () => {
          let error = new Error('fetch failed');
          error.name = 'ConnectionError';
          throw error;
        };
        let waited = false;
        getService('matrix-service').waitToBootAgain = async () => {
          if (waited) {
            throw new Error('the boot waited a second time');
          }
          waited = true;
          window.localStorage.setItem(
            'auth',
            JSON.stringify({
              user_id: '@someone-else:localhost',
              access_token: 'other-token',
              device_id: 'other-device',
            }),
          );
        };
        try {
          await visit('/');
          assert
            .dom('[data-test-other-tab-account]')
            .hasText('@someone-else:localhost');
          assert.dom('[data-test-other-tab-reload]').exists();
          assert.dom('[data-test-secure-sign-in-landing]').doesNotExist();
        } finally {
          MockClient.prototype.getAccountDataFromServer = readAccountData;
          // The module's teardown makes requests of its own.
          releaseSharedSessions();
        }
      });

      test('a refused card opens the account menu from its Switch account', async function (assert) {
        let realm = getService('realm');
        let original = realm.admitsOnlyThroughPolicy;
        // The realm judges the account by its policy, so its 404 for a card
        // is a refusal.
        realm.admitsOnlyThroughPolicy = (url) => url === testRealmURL;
        try {
          await visitOperatorMode({
            stacks: [
              [{ id: `${testRealmURL}Person/not-there`, format: 'isolated' }],
            ],
          });
          await waitFor('[data-test-refused-card-switch-account]');
          assert
            .dom('[data-test-profile-icon-button]')
            .hasAttribute('aria-expanded', 'false');

          await click('[data-test-refused-card-switch-account]');
          assert.dom('[data-test-account-menu]').exists();
          assert
            .dom('[data-test-account-menu] button:focus')
            .exists('focus moves into the menu');
          assert
            .dom('[data-test-profile-icon-button]')
            .hasAttribute('aria-expanded', 'true');

          await click('[data-test-refused-card-switch-account]');
          assert
            .dom('[data-test-account-menu]')
            .exists('clicking Switch account again leaves the menu open');

          await triggerKeyEvent(
            '[data-test-settings-button]',
            'keydown',
            'Escape',
          );
          assert.dom('[data-test-account-menu]').doesNotExist();
          assert.dom('[data-test-refused-card-switch-account]').isFocused();
        } finally {
          realm.admitsOnlyThroughPolicy = original;
        }
      });
    });
  });

  module('signing out', function (hooks) {
    setupRealmCacheTeardown(hooks);

    let signOuts: { method: string; url: string; user?: string }[];
    let answerSignOut: (response: Response) => void;
    let signOutAnswered: Promise<Response>;
    let answered: boolean;

    hooks.beforeEach(function () {
      signOuts = [];
      answered = false;
      signOutAnswered = new Promise((resolve) => {
        answerSignOut = (response) => {
          answered = true;
          resolve(response);
        };
      });
      getService('network').mount(
        async (req: Request) => {
          if (new URL(req.url).pathname !== '/_secure-sessions') {
            return null;
          }
          let token = req.headers.get('Authorization')?.replace(/^Bearer /, '');
          signOuts.push({
            method: req.method,
            url: req.url,
            user: token ? claimsFromRawToken(token).user : undefined,
          });
          return await signOutAnswered;
        },
        { prepend: true },
      );
    });

    // The request to the realm server is a test waiter until it is answered,
    // so a test that fails before answering it would leave every later test's
    // `settled()` (this one's teardown included) waiting on it forever.
    // Answering an already-answered request does nothing.
    hooks.afterEach(function () {
      if (!answered) {
        console.warn(
          `[signing-out] the test ended without answering the realm server's sign-out; answering it in teardown. Sign-out requests seen: ${JSON.stringify(
            signOuts.map(({ method, url }) => ({ method, url })),
          )}; signed-out landing shown: ${
            document
              .querySelector('[data-test-secure-sign-in-landing]')
              ?.getAttribute('data-test-secure-sign-in-landing') ?? 'no'
          }`,
        );
      }
      answerSignOut(new Response(null, { status: 204 }));
    });

    // Resolves once the signed-out landing shows. `signedOut` is wrapped in an
    // object so awaiting this doesn't also await the click: `click` waits for
    // every test waiter to settle, and the request to the realm server is one
    // of them until it is answered.
    // `deviceId` is the Matrix device the signed-in session reports, which
    // the mock client otherwise leaves unnamed.
    async function signOut({ deviceId }: { deviceId?: string } = {}): Promise<{
      signedOut: Promise<void>;
    }> {
      await visitOperatorMode({
        stacks: [[{ id: `${testRealmURL}Person/fadhlan`, format: 'isolated' }]],
      });
      if (deviceId) {
        let matrixService = getService('matrix-service') as unknown as {
          client: { getDeviceId(): string | null };
        };
        matrixService.client.getDeviceId = () => deviceId;
      }
      await click('[data-test-profile-icon-button]');
      let signedOut = click('[data-test-signout-button]');
      await waitFor('[data-test-secure-sign-in-landing]');
      return { signedOut };
    }

    test("signing out signs the user's secure windows out", async function (assert) {
      answerSignOut(new Response(null, { status: 204 }));
      let { signedOut } = await signOut();
      await signedOut;

      assert.dom('[data-test-secure-sign-in-landing]').exists();
      assert.strictEqual(signOuts.length, 1, 'the realm server is told once');
      let [{ method, url, user }] = signOuts;
      assert.strictEqual(method, 'DELETE');
      assert.strictEqual(
        new URL(url).searchParams.get('client'),
        'window',
        "only the secure window's sessions are ended",
      );
      assert.false(
        new URL(url).searchParams.has('device'),
        'a session with no device names none',
      );
      assert.strictEqual(
        user,
        '@testuser:localhost',
        "under the outgoing account's session",
      );
    });

    test("signing out signs out only the secure windows bound to the session's device", async function (assert) {
      answerSignOut(new Response(null, { status: 204 }));
      let { signedOut } = await signOut({ deviceId: 'APPDEVICEX' });
      await signedOut;

      assert.strictEqual(signOuts.length, 1, 'the realm server is told once');
      let params = new URL(signOuts[0].url).searchParams;
      assert.strictEqual(params.get('client'), 'window');
      assert.strictEqual(
        params.get('device'),
        'APPDEVICEX',
        "names the outgoing session's Matrix device, so the user's windows in other browsers stay signed in",
      );
    });

    test("a realm server that doesn't answer doesn't hold sign-out up", async function (assert) {
      let { signedOut } = await signOut();

      assert.dom('[data-test-secure-sign-in-landing]').exists('signed out');
      assert.strictEqual(signOuts.length, 1, 'still waiting on the server');
      answerSignOut(new Response(null, { status: 204 }));
      await signedOut;
    });

    test("a realm server that refuses doesn't stop sign-out", async function (assert) {
      answerSignOut(new Response('unavailable', { status: 503 }));
      let { signedOut } = await signOut();
      await signedOut;

      assert.dom('[data-test-secure-sign-in-landing]').exists('signed out');
      assert.strictEqual(signOuts.length, 1);
    });
  });
});
