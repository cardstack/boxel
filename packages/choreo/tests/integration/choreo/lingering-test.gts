/**
 * A heavy leaver can fade as only its lighter parts: its participants marked
 * `data-choreo-lingers` stay where they stood as it fades, and everything
 * else it holds goes the moment it leaves, hidden before the lift puts it
 * back in the page, so it is never styled again.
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

/** what the board holds: enough to see it never comes back */
const SPANS = [...Array(40).keys()];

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
      class='lingering-stage'
      style='position:relative;width:600px;height:400px'
      as |c|
    >
      {{#if this.shown}}
        <div class='board' {{motion id='board' role='board'}}>
          <div class='content'>
            {{#each SPANS as |i|}}<span>{{i}}</span>{{/each}}
          </div>
          {{! in flow after the content: laid out without it, it would rise }}
          <div
            class='wall'
            data-choreo-lingers
            {{motion id='wall' role='wall'}}
          ></div>
        </div>
      {{/if}}
      <c.Tween
        @of={{c.removed 'board'}}
        @opacity={{0}}
        @duration={{1}}
        @ease='linear'
      />
    </Choreo>
    <style>
      .lingering-stage .board {
        position: absolute;
        left: 20px;
        top: 30px;
        width: 300px;
        padding: 10px;
        background: #222;
      }
      .lingering-stage .content {
        height: 120px;
      }
      .lingering-stage .wall {
        height: 50px;
        background: #0af;
      }
    </style>
  </template>
}

const lifted = () =>
  document.querySelector<HTMLElement>(
    '.lingering-stage [data-choreo-orphan].board',
  );

module(
  'Integration | choreo | what lingers as a leaver fades',
  function (hooks) {
    setupRenderingTest(hooks);
    setupFixtureViewport(hooks);
    setupChoreo(hooks);

    test('a lingering part stays where it stood and the rest goes at once', async function (assert) {
      await render(<template><Stage @seize={{seize}} /></template>);
      const root = document.querySelector<HTMLElement>('.lingering-stage')!;
      const stood = document
        .querySelector<HTMLElement>('.lingering-stage .wall')!
        .getBoundingClientRect();
      const run = await nextRun(root, () => {
        stage!.shown = false;
      });
      assert.ok(run, 'the board leaves');
      await settled();
      await seekRun(run!, 0);

      const board = lifted();
      assert.ok(board, 'the board is lifted');
      const content = board!.querySelector<HTMLElement>('.content');
      assert.strictEqual(
        content ? getComputedStyle(content).display : 'gone',
        'none',
        'what it holds goes at once',
      );
      const wall = board!.querySelector<HTMLElement>('.wall')!;
      const now = wall.getBoundingClientRect();
      assert.deepEqual(
        [now.x, now.y, now.width, now.height].map(Math.round),
        [stood.x, stood.y, stood.width, stood.height].map(Math.round),
        'the lingering part stands where it stood',
      );
      await seekRun(run!, 0.5);
      assert.strictEqual(
        Number(getComputedStyle(board!).opacity).toFixed(2),
        '0.50',
        'and fades with the board',
      );

      run!.play();
      await settled();
      await animationsSettled();
    });
  },
);
