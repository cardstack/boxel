import { on } from '@ember/modifier';
import type Owner from '@ember/owner';
import type { RenderingTestContext } from '@ember/test-helpers';
import {
  waitUntil,
  waitFor,
  fillIn,
  click,
  render,
  settled,
  triggerEvent,
  triggerKeyEvent,
} from '@ember/test-helpers';

import { tracked } from '@glimmer/tracking';

import AddressField from '@cardstack/base/address';
import AmountWithCurrency from '@cardstack/base/amount-with-currency';
import Base64ImageField from '@cardstack/base/base64-image';
import BigIntegerField from '@cardstack/base/big-integer';
import BooleanField from '@cardstack/base/boolean';
import {
  CardDef,
  Component,
  contains,
  containsMany,
  field,
  FieldDef,
  flushLogs,
  getFieldDescription,
  getQueryableValue,
  linksTo,
  linksToMany,
  MaybeBase64Field,
  queryableValue,
  subscribeToChanges,
  unsubscribeFromChanges,
  ReadOnlyField,
  instanceOf,
  CardInfoField,
  Theme,
} from '@cardstack/base/card-api';
import CodeRefField from '@cardstack/base/code-ref';
import ColorField from '@cardstack/base/color';
import CountryField from '@cardstack/base/country';
import CurrencyField from '@cardstack/base/currency';
import DateField from '@cardstack/base/date';
import DateTimeField from '@cardstack/base/datetime';
import EmailField from '@cardstack/base/email';
import EthereumAddressField from '@cardstack/base/ethereum-address';
import { FileDef } from '@cardstack/base/file-api';
import MarkdownField from '@cardstack/base/markdown';
import NumberField from '@cardstack/base/number';
import PhoneNumberField, {
  ContactPhoneNumber,
} from '@cardstack/base/phone-number';
import StringField from '@cardstack/base/string';
import TextAreaField from '@cardstack/base/text-area';
import UrlField from '@cardstack/base/url';
import Plane from '@cardstack/boxel-icons/plane';
import { getService } from '@universal-ember/test-support';
import format from 'date-fns/format';
import parseISO from 'date-fns/parseISO';

import { module, test } from 'qunit';

import { BoxelInput } from '@cardstack/boxel-ui/components';

import { dayjsFormat } from '@cardstack/boxel-ui/helpers';

import type { Loader } from '@cardstack/runtime-common';
import {
  primitive,
  localId,
  getField,
  PermissionsContextName,
  fields,
  cardTypeDisplayName,
  CardURLContextName,
  rri,
  type CodeRef,
} from '@cardstack/runtime-common';

import {
  cleanWhiteSpace,
  p,
  testRealmURL,
  testRRI,
  setupCardLogs,
  saveCard,
  percySnapshot,
  provideConsumeContext,
  testModuleRealm,
  setupIntegrationTestRealm,
  setupLocalIndexing,
} from '../../helpers';
import {
  shimTestModule,
  tagTestModuleExports,
} from '../../helpers/identity-tags';
import { mango } from '../../helpers/image-fixture';
import { setupMockMatrix } from '../../helpers/mock-matrix';
import { renderCard } from '../../helpers/render-component';
import { setupRenderingTest } from '../../helpers/setup';

import type { BaseDef, SignatureFor } from '@cardstack/base/card-api';

let loader: Loader;

