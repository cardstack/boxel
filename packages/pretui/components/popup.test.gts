// Pretui — Popup unit tests.
//
// No assertion touches a computed style: the component's own `<style scoped>`
// is inert in this harness (the scoped-css attribute is stamped, the rules are
// not applied).
import { module, test } from 'qunit';
import { render, settled } from '@ember/test-helpers';
import { tracked } from '@glimmer/tracking';
import { setupCardTest } from '@cardstack/host/tests/helpers';
import { Popup } from './popup';

module('Pretui | components/popup', function (hooks) {
  setupCardTest(hooks);

  test('renders its anchor inline and nothing else while closed', async function (assert) {
    await render(
      <template>
        <Popup @open={{false}}>
          <:anchor><button type='button' data-test-anchor>Open</button></:anchor>
          <:default><div data-test-panel>panel</div></:default>
        </Popup>
      </template>,
    );
    assert.ok(document.querySelector('.pretui-popup-anchor [data-test-anchor]'));
    assert.strictEqual(document.querySelector('[data-test-panel]'), null, 'the floating panel is not in the DOM until open');
    assert.strictEqual(document.querySelector('.pretui-popup'), null);
  });

  test('mounts the floating panel while open and unmounts it on close', async function (assert) {
    class State {
      @tracked open = true;
    }
    let state = new State();
    await render(
      <template>
        {{! @placement / @distance drive anchorTo's geometry, which this
            harness cannot see (no applied stylesheet); they are passed only
            so the anchoring call runs at all. }}
        <Popup @open={{state.open}} @placement='top-end' @distance={{10}}>
          <:anchor><button type='button' data-test-anchor>Open</button></:anchor>
          <:default><div data-test-panel>panel</div></:default>
        </Popup>
      </template>,
    );
    let panel = document.querySelector('.pretui-popup') as HTMLElement;
    assert.ok(panel.querySelector('[data-test-panel]'));
    assert.true(panel.closest('.pretui-popup-anchor') !== null, 'rendered inside its anchor, not portaled');

    state.open = false;
    await settled();
    assert.strictEqual(document.querySelector('.pretui-popup'), null, 'flipping @open removes the panel; the anchor stays');
    assert.ok(document.querySelector('.pretui-popup-anchor [data-test-anchor]'));
  });

  test('a panel whose @scale returns to 1 while open is unscaled and placed for the size it paints', async function (assert) {
    class State {
      @tracked scale = 2;
    }
    let state = new State();
    // This harness applies no component styles. The panel's own make it
    // fixed: out of its anchor's flow, and a box a transform scales.
    let fixed = document.createElement('style');
    fixed.textContent = 'span:has(> [data-test-panel]) { position: fixed; }';
    document.head.append(fixed);
    try {
      await render(
        <template>
          {{! template-lint-disable no-inline-styles }}
          <div style='padding-inline-start: 40rem'>
            <Popup @open={{true}} @placement='bottom-end' @scale={{state.scale}}>
              <:anchor><button type='button' data-test-anchor>Open</button></:anchor>
              <:default><div data-test-panel style='width: 10rem; height: 4rem'>panel</div></:default>
            </Popup>
          </div>
        </template>,
      );
      let panel = (document.querySelector('[data-test-panel]') as HTMLElement).parentElement as HTMLElement;
      let anchor = document.querySelector('[data-test-anchor]') as HTMLElement;
      // `bottom-end` lines the panel's right edge up with the anchor's.
      let placedFor = () => anchor.getBoundingClientRect().right - parseFloat(panel.style.left);
      let painted = () => panel.getBoundingClientRect().width;
      let scaledWidth = painted();
      assert.ok(Math.abs(placedFor() - scaledWidth) <= 1, `placed for ${placedFor()}px at scale 2, paints ${scaledWidth}px`);

      state.scale = 1;
      await settled();
      assert.strictEqual(panel.style.transform, '', 'the scale it set is gone');
      assert.ok(Math.abs(painted() - scaledWidth / 2) <= 1, `paints ${painted()}px, half its scaled width`);
      assert.ok(Math.abs(placedFor() - painted()) <= 1, `placed for ${placedFor()}px, paints ${painted()}px`);
    } finally {
      fixed.remove();
    }
  });
});
