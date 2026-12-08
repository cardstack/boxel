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

  test('a panel whose @matchWidth turns off while open loses its minimum width', async function (assert) {
    class State {
      @tracked matchWidth = true;
    }
    let state = new State();
    let fixed = document.createElement('style');
    fixed.textContent = 'span:has(> [data-test-panel]) { position: fixed; }';
    document.head.append(fixed);
    try {
      await render(
        <template>
          {{! template-lint-disable no-inline-styles }}
          <Popup @open={{true}} @matchWidth={{state.matchWidth}}>
            <:anchor><button type='button' style='width: 20rem' data-test-anchor>Open</button></:anchor>
            <:default><div style='width: 4rem; height: 4rem' data-test-panel>panel</div></:default>
          </Popup>
        </template>,
      );
      let content = document.querySelector('[data-test-panel]') as HTMLElement;
      let panel = content.parentElement as HTMLElement;
      let painted = () => panel.getBoundingClientRect().width;
      assert.notStrictEqual(panel.style.minWidth, '', 'it sets a minimum width while matching');

      state.matchWidth = false;
      await settled();
      assert.strictEqual(panel.style.minWidth, '', 'the minimum width it set is gone');
      let contentWidth = content.getBoundingClientRect().width;
      assert.ok(Math.abs(painted() - contentWidth) <= 1, `paints ${painted()}px, as wide as its ${contentWidth}px content`);
    } finally {
      fixed.remove();
    }
  });

  for (let [scale, empty] of [
    [undefined, false],
    [1.5, false],
    [undefined, true],
  ] as const) {
    test(`a @matchWidth panel inside a scaled ancestor paints as wide as its anchor (@scale ${scale ?? 'unset'}${empty ? ', empty panel' : ''})`, async function (assert) {
      let fixed = document.createElement('style');
      // The anchor's own styles make it an inline block, as in the app.
      fixed.textContent = 'span:has(> [data-test-panel]) { position: fixed; } span:has(> [data-test-anchor]) { display: inline-block; }';
      document.head.append(fixed);
      try {
        await render(
          <template>
            {{! template-lint-disable no-inline-styles }}
            <div style='transform: scale(0.5); transform-origin: top left'>
              <Popup @open={{true}} @matchWidth={{true}} @scale={{scale}}>
                <:anchor><button type='button' style='width: 20rem' data-test-anchor>Open</button></:anchor>
                <:default>
                  {{#if empty}}
                    <div style='height: 4rem' data-test-panel></div>
                  {{else}}
                    <div style='width: 4rem; height: 4rem' data-test-panel>panel</div>
                  {{/if}}
                </:default>
              </Popup>
            </div>
          </template>,
        );
        let panel = (document.querySelector('[data-test-panel]') as HTMLElement).parentElement as HTMLElement;
        let anchor = document.querySelector('[data-test-anchor]') as HTMLElement;
        let painted = panel.getBoundingClientRect().width;
        let anchorWidth = anchor.getBoundingClientRect().width;
        assert.ok(anchorWidth < anchor.offsetWidth, `the anchor paints scaled: ${anchorWidth}px of ${anchor.offsetWidth}px`);
        assert.ok(Math.abs(painted - anchorWidth) <= 1, `paints ${painted}px under a ${anchorWidth}px anchor`);
      } finally {
        fixed.remove();
      }
    });
  }
});
