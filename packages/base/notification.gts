import {
  CardDef,
  FieldDef,
  Component,
  contains,
  containsMany,
  field,
  linksTo,
  linksToMany,
} from './card-api';
import StringField from './string';
import NumberField from './number';
import { JsonField } from './json-field';
import { FileDef } from './file-api';
import { eq } from '@cardstack/pretui/helpers';
import BellIcon from '@cardstack/boxel-icons/bell';

function formatTime(raw?: string | null): string {
  let date = raw ? new Date(raw) : undefined;
  if (!date || Number.isNaN(date.getTime())) return '';
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

/** One entry of a notification's own log. */
export class NotificationStepField extends FieldDef {
  static displayName = 'Notification Step';
  static icon = BellIcon;

  @field stepId = contains(StringField);
  @field label = contains(StringField);
  @field detail = contains(StringField);
  @field at = contains(StringField);

  static embedded = class extends Component<typeof NotificationStepField> {
    <template>
      <div class='step'>
        <time datetime={{@model.at}}>{{formatTime @model.at}}</time>
        <div>
          <p class='label'>{{@model.label}}</p>
          {{#if @model.detail}}<p>{{@model.detail}}</p>{{/if}}
        </div>
      </div>
      <style scoped>
        .step {
          display: grid;
          grid-template-columns: 8rem 1fr;
          gap: var(--boxel-sp-sm);
          font: var(--boxel-font-sm);
        }
        time {
          color: var(--muted-foreground);
          font-variant-numeric: tabular-nums;
        }
        p {
          margin: 0;
        }
        .label {
          font-weight: 600;
        }
      </style>
    </template>
  };
}

class Summary extends Component<typeof Notification> {
  <template>
    <div class='notification' data-test-notification-card>
      <span
        class='level'
        data-level={{@model.level}}
      >{{@model.levelLabel}}</span>
      <p class='title'>{{@model.title}}</p>
      {{#if @model.detail}}<p class='detail'>{{@model.detail}}</p>{{/if}}
    </div>
    <style scoped>
      .notification {
        display: flex;
        flex-direction: column;
        gap: var(--boxel-sp-4xs);
        height: 100%;
        padding: var(--boxel-sp-sm);
        overflow: hidden;
        background: var(--card);
        color: var(--card-foreground);
      }
      p {
        margin: 0;
      }
      .level {
        font: 600 var(--boxel-font-xs);
        color: var(--muted-foreground);
      }
      .level[data-level='urgent'] {
        color: var(--destructive);
      }
      .title {
        font: 600 var(--boxel-font-sm);
      }
      .detail {
        font: var(--boxel-font-xs);
      }
    </style>
  </template>
}

/**
 * One of a user's notifications, as it stands. The realm server writes it, with
 * the two logs it is worked out from
 * (`packages/realm-server/lib/notifications/realm-files.ts`). Its realm is
 * read-only to its owner, so there is no edit format to offer.
 */
export class Notification extends CardDef {
  static displayName = 'Notification';
  static icon = BellIcon;

  @field threadKey = contains(StringField);
  @field source = contains(StringField);
  @field title = contains(StringField);
  @field detail = contains(StringField);
  @field kind = contains(StringField);
  @field status = contains(StringField);
  @field priority = contains(StringField);
  // What the user can do about it besides opening it, and the facts that takes.
  @field action = contains(StringField);
  @field actionData = contains(JsonField);
  // How it ended.
  @field resolution = contains(StringField);
  @field lastSeq = contains(NumberField);
  @field readSeq = contains(NumberField);
  @field snoozedUntil = contains(StringField);
  @field expiresAt = contains(StringField);
  @field createdAt = contains(StringField);
  @field lastEventAt = contains(StringField);
  @field resolvedAt = contains(StringField);
  @field steps = containsMany(NotificationStepField);
  @field targetCard = linksTo(() => CardDef);
  @field attachments = linksToMany(() => FileDef);
  @field level = contains(StringField, {
    computeVia: function (this: Notification) {
      if (this.status !== 'needs-attention') return 'info';
      return this.priority === 'urgent' ? 'urgent' : 'needs-you';
    },
  });
  @field cardTitle = contains(StringField, {
    computeVia: function (this: Notification) {
      return this.title;
    },
  });

  get levelLabel() {
    if (this.status === 'resolved') return 'Resolved';
    if (this.level === 'urgent') return 'Urgent';
    return this.level === 'needs-you' ? 'Needs you' : 'Update';
  }

  static embedded = Summary;
  static fitted = Summary;

  static isolated = class extends Component<typeof this> {
    <template>
      <article class='notification' data-test-notification-card>
        <header>
          <span class='level' data-level={{@model.level}}>
            {{@model.levelLabel}}
          </span>
          <h1>{{@model.title}}</h1>
          {{#if @model.detail}}<p>{{@model.detail}}</p>{{/if}}
        </header>
        {{#if @model.targetCard}}
          <section>
            <h2>About</h2>
            <@fields.targetCard @format='embedded' />
          </section>
        {{/if}}
        <section class='log'>
          <h2>What happened</h2>
          <@fields.steps @format='embedded' />
        </section>
        {{#if (eq @model.status 'resolved')}}
          <p class='closed'>
            {{if @model.resolution @model.resolution 'Resolved'}},
            {{formatTime @model.resolvedAt}}
          </p>
        {{/if}}
      </article>
      <style scoped>
        .notification {
          display: flex;
          flex-direction: column;
          gap: var(--boxel-sp-lg);
          max-width: 44rem;
          padding: var(--boxel-sp-xl);
          color: var(--foreground);
        }
        h1,
        h2,
        p {
          margin: 0;
        }
        h1 {
          font: 600 var(--boxel-font-lg);
        }
        h2 {
          margin-bottom: var(--boxel-sp-xs);
          font: 600 var(--boxel-font-sm);
        }
        header {
          display: flex;
          flex-direction: column;
          gap: var(--boxel-sp-xs);
        }
        .level {
          font: 600 var(--boxel-font-xs);
          color: var(--muted-foreground);
        }
        .level[data-level='urgent'] {
          color: var(--destructive);
        }
        .closed {
          color: var(--muted-foreground);
        }
      </style>
    </template>
  };
}
