// Pretui — Grid unit tests.
//
// Run with `boxel test`; deployment leaves `*.test.gts` off the realm.
// The component's own `<style scoped>` is inert in this harness, so the tests
// that measure tiles add its rules to the page with `componentCss`.
import { module, test } from 'qunit';
import { render } from '@ember/test-helpers';
import { setupCardTest } from '@cardstack/host/tests/helpers';
import { Grid } from './grid';
import { componentCss } from '../test-support/component-css';

interface Tile { name: string }
const TILES: Tile[] = [{ name: 'Wuyi' }, { name: 'Anxi' }, { name: 'Fuding' }];
const nameOf = (t: Tile) => t.name;

function root(): HTMLElement {
  return document.querySelector('[data-test-pretui-grid]') as HTMLElement;
}

module('Pretui | components/grid', function (hooks) {
  setupCardTest(hooks);

  let sheet: HTMLStyleElement;
  hooks.beforeEach(async function () {
    sheet = document.head.appendChild(document.createElement('style'));
    sheet.textContent = `${await componentCss('grid')} [data-test-frame] { width: 340px; } [data-test-row] { height: 20px; }`;
  });
  hooks.afterEach(function () {
    sheet.remove();
  });
  // offset sizes, since the test container is drawn scaled down
  const boxesOf = (selector: string) =>
    Array.from(root().querySelectorAll<HTMLElement>(selector)).map((cell) => ({
      width: cell.offsetWidth,
      height: cell.offsetHeight,
      top: cell.offsetTop,
    }));
  const boxes = () => boxesOf('[data-test-pretui-grid-cell]');

  test('yields each item in the caller row type, and nothing for no items', async function (assert) {
    const NONE: Tile[] = [];
    await render(<template><Grid @items={{TILES}} as |item|><span data-test-tile>{{nameOf item}}</span></Grid></template>);
    assert.deepEqual(Array.from(root().querySelectorAll('[data-test-tile]')).map((t) => t.textContent), ['Wuyi', 'Anxi', 'Fuding']);
    await render(<template><Grid @items={{NONE}} as |item|><span data-test-tile>{{nameOf item}}</span></Grid></template>);
    assert.strictEqual(root().querySelectorAll('[data-test-tile]').length, 0);
  });

  test('@size gives each cell the fitted format, in as many columns as fit', async function (assert) {
    await render(
      <template>
        <div data-test-frame><Grid @items={{TILES}} @size='small-tile' as |item Cell|><Cell>{{nameOf item}}</Cell></Grid></div>
      </template>,
    );
    assert.deepEqual(boxes().map((b) => [b.width, b.height]), [[150, 170], [150, 170], [150, 170]]);
    assert.strictEqual(new Set(boxes().map((b) => b.top)).size, 2, 'two columns in 340px, so three tiles take two rows');
  });

  test("@viewFormat='list' stacks the cells, and @fullWidthItem stretches them", async function (assert) {
    await render(
      <template>
        <div data-test-frame><Grid @items={{TILES}} @size='small-tile' @viewFormat='list' as |item Cell|><Cell>{{nameOf item}}</Cell></Grid></div>
      </template>,
    );
    assert.strictEqual(new Set(boxes().map((b) => b.top)).size, 3);
    assert.strictEqual(boxes()[0]?.width, 150, 'a list keeps the format width');
    await render(
      <template>
        <div data-test-frame><Grid @items={{TILES}} @size='small-tile' @viewFormat='list' @fullWidthItem={{true}} as |item Cell|><Cell>{{nameOf item}}</Cell></Grid></div>
      </template>,
    );
    assert.deepEqual([boxes()[0]?.width, boxes()[0]?.height], [340, 170]);
  });

  test('a cell narrows to a container slimmer than its format', async function (assert) {
    await render(
      <template>
        <div data-test-frame><Grid @items={{TILES}} @size='full-card' as |item Cell|><Cell>{{nameOf item}}</Cell></Grid></div>
      </template>,
    );
    assert.deepEqual([boxes()[0]?.width, boxes()[0]?.height], [340, 275]);
  });

  test('a grid without a size sizes to its content, even inside a sized grid', async function (assert) {
    const ONE: Tile[] = [{ name: 'Wuyi' }];
    await render(
      <template>
        <div data-test-frame>
          <Grid @items={{ONE}} @size='regular-tile' as |outer Cell|>
            <Cell data-test-outer={{nameOf outer}}><Grid @items={{TILES}} as |item Inner|><Inner data-test-inner><div data-test-row>{{nameOf item}}</div></Inner></Grid></Cell>
          </Grid>
        </div>
      </template>,
    );
    assert.deepEqual(boxesOf('[data-test-inner]').map((b) => [b.width, b.height]), [[250, 20], [250, 20], [250, 20]]);
  });
});
