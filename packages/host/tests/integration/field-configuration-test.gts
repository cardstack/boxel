import type { RenderingTestContext } from '@ember/test-helpers';
import { click, settled } from '@ember/test-helpers';

import {
  createFromSerialized,
  field,
  contains,
  linksTo,
  linksToMany,
  CardDef,
  FieldDef,
  Component,
} from '@cardstack/base/card-api';
import enumField from '@cardstack/base/enum';
import StringField from '@cardstack/base/string';
import { getService } from '@universal-ember/test-support';
import { module, test } from 'qunit';

import {
  Deferred,
  PermissionsContextName,
  type Permissions,
  VirtualNetwork,
} from '@cardstack/runtime-common';
import type {
  SingleCardDocument,
  SingleFileMetaDocument,
} from '@cardstack/runtime-common';
import type { Loader } from '@cardstack/runtime-common/loader';

import {
  provideConsumeContext,
  testRealmURL,
  testRRI,
  setupCardLogs,
  setupLocalIndexing,
  setupIntegrationTestRealm,
} from '../helpers';
import { setupMockMatrix } from '../helpers/mock-matrix';
import { renderCard } from '../helpers/render-component';
import { setupRenderingTest } from '../helpers/setup';

import type { CardStore, StoreSearchResource } from '@cardstack/base/card-api';
import type { FileDef } from '@cardstack/base/file-api';

let loader: Loader;

class DeferredLinkStore implements CardStore {
  #virtualNetwork: VirtualNetwork = new VirtualNetwork();
  resolveURL(reference: string, base?: string): URL | undefined {
    try {
      return this.#virtualNetwork.resolveURL(reference, base);
    } catch {
      return undefined;
    }
  }
  canonicalizeId(id: string): string {
    return this.#virtualNetwork.unresolveURL(id);
  }
  realmForId(id: string): string | undefined {
    return this.#virtualNetwork.realmForReference(id);
  }
  openableURL(id: string): string {
    return this.#virtualNetwork.keyForIdentifier(id);
  }
  private cardInstances = new Map<string, CardDef>();
  private fileMetaInstances = new Map<string, FileDef>();
  private readyCardDocs = new Map<string, SingleCardDocument>();
  private pendingCardDocs = new Map<string, Deferred<SingleCardDocument>>();
  private readyFileMetaDocs = new Map<string, SingleFileMetaDocument>();
  private pendingFileMetaDocs = new Map<
    string,
    Deferred<SingleFileMetaDocument>
  >();
  private inFlightLoads = new Set<Promise<unknown>>();
  private loadGeneration = 0;

  getCard(url: string) {
    return this.cardInstances.get(this.normalize(url));
  }

  getFileMeta(url: string) {
    return this.fileMetaInstances.get(this.normalize(url));
  }

  setCard(url: string, instance: CardDef) {
    this.cardInstances.set(this.normalize(url), instance);
  }

  setFileMeta(url: string, instance: FileDef) {
    this.fileMetaInstances.set(this.normalize(url), instance);
  }

  setCardNonTracked(url: string, instance: CardDef) {
    this.cardInstances.set(this.normalize(url), instance);
  }
  setFileMetaNonTracked(url: string, instance: FileDef) {
    this.fileMetaInstances.set(this.normalize(url), instance);
  }

  makeTracked(_id: string) {}

  async loadCardDocument(url: string): Promise<SingleCardDocument> {
    let normalized = this.normalize(url);
    let ready = this.readyCardDocs.get(normalized);
    if (ready) {
      return Promise.resolve(ready);
    }
    let pending = this.pendingCardDocs.get(normalized);
    if (!pending) {
      pending = new Deferred<SingleCardDocument>();
      this.pendingCardDocs.set(normalized, pending);
    }
    return pending.promise;
  }

  async loadFileMetaDocument(url: string) {
    let normalized = this.normalize(url);
    let ready = this.readyFileMetaDocs.get(normalized);
    if (ready) {
      return Promise.resolve(ready);
    }
    let pending = this.pendingFileMetaDocs.get(normalized);
    if (!pending) {
      pending = new Deferred<SingleFileMetaDocument>();
      this.pendingFileMetaDocs.set(normalized, pending);
    }
    return pending.promise;
  }

