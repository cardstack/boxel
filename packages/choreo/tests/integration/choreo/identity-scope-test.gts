/**
 * ADR 018 §1.2 and §1.3: what the orchestrator pairs is scoped. A thing
 * leaves one place and the same identity arrives in another; whether the
 * two are paired (one flight) or not (a leave and an arrival) depends on
 * whether the pass stays in one scope or changes it, and, when it changes,
 * on whether the arriving role is declared crossing. Both pairing paths
 * are checked: a counterpart in one region, and a far match across two.
 */
import { Choreo } from '@cardstack/choreo';
import { nextRun, runOf, setupChoreo } from '@cardstack/choreo/test-support';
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

const isA = (side: string) => side === 'a';
const isB = (side: string) => side === 'b';

interface Args {
  /** both places in one region (a counterpart), or one region each (a far match) */
  apart: boolean;
  role: string;
  seize: (self: Stage) => void;
}

class Stage extends Component<{ Args: Args }> {
  @tracked side = 'a';
  @tracked scope = 'one';
  constructor(owner: unknown, args: Args) {
    super(owner as never, args as never);
    args.seize(this);
  }
  <template>
    <div
      class='scoped'
      data-choreo-scope={{this.scope}}
      data-choreo-crossing='crosser'
    >
      {{#if @apart}}
        <Choreo class='region left' as |c|>
          {{#if (isA this.side)}}
            <div class='thing at-a' {{motion id='thing' role=@role}}></div>
          {{/if}}
          <c.Move @of={{c.received}} @duration={{0.4}} @ease='linear' />
          <c.Tween
            @of={{c.inserted}}
            @opacity={{array 0 1}}
            @duration={{0.2}}
          />
          <c.Tween @of={{c.removed}} @opacity={{0}} @duration={{0.2}} />
        </Choreo>
        <Choreo class='region right' as |c|>
          {{#if (isB this.side)}}
            <div class='thing at-b' {{motion id='thing' role=@role}}></div>
          {{/if}}
          <c.Move @of={{c.received}} @duration={{0.4}} @ease='linear' />
          <c.Tween
            @of={{c.inserted}}
            @opacity={{array 0 1}}
            @duration={{0.2}}
          />
          <c.Tween @of={{c.removed}} @opacity={{0}} @duration={{0.2}} />
        </Choreo>
      {{else}}
        <Choreo class='region whole' as |c|>
          {{#if (isA this.side)}}
            <div class='thing at-a' {{motion id='thing' role=@role}}></div>
          {{/if}}
          {{#if (isB this.side)}}
            <div class='thing at-b' {{motion id='thing' role=@role}}></div>
          {{/if}}
          <c.Move @of={{c.received}} @duration={{0.4}} @ease='linear' />
          <c.Tween
            @of={{c.inserted}}
            @opacity={{array 0 1}}
            @duration={{0.2}}
          />
          <c.Tween @of={{c.removed}} @opacity={{0}} @duration={{0.2}} />
        </Choreo>
      {{/if}}
    </div>
    <style>
      .scoped {
        position: relative;
        width: 600px;
        height: 200px;
      }
      .scoped .region {
        position: absolute;
        top: 0;
        height: 200px;
      }
      .scoped .left,
      .scoped .whole {
        left: 0;
        width: 600px;
      }
      .scoped .right {
        left: 300px;
        width: 300px;
      }
      .scoped .thing {
        position: absolute;
        top: 20px;
        width: 80px;
        height: 80px;
      }
      .scoped .whole .at-b {
        left: 400px;
      }
    </style>
  </template>
}

/**
 * Move the thing from its first place to its second, changing the scope
 * in the same render when `cross` is set, and say whether the arrival was
 * paired: the run that plays at the second place flies it there from the
 * first (a Move on the receiver) or only fades it in
 */
async function moveThing(
  role: string,
  apart: boolean,
  cross: boolean,
): Promise<boolean> {
  await render(
    <template>
      <Stage @seize={{seize}} @role={{role}} @apart={{apart}} />
    </template>,
  );
  const root = document.querySelector<HTMLElement>(
    apart ? '.region.right' : '.region.whole',
  )!;
  await nextRun(root, () => {
    stage!.side = 'b';
    if (cross) {
      stage!.scope = 'two';
    }
  });
  const run = runOf(root);
  const paired = Boolean(
    run?.cues.some(
      (c) =>
        c.kind === 'move' && c.sprite.id === 'thing' && c.sprite.counterpart,
    ),
  );
  await settled();
  await animationsSettled();
  return paired;
}

module('Integration | choreo | identity scope (ADR 018)', function (hooks) {
  setupRenderingTest(hooks);
  setupFixtureViewport(hooks);
  setupChoreo(hooks);

  test('§1.2: within one scope, a counterpart pairs', async function (assert) {
    assert.true(await moveThing('plain', false, false));
  });

  test('§1.2: within one scope, a far match pairs', async function (assert) {
    assert.true(await moveThing('plain', true, false));
  });

  test('§1.3: across a change of scope, a counterpart of a role not declared crossing does not pair', async function (assert) {
    assert.false(await moveThing('plain', false, true));
  });

  test('§1.3: across a change of scope, a far match of a role not declared crossing does not pair', async function (assert) {
    assert.false(await moveThing('plain', true, true));
  });

  test('§1.3: across a change of scope, a counterpart of a crossing role pairs', async function (assert) {
    assert.true(await moveThing('crosser', false, true));
  });

  test('§1.3: across a change of scope, a far match of a crossing role pairs', async function (assert) {
    assert.true(await moveThing('crosser', true, true));
  });
});