module('Integration | card-basics', function (hooks) {
  setupRenderingTest(hooks);

  hooks.beforeEach(function (this: RenderingTestContext) {
    loader = getService('loader-service').loader;
  });

  setupCardLogs(hooks, async () => {
    return await loader.import('@cardstack/base/card-api');
  });

  module('cards are read-only', function (_hooks) {
    test('input fields are disabled or readonly', async function (assert) {
      class Person extends CardDef {
        @field string = contains(StringField);
        @field number = contains(NumberField);
        @field bigInt = contains(BigIntegerField);
        @field boolean = contains(BooleanField);
        @field base64 = contains(Base64ImageField);
        @field date = contains(DateField);
        @field datetime = contains(DateTimeField);
        @field ethereumAddress = contains(EthereumAddressField);
        @field markdown = contains(MarkdownField);
        @field textArea = contains(TextAreaField);
        @field email = contains(EmailField);
        @field phone = contains(PhoneNumberField);
        @field address = contains(AddressField);
        @field price = contains(AmountWithCurrency);
      }
      let person = new Person();
      await renderCard(loader, person, 'edit');

      assert.dom('[data-test-field="string"] input').hasAttribute('disabled');
      assert.dom('[data-test-field="number"] input').hasAttribute('disabled');
      assert.dom('[data-test-field="bigInt"] input').hasAttribute('disabled');
      assert.dom('[data-test-field="email"] input').hasAttribute('disabled');
      assert.dom('[data-test-field="phone"] input').hasAttribute('disabled');

      assert
        .dom('[data-test-field="boolean"] [data-test-boolean-switch]')
        .hasAttribute('disabled');

      assert
        .dom('[data-test-field="base64"] [data-test-field="altText"] input')
        .hasAttribute('disabled');
      assert
        .dom('[data-test-field="base64"] [data-test-field="height"] input')
        .hasAttribute('disabled');
      assert
        .dom('[data-test-field="base64"] [data-test-field="width"] input')
        .hasAttribute('disabled');

      assert.dom('[data-test-field="date"] input').hasAttribute('disabled');
      assert.dom('[data-test-field="datetime"] input').hasAttribute('disabled');
      assert
        .dom('[data-test-field="ethereumAddress"] input')
        .hasAttribute('disabled');
      assert
        .dom('[data-test-field="markdown"] textarea')
        .hasAttribute('readonly');
      assert
        .dom('[data-test-field="textArea"] textarea')
        .hasAttribute('readonly');
      assert
        .dom('[data-test-field="address"] [data-test-field="city"] input')
        .hasAttribute('disabled');
      assert
        .dom(
          '[data-test-field="address"] [data-test-field="country"] [data-test-pretui-select-trigger]',
        )
        .hasAttribute('aria-disabled', 'true');
      assert.dom('[data-test-field="price"] input').hasAttribute('disabled');
      assert
        .dom('[data-test-field="price"] [data-test-pretui-select-trigger]')
        .hasAttribute('aria-disabled', 'true');
    });

    test('linksToMany field with computeVia is not editable in edit format', async function (assert) {
      class Pet extends CardDef {
        @field name = contains(StringField);
      }

      class Friend extends CardDef {
        @field firstName = contains(StringField);
        @field pets = linksToMany(Pet);
      }

      class Person extends CardDef {
        @field firstName = contains(StringField);
        @field friend = linksTo(Friend);
        @field friendPetNames = containsMany(StringField);
        @field friendPets = linksToMany(Pet, {
          computeVia: function (this: Person) {
            return this.friend?.pets;
          },
        });
      }

      tagTestModuleExports(`${testRealmURL}test-cards`, {
        Person,
        Friend,
        Pet,
      });

      let pet1 = new Pet({ name: 'Mango' });
      let pet2 = new Pet({ name: 'Van Gogh' });
      let friend = new Friend({
        firstName: 'Hassan',
        pets: [pet1, pet2],
      });
      let person = new Person({
        firstName: 'Arthur',
        friend: friend,
      });

      await saveCard(pet1, `${testRealmURL}Pet/pet1`, loader);
      await saveCard(pet2, `${testRealmURL}Pet/pet2`, loader);
      await saveCard(friend, `${testRealmURL}Friend/friend1`, loader);

      await renderCard(loader, person, 'edit');

      // The friendPets field should be read-only (not editable) because it has computeVia
      assert
        .dom('[data-test-field="friendPets"] [data-test-add-new]')
        .doesNotExist('computed linksToMany field should not have add button');
      assert
        .dom('[data-test-field="friendPets"] [data-test-remove]')
        .doesNotExist(
          'computed linksToMany field should not have remove buttons',
        );
      assert
        .dom(
          '[data-test-plural-view-field="friendPets"] [data-test-plural-view-item]',
        )
        .exists({ count: 2 }, 'computed linksToMany child fields are rendered');
      assert
        .dom(
          '[data-test-plural-view-field="friendPets"] [data-test-plural-view-item="0"][data-test-card-format="fitted"]',
        )
        .exists(
          'computed linksToMany child fields are rendered in fitted format',
        );
      assert
        .dom(
          '[data-test-plural-view-field="friendPets"] [data-test-plural-view-item="1"][data-test-card-format="fitted"]',
        )
        .exists(
          'computed linksToMany child fields are rendered in fitted format',
        );
    });

    test('linksTo field with computeVia is not editable in edit format', async function (assert) {
      class Pet extends CardDef {
        @field name = contains(StringField);
      }

      class Friend extends CardDef {
        @field firstName = contains(StringField);
        @field favoritePet = linksTo(Pet);
      }

      class Person extends CardDef {
        @field firstName = contains(StringField);
        @field friend = linksTo(Friend);
        @field friendFavoritePet = linksTo(Pet, {
          computeVia: function (this: Person) {
            return this.friend?.favoritePet;
          },
        });
      }

      shimTestModule(loader, `${testRealmURL}test-cards`, {
        Person,
        Friend,
        Pet,
      });

      let pet1 = new Pet({ name: 'Mango' });
      let friend = new Friend({
        firstName: 'Hassan',
        favoritePet: pet1,
      });
      let person = new Person({
        firstName: 'Arthur',
        friend: friend,
      });

      await saveCard(pet1, `${testRealmURL}Pet/pet1`, loader);
      await saveCard(friend, `${testRealmURL}Friend/friend1`, loader);

      await renderCard(loader, person, 'edit');

      // The friendFavoritePet field should be read-only (not editable) because it has computeVia
      assert
        .dom('[data-test-field="friendFavoritePet"] [data-test-add-new]')
        .doesNotExist('computed linksTo field should not have add button');
      assert
        .dom('[data-test-field="friendFavoritePet"] [data-test-remove]')
        .doesNotExist('computed linksTo field should not have remove button');
      assert
        .dom(
          '[data-test-field="friendFavoritePet"] [data-test-card-format="fitted"]',
        )
        .exists('computed linksTo field is rendered in fitted format');
    });
  });

  test('linksToMany declared with CardDef accepts heterogeneous polymorphic card instances', async function (assert) {
    class DrumKitCard extends CardDef {
      @field name = contains(StringField);
    }

    class BeatMakerCard extends CardDef {
      @field cardTitle = contains(StringField);
    }

    class Listing extends CardDef {
      @field examples = linksToMany(() => CardDef);
    }

    tagTestModuleExports(`${testRealmURL}test-cards`, {
      Listing,
      DrumKitCard,
      BeatMakerCard,
    });

    let e1 = new DrumKitCard({ name: '808 Analog Kit' });
    let e2 = new BeatMakerCard({ cardTitle: 'Beat Maker Studio' });

    await saveCard(e1, `${testRealmURL}e1`, loader);
    await saveCard(e2, `${testRealmURL}e2`, loader);

    let listing = new Listing({ examples: [e1, e2] });

    assert.strictEqual(listing.examples.length, 2, 'both cards are accepted');
    assert.ok(
      listing.examples[0] instanceof DrumKitCard,
      'first example preserves its concrete type',
    );
    assert.ok(
      listing.examples[1] instanceof BeatMakerCard,
      'second example preserves its concrete type',
    );
  });

  module('cards allowed to be edited', function (hooks) {
    hooks.beforeEach(function () {
      provideConsumeContext(PermissionsContextName, {
        canWrite: true,
      });
    });

    test('"instanceOf()" returns true when provided instance is a direct instance of the provided card class', async function (assert) {
      class Foo extends CardDef {}
      tagTestModuleExports(`${testRealmURL}test-cards`, { Foo });

      assert.true(
        instanceOf(new Foo(), Foo),
        'instance is direct instantiation of card class',
      );
    });

    test('"instanceOf()" returns true when instance adopts from the provided card class', async function (assert) {
      class Foo extends CardDef {}
      class Bar extends Foo {}
      class Baz extends Bar {}
      tagTestModuleExports(`${testRealmURL}test-cards`, { Foo, Bar, Baz });

      assert.true(
        instanceOf(new Baz(), Foo),
        'instance adopts from card class',
      );
    });

    test('"instanceOf()" returns false when instance does not adopt from the provided card class', async function (assert) {
      class Foo extends CardDef {}
      class Bar extends CardDef {}
      tagTestModuleExports(`${testRealmURL}test-cards`, { Foo, Bar });

      assert.false(
        instanceOf(new Bar(), Foo),
        'instance does not adopt from card class',
      );
    });

    test('"instanceOf()" returns true after loader reset when instance adopts from the provided card class', async function (assert) {
      class Foo extends CardDef {}
      class Bar extends Foo {}
      class Baz extends Bar {}
      tagTestModuleExports(`${testRealmURL}test-cards`, { Foo, Bar, Baz });

      getService('loader-service').resetLoader();

      assert.true(
        instanceOf(new Baz(), Foo),
        'instance adopts from card class',
      );
    });

    test('instanceOf works thru an interior field', async function (assert) {
      class InteriorField extends FieldDef {
        @field a = contains(StringField);
      }

      class ExteriorField extends InteriorField {
        @field b = contains(StringField);
      }

      tagTestModuleExports(`${testRealmURL}test-cards`, { ExteriorField });
      assert.true(instanceOf(new ExteriorField(), FieldDef));
    });

    test('linksTo FileDef renders editor controls in edit format', async function (assert) {
      class ImageDef extends FileDef {
        static fitted = class Fitted extends Component<typeof this> {
          <template>
            <div data-test-image-def>{{@model.name}}</div>
          </template>
        };
      }

      class Gallery extends CardDef {
        @field hero = linksTo(ImageDef as unknown as typeof CardDef);
        static edit = class Edit extends Component<typeof this> {
          <template>
            <div data-test-gallery-edit>
              <@fields.hero />
            </div>
          </template>
        };
      }

      tagTestModuleExports(`${testRealmURL}test-cards`, {
        Gallery,
        ImageDef,
      });

      let hero = new ImageDef({
        id: 'https://example.com/hero.png',
        name: 'hero.png',
        url: 'https://example.com/hero.png',
        sourceUrl: 'https://example.com/hero.png',
        contentType: 'image/png',
      });
      let gallery = new Gallery({ hero });

      await renderCard(loader, gallery, 'edit');

      assert
        .dom('[data-test-links-to-editor="hero"]')
        .exists('FileDef links should show linksTo editor UI');
      assert
        .dom('[data-test-image-def]')
        .hasText('hero.png', 'FileDef uses delegated fitted view');
    });

    test('linksToMany FileDef renders editor controls in edit format', async function (assert) {
      class ImageDef extends FileDef {
        static fitted = class Fitted extends Component<typeof this> {
          <template>
            <div data-test-image-def>{{@model.name}}</div>
          </template>
        };
      }

      class Gallery extends CardDef {
        @field attachments = linksToMany(ImageDef as unknown as typeof CardDef);
        static edit = class Edit extends Component<typeof this> {
          <template>
            <div data-test-gallery-edit>
              <@fields.attachments />
            </div>
          </template>
        };
      }

      tagTestModuleExports(`${testRealmURL}test-cards`, {
        Gallery,
        ImageDef,
      });

      let attachment1 = new ImageDef({
        id: 'https://example.com/first.png',
        name: 'first.png',
        url: 'https://example.com/first.png',
        sourceUrl: 'https://example.com/first.png',
        contentType: 'image/png',
      });
      let attachment2 = new ImageDef({
        id: 'https://example.com/second.png',
        name: 'second.png',
        url: 'https://example.com/second.png',
        sourceUrl: 'https://example.com/second.png',
        contentType: 'image/png',
      });
      let gallery = new Gallery({ attachments: [attachment1, attachment2] });

      await renderCard(loader, gallery, 'edit');

      assert
        .dom('[data-test-links-to-many="attachments"]')
        .exists('FileDef links should show linksToMany editor UI');
      assert
        .dom('[data-test-image-def]')
        .exists(
          { count: 2 },
          'FileDef uses delegated fitted view for each item',
        );
      assert
        .dom('[data-test-links-to-many="attachments"] [data-test-sort="1"]')
        .hasAttribute(
          'aria-label',
          'Sort Attachments, item 2',
          'each control names the item it acts on',
        );
      assert
        .dom('[data-test-links-to-many="attachments"] [data-test-remove="1"]')
        .hasAttribute('aria-label', 'Remove Attachments, item 2');
    });

    test('linksTo FileDef renders delegated embedded view', async function (assert) {
      class ImageDef extends FileDef {
        static embedded = class Embedded extends Component<typeof this> {
          <template>
            <div data-test-image-def-embedded>{{@model.name}}</div>
          </template>
        };
      }

      class Gallery extends CardDef {
        @field hero = linksTo(ImageDef as unknown as typeof CardDef);
        static embedded = class Embedded extends Component<typeof this> {
          <template>
            <div data-test-gallery-embedded>
              <@fields.hero @format='embedded' />
            </div>
          </template>
        };
      }

      tagTestModuleExports(`${testRealmURL}test-cards`, {
        Gallery,
        ImageDef,
      });

      let hero = new ImageDef({
        id: 'https://example.com/hero.png',
        name: 'hero.png',
        url: 'https://example.com/hero.png',
        sourceUrl: 'https://example.com/hero.png',
        contentType: 'image/png',
      });
      let gallery = new Gallery({ hero });

      await renderCard(loader, gallery, 'embedded');

      assert
        .dom('[data-test-image-def-embedded]')
        .hasText('hero.png', 'FileDef uses delegated embedded view');
    });

    test('linksToMany FileDef renders delegated fitted view', async function (assert) {
      class ImageDef extends FileDef {
        static fitted = class Fitted extends Component<typeof this> {
          <template>
            <div data-test-image-def-fitted>{{@model.name}}</div>
          </template>
        };
      }

      class Gallery extends CardDef {
        @field attachments = linksToMany(ImageDef as unknown as typeof CardDef);
        static fitted = class Fitted extends Component<typeof this> {
          <template>
            <div data-test-gallery-fitted>
              <@fields.attachments />
            </div>
          </template>
        };
      }

      tagTestModuleExports(`${testRealmURL}test-cards`, {
        Gallery,
        ImageDef,
      });

      let attachment1 = new ImageDef({
        id: 'https://example.com/first.png',
        name: 'first.png',
        url: 'https://example.com/first.png',
        sourceUrl: 'https://example.com/first.png',
        contentType: 'image/png',
      });
      let attachment2 = new ImageDef({
        id: 'https://example.com/second.png',
        name: 'second.png',
        url: 'https://example.com/second.png',
        sourceUrl: 'https://example.com/second.png',
        contentType: 'image/png',
      });
      let gallery = new Gallery({ attachments: [attachment1, attachment2] });

      await renderCard(loader, gallery, 'fitted');

      assert
        .dom('[data-test-image-def-fitted]')
        .exists(
          { count: 2 },
          'FileDef uses delegated fitted view for each item',
        );
      assert
        .dom('[data-test-plural-view-format="fitted"]')
        .exists('linksToMany renders in fitted format');
    });

    test('linksTo FileDef requires id when assigning', async function (assert) {
      class ImageDef extends FileDef {}

      class Gallery extends CardDef {
        @field hero = linksTo(ImageDef as unknown as typeof CardDef);
      }

      tagTestModuleExports(`${testRealmURL}test-cards`, {
        Gallery,
        ImageDef,
      });

      let hero = new ImageDef({
        name: 'hero.png',
        url: 'https://example.com/hero.png',
        sourceUrl: 'https://example.com/hero.png',
        contentType: 'image/png',
      });

      try {
        new Gallery({ hero });
        throw new Error('expected error was not thrown');
      } catch (err: any) {
        assert.ok(
          err.message.match(
            /linksTo field 'hero' cannot reference a FileDef without an id/,
          ),
          'linksTo rejects FileDef without id at assignment time',
        );
      }
    });

    test('linksTo FileDef requires id when serializing', async function (assert) {
      class ImageDef extends FileDef {}

      class Gallery extends CardDef {
        @field hero = linksTo(ImageDef as unknown as typeof CardDef);
      }

      tagTestModuleExports(`${testRealmURL}test-cards`, {
        Gallery,
        ImageDef,
      });

      let hero = new ImageDef({
        name: 'hero.png',
        url: 'https://example.com/hero.png',
        sourceUrl: 'https://example.com/hero.png',
        contentType: 'image/png',
      });

      let heroField = getField(Gallery, 'hero');
      let doc = {
        data: { type: 'card', id: 'https://example.com/gallery' },
      } as any;

      try {
        heroField?.serialize(hero, doc, new Set());
        throw new Error('expected error was not thrown');
      } catch (err: any) {
        assert.ok(
          err.message.match(
            /linksTo field 'hero' cannot serialize a FileDef without an id/,
          ),
          'linksTo refuses to serialize FileDef without id',
        );
      }
    });

    test('linksToMany FileDef requires id when assigning', async function (assert) {
      class ImageDef extends FileDef {}

      class Gallery extends CardDef {
        @field attachments = linksToMany(ImageDef as unknown as typeof CardDef);
      }

      tagTestModuleExports(`${testRealmURL}test-cards`, {
        Gallery,
        ImageDef,
      });

      let attachment = new ImageDef({
        name: 'first.png',
        url: 'https://example.com/first.png',
        sourceUrl: 'https://example.com/first.png',
        contentType: 'image/png',
      });

      try {
        new Gallery({ attachments: [attachment] });
        throw new Error('expected error was not thrown');
      } catch (err: any) {
        assert.ok(
          err.message.match(
            /linksToMany field 'attachments' cannot reference a FileDef without an id/,
          ),
          'linksToMany rejects FileDef without id at assignment time',
        );
      }
    });

    test('linksToMany FileDef requires id when serializing', async function (assert) {
      class ImageDef extends FileDef {}

      class Gallery extends CardDef {
        @field attachments = linksToMany(ImageDef as unknown as typeof CardDef);
      }

      tagTestModuleExports(`${testRealmURL}test-cards`, {
        Gallery,
        ImageDef,
      });

      let attachment = new ImageDef({
        name: 'first.png',
        url: 'https://example.com/first.png',
        sourceUrl: 'https://example.com/first.png',
        contentType: 'image/png',
      });

      let attachmentsField = getField(Gallery, 'attachments');
      let doc = {
        data: { type: 'card', id: 'https://example.com/gallery' },
      } as any;

      try {
        attachmentsField?.serialize([attachment], doc, new Set());
        throw new Error('expected error was not thrown');
      } catch (err: any) {
        assert.ok(
          err.message.match(
            /linksToMany field 'attachments' cannot serialize a FileDef without an id/,
          ),
          'linksToMany refuses to serialize FileDef without id',
        );
      }
    });

    module('links to files in test realm', function (hooks) {
      let mockMatrixUtils = setupMockMatrix(hooks);
      setupLocalIndexing(hooks);

      test('linksTo FileDef renders delegated view from realm file meta', async function (assert) {
        class Gallery extends CardDef {
          @field hero = linksTo(FileDef);
          static fitted = class Fitted extends Component<typeof this> {
            <template>
              <div data-test-gallery-fitted>
                <@fields.hero />
              </div>
            </template>
          };
        }

        await setupIntegrationTestRealm({
          mockMatrixUtils,
          contents: {
            'test-cards.gts': { Gallery },
            'hero.txt': 'some file content',
            'Gallery/hero.json': {
              data: {
                type: 'card',
                attributes: {
                  cardInfo: {},
                },
                relationships: {
                  hero: {
                    links: {
                      self: `${testRealmURL}hero.txt`,
                    },
                    data: {
                      id: `${testRealmURL}hero.txt`,
                      type: 'file-meta',
                    },
                  },
                },
                meta: {
                  adoptsFrom: {
                    module: `${testRealmURL}test-cards`,
                    name: 'Gallery',
                  },
                },
              },
            },
          },
        });

        let store = getService('store');
        let gallery = await store.get(`${testRealmURL}Gallery/hero`);
        await store.loaded();

        await renderCard(loader, gallery as BaseDef, 'fitted');
        await waitUntil(
          () =>
            document
              .querySelector('[data-test-gallery-fitted]')
              ?.textContent?.includes('hero'),
          { timeout: 5000 },
        );

        assert
          .dom('[data-test-gallery-fitted]')
          .includesText(
            'hero',
            'TextFileDef renders delegated view with title from file meta',
          );
      });

      test('linksToMany FileDef renders delegated view from realm file meta', async function (assert) {
        class Gallery extends CardDef {
          @field attachments = linksToMany(
            FileDef as unknown as typeof CardDef,
          );
          static fitted = class Fitted extends Component<typeof this> {
            <template>
              <div data-test-gallery-fitted>
                <@fields.attachments />
              </div>
            </template>
          };
        }

        await setupIntegrationTestRealm({
          mockMatrixUtils,
          contents: {
            'test-cards.gts': { Gallery },
            'first.txt': 'first file content',
            'second.txt': 'second file content',
            'Gallery/attachments.json': {
              data: {
                type: 'card',
                attributes: {
                  cardInfo: {},
                },
                relationships: {
                  'attachments.0': {
                    links: {
                      self: `${testRealmURL}first.txt`,
                    },
                    data: {
                      id: `${testRealmURL}first.txt`,
                      type: 'file-meta',
                    },
                  },
                  'attachments.1': {
                    links: {
                      self: `${testRealmURL}second.txt`,
                    },
                    data: {
                      id: `${testRealmURL}second.txt`,
                      type: 'file-meta',
                    },
                  },
                },
                meta: {
                  adoptsFrom: {
                    module: `${testRealmURL}test-cards`,
                    name: 'Gallery',
                  },
                },
              },
            },
          },
        });

        let store = getService('store');
        let gallery = await store.get(`${testRealmURL}Gallery/attachments`);
        await store.loaded();

        await renderCard(loader, gallery as BaseDef, 'fitted');
        await waitUntil(
          () => {
            let text =
              document.querySelector(
                '[data-test-plural-view-field="attachments"]',
              )?.textContent ?? '';
            return text.includes('first') && text.includes('second');
          },
          { timeout: 5000 },
        );

        assert
          .dom('[data-test-plural-view-field="attachments"]')
          .exists('FileDef links render via the plural view');
        assert
          .dom('[data-test-plural-view-field="attachments"]')
          .includesText(
            'first',
            'TextFileDef renders delegated view with title from file meta',
          );
        assert
          .dom('[data-test-plural-view-field="attachments"]')
          .includesText(
            'second',
            'TextFileDef renders delegated view with title from file meta',
          );
      });
    });

    test('primitive field type checking', async function (assert) {
      class Person extends CardDef {
        @field firstName = contains(StringField);
        @field cardTitle = contains(StringField);
        @field number = contains(NumberField);
        @field languagesSpoken = containsMany(StringField);
        @field ref = contains(CodeRefField);
        @field boolean = contains(BooleanField);

        static isolated = class Isolated extends Component<typeof this> {
          <template>
            {{@model.firstName}}
            {{@model.cardTitle}}
            {{@model.number}}
            {{@model.ref.module}}
            {{@model.ref.name}}
            {{@model.boolean}}
            {{#each @model.languagesSpoken as |language|}}
              {{language}}
            {{/each}}
          </template>
        };
      }
      let card = new Person();
      card.firstName = 'arthur';
      card.number = 42;
      card.boolean = true;
      card.languagesSpoken = ['english', 'japanese'];
      card.ref = {
        module: testRRI('person'),
        name: 'Person',
      };
      let readName: string = card.firstName;
      assert.strictEqual(readName, 'arthur');
      let readNumber: number = card.number;
      assert.strictEqual(readNumber, 42);
      let readLanguages: string[] = card.languagesSpoken;
      assert.deepEqual(readLanguages, ['english', 'japanese']);
      let readRef: CodeRef = card.ref;
      assert.deepEqual(readRef, {
        module: `${testRealmURL}person`,
        name: 'Person',
      });
      let readBoolean: boolean = card.boolean;
      assert.true(readBoolean);
    });

    test('access @model for primitive and composite fields', async function (assert) {
      class Person extends FieldDef {
        @field firstName = contains(StringField);
        @field subscribers = contains(NumberField);
        @field languagesSpoken = containsMany(StringField);
        @field isCool = contains(BooleanField);
      }

      class Post extends CardDef {
        @field cardTitle = contains(StringField);
        @field author = contains(Person);
        @field languagesSpoken = containsMany(StringField);
        static isolated = class Isolated extends Component<typeof this> {
          <template>
            {{@model.cardTitle}}
            by
            {{@model.author.firstName}}
            speaks
            {{#each @model.author.languagesSpoken as |language|}}
              {{language}}
            {{/each}}
            {{@model.author.subscribers}}
            subscribers is cool
            {{@model.author.isCool}}
          </template>
        };
      }
      tagTestModuleExports(`${testRealmURL}test-cards`, { Post, Person });

      let helloWorld = new Post({
        cardTitle: 'First Post',
        author: new Person({
          firstName: 'Arthur',
          subscribers: 5,
          isCool: true,
          languagesSpoken: ['english', 'japanese'],
        }),
      });

      let cardRoot = await renderCard(loader, helloWorld, 'isolated');
      assert.strictEqual(
        cleanWhiteSpace(cardRoot.textContent!),
        'First Post by Arthur speaks english japanese 5 subscribers is cool true',
      );
    });

    test('render primitive field', async function (assert) {
      class EmphasizedString extends FieldDef {
        static [primitive]: string;
        static embedded = class Embedded extends Component<typeof this> {
          <template>
            <em data-test='name'>{{@model}}</em>
          </template>
        };
      }

      class StrongNumber extends FieldDef {
        static [primitive]: number;
        static embedded = class Embedded extends Component<typeof this> {
          <template>
            <strong data-test='number'>{{@model}}</strong>
          </template>
        };
      }

      class Person extends CardDef {
        @field firstName = contains(EmphasizedString);
        @field number = contains(StrongNumber);

        static embedded = class Embedded extends Component<typeof this> {
          <template>
            <div><@fields.firstName /><@fields.number /></div>
          </template>
        };
      }

      let arthur = new Person({ firstName: 'Arthur', number: 10 });

      await renderCard(loader, arthur, 'embedded');
      assert.dom('[data-test="name"]').containsText('Arthur');
      assert.dom('[data-test="number"]').containsText('10');
    });

    // The capture/discovery contract: a rendered field boundary — a card
    // rendered as a field, a compound field's wrapper, and the plural wrappers
    // in both their view and edit forms — carries data-card-field=<fieldName>,
    // so selector-based capture and region discovery can address
    // fields in templates that never opted in. The card root itself carries no
    // field context, so it must not carry the attribute.
    test('rendered field boundaries carry data-card-field', async function (assert) {
      class Guest extends FieldDef {
        @field name = contains(StringField);
        static embedded = class Embedded extends Component<typeof this> {
          <template>
            <span><@fields.name /></span>
          </template>
        };
      }

      class Pet extends CardDef {
        @field name = contains(StringField);
        static embedded = class Embedded extends Component<typeof this> {
          <template>
            <span><@fields.name /></span>
          </template>
        };
      }

      class Person extends CardDef {
        @field guest = contains(Guest);
        @field nicknames = containsMany(StringField);
        @field pet = linksTo(Pet);
        @field pets = linksToMany(Pet);
        static isolated = class Isolated extends Component<typeof this> {
          <template>
            <@fields.guest />
            <@fields.nicknames />
            <@fields.pet />
            <@fields.pets />
          </template>
        };
      }

      shimTestModule(loader, `${testRealmURL}test-cards`, { Person, Pet });

      let mango = new Pet({ name: 'Mango' });
      let vanGogh = new Pet({ name: 'Van Gogh' });
      let person = new Person({
        guest: new Guest({ name: 'Hassan' }),
        nicknames: ['Art', 'Arty'],
        pet: mango,
        pets: [mango, vanGogh],
      });
      await saveCard(mango, `${testRealmURL}Pet/mango`, loader);
      await saveCard(vanGogh, `${testRealmURL}Pet/van-gogh`, loader);
      await saveCard(person, `${testRealmURL}Person/arthur`, loader);

      await renderCard(loader, person, 'isolated');

      assert
        .dom('[data-test-compound-field-component][data-card-field="guest"]')
        .exists('a compound field wrapper carries its field name');
      assert
        .dom(
          '[data-test-plural-view-field="nicknames"][data-card-field="nicknames"]',
        )
        .exists('a containsMany plural wrapper carries its field name');
      assert
        .dom(
          `[data-card-field="pet"][data-test-card="${testRealmURL}Pet/mango"]`,
        )
        .exists('a linksTo card boundary carries its field name');
      assert
        .dom('[data-test-plural-view-field="pets"][data-card-field="pets"]')
        .exists('a linksToMany plural wrapper carries its field name');
      assert
        .dom(
          '[data-card-field="pets"] [data-card-field="pets"][data-test-field-component-card]',
        )
        .exists(
          { count: 2 },
          'each linksToMany item boundary carries the plural field name',
        );
      assert
        .dom(`[data-test-card="${testRealmURL}Person/arthur"]`)
        .doesNotHaveAttribute(
          'data-card-field',
          'the card root has no field context, so no data-card-field',
        );

      // Edit format renders plural fields through their own editor wrappers,
      // distinct elements from the view-format plural wrappers above. A
      // containsMany of primitives has no per-item boundary, so the editor
      // wrapper is the only element that can name the field for discovery.
      await renderCard(loader, person, 'edit');
      assert
        .dom('.contains-many-editor[data-card-field="nicknames"]')
        .exists('a containsMany editor wrapper carries its field name');
      assert
        .dom('.links-to-many-editor[data-card-field="pets"]')
        .exists('a linksToMany editor wrapper carries its field name');
    });

    test('render a field in atom format', async function (assert) {
      class EmphasizedString extends FieldDef {
        static [primitive]: string;
        static embedded = class Embedded extends Component<typeof this> {
          <template>
            <em data-test-embedded='name'>{{@model}}</em>
          </template>
        };
        static atom = class Atom extends Component<typeof this> {
          <template>
            <em data-test-atom='name'>{{@model}}</em>
          </template>
        };
      }

      class StrongNumber extends FieldDef {
        static [primitive]: number;
        static embedded = class Embedded extends Component<typeof this> {
          <template>
            <strong data-test-embedded='number'>{{@model}}</strong>
          </template>
        };
        static atom = class Atom extends Component<typeof this> {
          <template>
            <strong data-test-atom='number'>{{@model}}</strong>
          </template>
        };
      }

      class Guest extends FieldDef {
        @field name = contains(EmphasizedString);
        @field additionalGuestCount = contains(StrongNumber);
        @field cardTitle = contains(StringField, {
          computeVia: function (this: Guest) {
            return `${this.name} - ${this.additionalGuestCount}`;
          },
        });
      }

      class Person extends CardDef {
        @field firstName = contains(EmphasizedString);
        @field number = contains(StrongNumber);
        @field guest = contains(Guest);
        @field specialGuest = contains(Guest, {
          computeVia(this: Person) {
            return new Guest({
              name: 'Special',
              additionalGuestCount: 1,
            });
          },
        });

        static isolated = class Isolated extends Component<typeof this> {
          <template>
            <div>
              <@fields.firstName @format='atom' />
              <@fields.number />
            </div>
            Guests:
            <div class='guest'>
              <@fields.guest @format='atom' />
            </div>
            <div class='special-guest'>
              <@fields.specialGuest @format='atom' />
            </div>
          </template>
        };
      }

      let arthur = new Person({
        firstName: 'Arthur',
        number: 10,
        guest: new Guest({
          name: 'Madeleine',
          additionalGuestCount: 3,
        }),
      });

      await renderCard(loader, arthur, 'isolated');
      assert
        .dom('[data-test-atom="name"]')
        .containsText('Arthur', 'can render primitive field in atom format');
      assert
        .dom('[data-test-embedded="number"]')
        .containsText('10', 'field has default format');
      assert
        .dom('.guest [data-test-compound-field-format="atom"]')
        .hasText('Madeleine - 3', 'can render compound field in atom format');
      assert
        .dom('.special-guest [data-test-compound-field-format="atom"]')
        .hasText('Special - 1', 'can render compound field in atom format');
    });

    test('render a containsMany field in atom format', async function (assert) {
      class Guest extends FieldDef {
        @field name = contains(StringField);
        @field additionalGuestCount = contains(NumberField);
        @field cardTitle = contains(StringField, {
          computeVia: function (this: Guest) {
            return `${this.name} - ${this.additionalGuestCount}`;
          },
        });
        static embedded = class Embedded extends Component<typeof this> {
          <template><@fields.name /></template>
        };
      }

      class Person extends CardDef {
        @field firstName = contains(StringField);
        @field number = contains(NumberField);
        @field guests = containsMany(Guest);

        static isolated = class Isolated extends Component<typeof this> {
          <template>Guests: <@fields.guests @format='atom' /></template>
        };
      }

      let arthur = new Person({
        firstName: 'Arthur',
        number: 10,
        guests: [
          new Guest({
            name: 'Madeleine',
            additionalGuestCount: 3,
          }),
          new Guest({
            name: 'Marcus',
            additionalGuestCount: 1,
          }),
          new Guest({
            name: 'Melinda',
            additionalGuestCount: 2,
          }),
        ],
      });

      await renderCard(loader, arthur, 'isolated');
      assert
        .dom(
          '[data-test-card-format="isolated"] > [data-test-plural-view-format="atom"]',
        )
        .exists();
      assert
        .dom(
          '[data-test-plural-view-item="0"] > [data-test-compound-field-format="atom"]',
        )
        .exists();

      assert
        .dom('[data-test-plural-view-item="0"]')
        .containsText('Madeleine - 3');
      assert.dom('[data-test-plural-view-item="1"]').containsText('Marcus - 1');
      assert.dom('[data-test-plural-view-item="2"]').hasText('Melinda - 2');
    });

    test('render a linksToMany field in atom format', async function (assert) {
      class Guest extends CardDef {
        @field name = contains(StringField);
        @field additionalGuestCount = contains(NumberField);
        @field cardTitle = contains(StringField, {
          computeVia: function (this: Guest) {
            return this.name;
          },
        });
      }

      class Person extends CardDef {
        @field firstName = contains(StringField);
        @field number = contains(NumberField);
        @field guests = linksToMany(Guest);

        static isolated = class Isolated extends Component<typeof this> {
          <template>Guests: <@fields.guests @format='atom' /></template>
        };
      }

      tagTestModuleExports(`${testRealmURL}test-cards`, { Guest, Person });

      let g1 = new Guest({
        name: 'Madeleine',
        additionalGuestCount: 3,
      });
      let g2 = new Guest({
        name: 'Marcus',
        additionalGuestCount: 1,
      });

      await saveCard(g1, `${testRealmURL}Guest/g1`, loader);
      await saveCard(g2, `${testRealmURL}Guest/g2`, loader);

      let arthur = new Person({
        firstName: 'Arthur',
        number: 10,
        guests: [g1, g2],
      });

      await renderCard(loader, arthur, 'isolated');
      assert
        .dom(
          '[data-test-card-format="isolated"] > [data-test-plural-view="linksToMany"][data-test-plural-view-format="atom"]',
        )
        .exists();
      assert
        .dom('[data-test-plural-view-item="0"][data-test-card-format="atom"]')
        .containsText('Madeleine');
      assert
        .dom('[data-test-plural-view-item="1"][data-test-card-format="atom"]')
        .containsText('Marcus');
    });

    test('can render a card with an empty field', async function (assert) {
      let EmbeddedViewDriver = fittedViewDriver();

      tagTestModuleExports(`${testRealmURL}test-cards`, {
        EmbeddedViewDriver,
      });

      let driver = new EmbeddedViewDriver();
      await renderCard(loader, driver, 'isolated');

      assert.dom('[data-test-driver] [data-test-empty-field]').exists();

      await percySnapshot(assert);
    });

    test('renders a default (CardDef) fitted view for card with thumbnail', async function (assert) {
      class Person extends CardDef {
        static displayName = 'Person';
        @field firstName = contains(StringField);
        @field image = contains(Base64ImageField);
        @field cardTitle = contains(StringField, {
          computeVia: function (this: Person) {
            return this.firstName;
          },
        });
        @field cardThumbnailURL = contains(MaybeBase64Field, {
          computeVia: function (this: Person) {
            return this.image.base64;
          },
        });
        @field cardDescription = contains(StringField);
      }

      let FittedViewDriver = fittedViewDriver();

      tagTestModuleExports(`${testRealmURL}test-cards`, {
        Person,
        FittedViewDriver,
      });

      let mang = new Person({
        firstName: 'Mango',
        cardDescription: 'test card',
        image: new Base64ImageField({
          altText: 'Picture of Mango',
          size: 'contain',
          width: null,
          height: 200,
          base64: `data:image/png;base64,${mango}`,
        }),
      });
      let driver = new FittedViewDriver({ card: mang });
      await renderCard(loader, driver, 'isolated');

      assert
        .dom('[data-test-driver] [data-test-card-title]')
        .containsText('Mango');
      assert
        .dom('[data-test-driver] [data-test-card-display-name]')
        .containsText('Person');
      assert
        .dom('[data-test-driver] [data-test-card-thumbnail-placeholder]')
        .doesNotExist();
      assert
        .dom('[data-test-driver] [data-test-card-title]')
        .containsText('Mango');
      assert
        .dom('[data-test-driver] [data-test-card-description]')
        .containsText('test card');

      await percySnapshot(assert);
    });

    test('renders a default (CardDef) fitted view for card without thumbnail', async function (assert) {
      class Person extends CardDef {
        static displayName = 'Person';
        @field firstName = contains(StringField);
        @field image = contains(Base64ImageField);
        @field cardTitle = contains(StringField, {
          computeVia: function (this: Person) {
            return this.firstName;
          },
        });
        @field cardThumbnailURL = contains(MaybeBase64Field, {
          computeVia: function (this: Person) {
            return this.image.base64;
          },
        });
      }

      let FittedViewDriver = fittedViewDriver();

      tagTestModuleExports(`${testRealmURL}test-cards`, {
        Person,
        FittedViewDriver,
      });

      let vang = new Person({ firstName: 'Van Gogh' });
      let driver = new FittedViewDriver({ card: vang });
      await renderCard(loader, driver, 'isolated');

      assert
        .dom('[data-test-driver] [data-test-card-title]')
        .containsText('Van Gogh');
      assert
        .dom('[data-test-driver] [data-test-card-display-name]')
        .containsText('Person');
      assert.dom('[data-test-driver] [data-test-card-type-icon]').exists();

      await percySnapshot(assert);
    });

    test('can set the ID for an unsaved card', async function (assert) {
      class Person extends CardDef {
        @field firstName = contains(StringField);
      }

      let mango = new Person();
      mango.id = rri(`${testRealmURL}Person/mango`);
      assert.strictEqual(mango.id, `${testRealmURL}Person/mango`);

      let vanGogh = new Person({ id: rri(`${testRealmURL}Person/vanGogh`) });
      assert.strictEqual(vanGogh.id, `${testRealmURL}Person/vanGogh`);
    });

    test('can initialize card with local id', async function (assert) {
      class Person extends CardDef {
        @field firstName = contains(StringField);
      }

      let mango = new Person({ [localId]: 'test-local-id' });
      assert.strictEqual(
        mango[localId],
        'test-local-id',
        'the local id is correct',
      );
    });

    test('throws when setting the ID for a saved card', async function (assert) {
      class Person extends CardDef {
        @field firstName = contains(StringField);
      }
      tagTestModuleExports(`${testRealmURL}test-cards`, { Person });

      // deserialize a card with an ID to mark it as "saved"
      let card = new Person({ firstName: 'Mango' });
      await saveCard(card, `${testRealmURL}Person/mango`, loader);

      try {
        card.id = rri('boom');
        throw new Error(`expected exception not thrown`);
      } catch (err: any) {
        assert.ok(
          err.message.match(
            /cannot assign a value to the field 'id' on the saved card/,
          ),
          'exception thrown when setting ID of saved card',
        );
      }
    });

    test('render codeRef field', async function (assert) {
      class DriverCard extends CardDef {
        @field ref = contains(CodeRefField);
        static embedded = class Embedded extends Component<typeof this> {
          <template>
            <div data-test-ref><@fields.ref /></div>
          </template>
        };
      }

      let ref = { module: `${testRealmURL}person`, name: 'Person' };
      let driver = new DriverCard({ ref });

      await renderCard(loader, driver, 'embedded');
      assert
        .dom('[data-test-ref]')
        .containsText(`Module: ${testRealmURL}person Name: Person`);

      // is this worth an assertion? or is it just obvious?
      assert.strictEqual(
        driver.ref,
        ref,
        'The deserialized card ref constructor param is strict equal to the deserialized card ref value',
      );
    });

    test('can render a CodeRef field in edit mode with an initial value', async function (assert) {
      class DriverCard extends CardDef {
        @field ref = contains(CodeRefField);
        static edit = class Edit extends Component<typeof this> {
          <template>
            <div data-test-ref><@fields.ref /></div>
          </template>
        };
      }

      let ref = { module: `${testModuleRealm}person`, name: 'Person' };
      let driver = new DriverCard({ ref });
      await renderCard(loader, driver, 'edit');
      await waitFor('[data-test-hasValidated]');

      assert
        .dom('[data-test-ref] input')
        .hasValue(`${testModuleRealm}person/Person`, 'input field is correct');
      assert
        .dom('[data-test-ref] [data-test-boxel-input-validation-state="valid"]')
        .exists('code ref is valid');
    });

    test('can edit a CodeRef field with a valid URL-like code ref', async function (assert) {
      class DriverCard extends CardDef {
        @field ref = contains(CodeRefField);
        static edit = class Edit extends Component<typeof this> {
          <template>
            <div data-test-ref><@fields.ref /></div>
          </template>
        };
      }

      let driver = new DriverCard();

      await renderCard(loader, driver, 'edit');
      await fillIn('[data-test-ref] input', `${testModuleRealm}person/Person`);
      await waitFor('[data-test-hasValidated]');
      assert
        .dom('[data-test-ref] input')
        .hasValue(`${testModuleRealm}person/Person`, 'input field is correct');
      assert
        .dom('[data-test-ref] [data-test-boxel-input-validation-state="valid"]')
        .exists('code ref is valid');
      assert.deepEqual(
        driver.ref,
        {
          module: `${testModuleRealm}person`,
          name: 'Person',
        },
        'code ref field value is correct',
      );
    });

    test('can edit a CodeRef field with a valid non-URL code ref', async function (assert) {
      class DriverCard extends CardDef {
        @field ref = contains(CodeRefField);
        static edit = class Edit extends Component<typeof this> {
          <template>
            <div data-test-ref><@fields.ref /></div>
          </template>
        };
      }

      let driver = new DriverCard();

      await renderCard(loader, driver, 'edit');
      await fillIn(
        '[data-test-ref] input',
        `@cardstack/boxel-host/commands/save-card/default`,
      );
      await waitFor('[data-test-hasValidated]');
      assert
        .dom('[data-test-ref] input')
        .hasValue(
          `@cardstack/boxel-host/commands/save-card/default`,
          'input field is correct',
        );
      assert
        .dom('[data-test-ref] [data-test-boxel-input-validation-state="valid"]')
        .exists('code ref is valid');

      assert.deepEqual(
        driver.ref,
        {
          module: `@cardstack/boxel-host/commands/save-card`,
          name: `default`,
        },
        'code ref field value is correct',
      );
    });

    test('can edit a CodeRef field with an invalid non-URL code ref', async function (assert) {
      class DriverCard extends CardDef {
        @field ref = contains(CodeRefField);
        static edit = class Edit extends Component<typeof this> {
          <template>
            <div data-test-ref><@fields.ref /></div>
          </template>
        };
      }

      let ref = { module: `${testModuleRealm}person`, name: 'Person' };
      let driver = new DriverCard({ ref });
      await renderCard(loader, driver, 'edit');
      await waitFor('[data-test-hasValidated]');
      await fillIn(
        '[data-test-ref] input',
        `@cardstack/boxel-host/commands/save-card/doesNotExist`,
      );
      await waitFor('[data-test-hasValidated]');
      assert
        .dom('[data-test-ref] input')
        .hasValue(
          `@cardstack/boxel-host/commands/save-card/doesNotExist`,
          'input field is correct',
        );
      assert
        .dom(
          '[data-test-ref] [data-test-boxel-input-validation-state="invalid"]',
        )
        .exists('code ref is invalid');
      assert
        .dom('[data-test-ref] [data-test-boxel-input-error-message]')
        .hasText(
          '@cardstack/boxel-host/commands/save-card has no export named doesNotExist.',
          'says the module has no such export',
        );

      assert.deepEqual(
        driver.ref,
        {
          module: `${testModuleRealm}person`,
          name: 'Person',
        },
        'code ref field value is correct',
      );
    });

    test('a CodeRef entry without a module says how to write one', async function (assert) {
      class DriverCard extends CardDef {
        @field ref = contains(CodeRefField);
        static edit = class Edit extends Component<typeof this> {
          <template>
            <div data-test-ref><@fields.ref /></div>
          </template>
        };
      }
      let driver = new DriverCard();
      await renderCard(loader, driver, 'edit');
      await fillIn('[data-test-ref] input', 'Person');
      await waitFor('[data-test-hasValidated]');
      assert
        .dom('[data-test-ref] [data-test-boxel-input-error-message]')
        .hasText(
          'Enter the module, a slash, then the export name, like ./post/Post.',
        );
      assert.strictEqual(driver.ref, undefined, 'nothing is stored');
    });

    test('can edit a CodeRef field with an invalid URL-like code ref', async function (assert) {
      class DriverCard extends CardDef {
        @field ref = contains(CodeRefField);
        static edit = class Edit extends Component<typeof this> {
          <template>
            <div data-test-ref><@fields.ref /></div>
          </template>
        };
      }
      let ref = { module: `${testModuleRealm}person`, name: 'Person' };
      let driver = new DriverCard({ ref });
      await renderCard(loader, driver, 'edit');
      await waitFor('[data-test-hasValidated]');

      await fillIn(
        '[data-test-ref] input',
        `${testModuleRealm}doesNotExist/Nothing`,
      );
      await waitFor('[data-test-hasValidated]');
      assert
        .dom('[data-test-ref] input')
        .hasValue(
          `${testModuleRealm}doesNotExist/Nothing`,
          'input field is correct',
        );
      assert
        .dom(
          '[data-test-ref] [data-test-boxel-input-validation-state="invalid"]',
        )
        .exists('code ref is invalid');
      assert
        .dom('[data-test-ref] [data-test-boxel-input-error-message]')
        .hasText(
          `Can't load the module ${testModuleRealm}doesNotExist. Check the path, or open the module to see its error.`,
          'says the module would not load',
        );
      assert.deepEqual(
        driver.ref,
        {
          module: `${testModuleRealm}person`,
          name: 'Person',
        },
        'code ref field value is correct',
      );
    });

    test('can edit a CodeRef field with a code ref that is invalid because its too short', async function (assert) {
      class DriverCard extends CardDef {
        @field ref = contains(CodeRefField);
        static edit = class Edit extends Component<typeof this> {
          <template>
            <div data-test-ref><@fields.ref /></div>
          </template>
        };
      }
      let ref = { module: `${testModuleRealm}person`, name: 'Person' };
      let driver = new DriverCard({ ref });
      await renderCard(loader, driver, 'edit');
      await waitFor('[data-test-hasValidated]');

      await fillIn('[data-test-ref] input', `@cardstack`);
      await waitFor('[data-test-hasValidated]');
      assert
        .dom('[data-test-ref] input')
        .hasValue(`@cardstack`, 'input field is correct');
      assert
        .dom(
          '[data-test-ref] [data-test-boxel-input-validation-state="invalid"]',
        )
        .exists('code ref is invalid');
      assert.deepEqual(
        driver.ref,
        {
          module: `${testModuleRealm}person`,
          name: 'Person',
        },
        'code ref field value is correct',
      );
    });

    test('can clear a CodeRef field in edit mode', async function (assert) {
      class DriverCard extends CardDef {
        @field ref = contains(CodeRefField);
        static edit = class Edit extends Component<typeof this> {
          <template>
            <div data-test-ref><@fields.ref /></div>
          </template>
        };
      }
      let ref = { module: `${testModuleRealm}person`, name: 'Person' };
      let driver = new DriverCard({ ref });
      await renderCard(loader, driver, 'edit');
      await waitFor('[data-test-hasValidated]');
      await fillIn('[data-test-ref] input', '');
      assert
        .dom('[data-test-ref] input')
        .hasValue('', 'input field is correct');
      assert.deepEqual(driver.ref, undefined, 'code ref can be unset');
    });

    module(
      'CodeRef field in a realm registered under a prefix',
      function (hooks) {
        let mockMatrixUtils = setupMockMatrix(hooks);
        setupLocalIndexing(hooks);

        test('a relative code ref resolves against the prefix-form card id and is stored in that form', async function (assert) {
          class Person extends CardDef {}
          class DriverCard extends CardDef {
            @field ref = contains(CodeRefField);
            static edit = class Edit extends Component<typeof this> {
              <template>
                <div data-test-ref><@fields.ref /></div>
              </template>
            };
          }
          await setupIntegrationTestRealm({
            mockMatrixUtils,
            contents: {
              'person.gts': { Person },
              'driver.gts': { DriverCard },
              'driver-1.json': {
                data: {
                  attributes: {},
                  meta: {
                    adoptsFrom: { module: './driver', name: 'DriverCard' },
                  },
                },
              },
            },
          });
          let virtualNetwork = getService('network').virtualNetwork;
          virtualNetwork.addRealmMapping('@test/cards/', testRealmURL);
          try {
            let store = getService('store');
            let driver = (await store.get(
              `${testRealmURL}driver-1`,
            )) as CardDef & {
              ref?: CodeRef;
            };
            assert.strictEqual(
              driver.id,
              '@test/cards/driver-1',
              'the card is identified in prefix form',
            );

            // Card renderers provide the card's id as the base a relative
            // module resolves against; `renderCard` renders the field alone.
            provideConsumeContext(CardURLContextName, driver.id);
            await renderCard(loader, driver, 'edit');
            await fillIn('[data-test-ref] input', './person/Person');
            await waitFor('[data-test-hasValidated]');
            assert
              .dom(
                '[data-test-ref] [data-test-boxel-input-validation-state="valid"]',
              )
              .exists('the relative code ref is valid');
            assert.deepEqual(
              driver.ref,
              { module: rri('@test/cards/person'), name: 'Person' },
              'the module is stored as an RRI in prefix form',
            );
          } finally {
            virtualNetwork.removeRealmMapping('@test/cards/');
          }
        });
      },
    );

    test('render base64 image card', async function (assert) {
      class DriverCard extends CardDef {
        @field image = contains(Base64ImageField);
      }

      let driver = new DriverCard();
      await renderCard(loader, driver, 'edit');
      assert
        .dom('[data-test-field="base64"] [data-test-base64-empty]')
        .exists('an empty image shows an empty state');
      triggerEvent('[data-test-base64-field] input[type="file"]', 'change', {
        files: [base64ToBlob(mango, 'image/png')],
      });
      await waitFor('[data-test-actual-img]');
      await fillIn('[data-test-field="altText"] input', 'picture of mango');
      assert
        .dom('[data-test-actual-img]')
        .hasAttribute('src', `data:image/png;base64,${mango}`);
      assert
        .dom('[data-test-actual-img]')
        .hasAttribute('alt', 'picture of mango');

      await click(
        '[data-test-image-size="size"] [data-test-pretui-select-trigger]',
      );
      let contain = Array.from(
        document.querySelectorAll<HTMLElement>(
          "[role='listbox'] [data-test-pretui-select-option]",
        ),
      ).find((option) => option.textContent?.trim() === 'Contain');
      assert.ok(contain, 'the size picker lists Contain');
      await click(contain!);
      assert.strictEqual(driver.image.size, 'contain', 'the size is stored');
      assert.dom('[data-test-height-warning]').exists('height warning exists');
      await fillIn('[data-test-field="height"] input', '200');
      assert
        .dom('[data-test-height-warning]')
        .doesNotExist('warning dismissed');
      assert
        .dom('[data-test-contain-cover-img]')
        .hasAttribute(
          'style',
          `background-image: url("data:image/png;base64,${mango}"); background-size: contain; height: 200px;`,
        );
      assert.dom('[data-test-contain-cover-img]').hasAttribute('role', 'img');
      assert
        .dom('[data-test-contain-cover-img]')
        .hasAttribute('aria-label', 'picture of mango');

      await percySnapshot(assert);

      await renderCard(loader, driver, 'isolated');
      assert
        .dom('[data-test-contain-cover-img]')
        .hasAttribute(
          'style',
          `background-image: url("data:image/png;base64,${mango}"); background-size: contain; height: 200px;`,
        );
      assert.dom('[data-test-contain-cover-img]').hasAttribute('role', 'img');
      assert
        .dom('[data-test-contain-cover-img]')
        .hasAttribute('aria-label', 'picture of mango');

      await renderCard(loader, driver, 'edit');
      await click('[data-test-base64-remove]');
      assert.notOk(driver.image.base64, 'removing the image clears it');
      assert
        .dom('[data-test-field="base64"] [data-test-base64-empty]')
        .exists('the empty state returns');
      assert.dom('[data-test-base64-remove]').doesNotExist();
      assert
        .dom('[data-test-base64-field] button')
        .isFocused('focus moves to the upload button');
    });

    test('render card typeDisplayName', async function (assert) {
      class DriverCard extends CardDef {
        static displayName = 'Driver';
      }
      let card = new DriverCard();

      await render(
        <template>
          <div data-test-type-display-name>{{cardTypeDisplayName card}}</div>
        </template>,
      );
      assert.dom('[data-test-type-display-name]').containsText(`Driver`);
    });

    test('can subscribe and unsubscribe to card instance contains field changes', async function (assert) {
      class Person extends CardDef {
        @field firstName = contains(StringField);
        @field favoriteColor = contains(StringField);
      }

      let mango = new Person({
        firstName: 'Mango',
        favoriteColor: 'brown',
      });

      let changeEvent:
        | { instance: BaseDef; fieldName: string; value: any }
        | undefined;
      let eventCount = 0;
      let subscriber = (instance: BaseDef, fieldName: string, value: any) => {
        eventCount++;
        changeEvent = {
          instance,
          fieldName,
          value,
        };
      };
      subscribeToChanges(mango, subscriber);

      try {
        mango.firstName = 'Van Gogh';
        assert.strictEqual(
          eventCount,
          1,
          'the change event was fired the correct amount of times',
        );
        assert.deepEqual(
          changeEvent?.instance,
          mango,
          'the instance was correctly specified in change event',
        );
        assert.strictEqual(
          changeEvent?.fieldName,
          'firstName',
          'the fieldName was correctly specified in change event',
        );
        assert.strictEqual(
          changeEvent?.value,
          'Van Gogh',
          'the field value was correctly specified in change event',
        );
      } finally {
        unsubscribeFromChanges(mango, subscriber);
      }

      mango.firstName = 'Paper';
      assert.strictEqual(
        eventCount,
        1,
        'the change event was fired the correct amount of times',
      );
      assert.strictEqual(
        changeEvent?.fieldName,
        'firstName',
        'the fieldName was correctly specified in change event',
      );
      assert.strictEqual(
        changeEvent?.value,
        'Van Gogh',
        'the field value was correctly specified in change event',
      );
    });

    test('can subscribe and unsubscribe to card instance containsMany field changes', async function (assert) {
      class Person extends CardDef {
        @field firstName = contains(StringField);
        @field favoriteColors = containsMany(StringField);
      }

      let mango = new Person({
        firstName: 'Mango',
        favoriteColors: ['brown'],
      });

      let changeEvent:
        | { instance: BaseDef; fieldName: string; value: any }
        | undefined;
      let eventCount = 0;
      let subscriber = (instance: BaseDef, fieldName: string, value: any) => {
        eventCount++;
        changeEvent = {
          instance,
          fieldName,
          value,
        };
      };
      subscribeToChanges(mango, subscriber);

      try {
        mango.favoriteColors.push('green');
        await flushLogs();
        assert.strictEqual(
          eventCount,
          1,
          'the change event was fired the correct amount of times',
        );
        assert.deepEqual(
          changeEvent?.instance,
          mango,
          'the instance was correctly specified in change event',
        );
        assert.strictEqual(
          changeEvent?.fieldName,
          'favoriteColors',
          'the fieldName was correctly specified in change event',
        );
        assert.deepEqual(
          changeEvent?.value,
          ['brown', 'green'],
          'the field value was correctly specified in change event',
        );
      } finally {
        unsubscribeFromChanges(mango, subscriber);
      }

      mango.favoriteColors.push('red');
      await flushLogs();
      assert.strictEqual(
        eventCount,
        1,
        'the change event was fired the correct amount of times',
      );
      assert.strictEqual(
        changeEvent?.fieldName,
        'favoriteColors',
        'the fieldName was correctly specified in change event',
      );
      assert.deepEqual(
        changeEvent?.value,
        ['brown', 'green'],
        'the field value was correctly specified in change event',
      );
    });

    test('can subscribe and unsubscribe to changes of field instance within a composite containsMany field', async function (assert) {
      class WorkExperience extends FieldDef {
        @field company = contains(StringField);
        @field startDate = contains(DateField);
        @field endDate = contains(DateField);
      }

      class Person extends CardDef {
        @field firstName = contains(StringField);
        @field workExperiences = containsMany(WorkExperience);
      }

      let mango = new Person({
        firstName: 'Mango',
        workExperiences: [],
      });

      let events: any[] = [];
      let subscriber = (instance: BaseDef, fieldName: string, value: any) => {
        events.push({
          instance,
          fieldName,
          value,
        });
      };
      subscribeToChanges(mango, subscriber);

      try {
        let firstWorkExperience = new WorkExperience();
        mango.workExperiences.push(firstWorkExperience);
        await flushLogs();
        assert.deepEqual(
          events,
          [
            {
              instance: mango,
              fieldName: 'workExperiences',
              value: [firstWorkExperience],
            },
          ],
          'the change event is correct',
        );
        events = [];

        firstWorkExperience.company = 'First Company';
        await flushLogs();
        assert.deepEqual(
          events,
          [
            {
              instance: firstWorkExperience,
              fieldName: 'company',
              value: 'First Company',
            },
            {
              instance: mango,
              fieldName: 'workExperiences.0.company',
              value: 'First Company',
            },
          ],
          'the change event is correct',
        );
        events = [];

        mango.workExperiences.pop();
        await flushLogs();
        assert.deepEqual(
          events,
          [
            {
              instance: mango,
              fieldName: 'workExperiences',
              value: [],
            },
          ],
          'the change event is correct',
        );
      } finally {
        unsubscribeFromChanges(mango, subscriber);
      }
    });

    test('can subscribe and unsubscribe to card instance linksTo field changes', async function (assert) {
      class Pet extends CardDef {
        @field firstName = contains(StringField);
      }

      class Person extends CardDef {
        @field firstName = contains(StringField);
        @field pet = linksTo(Pet);
      }
      tagTestModuleExports(`${testRealmURL}test-cards`, { Person, Pet });

      let mango = new Pet({
        firstName: 'Mango',
      });
      let vanGogh = new Pet({
        firstName: 'Van Gogh',
      });
      let paper = new Pet({
        firstName: 'Paper',
      });
      let hassan = new Person({
        firstName: 'Hassan',
        pet: mango,
      });
      await saveCard(mango, `${testRealmURL}Pet/mango`, loader);
      await saveCard(vanGogh, `${testRealmURL}Pet/vanGogh`, loader);
      await saveCard(paper, `${testRealmURL}Pet/paper`, loader);

      let changeEvent:
        | { instance: BaseDef; fieldName: string; value: any }
        | undefined;
      let eventCount = 0;
      let subscriber = (instance: BaseDef, fieldName: string, value: any) => {
        eventCount++;
        changeEvent = {
          instance,
          fieldName,
          value,
        };
      };
      subscribeToChanges(hassan, subscriber);

      try {
        hassan.pet = vanGogh;
        assert.strictEqual(
          eventCount,
          1,
          'the change event was fired the correct amount of times',
        );
        assert.deepEqual(
          changeEvent?.instance,
          hassan,
          'the instance was correctly specified in change event',
        );
        assert.strictEqual(
          changeEvent?.fieldName,
          'pet',
          'the fieldName was correctly specified in change event',
        );
        assert.strictEqual(
          changeEvent?.value,
          vanGogh,
          'the field value was correctly specified in change event',
        );
      } finally {
        unsubscribeFromChanges(hassan, subscriber);
      }

      hassan.pet = paper;
      assert.strictEqual(
        eventCount,
        1,
        'the change event was fired the correct amount of times',
      );
      assert.strictEqual(
        changeEvent?.fieldName,
        'pet',
        'the fieldName was correctly specified in change event',
      );
      assert.strictEqual(
        changeEvent?.value,
        vanGogh,
        'the field value was correctly specified in change event',
      );
    });

    test('can subscribe and unsubscribe to card instance linksToMany field changes', async function (assert) {
      class Pet extends CardDef {
        @field firstName = contains(StringField);
      }

      class Person extends CardDef {
        @field firstName = contains(StringField);
        @field pets = linksToMany(Pet);
      }
      tagTestModuleExports(`${testRealmURL}test-cards`, { Person, Pet });

      let mango = new Pet({
        firstName: 'Mango',
      });
      let vanGogh = new Pet({
        firstName: 'Van Gogh',
      });
      let paper = new Pet({
        firstName: 'Paper',
      });
      let hassan = new Person({
        firstName: 'Hassan',
        pets: [mango],
      });
      await saveCard(mango, `${testRealmURL}Pet/mango`, loader);
      await saveCard(vanGogh, `${testRealmURL}Pet/vanGogh`, loader);
      await saveCard(paper, `${testRealmURL}Pet/paper`, loader);

      let changeEvent:
        | { instance: BaseDef; fieldName: string; value: any }
        | undefined;
      let eventCount = 0;
      let subscriber = (instance: BaseDef, fieldName: string, value: any) => {
        eventCount++;
        changeEvent = {
          instance,
          fieldName,
          value,
        };
      };
      subscribeToChanges(hassan, subscriber);

      try {
        hassan.pets.push(vanGogh);
        await flushLogs();
        assert.strictEqual(
          eventCount,
          1,
          'the change event was fired the correct amount of times',
        );
        assert.deepEqual(
          changeEvent?.instance,
          hassan,
          'the instance was correctly specified in change event',
        );
        assert.strictEqual(
          changeEvent?.fieldName,
          'pets',
          'the fieldName was correctly specified in change event',
        );
        assert.deepEqual(
          (changeEvent?.value as Pet[]).map((p) => p.firstName),
          ['Mango', 'Van Gogh'],
          'the field value was correctly specified in change event',
        );
      } finally {
        unsubscribeFromChanges(hassan, subscriber);
      }

      hassan.pets.push(paper);
      await flushLogs();
      assert.strictEqual(
        eventCount,
        1,
        'the change event was fired the correct amount of times',
      );
      assert.strictEqual(
        changeEvent?.fieldName,
        'pets',
        'the fieldName was correctly specified in change event',
      );
      assert.deepEqual(
        (changeEvent?.value as Pet[]).map((p) => p.firstName),
        ['Mango', 'Van Gogh'],
        'the field value was correctly specified in change event',
      );
    });

    test('throws when assigning a value to a linksTo field with a primitive card', async function (assert) {
      class Person extends CardDef {
        @field firstName = contains(StringField);
        // @ts-expect-error Have to purposefully bypass type-checking in order to get into this runtime error state
        @field pet = linksTo(StringField);
      }
      tagTestModuleExports(`${testRealmURL}test-cards`, { Person });

      try {
        new Person({ firstName: 'Hassan', pet: 'Mango' });
        throw new Error('expected error was not thrown');
      } catch (err: any) {
        assert.ok(
          err.message.match(/linksTo field 'pet' contains a primitive card/),
          'cannot have a linkTo field that uses a primitive card',
        );
      }

      let hassan = new Person({ firstName: 'Hassan' });
      try {
        // @ts-expect-error Have to purposefully bypass type-checking in order to get into this runtime error state
        hassan.pet = 'Mango';
        throw new Error('expected error was not thrown');
      } catch (err: any) {
        assert.ok(
          err.message.match(/linksTo field 'pet' contains a primitive card/),
          'cannot have a linkTo field that uses a primitive card',
        );
      }
    });

    test('throws assigning linksTo field to a card that is not an instance of the field card', async function (assert) {
      class Pet extends CardDef {
        @field firstName = contains(StringField);
      }
      class NotAPet extends CardDef {
        @field firstName = contains(StringField);
      }
      class Person extends CardDef {
        @field firstName = contains(StringField);
        @field pet = linksTo(Pet);
      }
      tagTestModuleExports(`${testRealmURL}test-cards`, {
        Person,
        Pet,
        NotAPet,
      });

      let door = new NotAPet({ firstName: 'door' });
      try {
        new Person({ firstName: 'Hassan', pet: door });
        throw new Error('expected error was not thrown');
      } catch (err: any) {
        assert.ok(
          err.message.match(/it is not an instance of Pet/),
          'cannot assign a linksTo field to a value that is not instance of the field card',
        );
      }

      let hassan = new Person({ firstName: 'Hassan' });
      try {
        hassan.pet = door;
        throw new Error('expected error was not thrown');
      } catch (err: any) {
        assert.ok(
          err.message.match(/it is not an instance of Pet/),
          'cannot assign a linksTo field to a value that is not instance of the field card',
        );
      }
    });

    test('can render a linksTo field', async function (assert) {
      class Pet extends CardDef {
        @field firstName = contains(StringField);
        @field friend = linksTo(() => Pet);
        static fitted = class Fitted extends Component<typeof this> {
          <template>
            <div data-test-pet={{@model.firstName}}>
              <@fields.firstName />
              {{! template-lint-disable no-inline-styles }}
              <@fields.friend style='margin: 10px' />
            </div>
          </template>
        };
      }
      class Person extends CardDef {
        @field firstName = contains(StringField);
        @field pet = linksTo(Pet);
        static embedded = class Embedded extends Component<typeof this> {
          <template>
            <div data-test-person>
              <h1><@fields.firstName /></h1>
              {{! template-lint-disable no-inline-styles }}
              <@fields.pet style='margin: 10px' />
            </div>
          </template>
        };
      }
      shimTestModule(loader, `${testRealmURL}test-cards`, { Person, Pet });

      let vanGogh = new Pet({ firstName: 'Van Gogh' });
      let mango = new Pet({ firstName: 'Mango', friend: vanGogh });
      let hassan = new Person({ firstName: 'Hassan', pet: mango });
      await saveCard(vanGogh, `${testRealmURL}Pet/vanGogh`, loader);
      await saveCard(mango, `${testRealmURL}Pet/mango`, loader);
      await renderCard(loader, hassan, 'embedded');

      assert.dom('[data-test-person]').containsText('Hassan');
      assert.dom('[data-test-pet="Mango"]').containsText('Mango');
      assert.dom('[data-test-pet="Van Gogh"]').containsText('Van Gogh');
      assert
        .dom('[data-test-card-format="fitted"]')
        .hasStyle({ margin: '10px' });
    });

    test('render whole composite contains field', async function (assert) {
      class Person extends FieldDef {
        @field cardTitle = contains(StringField);
        @field firstName = contains(StringField);
        @field lastName = contains(StringField);
        @field number = contains(NumberField);
        static embedded = class Embedded extends Component<typeof this> {
          <template>
            <div data-test-embedded-person><@fields.cardTitle />
              <@fields.firstName />
              <@fields.lastName />
              <@fields.number /></div>
          </template>
        };
      }

      class Post extends CardDef {
        @field author = contains(Person);
        @field body = contains(StringField);
        static isolated = class Isolated extends Component<typeof this> {
          <template>
            <div data-test-title><@fields.cardTitle /></div>
            {{! template-lint-disable no-inline-styles }}
            <div data-test-author><@fields.author style='width: 120px' /></div>
            <div data-test-body><@fields.body /></div>
          </template>
        };
      }
      tagTestModuleExports(`${testRealmURL}test-cards`, { Post, Person });

      let helloWorld = new Post({
        cardTitle: 'This is My First Post',
        author: new Person({
          firstName: 'Arthur',
          lastName: 'Mephistophoclesiasticallious',
          cardTitle: 'Mr',
          number: 10,
        }),
        body: 'Lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. Ut enim ad minim veniam quis nostrud exercitation ullamco laboris nisi ut aliquip ex ea commodo consequat.',
      });
      await renderCard(loader, helloWorld, 'isolated');
      assert
        .dom(
          '[data-test-compound-field-format="embedded"] [data-test-embedded-person]',
        )
        .exists();
      assert
        .dom('[data-test-compound-field-format="embedded"]')
        .hasStyle({ width: '120px' });
      assert
        .dom('[data-test-embedded-person]')
        .containsText('Mr Arthur Mephistophoclesiasticallious 10');
    });

    test('render nested composite field', async function (assert) {
      class TestString extends FieldDef {
        static [primitive]: string;
        static embedded = class Embedded extends Component<typeof this> {
          <template>
            <em data-test='string'>{{@model}}</em>
          </template>
        };
      }

      class TestNumber extends FieldDef {
        static [primitive]: number;
        static embedded = class Embedded extends Component<typeof this> {
          <template>
            <strong data-test='number'>{{@model}}</strong>
          </template>
        };
      }

      class Person extends FieldDef {
        @field firstName = contains(TestString);
        @field number = contains(TestNumber);
      }

      class Post extends CardDef {
        @field cardTitle = contains(TestString);
        @field author = contains(Person);
        static isolated = class Isolated extends Component<typeof this> {
          <template>
            <div><@fields.author.firstName /><@fields.author.number /></div>
          </template>
        };
      }
      tagTestModuleExports(`${testRealmURL}test-cards`, {
        Post,
        Person,
        TestNumber,
        TestString,
      });

      let helloWorld = new Post({
        author: new Person({ firstName: 'Arthur', number: 10 }),
      });

      await renderCard(loader, helloWorld, 'isolated');
      assert.dom('[data-test="string"]').containsText('Arthur');
      assert.dom('[data-test="number"]').containsText('10');
    });

    test('render card-def instance with no additional fields', async function (assert) {
      class MeetingMinutes extends CardDef {}
      tagTestModuleExports(`${testRealmURL}test-cards`, { MeetingMinutes });

      const name = 'Minutes of Meeting - Project Alpha';
      const summary =
        'Concise documentation of the decisions, tasks, and discussions from the Project Alpha Meeting on January 15, 2024.';

      let instance = new MeetingMinutes({
        cardInfo: new CardInfoField({
          name,
          summary,
          cardThumbnailURL: null,
          notes:
            '## Meeting Notes\n\nDate: January 15, 2024<br>\nParticipants: John Doe, Jane Smith, Alice Johnson\n\n### Key Points Discussed\n<ul>\n<li>Project timeline was reviewed and adjusted for Q2</li>\n<li> Budget allocation confirmed</li>\n<li> Risk assessment introduced, with mitigation strategies \n   identified</li>\n</ul>\n\n### Actions Items\n<ol>\n<li> <strong>John Doe:</strong> Update project timeline by January 20</li>\n<li> <strong>Jane Smith:</strong> Finalize budget report by January 22</li>\n<li> <strong>Alice Johnson:</strong> Conduct a follow-up meeting with  \n    stakeholders by January 30</li>\n</ol>',
        }),
      });

      // isolated format
      await renderCard(loader, instance, 'isolated');
      assert.dom('[data-test-thumbnail-icon]').exists();
      assert.dom('[data-test-field="cardInfo-name"]').hasText(name);
      assert.dom('[data-test-field="cardInfo-summary"]').hasText(summary);
      assert
        .dom('[data-test-field="cardInfo-notes"]')
        .containsText('Meeting Notes');

      // edit format
      await renderCard(loader, instance, 'edit');
      assert.dom('[data-test-field="cardInfo-name"] input').hasValue(name);
      assert
        .dom('[data-test-field="cardInfo-summary"] input')
        .hasValue(summary);
      assert.dom('[data-test-thumbnail-icon]').exists();
      await click('[data-test-toggle-thumbnail-editor]');
      assert
        .dom('[data-test-field="cardInfo-thumbnailURL"] input')
        .hasValue('');
      assert.dom('[data-test-thumbnail-select-image]').exists();
      assert.dom('[data-test-links-to-editor="theme"]').exists();
      await click('[data-test-toggle-thumbnail-editor]');
      assert.dom('[data-test-field="cardInfo-thumbnailURL"]').doesNotExist();
      assert.dom('[data-test-links-to-editor="theme"]').doesNotExist();
      assert.dom('[data-test-field="cardInfo-notes"] textarea').exists();

      // default preview (on edit template)
      await click('[data-test-toggle-preview]');
      assert
        .dom('[data-test-edit-preview="cardType"]')
        .hasText('Card Type Card');
      assert.dom('[data-test-edit-preview="cardTitle"]').containsText(name);
      assert
        .dom('[data-test-edit-preview="cardDescription"]')
        .containsText(summary);
      assert
        .dom('[data-test-edit-preview="cardThumbnailURL"]')
        .hasText('Card Thumbnail URL None');
      assert
        .dom('[data-test-edit-preview="cardTheme"]')
        .hasText('Card Theme None');
      assert
        .dom('[data-test-edit-preview] input')
        .doesNotExist('preview fields are not editable');
      await click('[data-test-toggle-preview]');
      assert.dom('[data-test-edit-preview]').doesNotExist();
    });

    test('render card-def instance with cardInfo overrides', async function (assert) {
      class Team extends CardDef {}
      class Person extends CardDef {
        static displayName = 'Person';
        @field firstName = contains(StringField);
        @field lastName = contains(StringField);
        @field profilePic = contains(StringField);
        @field team = linksTo(Team);
        @field cardTitle = contains(StringField, {
          computeVia: function (this: Person) {
            return [this.firstName, this.lastName].filter(Boolean).join(' ');
          },
        });
        @field cardTheme: InstanceType<typeof Theme> | null = linksTo(
          () => Theme,
          {
            computeVia: function (this: Person) {
              return this.cardInfo.theme ?? this.team?.cardTheme;
            },
          },
        );
        @field cardThumbnailURL = contains(StringField, {
          computeVia: function (this: Person) {
            return this.profilePic;
          },
        });
      }
      let localTheme = new Theme({
        cardInfo: new CardInfoField({ name: 'Local Theme' }),
      });
      let linkedTheme = new Theme({
        cardInfo: new CardInfoField({ name: 'Volley Blue' }),
      });
      let team = new Team({
        cardInfo: new CardInfoField({
          theme: linkedTheme,
        }),
      });

      let instance = new Person({
        cardInfo: new CardInfoField({
          name: 'Johnny',
          summary: 'Volleyball player',
          cardThumbnailURL: 'http://pic/of/volleyball',
          theme: localTheme,
        }),
        firstName: 'John',
        lastName: 'Doe',
        profilePic: 'http://john/pic.jpg',
        team,
      });
      await renderCard(loader, instance, 'isolated');
      assert.dom('[data-test-thumbnail-icon]').doesNotExist();
      assert
        .dom('[data-test-field="cardInfo-thumbnailURL"]')
        .hasAttribute('style', `background-image: url(http://john/pic.jpg);`);
      assert.dom('[data-test-field="cardInfo-name"]').hasText('John Doe');
      assert
        .dom('[data-test-field="cardInfo-summary"]')
        .hasText('Volleyball player');

      await renderCard(loader, instance, 'edit');
      assert.dom('[data-test-field="cardInfo-name"] input').hasValue('Johnny');
      assert
        .dom('[data-test-field="cardInfo-summary"] input')
        .hasValue('Volleyball player');
      assert.dom('[data-test-thumbnail-icon]').doesNotExist();
      await click('[data-test-toggle-thumbnail-editor]');
      assert.dom('[data-test-thumbnail-placeholder]').doesNotExist();
      assert
        .dom('[data-test-field="cardInfo-thumbnailURL"] input')
        .hasValue('http://pic/of/volleyball');
      assert.dom('[data-test-links-to-editor="theme"]').exists();
      assert
        .dom('[data-test-field="cardInfo-theme"]')
        .containsText('Local Theme');
      assert.dom('[data-test-field="cardInfo-notes"] textarea').exists();
      assert.dom('[data-test-field="firstName"] input').hasValue('John');
      assert
        .dom('[data-test-field="profilePic"] input')
        .hasValue('http://john/pic.jpg');

      // default preview (on edit template)
      await click('[data-test-toggle-preview]');
      assert.dom('[data-test-edit-preview="cardType"]').containsText('Person');
      assert
        .dom('[data-test-edit-preview="cardTitle"]')
        .containsText('John Doe');
      assert
        .dom('[data-test-edit-preview="cardDescription"]')
        .containsText('Volleyball player');
      assert
        .dom('[data-test-edit-preview="cardThumbnailURL"]')
        .containsText('http://john/pic.jpg');
      assert
        .dom('[data-test-edit-preview="cardTheme"]')
        .containsText('Local Theme');

      await percySnapshot(assert);
    });

    test('render card-def instance with cardInfo overrides variation', async function (assert) {
      class Collection extends CardDef {}
      class Book extends CardDef {
        static displayName = 'Book';
        @field bookTitle = contains(StringField);
        @field blurb = contains(StringField);
        @field bookCoverImage = contains(StringField);
        @field collection = linksTo(Collection);
        @field cardTitle = contains(StringField, {
          computeVia: function (this: Book) {
            return this.bookTitle ?? this.cardInfo.name ?? 'Untitled Book';
          },
        });
        @field cardDescription = contains(StringField, {
          computeVia: function (this: Book) {
            return this.blurb ?? this.cardInfo.summary;
          },
        });
        @field cardThumbnailURL = contains(StringField, {
          computeVia: function (this: Book) {
            return this.bookCoverImage;
          },
        });
        @field cardTheme = linksTo(() => Theme, {
          computeVia: function (this: Book) {
            return this.cardInfo.theme ?? this.collection?.cardTheme;
          },
        });
      }
      let linkedTheme = new Theme({
        cardInfo: new CardInfoField({ name: 'Night Library' }),
      });
      let collection = new Collection({
        cardInfo: new CardInfoField({
          theme: linkedTheme,
        }),
      });

      let instance = new Book({
        cardInfo: new CardInfoField({
          summary: 'The latest novel from John Doe',
        }),
        bookTitle: 'Insomniac',
        blurb: 'This book will keep you up at night',
        bookCoverImage: 'http://book/pic.jpg',
        collection,
      });
      await renderCard(loader, instance, 'isolated');
      assert.dom('[data-test-thumbnail-icon]').doesNotExist();
      assert
        .dom('[data-test-field="cardInfo-thumbnailURL"]')
        .hasAttribute('style', `background-image: url(http://book/pic.jpg);`);
      assert.dom('[data-test-field="cardInfo-name"]').hasText('Insomniac');
      assert
        .dom('[data-test-field="cardInfo-summary"]')
        .hasText('This book will keep you up at night');

      await renderCard(loader, instance, 'edit');
      assert.dom('[data-test-field="cardInfo-name"] input').hasNoValue();
      assert
        .dom('[data-test-field="cardInfo-summary"] input')
        .hasValue('The latest novel from John Doe');
      assert.dom('[data-test-thumbnail-icon]').doesNotExist();
      await click('[data-test-toggle-thumbnail-editor]');
      assert
        .dom('[data-test-thumbnail-placeholder]')
        .hasText('http://book/pic.jpg');
      assert.dom('[data-test-thumbnail-input] input').hasNoValue();
      assert
        .dom('[data-test-field="cardInfo-theme"]')
        .doesNotContainText('Night Library');
      await click('[data-test-toggle-thumbnail-editor]');
      assert
        .dom('[data-test-field="bookCoverImage"] input')
        .hasValue('http://book/pic.jpg');

      // default preview (on edit template)
      await click('[data-test-toggle-preview]');
      assert.dom('[data-test-edit-preview="cardType"]').containsText('Book');
      assert
        .dom('[data-test-edit-preview="cardTitle"]')
        .containsText('Insomniac');
      assert
        .dom('[data-test-edit-preview="cardDescription"]')
        .containsText('This book will keep you up at night');
      assert
        .dom('[data-test-edit-preview="cardThumbnailURL"]')
        .containsText('http://book/pic.jpg');
      assert
        .dom('[data-test-edit-preview="cardTheme"]')
        .containsText('Night Library');
    });

    test('render card-def instance with cardInfo overrides (not computed)', async function (assert) {
      class Shelf extends CardDef {}
      class Book extends CardDef {
        static displayName = 'Book';
        @field cardTitle = contains(StringField);
        @field cardDescription = contains(StringField);
        @field cardThumbnailURL = contains(StringField);
        @field shelf = linksTo(Shelf);
        @field cardTheme = linksTo(() => Theme);
      }

      let localTheme1 = new Theme({
        cardInfo: new CardInfoField({ name: 'Local Theme 1' }),
      });
      let localTheme2 = new Theme({
        cardInfo: new CardInfoField({ name: 'Local Theme 2' }),
      });
      let linkedTheme = new Theme({
        cardInfo: new CardInfoField({ name: 'Sleepless Pages' }),
      });
      let shelf = new Shelf({
        cardInfo: new CardInfoField({
          theme: linkedTheme,
        }),
      });
      let insomniac = new Book({
        cardTitle: 'Insomniac',
        cardDescription: 'This book will keep you up at night',
        cardThumbnailURL: 'http://book/pic.jpg',
        cardInfo: new CardInfoField({
          summary: 'The latest novel from John Doe',
          theme: localTheme1,
        }),
        shelf,
        cardTheme: localTheme2,
      });
      await renderCard(loader, insomniac, 'isolated');
      assert.dom('[data-test-field="cardInfo-name"]').hasText('Insomniac');
      assert
        .dom('[data-test-field="cardInfo-summary"]')
        .hasText('This book will keep you up at night');
      assert
        .dom('[data-test-field="cardInfo-thumbnailURL"]')
        .hasAttribute('style', 'background-image: url(http://book/pic.jpg);');

      assert
        .dom('[data-test-field="cardTitle"]')
        .hasText('Card Title Insomniac');
      assert
        .dom('[data-test-field="cardDescription"]')
        .hasText('Card Description This book will keep you up at night');
      assert
        .dom('[data-test-field="cardThumbnailURL"]')
        .hasText('Card Thumbnail URL http://book/pic.jpg');
      assert.dom('[data-test-field="cardTheme"]').containsText('Local Theme 2');

      await renderCard(loader, insomniac, 'edit');
      assert.dom('[data-test-field="cardInfo-name"] input').hasNoValue();
      assert
        .dom('[data-test-field="cardInfo-summary"] input')
        .hasValue('The latest novel from John Doe');
      await click('[data-test-toggle-thumbnail-editor]');
      assert
        .dom('[data-test-thumbnail-placeholder]')
        .hasText('http://book/pic.jpg');
      assert.dom('[data-test-thumbnail-input] input').hasNoValue();
      assert
        .dom('[data-test-field="cardInfo-theme"]')
        .containsText('Local Theme 1');
      await click('[data-test-toggle-thumbnail-editor]');
      assert.dom('[data-test-field="cardTitle"] input').hasValue('Insomniac');
      assert
        .dom('[data-test-field="cardDescription"] input')
        .hasValue('This book will keep you up at night');
      assert
        .dom('[data-test-field="cardThumbnailURL"] input')
        .hasValue('http://book/pic.jpg');

      // default preview (on edit template)
      await click('[data-test-toggle-preview]');
      assert.dom('[data-test-edit-preview="cardType"]').containsText('Book');
      assert
        .dom('[data-test-edit-preview="cardTitle"]')
        .containsText('Insomniac');
      assert
        .dom('[data-test-edit-preview="cardDescription"]')
        .containsText('This book will keep you up at night');
      assert
        .dom('[data-test-edit-preview="cardThumbnailURL"]')
        .containsText('http://book/pic.jpg');
      assert
        .dom('[data-test-edit-preview="cardTheme"]')
        .containsText('Local Theme 2');
    });

    test('render card-def instance with cardInfo overrides (complex)', async function (assert) {
      class TravelProfile extends CardDef {}
      class FlightBooking extends CardDef {
        static displayName = 'Flight Booking';
        static icon = Plane;
        @field origin = contains(StringField);
        @field destination = contains(StringField);
        @field date = contains(DateTimeField);
        @field flightNumber = contains(StringField);
        @field travelProfile = linksTo(TravelProfile);

        @field cardTitle = contains(StringField, {
          computeVia: function (this: FlightBooking) {
            let route;
            let date;
            let flightNo;
            if (this.origin && this.destination) {
              route = `${this.origin} to ${this.destination}`;
            }
            if (this.date) {
              date = `(${dayjsFormat(this.date, 'MM/DD/YY')})`;
            }
            if (this.flightNumber) {
              flightNo = `Flt. ${this.flightNumber}`;
            }
            return [route, date, flightNo].filter(Boolean).join(' ');
          },
        });

        @field cardDescription = contains(StringField, {
          computeVia: function (this: FlightBooking) {
            return [this.cardInfo.name, this.cardInfo.summary]
              .filter(Boolean)
              .join(' - ');
          },
        });
        @field cardTheme: InstanceType<typeof Theme> | null = linksTo(
          () => Theme,
          {
            computeVia: function (this: FlightBooking) {
              return this.cardInfo.theme ?? this.travelProfile?.cardTheme;
            },
          },
        );
      }

      let linkedTheme = new Theme({
        cardInfo: new CardInfoField({ name: 'Holiday Departure' }),
      });
      let travelProfile = new TravelProfile({
        cardInfo: new CardInfoField({
          theme: linkedTheme,
        }),
      });
      let instance = new FlightBooking({
        date: new Date('2025-12-25T21:06:00.000Z'),
        origin: 'JFK',
        cardInfo: new CardInfoField({
          notes: null,
          name: 'Smith Wedding Flight',
          summary: 'John, Jane + kids to LA for holiday wedding',
          cardThumbnailURL: null,
        }),
        destination: 'LAX',
        flightNumber: '101',
        travelProfile,
      });
      await renderCard(loader, instance, 'isolated');
      assert
        .dom('[data-test-field="cardInfo-name"]')
        .hasText('JFK to LAX (12/25/25) Flt. 101');
      assert
        .dom('[data-test-field="cardInfo-summary"]')
        .hasText(
          'Smith Wedding Flight - John, Jane + kids to LA for holiday wedding',
        );
      assert.dom('[data-test-thumbnail-icon]').hasClass('lucide-plane');
      assert
        .dom('[data-test-field="flightNumber"]')
        .hasText('Flight Number 101');

      await renderCard(loader, instance, 'edit');
      assert
        .dom('[data-test-field="cardInfo-name"] input')
        .hasValue('Smith Wedding Flight');
      assert
        .dom('[data-test-field="cardInfo-summary"] input')
        .hasValue('John, Jane + kids to LA for holiday wedding');
      assert.dom('[data-test-thumbnail-icon]').hasClass('lucide-plane');
      await click('[data-test-toggle-thumbnail-editor]');
      assert
        .dom('[data-test-field="cardInfo-thumbnailURL"] input')
        .hasNoValue();
      assert
        .dom('[data-test-field="cardInfo-theme"] [data-test-add-new="theme"]')
        .exists();
      await click('[data-test-toggle-thumbnail-editor]');

      assert.dom('[data-test-field="destination"] input').hasValue('LAX');

      // default preview (in edit mode)
      await click('[data-test-toggle-preview]');
      assert
        .dom('[data-test-edit-preview="cardType"]')
        .containsText('Flight Booking');
      assert
        .dom('[data-test-edit-preview="cardTitle"]')
        .containsText('Title JFK to LAX (12/25/25) Flt. 101');
      assert
        .dom('[data-test-edit-preview="cardDescription"]')
        .containsText(
          'Smith Wedding Flight - John, Jane + kids to LA for holiday wedding',
        );
      assert
        .dom('[data-test-edit-preview="cardTheme"]')
        .containsText('Holiday Departure');
    });

    test('render default isolated template', async function (assert) {
      let firstName = await testString('first-name');
      class Person extends FieldDef {
        @field firstName = contains(firstName);

        static embedded = class Embedded extends Component<typeof this> {
          <template>
            <span><@fields.firstName /></span>
          </template>
        };
      }

      let title = await testString('title');
      class Post extends CardDef {
        @field cardTitle = contains(title);
        @field author = contains(Person);
      }
      tagTestModuleExports(`${testRealmURL}test-cards`, { Post, Person });

      let helloWorld = new Post({
        cardTitle: 'First Post',
        author: new Person({ firstName: 'Arthur' }),
      });
      await renderCard(loader, helloWorld, 'isolated');
      assert.dom('[data-test="first-name"]').containsText('Arthur');
      assert.dom('[data-test-field="cardTitle"]').containsText('First Post');
      assert.dom('[data-test-thumbnail-icon]').exists();
      assert.dom('[data-test-field="cardInfo-notes"]').hasText('Notes');
    });

    test('render default atom view template', async function (assert) {
      class Person extends FieldDef {
        static displayName = 'Person';
        @field firstName = contains(StringField);
        @field lastName = contains(StringField);
        @field age = contains(NumberField);
        @field cardTitle = contains(StringField, {
          computeVia: function (this: Person) {
            return `${this.firstName} ${this.lastName}`;
          },
        });
      }
      tagTestModuleExports(`${testRealmURL}test-cards`, { Person });
      let person = new Person({
        firstName: 'Arthur',
        lastName: 'M',
        age: 10,
      });

      await renderCard(loader, person, 'atom');
      assert.dom('[data-test-compound-field-component]').hasText('Arthur M');
      assert
        .dom('[data-test-compound-field-component]')
        .doesNotContainText('10');
      assert.dom('[data-test-compound-field-format="atom"]').exists();

      person.firstName = '';
      person.lastName = '';
      await renderCard(loader, person, 'atom');
      assert.dom('[data-test-compound-field-component]').hasNoText();
    });

    test('render user-provided atom view template', async function (assert) {
      class Person extends FieldDef {
        @field firstName = contains(StringField);
        @field age = contains(NumberField);
        @field cardTitle = contains(StringField, {
          computeVia: function (this: Person) {
            return this.firstName;
          },
        });
        static atom = class Atom extends Component<typeof this> {
          <template>
            <div class='name' data-test-template>
              <@fields.firstName />
              <@fields.age />
            </div>
            <style scoped>
              .name {
                color: red;
                font-weight: bold;
              }
            </style>
          </template>
        };
      }
      tagTestModuleExports(`${testRealmURL}test-cards`, { Person });
      let helloWorld = new Person({ firstName: 'Arthur', age: 10 });

      await renderCard(loader, helloWorld, 'atom');
      assert
        .dom('[data-test-compound-field-format="atom"] [data-test-template]')
        .hasText('Arthur 10');
      assert.dom('[data-test-template]').hasClass('name');
    });

    test('render a containsMany primitive field', async function (assert) {
      class Person extends CardDef {
        @field firstName = contains(StringField);
        @field languagesSpoken = containsMany(StringField);
        static isolated = class Isolated extends Component<typeof this> {
          <template>
            <@fields.firstName /> speaks <@fields.languagesSpoken />
          </template>
        };
      }

      let mango = new Person({
        firstName: 'Mango',
        languagesSpoken: ['english', 'japanese'],
      });

      let root = await renderCard(loader, mango, 'isolated');
      assert.strictEqual(
        cleanWhiteSpace(root.textContent!),
        'Mango speaks english japanese',
      );
    });

    test('supports an empty containsMany primitive field', async function (assert) {
      class Person extends CardDef {
        @field firstName = contains(StringField);
        @field languagesSpoken = containsMany(StringField);
        static isolated = class Isolated extends Component<typeof this> {
          <template>
            <@fields.firstName /> speaks <@fields.languagesSpoken />
          </template>
        };
      }
      let mango = new Person({ firstName: 'Mango' });
      assert.deepEqual(
        mango.languagesSpoken,
        [],
        'empty containsMany field is initialized to an empty array',
      );
    });

    test('can render empty linksTo and linksToMany fields in default atom format', async function (assert) {
      class Pet extends CardDef {
        @field firstName = contains(StringField);
        @field cardTitle = contains(StringField, {
          computeVia: function (this: Pet) {
            return this.firstName;
          },
        });
      }
      class Person extends CardDef {
        @field firstName = contains(StringField);
        @field pet = linksTo(Pet);
        @field pets = linksToMany(Pet);
        static isolated = class Isolated extends Component<typeof this> {
          <template>
            <h3 data-test-person><@fields.firstName /></h3>
            <div data-test-pet>
              Pet:
              <@fields.pet @format='atom' />
            </div>
            <div data-test-pets>
              Pets:
              <@fields.pets @format='atom' />
            </div>
          </template>
        };
      }
      let hassan = new Person({ firstName: 'Hassan' });
      await renderCard(loader, hassan, 'isolated');

      assert.dom('[data-test-person]').hasText('Hassan');
      assert.dom('[data-test-pet]').hasText('Pet:');
      assert.dom('[data-test-pet] span').hasClass('empty-field');
      assert.dom('[data-test-pets]').hasText('Pets:');
      assert
        .dom(
          '[data-test-pets] > [data-test-plural-view="linksToMany"][data-test-plural-view-format="atom"]',
        )
        .hasClass('empty');
    });

    test('render a containsMany composite field', async function (this: RenderingTestContext, assert) {
      class Person extends FieldDef {
        @field firstName = contains(StringField);
        @field lastName = contains(StringField);
        static embedded = class Embedded extends Component<typeof this> {
          <template>
            {{! template-lint-disable no-inline-styles }}
            <div
              data-test-person-firstName
              style='height: 12px'
            ><@fields.firstName /></div>
            <div
              data-test-person-lastName
              style='height: 20px'
            ><@fields.lastName /></div>
          </template>
        };
      }

      class Family extends CardDef {
        @field people = containsMany(Person);
        static isolated = class Isolated extends Component<typeof this> {
          <template>
            <div><@fields.people /></div>
          </template>
        };
      }
      tagTestModuleExports(`${testRealmURL}test-cards`, { Family, Person });

      let abdelRahmans = new Family({
        people: [
          new Person({ firstName: 'Mango', lastName: 'Abdel-Rahman' }),
          new Person({ firstName: 'Van Gogh', lastName: 'Abdel-Rahman' }),
          new Person({ firstName: 'Hassan', lastName: 'Abdel-Rahman' }),
          new Person({ firstName: 'Mariko', lastName: 'Abdel-Rahman' }),
          new Person({ firstName: 'Yume', lastName: 'Abdel-Rahman' }),
          new Person({ firstName: 'Sakura', lastName: 'Abdel-Rahman' }),
        ],
      });

      await renderCard(loader, abdelRahmans, 'isolated');
      assert.deepEqual(
        [...this.element.querySelectorAll('[data-test-person-firstName]')].map(
          (element) => element.textContent?.trim(),
        ),
        ['Mango', 'Van Gogh', 'Hassan', 'Mariko', 'Yume', 'Sakura'],
      );
      assert
        .dom('[data-test-compound-field-format="embedded"]')
        .exists({ count: 6 });
      assert
        .dom('[data-test-plural-view-item="1"]')
        .hasStyle({ height: '32px' });
    });

    test('renders containsMany composite field without chrome when displayContainer is false', async function (this: RenderingTestContext, assert) {
      class Person extends FieldDef {
        @field firstName = contains(StringField);
        @field lastName = contains(StringField);
        static embedded = class Embedded extends Component<typeof this> {
          <template>
            <span data-test-person-firstName><@fields.firstName /></span>
            <span data-test-person-lastName><@fields.lastName /></span>
          </template>
        };
      }

      class Family extends CardDef {
        @field people = containsMany(Person);
        static isolated = class Isolated extends Component<typeof this> {
          <template>
            <div data-test-family>
              <@fields.people @displayContainer={{false}} />
            </div>
          </template>
        };
      }
      tagTestModuleExports(`${testRealmURL}test-cards`, { Family, Person });

      let abdelRahmans = new Family({
        people: [
          new Person({ firstName: 'Mango', lastName: 'Abdel-Rahman' }),
          new Person({ firstName: 'Van Gogh', lastName: 'Abdel-Rahman' }),
        ],
      });

      await renderCard(loader, abdelRahmans, 'isolated');

      assert
        .dom('.plural-field')
        .doesNotExist('containsMany wrapper div is not rendered');
      assert
        .dom('.containsMany-item')
        .doesNotExist('per-item wrapper divs are not rendered');
      assert
        .dom('[data-test-compound-field-component]')
        .doesNotExist('compound field wrapper is not rendered');
      assert
        .dom('[data-test-person-firstName]')
        .exists({ count: 2 }, 'items are rendered');
      assert.deepEqual(
        [...this.element.querySelectorAll('[data-test-person-firstName]')].map(
          (el) => el.textContent?.trim(),
        ),
        ['Mango', 'Van Gogh'],
        'item content is rendered in order',
      );
    });

    test('renders compound field without chrome when displayContainer is false', async function (assert) {
      class Name extends FieldDef {
        @field firstName = contains(StringField);
        @field lastName = contains(StringField);
        static embedded = class Embedded extends Component<typeof this> {
          <template>
            <span data-test-name>
              <@fields.firstName />
              <@fields.lastName />
            </span>
          </template>
        };
      }

      class Person extends CardDef {
        @field name = contains(Name);
        static isolated = class Isolated extends Component<typeof this> {
          <template>
            <div data-test-person>
              <@fields.name @displayContainer={{false}} />
            </div>
          </template>
        };
      }
      tagTestModuleExports(`${testRealmURL}test-cards`, { Person, Name });

      let person = new Person({
        name: new Name({ firstName: 'Arthur', lastName: 'Dent' }),
      });

      await renderCard(loader, person, 'isolated');

      assert
        .dom('[data-test-compound-field-component]')
        .doesNotExist('compound field wrapper div is not rendered');
      assert
        .dom('[data-test-name]')
        .exists('field content is still rendered')
        .containsText('Arthur Dent');
    });

    test('atom field without a container inherits the color of the surface it sits on', async function (assert) {
      class Pet extends CardDef {
        @field name = contains(StringField);
        @field cardTitle = contains(StringField, {
          computeVia: function (this: Pet) {
            return this.name;
          },
        });
      }
      class Person extends CardDef {
        @field pet = linksTo(Pet);
        @field favoritePet = linksTo(Pet);
        static isolated = class Isolated extends Component<typeof this> {
          <template>
            {{! template-lint-disable no-inline-styles }}
            <div class='dark-container' data-test-surface>
              <@fields.pet @format='atom' @displayContainer={{false}} />
              <@fields.favoritePet @format='atom' />
            </div>
            <style scoped>
              .dark-container {
                background-color: rgb(0, 0, 0);
                color: rgb(255, 255, 255);
              }
            </style>
          </template>
        };
      }
      tagTestModuleExports(`${testRealmURL}test-cards`, { Pet, Person });

      let mango = new Pet({ name: 'Mango' });
      await saveCard(mango, `${testRealmURL}Pet/mango`, loader);
      let hassan = new Person({ pet: mango, favoritePet: mango });

      await renderCard(loader, hassan, 'isolated');

      assert
        .dom('[data-test-surface] .display-container-false')
        .containsText('Mango')
        .hasStyle(
          { color: 'rgb(255, 255, 255)' },
          'the container-less atom takes the surface color',
        );
      assert
        .dom('[data-test-surface] .display-container-true')
        .containsText('Mango')
        .doesNotHaveStyle(
          { color: 'rgb(255, 255, 255)' },
          'the contained atom keeps the container foreground color',
        );
    });

    test('card container corner follows the theme radius', async function (assert) {
      class Pet extends CardDef {
        @field name = contains(StringField);
        @field cardTitle = contains(StringField, {
          computeVia: function (this: Pet) {
            return this.name;
          },
        });
      }
      class Person extends CardDef {
        @field pet = linksTo(Pet);
        @field otherPet = linksTo(Pet);
        static isolated = class Isolated extends Component<typeof this> {
          <template>
            <@fields.pet @format='embedded' />
            <@fields.otherPet @format='embedded' />
          </template>
        };
      }
      tagTestModuleExports(`${testRealmURL}test-cards`, { Pet, Person });

      let squareTheme = new Theme({
        cardInfo: new CardInfoField({ name: 'Square' }),
        cssVariables: ':root { --radius: 0px; }',
      });
      await saveCard(squareTheme, `${testRealmURL}Theme/square`, loader);
      let mango = new Pet({
        name: 'Mango',
        cardInfo: new CardInfoField({ theme: squareTheme }),
      });
      await saveCard(mango, `${testRealmURL}Pet/mango`, loader);
      let vanGogh = new Pet({ name: 'Van Gogh' });
      await saveCard(vanGogh, `${testRealmURL}Pet/vangogh`, loader);
      let hassan = new Person({ pet: mango, otherPet: vanGogh });

      await renderCard(loader, hassan, 'isolated');

      assert
        .dom(`[data-test-card="${testRealmURL}Pet/mango"]`)
        .hasStyle(
          { borderRadius: '0px' },
          'a themed card takes its corner from the theme --radius',
        );
      assert
        .dom(`[data-test-card="${testRealmURL}Pet/vangogh"]`)
        .hasStyle(
          { borderRadius: '10px' },
          'an unthemed card keeps the default corner',
        );
    });

    test('can #each over a containsMany primitive @fields', async function (assert) {
      class Person extends CardDef {
        @field firstName = contains(StringField);
        @field languagesSpoken = containsMany(StringField);
        static isolated = class Isolated extends Component<typeof this> {
          <template>
            <@fields.firstName />
            speaks
            {{#each @fields.languagesSpoken as |Language|}}
              <Language />
            {{/each}}
          </template>
        };
      }

      let mango = new Person({
        firstName: 'Mango',
        languagesSpoken: ['english', 'japanese'],
      });

      let root = await renderCard(loader, mango, 'isolated');
      assert.strictEqual(
        cleanWhiteSpace(root.textContent!),
        'Mango speaks english japanese',
      );
    });

    test('can #each over a containsMany composite @fields', async function (this: RenderingTestContext, assert) {
      class Person extends FieldDef {
        @field firstName = contains(StringField);
        static embedded = class Embedded extends Component<typeof this> {
          <template>
            <div data-test-person-firstName><@fields.firstName /></div>
          </template>
        };
      }

      class Family extends CardDef {
        @field people = containsMany(Person);
        static isolated = class Isolated extends Component<typeof this> {
          <template>
            <div>
              {{#each @fields.people as |Person|}}
                <Person />
              {{/each}}
            </div>
          </template>
        };
      }
      tagTestModuleExports(`${testRealmURL}test-cards`, { Family, Person });

      let abdelRahmans = new Family({
        people: [
          new Person({ firstName: 'Mango' }),
          new Person({ firstName: 'Van Gogh' }),
          new Person({ firstName: 'Hassan' }),
          new Person({ firstName: 'Mariko' }),
          new Person({ firstName: 'Yume' }),
          new Person({ firstName: 'Sakura' }),
        ],
      });

      await renderCard(loader, abdelRahmans, 'isolated');
      assert.deepEqual(
        [...this.element.querySelectorAll('[data-test-person-firstName]')].map(
          (element) => element.textContent?.trim(),
        ),
        ['Mango', 'Van Gogh', 'Hassan', 'Mariko', 'Yume', 'Sakura'],
      );
    });

    test('can render a linksToMany field', async function (this: RenderingTestContext, assert) {
      class Person extends CardDef {
        @field firstName = contains(StringField);
        static fitted = class Fitted extends Component<typeof this> {
          <template>
            <div data-test-person-firstName><@fields.firstName /></div>
          </template>
        };
      }

      class Family extends CardDef {
        @field people = linksToMany(Person);
        static isolated = class Isolated extends Component<typeof this> {
          <template>
            <div>
              {{! template-lint-disable no-inline-styles }}
              <@fields.people style='margin: 5px' />
            </div>
          </template>
        };
      }
      tagTestModuleExports(`${testRealmURL}test-cards`, { Family, Person });
      let mango = new Person({
        firstName: 'Mango',
      });
      let vanGogh = new Person({
        firstName: 'Van Gogh',
      });
      await saveCard(mango, `${testRealmURL}Pet/mango`, loader);
      await saveCard(vanGogh, `${testRealmURL}Pet/vanGogh`, loader);
      let abdelRahmanDogs = new Family({
        people: [mango, vanGogh],
      });
      await renderCard(loader, abdelRahmanDogs, 'isolated');
      assert.deepEqual(
        [...this.element.querySelectorAll('[data-test-person-firstName]')].map(
          (element) => element.textContent?.trim(),
        ),
        ['Mango', 'Van Gogh'],
      );
      assert
        .dom('[data-test-plural-view="linksToMany"]')
        .hasStyle({ margin: '5px' });
      assert
        .dom('.linksToMany-itemContainer [data-test-card-format="fitted"]')
        .exists({ count: 2 });
      assert
        .dom('.linksToMany-itemContainer:nth-child(2)')
        .hasStyle({ marginTop: '16px' });
    });

    test('can #each over a linksToMany @fields', async function (this: RenderingTestContext, assert) {
      class Person extends CardDef {
        @field firstName = contains(StringField);
        static fitted = class Fitted extends Component<typeof this> {
          <template>
            <div data-test-person-firstName><@fields.firstName /></div>
          </template>
        };
      }

      class Family extends CardDef {
        @field people = linksToMany(Person);
        static isolated = class Isolated extends Component<typeof this> {
          <template>
            <div>
              {{#each @fields.people as |Person|}}
                {{! template-lint-disable no-inline-styles }}
                <Person style='margin: 10px' />
              {{/each}}
            </div>
          </template>
        };
      }
      tagTestModuleExports(`${testRealmURL}test-cards`, { Family, Person });
      let mango = new Person({
        firstName: 'Mango',
      });
      let vanGogh = new Person({
        firstName: 'Van Gogh',
      });
      await saveCard(mango, `${testRealmURL}Pet/mango`, loader);
      await saveCard(vanGogh, `${testRealmURL}Pet/vanGogh`, loader);
      let abdelRahmanDogs = new Family({
        people: [mango, vanGogh],
      });
      await renderCard(loader, abdelRahmanDogs, 'isolated');
      assert.deepEqual(
        [...this.element.querySelectorAll('[data-test-person-firstName]')].map(
          (element) => element.textContent?.trim(),
        ),
        ['Mango', 'Van Gogh'],
      );
      assert.dom('[data-test-card-format="fitted"]').exists({ count: 2 });
      assert
        .dom('[data-test-card-format="fitted"]')
        .hasStyle({ margin: '10px' });
    });

    // note that polymorphic "contains" field rendering is inherently tested via the spec tests
    test('renders a card with a polymorphic "containsMany" field', async function (assert) {
      class Person extends FieldDef {
        @field firstName = contains(StringField);
      }

      class Employee extends Person {
        @field department = contains(StringField);
        static embedded = class Embedded extends Component<typeof this> {
          <template>
            <div data-test-employee-firstName><@fields.firstName /></div>
            <div data-test-employee-department><@fields.department /></div>
          </template>
        };
      }

      class Customer extends Person {
        @field billAmount = contains(NumberField);
        static embedded = class Embedded extends Component<typeof this> {
          <template>
            <div data-test-customer-firstName><@fields.firstName /></div>
            <div data-test-customer-billAmount><@fields.billAmount /></div>
          </template>
        };
      }

      class Group extends CardDef {
        @field people = containsMany(Person);
        static isolated = class Isolated extends Component<typeof this> {
          <template>
            <div><@fields.people /></div>
          </template>
        };
      }

      tagTestModuleExports(`${testRealmURL}test-cards`, {
        Person,
        Employee,
        Customer,
        Group,
      });

      let group = new Group({
        people: [
          new Employee({
            firstName: 'Mango',
            department: 'begging',
          }),
          new Customer({
            firstName: 'Van Gogh',
            billAmount: 100,
          }),
        ],
      });
      await renderCard(loader, group, 'isolated');
      assert.dom('[data-test-employee-firstName]').containsText('Mango');
      assert.dom('[data-test-employee-department]').containsText('begging');
      assert.dom('[data-test-customer-firstName]').containsText('Van Gogh');
      assert.dom('[data-test-customer-billAmount]').containsText('100');
    });

    test('re-renders a card with polymorphic primitive contains field', async function (assert) {
      class SpecialStringAEmbedded extends Component<typeof SpecialStringA> {
        <template>
          <span data-test-polymorphic='special-string-a'>{{@model}}</span>
        </template>
      }
      class SpecialStringA extends StringField {
        static displayName = 'SpecialStringA';
        static embedded = SpecialStringAEmbedded;
      }
      class SpecialStringBEmbedded extends Component<typeof SpecialStringB> {
        <template>
          <span data-test-polymorphic='special-string-b'>{{@model}}</span>
        </template>
      }
      class SpecialStringB extends StringField {
        static displayName = 'SpecialStringB';
        static embedded = SpecialStringBEmbedded;
      }
      class TestCard extends CardDef {
        static displayName = 'TestCard';
        @field specialField = contains(StringField);
        static isolated = class Isolated extends Component<typeof TestCard> {
          setSubclass = () => {
            this.args.model[fields] = { specialField: SpecialStringB };
          };
          <template>
            <button {{on 'click' this.setSubclass}} data-test-set-subclass>Set
              Subclass From Outside</button>
            <@fields.specialField />
          </template>
        };
      }

      tagTestModuleExports(`${testRealmURL}test-cards`, {
        SpecialStringA,
        SpecialStringB,
        TestCard,
      });

      let card = new TestCard({
        specialField: 'Mango',
        [fields]: {
          specialField: SpecialStringA,
        },
      });

      await renderCard(loader, card, 'isolated');
      assert.dom('[data-test-polymorphic="special-string-a"]').hasText('Mango');
      await click('[data-test-set-subclass]');
      assert.dom('[data-test-polymorphic="special-string-b"]').hasText('Mango');
    });

    test('narrowing a field to a subtype changes only which card it resolves to', async function (assert) {
      class SpecialString extends StringField {
        static displayName = 'SpecialString';
      }
      class Pet extends CardDef {
        static displayName = 'Pet';
      }
      class Puppy extends Pet {
        static displayName = 'Puppy';
      }
      class TestCard extends CardDef {
        static displayName = 'TestCard';
        @field specialField = contains(StringField, {
          searchable: true,
          configuration: () => ({ enum: { options: ['Mango'] } }),
        });
        // The link arity carries options the `contains` one has no slot for —
        // `queryDefinition`, `eager`, and the `declaredCardThunk` that keeps
        // resolving the declared type — and it is the arity a narrowing
        // actually reaches, since a resolved link installs an override for
        // its target's concrete type.
        @field pets = linksToMany(() => Pet, {
          searchable: true,
          configuration: () => ({ enum: { options: ['Van Gogh'] } }),
          query: { filter: { eq: { title: 'Van Gogh' } } },
          eager: false,
        });
      }

      // Comparing the whole property set, rather than the options this test
      // thought to name, is the point: a declared option that narrowing fails
      // to carry surfaces here rather than in whichever consumer happens to
      // read it instance-scoped.
      function assertOnlyTheNarrowingChanged(
        fieldName: string,
        override: typeof CardDef | typeof StringField,
        expectedOptions: string[],
      ) {
        let declared = getField(new TestCard(), fieldName)!;
        let narrowed = getField(
          new TestCard({ [fields]: { [fieldName]: override } }),
          fieldName,
        )!;

        assert.strictEqual(
          narrowed.card,
          override,
          `${fieldName} resolves to the subtype the override names`,
        );
        assert.true(
          narrowed.isPolymorphic,
          `${fieldName} reports the resolution as polymorphic`,
        );

        let carried = Object.keys(declared).filter(
          (key) => key !== 'cardThunk' && key !== 'isPolymorphic',
        );
        assert.deepEqual(
          carried.filter((key) => expectedOptions.includes(key)).sort(),
          [...expectedOptions].sort(),
          `${fieldName} carries the options this compares over`,
        );
        assert.deepEqual(
          carried.filter(
            (key) => (narrowed as any)[key] !== (declared as any)[key],
          ),
          [],
          `narrowing ${fieldName} moved nothing else`,
        );
      }

      assertOnlyTheNarrowingChanged('specialField', SpecialString, [
        'configuration',
        'searchable',
      ]);
      assertOnlyTheNarrowingChanged('pets', Puppy, [
        'configuration',
        'searchable',
        'queryDefinition',
        'eager',
        'declaredCardThunk',
      ]);

      // Replacing an override has to produce a field resolving to the new
      // subtype, and one owner's override must not answer another's. Asserted
      // against `getField` directly rather than through a re-render, so a
      // failure reads as the wrong field rather than as a component rendering
      // the previous subtype.
      class Kitten extends Pet {
        static displayName = 'Kitten';
      }
      let card = new TestCard({ [fields]: { pets: Puppy } });
      assert.strictEqual(getField(card, 'pets')!.card, Puppy);
      card[fields] = { pets: Kitten };
      assert.strictEqual(
        getField(card, 'pets')!.card,
        Kitten,
        'replacing the override resolves to the new subtype',
      );

      let otherCard = new TestCard({ [fields]: { pets: Puppy } });
      assert.strictEqual(
        getField(otherCard, 'pets')!.card,
        Puppy,
        'a second instance resolves to its own override',
      );
      assert.strictEqual(
        getField(card, 'pets')!.card,
        Kitten,
        'and leaves the first instance resolving to its own',
      );
    });

    test('re-renders a card with a polymorphic "contains" field when the field instance changes', async function (assert) {
      class TestField extends FieldDef {
        static displayName = 'TestField';
        @field firstName = contains(StringField);

        static fitted = class TestFieldFitted extends Component<typeof this> {
          <template>
            <div data-test-baseclass>
              BaseClass
              <@fields.firstName />
            </div>
          </template>
        };
      }
      class SubTestField extends TestField {
        static displayName = 'SubTestField';

        static fitted = class Fitted extends Component<typeof this> {
          <template>
            <div data-test-subclass>
              SubClass
              <@fields.firstName />
            </div>
          </template>
        };
      }
      class TestCard extends CardDef {
        static displayName = 'TestCard';
        @field specialField = contains(TestField);

        static isolated = class Isolated extends Component<typeof TestCard> {
          setSubclass = () => {
            this.args.model.specialField = new SubTestField({
              firstName: 'New Name',
            });
          };
          <template>
            <button {{on 'click' this.setSubclass}} data-test-set-subclass>Set
              Subclass From Outside</button>
            <@fields.specialField @format='fitted' />
          </template>
        };
      }
      tagTestModuleExports(`${testRealmURL}test-cards`, {
        TestCard,
        TestField,
        SubTestField,
      });

      let card = new TestCard({
        specialField: new TestField({
          firstName: 'Old Name',
        }),
      });

      await renderCard(loader, card, 'isolated');
      assert.dom('[data-test-baseclass]').hasText('BaseClass Old Name');
      assert.dom('[data-test-subclass]').doesNotExist();

      await click('[data-test-set-subclass]');

      assert.dom('[data-test-baseclass]').doesNotExist();
      assert.dom('[data-test-subclass]').hasText('SubClass New Name');

      assert.ok(true);
    });

    test('re-renders a card with linked card that has a polymorphic field', async function (assert) {
      class TestField extends FieldDef {
        static displayName = 'TestField';

        static fitted = class TestFieldFitted extends Component<typeof this> {
          <template>
            <div data-test-baseclass>
              BaseClass
            </div>
          </template>
        };
      }
      class SubTestField extends TestField {
        static displayName = 'SubTestField';

        static fitted = class Fitted extends Component<typeof this> {
          <template>
            <div data-test-subclass>
              SubClass
            </div>
          </template>
        };
      }

      class TestCardWithField extends CardDef {
        static displayName = 'TestCardWithField';
        @field specialField = contains(TestField);

        static fitted = class Fitted extends Component<typeof this> {
          setSubclass = () => {
            this.args.model.specialField = new SubTestField();
          };
          <template>
            <button {{on 'click' this.setSubclass}} data-test-set-subclass>Set
              Subclass From Outside</button>
            <div data-test-subclass>
              <@fields.specialField @format='fitted' />
            </div>
          </template>
        };
      }

      class TestCard extends CardDef {
        static displayName = 'TestCard';
        @field cardWithSpecialField = linksToMany(TestCardWithField);

        static isolated = class Isolated extends Component<typeof TestCard> {
          <template><@fields.cardWithSpecialField @format='fitted' /></template>
        };
      }

      tagTestModuleExports(`${testRealmURL}test-cards`, {
        TestCardWithField,
        TestField,
        TestCard,
        SubTestField,
      });
      let cardWithField1 = new TestCardWithField({});
      let cardWithField2 = new TestCardWithField({});
      await saveCard(
        cardWithField1,
        `${testRealmURL}Pet/cardWithField1`,
        loader,
      );
      await saveCard(
        cardWithField2,
        `${testRealmURL}Pet/cardWithField2`,
        loader,
      );
      let card = new TestCard({
        cardWithSpecialField: [cardWithField1, cardWithField2],
      });

      await renderCard(loader, card, 'isolated');
      assert
        .dom('[data-test-plural-view-item="0"] [data-test-baseclass]')
        .hasText('BaseClass');
      assert
        .dom('[data-test-plural-view-item="1"] [data-test-baseclass]')
        .hasText('BaseClass');
      await click('[data-test-plural-view-item="1"] [data-test-set-subclass]');
      assert
        .dom('[data-test-plural-view-item="0"] [data-test-subclass]')
        .hasText('BaseClass');
      assert
        .dom('[data-test-plural-view-item="1"] [data-test-subclass]')
        .hasText('SubClass');
    });

    test('re-renders a card with a polymorphic primitive "containsMany" field when field class changes', async function (assert) {
      class SpecialStringAEmbedded extends Component<typeof SpecialStringA> {
        <template>
          <span data-test-polymorphic='special-string-a'>{{@model}}</span>
        </template>
      }
      class SpecialStringA extends StringField {
        static displayName = 'SpecialStringA';
        static embedded = SpecialStringAEmbedded;
      }
      class SpecialStringBEmbedded extends Component<typeof SpecialStringB> {
        <template>
          <span data-test-polymorphic='special-string-b'>{{@model}}</span>
        </template>
      }
      class SpecialStringB extends StringField {
        static displayName = 'SpecialStringB';
        static embedded = SpecialStringBEmbedded;
      }
      class TestCard extends CardDef {
        static displayName = 'TestCard';
        @field specialField = containsMany(StringField);
        static isolated = class Isolated extends Component<typeof TestCard> {
          setSubclass = () => {
            this.args.model[fields] = { 'specialField.0': SpecialStringB };
          };
          <template>
            <button {{on 'click' this.setSubclass}} data-test-set-subclass>Set
              Subclass From Outside</button>
            <@fields.specialField />
          </template>
        };
      }

      tagTestModuleExports(`${testRealmURL}test-cards`, {
        SpecialStringA,
        SpecialStringB,
        TestCard,
      });

      let card = new TestCard({
        specialField: ['Mango'],
        [fields]: {
          'specialField.0': SpecialStringA,
        },
      });

      await renderCard(loader, card, 'isolated');
      assert.dom('[data-test-polymorphic="special-string-a"]').hasText('Mango');
      await click('[data-test-set-subclass]');
      assert.dom('[data-test-polymorphic="special-string-b"]').hasText('Mango');
    });

    test('re-renders a card with a polymorphic "containsMany" field when field instance changes', async function (assert) {
      class TestField extends FieldDef {
        static displayName = 'TestField';
        @field firstName = contains(StringField);

        static fitted = class TestFieldFitted extends Component<typeof this> {
          <template>
            <div data-test-baseclass>
              BaseClass
              <@fields.firstName />
            </div>
          </template>
        };
      }
      class SubTestField extends TestField {
        static displayName = 'SubTestField';

        static fitted = class Fitted extends Component<typeof this> {
          <template>
            <div data-test-subclass>
              SubClass
              <@fields.firstName />
            </div>
          </template>
        };
      }

      class SubTestField2 extends TestField {
        static displayName = 'SubTestField2';

        static fitted = class Fitted extends Component<typeof this> {
          <template>
            <div data-test-subclass2>
              SubClass2
              <@fields.firstName />
            </div>
          </template>
        };
      }
      class TestCard extends CardDef {
        static displayName = 'TestCard';
        @field specialField = containsMany(TestField);

        static isolated = class Isolated extends Component<typeof TestCard> {
          setSubclass = () => {
            this.args.model.specialField = [
              new SubTestField({
                firstName: 'New Name',
              }),
              new SubTestField2({
                firstName: 'New Name 2',
              }),
            ];
          };
          <template>
            <button {{on 'click' this.setSubclass}} data-test-set-subclass>Set
              Subclass From Outside</button>
            <@fields.specialField @format='fitted' />
          </template>
        };
      }

      let card = new TestCard({
        specialField: [
          new TestField({
            firstName: 'Old Name',
          }),
        ],
      });

      await renderCard(loader, card, 'isolated');

      assert.dom('[data-test-baseclass]').hasText('BaseClass Old Name');
      assert.dom('[data-test-subclass]').doesNotExist();
      assert.dom('[data-test-subclass2]').doesNotExist();

      await click('[data-test-set-subclass]');

      assert.dom('[data-test-baseclass]').doesNotExist();
      assert.dom('[data-test-subclass]').hasText('SubClass New Name');
      assert.dom('[data-test-subclass2]').hasText('SubClass2 New Name 2');
    });

    test('rerender when a primitive field changes', async function (assert) {
      class Person extends CardDef {
        @field firstName = contains(StringField);
        static embedded = class Embedded extends Component<typeof this> {
          <template>
            <div data-test='firstName'><@fields.firstName /></div>
          </template>
        };
      }
      let child = new Person({ firstName: 'Arthur' });
      let root = await renderCard(loader, child, 'embedded');
      assert.dom(root.children[0]).containsText('Arthur');
      child.firstName = 'Quint';
      await waitUntil(() => cleanWhiteSpace(root.textContent!) === 'Quint');
    });

    test('Re-ordering items in a linksToMany field will preserve the template and box component state', async function (assert) {
      class Fitted extends Component<typeof Pet1> {
        @tracked counter = 0;

        incrementCounter = () => {
          this.counter++;
        };
        <template>
          {{@model.name}}
          <button
            {{on 'click' this.incrementCounter}}
            data-test-increment-counter
          >Increment</button>
          <div data-test-counter>
            {{this.counter}}
          </div>
        </template>
      }

      class FittedPrime extends Component<typeof Pet1Prime> {
        @tracked counter = 0;

        incrementCounter = () => {
          this.counter++;
        };
        <template>
          <div data-test-different-template>Different Template</div>
          {{@model.name}}
          <button
            {{on 'click' this.incrementCounter}}
            data-test-increment-counter
          >Increment</button>
          <div data-test-counter>
            {{this.counter}}
          </div>
        </template>
      }
      class Pet1 extends CardDef {
        @field name = contains(StringField);
        static fitted = Fitted;
      }

      class Pet1Prime extends Pet1 {
        static fitted = FittedPrime;
      }

      class Person1 extends CardDef {
        @field pets = linksToMany(Pet1);
        static isolated = class Embedded extends Component<typeof this> {
          reorder = () => {
            if (
              this.args.model.pets &&
              this.args.model.pets[0] &&
              this.args.model.pets[1]
            ) {
              this.args.model.pets = [
                this.args.model.pets[1],
                this.args.model.pets[0],
              ];
            }
          };
          <template>
            <button
              {{on 'click' this.reorder}}
              data-test-reorder
            >Reorder</button>
            <@fields.pets @format='fitted' />
          </template>
        };
      }

      tagTestModuleExports(`${testRealmURL}test-cards`, {
        Pet1,
        Pet1Prime,
        Person1,
      });

      let pet1 = new Pet1({ name: 'jersey' });
      let pet2 = new Pet1Prime({ name: 'boboy' });
      await saveCard(pet1, `${testRealmURL}Pet/pet1`, loader);
      await saveCard(pet2, `${testRealmURL}Pet/pet2`, loader);
      let person = new Person1({
        name: 'Mango',
        pets: [pet1, pet2],
      });
      await renderCard(loader, person, 'isolated');
      assert
        .dom(`[data-test-plural-view-item="0"] [data-test-counter]`)
        .hasText('0');
      assert
        .dom(
          `[data-test-plural-view-item="0"][data-test-card="${testRealmURL}Pet/pet1"]`,
        )
        .containsText('jersey');

      await click(
        `[data-test-plural-view-item="0"] [data-test-increment-counter]`,
      );
      await click(
        `[data-test-plural-view-item="0"] [data-test-increment-counter]`,
      );
      assert
        .dom(`[data-test-plural-view-item="0"] [data-test-counter]`)
        .hasText('2');
      assert
        .dom(
          `[data-test-plural-view-item="0"][data-test-card="${testRealmURL}Pet/pet1"]`,
        )
        .containsText('jersey');
      assert
        .dom(`[data-test-plural-view-item="0"] [data-test-different-template]`)
        .doesNotExist();
      assert
        .dom(`[data-test-plural-view-item="1"] [data-test-counter]`)
        .hasText('0');
      assert
        .dom(
          `[data-test-plural-view-item="1"][data-test-card="${testRealmURL}Pet/pet2"]`,
        )
        .containsText('boboy');
      assert
        .dom(`[data-test-plural-view-item="1"] [data-test-different-template]`)
        .exists();
      await click('[data-test-reorder]'); //Reorder
      assert
        .dom(`[data-test-plural-view-item="0"] [data-test-counter]`)
        .hasText('0');
      assert
        .dom(
          `[data-test-plural-view-item="0"][data-test-card="${testRealmURL}Pet/pet2"]`,
        )
        .containsText('boboy');
      assert
        .dom(`[data-test-plural-view-item="0"] [data-test-counter]`)
        .hasText('0');
      assert
        .dom(`[data-test-plural-view-item="0"] [data-test-different-template]`)
        .exists();
      assert
        .dom(
          `[data-test-plural-view-item="1"][data-test-card="${testRealmURL}Pet/pet1"]`,
        )
        .containsText('jersey');
      assert
        .dom(`[data-test-plural-view-item="1"] [data-test-counter]`)
        .hasText('2');
      assert
        .dom(`[data-test-plural-view-item="1"] [data-test-different-template]`)
        .doesNotExist();
    });

    test('rerender when a containsMany field is fully replaced', async function (assert) {
      class Person extends CardDef {
        @field pets = containsMany(StringField);
        static embedded = class Embedded extends Component<typeof this> {
          <template><@fields.pets /></template>
        };
      }
      let person = new Person({ pets: ['Mango', 'Van Gogh'] });
      let root = await renderCard(loader, person, 'embedded');
      assert.strictEqual(cleanWhiteSpace(root.textContent!), 'Mango Van Gogh');
      person.pets = ['Van Gogh', 'Mango', 'Peachy'];
      await waitUntil(
        () => cleanWhiteSpace(root.textContent!) === 'Van Gogh Mango Peachy',
      );
    });

    test('rerender when a containsMany field is mutated via assignment', async function (assert) {
      class Person extends CardDef {
        @field pets = containsMany(StringField);
        static embedded = class Embedded extends Component<typeof this> {
          <template><@fields.pets /></template>
        };
      }
      let person = new Person({ pets: ['Mango', 'Van Gogh'] });
      let root = await renderCard(loader, person, 'embedded');
      assert.strictEqual(cleanWhiteSpace(root.textContent!), 'Mango Van Gogh');
      person.pets[1] = 'Peachy';
      await waitUntil(
        () => cleanWhiteSpace(root.textContent!) === 'Mango Peachy',
      );
    });

    test('rerender when a containsMany field changes size', async function (assert) {
      class Person extends CardDef {
        @field pets = containsMany(StringField);
        static embedded = class Embedded extends Component<typeof this> {
          <template><@fields.pets /></template>
        };
      }
      let person = new Person({ pets: ['Mango', 'Van Gogh'] });
      let root = await renderCard(loader, person, 'embedded');
      assert.strictEqual(cleanWhiteSpace(root.textContent!), 'Mango Van Gogh');
      person.pets.push('Peachy');
      await waitUntil(
        () => cleanWhiteSpace(root.textContent!) === 'Mango Van Gogh Peachy',
      );
      person.pets.shift();
      await waitUntil(
        () => cleanWhiteSpace(root.textContent!) === 'Van Gogh Peachy',
      );
    });

    test('supports an empty containsMany composite field', async function (assert) {
      class Person extends FieldDef {
        @field firstName = contains(StringField);
        static embedded = class Embedded extends Component<typeof this> {
          <template><@fields.firstName /></template>
        };
      }

      class Family extends CardDef {
        @field people = containsMany(Person);
        static isolated = class Isolated extends Component<typeof this> {
          <template><@fields.people /></template>
        };
      }

      let abdelRahmans = new Family();
      assert.deepEqual(
        abdelRahmans.people,
        [],
        'empty containsMany field is initialized to an empty array',
      );
    });

    test('throws if contains many value is set with a non-array', async function (assert) {
      class Person extends CardDef {
        @field firstName = contains(StringField);
        @field languagesSpoken = containsMany(StringField);
      }
      tagTestModuleExports(`${testRealmURL}test-cards`, { Person });
      assert.throws(
        () => new Person({ languagesSpoken: 'english' }),
        /Expected array for field value of field 'languagesSpoken'/,
      );
      try {
        new Person({ languagesSpoken: 'english' });
        throw new Error(`expected exception to be thrown`);
      } catch (err: any) {
        assert.ok(
          err.message.match(
            /Expected array for field value of field 'languagesSpoken'/,
          ),
          'expected error received',
        );
      }
    });

    test('render default edit template', async function (assert) {
      class Person extends FieldDef {
        @field firstName = contains(StringField);
      }

      class Post extends CardDef {
        @field cardTitle = contains(StringField);
        @field author = contains(Person);
      }
      tagTestModuleExports(`${testRealmURL}test-cards`, { Post, Person });

      let helloWorld = new Post({
        cardTitle: 'My Post',
        author: new Person({ firstName: 'Arthur' }),
      });

      await renderCard(loader, helloWorld, 'edit');
      assert.dom('[data-test-field="cardTitle"]').hasText('Card Title');
      assert
        .dom('[data-test-field="cardTitle"] .boxel-field__icon')
        .hasClass('icon-tabler-letter-case');
      assert.dom('[data-test-field="cardTitle"] input').hasValue('My Post');
      assert
        .dom(
          '[data-test-field="author"] [data-test-field="firstName"] [data-test-boxel-field-label]',
        )
        .hasText('First Name');
      assert
        .dom('[data-test-field="author"] [data-test-field="firstName"] input')
        .hasValue('Arthur');
      assert
        .dom('[data-test-field="author"] .boxel-field__icon')
        .hasClass('lucide-rectangle-ellipsis');

      await fillIn('[data-test-field="cardTitle"] input', 'New Post');
      await fillIn('[data-test-field="firstName"] input', 'Carl Stack');

      assert.dom('[data-test-field="cardTitle"] input').hasValue('New Post');
      assert
        .dom('[data-test-field="author"] [data-test-field="firstName"] input')
        .hasValue('Carl Stack');
    });

    test('render FileDef edit template as unavailable', async function (assert) {
      let fileDef = new FileDef({
        sourceUrl: 'https://example.com/file.txt',
        url: 'https://example.com/file.txt',
        name: 'file.txt',
        contentType: 'text/plain',
      });

      await renderCard(loader, fileDef, 'edit');

      assert
        .dom('[data-test-filedef-edit-unavailable]')
        .hasText(
          'This file is not editable via this interface. Replace it via file upload.',
        );
    });

    test('renders field name for boolean default view values', async function (assert) {
      class Person extends CardDef {
        @field firstName = contains(StringField);
        @field isCool = contains(BooleanField);
        @field cardTitle = contains(StringField, {
          computeVia(this: Person) {
            return this.firstName;
          },
        });
      }
      tagTestModuleExports(`${testRealmURL}test-cards`, { Person });

      let mango = new Person({ firstName: 'Mango', isCool: true });
      let root = await renderCard(loader, mango, 'isolated');
      assert.strictEqual(
        cleanWhiteSpace(root.textContent!),
        'Mango First Name Mango Is Cool true Notes',
      );
    });

    test('text fields in edit format tell password managers to skip them', async function (assert) {
      class Person extends CardDef {
        @field firstName = contains(StringField);
        @field age = contains(NumberField);
        @field email = contains(EmailField);
        @field nicknames = containsMany(StringField);
        @field favoriteColor = contains(ColorField);
      }
      tagTestModuleExports(`${testRealmURL}test-cards`, { Person });
      let mango = new Person({
        firstName: 'Mango',
        age: 3,
        email: 'mango@example.com',
        nicknames: ['Mangy', 'Mango Bear'],
        favoriteColor: '#ffaa00',
      });

      await renderCard(loader, mango, 'edit');

      for (let input of [
        '[data-test-field="firstName"] input',
        '[data-test-field="age"] input',
        '[data-test-field="email"] input',
        '[data-test-field="nicknames"] [data-test-item="0"] input',
        '[data-test-field="nicknames"] [data-test-item="1"] input',
        '[data-test-field="favoriteColor"] [data-test-color-text-input]',
      ]) {
        assert.dom(input).hasAttribute('data-1p-ignore', '', input);
        assert.dom(input).hasAttribute('data-lpignore', 'true', input);
        assert.dom(input).hasAttribute('data-form-type', 'other', input);
        assert.dom(input).hasAttribute('data-bwignore', '', input);
      }
    });

    test("the country picker's search field tells password managers to skip it", async function (assert) {
      class Person extends CardDef {
        @field home = contains(CountryField);
      }
      tagTestModuleExports(`${testRealmURL}test-cards`, { Person });
      let mango = new Person({
        home: new CountryField({ name: 'Japan', code: 'JP' }),
      });

      await renderCard(loader, mango, 'edit');
      assert
        .dom('[data-test-field="home"] [data-test-pretui-select-trigger]')
        .hasText('🇯🇵 Japan', "the trigger shows the country's flag and name");

      await click('[data-test-field="home"] [data-test-pretui-select-trigger]');
      let search = '[data-test-pretui-select-search-input]';
      assert.dom(search).hasAttribute('data-1p-ignore', '');
      assert.dom(search).hasAttribute('data-lpignore', 'true');
      assert.dom(search).hasAttribute('data-form-type', 'other');
      assert.dom(search).hasAttribute('data-bwignore', '');

      await fillIn(search, 'Portugal');
      let portugal = Array.from(
        document.querySelectorAll(
          "[role='listbox'] [data-test-pretui-select-option]",
        ),
      ).find((option) => option.textContent?.trim() === 'Portugal');
      assert.ok(portugal, 'the search finds the country by name');
      await click(portugal!);
      assert.strictEqual(mango.home.code, 'PT', 'choosing sets the code');
      assert.strictEqual(mango.home.name, 'Portugal', 'and the name');
    });

    test("the currency picker's search field tells password managers to skip it", async function (assert) {
      class Invoice extends CardDef {
        @field currency = contains(CurrencyField);
      }
      tagTestModuleExports(`${testRealmURL}test-cards`, { Invoice });
      let invoice = new Invoice({ currency: new CurrencyField() });

      await renderCard(loader, invoice, 'edit');
      let trigger =
        '[data-test-field="currency"] [data-test-pretui-select-trigger]';
      assert.dom(trigger).hasText('USD', 'a field with no code shows USD');

      await click(trigger);
      let search = '[data-test-pretui-select-search-input]';
      assert.dom(search).hasAttribute('data-1p-ignore', '');
      assert.dom(search).hasAttribute('data-lpignore', 'true');
      assert.dom(search).hasAttribute('data-form-type', 'other');
      assert.dom(search).hasAttribute('data-bwignore', '');

      await fillIn(search, 'EUR');
      let euro = Array.from(
        document.querySelectorAll(
          "[role='listbox'] [data-test-pretui-select-option]",
        ),
      ).find((option) => option.textContent?.trim() === 'EUR');
      assert.ok(euro, 'the search finds the currency by code');
      await click(euro!);
      assert.strictEqual(
        invoice.currency.code,
        'EUR',
        'choosing sets the code',
      );
      assert.dom(trigger).hasText('EUR');
    });

    test('the country picker shows the country the field stores', async function (assert) {
      class Person extends CardDef {
        @field home = contains(CountryField);
        @field born = contains(CountryField);
      }
      tagTestModuleExports(`${testRealmURL}test-cards`, { Person });
      let mango = new Person({
        home: new CountryField({ name: 'Kosovo', code: 'XK' }),
        born: new CountryField({ name: 'Nippon', code: 'JP' }),
      });

      await renderCard(loader, mango, 'edit');
      assert
        .dom('[data-test-field="home"] [data-test-pretui-select-trigger]')
        .hasText('Kosovo', 'a code the dataset lacks shows its stored name');
      assert
        .dom('[data-test-field="born"] [data-test-pretui-select-trigger]')
        .hasText('🇯🇵 Nippon', 'a listed code keeps the name stored with it');
    });

    test("the country picker's search box takes its options' type size", async function (assert) {
      class Person extends CardDef {
        @field home = contains(CountryField);
      }
      tagTestModuleExports(`${testRealmURL}test-cards`, { Person });
      let mango = new Person({
        home: new CountryField({ name: 'Japan', code: 'JP' }),
      });

      await renderCard(loader, mango, 'edit');
      await click('[data-test-field="home"] [data-test-pretui-select-trigger]');
      let search = document.querySelector(
        '[data-test-pretui-select-search-input]',
      ) as HTMLElement;
      let option = document.querySelector(
        "[role='listbox'] [data-test-pretui-select-option]",
      ) as HTMLElement;
      assert.strictEqual(
        getComputedStyle(search).fontSize,
        getComputedStyle(option).fontSize,
      );
    });

    test('the address edit form keeps the editor of a part a subclass redeclares', async function (assert) {
      class LakesideAddress extends AddressField {
        @field addressLine2 = contains(TextAreaField);
        @field city = contains(StringField, {
          computeVia(this: LakesideAddress) {
            return 'Lakeside';
          },
        });
      }
      class Person extends CardDef {
        @field home = contains(LakesideAddress);
      }
      tagTestModuleExports(`${testRealmURL}test-cards`, { Person });
      let mango = new Person({
        home: new LakesideAddress({ addressLine1: '4 Sample Road' }),
      });

      await renderCard(loader, mango, 'edit');
      await fillIn(
        '[data-test-field="home"] [data-test-field="addressLine1"] input',
        '5 Sample Road',
      );
      assert.strictEqual(
        mango.home.addressLine1,
        '5 Sample Road',
        'a string part edits through its input',
      );

      let line2 = '[data-test-field="home"] [data-test-field="addressLine2"]';
      assert.dom(line2).exists({ count: 1 }, 'a redeclared part renders once');
      assert
        .dom('[data-test-field="home"] [data-test-field="city"]')
        .exists({ count: 1 });
      assert
        .dom(`${line2} input`)
        .doesNotExist('a part redeclared as a text area has no text input');
      await fillIn(`${line2} textarea`, 'Unit 4');
      assert.strictEqual(
        mango.home.addressLine2,
        'Unit 4',
        'and edits through its own text area',
      );

      assert
        .dom('[data-test-field="home"] [data-test-field="city"] input')
        .doesNotExist('a computed part has no input');
      assert
        .dom('[data-test-field="home"] [data-test-field="city"]')
        .containsText('Lakeside', 'and shows its computed value');
    });

    test('the address edit form spaces its parts as the default field edit template does', async function (assert) {
      class Pair extends FieldDef {
        @field first = contains(StringField);
        @field second = contains(StringField);
      }
      class Person extends CardDef {
        @field home = contains(AddressField);
        @field pair = contains(Pair);
      }
      tagTestModuleExports(`${testRealmURL}test-cards`, { Person });
      await renderCard(loader, new Person(), 'edit');

      let spaceBetween = (field: string, a: string, b: string) => {
        let rect = (part: string) =>
          document
            .querySelector(
              `[data-test-field="${field}"] [data-test-field="${part}"]`,
            )!
            .getBoundingClientRect();
        return rect(b).top - rect(a).bottom;
      };
      let defaultGap = spaceBetween('pair', 'first', 'second');
      assert.true(defaultGap > 0, 'the default template spaces its parts');
      assert.strictEqual(
        spaceBetween('home', 'addressLine1', 'addressLine2'),
        defaultGap,
        'the address form spaces its parts the same way',
      );
    });

    test('the address atom hides its pin icon from assistive tech', async function (assert) {
      class Person extends CardDef {
        @field home = contains(AddressField);
        static isolated = class Isolated extends Component<typeof this> {
          <template>
            <div data-test-address-atom><@fields.home @format='atom' /></div>
          </template>
        };
      }
      tagTestModuleExports(`${testRealmURL}test-cards`, { Person });
      await renderCard(
        loader,
        new Person({ home: new AddressField({ city: 'Sampletown' }) }),
        'isolated',
      );
      assert.dom('[data-test-address-atom]').containsText('Sampletown');
      assert
        .dom('[data-test-address-atom] svg')
        .hasAttribute('aria-hidden', 'true');
    });

    test('the address atom falls back to the full address when it has no city or country', async function (assert) {
      class Person extends CardDef {
        @field street = contains(AddressField);
        @field town = contains(AddressField);
        static isolated = class Isolated extends Component<typeof this> {
          <template>
            <div data-test-street-atom><@fields.street @format='atom' /></div>
            <div data-test-town-atom><@fields.town @format='atom' /></div>
          </template>
        };
      }
      tagTestModuleExports(`${testRealmURL}test-cards`, { Person });
      await renderCard(
        loader,
        new Person({
          street: new AddressField({
            addressLine1: '1 Sample Street',
            postalCode: '12345',
          }),
          town: new AddressField({
            addressLine1: '1 Sample Street',
            city: 'Sampletown',
            country: new CountryField({ name: 'Japan', code: 'JP' }),
          }),
        }),
        'isolated',
      );
      assert
        .dom('[data-test-street-atom]')
        .hasText('1 Sample Street, 12345', 'shows the full address');
      assert
        .dom('[data-test-town-atom]')
        .hasText('Sampletown, JP', 'keeps the city and country code');
    });

    test('the amount field reports an amount out of range and keeps its last good value', async function (assert) {
      class Product extends CardDef {
        @field price = contains(AmountWithCurrency);
      }
      tagTestModuleExports(`${testRealmURL}test-cards`, { Product });
      let product = new Product({
        price: new AmountWithCurrency({ amount: 12 }),
      });

      await renderCard(loader, product, 'edit');
      let input = '[data-test-field="price"] input';
      assert.dom(input).hasValue('12');

      await fillIn(input, '99999999999999999');
      // the entry isn't reset to the stored 12; the box shows it as the double
      // it reads (10^17)
      assert.dom(input).hasValue('100000000000000000');
      assert
        .dom('[data-test-field="price"]')
        .containsText('Enter a number between');
      assert.strictEqual(product.price.amount, 12, 'the amount is not stored');

      await fillIn(input, '25');
      assert
        .dom('[data-test-field="price"]')
        .doesNotContainText('Enter a number between');
      assert.strictEqual(product.price.amount, 25);
    });

    test('typing an amount keeps its currency', async function (assert) {
      class Product extends CardDef {
        @field price = contains(AmountWithCurrency);
      }
      tagTestModuleExports(`${testRealmURL}test-cards`, { Product });
      let product = new Product({
        price: new AmountWithCurrency({
          amount: 1234.5,
          currency: new CurrencyField({ code: 'EUR' }),
        }),
      });
      let changes: string[] = [];
      let subscriber = (_instance: BaseDef, fieldName: string) => {
        changes.push(fieldName);
      };
      subscribeToChanges(product, subscriber);

      await renderCard(loader, product, 'edit');
      let input = '[data-test-field="price"] input';
      let picker =
        '[data-test-field="price"] [data-test-pretui-select-trigger]';
      assert.dom(picker).hasText('EUR');

      await fillIn(input, '25');
      assert.strictEqual(product.price.amount, 25);
      assert.strictEqual(product.price.currency.code, 'EUR');
      assert.dom(picker).hasText('EUR');
      assert.dom('[data-test-field="price"]').containsText('€');
      assert.true(
        changes.includes('price.amount'),
        'the card is told its amount changed',
      );

      await fillIn(input, '');
      assert.strictEqual(product.price.amount, null, 'the amount is cleared');
      assert.strictEqual(product.price.currency.code, 'EUR');
      assert.dom(picker).hasText('EUR');

      unsubscribeFromChanges(product, subscriber);
    });

    test('typing an amount with no currency chosen uses USD', async function (assert) {
      class Product extends CardDef {
        @field price = contains(AmountWithCurrency);
      }
      tagTestModuleExports(`${testRealmURL}test-cards`, { Product });
      let product = new Product();

      await renderCard(loader, product, 'edit');
      let picker =
        '[data-test-field="price"] [data-test-pretui-select-trigger]';
      assert.dom(picker).hasText('USD');

      await fillIn('[data-test-field="price"] input', '25');
      assert.strictEqual(product.price.amount, 25);
      assert.strictEqual(product.price.currency.code, 'USD');
      assert.dom(picker).hasText('USD');
    });

    test('typing an amount in a subclass of the amount field keeps the subclass', async function (assert) {
      class TaxedAmount extends AmountWithCurrency {
        @field taxCode = contains(StringField);
      }
      class Product extends CardDef {
        @field price = contains(TaxedAmount);
      }
      tagTestModuleExports(`${testRealmURL}test-cards`, {
        Product,
        TaxedAmount,
      });
      let product = new Product({
        price: new TaxedAmount({
          amount: 12,
          currency: new CurrencyField({ code: 'EUR' }),
          taxCode: 'VAT',
        }),
      });

      await renderCard(loader, product, 'edit');
      await fillIn('[data-test-field="price"] input', '25');
      assert.true(product.price instanceof TaxedAmount);
      assert.strictEqual(product.price.amount, 25);
      assert.strictEqual(product.price.currency.code, 'EUR');
      assert.strictEqual(product.price.taxCode, 'VAT');
    });

    test('typing an amount in a price assigned after the card was opened notifies the card', async function (assert) {
      class Product extends CardDef {
        @field price = contains(AmountWithCurrency);
      }
      tagTestModuleExports(`${testRealmURL}test-cards`, { Product });
      let product = new Product();
      let changes: string[] = [];
      let subscriber = (_instance: BaseDef, fieldName: string) => {
        changes.push(fieldName);
      };
      subscribeToChanges(product, subscriber);
      await renderCard(loader, product, 'edit');

      let price = new AmountWithCurrency({
        amount: 12,
        currency: new CurrencyField({ code: 'EUR' }),
      });
      product.price = price;
      await settled();
      let input = '[data-test-field="price"] input';
      assert.dom(input).hasValue('12');
      let inputElement = document.querySelector(input);
      changes.length = 0;

      await fillIn(input, '25');
      assert.true(changes.length > 0, 'the card is told of the change');
      assert.strictEqual(product.price, price, 'the value is the same one');
      assert.strictEqual(product.price.amount, 25);
      assert.strictEqual(product.price.currency.code, 'EUR');
      assert.strictEqual(
        document.querySelector(input),
        inputElement,
        'the input is not rendered again',
      );

      unsubscribeFromChanges(product, subscriber);
    });

    test('typing an amount in a null price creates one', async function (assert) {
      class Product extends CardDef {
        @field price = contains(AmountWithCurrency);
      }
      tagTestModuleExports(`${testRealmURL}test-cards`, { Product });
      let product = new Product();
      (product as any).price = null;

      await renderCard(loader, product, 'edit');
      await fillIn('[data-test-field="price"] input', '25');
      assert.strictEqual(product.price?.amount, 25);
      assert.strictEqual(product.price?.currency.code, 'USD');
      assert.dom('[data-test-field="price"] input').hasValue('25');
    });

    test('typing an amount in a null price of a subclass creates the subclass', async function (assert) {
      class TaxedAmount extends AmountWithCurrency {
        @field taxCode = contains(StringField);
      }
      class Product extends CardDef {
        @field price = contains(TaxedAmount);
      }
      tagTestModuleExports(`${testRealmURL}test-cards`, {
        Product,
        TaxedAmount,
      });
      let product = new Product();
      (product as any).price = null;

      await renderCard(loader, product, 'edit');
      await fillIn('[data-test-field="price"] input', '25');
      assert.true(product.price instanceof TaxedAmount);
      assert.strictEqual(product.price?.amount, 25);
      assert.strictEqual(product.price?.currency.code, 'USD');
      assert.dom('[data-test-field="price"] input').hasValue('25');
    });

    test('renders boolean edit view', async function (assert) {
      class Person extends CardDef {
        @field firstName = contains(StringField);
        @field isCool = contains(BooleanField);
        @field isHuman = contains(BooleanField);
      }
      tagTestModuleExports(`${testRealmURL}test-cards`, { Person });
      let mango = new Person({
        firstName: 'Mango',
        isCool: true,
        isHuman: false,
      });

      await renderCard(loader, mango, 'edit');

      let isCool = '[data-test-boolean-switch="isCool"]';
      let isHuman = '[data-test-boolean-switch="isHuman"]';
      assert.dom(isCool).hasAttribute('aria-checked', 'true');
      assert.dom(isHuman).hasAttribute('aria-checked', 'false');
      assert
        .dom(isHuman)
        .hasText('Is Human', 'the switch is named after its field');

      await click(isHuman);

      // each switch changes only its own field
      assert.dom(isCool).hasAttribute('aria-checked', 'true');
      assert.dom(isHuman).hasAttribute('aria-checked', 'true');

      assert.true(mango.isCool, 'the isCool field has the correct value');
      assert.true(mango.isHuman, 'the isHuman field has the correct value');

      await click(isCool);
      assert.dom(isCool).hasAttribute('aria-checked', 'false');
      assert.false(mango.isCool, 'turning a switch off stores false');
      assert.true(mango.isHuman, 'the other field keeps its value');
    });

    test('can adopt a card', async function (assert) {
      let species = await testString('species');
      class Animal extends CardDef {
        @field species = contains(species);
      }
      let firstName = await testString('first-name');
      class Person extends Animal {
        @field firstName = contains(firstName);
        static embedded = class Embedded extends Component<typeof this> {
          <template><@fields.firstName /><@fields.species /></template>
        };
      }

      let hassan = new Person({ firstName: 'Hassan', species: 'Homo Sapiens' });

      await renderCard(loader, hassan, 'embedded');
      assert.dom('[data-test="first-name"]').containsText('Hassan');
      assert.dom('[data-test="species"]').containsText('Homo Sapiens');
    });

    test('can edit primitive and composite fields', async function (assert) {
      class Person extends FieldDef {
        @field firstName = contains(StringField);
        static embedded = class Embedded extends Component<typeof this> {
          <template><@fields.firstName /></template>
        };
      }

      class Post extends CardDef {
        @field cardTitle = contains(StringField);
        @field reviews = contains(NumberField);
        @field author = contains(Person);
        static edit = class Edit extends Component<typeof this> {
          <template>
            <fieldset>
              <label data-test-field='cardTitle'>Title
                <@fields.cardTitle /></label>
              <label data-test-field='reviews'>Reviews
                <@fields.reviews /></label>
              <label data-test-field='author'>Author <@fields.author /></label>
            </fieldset>

            <div data-test-output='cardTitle'>{{@model.cardTitle}}</div>
            <div data-test-output='reviews'>{{@model.reviews}}</div>
            <div
              data-test-output='author.firstName'
            >{{@model.author.firstName}}</div>
          </template>
        };
      }
      tagTestModuleExports(`${testRealmURL}test-cards`, { Post, Person });

      let helloWorld = new Post({
        cardTitle: 'First Post',
        reviews: 1,
        author: new Person({ firstName: 'Arthur' }),
      });

      await renderCard(loader, helloWorld, 'edit');
      assert.dom('[data-test-field="cardTitle"] input').hasValue('First Post');
      assert.dom('[data-test-field="reviews"] input').hasValue('1');
      assert.dom('[data-test-field="firstName"] input').hasValue('Arthur');
      assert
        .dom('[data-test-field="id"] input')
        .doesNotExist('contained card does not have an id input field');

      await fillIn('[data-test-field="cardTitle"] input', 'New Title');
      await fillIn('[data-test-field="reviews"] input', '5');
      await fillIn('[data-test-field="firstName"] input', 'Carl Stack');

      assert.dom('[data-test-output="cardTitle"]').hasText('New Title');
      assert.dom('[data-test-output="reviews"]').hasText('5');
      assert.dom('[data-test-output="author.firstName"]').hasText('Carl Stack');
    });

    test('component stability when editing containsMany primitive field', async function (assert) {
      let counter = 0;
      class TestString extends StringField {
        static edit = class Edit extends Component<typeof this> {
          private counter: number;
          constructor(
            owner: Owner,
            args: SignatureFor<typeof TestString>['Args'],
          ) {
            super(owner, args);
            this.counter = counter++;
          }
          <template>
            <BoxelInput
              data-counter={{this.counter}}
              type='text'
              @value={{@model}}
              @onInput={{@set}}
            />
          </template>
        };
      }

      class Person extends CardDef {
        @field languagesSpoken = containsMany(TestString);
        static edit = class Edit extends Component<typeof this> {
          <template><@fields.languagesSpoken /></template>
        };
      }

      let card = new Person({
        languagesSpoken: ['english', 'japanese'],
      });

      await renderCard(loader, card, 'edit');
      assert
        .dom('[data-test-item="0"] [data-counter]')
        .hasAttribute('data-counter', '0');
      assert
        .dom('[data-test-item="1"] [data-counter]')
        .hasAttribute('data-counter', '1');
      await fillIn('[data-test-item="0"] [data-counter]', 'italian');
      assert
        .dom('[data-test-item="0"] [data-counter]')
        .hasAttribute('data-counter', '0');
      assert
        .dom('[data-test-item="1"] [data-counter]')
        .hasAttribute('data-counter', '1');
    });

    test('add, remove and edit items in containsMany string field', async function (assert) {
      class Person extends CardDef {
        @field languagesSpoken = containsMany(StringField);
        static edit = class Edit extends Component<typeof this> {
          <template>
            <@fields.languagesSpoken />
            <ul data-test-output>
              {{#each @model.languagesSpoken as |language|}}
                <li>{{language}}</li>
              {{/each}}
            </ul>
          </template>
        };
      }

      let card = new Person();

      await renderCard(loader, card, 'edit');
      assert.dom('[data-test-item]').doesNotExist();

      // add english
      await click('[data-test-add-new]');
      await fillIn('[data-test-item="0"] input', 'english');
      assert.dom('[data-test-item]').exists({ count: 1 });
      assert.dom('[data-test-output]').hasText('english');

      // add japanese
      await click('[data-test-add-new]');
      await fillIn('[data-test-item="1"] input', 'japanese');
      assert.dom('[data-test-item]').exists({ count: 2 });
      assert.dom('[data-test-output]').hasText('english japanese');

      // change japanese to italian
      await fillIn('[data-test-item="1"] input', 'italian');
      assert.dom('[data-test-output]').hasText('english italian');

      // remove english
      await click('[data-test-remove="0"]');
      assert.dom('[data-test-item]').exists({ count: 1 });
      assert.dom('[data-test-output]').hasText('italian');
    });

    test('add, remove and edit items in containsMany composite field', async function (assert) {
      class Post extends FieldDef {
        @field cardTitle = contains(StringField);
      }

      class Blog extends CardDef {
        @field posts = containsMany(Post);
        static edit = class Edit extends Component<typeof this> {
          <template>
            <@fields.posts />
            <ul data-test-output>
              {{#each @model.posts as |post|}}
                <li>{{post.cardTitle}}</li>
              {{/each}}
            </ul>
          </template>
        };
      }

      let card = new Blog();

      await renderCard(loader, card, 'edit');
      assert.dom('[data-test-item]').doesNotExist();

      await click('[data-test-add-new]');
      await fillIn(
        '[data-test-field="cardTitle"] input',
        'Tail Wagging Basics',
      );
      assert.dom('[data-test-item]').exists({ count: 1 });
      assert.dom('[data-test-output]').hasText('Tail Wagging Basics');

      await click('[data-test-add-new]');
      assert.dom('[data-test-item]').exists({ count: 2 });
      assert
        .dom('[data-test-item="1"] [role="group"]')
        .hasAttribute(
          'aria-label',
          'Posts, item 2',
          'each item is a group named by its field and position',
        );
      assert
        .dom('[data-test-sort="1"]')
        .hasAttribute('aria-label', 'Sort Posts, item 2');
      assert
        .dom('[data-test-remove="1"]')
        .hasAttribute('aria-label', 'Remove Posts, item 2');

      await click('[data-test-remove="0"]');
      assert.dom('[data-test-item]').exists({ count: 1 });
      assert.dom('[data-test-output]').hasText('');
      assert
        .dom('[data-test-item="0"] [role="group"]')
        .hasAttribute(
          'aria-label',
          'Posts, item 1',
          'an item is renamed for its new position',
        );
      assert
        .dom('[data-test-remove="0"]')
        .hasAttribute('aria-label', 'Remove Posts, item 1');

      await fillIn(
        '[data-test-field="cardTitle"] input',
        'Begging for Beginners',
      );
      assert.dom('[data-test-item]').exists({ count: 1 });
      assert.dom('[data-test-output]').hasText('Begging for Beginners');
    });

    test('can edit and reset date and datetime fields', async function (assert) {
      class Person extends CardDef {
        @field date = contains(DateField);
        @field appointment = contains(DateTimeField);
        static edit = class Edit extends Component<typeof this> {
          <template>
            <@fields.date />
            <@fields.appointment />
            <div data-test-date-output>
              <@fields.date @format='embedded' />
            </div>
            <div data-test-datetime-output>
              <@fields.appointment @format='embedded' />
            </div>
          </template>
        };
      }
      const dateEditor = '[data-test-date-field-editor]';
      const datetimeEditor = '[data-test-datetime-field-editor]';
      const timeSegments = () =>
        Array.from(
          document.querySelectorAll<HTMLElement>(
            '[data-test-datetime-field-time] [data-segment]',
          ),
        );
      await renderCard(loader, new Person(), 'edit');

      assert.dom(dateEditor).hasNoValue();
      assert.dom('[data-test-date-output]').hasText('[no date]');
      assert.dom(datetimeEditor).hasNoValue();
      assert.dom('[data-test-datetime-output]').hasText('[no date-time]');

      await fillIn(dateEditor, '2024-11-18');
      assert.dom(dateEditor).hasValue('2024-11-18');
      assert.dom('[data-test-date-output]').hasText('Nov 18, 2024');

      await fillIn(datetimeEditor, '2024-12-01');
      assert
        .dom('[data-test-datetime-output]')
        .hasText('Dec 1, 2024, 12:00 AM', 'a date with no time is midnight');

      await click(timeSegments()[0]!);
      for (let key of ['0', '1', '0', '0', 'P']) {
        await triggerKeyEvent(
          document.activeElement as HTMLElement,
          'keydown',
          key,
        );
      }
      assert
        .dom('[data-test-datetime-output]')
        .hasText('Dec 1, 2024, 1:00 PM', 'a typed time keeps the date');

      await triggerKeyEvent(timeSegments()[0]!, 'keydown', 'Backspace');
      await fillIn(datetimeEditor, '2024-12-03');
      assert
        .dom('[data-test-datetime-output]')
        .hasText(
          'Dec 3, 2024, 1:00 PM',
          'a new date keeps the stored time after a retype is left',
        );

      await fillIn(dateEditor, '');
      assert.dom(dateEditor).hasNoValue();
      assert.dom('[data-test-date-output]').hasText('[no date]');

      await fillIn(datetimeEditor, '');
      assert.dom(datetimeEditor).hasNoValue();
      assert.dom('[data-test-datetime-output]').hasText('[no date-time]');

      await fillIn(datetimeEditor, '2024-12-05');
      assert
        .dom('[data-test-datetime-output]')
        .hasText(
          'Dec 5, 2024, 1:00 PM',
          'a date entered after clearing keeps the time',
        );

      class DatesCard extends CardDef {
        @field date = contains(DateField);
        @field datetime = contains(DateTimeField);
      }

      let personWithBrokenDates = new DatesCard({
        date: 'invalid date',
        appointment: 'invalid datetime',
      });

      await renderCard(loader, personWithBrokenDates, 'edit');
      assert
        .dom('[data-test-boxel-card-container]')
        .exists('card rendered without runtime crash');
    });

    test('add, remove and edit items in containsMany date and datetime fields', async function (assert) {
      function toDateString(date: Date | null) {
        return date instanceof Date ? format(date, 'yyyy-MM-dd') : null;
      }

      class Person extends CardDef {
        @field dates = containsMany(DateField);
        @field appointments = containsMany(DateTimeField);
        static edit = class Edit extends Component<typeof this> {
          <template>
            <@fields.dates />
            <ul data-test-output='dates'>
              {{#each @model.dates as |date|}}
                <li>{{toDateString date}}</li>
              {{/each}}
            </ul>

            <@fields.appointments />
            <ul data-test-output='appointments'>
              {{#each @model.appointments as |appointment|}}
                <li>{{toDateString appointment}}</li>
              {{/each}}
            </ul>
          </template>
        };
      }

      let card = new Person({
        dates: [p('2022-05-12'), p('2022-05-11'), p('2021-05-13')],
        appointments: [
          parseISO('2022-05-13T13:00'),
          parseISO('2021-05-30T10:45'),
        ],
      });

      await renderCard(loader, card, 'edit');
      assert
        .dom('[data-test-contains-many="dates"] [data-test-item]')
        .exists({ count: 3 });
      assert
        .dom('[data-test-contains-many="dates"] [data-test-item="0"] input')
        .hasValue('2022-05-12');
      assert
        .dom('[data-test-output="dates"]')
        .hasText('2022-05-12 2022-05-11 2021-05-13');
      let firstDateInput = document.querySelector<HTMLInputElement>(
        '[data-test-contains-many="dates"] [data-test-item="0"] input',
      )!;
      assert.strictEqual(
        document
          .querySelector(`label[for="${firstDateInput.id}"]`)
          ?.textContent?.trim(),
        'Date',
        'a list item is named by its type, not its index',
      );

      await click('[data-test-contains-many="dates"] [data-test-add-new]');
      await fillIn(
        '[data-test-contains-many="dates"] [data-test-item="3"] input',
        '2022-06-01',
      );
      assert
        .dom('[data-test-contains-many="dates"] [data-test-item]')
        .exists({ count: 4 });
      assert
        .dom('[data-test-output="dates"]')
        .hasText('2022-05-12 2022-05-11 2021-05-13 2022-06-01');

      await click('[data-test-contains-many="dates"] [data-test-remove="1"]');
      await click('[data-test-contains-many="dates"] [data-test-remove="2"]'); // note: after removing index=1, the previous indexes of the following items have shifted by 1
      assert
        .dom('[data-test-contains-many="dates"] [data-test-item]')
        .exists({ count: 2 });
      assert.dom('[data-test-output="dates"]').hasText('2022-05-12 2021-05-13');

      await fillIn(
        '[data-test-contains-many="dates"] [data-test-item="1"] input',
        '2022-04-10',
      );
      assert.dom('[data-test-output]').hasText('2022-05-12 2022-04-10');

      assert
        .dom('[data-test-contains-many="appointments"] [data-test-item]')
        .exists({ count: 2 });
      const firstAppointment =
        '[data-test-contains-many="appointments"] [data-test-item="0"]';
      assert
        .dom(`${firstAppointment} [data-test-datetime-field-editor]`)
        .hasValue('2022-05-13');
      const firstAppointmentTime = () =>
        Array.from(
          document.querySelectorAll(
            `${firstAppointment} [data-test-datetime-field-time] [data-segment]`,
          ),
          (segment) => segment.textContent?.trim(),
        );
      assert.deepEqual(firstAppointmentTime(), ['01', '00', 'PM']);
      assert
        .dom('[data-test-output="appointments"]')
        .hasText('2022-05-13 2021-05-30');

      await fillIn(
        `${firstAppointment} [data-test-datetime-field-editor]`,
        '2022-05-01',
      );
      assert
        .dom('[data-test-output="appointments"]')
        .hasText('2022-05-01 2021-05-30');
      assert.deepEqual(
        firstAppointmentTime(),
        ['01', '00', 'PM'],
        'a new date keeps the time',
      );
    });

    test('nested linksToMany field items in a compound field render in atom layout', async function (assert) {
      class Country extends CardDef {
        @field countryName = contains(StringField);
        @field flag = contains(StringField);
        @field cardTitle = contains(StringField, {
          computeVia: function (this: Country) {
            return `${this.flag} ${this.countryName}`;
          },
        });
        static embedded = class Embedded extends Component<typeof this> {
          <template><@fields.countryName /></template>
        };
      }

      class Traveler extends FieldDef {
        @field travelerName = contains(StringField);
        @field countriesVisited = linksToMany(Country);
      }

      class ContactCard extends CardDef {
        @field name = contains(StringField);
        @field traveler = contains(Traveler);
        @field traveler2 = contains(Traveler);
        @field favoritePlaces = linksToMany(Country);
      }

      tagTestModuleExports(`${testRealmURL}test-cards`, {
        Country,
        ContactCard,
      });

      let us = new Country({ countryName: 'United States', flag: '🇺🇸' });
      let canada = new Country({ countryName: 'Canada', flag: '🇨🇦' });
      let brazil = new Country({ countryName: 'Brazil', flag: '🇧🇷' });

      await saveCard(us, `${testRealmURL}Country/us`, loader);
      await saveCard(canada, `${testRealmURL}Country/canada`, loader);
      await saveCard(brazil, `${testRealmURL}Country/brazil`, loader);

      let card = new ContactCard({
        name: 'Marcelius Wilde',
        traveler: new Traveler({
          travelerName: 'Mama Leone',
          countriesVisited: [us, canada, brazil],
        }),
        traveler2: new Traveler({ travelerName: 'Papa Leone' }),
        favoritePlaces: [brazil, us, canada],
      });

      await renderCard(loader, card, 'edit');
      await percySnapshot(assert);

      assert.dom('[data-test-field="name"] input').hasValue('Marcelius Wilde');
      assert
        .dom(
          '[data-test-field="traveler"] [data-test-field="travelerName"] input',
        )
        .hasValue('Mama Leone');

      assert
        .dom(
          '[data-test-links-to-many="countriesVisited"] [data-test-pills] [data-test-pill-item] [data-test-card-format="atom"]',
        )
        .exists('atom layout is rendered');
      assert
        .dom(
          '[data-test-links-to-many="countriesVisited"] [data-test-pills] [data-test-pill-item] [data-test-card-format="atom"]',
        )
        .hasClass('atom-format', 'field has correct class');

      assert
        .dom('[data-test-field="countriesVisited"] [data-test-pill-item]')
        .exists({ count: 3 });
      assert.dom('[data-test-pill-item="0"]').hasText('🇺🇸 United States');
      assert.dom('[data-test-pill-item="1"]').hasText('🇨🇦 Canada');
      assert
        .dom(
          '[data-test-links-to-many="countriesVisited"] [data-test-pills] [data-test-remove="1"]',
        )
        .hasAttribute(
          'aria-label',
          'Remove Countries Visited, item 2',
          'each pill names the item its remove button acts on',
        );

      assert
        .dom(
          '[data-test-field="traveler2"] [data-test-field="travelerName"] input',
        )
        .hasValue('Papa Leone');

      assert
        .dom(
          '[data-test-field="favoritePlaces"] [data-test-links-to-many="favoritePlaces"]',
        )
        .exists('top level linksToMany field is in edit format');
    });

    test('can get a queryable value for a field', async function (assert) {
      class TestField extends FieldDef {
        static [primitive]: TestShape;
        static [queryableValue](value: TestShape) {
          return value.firstName;
        }
      }

      assert.strictEqual(
        getQueryableValue(TestField, { firstName: 'Van Gogh', age: 6 }),
        'Van Gogh',
        'The queryable value from user supplied data is correct (string)',
      );
      assert.strictEqual(
        getQueryableValue(TestField, { firstName: 1, age: 6 }),
        1,
        'The queryable value from user supplied data is correct (number)',
      );
      assert.true(
        getQueryableValue(TestField, { firstName: true, age: 6 }),
        'The queryable value from user supplied data is correct (boolean)',
      );
      assert.strictEqual(
        getQueryableValue(TestField, { firstName: undefined, age: 6 }),
        undefined,
        'The queryable value from user supplied data is correct (undefined)',
      );
      assert.strictEqual(
        getQueryableValue(TestField, { firstName: null, age: 6 }),
        null,
        'The queryable value from user supplied data is correct (null)',
      );
      assert.deepEqual(
        getQueryableValue(TestField, { firstName: ['a'], age: 6 }),
        ['a'],
        'The queryable value from user supplied data is correct (string[])',
      );
      assert.deepEqual(
        getQueryableValue(TestField, { firstName: [1], age: 6 }),
        [1],
        'The queryable value from user supplied data is correct (number[])',
      );
      assert.deepEqual(
        getQueryableValue(TestField, { firstName: [true], age: 6 }),
        [true],
        'The queryable value from user supplied data is correct (boolean[])',
      );
      assert.deepEqual(
        getQueryableValue(TestField, { firstName: [null], age: 6 }),
        [null],
        'The queryable value from user supplied data is correct (null[])',
      );
      assert.deepEqual(
        getQueryableValue(TestField, { firstName: [undefined], age: 6 }),
        [undefined],
        'The queryable value from user supplied data is correct (undefined[])',
      );
    });

    test('queryable value for a field defaults to current field value when not specified', async function (assert) {
      class StringField extends FieldDef {
        static [primitive]: string;
      }

      assert.strictEqual(
        getQueryableValue(StringField, 'Van Gogh'),
        'Van Gogh',
        'The queryable value from user supplied data is correct',
      );
    });

    test('throws when card returns non-scalar queryable value from "queryableValue" function', async function (assert) {
      class TestField1 extends FieldDef {
        static [primitive]: TestShape;
        static [queryableValue](_value: TestShape) {
          return { notAScalar: true };
        }
      }
      assert.throws(
        () =>
          getQueryableValue(TestField1, {
            firstName: 'Mango',
            lastName: 'Abdel-Rahman',
          }),
        /expected queryableValue for field type TestField1 to be scalar/,
      );

      class TestField2 extends FieldDef {
        static [primitive]: TestShape;
        static [queryableValue](_value: TestShape) {
          return [{ notAScalar: true }];
        }
      }
      assert.throws(
        () =>
          getQueryableValue(TestField2, {
            firstName: 'Mango',
            lastName: 'Abdel-Rahman',
          }),
        /expected queryableValue for field type TestField2 to be scalar/,
      );
    });

    test('throws when card returns non-scalar queryable value when there is no "queryableValue" function', async function (assert) {
      class TestField extends FieldDef {
        static [primitive]: TestShape;
      }
      assert.throws(
        () =>
          getQueryableValue(TestField, {
            firstName: 'Mango',
            lastName: 'Abdel-Rahman',
          }),
        /expected queryableValue for field type TestField to be scalar/,
      );
    });

    test('Provide field descriptions', async function (assert) {
      class Pet extends CardDef {
        @field firstName = contains(StringField, {
          description: 'The name of the pet',
        });
      }

      class Guest extends CardDef {
        @field name = contains(StringField, {
          description: 'The name of the guest',
        });
        @field additionalGuestCount = contains(NumberField, {
          description: 'The number of additional guests coming in this party',
        });
      }

      class Hometown extends FieldDef {
        @field city = contains(StringField, {
          description: 'The city where the person was born',
        });
        @field country = contains(StringField, {
          description: 'The country where the person was born',
        });
      }

      class Person extends CardDef {
        @field hometown = contains(Hometown, {
          description: 'The place where the person was born',
        });
        @field languagesSpoken = containsMany(StringField, {
          description: 'The languages the person speaks',
        });
        @field pet = linksTo(Pet, {
          description: "The person's pet",
        });
        @field guests = linksToMany(Guest, {
          description: 'The people the person has invited over',
        });
      }

      assert.strictEqual(
        getFieldDescription(Person, 'hometown'),
        'The place where the person was born',
        'getFieldDescription works for class',
      );

      assert.strictEqual(
        getFieldDescription(new Person(), 'hometown'),
        'The place where the person was born',
        'getFieldDescription works for instance',
      );

      class Employee extends Person {}

      assert.strictEqual(
        getFieldDescription(Employee, 'hometown'),
        'The place where the person was born',
        'getFieldDescription works for subclasses',
      );

      assert.strictEqual(
        getFieldDescription(new Employee(), 'hometown'),
        'The place where the person was born',
        'getFieldDescription works for subclass instances',
      );
    });

    test('ReadOnlyField wont display input field', async function (assert) {
      class Person extends CardDef {
        @field readOnlyField = contains(ReadOnlyField);
        @field name = contains(StringField);

        static isolated = class Isolated extends Component<typeof this> {
          <template>
            {{@model.readOnlyField}}
            {{@model.name}}
          </template>
        };
      }

      let person = new Person({ readOnlyField: 'Test', name: 'Mango' });
      await renderCard(loader, person, 'edit');
      assert.dom('[data-test-field="name"] input').exists({ count: 1 });
      assert
        .dom('[data-test-field="readOnlyField"] input')
        .exists({ count: 0 });
    });

    test('the url edit reports an entry that is not a URL and stores it as typed', async function (assert) {
      class Bookmark extends CardDef {
        @field link = contains(UrlField);
      }
      tagTestModuleExports(`${testRealmURL}test-cards`, { Bookmark });
      let bookmark = new Bookmark({ link: 'https://example.com' });

      await renderCard(loader, bookmark, 'edit');
      let input = '[data-test-field="link"] [data-test-url-input]';
      let message =
        '[data-test-field="link"] [data-test-pretui-text-control-error]';
      assert.dom(message).doesNotExist('a valid URL shows no message');
      assert
        .dom(input)
        .doesNotHaveAttribute(
          'aria-describedby',
          'a valid URL points at no message',
        );

      await fillIn(input, 'example dot com');
      assert
        .dom(message)
        .doesNotExist('an entry is not flagged while it is typed');
      await triggerEvent(input, 'blur');
      assert
        .dom(message)
        .hasText('Enter a valid URL, such as https://example.com.');
      assert
        .dom('[data-test-field="link"] [aria-live="polite"]')
        .hasText(
          'Enter a valid URL, such as https://example.com.',
          'the error is announced',
        );
      assert.dom(input).hasAttribute('aria-invalid', 'true');
      assert
        .dom(input)
        .hasAttribute(
          'aria-describedby',
          document.querySelector(message)!.id,
          'the message describes the input',
        );
      assert.strictEqual(bookmark.link, 'example dot com');

      await fillIn(input, 'https://example.org/a');
      assert.dom(message).doesNotExist('the message goes once the URL parses');
      assert.strictEqual(bookmark.link, 'https://example.org/a');
    });

    test('picking a phone number type stores its label and index', async function (assert) {
      class Contact extends CardDef {
        @field phone = contains(ContactPhoneNumber);
      }
      tagTestModuleExports(`${testRealmURL}test-cards`, { Contact });
      let contact = new Contact({ phone: new ContactPhoneNumber() });

      await renderCard(loader, contact, 'edit');
      let trigger =
        '[data-test-phone-number-type] [data-test-pretui-select-trigger]';
      await click(trigger);
      let work = Array.from(
        document.querySelectorAll(
          "[role='listbox'] [data-test-pretui-select-option]",
        ),
      ).find((option) => option.textContent?.trim() === 'Work');
      assert.ok(work, 'the list offers each type');
      await click(work!);

      assert.strictEqual(contact.phone.type.label, 'Work');
      assert.strictEqual(contact.phone.type.index, 2);
      assert.dom(trigger).hasText('Work');
    });

    test('default value of BooleanField must be false', async function (assert) {
      class Attendance extends FieldDef {
        @field name = contains(StringField);
        @field isPresent = contains(BooleanField);
      }

      class AttendanceRecord extends CardDef {
        @field attandances = containsMany(Attendance);
      }

      let attendanceRecord = new AttendanceRecord();
      await renderCard(loader, attendanceRecord, 'edit');
      await click(
        '[data-test-contains-many="attandances"] [data-test-add-new]',
      );
      assert.dom('[data-test-field="name"] input').hasValue('');
      assert
        .dom('[data-test-boolean-switch="isPresent"]')
        .hasAttribute('aria-checked', 'false');
      assert.false(
        attendanceRecord.attandances[0].isPresent,
        'a new boolean field holds false, not null',
      );
    });
  });
});

async function testString(label: string) {
  return class TestString extends FieldDef {
    static [primitive]: string;
    static embedded = class Embedded extends Component<typeof this> {
      <template>
        <em data-test={{label}}>{{@model}}</em>
      </template>
    };
  };
}

function base64ToBlob(base64: string, mimeType: string) {
  // Decode Base64 to binary
  let binaryString = atob(base64);

  // Convert binary to ArrayBuffer
  let arrayBuffer = new ArrayBuffer(binaryString.length);
  let uint8Array = new Uint8Array(arrayBuffer);
  for (let i = 0; i < binaryString.length; i++) {
    uint8Array[i] = binaryString.charCodeAt(i);
  }

  // Create Blob from ArrayBuffer
  let blob = new Blob([arrayBuffer], { type: mimeType });
  return blob;
}

interface TestShape {
  firstName: string;
  age: number;
}

function fittedViewDriver() {
  class FitedViewDriver extends CardDef {
    @field card = linksTo(CardDef);
    static isolated = class Isolated extends Component<typeof this> {
      <template>
        {{! template-lint-disable no-inline-styles }}
        <div class='group'>
          <div class='header'>Aspect ratio &lt;= 1.0</div>
          <div class='item'>
            <div class='desc'>AR 1.0: 226px x 226px</div>
            <div
              data-test-driver
              class='card'
              style='width: 226px; height: 226px'
            >
              <@fields.card @format='fitted' />
            </div>
          </div>
          <div class='item'>
            <div class='desc'>AR 0.73: 164px x 224px</div>
            <div class='card' style='width: 164px; height: 224px'>
              <@fields.card @format='fitted' />
            </div>
          </div>
          <div class='item'>
            <div class='desc'>AR 0.91: 164px x 180px</div>
            <div class='card' style='width: 164px; height: 180px'>
              <@fields.card @format='fitted' />
            </div>
          </div>
          <div class='item'>
            <div class='desc'>AR 0.95: 140px x 148px</div>
            <div class='card' style='width: 140px; height: 148px'>
              <@fields.card @format='fitted' />
            </div>
          </div>
          <div class='item'>
            <div class='desc'>AR 0.94: 120px x 128px</div>
            <div class='card' style='width: 120px; height: 128px'>
              <@fields.card @format='fitted' />
            </div>
          </div>
          <div class='item'>
            <div class='desc'>AR 0.85: 100px x 118px</div>
            <div class='card' style='width: 100px; height: 118px'>
              <@fields.card @format='fitted' />
            </div>
          </div>
          <div class='item'>
            <div class='desc'>AR 0.2: 100px x 500px</div>
            <div class='card' style='width: 100px; height: 500px'>
              <@fields.card @format='fitted' />
            </div>
          </div>
        </div>

        <div class='group'>
          <div class='header'>1.0 &lt; Aspect ratio &lt; 2.0</div>
          <div class='item'>
            <div class='desc'>AR 1.9: 151px x 78px</div>
            <div class='card' style='width: 151px; height: 78px'>
              <@fields.card @format='fitted' />
            </div>
          </div>
          <div class='item'>
            <div class='desc'>AR 1.99: 300px x 151px</div>
            <div class='card' style='width: 300px; height: 151px'>
              <@fields.card @format='fitted' />
            </div>
          </div>
          <div class='item'>
            <div class='desc'>AR 1.66: 300px x 180px</div>
            <div class='card' style='width: 300px; height: 180px'>
              <@fields.card @format='fitted' />
            </div>
          </div>
        </div>

        <div class='group'>
          <div class='header'>Aspect ratio &gt; 2.0</div>
          <div class='item'>
            <div class='desc'>AR 3.4: 100px x 29px</div>
            <div class='card' style='width: 100px; height: 29px'>
              <@fields.card @format='fitted' />
            </div>
          </div>
          <div class='item'>
            <div class='desc'>AR 2.6: 150px x 58px</div>
            <div class='card' style='width: 150px; height: 58px'>
              <@fields.card @format='fitted' />
            </div>
          </div>
          <div class='item'>
            <div class='desc'>AR 3.9: 226px x 58px</div>
            <div class='card' style='width: 226px; height: 58px'>
              <@fields.card @format='fitted' />
            </div>
          </div>
          <div class='item'>
            <div class='desc'>AR 2.6: 300px x 115px</div>
            <div class='card' style='width: 300px; height: 115px'>
              <@fields.card @format='fitted' />
            </div>
          </div>
        </div>

        <style scoped>
          .card {
            /* this is how a border would appear around a card.
             note that a card is not supposed to draw its own border
          */
            box-shadow: 0 0 0 1px var(--boxel-light-500);
            overflow: hidden;
            border-radius: var(--boxel-border-radius);
          }
          .group {
            margin: 2rem;
          }
          .header {
            font: 600 var(--boxel-font-lg);
          }
          .item {
            padding-bottom: 1rem;
          }
          .desc {
            padding-top: 1rem;
          }
        </style>
      </template>
    };
  }

  return FitedViewDriver;
}
