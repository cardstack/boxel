/**
 * ADR 007 §1.4 for the camera: a `c.Camera3D` cue's curve is played by the
 * plane stack as platform animations (one transform per host, one depth
 * per raised layer, on one clock), which the stack follows for the pose
 * that projections and shadows read. A scrub cancels the flight and the
 * stack writes inline; the landing is written inline before the
 * animations go.
 */
import { Choreo, type ChoreoContext, PlaneStack } from '@cardstack/choreo';
import { setupChoreo } from '@cardstack/choreo/test-support';
import { render, settled } from '@ember/test-helpers';
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';
import { setupRenderingTest } from 'ember-qunit';
import { motion } from 'glimmer-motion';
import { animationsSettled } from 'glimmer-motion/test-support';
import { module, test } from 'qunit';

import { setupFixtureViewport } from '../../helpers/layout-fixture';
import { nextFrame } from '../../helpers/motion';

type Plane = 'ground' | 'subject';
const PLANES: Plane[] = ['ground', 'subject'];
const STAGE = 'position:relative;width:600px;height:400px;overflow:hidden';
const PLANE_STYLE = 'position:absolute;inset:0;transform-origin:0 0';

let ctx: ChoreoContext | undefined;
const grab = (c: ChoreoContext) => {
  ctx = c;
  return '';
};
let shot: Shot | undefined;
const seize = (s: Shot) => {
  shot = s;
};

class Shot extends Component<{
  Args: { seize: (self: Shot) => void; stack: PlaneStack<Plane> };
}> {
  @tracked take = 0;
  constructor(owner: unknown, args: { seize: (self: Shot) => void; stack: PlaneStack<Plane> }) {
    super(owner as never, args as never);
    args.seize(this);
  }
  <template>
    <div id='stage' style={{STAGE}} {{@stack.stageEl}}>
      <section style={{PLANE_STYLE}} {{@stack.host 'ground'}}></section>
      <section style={{PLANE_STYLE}} {{@stack.host 'subject'}}>
        <div style='position:absolute;left:100px;top:50px;width:20px;height:20px;background:#0af'></div>
      </section>
    </div>
    <Choreo
      @onCamera3D={{@stack.apply}}
      @onCamera3DFlight={{@stack.flight}}
      as |c|
    >
      {{grab c}}
      {{! a participant whose box changes with the take: the pass that plays the shot }}
      <div data-box style='width:{{this.take}}0px;height:20px' {{motion id='box'}}></div>
      <c.Camera3D @yaw={{40}} @pitch={{30}} @dolly={{1.2}} @duration={{0.6}} @ease='linear' />
    </Choreo>
  </template>
}

const hosts = () =>
  [...document.querySelectorAll<HTMLElement>('#stage > section')];
/** the animations on `el` that are still to play or playing */
const running = (el: Element) =>
  el
    .getAnimations()
    .filter((a) => a.playState !== 'finished' && a.playState !== 'idle');

