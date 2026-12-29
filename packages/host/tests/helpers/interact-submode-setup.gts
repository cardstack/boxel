import { on } from '@ember/modifier';

import { getService } from '@universal-ember/test-support';

import { FieldContainer, GridContainer } from '@cardstack/boxel-ui/components';

import type { Realm } from '@cardstack/runtime-common/realm';

import {
  SYSTEM_CARD_FIXTURE_CONTENTS,
  withCachedRealmSetup,
  setupRealmCacheTeardown,
  makeMinimalPng,
  setupAcceptanceTestRealm,
  setupAuthEndpoints,
  setupLocalIndexing,
  setupOnSave,
  setupUserSubscription,
  testRealmURL,
  realmConfigCardJSON,
} from '../helpers';
import { setupMockMatrix } from '../helpers/mock-matrix';
import { setupApplicationTest } from '../helpers/setup';

export const testRealm2URL = `http://test-realm/test2/`;
export const testRealm3URL = `http://test-realm/test3/`;
export const personalRealmURL = `http://test-realm/personal/`;

type InteractSubmodeSetupOptions = {
  setRealm: (realm: Realm) => void;
  fileSizeLimitBytes?: number;
  audioSizeLimitBytes?: number;
  videoSizeLimitBytes?: number;
};

export function setupInteractSubmodeTests(
  hooks: NestedHooks,
  {
    setRealm,
    fileSizeLimitBytes,
    audioSizeLimitBytes,
    videoSizeLimitBytes,
  }: InteractSubmodeSetupOptions,
) {
  setupApplicationTest(hooks);
  setupLocalIndexing(hooks);
  // Registers for the scope this helper is called from. A consumer whose tests
  // live in nested modules registers its own too: the delete prefix is fixed at
  // registration from the module name, and a nested test's snapshot is keyed by
  // its own composed name.
  setupRealmCacheTeardown(hooks);
  setupOnSave(hooks);

  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: '@testuser:localhost',
    activeRealms: [testRealmURL, testRealm2URL, testRealm3URL],
  });

  let { createAndJoinRoom, setActiveRealms, setRealmPermissions } =
    mockMatrixUtils;

  hooks.beforeEach(async function () {
    createAndJoinRoom({
      sender: '@testuser:localhost',
      name: 'room-test',
    });
    setupUserSubscription();
    setupAuthEndpoints();

    let loader = getService('loader-service').loader;
    let cardApi: typeof import('@cardstack/base/card-api');
    let string: typeof import('@cardstack/base/string');
    let spec: typeof import('@cardstack/base/spec');
    let cardsGrid: typeof import('@cardstack/base/cards-grid');
    let fileApi: typeof import('@cardstack/base/file-api');
    let imageFileApi: typeof import('@cardstack/base/image-file-def');
    let month: typeof import('@cardstack/base/date/month');
    cardApi = await loader.import('@cardstack/base/card-api');
    string = await loader.import('@cardstack/base/string');
    spec = await loader.import('@cardstack/base/spec');
    cardsGrid = await loader.import('@cardstack/base/cards-grid');
    fileApi = await loader.import('@cardstack/base/file-api');
    imageFileApi = await loader.import('@cardstack/base/image-file-def');
    month = await loader.import('@cardstack/base/date/month');

    let {
      field,
      contains,
      containsMany,
      linksTo,
      linksToMany,
      CardDef,
      Component,
      FieldDef,
    } = cardApi;
    let { default: StringField } = string;
    let { Spec } = spec;
    let { CardsGrid } = cardsGrid;
    let { FileDef } = fileApi;
    let { default: ImageDef } = imageFileApi;
    let { default: MonthField } = month;

    class Pet extends CardDef {
      static displayName = 'Pet';
      @field name = contains(StringField);
      @field favoriteTreat = contains(StringField);

      @field cardTitle = contains(StringField, {
        computeVia: function (this: Pet) {
          return this.name;
        },
      });
      static fitted = class Fitted extends Component<typeof this> {
        <template>
          <h3 data-test-pet={{@model.name}}>
            <@fields.name />
          </h3>
        </template>
      };
      static isolated = class Isolated extends Component<typeof this> {
        <template>
          <GridContainer class='container'>
            <h2 data-test-pet-title><@fields.cardTitle /></h2>
            <div>
              <div>Favorite Treat: <@fields.favoriteTreat /></div>
              <div data-test-editable-meta>
                {{#if @canEdit}}
                  <@fields.cardTitle />
                  is editable.
                {{else}}
                  <@fields.cardTitle />
                  is NOT editable.
                {{/if}}
              </div>
            </div>
          </GridContainer>
        </template>
      };
    }

    class Puppy extends Pet {
      static displayName = 'Puppy';
      @field age = contains(StringField);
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

          <div data-test-editable-meta>
            {{#if @canEdit}}
              address is editable
            {{else}}
              address is NOT editable.
            {{/if}}
          </div>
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
      @field primaryAddress = contains(Address);
      @field additionalAddresses = containsMany(Address);

      static isolated = class Isolated extends Component<typeof this> {
        updateAndSavePet = () => {
          let pet = this.args.model.pet;
          if (pet) {
            pet.name = 'Updated Pet';
            this.args.saveCard?.(pet.id);
          }
        };
        viewPet = () => {
          let pet = this.args.model.pet;
          if (pet) {
            this.args.viewCard?.(pet);
          }
        };
        <template>
          <h2 data-test-person={{@model.firstName}}>
            <@fields.firstName />
          </h2>
          <p data-test-first-letter-of-the-name={{@model.firstLetterOfTheName}}>
            <@fields.firstLetterOfTheName />
          </p>
          Pet:
          <div class='pet-container'>
            <@fields.pet />
          </div>
          Friends:
          <@fields.friends />
          Primary Address:
          <@fields.primaryAddress />
          Additional Adresses:
          <@fields.additionalAddresses />
          <button
            data-test-update-and-save-pet
            {{on 'click' this.updateAndSavePet}}
          >
            Update and Save Pet
          </button>
          <button data-test-view-pet {{on 'click' this.viewPet}}>
            View Pet
          </button>
          <style scoped>
            .pet-container {
              height: 80px;
              padding: 10px;
            }
          </style>
        </template>
      };
    }

    class FileLinkCard extends CardDef {
      static displayName = 'File Link Card';
      @field title = contains(StringField);
      @field attachment = linksTo(FileDef);

      static isolated = class Isolated extends Component<typeof this> {
        <template>
          <h2 data-test-file-link-card-title><@fields.title /></h2>
          <div data-test-file-link-attachment>
            <@fields.attachment />
          </div>
        </template>
      };
    }

    class ImageLinkCard extends CardDef {
      static displayName = 'Image Link Card';
      @field title = contains(StringField);
      @field photo = linksTo(ImageDef);

      static isolated = class Isolated extends Component<typeof this> {
        <template>
          <h2 data-test-image-link-card-title><@fields.title /></h2>
          <div data-test-image-link-photo>
            <@fields.photo />
          </div>
        </template>
      };
    }

    class Personnel extends Person {
      static displayName = 'Personnel';
    }

    class PetLink extends CardDef {
      static displayName = 'Pet link';
      @field pet = linksTo(Pet);
      static isolated = class Isolated extends Component<typeof this> {
        <template>
          {{! The address stays on the page, so a click the app does not
              prevent leaves the test page loaded. }}
          <a href='#pet' data-test-pet-link>
            <@fields.pet @format='embedded' />
          </a>
        </template>
      };
    }

    class FocusTest extends CardDef {
      static displayName = 'Focus test';
      @field names = containsMany(StringField);
      @field month = contains(MonthField);
    }

    class FocusNestedItem extends FieldDef {
      static displayName = 'Focus nested item';
      @field label = contains(StringField);
      @field pets = linksToMany(Pet);
    }

    class FocusNested extends CardDef {
      static displayName = 'Focus nested';
      @field items = containsMany(FocusNestedItem);
    }

    let generateSpec = (
      fileName: string,
      cardTitle: string,
      ref: { module: string; name: string },
    ) => ({
      [`${fileName}.json`]: new Spec({
        title: cardTitle,
        cardDescription: `Spec for ${cardTitle}`,
        specType: 'card',
        ref,
      }),
    });
    let catalogEntries: Record<string, unknown> = {};
    for (let i = 0; i < 5; i++) {
      let entry = generateSpec(`p-${i + 1}`, `Personnel-${i + 1}`, {
        module: `${testRealmURL}personnel`,
        name: 'Personnel',
      });
      catalogEntries = { ...catalogEntries, ...entry };
    }

    let mangoPet = new Pet({ name: 'Mango' });

    // The four realms are the same for every test in a module using this
    // helper, so the indexed result is cached and restored rather than rebuilt.
    // One block covers all four: the snapshot is taken after the callback
    // resolves, so it cannot omit a realm the way a hand-placed capture could.
    let realm = await withCachedRealmSetup(async () => {
      let { realm } = await setupAcceptanceTestRealm({
        mockMatrixUtils,
        fileSizeLimitBytes,
        audioSizeLimitBytes,
        videoSizeLimitBytes,
        contents: {
          ...SYSTEM_CARD_FIXTURE_CONTENTS,
          'address.gts': { Address },
          'focus-test.gts': { FocusTest },
          'pet-link.gts': { PetLink },
          'focus-nested.gts': { FocusNested, FocusNestedItem },
          'file-link-card.gts': { FileLinkCard },
          'image-link-card.gts': { ImageLinkCard },
          'person.gts': { Person },
          'personnel.gts': { Personnel },
          'pet.gts': { Pet, Puppy },
          'shipping-info.gts': { ShippingInfo },
          'README.txt': `Hello World`,
          'test-image.png': makeMinimalPng(),
          'FileLinkCard/notes.txt': 'Hello from a file link',
          'person-entry.json': new Spec({
            cardTitle: 'Person Card',
            cardDescription: 'Spec for Person Card',
            specType: 'card',
            ref: {
              module: `${testRealmURL}person`,
              name: 'Person',
            },
          }),
          'pet-entry.json': new Spec({
            cardTitle: 'Pet Card',
            cardDescription: 'Spec for Pet Card',
            specType: 'card',
            ref: {
              module: `${testRealmURL}pet`,
              name: 'Pet',
            },
          }),
          ...catalogEntries,
          'puppy-entry.json': new Spec({
            cardTitle: 'Puppy Card',
            cardDescription: 'Spec for Puppy Card',
            specType: 'card',
            ref: {
              module: `${testRealmURL}pet`,
              name: 'Puppy',
            },
          }),
          'Pet/mango.json': mangoPet,
          'Pet/vangogh.json': new Pet({ name: 'Van Gogh' }),
          'FocusTest/1.json': new FocusTest({ names: [] }),
          'PetLink/mango.json': new PetLink({ pet: mangoPet }),
          'FocusNested/1.json': new FocusNested({
            items: [
              new FocusNestedItem({ label: 'Plain', pets: [] }),
              new FocusNestedItem({ label: 'With Pet', pets: [mangoPet] }),
            ],
          }),
          'Person/fadhlan.json': new Person({
            firstName: 'Fadhlan',
            address: new Address({
              city: 'Bandung',
              country: 'Indonesia',
              shippingInfo: new ShippingInfo({
                preferredCarrier: 'DHL',
                remarks: `Don't let bob deliver the package--he's always bringing it to the wrong address`,
              }),
            }),
            additionalAddresses: [
              new Address({
                city: 'Jakarta',
                country: 'Indonesia',
                shippingInfo: new ShippingInfo({
                  preferredCarrier: 'FedEx',
                  remarks: `Make sure to deliver to the back door`,
                }),
              }),
              new Address({
                city: 'Bali',
                country: 'Indonesia',
                shippingInfo: new ShippingInfo({
                  preferredCarrier: 'UPS',
                  remarks: `Call ahead to make sure someone is home`,
                }),
              }),
            ],
            pet: mangoPet,
            friends: [mangoPet],
          }),
          'FileLinkCard/empty.json': {
            data: {
              type: 'card',
              attributes: {
                title: 'Empty linked file',
              },
              relationships: {
                attachment: {
                  links: { self: null },
                  data: null,
                },
              },
              meta: {
                adoptsFrom: {
                  module: '../file-link-card',
                  name: 'FileLinkCard',
                },
              },
            },
          },
          'FileLinkCard/with-file.json': {
            data: {
              type: 'card',
              attributes: {
                title: 'Linked file example',
              },
              relationships: {
                attachment: {
                  links: {
                    self: './notes.txt',
                  },
                  data: {
                    type: 'file-meta',
                    id: './notes.txt',
                  },
                },
              },
              meta: {
                adoptsFrom: {
                  module: '../file-link-card',
                  name: 'FileLinkCard',
                },
              },
            },
          },
          'ImageLinkCard/empty.json': {
            data: {
              type: 'card',
              attributes: {
                title: 'Empty image link',
              },
              relationships: {
                photo: {
                  links: { self: null },
                  data: null,
                },
              },
              meta: {
                adoptsFrom: {
                  module: '../image-link-card',
                  name: 'ImageLinkCard',
                },
              },
            },
          },
          'Puppy/marco.json': new Puppy({ name: 'Marco', age: '5 months' }),
          'grid.json': new CardsGrid(),
          'index.json': new CardsGrid(),
          'realm.json': realmConfigCardJSON({
            name: 'Test Workspace B',
            backgroundURL:
              '/test-fixtures/realm-images/pawel-czerwinski-Ly-ZLa-A5jti-Y-unsplash.jpg',
            iconURL: '/test-fixtures/realm-images/boxel-logo.png',
          }),
        },
      });

      await setupAcceptanceTestRealm({
        mockMatrixUtils,
        realmURL: testRealm2URL,
        contents: {
          ...SYSTEM_CARD_FIXTURE_CONTENTS,
          'index.json': new CardsGrid(),
          'realm.json': realmConfigCardJSON({
            name: 'Test Workspace A',
            backgroundURL:
              '/test-fixtures/realm-images/pawel-czerwinski-h-Nrd99q5pe-I-unsplash.jpg',
            iconURL: 'https://boxel-images.boxel.ai/icons/cardstack.png',
          }),
          'Pet/ringo.json': new Pet({ name: 'Ringo' }),
          'Person/hassan.json': new Person({
            firstName: 'Hassan',
            pet: mangoPet,
            additionalAddresses: [
              new Address({
                city: 'New York',
                country: 'USA',
                shippingInfo: new ShippingInfo({
                  preferredCarrier: 'DHL',
                  remarks: `Don't let bob deliver the package--he's always bringing it to the wrong address`,
                }),
              }),
            ],
            friends: [mangoPet],
          }),
        },
      });

      await setupAcceptanceTestRealm({
        mockMatrixUtils,
        realmURL: testRealm3URL,
        contents: {
          ...SYSTEM_CARD_FIXTURE_CONTENTS,
          'index.json': new CardsGrid(),
          'realm.json': realmConfigCardJSON({
            name: 'Test Workspace C',
            backgroundURL:
              'https://boxel-images.boxel.ai/background-images/4k-powder-puff.jpg',
            iconURL: 'https://boxel-images.boxel.ai/icons/cardstack.png',
          }),
        },
      });

      await setupAcceptanceTestRealm({
        mockMatrixUtils,
        realmURL: personalRealmURL,
        contents: {
          ...SYSTEM_CARD_FIXTURE_CONTENTS,
          'index.json': new CardsGrid(),
          'realm.json': realmConfigCardJSON({
            name: 'Test Personal Workspace',
            backgroundURL:
              'https://boxel-images.boxel.ai/background-images/4k-origami-flock.jpg',
            iconURL: 'https://boxel-images.boxel.ai/icons/cardstack.png',
          }),
        },
      });

      return realm;
    });

    setRealm(realm);
  });

  return { setActiveRealms, setRealmPermissions };
}
