import { click, waitUntil } from '@ember/test-helpers';

import { getService } from '@universal-ember/test-support';
import { module, test } from 'qunit';

import type { IndexedInstance, Realm } from '@cardstack/runtime-common';
import type { Loader } from '@cardstack/runtime-common/loader';

import {
  setupCardLogs,
  setupIntegrationTestRealm,
  setupLocalIndexing,
  testRealmURL,
} from '../helpers';
import { setupMockMatrix } from '../helpers/mock-matrix';
import { renderCard } from '../helpers/render-component';
import { setupRenderingTest } from '../helpers/setup';

import type { CardDef } from '@cardstack/base/card-api';

const TEST_USER = '@testuser:localhost';

// A card that imports Pret UI's Select and Lookup, as card code does, through
// `@cardstack/pretui/`. Lookup renders RecordFace, which renders Avatar: three
// Pret UI modules, each with its own scoped stylesheet.
const PILOT_CARD = `
  import { CardDef, Component } from '@cardstack/base/card-api';
  import { Lookup } from '@cardstack/pretui/components/lookup';
  import { Select } from '@cardstack/pretui/components/select';

  const RECORDS = [
    { id: 'acc-1', label: 'Wuyi Origins', meta: 'Fujian' },
    { id: 'acc-2', label: 'Anxi Cooperative', meta: 'Fujian' },
  ];
  const OPTIONS = [
    { value: 'oolong', label: 'Oolong' },
    { value: 'green', label: 'Green' },
  ];

  export class Pilot extends CardDef {
    static isolated = class Isolated extends Component<typeof this> {
      <template>
        <div data-test-pilot>
          <Lookup @records={{RECORDS}} @label='Supplier' data-test-pilot-lookup />
          <Select @options={{OPTIONS}} @label='Tea' data-test-pilot-select />
        </div>
      </template>
    };
  }
`;

const MEDIA_CARD = `
  import { CardDef, Component } from '@cardstack/base/card-api';
  import { ModelViewer } from '@cardstack/pretui/components/model-viewer';
  import { Waveform } from '@cardstack/pretui/components/waveform';

  export class Media extends CardDef {
    static isolated = class Isolated extends Component<typeof this> {
      <template>
        <ModelViewer @src='${testRealmURL}crate.glb' @alt='A crate' />
        <Waveform @src='${testRealmURL}note.wav' @label='Desk note' />
      </template>
    };
  }
`;

// Half a second of a 440Hz tone, as 8kHz 16-bit mono PCM.
function toneWav(): Uint8Array {
  let rate = 8000;
  let samples = rate / 2;
  let view = new DataView(new ArrayBuffer(44 + samples * 2));
  let text = (offset: number, value: string) =>
    [...value].forEach((c, i) => view.setUint8(offset + i, c.charCodeAt(0)));
  text(0, 'RIFF');
  view.setUint32(4, 36 + samples * 2, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, samples * 2, true);
  for (let i = 0; i < samples; i++) {
    let value = Math.sin((2 * Math.PI * 440 * i) / rate) * 8000;
    view.setInt16(44 + i * 2, Math.round(value), true);
  }
  return new Uint8Array(view.buffer);
}

// The smallest binary glTF model-viewer loads: a header and one JSON chunk
// with a scene holding one empty node and an empty materials list (which
// model-viewer reads without checking), padded with spaces to a four-byte
// boundary.
function emptyGlb(): Uint8Array {
  let json = new TextEncoder().encode(
    '{"asset":{"version":"2.0"},"scene":0,"scenes":[{"nodes":[0]}],"nodes":[{}],"materials":[]}',
  );
  let padded = Math.ceil(json.length / 4) * 4;
  let view = new DataView(new ArrayBuffer(12 + 8 + padded));
  view.setUint32(0, 0x46546c67, true); // 'glTF'
  view.setUint32(4, 2, true);
  view.setUint32(8, view.byteLength, true);
  view.setUint32(12, padded, true);
  view.setUint32(16, 0x4e4f534a, true); // 'JSON'
  let bytes = new Uint8Array(view.buffer);
  bytes.fill(0x20, 20);
  bytes.set(json, 20);
  return bytes;
}

// What decides how an element looks and what a test finds it by: its tag, its
// classes, its scoped-CSS attributes and its test hooks. Ids are left out —
// they come from `guidFor` and differ between any two renders.
function shape(root: Element): string[] {
  return [root, ...root.querySelectorAll('*')].map((el) => {
    let attrs = [...el.attributes]
      .map((attr) => attr.name)
      .filter(
        (name) =>
          name.startsWith('data-scopedcss') || name.startsWith('data-test-'),
      )
      .sort();
    return `${el.tagName.toLowerCase()}.${el.getAttribute('class') ?? ''}[${attrs.join(',')}]`;
  });
}

