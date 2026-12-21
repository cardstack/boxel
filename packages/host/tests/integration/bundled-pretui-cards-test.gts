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

// A card showing a model and an audio file, both by their URL in the realm.
function mediaCard(model: string, audio: string): string {
  return `
    import { CardDef, Component } from '@cardstack/base/card-api';
    import { ModelViewer } from '@cardstack/pretui/components/model-viewer';
    import { Waveform } from '@cardstack/pretui/components/waveform';

    export class Media extends CardDef {
      static isolated = class Isolated extends Component<typeof this> {
        <template>
          <ModelViewer @src='${testRealmURL}${model}' @alt='A model' />
          <Waveform @src='${testRealmURL}${audio}' @label='Desk note' />
        </template>
      };
    }
  `;
}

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

// A glTF model in two files: the JSON names its one buffer, a triangle's three
// vertices, by relative path, so the loader fetches `scene.bin` beside it.
function triangleGltf(): { gltf: string; bin: Uint8Array } {
  let bin = new Uint8Array(
    new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]).buffer,
  );
  let gltf = JSON.stringify({
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126, // FLOAT
        count: 3,
        type: 'VEC3',
        min: [0, 0, 0],
        max: [1, 1, 0],
      },
    ],
    bufferViews: [{ buffer: 0, byteLength: bin.byteLength }],
    buffers: [{ uri: 'scene.bin', byteLength: bin.byteLength }],
    materials: [],
  });
  return { gltf, bin };
}

// The phase a media component settles in once it stops loading.
async function settledPhase(selector: string): Promise<string | null> {
  await waitUntil(
    () =>
      document.querySelector(selector)?.getAttribute('data-phase') !==
      'loading',
    { timeout: 10000 },
  );
  return document.querySelector(selector)!.getAttribute('data-phase');
}

const MODEL = '[data-test-pretui-model-viewer]';
const WAVEFORM = '[data-test-pretui-waveform]';

// What the model element loads. The element is defined, so the template sets
// `src` as a property, and model-viewer doesn't reflect it to the attribute.
function viewerSrc(): string | undefined {
  return document.querySelector<HTMLElement & { src?: string }>(
    `${MODEL} model-viewer`,
  )?.src;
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

  // Records each request that reaches the test realm through the virtual
  // network while `run` runs, and whether it carried credentials. The page's
  // own `fetch` never gets that far.
  async function realmRequests(run: () => Promise<void>) {
    let network = getService('network');
    let requests: { path: string; authorized: boolean }[] = [];
    let spy = async (request: Request) => {
      if (request.url.startsWith(testRealmURL)) {
        requests.push({
          path: request.url.slice(testRealmURL.length),
          authorized: request.headers.has('Authorization'),
        });
      }
      return null;
    };
    network.virtualNetwork.mount(spy, { prepend: true });
    try {
      await run();
    } finally {
      network.virtualNetwork.unmount(spy);
    }
    return requests;
  }

  async function renderMedia(contents: Record<string, string | Uint8Array>) {
    await setupIntegrationTestRealm({
      mockMatrixUtils,
      enforcePermissions: true,
      permissions: { [TEST_USER]: ['read', 'write'] },
      contents,
    });
    let { Media } = await loader.import<{ Media: typeof CardDef }>(
      `${testRealmURL}media`,
    );
    await renderCard(loader, new Media(), 'isolated');
  }

  test('ModelViewer and Waveform load their files from a private realm', async function (assert) {
    let requests = await realmRequests(async () => {
      await renderMedia({
        'media.gts': mediaCard('crate.glb', 'note.wav'),
        'crate.glb': emptyGlb(),
        'note.wav': toneWav(),
      });
      // The waveform plays the fetched bytes only when the browser plays the
      // content type the realm serves for `.wav`; otherwise it requests the
      // URL again, outside the loader, which fails in tests.
      assert.strictEqual(
        await settledPhase(WAVEFORM),
        'ready',
        'the waveform loaded',
      );
      await click('[data-test-pretui-model-gate]');
      assert.strictEqual(
        await settledPhase(MODEL),
        'ready',
        'the model loaded',
      );
    });
    assert.strictEqual(
      viewerSrc(),
      `${testRealmURL}crate.glb`,
      'the model element loads the URL it was given',
    );
    for (let path of ['crate.glb', 'note.wav']) {
      assert.true(
        requests.some((r) => r.path === path && r.authorized),
        `${path} was fetched through the loader, with credentials`,
      );
    }
  });

  test("a .gltf model's relative files load through the loader", async function (assert) {
    let { gltf, bin } = triangleGltf();
    let requests = await realmRequests(async () => {
      await renderMedia({
        'media.gts': mediaCard('scene.gltf', 'note.wav'),
        'scene.gltf': gltf,
        'scene.bin': bin,
        'note.wav': toneWav(),
      });
      await click('[data-test-pretui-model-gate]');
      assert.strictEqual(
        await settledPhase(MODEL),
        'ready',
        'the model loaded',
      );
    });
    for (let path of ['scene.gltf', 'scene.bin']) {
      assert.true(
        requests.some((r) => r.path === path && r.authorized),
        `${path} was fetched through the loader, with credentials`,
      );
    }
  });

  // Both engines throw on a failed response without reading its body. An
  // unread body keeps its connection busy until it is collected, so the
  // request after it can queue.
  test("a failed media request's body is cancelled", async function (assert) {
    let cancelled = new Set<string>();
    let missing = async (request: Request) => {
      let path = request.url.slice(testRealmURL.length);
      if (
        !request.url.startsWith(testRealmURL) ||
        !path.startsWith('missing.')
      ) {
        return null;
      }
      // One chunk, unread: cancelling the body still reaches `cancel`.
      let body = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('not found'));
          controller.close();
        },
        cancel() {
          cancelled.add(path);
        },
      });
      return new Response(body, { status: 404, statusText: 'Not Found' });
    };
    let network = getService('network');
    network.virtualNetwork.mount(missing, { prepend: true });
    try {
      await renderMedia({
        'media.gts': mediaCard('missing.glb', 'missing.wav'),
      });
      assert.strictEqual(
        await settledPhase(WAVEFORM),
        'error',
        'the waveform reports the failure',
      );
      await click('[data-test-pretui-model-gate]');
      assert.strictEqual(
        await settledPhase(MODEL),
        'error',
        'the model viewer reports the failure',
      );
    } finally {
      network.virtualNetwork.unmount(missing);
    }
    assert.deepEqual(
      [...cancelled].sort(),
      ['missing.glb', 'missing.wav'],
      'each failed response had its body cancelled',
    );
  });
});
