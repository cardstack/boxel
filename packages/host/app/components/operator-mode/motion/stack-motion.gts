import { array } from '@ember/helper';
import { htmlSafe } from '@ember/template';
import Component from '@glimmer/component';

import { Choreo } from '@cardstack/choreo';

import {
  DURATION,
  EASE,
  EASE_IN,
  MAX_FRAME_STEP,
  motionEnabled,
} from '../../ai-assistant/motion/tokens';

import type { Depth, PropSource, Query } from '@cardstack/choreo';

// A stack's motion, as one declarative Choreo region around its cards:
// opening, closing, expanding, and reflowing cards are plain state changes;
// Choreo observes the render pass and plays this score over what opened out
// of a pressed tile, what returns to its tile, and what moved on the stack.
// Components carry only `{{motion id= role=}}`, `data-choreo-surface`, and
// `data-choreo-crop` — zero animation logic in components or state services.

type Changeset = Parameters<Extract<PropSource, Function>>[1];
type Sprite = Parameters<Extract<PropSource, Function>>[0];

export const STACK_ITEM_ROLE = 'stack-item';

const SPRING = {
  arrive: { stiffness: 360, damping: 30, mass: 1 },
} as const;

// Shared iOS-style ease-out curve for front and back stack flights. The back
// stack card (`BACK_DURATION`) runs a tad longer than the front tile <-> card
// flight (`FLIGHT_DURATION`) so it settles gently just after the front lands.
const FLIGHT_DURATION = 0.38;
const BACK_DURATION = 0.43;
const FLIGHT_EASE = [0.22, 1, 0.36, 1] as const;

const FADE = [0.33, 0, 0.2, 1] as const;

// What a card on a stack opens from and returns to: any fitted, embedded, or
// atom card tile (live or prerendered), a cards-grid item, or a control.
// Choreo captures the pressed element's box and face at pointerdown and keeps
// it as the card's `returnAddress`, so closing the card flies it right back
// into the tile it came from. When a click covers and narrows a wide parent
// card (`1200px -> 666px`), `still` carries a frozen picture of the parent at
// its pre-click width and scales it down (`1.0 -> 0.555`) cleanly behind the
// opening card—avoiding any `1.8x` text blowup, bottom overflow, or surface
// mismatch.
export const STACK_PRESS = {
  header: '[data-stack-item-header]',
  identity: 'data-boxel-card-id',
  role: STACK_ITEM_ROLE,
  skin: false,
  still: '[data-stack-item]',
  source:
    '[data-boxel-card-id][data-boxel-card-format="fitted"], [data-boxel-card-id][data-boxel-card-format="embedded"], [data-boxel-card-id][data-boxel-card-format="atom"], [data-cards-grid-item], button:not([data-choreo-press-proxy]), a[href], [role="button"]',
};

// Declarative depth layers for the stack region: monotonic plane order from
// frame 0 through settle — covered parent stays at its resting z-index (1),
// opening card holds strictly above it (2001), and a returning card (`home`,
// 3001) always flies above everything it crosses.
export const STACK_DEPTH: Depth = {
  within: ['live', 'still', 'header'],
  over: ['counterpart', 'received', 'home'],
};

const OPENING_Z = 2001;

const DEPARTED: Query = { role: STACK_ITEM_ROLE, type: 'departed' };

const isTopCard = (sprite: Sprite, changeset: Changeset) =>
  !changeset
    .sprites([
      { role: STACK_ITEM_ROLE, type: 'kept' },
      { role: STACK_ITEM_ROLE, type: 'inserted' },
    ])
    .some(
      (other) =>
        other !== sprite &&
        Boolean(
          sprite.element.compareDocumentPosition(other.element) &
          Node.DOCUMENT_POSITION_FOLLOWING,
        ),
    );

const reducesMotion = () =>
  typeof matchMedia === 'function' &&
  matchMedia('(prefers-reduced-motion: reduce)').matches;

const paintedTranslation = (sprite: Sprite) => {
  const matrix = new DOMMatrixReadOnly(
    getComputedStyle(sprite.element).transform,
  );
  return { x: matrix.m41, y: matrix.m42 };
};

const STILL = ['none', 'none'];

const slideUpOnTop: PropSource = (sprite, changeset) =>
  isTopCard(sprite, changeset) && !reducesMotion()
    ? [`translate(0px, ${sprite.final?.page.height ?? 0}px)`, 'none']
    : STILL;

const fadeInOnTopWhenReduced: PropSource = (sprite, changeset) =>
  reducesMotion() && isTopCard(sprite, changeset) ? [0, 1] : [1, 1];

const DROP = 18;
const dropOut: PropSource = (sprite) => {
  const { x, y } = paintedTranslation(sprite);
  const from = `translate(${x}px, ${y}px)`;
  return reducesMotion()
    ? [from, from]
    : [from, `translate(${x}px, ${y + DROP}px)`];
};