module('Integration | bundled Pret UI in cards', function (hooks) {
  setupRenderingTest(hooks);
  setupLocalIndexing(hooks);
  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: TEST_USER,
    activeRealms: [testRealmURL],
    autostart: true,
  });

  let loader: Loader;
  hooks.beforeEach(function () {
    loader = getService('loader-service').loader;
  });

  setupCardLogs(
    hooks,
    async () => await loader.import('@cardstack/base/card-api'),
  );

  async function getInstance(
    realm: Realm,
    url: URL,
  ): Promise<IndexedInstance | undefined> {
    let maybeInstance = await realm.realmIndexQueryEngine.instance(url);
    if (maybeInstance?.type === 'instance-error') {
      return undefined;
    }
    return maybeInstance as IndexedInstance | undefined;
  }

  async function setupPilotRealm() {
    return await setupIntegrationTestRealm({
      mockMatrixUtils,
      contents: {
        'pilot.gts': PILOT_CARD,
        'pilot-1.json': {
          data: {
            meta: {
              adoptsFrom: { module: `${testRealmURL}pilot`, name: 'Pilot' },
            },
          },
        },
      },
    });
  }

  async function renderPilot() {
    let { Pilot } = await loader.import<{ Pilot: typeof CardDef }>(
      `${testRealmURL}pilot`,
    );
    return await renderCard(loader, new Pilot(), 'isolated');
  }

  test('a card renders the same Pret UI markup and styles live as in its prerendered HTML', async function (assert) {
    let { realm } = await setupPilotRealm();
    let instance = await getInstance(realm, new URL(`${testRealmURL}pilot-1`));
    let prerendered = document.createElement('template');
    prerendered.innerHTML = instance?.isolatedHtml ?? '';
    let prerenderedPilot =
      prerendered.content.querySelector('[data-test-pilot]');
    assert.ok(prerenderedPilot, 'the prerendered HTML holds the card');

    let live = (await renderPilot()).querySelector('[data-test-pilot]');
    assert.ok(live, 'the card renders live');
    assert.ok(
      live!.querySelector('[data-test-pretui-lookup] [role="combobox"]'),
      'with Pret UI Lookup',
    );
    assert.ok(
      live!.querySelector('[data-test-pretui-select-trigger]'),
      'and Pret UI Select',
    );
    assert.ok(
      shape(live!).some((line) => line.includes('data-scopedcss')),
      "Pret UI's scoped styles apply",
    );
    assert.deepEqual(
      shape(prerenderedPilot!),
      shape(live!),
      'live and prerendered elements match in tag, class, scoped styles and test hooks',
    );
  });

  test("a card's prerendered HTML records the scoped CSS of each Pret UI module in a three-module chain", async function (assert) {
    let { realm } = await setupPilotRealm();
    // HTML serving reads a card's stylesheets from the deps its HTML render
    // recorded, not from its index row's.
    let stylesheets = (
      await realm.realmIndexQueryEngine.instanceRenderDeps(
        new URL(`${testRealmURL}pilot-1`),
      )
    ).filter((dep) => dep.endsWith('.glimmer-scoped.css'));
    for (let module of [
      'components/lookup',
      'components/record-face',
      'components/avatar',
    ]) {
      assert.ok(
        stylesheets.some((dep) =>
          new RegExp(
            `/pretui/${module}\\.gts\\..+\\.glimmer-scoped\\.css$`,
          ).test(dep.replace('@cardstack/pretui/', '/pretui/')),
        ),
        `the stylesheet of ${module} is recorded`,
      );
    }
  });

  test("Pret UI's Select and Lookup open their dropdowns in a card", async function (assert) {
    await setupPilotRealm();
    let pilot = (await renderPilot()).querySelector('[data-test-pilot]')!;

    await click(pilot.querySelector('[data-test-pretui-select-trigger]')!);
    // Select's list renders outside the card, where its dropdown is placed.
    assert
      .dom('[data-test-pretui-select-option]')
      .exists({ count: 2 }, "Select's options are listed");

    await click(
      pilot.querySelector('[data-test-pretui-lookup] [role="combobox"]')!,
    );
    assert
      .dom('[data-test-pilot] [data-test-pretui-lookup] [role="option"]')
      .exists({ count: 2 }, "Lookup's records are listed");
  });

  test('ModelViewer and Waveform load their files from a private realm', async function (assert) {
    let glb = emptyGlb();
    await setupIntegrationTestRealm({
      mockMatrixUtils,
      enforcePermissions: true,
      permissions: { [TEST_USER]: ['read', 'write'] },
      contents: {
        'media.gts': MEDIA_CARD,
        'crate.glb': glb,
        'note.wav': toneWav(),
      },
    });
    let { Media } = await loader.import<{ Media: typeof CardDef }>(
      `${testRealmURL}media`,
    );
    await renderCard(loader, new Media(), 'isolated');

    await waitUntil(
      () =>
        document
          .querySelector('[data-test-pretui-waveform]')
          ?.getAttribute('data-phase') !== 'loading',
      { timeout: 10000 },
    );
    assert
      .dom('[data-test-pretui-waveform]')
      .hasAttribute('data-phase', 'ready', 'the waveform decoded the audio');

    await click('[data-test-pretui-model-gate]');
    // The element is defined, so the template sets `src` as a property, and
    // model-viewer doesn't reflect it to the attribute.
    let viewerSrc = () =>
      document.querySelector<HTMLElement & { src?: string }>(
        '[data-test-pretui-model-viewer] model-viewer',
      )?.src;
    await waitUntil(
      () =>
        document
          .querySelector('[data-test-pretui-model-viewer]')
          ?.getAttribute('data-phase') !== 'loading',
      { timeout: 10000 },
    );
    assert
      .dom('[data-test-pretui-model-viewer]')
      .hasAttribute('data-phase', 'ready', 'the model loaded');
    let loaded = viewerSrc();
    assert.true(loaded?.startsWith('blob:'), 'the model element got a blob');
    let reloaded = await waitUntil(() => viewerSrc() !== loaded, {
      timeout: 1000,
    }).then(
      () => true,
      () => false,
    );
    assert.false(reloaded, 'a loaded model is not fetched again');
    let served = new Uint8Array(
      await (await fetch(viewerSrc()!)).arrayBuffer(),
    );
    assert.deepEqual(
      [...served],
      [...glb],
      'the model element was handed the bytes stored in the realm',
    );
  });
});
