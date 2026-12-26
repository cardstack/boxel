import type { TemplateOnlyComponent } from '@ember/component/template-only';
import { fn } from '@ember/helper';
import { on } from '@ember/modifier';
import { service } from '@ember/service';
import Component from '@glimmer/component';

import At from '@cardstack/boxel-icons/at';
import Bell from '@cardstack/boxel-icons/bell';
import Check from '@cardstack/boxel-icons/check';
import CircleAlert from '@cardstack/boxel-icons/circle-alert';
import KeyRound from '@cardstack/boxel-icons/key-round';
import TriangleAlert from '@cardstack/boxel-icons/triangle-alert';
import X from '@cardstack/boxel-icons/x';

import { Button } from '@cardstack/pretui/components/button';
import { IconButton } from '@cardstack/pretui/components/icon-button';
import { eq, not } from '@cardstack/pretui/helpers';
import { modifier } from 'ember-modifier';
import { motion } from 'glimmer-motion';

import { cn } from '@cardstack/boxel-ui/helpers';

import { factsOf } from '@cardstack/host/services/notifications';
import type NotificationsService from '@cardstack/host/services/notifications';
import type { NotificationItem } from '@cardstack/host/services/notifications';

import { ago, clockTime, whenIn } from './times';

interface Signature {
  Args: {
    item: NotificationItem;
    // A row in the panel opens and closes. A toast is always open.
    canToggle?: boolean;
    // It can wait: one quiet line.
    isQuiet?: boolean;
    // It is among a search's results, with no group to say what is urgent.
    isFound?: boolean;
  };
  Element: HTMLElement;
}

interface MarkSignature {
  Args: {
    mark:
      | 'done'
      | 'urgent'
      | 'approval'
      | 'mention'
      | 'key'
      | 'problem'
      | 'update';
  };
}

// The start of what a notification says, for one line.
const firstSentence = (text: string) =>
  text.split(/(?<=[.!?])\s/)[0]!.replace(/\.$/, '');

