// Pretui — the template helpers, called from a template the way host and
// card templates call them.
//
// Run with `boxel test`; deployment leaves `*.test.gts` off the realm.
import { module, test } from 'qunit';
import { find, focus, render, settled } from '@ember/test-helpers';
import { tracked } from '@glimmer/tracking';
import { setupCardTest } from '@cardstack/host/tests/helpers';
import {
  add,
  and,
  bool,
  cn,
  coalesce,
  divide,
  element,
  eq,
  gt,
  gte,
  lt,
  lte,
  multiply,
  not,
  or,
  subtract,
} from './helpers';

class Flag {
  @tracked flag = true;
}

module('Pretui | helpers', function (hooks) {
  setupCardTest(hooks);

  test('comparisons and boolean logic', async function (assert) {
    await render(
      <template>
        <span data-test='eq'>{{eq 1 1}} {{eq 1 2}}</span>
        <span data-test='not'>{{not 0}} {{not 'a'}}</span>
        <span data-test='bool'>{{bool ''}} {{bool 'a'}}</span>
        <span data-test='and'>{{and 1 2 3}} {{and 1 0 3}}</span>
        <span data-test='or'>{{or 0 0 3}} {{or 0 0 0}}</span>
        <span data-test='order'>{{lt 1 2}}
          {{lte 2 2}}
          {{gt 1 2}}
          {{gte 2 3}}</span>
        <span data-test='coalesce'>{{coalesce null 'x'}}
          {{coalesce 0 9}}</span>
      </template>,
    );
    assert.dom('[data-test="eq"]').hasText('true false');
    assert.dom('[data-test="not"]').hasText('true false');
    assert.dom('[data-test="bool"]').hasText('false true');
    assert.dom('[data-test="and"]').hasText('true false');
    assert.dom('[data-test="or"]').hasText('true false');
    assert.dom('[data-test="order"]').hasText('true true false false');
    assert.dom('[data-test="coalesce"]').hasText('x 0');
  });

  test('arithmetic', async function (assert) {
    await render(
      <template>
        <span data-test='math'>{{add 2 3}}
          {{subtract 2 3}}
          {{multiply 2 3}}
          {{divide 3 2}}</span>
      </template>,
    );
    assert.dom('[data-test="math"]').hasText('5 -1 6 1.5');
    assert.throws(() => divide(1, 0), /Cannot divide by zero/);
  });

  test('element renders the tag it is given, and a div by default', async function (assert) {
    let tag: 'section' | undefined = 'section';
    let none: 'section' | undefined = undefined;
    await render(
      <template>
        {{#let (element tag) as |Tag|}}
          <Tag data-test='chosen'>in a section</Tag>
        {{/let}}
        {{#let (element none) as |Tag|}}
          <Tag data-test='default'>in a div</Tag>
        {{/let}}
      </template>,
    );
    assert.dom('section[data-test="chosen"]').hasText('in a section');
    assert.dom('div[data-test="default"]').hasText('in a div');
  });

  test('element keeps its element when the helper runs again for the same tag', async function (assert) {
    let state = new Flag();
    await render(
      <template>
        {{#let (element (if state.flag 'section' 'section')) as |Tag|}}
          <Tag data-test='kept'><input
              aria-label='Field'
              data-test='field'
            /></Tag>
        {{/let}}
      </template>,
    );
    let before = find('[data-test="kept"]');
    await focus('[data-test="field"]');
    state.flag = false;
    await settled();
    assert.strictEqual(find('[data-test="kept"]'), before);
    assert.dom('[data-test="field"]').isFocused();
  });

  test('cn keeps truthy class names and the names of truthy named arguments', async function (assert) {
    let missing: string | undefined = undefined;
    let framed = true;
    let compact = false;
    await render(
      <template>
        <div
          data-test='mixed'
          class={{cn
            'card'
            missing
            ''
            'wide'
            framed-card=framed
            compact=compact
            no-menu=missing
            tone='quiet'
          }}
        ></div>
        <div data-test='positional' class={{cn 'a' missing 'b'}}></div>
        <div data-test='named-only' class={{cn on=framed off=compact}}></div>
      </template>,
    );
    assert
      .dom('[data-test="mixed"]')
      .hasAttribute('class', 'card wide framed-card tone');
    assert.dom('[data-test="positional"]').hasAttribute('class', 'a b');
    assert.dom('[data-test="named-only"]').hasAttribute('class', 'on');
    assert.strictEqual(cn('x', 0, 7, { y: 1, z: 0 }), 'x 7 y');
    assert.strictEqual(cn('a', ['b'] as never), 'a');
  });
});
