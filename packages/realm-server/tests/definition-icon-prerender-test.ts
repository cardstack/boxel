import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { rri, type RealmPermissions } from '@cardstack/runtime-common';

import type { Prerenderer } from '../prerender/index.ts';
import {
  getPrerendererForTesting,
  setupPermissionedRealmsCached,
  testCreatePrerenderAuth,
  testPort,
} from './helpers/index.ts';
import { prerenderCard } from './helpers/prerender.ts';

const realmURL = `http://127.0.0.1:${testPort(4479)}/icons/`;
const readerId = '@user1:localhost';

const ICONS_MODULE = `
  import GlimmerComponent from '@glimmer/component';
  import { tracked } from '@glimmer/tracking';
  import CaptionsIcon from '@cardstack/boxel-icons/captions';
  import { CardDef, FieldDef } from '@cardstack/base/card-api';

  const Star = <template><svg data-icon='star' ...attributes><path d='M0 0h4' /></svg></template>;
  const Coin = <template><svg data-icon='coin'></svg></template>;

  export class Own extends CardDef {
    static icon = CaptionsIcon;
  }
  export class Inherited extends Own {}

  class Computed extends GlimmerComponent {
    get points() {
      return [1, 2, 3].map((n) => n * 2).join(' ');
    }
    <template><svg data-icon='computed' data-points={{this.points}} id='ember12'></svg></template>
  }
  export class ComputedIcon extends CardDef {
    static icon = Computed;
  }

  function pick(filled) {
    return filled ? Coin : Star;
  }
  export class ChosenIcon extends CardDef {
    static icon = pick(false);
  }

  class Late extends GlimmerComponent {
    @tracked state = 'loading';
    constructor(owner, args) {
      super(owner, args);
      Promise.resolve().then(() => (this.state = 'loaded'));
    }
    <template><svg data-icon='late' data-state={{this.state}}></svg></template>
  }
  export class LateIcon extends CardDef {
    static icon = Late;
  }

  export class Money extends FieldDef {
    static icon = Coin;
  }

  export class NoIcon extends CardDef {
    static icon = undefined;
  }

  class Throwing extends GlimmerComponent {
    get color() {
      throw new Error('no such color');
    }
    <template><svg fill={{this.color}}></svg></template>
  }
  export class ThrowingIcon extends CardDef {
    static icon = Throwing;
  }

  class Rejecting extends GlimmerComponent {
    constructor(owner, args) {
      super(owner, args);
      Promise.reject(new Error('palette is missing'));
    }
    <template><svg></svg></template>
  }
  export class RejectingIcon extends CardDef {
    static icon = Rejecting;
  }

  function cyclicError(message) {
    let error = new Error(message);
    error.self = error;
    return error;
  }
  class ThrowingCycle extends GlimmerComponent {
    get color() {
      throw cyclicError('the thrown error holds itself');
    }
    <template><svg fill={{this.color}}></svg></template>
  }
  export class ThrowingCycleIcon extends CardDef {
    static icon = ThrowingCycle;
  }
  class RejectingCycle extends GlimmerComponent {
    constructor(owner, args) {
      super(owner, args);
      Promise.reject(cyclicError('the rejection holds itself'));
    }
    <template><svg></svg></template>
  }
  export class RejectingCycleIcon extends CardDef {
    static icon = RejectingCycle;
  }

  export class PerCardIcon extends CardDef {
    static icon = Star;
    static getIconComponent() {
      return Coin;
    }
  }

  export class TextIcon extends CardDef {
    static icon = <template>star</template>;
  }

  class Restless extends GlimmerComponent {
    @tracked count = 0;
    channel = new MessageChannel();
    constructor(owner, args) {
      super(owner, args);
      this.channel.port1.onmessage = () => {
        this.count++;
        this.channel.port2.postMessage(null);
      };
      this.channel.port2.postMessage(null);
    }
    willDestroy() {
      super.willDestroy();
      this.channel.port1.close();
    }
    <template><svg data-count={{this.count}}></svg></template>
  }
  export class RestlessIcon extends CardDef {
    static icon = Restless;
  }
`;

// The card types whose icon is also read from a card, by its icon route.
const CARD_TYPES = [
  'Own',
  'Inherited',
  'ComputedIcon',
  'ChosenIcon',
  'LateIcon',
];

