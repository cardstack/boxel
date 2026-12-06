/**
 * The shadow layers draw each plane's received shade on a canvas above that
 * plane's own content. These read the canvas back: what stands on a plane
 * receives shade from what is lifted above it, and the lifted thing itself
 * never does, though it stands on the same plane.
 */
import { ShadowLayers } from '@cardstack/choreo/shadow-layers';
import { module, test } from 'qunit';

const rect = (x: number, y: number, width: number, height: number) =>
  ({ x, y, width, height }) as DOMRect;

/** the darkness the plane's layer paints at a point, 0 to 255 */
function alphaAt(canvas: HTMLCanvasElement, x: number, y: number): number {
  let ctx = canvas.getContext('2d')!;
  let scale = canvas.width / 400;
  return ctx.getImageData(Math.round(x * scale), Math.round(y * scale), 1, 1)
    .data[3]!;
}

module('Unit | shadow layers', function (hooks) {
  let host: HTMLElement;
  hooks.beforeEach(function () {
    host = document.createElement('div');
    host.style.cssText = 'position:relative;width:400px;height:300px';
    document.body.append(host);
  });
  hooks.afterEach(function () {
    host.remove();
  });

  test('a pane lifted over its plane casts on what stands there, never on itself', function (assert) {
    let layers = new ShadowLayers();
    layers.attach('edge', host);
    let rail = {
      el: host,
      index: 3,
      plane: 'edge',
      radius: 0,
      rect: rect(0, 0, 60, 300),
    };
    // the summoned pane, lifted off the edge plane over the rail and the board
    let pane = {
      el: host,
      index: 3,
      lift: 1,
      plane: 'edge',
      radius: 0,
      rect: rect(40, 20, 200, 260),
    };
    layers.render({
      depthOf: () => 3,
      height: 300,
      sources: [rail, pane],
      spread: 0,
      width: 400,
    });
    let canvas = host.querySelector('canvas')!;
    assert.false(canvas.hidden, 'the plane has shade to show');
    assert.strictEqual(
      alphaAt(canvas, 140, 150),
      0,
      'none of it on the lifted pane',
    );
    assert.strictEqual(
      alphaAt(canvas, 45, 150),
      0,
      'not even where the pane stands over the rail',
    );
    // the pane's shadow falls down and right, past its edge onto the rail
    // below its bottom left corner
    assert.true(
      alphaAt(canvas, 50, 290) > 0,
      'the rail beside and under it receives its shadow',
    );
  });
});
