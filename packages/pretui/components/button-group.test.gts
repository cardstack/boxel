// Pretui — ButtonGroup unit tests.
//
// The components' own `<style scoped>` is inert in this harness, so the layout
// tests fetch the .gts files and inject their real rules.
import { module, test } from 'qunit';
import { render } from '@ember/test-helpers';
import type { TemplateOnlyComponent } from '@ember/component/template-only';
import { setupCardTest } from '@cardstack/host/tests/helpers';
import { ButtonGroup } from './button-group';
import { Button } from './button';
import { IconButton } from './icon-button';
import { componentCss } from '../test-support/component-css';

function q(sel: string): HTMLElement {
  return document.querySelector(sel) as HTMLElement;
}

const Dot = <template><svg viewBox='0 0 8 8' ...attributes><circle cx='4' cy='4' r='4' /></svg></template> satisfies TemplateOnlyComponent<{ Element: SVGSVGElement }>;

module('Pretui | components/button-group', function (hooks) {
  setupCardTest(hooks);

  test('ButtonGroup is a named group that hands its recipe to every child', async function (assert) {
    await render(
      <template>
        <ButtonGroup @label='Row actions' @tone='neutral' @appearance='outlined' @size='s'>
          <Button>Open</Button>
          <Button>Duplicate</Button>
        </ButtonGroup>
      </template>,
    );
    let group = q('[data-test-pretui-button-group]');
    assert.strictEqual(group.getAttribute('role'), 'group');
    assert.strictEqual(group.getAttribute('aria-label'), 'Row actions');
    assert.strictEqual(group.getAttribute('aria-orientation'), 'horizontal', 'horizontal by default');
    assert.strictEqual(group.dataset['tone'], 'neutral');
    assert.strictEqual(group.dataset['appearance'], 'outlined');
    assert.strictEqual(group.dataset['size'], 's');
    assert.strictEqual(group.querySelectorAll('[data-test-pretui-button]').length, 2);
  });

  test('ButtonGroup declares its orientation in both channels', async function (assert) {
    await render(<template><ButtonGroup @orientation='vertical'><Button>One</Button></ButtonGroup></template>);
    let group = q('[data-test-pretui-button-group]');
    assert.strictEqual(group.getAttribute('aria-orientation'), 'vertical', 'so the arrows are announced correctly');
    assert.strictEqual(group.dataset['orientation'], 'vertical', 'and the CSS has the same fact to style from');
  });

  test('ButtonGroup leaves the recipe attributes off when nothing was asked for', async function (assert) {
    await render(<template><ButtonGroup><Button>One</Button></ButtonGroup></template>);
    let group = q('[data-test-pretui-button-group]');
    assert.strictEqual(group.dataset['tone'], undefined, 'so a child Button keeps its own tone');
    assert.strictEqual(group.dataset['appearance'], undefined);
  });

  module('layout', function (hooks) {
    let sheet: HTMLStyleElement;
    hooks.beforeEach(async function () {
      let css = await Promise.all(['button', 'icon-button', 'button-group'].map(componentCss));
      sheet = document.head.appendChild(document.createElement('style'));
      sheet.textContent = `${css.join('\n')}
        [data-test-context] { --pretui-button-radius: 8px; }`;
    });
    hooks.afterEach(function () {
      sheet.remove();
    });
    const buttons = () => [...document.querySelectorAll('[data-test-context] [data-test-pretui-button]')] as HTMLElement[];
    const px = (el: Element, prop: string) => parseFloat(getComputedStyle(el).getPropertyValue(prop));
    // clockwise from the top left
    const corners = (el: Element) =>
      ['top-left', 'top-right', 'bottom-right', 'bottom-left'].map((corner) => px(el, `border-${corner}-radius`));

    for (let [dir, start, end, overlap] of [
      ['ltr', [8, 0, 0, 8], [0, 8, 8, 0], 'margin-left'],
      ['rtl', [0, 8, 8, 0], [8, 0, 0, 8], 'margin-right'],
    ] as const) {
      test(`a horizontal ${dir} group rounds only its outer corners and shares each inner border`, async function (assert) {
        await render(
          <template>
            <div data-test-context dir={{dir}}>
              <ButtonGroup><Button>Day</Button><Button>Week</Button><Button>Month</Button></ButtonGroup>
            </div>
          </template>,
        );
        let [first, middle, last] = buttons();
        assert.deepEqual(corners(first!), [...start], 'the first Button');
        assert.deepEqual(corners(middle!), [0, 0, 0, 0], 'the middle Button');
        assert.deepEqual(corners(last!), [...end], 'the last Button');
        assert.deepEqual(buttons().map((el) => px(el, overlap)), [0, -1, -1], 'each later Button overlaps the one before it');
      });
    }

    test('every Button in an xs group is at least 24px tall, and icon-only ones stay square', async function (assert) {
      await render(
        <template>
          <div data-test-context>
            <ButtonGroup @orientation='vertical' @size='xs'>
              <Button>Day</Button>
              <Button @size='xs'>Week</Button>
              <Button @size='l'>Month</Button>
            </ButtonGroup>
            <ButtonGroup @size='xs'>
              <Button @display='icon' @icon={{Dot}} @label='Pin' />
              <IconButton @icon={{Dot}} @label='Copy' />
            </ButtonGroup>
          </div>
        </template>,
      );
      let floor = 1.5 * px(document.documentElement, 'font-size');
      assert.deepEqual(buttons().map((el) => px(el, 'height')), Array(5).fill(floor));
      assert.deepEqual(buttons().slice(3).map((el) => px(el, 'width')), [floor, floor], 'as wide as they are tall');
    });
  });
});