module(basename(import.meta.filename), function (hooks) {
  let prerenderer: Prerenderer;

  let argsFor = (
    userId: string = readerId,
    actions: RealmPermissions[string] = ['read', 'write', 'realm-owner'],
  ) => ({
    affinityType: 'realm' as const,
    affinityValue: realmURL,
    realm: realmURL,
    auth: testCreatePrerenderAuth(userId, { [realmURL]: actions }),
  });
  let renderIcon = (name: string, url = `${realmURL}icons.gts`) =>
    prerenderer.prerenderDefinitionIcon({ ...argsFor(), url, name });

  hooks.before(function () {
    prerenderer = getPrerendererForTesting({
      maxPages: 2,
      serverURL: new URL(realmURL).origin,
    });
  });
  hooks.after(async function () {
    await prerenderer.stop();
  });

  setupPermissionedRealmsCached(hooks, {
    mode: 'before',
    realms: [
      {
        realmURL,
        // Private: only the reader's session can load its modules.
        permissions: { [readerId]: ['read', 'write', 'realm-owner'] },
        fileSystem: {
          'icons.gts': ICONS_MODULE,
          'broken.gts': `export const Broken = ;`,
          ...Object.fromEntries(
            CARD_TYPES.map((name) => [
              `${name}.json`,
              {
                data: {
                  attributes: {},
                  meta: { adoptsFrom: { module: rri('./icons'), name } },
                },
              },
            ]),
          ),
        },
      },
    ],
    onRealmSetup() {},
  });

  for (let name of CARD_TYPES) {
    test(`${name}: the markup is what the card's icon route gives`, async function (assert) {
      let { response } = await renderIcon(name);
      let card = await prerenderCard(prerenderer, {
        ...argsFor(),
        url: `${realmURL}${name}.json`,
      });

      assert.strictEqual(
        response.status,
        'ready',
        response.error?.error.message,
      );
      assert.true(response.iconHTML?.startsWith('<svg'), response.iconHTML!);
      assert.strictEqual(response.iconHTML, card.response.iconHTML);
    });
  }

  test('an inherited icon is the ancestor’s', async function (assert) {
    let own = await renderIcon('Own');
    let inherited = await renderIcon('Inherited');
    assert.true(own.response.iconHTML?.includes('lucide-captions'));
    assert.strictEqual(inherited.response.iconHTML, own.response.iconHTML);
  });

  test('an icon that changes once it has loaded is read after the change', async function (assert) {
    let { response } = await renderIcon('LateIcon');
    assert.strictEqual(
      response.iconHTML,
      '<svg data-icon="late" data-state="loaded"></svg>',
    );
  });

  test('a field definition’s icon renders', async function (assert) {
    let { response } = await renderIcon('Money');
    assert.strictEqual(response.iconHTML, '<svg data-icon="coin"></svg>');
  });

  test('a base realm definition named by its prefix renders', async function (assert) {
    let { response } = await renderIcon(
      'StringField',
      '@cardstack/base/card-api',
    );
    assert.strictEqual(response.status, 'ready', response.error?.error.message);
    assert.true(response.iconHTML?.startsWith('<svg'));
  });

  test('a caller who may not read the realm gets an authorization error', async function (assert) {
    let { response, pool } = await prerenderer.prerenderDefinitionIcon({
      ...argsFor('@stranger:localhost', []),
      url: `${realmURL}icons.gts`,
      name: 'Own',
    });
    assert.strictEqual(response.status, 'error');
    assert.strictEqual(response.iconHTML, null);
    assert.true([401, 403].includes(Number(response.error?.error.status)));
    assert.false(pool.timedOut);
    assert.false(pool.evicted);
  });

  for (let [name, status, reason] of [
    ['ThrowingIcon', 500, /no such color/],
    ['RejectingIcon', 500, /palette is missing/],
    ['ThrowingCycleIcon', 500, /the thrown error holds itself/],
    ['RejectingCycleIcon', 500, /the rejection holds itself/],
    ['PerCardIcon', 500, /getIconComponent, which needs a card/],
    ['TextIcon', 500, /rendered no element/],
    ['NoIcon', 500, /static icon of NoIcon is undefined/],
    ['RestlessIcon', 500, /never settled/],
    ['Missing', 404, /exports Missing/],
  ] as const) {
    test(`${name}: the error says why, and the tab serves the next render`, async function (assert) {
      let before = await renderIcon('Own');
      let { response, pool } = await renderIcon(name);

      assert.strictEqual(response.status, 'error');
      assert.strictEqual(response.iconHTML, null);
      assert.strictEqual(response.error?.type, 'module-error');
      assert.strictEqual(response.error?.error.status, status);
      assert.true(
        reason.test(response.error?.error.message ?? ''),
        response.error?.error.message,
      );
      assert.false(pool.timedOut);
      assert.false(pool.evicted);

      let after = await renderIcon('Own');
      assert.strictEqual(after.pool.pageId, before.pool.pageId, 'same tab');
      assert.strictEqual(after.response.iconHTML, before.response.iconHTML);
    });
  }

  test('a module that doesn’t parse is reported as one', async function (assert) {
    let { response } = await renderIcon('Broken', `${realmURL}broken.gts`);
    assert.strictEqual(response.iconHTML, null);
    assert.strictEqual(response.error?.error.status, 406);
  });

  test('a render that runs out of time is an error', async function (assert) {
    let { response, pool } = await prerenderer.prerenderDefinitionIcon({
      ...argsFor(),
      url: `${realmURL}icons.gts`,
      name: 'Own',
      opts: { timeoutMs: 1, simulateTimeoutMs: 25 },
    });
    assert.strictEqual(response.status, 'error');
    assert.strictEqual(response.iconHTML, null);
    assert.strictEqual(response.name, 'Own');
    assert.strictEqual(response.error?.error.title, 'Render timeout');
    assert.true(pool.timedOut);
    assert.true(pool.evicted);
  });
});
