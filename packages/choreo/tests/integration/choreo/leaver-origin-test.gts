/**
 * A leaver is out of the document when the pass reads where its values
 * stand, so they are read once the pass has lifted it back in, all the
 * lifted leavers together. Its fade starts where the stylesheet stood it,
 * not at a default: a leaver the stylesheet shows at 0.6 fades from 0.6.
 */
import { Choreo } from '@cardstack/choreo';
import { nextRun, seekRun, setupChoreo } from '@cardstack/choreo/test-support';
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

class Stage extends Component<{ Args: { seize: (self: Stage) => void } }> {
  @tracked shown = true;
  constructor(owner: unknown, args: { seize: (self: Stage) => void }) {
    super(owner as never, args as never);
    args.seize(this);
  }
  <template>
    <Choreo
      class='leaver-stage'
      style='position:relative;width:600px;height:300px'
      as |c|
    >
      {{#if this.shown}}
        <div class='leaver' {{motion id='leaver' role='leaver'}}>
          <span>one</span><span>two</span>
        </div>
        <div class='other' {{motion id='other' role='leaver'}}></div>
      {{/if}}
      <c.Tween
        @of={{c.removed 'leaver'}}
        @opacity={{0}}
        @duration={{1}}
        @ease='linear'
      />
    </Choreo>
    <style>
      .leaver-stage .leaver,
      .leaver-stage .other {
        position: absolute;
        top: 0;
        width: 200px;
        height: 120px;
        background: #333;
      }
      .leaver-stage .leaver { left: 0; opacity: 0.6; }
      .leaver-stage .other { left: 300px; opacity: 0.4; }
    </style>
  </template>
}

const lifted = (cls: string) =>
  document.querySelector<HTMLElement>(
    `.leaver-stage [data-choreo-orphan].${cls}`,
  );
const opacityOf = (el: HTMLElement | null) =>
  el ? Number(getComputedStyle(el).opacity) : NaN;

module('Integration | choreo | a leaver fades from where it stood', function (hooks) {
  setupRenderingTest(hooks);
  setupFixtureViewport(hooks);
  setupChoreo(hooks);

  test('each lifted leaver starts its fade at its own stylesheet value', async function (assert) {
    await render(<template><Stage @seize={{seize}} /></template>);
    const root = document.querySelector<HTMLElement>('.leaver-stage')!;
    const run = await nextRun(root, () => {
      stage!.shown = false;
    });
    assert.ok(run, 'the leavers run');
    await settled();

    await seekRun(run!, 0);
    assert.strictEqual(
      opacityOf(lifted('leaver')).toFixed(2),
      '0.60',
      'the first leaver starts where the stylesheet stood it',
    );
    assert.strictEqual(
      opacityOf(lifted('other')).toFixed(2),
      '0.40',
      'and the second at its own',
    );
    await seekRun(run!, 0.5);
    assert.strictEqual(
      opacityOf(lifted('leaver')).toFixed(2),
      '0.30',
      'half way, half of its own',
    );

    run!.play();
    await settled();
    await animationsSettled();
  });
});
