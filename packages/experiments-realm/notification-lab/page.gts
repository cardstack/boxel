import type { TemplateOnlyComponent } from '@ember/component/template-only';
import { fn } from '@ember/helper';
import { on } from '@ember/modifier';
import GlimmerComponent from '@glimmer/component';
import { tracked } from '@glimmer/tracking';

import {
  CardDef,
  Component,
  FieldDef,
  contains,
  containsMany,
  field,
  linksTo,
} from '@cardstack/base/card-api';
import MarkdownTemplate from '@cardstack/base/default-templates/markdown';
import { ImageDef } from '@cardstack/base/image-file-def';
import MarkdownField from '@cardstack/base/markdown';
import StringField from '@cardstack/base/string';
import SendDemoNotificationsTool from '@cardstack/boxel-host/tools/send-demo-notifications';
import BookOpenIcon from '@cardstack/boxel-icons/book-open';
import ImageIcon from '@cardstack/boxel-icons/image';
import type { ToolContext } from '@cardstack/runtime-common';
import { FittedCard } from '@cardstack/boxel-ui/components';
import { Button } from '@cardstack/pretui/components/button';

import { SAMPLES } from './samples.ts';

const NOT_SERVED =
  'This realm server doesn’t send samples. Start a local one with NOTIFICATIONS_ENABLED=true and NOTIFICATION_DEMO=true to use these buttons.';

/** A picture of the real app, with what it shows. */
export class LabPicture extends FieldDef {
  static displayName = 'Lab Picture';
  static icon = ImageIcon;

  @field image = linksTo(ImageDef);
  @field alt = contains(StringField);
  @field caption = contains(StringField);

  static embedded = class Embedded extends Component<typeof LabPicture> {
    <template><Picture @picture={{@model}} /></template>
  };
}

