/**
 * ADR 019 §1.4: a pass keeps the run when the timeline is the one the run
 * compiled from. A crossing's score is the same from render to render, its
 * functions included, so a render that changes nothing the crossing sees
 * (a counter beside it) is kept on the fast path, without a replacement.
 * Its receiver's zIndex was a function made afresh in every render, which
 * read as an edited timeline every time.
 */
import { Choreo } from '@cardstack/choreo';
import {
  nextRun,
  observePasses,
  type PassRecord,
  setupChoreo,
} from '@cardstack/choreo/test-support';
import { render, settled } from '@ember/test-helpers';
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';
import { setupRenderingTest } from 'ember-qunit';
import { motion } from 'glimmer-motion';
import { animationsSettled } from 'glimmer-motion/test-support';
import { module, test } from 'qunit';

import { setupFixtureViewport } from '../../helpers/layout-fixture';
import { nextFrame } from '../../helpers/motion';

let stage: Stage | undefined;
const seize = (s: Stage) => {
  stage = s;
};

class Stage extends Component<{ Args: { seize: (self: Stage) => void } }> {
  @tracked big = false;
  /** a value beside the crossing that no participant's layout reads */
  @tracked count = 0;
  constructor(owner: unknown, args: { seize: (self: Stage) => void }) {
    super(owner as never, args as never);
    args.seize(this);
  }
  <template>
    <Choreo
      class='crossing-keep-stage'
      style='position:relative;width:400px;height:300px'
      as |c|
    >
      {{#if this.big}}
        <div
          style='position:absolute;left:150px;top:100px;width:200px;height:150px;background:#0af'
          {{motion id='card' role='card'}}
        ></div>
      {{else}}
        <div
          style='position:absolute;left:10px;top:10px;width:60px;height:40px;background:#0af'
          {{motion id='card' role='card'}}
        ></div>
      {{/if}}
      <span
        class='count'
        style='position:absolute;right:0;bottom:0;width:40px'
      >{{this.count}}</span>
      <c.Crossing @duration={{2}} />
    </Choreo>
  </template>
}

module('Integration | choreo | a crossing is kept through a render it does not see', function (hooks) {
  setupRenderingTest(hooks);
  setupFixtureViewport(hooks);
  setupChoreo(hooks);

  test('an unrelated render mid-flight takes the fast keep', async function (assert) {
    await render(<template><Stage @seize={{seize}} /></template>);
    const root = document.querySelector<HTMLElement>('.crossing-keep-stage')!;
    const run = await nextRun(root, () => {
      stage!.big = true;
    });
    assert.ok(run, 'the crossing runs');
    await nextFrame();
    await nextFrame();

    const paths: string[] = [];
    const stop = observePasses((p: PassRecord) => paths.push(p.path));
    try {
      for (let i = 1; i <= 3; i++) {
        stage!.count = i;
        await settled();
        await nextFrame();
      }
    } finally {
      stop();
    }
    assert.deepEqual(
      paths,
      ['fast-keep', 'fast-keep', 'fast-keep'],
      'every render is kept on the fast path',
    );
    assert.false(run!.isDone(), 'and the crossing is still flying');

    run!.play();
    await settled();
    await animationsSettled();
  });
});