  trackLoad(load: Promise<unknown>) {
    if (this.inFlightLoads.has(load)) {
      return;
    }
    this.inFlightLoads.add(load);
    this.loadGeneration++;
    load.finally(() => {
      this.inFlightLoads.delete(load);
    });
  }

  async loaded() {
    let observedGeneration = this.loadGeneration;
    let settled = false;
    while (!settled) {
      if (this.inFlightLoads.size === 0) {
        await Promise.resolve();
      } else {
        await Promise.allSettled(Array.from(this.inFlightLoads));
      }
      if (
        this.inFlightLoads.size === 0 &&
        this.loadGeneration === observedGeneration
      ) {
        settled = true;
      } else {
        observedGeneration = this.loadGeneration;
      }
    }
  }

  provideDocument(url: string, doc: SingleCardDocument) {
    let normalized = this.normalize(url);
    this.readyCardDocs.set(normalized, doc);
    let pending = this.pendingCardDocs.get(normalized);
    if (pending) {
      pending.fulfill(doc);
      this.pendingCardDocs.delete(normalized);
    }
  }

  getSearchResource<T extends CardDef = CardDef>(
    _parent: object,
    _getQuery: () => any,
    _getRealms?: () => string[] | undefined,
    _opts?: any,
  ): StoreSearchResource<T> {
    throw new Error('Method not implemented.');
  }

  private normalize(url: string) {
    return url.replace(/\.json$/, '');
  }
}

function buildThemeDocument(palette: string): SingleCardDocument {
  return {
    data: {
      type: 'card',
      id: testRRI('ThemeCard/main'),
      attributes: { palette },
      meta: {
        adoptsFrom: {
          module: testRRI('reactive'),
          name: 'ThemeCard',
        },
      },
    },
  };
}

