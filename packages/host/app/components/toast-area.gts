import { on } from '@ember/modifier';
import { service } from '@ember/service';
import Component from '@glimmer/component';

import CircleAlert from '@cardstack/boxel-icons/circle-alert';
import CircleCheck from '@cardstack/boxel-icons/circle-check';
import Info from '@cardstack/boxel-icons/info';
import { Button } from '@cardstack/pretui/components/button';
import { Toaster, type ToastItem } from '@cardstack/pretui/components/toaster';
import { eq } from '@cardstack/pretui/helpers';

import { cssVar } from '@cardstack/boxel-ui/helpers';

import { isAboutUnsavedEdits } from '../services/open-file-saves';

import NotificationRow from './operator-mode/notifications/row';
import NotificationSurface from './operator-mode/notifications/surface';

import type ActionFailuresService from '../services/action-failures';
import type AiAssistantPanelService from '../services/ai-assistant-panel-service';
import type NotificationsService from '../services/notifications';
import type { NotificationToast } from '../services/notifications';

interface Signature {
  Element: HTMLElement;
}

interface NotificationToastItem extends ToastItem {
  notification: NotificationToast;
}

// How long a notification stays. It is in the panel after that.
const NOTIFICATION_SECONDS = 10;

// The least room the toasts take beside an open panel. With less, they lie
// over it instead of shrinking to nothing.
const MIN_ROOM = '20rem';

// One for each toast object, since the Toaster keeps an item's countdown for
// as long as it is given the same object.
const items = new WeakMap<NotificationToast, NotificationToastItem>();

function itemFor(notification: NotificationToast): NotificationToastItem {
  let item = items.get(notification);
  if (!item) {
    item = {
      id: `notification:${notification.id}`,
      title: notification.thread.title,
      duration: NOTIFICATION_SECONDS,
      priority: notification.thread.level === 'urgent' ? 'high' : 'low',
      notification,
    };
    items.set(notification, item);
  }
  return item;
}

const notificationOf = (item: ToastItem) =>
  (item as Partial<NotificationToastItem>).notification;

// What the user could lose comes first, then what stopped, then what failed.
function rank(item: ToastItem): number {
  if (isAboutUnsavedEdits(item.id)) {
    return 0;
  }
  if (notificationOf(item)) {
    return notificationOf(item)!.thread.level === 'urgent' ? 1 : 3;
  }
  return item.tone === 'danger' ? 2 : 3;
}

/**
 * Every toast of the app, at the top right under the card's header: the
 * notifications that show themselves, and what the user's own actions came
 * to. With the notifications' panel open, only the second kind shows, beside
 * it.
 */
export default class ToastArea extends Component<Signature> {
  @service declare private actionFailures: ActionFailuresService;
  @service declare private aiAssistantPanelService: AiAssistantPanelService;
  @service declare private notifications: NotificationsService;

  // The feedback comes before the notifications of its rank: it answers what
  // the user just did.
  private get all(): ToastItem[] {
    return [
      ...this.actionFailures.toasts.items,
      ...this.notifications.toasts.map(itemFor),
    ].sort((a, b) => rank(a) - rank(b));
  }

  // Any more wait their turn, so toasts never cover the page. A toast about
  // unsaved edits may hold the only copy, so none of those ever waits.
  private get shown(): ToastItem[] {
    let most = window.matchMedia('(max-width: 40rem)').matches ? 1 : 2;
    let kept = this.all.filter(({ id }) => isAboutUnsavedEdits(id)).length;
    return this.all.slice(0, Math.max(most, kept));
  }

  private get waiting(): number {
    return this.all.length - this.shown.length;
  }

  private get hasWaitingNotification(): boolean {
    return this.all.slice(this.shown.length).some(notificationOf);
  }

  private dismiss = (id: string) => {
    let notification = this.notifications.toasts.find(
      (toast) => itemFor(toast).id === id,
    );
    if (notification) {
      this.notifications.dismissToast(notification.id);
    } else {
      this.actionFailures.toasts.dismiss(id);
    }
  };