const Mark: TemplateOnlyComponent<MarkSignature> = <template>
  <span class={{cn 'mark' @mark}}>
    {{#if (eq @mark 'urgent')}}
      <TriangleAlert width='18' height='18' role='img' aria-label='Urgent' />
    {{else if (eq @mark 'done')}}
      <Check width='18' height='18' aria-hidden='true' />
    {{else if (eq @mark 'mention')}}
      <At width='18' height='18' aria-hidden='true' />
    {{else if (eq @mark 'problem')}}
      <CircleAlert width='18' height='18' aria-hidden='true' />
    {{else if (eq @mark 'update')}}
      <Bell width='18' height='18' aria-hidden='true' />
    {{else}}
      <KeyRound width='18' height='18' aria-hidden='true' />
    {{/if}}
  </span>
  <style scoped>
    .mark {
      display: flex;
      flex: none;
      align-self: flex-start;
      color: var(--ink-2);
    }
    .urgent {
      color: var(--boxel-danger);
    }
    .approval,
    .mention {
      color: var(--notification-waiting);
    }
  </style>
</template>;

/**
 * One notification: a line that opens in place to what happened, the next
 * step, and the way back to where it happened. Whatever state it is in, the
 * way back is there.
 */
export default class NotificationRow extends Component<Signature> {
  @service declare private notifications: NotificationsService;

  // The first speaks for the others: they ask the same.
  private get thread() {
    return this.args.item.threads[0]!;
  }
  private get count() {
    return this.args.item.threads.length;
  }
  private get isResolved() {
    return this.notifications.isResolved(this.thread);
  }
  private get isSnoozed() {
    return this.notifications.isSnoozed(this.thread);
  }
  private get isLive() {
    return !this.isResolved && !this.isSnoozed;
  }
  private get isApproval() {
    return this.isLive && this.thread.kind === 'approval';
  }
  private get isUnread() {
    return this.isLive && this.args.item.threads.some(({ unread }) => unread);
  }
  private get isOpen() {
    return (
      !this.args.canToggle || this.notifications.openId === this.args.item.id
    );
  }

  private get mark() {
    let { kind, level } = this.thread;
    if (this.isResolved) {
      return 'done';
    }
    if (level === 'urgent') {
      return 'urgent';
    }
    if (kind === 'approval' || kind === 'mention') {
      return kind;
    }
    if (kind === 'key-notice') {
      return 'key';
    }
    return level === 'info' ? 'update' : 'problem';
  }

  private get title() {
    return this.isApproval && this.count > 1
      ? `${this.count} automations are waiting for your key`
      : this.thread.title;
  }

  // A mark is for what stands on its own. In the panel the group has it.
  private get showsMark() {
    let { canToggle, isFound } = this.args;
    return !canToggle || (isFound && this.mark === 'urgent');
  }

  // A second line, for what a title alone can't say: how it ended, when it is
  // back, or, until it is opened, what is at stake.
  private get note() {
    let { resolution, resolvedAt, snoozedUntil } = this.thread;
    if (this.isResolved) {
      let how = resolution ?? 'No longer needs you';
      return resolvedAt === null ? how : `${how}, ${clockTime(resolvedAt)}`;
    }
    if (this.isSnoozed) {
      return `Back ${whenIn(snoozedUntil!, this.notifications.now)}`;
    }
    return this.isOpen || this.args.isQuiet ? undefined : this.stake;
  }

  private get stake() {
    let { kind, detail, level, expiresAt } = this.thread;
    if (this.isApproval && this.count > 1) {
      return this.who;
    }
    if (kind === 'key-notice' && level === 'urgent' && expiresAt !== null) {
      return `No calls until ${clockTime(expiresAt)}`;
    }
    return kind === 'mention' ? detail : firstSentence(detail ?? '');
  }

  // Whom several approvals are for.
  private get who() {
    let names = this.args.item.threads.slice(0, 2).map(({ source }) => source);
    let rest = this.count - names.length;
    return rest ? `${names.join(', ')} and ${rest} more` : names.join(' and ');
  }

  private get detail() {
    let { detail, expiresAt } = this.thread;
    if (this.isApproval && this.count > 1) {
      let { calls, workspace } = factsOf(this.thread);
      let would =
        calls && workspace
          ? ` would call ${calls} with your key, in ${workspace}`
          : ' want to use it';
      return `${this.who}${would}. None runs until you decide.`;
    }
    return [
      detail,
      this.count > 1 && `It has happened ${this.count} times.`,
      expiresAt !== null &&
        !this.isResolved &&
        this.thread.kind === 'key-notice' &&
        `The count starts over ${whenIn(expiresAt, this.notifications.now)}.`,
    ]
      .filter(Boolean)
      .join(' ');
  }

  // The next step, when it is something other than going there.
  private get step() {
    if (!this.isLive) {
      return undefined;
    }
    switch (this.thread.action) {
      case 'adjust-key-limit':
        return {
          label: 'Change the limit',
          take: () => this.notifications.adjustLimit(this.thread),
        };
      case 'review-key-use':
        return {
          label: this.count > 1 ? `Review ${this.count}` : 'Review',
          take: () => this.notifications.reviewKeyUse(this.args.item.threads),
        };
      case 'share-key':
        return {
          label: 'Share a key',
          take: () => this.notifications.shareKey(this.thread),
        };
      default:
        return undefined;
    }
  }

  // Several approvals are about several cards, which the review page lists.
  private get canOpen() {
    return !(this.isApproval && this.count > 1);
  }

  private get canDismiss() {
    return this.args.canToggle && this.isLive;
  }
  private get dismissLabel() {
    return this.isApproval
      ? 'Not now, back tomorrow at 9:00 AM'
      : `Dismiss ${this.title}`;
  }

  // A row near the end of the list would open below its edge.
  private keepInView = modifier((element: HTMLElement) => {
    if (this.args.canToggle) {
      element.scrollIntoView({ block: 'nearest' });
    }
  });

  private wake = () => this.notifications.wake(this.args.item);

  <template>
    <article
      class={{cn
        'row'
        is-open=this.isOpen
        is-toast=(not @canToggle)
        is-new=this.isUnread
        is-quiet=@isQuiet
        has-mark=this.showsMark
        can-dismiss=this.canDismiss
      }}
      {{motion id=@item.id role='notification-item'}}
      data-test-notification={{this.thread.id}}
      ...attributes
    >
      {{#if @canToggle}}
        <button
          type='button'
          class='head'
          aria-expanded={{if this.isOpen 'true' 'false'}}
          {{on 'click' (fn this.notifications.toggleItem @item)}}
          data-test-notification-toggle
        >
          {{#if this.showsMark}}
            <Mark @mark={{this.mark}} />
          {{/if}}
          <span class='words'>
            <span class='title'>{{this.title}}</span>
            {{#if this.note}}
              <span class='note' data-test-notification-note>
                {{this.note}}
              </span>
            {{/if}}
          </span>
          <time>{{ago this.thread.lastEventAt this.notifications.now}}</time>
        </button>
      {{else}}
        <div class='head'>
          <Mark @mark={{this.mark}} />
          <span class='words'><span class='title'>{{this.title}}</span></span>
        </div>
      {{/if}}
      {{#if this.canDismiss}}
        <IconButton
          class='dismiss'
          @icon={{X}}
          @size='sm'
          @tone='neutral'
          @appearance='plain'
          @label={{this.dismissLabel}}
          {{on 'click' (fn this.notifications.dismiss @item)}}
          data-test-notification-dismiss
        />
      {{/if}}
      {{#if this.isOpen}}
        <div class='body' {{this.keepInView}}>
          {{#if this.detail}}
            <p data-test-notification-detail>{{this.detail}}</p>
          {{/if}}
          <footer>
            {{#if this.step}}
              <Button
                @size='sm'
                @tone='primary'
                @appearance='accent'
                {{on 'click' this.step.take}}
                data-test-notification-step
              >{{this.step.label}}</Button>
            {{/if}}
            {{#if this.canOpen}}
              <Button
                @size='sm'
                @tone={{if this.step 'neutral' 'primary'}}
                @appearance={{if this.step 'plain' 'accent'}}
                {{on 'click' (fn this.notifications.open this.thread)}}
                data-test-notification-open
              >Open</Button>
            {{/if}}
            {{#if this.isSnoozed}}
              <Button
                @size='sm'
                @tone='neutral'
                @appearance='plain'
                {{on 'click' this.wake}}
                data-test-notification-wake
              >Wake now</Button>
            {{else if this.thread.canUndo}}
              <Button
                @size='sm'
                @tone='neutral'
                @appearance='plain'
                {{on 'click' (fn this.notifications.undo @item)}}
                data-test-notification-undo
              >Undo</Button>
            {{else if this.isLive}}
              <Button
                @size='sm'
                @tone='neutral'
                @appearance='plain'
                {{on 'click' (fn this.notifications.snooze @item)}}
                data-test-notification-snooze
              >Snooze</Button>
              {{! An approval ends when it is decided, in the secure window. }}
              {{#unless this.isApproval}}
                <Button
                  @size='sm'
                  @tone='neutral'
                  @appearance='plain'
                  {{on 'click' (fn this.notifications.resolve @item)}}
                  data-test-notification-resolve
                >Resolve</Button>
              {{/unless}}
            {{/if}}
          </footer>
        </div>
      {{/if}}
    </article>
    <style scoped>
      .row {
        position: relative;
        border-radius: var(--round-row);
      }
      .row.is-open {
        background-color: var(--muted);
      }
      /* The toast is the face, so the row has none, and its text begins at the
         toast's own edge. */
      .row.is-toast {
        flex: 1;
        min-width: 0;
        background: none;
      }
      .is-toast .head {
        min-height: 0;
        padding: 0 0 var(--step-8);
      }
      /* Under the toast's X, which is only as tall as the title. */
      .is-toast .body {
        margin-right: calc(-1 * var(--pretui-button-h, 1.75rem));
        padding-right: 0;
        padding-bottom: 0;
      }
      .is-toast.has-mark .body {
        padding-left: 1.75rem;
      }
      .head {
        display: flex;
        align-items: baseline;
        gap: 0.625rem;
        width: 100%;
        min-height: var(--notification-row-height);
        box-sizing: border-box;
        padding: var(--notification-row-padding) var(--step-8);
        border: 0;
        border-radius: var(--round-row);
        background: none;
        color: inherit;
        font: inherit;
        text-align: left;
      }
      button.head {
        cursor: pointer;
      }
      button.head:hover {
        background-color: var(--hover);
      }
      button.head:focus-visible {
        outline: 2px solid var(--boxel-highlight);
        outline-offset: -2px;
      }
      .words {
        display: flex;
        flex: 1;
        flex-direction: column;
        min-width: 0;
      }
      .title,
      .note {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .title {
        font-size: var(--type-read);
        line-height: 1.25rem;
        font-weight: 500;
      }
      .is-new .title {
        font-weight: 600;
      }
      .is-quiet:not(.is-open) .title {
        color: var(--ink-2);
        font-size: var(--type-ui);
        font-weight: 400;
      }
      .is-quiet.is-new .title {
        color: var(--foreground);
      }
      .is-open .title {
        display: -webkit-box;
        overflow-wrap: anywhere;
        white-space: normal;
        -webkit-box-orient: vertical;
        -webkit-line-clamp: 2;
        line-clamp: 2;
      }
      .note,
      time {
        color: var(--ink-2);
      }
      time {
        flex: none;
        font-size: var(--type-caption);
        font-variant-numeric: tabular-nums;
      }
      /* The X takes the time's place on a row the user is on, and stands beside
         it on the open one. A closed row on a touch screen is opened first. */
      .dismiss {
        position: absolute;
        top: calc((var(--notification-row-height) - var(--dismiss-size)) / 2);
        right: var(--step-4);
        --dismiss-size: var(--pretui-button-h, 1.75rem);
        opacity: 0;
        pointer-events: none;
      }
      .is-open .dismiss,
      .row:focus-within .dismiss {
        opacity: 1;
        pointer-events: auto;
      }
      .can-dismiss.is-open .head {
        padding-right: calc(var(--pretui-button-h, 1.75rem) + var(--step-8));
      }
      .can-dismiss:not(.is-open):focus-within time {
        opacity: 0;
      }
      @media (hover: hover) {
        .row:hover .dismiss {
          opacity: 1;
          pointer-events: auto;
        }
        .can-dismiss:not(.is-open):hover time {
          opacity: 0;
        }
      }
      .body {
        display: flex;
        flex-direction: column;
        gap: 0.625rem;
        padding: 0 var(--step-8) 0.625rem;
      }
      /* under the title, past the mark and its gap */
      .has-mark .body {
        padding-left: calc(var(--step-8) + 1.75rem);
      }
      p {
        display: -webkit-box;
        overflow: hidden;
        margin: 0;
        overflow-wrap: anywhere;
        text-wrap: pretty;
        -webkit-box-orient: vertical;
        -webkit-line-clamp: 4;
        line-clamp: 4;
      }
      footer {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--step-4);
      }
    </style>
  </template>
}
