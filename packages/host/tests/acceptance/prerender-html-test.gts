import { visit } from '@ember/test-helpers';

import { getService } from '@universal-ember/test-support';

import { module, test } from 'qunit';

import type {
  RenderRouteOptions,
  RenderError,
} from '@cardstack/runtime-common';

import {
  setupLocalIndexing,
  setupOnSave,
  testRealmURL,
  setupAcceptanceTestRealm,
  SYSTEM_CARD_FIXTURE_CONTENTS,
  capturePrerenderResult,
  type TestContextWithSave,
} from '../helpers';

import { setupMockMatrix } from '../helpers/mock-matrix';
import { setupApplicationTest } from '../helpers/setup';

module('Acceptance | prerender | html', function (hooks) {
  setupApplicationTest(hooks);
  setupLocalIndexing(hooks);
  setupOnSave(hooks);

  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: '@testuser:localhost',
  });

  const DEFAULT_RENDER_OPTIONS_SEGMENT = encodeURIComponent(
    JSON.stringify({ clearCache: true } as RenderRouteOptions),
  );
  const renderPath = (url: string, suffix: string, nonce = 0) =>
    `/render/${encodeURIComponent(
      url,
    )}/${nonce}/${DEFAULT_RENDER_OPTIONS_SEGMENT}${suffix}`;

  hooks.beforeEach(async function () {
    // these tests result in a really large index definitions object because of all the
    // circularity, so to speed up the tests we prune the definitions object as we don't
    // really care about it.
    (globalThis as any).__boxel_definitions_recursing_depth = 0;
    (globalThis as any).__doNotSuppressRenderRouteError = true;
    let loader = getService('loader-service').loader;
    let cardApi: typeof import('@cardstack/base/card-api');
    cardApi = await loader.import('@cardstack/base/card-api');

    let {
      field,
      contains,
      containsMany,
      linksTo,
      linksToMany,
      CardDef,
      FieldDef,
      StringField,
      Component,
    } = cardApi;

    class PetLicense extends FieldDef {
      static displayName = 'Pet License';
      @field city = contains(StringField);
      @field owner = linksTo(() => Person);
      static embedded = class Embedded extends Component<typeof PetLicense> {
        <template>
          <@fields.city />
          <@fields.owner />
        </template>
      };
    }

    class EmergencyContacts extends FieldDef {
      @field notes = contains(StringField);
      @field contacts = linksToMany(() => Person);
      static embedded = class Embedded extends Component<
        typeof EmergencyContacts
      > {
        <template>
          <@fields.notes />
          <@fields.contacts />
        </template>
      };
    }

    class PetSitter extends FieldDef {
      @field phone = contains(StringField);
      @field sitter = linksTo(() => Person);
      static embedded = class Embedded extends Component<typeof PetSitter> {
        <template>
          <@fields.sitter />
          <@fields.phone />
        </template>
      };
    }

    class PetClique extends FieldDef {
      @field name = contains(StringField);
      @field members = linksToMany(() => Pet);
      static embedded = class Embedded extends Component<typeof PetClique> {
        <template>
          <@fields.name />
          <@fields.members />
        </template>
      };
    }

    class Pet extends CardDef {
      static displayName = 'Pet';
      @field name = contains(StringField);
      @field petFriend = linksTo(() => Pet);
      @field license = contains(PetLicense);
      @field emergencyContacts = contains(EmergencyContacts);
      @field sitters = containsMany(PetSitter);
      @field cliques = containsMany(PetClique);
      @field cardTitle = contains(StringField, {
        computeVia(this: Pet) {
          return `${this.name}`;
        },
      });
      @field friendName = contains(StringField, {
        computeVia(this: Pet) {
          return this.petFriend?.name;
        },
      });
      @field friendOfFriend = linksTo(() => Pet, {
        computeVia(this: Pet) {
          return this.petFriend?.petFriend;
        },
      });
      static embedded = class Embedded extends Component<typeof Pet> {
        <template>
          Pet component
          <div data-test-card-title>
            <@fields.name />
          </div>
        </template>
      };
    }

    class Cat extends Pet {
      static displayName = 'Cat';
      @field aliases = containsMany(StringField);
      static embedded = class Embedded extends Component<typeof Cat> {
        <template>
          Cat component
          <div data-test-card-title>
            <@fields.name />
          </div>
        </template>

        static head = class Head extends Component<typeof Cat> {
          <template>
            <title>{{@fields.name}}</title>
          </template>
        };
      };
    }

    class Person extends CardDef {
      static displayName = 'Person';
      @field name = contains(StringField);
      @field pets = linksToMany(() => Pet);
      @field friends = linksToMany(() => Person);
      @field cardTitle = contains(StringField, {
        computeVia(this: Person) {
          return this.name;
        },
      });
      @field numberOfPets = contains(StringField, {
        computeVia(this: Person) {
          return String(this.pets ? this.pets.length : 0);
        },
      });
      @field friendsOfFriend = linksToMany(() => Person, {
        computeVia(this: Person) {
          if (Array.isArray(this.friends) && this.friends.length > 0) {
            // Per-slot access is `Card | undefined`: a not-loaded/broken first
            // slot reads as `undefined`, so optional-chain before traversing.
            return this.friends[0]?.friends;
          }
          return [];
        },
      });
    }

    // A card whose fitted template carries a `@container fitted-card` query, so
    // a test can prove the query evaluates against the envelope box's size: the
    // probe is red only once the fitted-card container is ≥ 200px wide.
    class Boxed extends CardDef {
      static displayName = 'Boxed';
      @field name = contains(StringField);
      static fitted = class Fitted extends Component<typeof Boxed> {
        <template>
          <div class='probe' data-test-probe><@fields.name /></div>
          <style scoped>
            .probe {
              color: rgb(1, 1, 1);
            }
            @container fitted-card (min-width: 200px) {
              .probe {
                color: rgb(255, 0, 0);
              }
            }
          </style>
        </template>
      };
    }

    // A card whose instance sits beside its module under the same name, so
    // the instance's extensionless id also names the module.
    class Greeting extends CardDef {
      static displayName = 'Greeting';
      @field message = contains(StringField);
    }

    await setupAcceptanceTestRealm({
      mockMatrixUtils,
      contents: {
        ...SYSTEM_CARD_FIXTURE_CONTENTS,
        'Greeting/greeting.gts': { Greeting },
        'Greeting/greeting.json': {
          data: {
            attributes: { message: 'Hello from the instance' },
            meta: { adoptsFrom: { module: './greeting', name: 'Greeting' } },
          },
        },
        'person.gts': { Person },
        'pet.gts': { Pet },
        'cat.gts': { Cat },
        'boxed.gts': { Boxed },
        'Boxed/one.json': {
          data: {
            attributes: { name: 'Boxy' },
            meta: { adoptsFrom: { module: '../boxed', name: 'Boxed' } },
          },
        },
        'broken.gts': 'export const Broken = ;',
        'broken.json': {
          data: {
            meta: {
              adoptsFrom: {
                module: './broken',
                name: 'Broken',
              },
            },
          },
        },
        'with space.json': {
          data: {
            meta: {
              adoptsFrom: {
                module: './broken',
                name: 'Broken',
              },
            },
          },
        },
        'Pet/mango.json': {
          data: {
            attributes: { name: 'Mango' },
            relationships: {
              petFriend: {
                links: {
                  self: './vangogh',
                },
              },
            },
            meta: {
              adoptsFrom: {
                module: '../pet',
                name: 'Pet',
              },
            },
          },
        },
        'Pet/vangogh.json': {
          data: {
            attributes: { name: 'Van Gogh' },
            relationships: {
              petFriend: {
                links: {
                  self: '../Cat/paper',
                },
              },
            },
            meta: {
              adoptsFrom: {
                module: '../pet',
                name: 'Pet',
              },
            },
          },
        },
        'Pet/pet-a.json': {
          data: {
            attributes: { name: 'Allen' },
            relationships: {
              petFriend: {
                links: {
                  self: './pet-b',
                },
              },
            },
            meta: {
              adoptsFrom: {
                module: '../pet',
                name: 'Pet',
              },
            },
          },
        },
        'Pet/pet-b.json': {
          data: {
            attributes: { name: 'Beatrice' },
            relationships: {
              petFriend: {
                links: {
                  self: './pet-a',
                },
              },
            },
            meta: {
              adoptsFrom: {
                module: '../pet',
                name: 'Pet',
              },
            },
          },
        },
        'Pet/pet-c.json': {
          data: {
            attributes: { name: 'Clive', license: { city: 'Scarsdale' } },
            relationships: {
              'license.owner': {
                links: {
                  self: '../Person/hassan',
                },
              },
            },
            meta: {
              adoptsFrom: {
                module: '../pet',
                name: 'Pet',
              },
            },
          },
        },
        'Pet/pet-d.json': {
          data: {
            attributes: {
              name: 'Delancy',
              emergencyContacts: { notes: 'Very timid' },
            },
            relationships: {
              'emergencyContacts.contacts.0': {
                links: {
                  self: '../Person/jade',
                },
              },
              'emergencyContacts.contacts.1': {
                links: {
                  self: '../Person/germaine',
                },
              },
            },
            meta: {
              adoptsFrom: {
                module: '../pet',
                name: 'Pet',
              },
            },
          },
        },
        'Pet/pet-e.json': {
          data: {
            attributes: {
              name: 'Erskine',
              sitters: [{ phone: '01234' }, { phone: '56789' }],
            },
            relationships: {
              'sitters.0.sitter': {
                links: {
                  self: '../Person/jade',
                },
              },
              'sitters.1.sitter': {
                links: {
                  self: '../Person/germaine',
                },
              },
            },
            meta: {
              adoptsFrom: {
                module: '../pet',
                name: 'Pet',
              },
            },
          },
        },
        'Pet/pet-f.json': {
          data: {
            attributes: {
              name: 'Ferdinand',
              cliques: [{ name: 'Ball Fetchers' }, { name: 'Power Nappers' }],
            },
            relationships: {
              'cliques.0.members.0': {
                links: {
                  self: './pet-a',
                },
              },
              'cliques.0.members.1': {
                links: {
                  self: './pet-b',
                },
              },
              'cliques.1.members.0': {
                links: {
                  self: './pet-c',
                },
              },
              'cliques.1.members.1': {
                links: {
                  self: './pet-d',
                },
              },
            },
            meta: {
              adoptsFrom: {
                module: '../pet',
                name: 'Pet',
              },
            },
          },
        },
        'Pet/pet-g.json': {
          data: {
            attributes: {
              name: 'Gregory',
              friendId: `${testRealmURL}Pet/mango`,
            },
            meta: {
              adoptsFrom: {
                module: '../pet',
                name: 'Pet',
              },
            },
          },
        },
        'Cat/paper.json': {
          data: {
            attributes: {
              name: 'Paper',
              aliases: ['Satan', "Satan's Mistress"],
            },
            meta: {
              adoptsFrom: {
                module: '../cat',
                name: 'Cat',
              },
            },
          },
        },
        'Cat/molly.json': {
          data: {
            attributes: {
              name: 'Molly',
            },
            relationships: {
              petFriend: {
                links: {
                  self: './missing-link',
                },
              },
            },
            meta: {
              adoptsFrom: {
                module: '../cat',
                name: 'Cat',
              },
            },
          },
        },
        'Person/hassan.json': {
          data: {
            attributes: {
              name: 'Hassan',
            },
            relationships: {
              'pets.0': {
                links: {
                  self: '../Pet/mango',
                },
              },
              'pets.1': {
                links: {
                  self: '../Pet/vangogh',
                },
              },
            },
            meta: {
              adoptsFrom: {
                module: '../person',
                name: 'Person',
              },
            },
          },
        },
        'Person/jade.json': {
          data: {
            attributes: {
              name: 'Jade',
            },
            relationships: {
              'pets.0': {
                links: {
                  self: '../Pet/mango',
                },
              },
              'pets.1': {
                links: {
                  self: '../Pet/missing-link',
                },
              },
            },
            meta: {
              adoptsFrom: {
                module: '../person',
                name: 'Person',
              },
            },
          },
        },
        'Person/germaine.json': {
          data: {
            attributes: {
              name: 'Germaine',
            },
            relationships: {
              'friends.0': {
                links: {
                  self: './queenzy',
                },
              },
              'friends.1': {
                links: {
                  self: './hassan',
                },
              },
            },
            meta: {
              adoptsFrom: {
                module: '../person',
                name: 'Person',
              },
            },
          },
        },
        'Person/queenzy.json': {
          data: {
            attributes: {
              name: 'Queenzy',
            },
            relationships: {
              'friends.0': {
                links: {
                  self: './germaine',
                },
              },
              'friends.1': {
                links: {
                  self: './hassan',
                },
              },
            },
            meta: {
              adoptsFrom: {
                module: '../person',
                name: 'Person',
              },
            },
          },
        },
      },
    });
  });

  hooks.afterEach(function () {
    delete (globalThis as any).__boxelRenderContext;
    delete (globalThis as any).__boxel_definitions_recursing_depth;
    delete (globalThis as any).__doNotSuppressRenderRouteError;
  });

  test('prerender isolated html', async function (assert) {
    let url = `${testRealmURL}Cat/paper.json`;
    await visit(renderPath(url, '/html/isolated/0'));
    assert
      .dom(
        `[data-test-card="${testRealmURL}Cat/paper"][data-test-card-format="isolated"] [data-test-field="cardInfo-name"]`,
      )
      .containsText('Paper', 'isolated format is rendered');
  });

  test('prerender embedded html', async function (assert) {
    let url = `${testRealmURL}Cat/paper.json`;
    await visit(renderPath(url, '/html/embedded/0'));
    assert
      .dom(
        `[data-test-card="${testRealmURL}Cat/paper"][data-test-card-format="embedded"] [data-test-card-title]`,
      )
      .containsText('Paper', 'embedded format is rendered');
    assert
      .dom(
        `[data-test-card="${testRealmURL}Cat/paper"][data-test-card-format="embedded"]`,
      )
      .includesText('Cat component', 'html renders default type component');
  });

  test('prerender atom html', async function (assert) {
    let url = `${testRealmURL}Cat/paper.json`;
    await visit(renderPath(url, '/html/atom/0'));
    assert
      .dom(
        `[data-test-card="${testRealmURL}Cat/paper"][data-test-card-format="atom"]`,
      )
      .containsText('Paper', 'atom format is rendered');
  });

  test('prerender head html', async function (assert) {
    let url = `${testRealmURL}Cat/paper.json`;
    await visit(renderPath(url, '/html/head/0'));
    assert.dom(`title`).containsText('Paper', 'head format is rendered');
    assert.dom('meta[property="og:title"]').hasAttribute('content', 'Paper');
  });

  test('prerender fitted html', async function (assert) {
    let url = `${testRealmURL}Cat/paper.json`;
    await visit(renderPath(url, '/html/fitted/0'));
    assert
      .dom(
        `[data-test-card="${testRealmURL}Cat/paper"][data-test-card-format="fitted"] [data-test-card-title]`,
      )
      .containsText('Paper', 'fitted format is rendered');
    assert
      .dom(
        `[data-test-card="${testRealmURL}Cat/paper"][data-test-card-format="fitted"] [data-test-card-display-name]`,
      )
      .containsText('Cat', 'fitted format renders at default type level');
  });

  test('fitted render wraps the card in a fixed-size envelope box', async function (assert) {
    let url = `${testRealmURL}Cat/paper.json`;
    await visit(
      renderPath(url, '/html/fitted/0?envelopeWidth=250&envelopeHeight=275'),
    );
    let box = document.querySelector(
      '[data-render-envelope]',
    ) as HTMLElement | null;
    assert.ok(box, 'envelope box is rendered');
    // The box is a 250×275 border-box.
    assert.strictEqual(box!.offsetWidth, 250, 'box is 250px wide');
    assert.strictEqual(box!.offsetHeight, 275, 'box is 275px tall');
    assert.strictEqual(
      getComputedStyle(box!).overflow,
      'hidden',
      'box clips the card',
    );

    // The fitted card fills the box and establishes the fitted-card container.
    let fitted = box!.querySelector(
      `[data-test-card-format="fitted"]`,
    ) as HTMLElement | null;
    assert.ok(fitted, 'fitted card renders inside the box');
    let cs = getComputedStyle(fitted!);
    assert.strictEqual(
      cs.containerName,
      'fitted-card',
      'fitted wrapper names the fitted-card container',
    );
    assert.strictEqual(
      cs.containerType,
      'size',
      'fitted wrapper is a size container',
    );
    assert.strictEqual(
      fitted!.offsetWidth,
      250,
      'fitted card fills the box width',
    );
    assert.strictEqual(
      fitted!.offsetHeight,
      275,
      'fitted card fills the box height',
    );
  });

  test('@container fitted queries fire against the envelope size', async function (assert) {
    let url = `${testRealmURL}Boxed/one.json`;
    // 250px-wide envelope: the fitted-card container is ≥ 200px, so the probe's
    // `@container (min-width: 200px)` rule wins and turns it red.
    await visit(
      renderPath(url, '/html/fitted/0?envelopeWidth=250&envelopeHeight=275'),
    );
    let wideProbe = document.querySelector(
      '[data-test-probe]',
    ) as HTMLElement | null;
    assert.ok(wideProbe, 'probe renders in the wide envelope');
    assert.strictEqual(
      getComputedStyle(wideProbe!).color,
      'rgb(255, 0, 0)',
      'container query fires at 250px: probe is red',
    );

    // 150px-wide envelope on a fresh nonce: below the 200px breakpoint, so the
    // base (non-red) rule applies — proving the query tracks the envelope size.
    await visit(
      renderPath(url, '/html/fitted/0?envelopeWidth=150&envelopeHeight=170', 1),
    );
    let narrowProbe = document.querySelector(
      '[data-test-probe]',
    ) as HTMLElement | null;
    assert.ok(narrowProbe, 'probe renders in the narrow envelope');
    assert.strictEqual(
      getComputedStyle(narrowProbe!).color,
      'rgb(1, 1, 1)',
      'container query does not fire at 150px: probe is not red',
    );
  });

  test('prerenders a card by its extensionless id when its module shares that path', async function (assert) {
    // A capture renders a card by its id, which has no `.json`. Resolved as a
    // file, `Greeting/greeting` names the module `Greeting/greeting.gts` first,
    // so the render must read the instance file rather than the bare id.
    let url = `${testRealmURL}Greeting/greeting`;
    await visit(renderPath(url, '/html/isolated/0'));
    let { status, value } = await capturePrerenderResult('innerHTML');
    assert.strictEqual(status, 'ready', 'the render reaches ready');
    assert.ok(
      value.includes('Hello from the instance'),
      `the instance's field renders in isolated HTML: ${value.slice(0, 500)}`,
    );
  });

  test('prerender icon html', async function (assert) {
    let url = `${testRealmURL}Cat/paper.json`;
    await visit(renderPath(url, '/icon'));
    assert.dom('[data-prerender] > svg').exists('icon rendered');
  });

  test('prerender ancestor html', async function (assert) {
    let url = `${testRealmURL}Cat/paper.json`;
    await visit(renderPath(url, '/html/embedded/1'));
    assert
      .dom(
        `[data-test-card="${testRealmURL}Cat/paper"][data-test-card-format="embedded"]`,
      )
      .includesText('Pet component', 'html renders ancestor component');
  });

  test('can prerender instance with contains field', async function (assert) {
    let url = `${testRealmURL}Pet/vangogh.json`;
    await visit(renderPath(url, '/html/isolated/0'));
    let { value } = await capturePrerenderResult('innerHTML');
    assert.ok(
      /data-test-field="name"?.*Van Gogh/s.test(value),
      'failed to find "Van Gogh" field value in isolated HTML',
    );
  });

  test('can prerender instance with containsMany field', async function (assert) {
    let url = `${testRealmURL}Cat/paper.json`;
    await visit(renderPath(url, '/html/isolated/0'));
    let { value } = await capturePrerenderResult('innerHTML');
    assert.ok(
      /data-test-field="aliases"?.*Satan?.*Satan's Mistress/s.test(value),
      `failed to find "Satan" and "Satan's Mistress" field value in isolated HTML`,
    );
  });

  test('can prerender instance with linksTo field', async function (assert) {
    let url = `${testRealmURL}Pet/mango.json`;
    await visit(renderPath(url, '/html/isolated/0'));
    let { value } = await capturePrerenderResult('innerHTML');
    assert.ok(
      /data-test-field="petFriend"?.*Van Gogh/s.test(value),
      'failed to find "Van Gogh" field value in isolated HTML',
    );
  });

  test('can prerender instance with linksToMany field', async function (assert) {
    let url = `${testRealmURL}Person/hassan.json`;
    await visit(renderPath(url, '/html/isolated/0'));
    let { value } = await capturePrerenderResult('innerHTML');
    assert.ok(
      /data-test-field="pets"?.*Mango?.*Van Gogh/s.test(value),
      'failed to find "Mango" and "Van Gogh" field values in isolated HTML',
    );
  });

  test('prerender renders the broken-link placeholder inline for a missing linksTo target', async function (assert) {
    let url = `${testRealmURL}Cat/molly.json`;
    await visit(renderPath(url, '/html/isolated/0'));
    let { status, value } = await capturePrerenderResult('innerHTML');
    assert.strictEqual(
      status,
      'ready',
      'a missing linksTo target no longer demotes the prerender to an error — the broken slot renders the placeholder, the entry indexes cleanly',
    );
    assert.ok(
      /data-test-broken-link-template/.test(value),
      `isolated HTML contains the broken-link placeholder, got: ${value.slice(0, 400)}`,
    );
    assert.ok(
      /data-test-broken-link-state="not-found"/.test(value),
      'placeholder is in the not-found state',
    );
    assert.ok(
      value.includes(`${testRealmURL}Cat/missing-link`),
      'placeholder surfaces the missing target reference inline for diagnostics',
    );
  });

  test('prerender renders the per-element broken-link placeholder for a missing linksToMany element', async function (assert) {
    let url = `${testRealmURL}Person/jade.json`;
    await visit(renderPath(url, '/html/isolated/0'));
    let { status, value } = await capturePrerenderResult('innerHTML');
    assert.strictEqual(
      status,
      'ready',
      'a missing linksToMany element no longer demotes the prerender to an error — the broken slot renders the placeholder, the entry indexes cleanly',
    );
    assert.ok(
      /data-test-broken-link-template/.test(value),
      `isolated HTML contains the broken-link placeholder, got: ${value.slice(0, 400)}`,
    );
    assert.ok(
      /data-test-broken-link-state="not-found"/.test(value),
      'placeholder is in the not-found state',
    );
    assert.ok(
      value.includes(`${testRealmURL}Pet/missing-link`),
      'placeholder surfaces the missing element reference inline for diagnostics',
    );
  });

  test('can prerender instance with a cycle in a linksTo field', async function (assert) {
    let url = `${testRealmURL}Pet/pet-a.json`;
    await visit(renderPath(url, '/html/isolated/0'));
    let { value } = await capturePrerenderResult('innerHTML');
    assert.ok(
      /data-test-field="petFriend"?.*Beatrice/s.test(value),
      'failed to find "Beatrice" field value in isolated HTML',
    );
  });

  test('can prerender instance with a cycle in a linksToMany field', async function (assert) {
    let url = `${testRealmURL}Person/germaine.json`;
    await visit(renderPath(url, '/html/isolated/0'));
    let result = await capturePrerenderResult('innerHTML');
    if (result.status === 'error') {
      let message = result.value;
      try {
        let parsed = JSON.parse(result.value);
        if (parsed?.error?.message) {
          message = parsed.error.message;
        }
      } catch {
        // leave message as-is if not valid JSON
      }
      assert.ok(false, `prerender error: ${message}`);
    } else {
      let { value } = result;
      assert.ok(
        /data-test-field="friends"?.*Queenzy?.*Hassan/s.test(value),
        `failed to find "Queenzy" and "Hassan" field values in isolated HTML`,
      );
    }
  });

  test('can prerender instance with compound contains field that includes a linksTo field', async function (assert) {
    let url = `${testRealmURL}Pet/pet-c.json`;
    await visit(renderPath(url, '/html/isolated/0'));
    let { value } = await capturePrerenderResult('innerHTML');
    assert.ok(
      /data-test-field="license"?.*Scarsdale?.*Hassan/s.test(value),
      'failed to find "Scarsdale" and "Hassan" field values in isolated HTML',
    );
  });

  test('can prerender instance with compound contains field that includes a linksToMany field', async function (assert) {
    let url = `${testRealmURL}Pet/pet-d.json`;
    await visit(renderPath(url, '/html/isolated/0'));
    let { value } = await capturePrerenderResult('innerHTML');
    assert.ok(
      /data-test-field="emergencyContact"?.*Jade?.*Germaine/s.test(value),
      'failed to find "Jade" and "Germaine" field values in isolated HTML',
    );
  });

  test('can prerender instance with compound containsMany field that includes a linksTo field', async function (assert) {
    let url = `${testRealmURL}Pet/pet-e.json`;
    await visit(renderPath(url, '/html/isolated/0'));
    let { value } = await capturePrerenderResult('innerHTML');
    assert.ok(
      /data-test-field="sitters"?.*Jade?.*Germaine/s.test(value),
      'failed to find "Jade" and "Germaine" field values in isolated HTML',
    );
  });

  test('can prerender instance with compound containsMany field that includes a linksToMany field', async function (assert) {
    let url = `${testRealmURL}Pet/pet-f.json`;
    await visit(renderPath(url, '/html/isolated/0'));
    let { value } = await capturePrerenderResult('innerHTML');
    assert.ok(
      /data-test-field="cliques"?.*Allen?.*Beatrice?.*Clive?.*Delancy/s.test(
        value,
      ),
      'failed to find "Allen", "Beatrice", "Clive", and "Delancy" field values in isolated HTML',
    );
  });

  test('can prerender instance with computed that consumes linksTo', async function (assert) {
    let url = `${testRealmURL}Pet/mango.json`;
    await visit(renderPath(url, '/html/isolated/0'));
    let { value } = await capturePrerenderResult('innerHTML');
    assert.ok(
      /data-test-field="friendName"?.*Van Gogh/s.test(value),
      'failed to find "Van Gogh" field value in isolated HTML',
    );
  });

  test('can prerender instance with computed that consumes linksToMany', async function (assert) {
    let url = `${testRealmURL}Person/hassan.json`;
    await visit(renderPath(url, '/html/isolated/0'));
    let { value } = await capturePrerenderResult('innerHTML');
    assert.ok(
      /data-test-field="numberOfPets"?.*2/s.test(value),
      'failed to find "2" field value in isolated HTML',
    );
  });

  test('can prerender instance with computed linksTo', async function (assert) {
    let url = `${testRealmURL}Pet/mango.json`;
    await visit(renderPath(url, '/html/isolated/0'));
    let { value } = await capturePrerenderResult('innerHTML');
    assert.ok(
      /data-test-field="friendOfFriend"?.*Paper/s.test(value),
      'failed to find "Paper" field value in isolated HTML',
    );
  });

  test('can prerender instance with computed linksToMany', async function (assert) {
    let url = `${testRealmURL}Person/germaine.json`;
    await visit(renderPath(url, '/html/isolated/0'));
    let { value } = await capturePrerenderResult('innerHTML');
    assert.ok(
      /data-test-field="friendsOfFriend"?.*Germaine?.*Hassan/s.test(value),
      `failed to find "Germaine" and "Hassan" field values in isolated HTML`,
    );
  });

  test<TestContextWithSave>('does not save instances while prerendering', async function (assert) {
    this.onSave(() => {
      assert.step('persisted');
    });

    let url = `${testRealmURL}Cat/paper.json`;
    await visit(renderPath(url, '/html/isolated/0'));

    let renderModel = (globalThis as any).__renderModel;
    let renderInstance = renderModel?.instance;
    assert.ok(renderInstance, 'render instance exists when prerendering');

    // Mutate the rendered instance between the visit and capture, mirroring instance mutations that
    // normally enqueue an autosave, and confirm that nothing is persisted in prerender context.
    (renderInstance as any).name = 'Paper (mutated for prerender test)';
    await getService('store').flushSaves();
    assert.verifySteps([], 'no save occurs while prerendering');

    await capturePrerenderResult('innerHTML');
    this.unregisterOnSave();
  });

  test('can handle not found prerender url', async function (assert) {
    let url = `${testRealmURL}does-not-exist.json`;
    await visit(renderPath(url, '/html/isolated/0'));
    let { value } = await capturePrerenderResult('textContent', 'error');
    let { error }: RenderError = JSON.parse(value);
    assert.ok(error.stack, 'stack exists in error');
    assert.strictEqual(
      error.id,
      'http://test-realm/test/does-not-exist.json',
      'error.id is correct',
    );
    assert.true(error.isCardError, 'error.isCardError is correct');
    assert.true(
      error.message.includes('does-not-exist.json'),
      'error.message references missing file',
    );
    assert.strictEqual(error.status, 404, 'error.status is correct');
    assert.strictEqual(error.title, 'Link Not Found', 'error.title is correct');
  });

  test('hoists 406 errors for render route responses', async function (assert) {
    let url = `${testRealmURL}broken.json`;
    await visit(renderPath(url, '/html/isolated/0'));
    let { value } = await capturePrerenderResult('textContent', 'error');
    let { error }: RenderError = JSON.parse(value);

    assert.strictEqual(error.status, 406, 'status is 406');
    assert.strictEqual(
      error.message,
      `Parse Error at broken.gts:1:23: 1:24 (${testRealmURL}broken)`,
      'message includes enough information for AI to fix the problem',
    );
    assert.ok(
      error.stack?.includes('at transpileModule'),
      `stack should include "at transpileModule" but was ${error.stack}`,
    );
    assert.strictEqual(
      error.additionalErrors,
      null,
      'error is primary and not nested in additionalErrors',
    );
    let deps = error.deps ?? [];
    assert.ok(
      deps.some((dep) => dep.includes(`${testRealmURL}broken`)),
      'deps include failing module',
    );
  });

  test('an error names a card whose id has an escaped character by that id', async function (assert) {
    let url = `${testRealmURL}with%20space.json`;
    await visit(renderPath(url, '/html/isolated/0'));
    let { value } = await capturePrerenderResult('textContent', 'error');
    let { error }: RenderError = JSON.parse(value);
    assert.strictEqual(error.status, 406, 'the card fails to render');

    let errorElement = document.querySelector(
      '[data-prerender-error]',
    ) as HTMLElement | null;
    assert.strictEqual(
      errorElement?.dataset.prerenderId,
      `${testRealmURL}with%20space`,
      'the error names the id the render asked for, not a decoded one',
    );
  });
});
