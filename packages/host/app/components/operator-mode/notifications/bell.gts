import { array } from '@ember/helper';
import { on } from '@ember/modifier';
import { service } from '@ember/service';
import Component from '@glimmer/component';

import Bell from '@cardstack/boxel-icons/bell';
import TriangleAlert from '@cardstack/boxel-icons/triangle-alert';
import { motion } from 'glimmer-motion';

import { cn } from '@cardstack/boxel-ui/helpers';

import type NotificationsService from '@cardstack/host/services/notifications';

interface Signature {
  Element: HTMLButtonElement;
}

const MOST = 999;

const POP_FROM = { scale: 0.7 };
const POP_TO = { scale: 1 };
const POP = { type: 'spring', stiffness: 520, damping: 18 } as const;

/**
 * Opens and closes the notifications. It has the submode switcher's dark face,
 * and the Boxel button's while it is open. The number is how many answers are
 * wanted of the user.
 */
export default class NotificationBell extends Component<Signature> {
  @service declare private notifications: NotificationsService;

  private get count() {
    let { waiting } = this.notifications;
    return waiting > MOST ? `${MOST}+` : String(waiting || '');
  }

  private get label() {
    let { waiting, hasUrgent, hasUnread } = this.notifications;
    if (waiting) {
      return `Alerts, ${waiting} waiting on you${hasUrgent ? ', at least one urgent' : ''}`;
    }
    return hasUnread ? 'Alerts, new updates' : 'Alerts';
  }

  <template>
    <button
      type='button'
      class={{cn 'bell' is-open=this.notifications.isOpen}}
      aria-label={{this.label}}
      aria-expanded={{if this.notifications.isOpen 'true' 'false'}}
      {{on 'click' this.notifications.toggle}}
      data-notification-bell
      data-test-notification-bell
      ...attributes
    >
      <Bell width='20' height='20' aria-hidden='true' />
      {{! A new count is a new mark, which pops. }}
      {{#each (array this.count) key='@identity' as |count|}}
        {{#if count}}
          <span
            class={{cn 'count' is-urgent=this.notifications.hasUrgent}}
            {{motion initial=POP_FROM animate=POP_TO transition=POP}}
            aria-hidden='true'
            data-test-notification-count={{if
              this.notifications.hasUrgent
              'urgent'
              'needs-you'
            }}
          >
            {{#if this.notifications.hasUrgent}}
              <TriangleAlert class='sign' width='12' height='12' />
            {{/if}}
            {{count}}
          </span>
        {{else if this.notifications.hasUnread}}
          <span
            class='dot'
            aria-hidden='true'
            data-test-notification-dot
          ></span>
        {{/if}}
      {{/each}}
    </button>
    <style scoped>
      .bell {
        display: flex;
        flex: none;
        align-items: center;
        justify-content: center;
        gap: var(--boxel-sp-2xs);
        height: var(--container-button-size);
        min-width: var(--container-button-size);
        padding: 0 var(--boxel-sp-xs);
        border: none;
        border-radius: var(--submode-bar-item-border-radius);
        outline: var(--submode-bar-item-outline);
        background-color: var(--boxel-dark);
        box-shadow: var(--submode-bar-item-box-shadow);
        color: var(--boxel-highlight);
        font: 600 var(--boxel-font-sm);
        cursor: pointer;
      }
      /* Over the black, which would otherwise show the page through. */
      .bell:hover:not(.is-open) {
        background-color: color-mix(
          in oklch,
          var(--boxel-light) 14%,
          var(--boxel-dark)
        );
      }
      /* As the Boxel button at the other end of the bar, open over the
         dashboard. */
      .bell.is-open {
        background-color: var(--boxel-highlight);
        color: var(--boxel-dark);
      }
      /* A click focuses it, which would take the rim away. */
      .bell:focus:not(:focus-visible) {
        outline: var(--submode-bar-item-outline);
        outline-offset: 0;
      }
      .bell:focus-visible {
        outline: 2px solid currentColor;
        outline-offset: -4px;
      }
      .count {
        display: inline-flex;
        align-items: center;
        gap: 0.1875rem;
        color: var(--boxel-light);
        font-variant-numeric: tabular-nums;
      }
      .is-open .count {
        color: inherit;
      }
      /* The same open or closed, so the bell keeps its width under the
         pointer. */
      .count.is-urgent {
        padding: 0 0.375rem;
        border-radius: 0.625rem;
        background-color: var(--boxel-danger);
        color: var(--boxel-dark);
      }
      /* Red clashes with the teal face, so on it the pill is black and only the
         sign is red. */
      .is-open .count.is-urgent {
        background-color: var(--boxel-dark);
        color: var(--boxel-light);
      }
      .is-open .sign {
        color: var(--boxel-danger);
      }
      .dot {
        width: 0.5rem;
        height: 0.5rem;
        border-radius: 50%;
        background-color: var(--boxel-light);
      }
      .is-open .dot {
        background-color: currentColor;
      }
      /* On a phone an open card's own buttons share the bar: the icons stay,
         and a dot stands for the number, which the label still says. */
      @container (max-width: 30rem) {
        .bell {
          position: relative;
          min-width: 2rem;
          padding: 0;
        }
        .count,
        .count.is-urgent,
        .dot {
          position: absolute;
          top: 0.375rem;
          right: 0.25rem;
          width: 0.5rem;
          height: 0.5rem;
          padding: 0;
          border-radius: 50%;
          overflow: hidden;
          text-indent: 1rem;
        }
        .count {
          background-color: var(--host-waiting);
        }
        .is-open .count:not(.is-urgent) {
          background-color: var(--boxel-dark);
        }
      }
    </style>
  </template>
}