const Picture: TemplateOnlyComponent<{
  Args: { picture: Partial<LabPicture> };
}> = <template>
  {{#if @picture.image.url}}
    <figure>
      {{! Taken at twice the size, so they are sharp on a dense screen. }}
      <img
        src={{@picture.image.url}}
        srcset='{{@picture.image.url}} 2x'
        alt={{@picture.alt}}
      />
      <figcaption>{{@picture.caption}}</figcaption>
    </figure>
  {{/if}}
  <style scoped>
    figure {
      display: grid;
      justify-items: start;
      gap: var(--boxel-sp-xs);
      margin: 0;
    }
    img {
      max-width: 100%;
      max-height: 32rem;
      border: 1px solid var(--border);
      border-radius: var(--boxel-border-radius);
      object-fit: contain;
    }
    figcaption {
      color: var(--muted-foreground);
      font-size: var(--boxel-font-size-sm);
      line-height: var(--boxel-line-height-sm);
    }
  </style>
</template>;

interface PageSignature {
  Args: {
    page: Partial<NotificationLabPage>;
    toolContext: ToolContext | undefined;
  };
}

/**
 * A page's words, pictures and buttons. The lab draws it from the linked card
 * itself: rendered as a linked card, a click on it would open that card.
 */
export class PageView extends GlimmerComponent<PageSignature> {
  @tracked private sending: string | undefined;
  @tracked private said: string | undefined;

  private get samples() {
    return (this.args.page.samples ?? []).filter((name) => name in SAMPLES);
  }

  private labelOf = (sample: string) => SAMPLES[sample];
  private isSending = (sample: string) => this.sending === sample;

  private send = async (sample: string) => {
    let { toolContext } = this.args;
    if (!toolContext || this.sending) {
      return;
    }
    this.sending = sample;
    this.said = undefined;
    try {
      let { ok, status } = await new SendDemoNotificationsTool(
        toolContext,
      ).execute({ sample });
      this.said = ok
        ? 'Sent. See the bell at the top right.'
        : status === 404
          ? NOT_SERVED
          : `The realm server answered ${status}. Try again.`;
    } catch {
      this.said = 'The realm server can’t be reached. Try again.';
    } finally {
      this.sending = undefined;
    }
  };

  <template>
    <article>
      <header>
        <h1 tabindex='-1'>{{@page.cardTitle}}</h1>
        <p class='summary'>{{@page.summary}}</p>
      </header>
      {{#if this.samples.length}}
        <section class='try' aria-label='Try it'>
          <div class='buttons'>
            {{#each this.samples as |sample|}}
              <Button
                @size='sm'
                @tone='neutral'
                @appearance='outlined'
                @loading={{this.isSending sample}}
                @disabled={{if @toolContext false true}}
                {{on 'click' (fn this.send sample)}}
                data-test-lab-sample={{sample}}
              >{{this.labelOf sample}}</Button>
            {{/each}}
          </div>
          <p role='status' data-test-lab-said>{{this.said}}</p>
        </section>
      {{/if}}
      {{#each @page.pictures as |picture|}}
        <Picture @picture={{picture}} />
      {{/each}}
      <div class='words'><MarkdownTemplate @content={{@page.body}} /></div>
    </article>
    <style scoped>
      article {
        display: grid;
        gap: var(--boxel-sp-lg);
        max-width: 48rem;
        margin-inline: auto;
        padding: var(--boxel-sp-xxl) var(--boxel-sp-xl);
      }
      header {
        display: grid;
        gap: var(--boxel-sp-xs);
      }
      h1 {
        margin: 0;
        font-size: var(--boxel-heading-font-size);
        line-height: var(--boxel-heading-line-height);
        text-wrap: balance;
      }
      h1:focus {
        outline: none;
      }
      p {
        margin: 0;
      }
      .summary {
        color: var(--muted-foreground);
        text-wrap: pretty;
      }
      .try {
        display: grid;
        gap: var(--boxel-sp-xs);
      }
      .buttons {
        display: flex;
        flex-wrap: wrap;
        gap: var(--boxel-sp-xs);
      }
      .try p {
        min-height: var(--boxel-line-height-sm);
        color: var(--muted-foreground);
        font-size: var(--boxel-font-size-sm);
        line-height: var(--boxel-line-height-sm);
      }
      .words {
        min-width: 0;
        overflow-wrap: break-word;
      }
      @container (width < 40rem) {
        article {
          padding: var(--boxel-sp-lg) var(--boxel-sp);
        }
      }
    </style>
  </template>
}

/** One page of the Notification Lab. */
export class NotificationLabPage extends CardDef {
  static displayName = 'Notification Lab Page';
  static icon = BookOpenIcon;
  static prefersWideFormat = true;

  @field title = contains(StringField);
  @field summary = contains(StringField);
  // Which part of the documentation it belongs to.
  @field group = contains(StringField);
  @field body = contains(MarkdownField);
  // What its buttons send, by the names in `samples.ts`.
  @field samples = containsMany(StringField);
  @field pictures = containsMany(LabPicture);
  @field cardTitle = contains(StringField, {
    computeVia: function (this: NotificationLabPage) {
      return this.cardInfo?.name ?? this.title ?? 'Untitled page';
    },
  });

  static isolated = class Isolated extends Component<
    typeof NotificationLabPage
  > {
    <template>
      <PageView @page={{@model}} @toolContext={{@context.toolContext}} />
    </template>
  };

  static embedded = class Embedded extends Component<
    typeof NotificationLabPage
  > {
    <template>
      <div>
        <h3><@fields.cardTitle /></h3>
        <p><@fields.summary /></p>
      </div>
      <style scoped>
        div {
          display: grid;
          gap: var(--boxel-sp-2xs);
          padding: var(--boxel-sp);
        }
        h3,
        p {
          margin: 0;
        }
        h3 {
          font-size: var(--boxel-font-size);
        }
        p {
          color: var(--muted-foreground);
          font-size: var(--boxel-font-size-sm);
        }
      </style>
    </template>
  };
  static fitted = class Fitted extends Component<typeof NotificationLabPage> {
    <template>
      <FittedCard>
        <:placeholder><BookOpenIcon aria-hidden='true' /></:placeholder>
        <:title><@fields.cardTitle /></:title>
        <:subtitle><@fields.summary /></:subtitle>
      </FittedCard>
    </template>
  };
}