module('Integration | field configuration', function (hooks) {
  setupRenderingTest(hooks);

  hooks.beforeEach(function () {
    loader = getService('loader-service').loader;
  });

  setupLocalIndexing(hooks);
  let mockMatrixUtils = setupMockMatrix(hooks);

  setupCardLogs(
    hooks,
    async () => await loader.import('@cardstack/base/card-api'),
  );
  hooks.beforeEach(async function (this: RenderingTestContext) {
    class ColorField extends FieldDef {
      static displayName = 'Color';
      // FieldDef-level default configuration (function form)
      static configuration = function (this: any) {
        return { presentation: { palette: ['blue', 'green'] } };
      };

      static edit = class Edit extends Component<typeof this> {
        get firstColor() {
          return this.args.configuration?.presentation?.palette?.[0];
        }
        get hasRed() {
          return this.firstColor === 'red';
        }
        get hasBlue() {
          return this.firstColor === 'blue';
        }
        <template>
          <span data-test-has-red>{{if this.hasRed 'yes' 'no'}}</span>
          <span data-test-has-blue>{{if this.hasBlue 'yes' 'no'}}</span>
        </template>
      };
    }

    class ParentCard extends CardDef {
      static displayName = 'Parent';
      @field cardTitle = contains(StringField);
      @field color = contains(ColorField, {
        configuration: {
          presentation: {
            palette: ['red'],
          },
        },
      });

      static isolated = class Isolated extends Component<typeof this> {
        <template>
          <div data-test-parent>
            <@fields.color @format='edit' />
          </div>
        </template>
      };
    }

    class ReactiveColorField extends FieldDef {
      static displayName = 'ReactiveColor';
      static edit = class Edit extends Component<typeof this> {
        get color() {
          return this.args.configuration?.presentation?.palette;
        }
        get hasPurple() {
          return this.color === 'purple';
        }
        <template>
          <span data-test-has-purple>{{if this.hasPurple 'yes' 'no'}}</span>
        </template>
      };
    }

    class ThemeCard extends CardDef {
      @field palette = contains(StringField);
    }

    class ParentReactive extends CardDef {
      @field theme = linksTo(ThemeCard);
      @field color = contains(ReactiveColorField, {
        configuration: function (this: ParentReactive) {
          return { presentation: { palette: this.theme?.palette } };
        },
      });
      static isolated = class Isolated extends Component<typeof this> {
        <template>
          <div data-test-reactive-parent>
            <@fields.color @format='edit' />
          </div>
        </template>
      };
    }

    await setupIntegrationTestRealm({
      mockMatrixUtils,
      contents: {
        'parent.gts': { ParentCard },
        'reactive.gts': { ParentReactive, ThemeCard, ReactiveColorField },
        'ParentCard/instance.json': {
          data: {
            type: 'card',
            id: `${testRealmURL}ParentCard/instance`,
            attributes: {
              cardTitle: 'test parent',
              color: {},
            },
            meta: {
              adoptsFrom: {
                module: `${testRealmURL}parent`,
                name: 'ParentCard',
              },
            },
          },
        },
        'ThemeCard/main.json': {
          data: {
            type: 'card',
            id: testRRI('ThemeCard/main'),
            attributes: { palette: 'purple' },
            meta: {
              adoptsFrom: {
                module: `${testRealmURL}reactive`,
                name: 'ThemeCard',
              },
            },
          },
        },
      },
    });
  });

  test('merged configuration is injected into field format component', async function (assert) {
    // import the card class and create a local instance for rendering
    let mod = await loader.import(`${testRealmURL}parent`);
    let ParentCard = (mod as any).ParentCard;
    let card = new ParentCard({ cardTitle: 'local parent' });
    await renderCard(loader, card, 'isolated');

    assert
      .dom('[data-test-parent] [data-test-has-red]')
      .hasText('yes', 'per-usage config overrides and is present');
    assert
      .dom('[data-test-parent] [data-test-has-blue]')
      .hasText('no', 'arrays are replaced, not concatenated');
  });

  test('configuration reacts when a linked relationship loads', async function (assert) {
    // Create a ParentReactive instance that links to ThemeCard/main but does not include it
    let resource = {
      attributes: { color: {}, cardTitle: 'parent' },
      relationships: {
        theme: { links: { self: `${testRealmURL}ThemeCard/main` } },
      },
      meta: {
        adoptsFrom: {
          module: `${testRealmURL}reactive`,
          name: 'ParentReactive',
        },
      },
    };

    // Provide a custom store that can satisfy link resolution from cache, avoiding HTTP fetch.
    let themeRef = `${testRealmURL}ThemeCard/main`;
    let customStore = new DeferredLinkStore();

    let parent = await createFromSerialized(
      resource as any,
      { data: resource } as any,
      undefined,
      { store: customStore },
    );

    // Render: configuration should be undefined initially (NotLoaded), so has-purple is 'no'
    await renderCard(loader, parent, 'isolated');
    assert
      .dom('[data-test-reactive-parent] [data-test-has-purple]')
      .hasText('no', 'configuration is unavailable before theme loads');

    // No write needed since the custom store returns the Theme from cache
    // Now load links and assert re-render picks up the theme palette
    customStore.provideDocument(themeRef, buildThemeDocument('purple'));
    await customStore.loaded();
    await settled();
    assert
      .dom('[data-test-reactive-parent] [data-test-has-purple]')
      .hasText('yes', 'configuration updates after link loads');
  });

  test('configuration reacts when a consumed linked card field value changes', async function (assert) {
    // Create a ParentReactive instance that links to ThemeCard/main using a cached Theme instance
    let resource = {
      attributes: { color: {}, cardTitle: 'parent' },
      relationships: {
        theme: { links: { self: `${testRealmURL}ThemeCard/main` } },
      },
      meta: {
        adoptsFrom: {
          module: `${testRealmURL}reactive`,
          name: 'ParentReactive',
        },
      },
    };

    // Custom store resolves the theme document immediately so initial configuration resolves
    let themeRef = `${testRealmURL}ThemeCard/main`;
    let customStore = new DeferredLinkStore();
    customStore.provideDocument(themeRef, buildThemeDocument('purple'));

    let parent = await createFromSerialized(
      resource as any,
      { data: resource } as any,
      undefined,
      { store: customStore },
    );

    // Ensure link is realized, then render and verify initial state 'yes'
    await renderCard(loader, parent, 'isolated');
    await customStore.loaded();
    await settled();
    assert
      .dom('[data-test-reactive-parent] [data-test-has-purple]')
      .hasText('yes', 'configuration reflects initial theme value');

    // Change the consumed field in the linked Theme card
    await loader.import(`${testRealmURL}reactive`);
    let loadedTheme = customStore.getCard(themeRef) as any;
    loadedTheme.palette = 'orange';
    (parent as any).theme = loadedTheme;
    // Trigger parent recompute and re-render
    await settled();

    assert
      .dom('[data-test-reactive-parent] [data-test-has-purple]')
      .hasText('no', 'configuration updates when consumed field changes');
  });

  test('configuration reacts when a parent attribute changes', async function (assert) {
    class LocalReactiveColorField extends FieldDef {
      static displayName = 'LocalReactiveColor';
      static edit = class Edit extends Component<typeof this> {
        get color() {
          return this.args.configuration?.presentation?.palette;
        }
        get hasPurple() {
          return this.color === 'purple';
        }
        <template>
          <span data-test-has-purple>{{if this.hasPurple 'yes' 'no'}}</span>
        </template>
      };
    }

    class ParentSelfReactive extends CardDef {
      @field preferredColor = contains(StringField);
      @field color = contains(LocalReactiveColorField, {
        configuration: function (this: ParentSelfReactive) {
          return { presentation: { palette: this.preferredColor } };
        },
      });
      static isolated = class Isolated extends Component<typeof this> {
        <template>
          <div data-test-reactive-parent-self>
            <@fields.color @format='edit' />
          </div>
        </template>
      };
    }

    let parent = new ParentSelfReactive({ preferredColor: 'purple' });

    await renderCard(loader, parent, 'isolated');
    assert
      .dom('[data-test-reactive-parent-self] [data-test-has-purple]')
      .hasText('yes', 'configuration reflects initial parent field value');

    parent.preferredColor = 'orange';
    await settled();
    assert
      .dom('[data-test-reactive-parent-self] [data-test-has-purple]')
      .hasText('no', 'configuration updates when parent field changes');
  });

  test('fields that share a name at different depths of a card each get their own configuration', async function (assert) {
    let permissions: Permissions = { canWrite: true, canRead: true };
    provideConsumeContext(PermissionsContextName, permissions);

    let OuterStatus = enumField(StringField, {
      options: [
        { value: 'open', label: 'Outer open' },
        { value: 'shut', label: 'Outer shut' },
      ],
    });
    let InnerStatus = enumField(StringField, {
      options: [
        { value: 'open', label: 'Inner open' },
        { value: 'held', label: 'Inner held' },
      ],
    });

    class Part extends FieldDef {
      @field status = contains(InnerStatus);
      static embedded = class Embedded extends Component<typeof this> {
        <template>
          <div data-test-inner-status><@fields.status @format='edit' /></div>
        </template>
      };
    }

    class OuterFirst extends CardDef {
      @field status = contains(OuterStatus);
      @field part = contains(Part);
      static isolated = class Isolated extends Component<typeof this> {
        <template>
          <div data-test-outer-status><@fields.status @format='edit' /></div>
          <@fields.part @format='embedded' />
        </template>
      };
    }

    class InnerFirst extends CardDef {
      @field status = contains(OuterStatus);
      @field part = contains(Part);
      static isolated = class Isolated extends Component<typeof this> {
        <template>
          <@fields.part @format='embedded' />
          <div data-test-outer-status><@fields.status @format='edit' /></div>
        </template>
      };
    }

    for (let CardClass of [OuterFirst, InnerFirst]) {
      let card = new CardClass({
        status: 'open',
        part: new Part({ status: 'open' }),
      });
      await renderCard(loader, card, 'isolated');

      assert
        .dom('[data-test-outer-status]')
        .hasText('Outer open', `${CardClass.name}: the card's own field`);
      assert
        .dom('[data-test-inner-status]')
        .hasText(
          'Inner open',
          `${CardClass.name}: the contained field's field`,
        );

      await click('[data-test-inner-status] [role="combobox"]');
      assert.deepEqual(
        [...document.querySelectorAll('[data-test-option]')].map((option) =>
          option.textContent?.trim(),
        ),
        ['Inner open', 'Inner held'],
        `${CardClass.name}: the contained field's dropdown offers its own options`,
      );
    }
  });

  test('linksTo field passes configuration to embedded card formats', async function (assert) {
    class InnerCard extends CardDef {
      static displayName = 'Inner';
      static embedded = class Embedded extends Component<typeof this> {
        get tag() {
          return (this.args.configuration as any)?.presentation?.tag;
        }
        <template>
          <span data-test-inner-config>{{this.tag}}</span>
        </template>
      };
      static fitted = InnerCard.embedded;
      static atom = InnerCard.embedded;
    }

    class ParentWithLink extends CardDef {
      @field cardTitle = contains(StringField);
      @field child = linksTo(InnerCard, {
        configuration: { presentation: { tag: 'from-linksTo' } },
      });
      static isolated = class Isolated extends Component<typeof this> {
        <template>
          <div data-test-parent-links-to>
            <@fields.child />
          </div>
        </template>
      };
    }

    let inner = new InnerCard({});
    let parent = new ParentWithLink({ cardTitle: 't', child: inner });
    await renderCard(loader, parent, 'isolated');

    assert
      .dom('[data-test-parent-links-to] [data-test-inner-config]')
      .hasText(
        'from-linksTo',
        'embedded card receives configuration from linksTo field',
      );
  });

  test('linksToMany field passes configuration to embedded card formats', async function (assert) {
    class InnerCardMany extends CardDef {
      static displayName = 'InnerMany';
      static embedded = class Embedded extends Component<typeof this> {
        get tag() {
          return (this.args.configuration as any)?.presentation?.tag;
        }
        <template>
          <span data-test-inner-many-config>{{this.tag}}</span>
        </template>
      };
      static fitted = InnerCardMany.embedded;
      static atom = InnerCardMany.embedded;
    }

    class ParentWithLinksMany extends CardDef {
      @field cardTitle = contains(StringField);
      @field children = linksToMany(InnerCardMany, {
        configuration: { presentation: { tag: 'from-linksToMany' } },
      });
      static isolated = class Isolated extends Component<typeof this> {
        <template>
          <div data-test-parent-links-to-many>
            <@fields.children />
          </div>
        </template>
      };
    }

    let child1 = new InnerCardMany({});
    let child2 = new InnerCardMany({});
    let parent = new ParentWithLinksMany({
      cardTitle: 't',
      children: [child1, child2],
    });
    await renderCard(loader, parent, 'isolated');

    assert
      .dom('[data-test-parent-links-to-many] [data-test-inner-many-config]')
      .exists({ count: 2 }, 'renders two embedded cards from linksToMany');
    assert
      .dom('[data-test-parent-links-to-many] [data-test-inner-many-config]')
      .hasText(
        'from-linksToMany',
        'embedded cards receive configuration from linksToMany field',
      );
  });

  test('merges CardDef-level configuration with linksTo per-usage configuration', async function (assert) {
    class InnerCardWithConfig extends CardDef {
      static displayName = 'InnerWithConfig';
      // Provide CardDef-level configuration that the field resolver will pick up
      static configuration = (_self: any) => ({
        presentation: { tag: 'from-carddef', extra: 'keep-me' },
      });
      static embedded = class Embedded extends Component<typeof this> {
        get tag() {
          return (this.args.configuration as any)?.presentation?.tag;
        }
        get extra() {
          return (this.args.configuration as any)?.presentation?.extra;
        }
        get other() {
          return (this.args.configuration as any)?.presentation?.other;
        }
        <template>
          <span data-test-merged-tag>{{this.tag}}</span>
          <span data-test-merged-extra>{{this.extra}}</span>
          <span data-test-merged-other>{{this.other}}</span>
        </template>
      };
      static fitted = InnerCardWithConfig.embedded;
      static atom = InnerCardWithConfig.embedded;
    }

    class ParentWithMergedLink extends CardDef {
      @field cardTitle = contains(StringField);
      @field child = linksTo(InnerCardWithConfig, {
        configuration: {
          presentation: { tag: 'from-linksTo', other: 'present' },
        },
      });
      static isolated = class Isolated extends Component<typeof this> {
        <template>
          <div data-test-parent-merged>
            <@fields.child />
          </div>
        </template>
      };
    }

    let inner = new InnerCardWithConfig({});
    let parent = new ParentWithMergedLink({ cardTitle: 't', child: inner });
    await renderCard(loader, parent, 'isolated');

    // tag should be overridden by per-usage config
    assert
      .dom('[data-test-parent-merged] [data-test-merged-tag]')
      .hasText(
        'from-linksTo',
        'per-usage configuration overrides CardDef configuration for overlapping keys',
      );
    // extra should be preserved from CardDef configuration due to shallow merge
    assert
      .dom('[data-test-parent-merged] [data-test-merged-extra]')
      .hasText(
        'keep-me',
        'non-overlapping keys from CardDef configuration are preserved',
      );
    // other should be present from per-usage configuration
    assert
      .dom('[data-test-parent-merged] [data-test-merged-other]')
      .hasText(
        'present',
        'non-overlapping keys from per-usage configuration are included',
      );
  });
});