module('Integration | choreo | a camera flight on the platform', function (hooks) {
  setupRenderingTest(hooks);
  setupFixtureViewport(hooks);
  setupChoreo(hooks);

  test('the hosts fly on platform animations the stack follows, and land inline', async function (assert) {
    const stack = new PlaneStack<Plane>({ origin: 0, planes: PLANES });
    await render(<template><Shot @seize={{seize}} @stack={{stack}} /></template>);
    shot!.take = 1;
    await settled();
    await nextFrame();
    await nextFrame();
    assert.true(
      hosts().every((el) => running(el).some((a) => (a.effect as KeyframeEffect).getKeyframes().some((k) => 'transform' in k))),
      'every host has a running transform animation',
    );
    const mid = stack.inspect().pose;
    assert.true(mid.yaw > 0 && mid.yaw < 40, `the stack follows the pose mid-flight (yaw ${mid.yaw.toFixed(1)})`);
    assert.false(stack.inspect().atRest, 'and stands apart');
    await settled();
    await animationsSettled();
    const landed = stack.inspect().pose;
    assert.strictEqual(Math.round(landed.yaw), 40, 'it lands on the shot');
    assert.true(hosts().every((el) => running(el).length === 0), 'the animations are gone');
    const painted = hosts()[1]!.style.transform;
    assert.true(painted !== '' && painted !== 'none', `the landing is written inline (${painted.slice(0, 30)}…)`);
    const rest = stack.inspect().atRest;
    assert.false(rest, 'a tilted shot is not rest');
  });

  test('a scrub cancels the flight: the stack writes the still inline', async function (assert) {
    const stack = new PlaneStack<Plane>({ origin: 0, planes: PLANES });
    await render(<template><Shot @seize={{seize}} @stack={{stack}} /></template>);
    shot!.take = 1;
    await settled();
    await nextFrame();
    const run = ctx!.run!;
    assert.true(hosts().some((el) => running(el).length > 0), 'flying on the platform');
    run.pause();
    run.time = 0.3;
    await nextFrame();
    await nextFrame();
    assert.true(hosts().every((el) => running(el).length === 0), 'the scrub cancelled the animations');
    const pose = stack.inspect().pose;
    assert.true(Math.abs(pose.yaw - 20) < 3, `and the still is the pose at that time (yaw ${pose.yaw.toFixed(1)})`);
    const inline = hosts()[1]!.style.transform;
    assert.true(inline !== '' && inline !== 'none', 'written inline');
    run.play();
    await settled();
    await animationsSettled();
    assert.strictEqual(Math.round(stack.inspect().pose.yaw), 40, 'and plays on to the shot');
  });

  test('a read through the stack each frame leaves the flight playing and the hosts unwritten', async function (assert) {
    const stack = new PlaneStack<Plane>({ origin: 0, planes: PLANES });
    await render(<template><Shot @seize={{seize}} @stack={{stack}} /></template>);
    shot!.take = 1;
    await settled();
    await nextFrame();
    // a style observer that answers by measuring (a frost solver, a
    // region's pass) must not hear the flight, or it feeds itself a frame
    let writes = 0;
    const observer = new MutationObserver((records) => (writes += records.length));
    hosts().forEach((el) => observer.observe(el, { attributeFilter: ['style'] }));
    const box = document.querySelector('#stage section:last-child div')!;
    const clock = () => running(hosts()[1]!)[0]?.currentTime as number;
    const start = clock();
    const flats: number[] = [];
    for (let i = 0; i < 8; i++) {
      flats.push(stack.read(() => box.getBoundingClientRect().width));
      await nextFrame();
    }
    await Promise.resolve();
    observer.disconnect();
    assert.strictEqual(writes, 0, 'no host style is written while the platform flies it');
    assert.true(clock() > start, `the flight's clock runs under the reads (${Math.round(start)} → ${Math.round(clock())} ms)`);
    assert.false(running(hosts()[1]!)[0]?.pending ?? true, 'and is not held pending');
    const k = document.querySelector('#stage')!.getBoundingClientRect().width / 600;
    assert.true(flats.every((w) => Math.abs(w / k - 20) < 0.5), 'every read is flat');
    await settled();
    await animationsSettled();
    assert.strictEqual(Math.round(stack.inspect().pose.yaw), 40, 'and it lands on the shot');
  });

  test('a shot replayed where it stands flies nothing', async function (assert) {
    const stack = new PlaneStack<Plane>({ origin: 0, planes: PLANES });
    await render(<template><Shot @seize={{seize}} @stack={{stack}} /></template>);
    shot!.take = 1;
    await settled();
    await animationsSettled();
    const landed = hosts()[1]!.style.transform;
    // the next pass plays the score again, the camera already on its shot
    shot!.take = 2;
    await settled();
    await nextFrame();
    await nextFrame();
    assert.true(hosts().every((el) => running(el).length === 0), 'no host is flown');
    assert.strictEqual(hosts()[1]!.style.transform, landed, 'the shot stands as written');
    assert.strictEqual(Math.round(stack.inspect().pose.yaw), 40, 'on its pose');
  });
});