  private get offset(): string {
    let assistant = `${this.aiAssistantPanelService.panelWidth}px`;
    let taken = this.notifications.isOpen
      ? `(${assistant} + var(--host-notification-panel-width) + var(--operator-mode-spacing))`
      : assistant;
    // What is taken while the room beside it (100% is the viewport) is at
    // least MIN_ROOM, else 0. Scaling the room's shortfall by 1000 turns its
    // sign into that step.
    return `max(0px, min(${taken}, (100% - ${taken} - ${MIN_ROOM}) * 1000))`;
  }

  <template>
    <div
      class='toast-area'
      style={{cssVar toast-area-offset=this.offset}}
      data-toast-area
      data-test-toast-area
    >
      <NotificationSurface class='tokens'>
        <Toaster
          class='toaster'
          @toasts={{this.shown}}
          @onDismiss={{this.dismiss}}
          @placement='top-end'
          @limit={{this.shown.length}}
          data-test-action-failure-toaster
          ...attributes
        >
          <:toast as |item|>
            {{#let (notificationOf item) as |notification|}}
              {{#if notification}}
                <NotificationRow
                  @item={{this.notifications.itemOf notification.thread}}
                  data-test-notification-toast={{notification.thread.id}}
                />
              {{else}}
                {{#if (eq item.tone 'success')}}
                  <CircleCheck width='18' height='18' aria-hidden='true' />
                {{else if (eq item.tone 'danger')}}
                  <CircleAlert width='18' height='18' aria-hidden='true' />
                {{else if (eq item.tone 'warning')}}
                  <CircleAlert width='18' height='18' aria-hidden='true' />
                {{else}}
                  <Info width='18' height='18' aria-hidden='true' />
                {{/if}}
                <div class='words' data-test-feedback-toast={{item.id}}>
                  <p class='title' data-test-pretui-toast-title>
                    {{item.title}}
                  </p>
                  {{#if item.message}}
                    <p data-test-pretui-toast-message>{{item.message}}</p>
                  {{/if}}
                </div>
              {{/if}}
            {{/let}}
          </:toast>
        </Toaster>
        {{#if this.waiting}}
          {{#if this.hasWaitingNotification}}
            <Button
              class='more'
              @size='sm'
              @tone='neutral'
              @appearance='filled'
              {{on 'click' this.notifications.toggle}}
              data-test-toasts-more
            >{{this.waiting}} more</Button>
          {{else}}
            <p class='more' data-test-toasts-more>{{this.waiting}} more</p>
          {{/if}}
        {{/if}}
      </NotificationSurface>
    </div>
    <style scoped>
      /* Fixed, and over the app's dialogs: what failed may have been asked
         for in one. */
      .toast-area {
        position: fixed;
        z-index: calc(var(--boxel-layer-modal-default) + 1);
        /* a card's header, which stays in reach, and the gap under it */
        top: calc(
          var(--container-button-size) + 2 * var(--operator-mode-spacing) +
            3.25rem
        );
        inset-inline-end: calc(
          var(--toast-area-offset) + var(--operator-mode-spacing)
        );
        width: var(--host-notification-panel-width);
        max-width: calc(
          100% - var(--toast-area-offset) - 2 * var(--operator-mode-spacing)
        );
        pointer-events: none;
      }
      /* Lends the toasts its colors and type, with no face of its own. */
      .tokens {
        display: flex;
        flex-direction: column;
        align-items: flex-end;
        gap: var(--boxel-sp-xs);
        background: none;
        box-shadow: none;
        --boxel-body-font-size: var(--type-ui);
        --boxel-body-line-height: var(--leading-ui);
        --shadow-lg: var(--boxel-deep-box-shadow);
      }
      .toaster {
        position: static;
        width: 100%;
        padding: 0;
        --boxel-sp: var(--step-12);
        --boxel-border-radius: 0.75rem;
      }
      .words {
        display: flex;
        flex: 1;
        flex-direction: column;
        min-width: 0;
        gap: var(--step-4);
      }
      p {
        margin: 0;
        overflow-wrap: anywhere;
        color: var(--ink-2);
      }
      /* A card's title can be any length. */
      .title {
        display: -webkit-box;
        overflow: hidden;
        -webkit-box-orient: vertical;
        -webkit-line-clamp: 3;
        line-clamp: 3;
        color: var(--foreground);
        font-size: var(--type-read);
        font-weight: 500;
        line-height: 1.25rem;
      }
      .more {
        pointer-events: auto;
      }
    </style>
  </template>
}
