import { array } from '@ember/helper';
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';

import { Choreo } from '@cardstack/choreo';
import { not } from '@cardstack/pretui/helpers';
import { modifier } from 'ember-modifier';

import {
  DURATION,
  EASE,
  EASE_IN,
  MAX_FRAME_STEP,
  RISE,
  motionEnabled,
} from '../../ai-assistant/motion/tokens';

// How the notifications move, as two Choreo regions (ADR 007 §1.2). What moves
// only says what it is, with `{{motion id= role=}}`:
//
//   role='notification-panel'  the panel (notifications/panel.gts)
//   role='notification-item'   a row, a group's name or the updates

const enabled = () => motionEnabled('boxel-notification-motion');

interface LayerSignature {
  Element: HTMLDivElement;
  Blocks: { default: [] };
}

/** Holds the panel, which comes and goes at the top right. */
export class NotificationLayer extends Component<LayerSignature> {
  private enabled = enabled();

  <template>
    {{#if this.enabled}}
      <Choreo
        @id='notifications'
        class='layer'
        @maxFrameStep={{MAX_FRAME_STEP}}
        ...attributes
        as |c|
      >
        {{yield}}
        <c.Parallel>
          <c.Tween
            @of={{c.inserted 'notification-panel'}}
            @opacity={{array 0 1}}
            @y={{array -10 0}}
            @scale={{array 0.97 1}}
            @duration={{DURATION.enter}}
            @ease={{EASE}}
          />
          <c.Tween
            @of={{c.removed 'notification-panel'}}
            @opacity={{array 1 0}}
            @y={{array 0 -6}}
            @scale={{array 1 0.98}}
            @duration={{DURATION.feedback}}
            @ease={{EASE_IN}}
          />
        </c.Parallel>
      </Choreo>
    {{else}}
      <div class='layer' ...attributes>{{yield}}</div>
    {{/if}}
    <style scoped>
      /* Covers the main panel but takes no pointer: the panel and each toast
         take their own. */
      .layer {
        position: absolute;
        inset: 0;
        z-index: var(--host-profile-popover-z-index);
        pointer-events: none;
      }
    </style>
  </template>
}

// The panel opens with what it holds in place; only later changes move.
const OPENS_FOR_MS = 350;

interface ListSignature {
  Element: HTMLDivElement;
  Blocks: { default: [] };
}

/**
 * The panel's list. What arrives comes in where it belongs, what leaves
 * fades, and the rest glide to make room. Translate only, so text never
 * stretches: a card that settles takes its new size at once.
 */
export class NotificationListMotion extends Component<ListSignature> {
  private enabled = enabled();
  @tracked private isAwake = false;

  private wake = modifier(() => {
    let timer = setTimeout(() => (this.isAwake = true), OPENS_FOR_MS);
    return () => clearTimeout(timer);
  });

  <template>
    {{#if this.enabled}}
      <Choreo
        @id='notification-list'
        @idle={{not this.isAwake}}
        @inView={{true}}
        @maxFrameStep={{MAX_FRAME_STEP}}
        {{this.wake}}
        ...attributes
        as |c|
      >
        {{yield}}
        {{#if this.isAwake}}
          <c.Parallel>
            <c.Tween
              @of={{c.removed 'notification-item'}}
              @opacity={{array 1 0}}
              @scale={{array 1 0.98}}
              @duration={{DURATION.feedback}}
              @ease={{EASE_IN}}
            />
            <c.Move
              @of={{c.moved 'notification-item'}}
              @size={{false}}
              @duration={{DURATION.move}}
              @ease={{EASE}}
            />
            <c.Tween
              @of={{c.inserted 'notification-item'}}
              @opacity={{array 0 1}}
              @y={{array (minus RISE) 0}}
              @duration={{DURATION.enter}}
              @ease={{EASE}}
            />
          </c.Parallel>
        {{/if}}
      </Choreo>
    {{else}}
      <div ...attributes>{{yield}}</div>
    {{/if}}
  </template>
}

const minus = (n: number) => -n;
