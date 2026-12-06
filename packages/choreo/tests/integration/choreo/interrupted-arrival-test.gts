/**
 * An arrival cut off by the run that replaces it lands (ADR 007): a card
 * still rising in on a spring when another card arrives is, to the
 * replacing pass, already there, so nothing would ever finish its rise.
 * Its own run lands it as it is cancelled, whatever drove it: a tween or a
 * spring.
 */
import { Choreo } from '@cardstack/choreo';
import {
  setupChoreo,
  strandedTransforms,
} from '@cardstack/choreo/test-support';
import { array } from '@ember/helper';
import { render, settled } from '@ember/test-helpers';
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';
import { setupRenderingTest } from 'ember-qunit';
import { motion } from 'glimmer-motion';
import { animationsSettled } from 'glimmer-motion/test-support';
import { module, test } from 'qunit';

import { setupFixtureViewport } from '../../helpers/layout-fixture';

let stage: Stage | undefined;
const seize = (s: Stage) => {
  stage = s;
};

/** a slow spring, so the second card arrives while the first is still rising */
const RISE = { damping: 30, stiffness: 40, type: 'spring' } as const;

class Stage extends Component<{ Args: { seize: (self: Stage) => void } }> {
  @tracked cards: string[] = [];
  constructor(owner: unknown, args: { seize: (self: Stage) => void }) {
    super(owner as never, args as never);
    args.seize(this);
  }
  <template>
    <Choreo class='stage' style='position:relative;width:400px' as |c|>
      {{#each this.cards key='@identity' as |id|}}
        <div
          class='card'
          data-card={{id}}
          {{motion id=id role='card'}}
        >{{id}}</div>
      {{/each}}
      <c.Spring @of={{c.inserted 'card'}} @y={{array 24 0}} @spring={{RISE}} />
    </Choreo>
    <style>
      .stage .card {
        height: 40px;
      }
    </style>
  </template>
}

const transformOf = (id: string) =>
  getComputedStyle(document.querySelector(`[data-card="${id}"]`)!).transform;

module('Integration | choreo | interrupted arrival', function (hooks) {
  setupRenderingTest(hooks);
  setupFixtureViewport(hooks);
  setupChoreo(hooks);

  test('a card rising in on a spring lands when another arrival replaces its run', async function (assert) {
    await render(<template><Stage @seize={{seize}} /></template>);
    stage!.cards = ['rose'];
    await new Promise((r) => setTimeout(r, 60));
    assert.notStrictEqual(
      transformOf('rose'),
      'none',
      'the first card is still rising when the second arrives',
    );
    stage!.cards = ['rose', 'violet'];
    await settled();
    await animationsSettled();
    assert.strictEqual(
      transformOf('rose'),
      'none',
      'the first card stands where it belongs',
    );
    assert.strictEqual(transformOf('violet'), 'none', 'and so does the second');
    assert.deepEqual(
      strandedTransforms(document.querySelector<HTMLElement>('.stage')!),
      [],
      'nothing is left part-way',
    );
  });
});
