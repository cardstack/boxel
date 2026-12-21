import { Kbd } from '@cardstack/pretui/components/kbd';
import { getService } from '@universal-ember/test-support';

import { module, test } from 'qunit';

import { identify } from '@cardstack/runtime-common';

import { BUNDLED_BASE_MODULES } from '@cardstack/host/lib/bundled-base';
import { BUNDLED_PRETUI_MODULES } from '@cardstack/host/lib/bundled-pretui';
import { scopedCSSRegistry } from '@cardstack/host/lib/bundled-scoped-css';

import { setupRenderingTest } from '../helpers/setup';

const PRETUI_PREFIX = '@cardstack/pretui/';

module('Integration | bundled Pret UI modules', function (hooks) {
  setupRenderingTest(hooks);

  // Records every request that reaches the Pret UI realm while `run` runs. A
  // module the loader is served from the bundle never gets that far.
  async function pretuiRealmRequests(run: () => Promise<void>) {
    let network = getService('network');
    let realmURL = network.virtualNetwork.toURLHref(PRETUI_PREFIX);
    let requests: string[] = [];
    let spy = async (request: Request) => {
      if (request.url.startsWith(realmURL)) {
        requests.push(request.url.slice(realmURL.length));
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

  test('the loader serves every bundled Pret UI module from the host bundle, not the Pret UI realm', async function (assert) {
    let loader = getService('loader-service').loader;
    let names = Object.keys(BUNDLED_PRETUI_MODULES);
    for (let name of [
      'components/select',
      'model-viewer/index',
      'emoji-data/data',
    ]) {
      assert.ok(names.includes(name), `the table covers ${name}`);
    }
    assert.notOk(
      names.some((name) => /\.(usage|examples)$|-fixtures$/.test(name)),
      'no usage page, example gallery or fixture is bundled',
    );
    let requests = await pretuiRealmRequests(async () => {
      for (let [name, resolveBundled] of Object.entries(
        BUNDLED_PRETUI_MODULES,
      )) {
        let bundled = await resolveBundled();
        let served = await loader.import<Record<string, unknown>>(
          `${PRETUI_PREFIX}${name}`,
        );
        for (let key of Object.keys(bundled)) {
          assert.strictEqual(
            served[key],
            bundled[key],
            `${name}: the loader's ${key} export is the bundled one`,
          );
        }
      }
    });
    assert.deepEqual(
      requests,
      [],
      'no bundled module was fetched from the Pret UI realm',
    );
  });

  test("host's import, card code's import and a usage page's relative import are one instance", async function (assert) {
    let loader = getService('loader-service').loader;
    let network = getService('network');
    let usageURL = network.virtualNetwork.toURLHref(
      `${PRETUI_PREFIX}components/kbd.usage`,
    );
    let requests = await pretuiRealmRequests(async () => {
      await loader.import(usageURL);
    });
    assert.ok(
      requests.some((path) => path.startsWith('components/kbd.usage')),
      'the usage page itself came from the Pret UI realm',
    );
    assert.deepEqual(
      requests.filter((path) => !path.startsWith('components/kbd.usage')),
      [],
      "none of the usage page's relative imports reached the realm",
    );

    // `import { Kbd } from './kbd'`, as the usage page spells it.
    let relative = await loader.import<{ Kbd: unknown }>(
      new URL('./kbd', usageURL).href,
    );
    let prefixed = await loader.import<{ Kbd: unknown }>(
      `${PRETUI_PREFIX}components/kbd`,
    );
    assert.strictEqual(
      relative.Kbd,
      Kbd,
      "the usage page's relative import is host's own Kbd",
    );
    assert.strictEqual(prefixed.Kbd, Kbd, "card code's Kbd is host's too");
  });

  test('a bundled Pret UI class is named by the module card code imports it from', async function (assert) {
    let loader = getService('loader-service').loader;
    let served = await loader.import<{ Kbd: unknown }>(
      `${PRETUI_PREFIX}components/kbd`,
    );
    assert.deepEqual(identify(served.Kbd), {
      module: `${PRETUI_PREFIX}components/kbd`,
      name: 'Kbd',
    });
  });

  // The set has to be closed under imports, for the reason the bundled base
  // module test gives: a module the bundler compiled into a chunk but the table
  // leaves out is also fetched from the realm, and the two copies disagree.
  test('every Pret UI module a bundled base or Pret UI module imports is bundled too', async function (assert) {
    // The registry is written as a module is evaluated.
    for (let resolveBundled of [
      ...Object.values(BUNDLED_PRETUI_MODULES),
      ...Object.values(BUNDLED_BASE_MODULES),
    ]) {
      await resolveBundled();
    }
    let registry = scopedCSSRegistry('pretui');
    assert.ok(
      Object.keys(registry).length > 0,
      'the vite plugin registered the Pret UI modules it compiled',
    );

    let violations: string[] = [];
    for (let name of Object.keys(BUNDLED_PRETUI_MODULES)) {
      for (let imported of registry[name]?.imports ?? []) {
        if (imported.startsWith('@cardstack/')) {
          continue;
        }
        if (!(imported in BUNDLED_PRETUI_MODULES)) {
          violations.push(`${name} -> ${imported}`);
        }
      }
    }
    for (let [name, entry] of Object.entries(scopedCSSRegistry('base'))) {
      for (let imported of entry.imports) {
        if (
          imported.startsWith(PRETUI_PREFIX) &&
          !(imported.slice(PRETUI_PREFIX.length) in BUNDLED_PRETUI_MODULES)
        ) {
          violations.push(`base ${name} -> ${imported}`);
        }
      }
    }
    assert.deepEqual(
      violations,
      [],
      'no bundled module imports a Pret UI module outside the table',
    );
  });
});