const reflowPhone: PropSource = (sprite, changeset) => {
  const from = sprite.initial?.page;
  const to = sprite.final?.page;
  if (!from || !to || reducesMotion()) {
    return STILL;
  }
  const painted = paintedTranslation(sprite);
  const zoom = changeset.measureZoom || 1;
  const x =
    painted.x + (from.x + from.width / 2 - (to.x + to.width / 2)) / zoom;
  const y = painted.y + (from.y - to.y) / zoom;
  return Math.abs(x) < 0.5 && Math.abs(y) < 0.5
    ? STILL
    : [`translate(${x}px, ${y}px)`, 'none'];
};

const SLOW_FRAME_ALLOWANCE = 0.5;
const COVERED_CARD_STYLE = htmlSafe(
  `--stack-item-covered-delay: ${DURATION.space + SLOW_FRAME_ALLOWANCE}s`,
);

interface Signature {
  Element: HTMLDivElement;
  Args: {
    /** a phone-width viewport: cards are full width and slide over each other */
    phone?: boolean;
  };
  Blocks: { default: [] };
}

export default class StackMotion extends Component<Signature> {
  private enabled = motionEnabled('boxel-stack-motion');

  <template>
    {{#if this.enabled}}
      {{#if @phone}}
        <Choreo
          @maxFrameStep={{MAX_FRAME_STEP}}
          style={{COVERED_CARD_STYLE}}
          ...attributes
          as |c|
        >
          {{yield}}
          <c.Parallel>
            <c.Tween
              @of={{c.inserted STACK_ITEM_ROLE}}
              @transform={{slideUpOnTop}}
              @opacity={{fadeInOnTopWhenReduced}}
              @duration={{DURATION.space}}
              @ease={{EASE}}
            />
            <c.Tween
              @of={{DEPARTED}}
              @opacity={{0}}
              @transform={{dropOut}}
              @duration={{DURATION.exit}}
              @ease={{EASE_IN}}
            />
            <c.Tween
              @of={{c.kept STACK_ITEM_ROLE}}
              @transform={{reflowPhone}}
              @duration={{DURATION.space}}
              @ease={{EASE}}
            />
          </c.Parallel>
        </Choreo>
      {{else}}
        <Choreo
          @press={{STACK_PRESS}}
          @depth={{STACK_DEPTH}}
          @maxFrameStep={{MAX_FRAME_STEP}}
          style={{COVERED_CARD_STYLE}}
          ...attributes
          as |c|
        >
          {{yield}}
          {{! Cards staying on the stack (covered, uncovered, expanded,
              restored) scale uniformly pinned to top-center (`crop` clips any
              bottom overflow so cards stay contained inside the viewport and
              never crop on uncover). Covered parents fly as a `still` scaling
              down from 1.0 -> 0.555 so wide cards never pop to 1.8x. }}
          <c.Crossing
            @movers='moved'
            @size='crop'
            @duration={{BACK_DURATION}}
            @ease={{FLIGHT_EASE}}
            @leave={{DURATION.enter}}
            @arrive={{DURATION.enter}}
          />
          {{! Tile -> stacked card: opens out of the pressed tile on the same
              duration/ease clock as the receding parent card. }}
          <c.Hold @of={{c.opening STACK_ITEM_ROLE}} @zIndex={{OPENING_Z}} />
          <c.Move
            @of={{c.opening STACK_ITEM_ROLE}}
            @from={{c.returnAddress}}
            @size='clip'
            @duration={{FLIGHT_DURATION}}
            @ease={{FLIGHT_EASE}}
          />
          {{! Fallback when a card opens from nothing on screen: lifts gently
              into place on the arrive spring. }}
          <c.Spring
            @of={{c.arriving STACK_ITEM_ROLE}}
            @y={{array 24 0}}
            @spring={{SPRING.arrive}}
          />
          <c.Tween
            @of={{c.arriving STACK_ITEM_ROLE}}
            @opacity={{array 0 1}}
            @duration={{DURATION.enter}}
            @ease={{FADE}}
          />
          {{! Fallback when a card closes with no return tile visible: drops
              and fades cleanly. }}
          <c.Tween
            @of={{c.departing STACK_ITEM_ROLE}}
            @y={{array 0 18}}
            @opacity={{0}}
            @duration={{DURATION.exit}}
            @ease={{EASE_IN}}
          />
          {{! Stacked card -> tile: shrinks back into the exact tile it opened
              from, above the stack, synchronized with the uncovering parent. }}
          <c.Move
            @of={{c.returning STACK_ITEM_ROLE}}
            @to={{c.returnAddress}}
            @size='clip'
            @duration={{FLIGHT_DURATION}}
            @ease={{FLIGHT_EASE}}
          />
        </Choreo>
      {{/if}}
    {{else}}
      <div ...attributes>{{yield}}</div>
    {{/if}}
  </template>
}
