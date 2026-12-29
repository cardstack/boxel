// Pretui — Accordion unit tests.
//
// Run with `boxel test`; deployment leaves `*.test.gts` off the realm.
import { module, test } from 'qunit';
import { render, click } from '@ember/test-helpers';
import { on } from '@ember/modifier';
import { tracked } from '@glimmer/tracking';
import { setupCardTest } from '@cardstack/host/tests/helpers';
import { Accordion } from './accordion';

function root(): HTMLElement {
  return document.querySelector('[data-test-pretui-accordion]') as HTMLElement;
}
function triggers(): HTMLButtonElement[] {
  return Array.from(root().querySelectorAll('button[aria-expanded]')) as HTMLButtonElement[];
}

module('Pretui | components/accordion', function (hooks) {
  setupCardTest(hooks);

  test('an item exposes its open state as aria-expanded, a labelled region, and inert', async function (assert) {
    class State {
      @tracked open = 'a';
    }
    let state = new State();
    const isOpen = (id: string) => state.open === id;
    const toggle = (id: string) => () => (state.open = state.open === id ? '' : id);
    await render(
      <template>
        <Accordion as |A|>
          <A.Item @id='a' @isOpen={{isOpen 'a'}} @onClick={{toggle 'a'}}>
            <:title>Cupping notes</:title>
            <:content><p data-test-a>Floral</p></:content>
          </A.Item>
          <A.Item @id='b' @isOpen={{isOpen 'b'}} @onClick={{toggle 'b'}}>
            <:title>Storage</:title>
            <:content><p data-test-b>Cool, dry</p></:content>
          </A.Item>
        </Accordion>
      </template>,
    );
    assert.ok(root());
    assert.deepEqual(triggers().map((t) => t.textContent?.trim()), ['Cupping notes', 'Storage']);
    assert.deepEqual(triggers().map((t) => t.getAttribute('aria-expanded')), ['true', 'false']);
    let contents = Array.from(root().querySelectorAll('[role="region"]')) as HTMLElement[];
    assert.deepEqual(contents.map((c) => c.dataset['state']), ['open', 'closed']);
    assert.strictEqual(contents.length, 2, 'one region per item');
    assert.strictEqual(contents[1]?.getAttribute('aria-labelledby'), triggers()[1]?.id, 'each region is named by its own trigger');
    assert.strictEqual(document.getElementById(triggers()[1]?.getAttribute('aria-controls') ?? ''), contents[1], 'and the trigger controls its own region');
    assert.false(contents[0]?.inert);
    assert.true(contents[1]?.inert, 'a closed panel is out of the tab order');
    assert.ok(root().querySelector('[data-test-b]'), 'closed content stays in the DOM');

    await click(triggers()[1] as HTMLElement);
    assert.deepEqual(triggers().map((t) => t.getAttribute('aria-expanded')), ['false', 'true'], 'the caller owns which item is open');
  });

  test('...attributes land on the accordion and on each item', async function (assert) {
    await render(
      <template>
        <Accordion data-test-extra='1' as |A|>
          <A.Item @id='x' @isOpen={{false}} data-test-item-extra='2'>
            <:title>x</:title>
            <:content>y</:content>
          </A.Item>
        </Accordion>
      </template>,
    );
    assert.strictEqual(root().dataset['testExtra'], '1');
    assert.strictEqual(root().querySelector<HTMLElement>('[data-test-pretui-accordion-item]')?.dataset['testItemExtra'], '2');
  });

  test('a trigger inside a form does not submit it, and an item needs no @onClick', async function (assert) {
    let submits = 0;
    const onSubmit = (event: Event) => {
      event.preventDefault();
      submits++;
    };
    await render(
      <template>
        <form {{on 'submit' onSubmit}}>
          <Accordion as |A|>
            <A.Item @id='x' @isOpen={{false}}><:title>x</:title><:content>y</:content></A.Item>
          </Accordion>
        </form>
      </template>,
    );
    await click(triggers()[0] as HTMLElement);
    assert.strictEqual(submits, 0);
  });

  test('a disabled item does not report a click', async function (assert) {
    let clicks = 0;
    const onClick = () => clicks++;
    await render(
      <template>
        <Accordion as |A|>
          <A.Item @id='x' @isOpen={{false}} @disabled={{true}} @onClick={{onClick}}><:title>x</:title><:content>y</:content></A.Item>
        </Accordion>
      </template>,
    );
    assert.true(triggers()[0]?.disabled);
    triggers()[0]?.click();
    assert.strictEqual(clicks, 0);
  });

  test('titles are level 3 headings until @headingLevel says otherwise', async function (assert) {
    const levels = () =>
      triggers().map((t) => {
        let heading = t.closest('h1, h2, h3, h4, h5, h6, [role="heading"]');
        return heading?.getAttribute('aria-level') ?? heading?.tagName;
      });
    await render(
      <template>
        <Accordion as |A|>
          <A.Item @id='x' @isOpen={{false}}><:title>x</:title><:content>y</:content></A.Item>
        </Accordion>
      </template>,
    );
    assert.deepEqual(levels(), ['H3']);
    await render(
      <template>
        <Accordion @headingLevel={{2}} as |A|>
          <A.Item @id='x' @isOpen={{false}}><:title>x</:title><:content>y</:content></A.Item>
          <A.Item @id='z' @isOpen={{false}} @headingLevel={{4}}><:title>z</:title><:content>y</:content></A.Item>
        </Accordion>
      </template>,
    );
    assert.deepEqual(levels(), ['2', '4'], 'an item can set its own');
  });
});
