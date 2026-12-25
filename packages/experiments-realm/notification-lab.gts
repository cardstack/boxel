import { fn } from '@ember/helper';
import { schedule } from '@ember/runloop';
import { tracked } from '@glimmer/tracking';

import {
  CardDef,
  Component,
  contains,
  field,
  linksToMany,
} from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';
import BellIcon from '@cardstack/boxel-icons/bell';
import { FittedCard } from '@cardstack/boxel-ui/components';
import { Select } from '@cardstack/pretui/components/select';
import {
  SidebarGroup,
  SidebarItem,
} from '@cardstack/pretui/components/sidebar';
import { eq } from '@cardstack/pretui/helpers';

import { NotificationLabPage, PageView } from './notification-lab/page.gts';

interface Entry {
  title: string;
  index: number;
}

class Docs extends Component<typeof NotificationLab> {
  @tracked private at = 0;

  // The pages under their groups, in the order they are linked. A page that
  // hasn't loaded has no title yet, and is left out until it has.
  private get groups() {
    let groups = new Map<string, Entry[]>();
    (this.args.model.pages ?? []).forEach((page, index) => {
      if (page) {
        let name = page.group ?? '';
        groups.set(name, [
          ...(groups.get(name) ?? []),
          { title: page.cardTitle, index },
        ]);
      }
    });
    return [...groups].map(([name, pages]) => ({ name, pages }));
  }

  private get choices() {
    return this.groups.flatMap(({ pages }) =>
      pages.map(({ title, index }) => ({ value: String(index), label: title })),
    );
  }

  private get page() {
    return this.args.model.pages?.[this.at];
  }

  private get chosen() {
    return String(this.at);
  }

  private open = (index: number) => {
    let docs = document.activeElement?.closest('[data-notification-lab]');
    this.at = index;
    // A new page starts at its top, for the eyes and for a screen reader.
    schedule('afterRender', () => {
      docs?.querySelector('main')?.scrollTo({ top: 0 });
      docs?.querySelector<HTMLElement>('h1')?.focus({ preventScroll: true });
    });
  };
  private choose = (index: string) => this.open(Number(index));

  <template>
    <div class='frame'>
      <div class='docs' data-notification-lab>
        <aside>
          <p class='brand'>
            <BellIcon width='20' height='20' aria-hidden='true' />
            <@fields.cardTitle />
          </p>
          <nav aria-label='Documentation'>
            {{#each this.groups as |group|}}
              <SidebarGroup @label={{group.name}}>
                {{#each group.pages as |page|}}
                  <SidebarItem
                    @label={{page.title}}
                    @active={{eq page.index this.at}}
                    @onClick={{fn this.open page.index}}
                  />
                {{/each}}
              </SidebarGroup>
            {{/each}}
          </nav>
          <Select
            class='pick'
            @label='Page'
            @options={{this.choices}}
            @value={{this.chosen}}
            @onValueChange={{this.choose}}
          />
        </aside>
        <main>
          {{#if this.page}}
            <PageView
              @page={{this.page}}
              @toolContext={{@context.toolContext}}
            />
          {{/if}}
        </main>
      </div>
    </div>
    <style scoped>
      .frame {
        height: 100%;
        container-type: inline-size;
      }
      .docs {
        display: grid;
        grid-template-columns: 17rem minmax(0, 1fr);
        height: 100%;
        overflow: hidden;
      }
      aside {
        display: grid;
        align-content: start;
        gap: var(--boxel-sp-xl);
        padding: var(--boxel-sp-xl) var(--boxel-sp);
        overflow-y: auto;
        border-right: 1px solid var(--sidebar-border);
        background-color: var(--sidebar);
        color: var(--sidebar-foreground);
        /* The page that is open: teal is too light to read here. */
        --pretui-primary-ink: var(--sidebar-foreground);
      }
      .brand {
        display: flex;
        align-items: center;
        gap: var(--boxel-sp-xs);
        margin: 0;
        padding-inline: var(--boxel-sp-2xs);
        font-weight: 600;
      }
      nav {
        display: grid;
        gap: var(--boxel-sp-lg);
      }
      .pick {
        display: none;
      }
      main {
        overflow-y: auto;
        container-type: inline-size;
      }
      @container (width < 56rem) {
        .docs {
          grid-template-columns: minmax(0, 1fr);
          grid-template-rows: auto minmax(0, 1fr);
        }
        aside {
          gap: var(--boxel-sp-sm);
          padding: var(--boxel-sp-sm) var(--boxel-sp-lg);
          border-right: none;
          border-bottom: 1px solid var(--sidebar-border);
        }
        nav {
          display: none;
        }
        .pick {
          display: flex;
        }
      }
    </style>
  </template>
}

/**
 * How Boxel's notifications work, with pictures of the real thing and buttons
 * that send sample ones.
 */
export class NotificationLab extends CardDef {
  static displayName = 'Notification Lab';
  static icon = BellIcon;
  static prefersWideFormat = true;

  @field summary = contains(StringField);
  @field pages = linksToMany(() => NotificationLabPage);
  @field cardTitle = contains(StringField, {
    computeVia: function (this: NotificationLab) {
      return this.cardInfo?.name ?? 'Notification Lab';
    },
  });

  static isolated = Docs;

  static embedded = class Embedded extends Component<typeof NotificationLab> {
    <template>
      <div>
        <BellIcon width='20' height='20' aria-hidden='true' />
        <h3><@fields.cardTitle /></h3>
        <p><@fields.summary /></p>
      </div>
      <style scoped>
        div {
          display: grid;
          grid-template-columns: auto minmax(0, 1fr);
          align-items: center;
          gap: var(--boxel-sp-2xs) var(--boxel-sp-xs);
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
          grid-column: 2;
          color: var(--muted-foreground);
          font-size: var(--boxel-font-size-sm);
        }
      </style>
    </template>
  };

  static fitted = class Fitted extends Component<typeof NotificationLab> {
    <template>
      <FittedCard>
        <:placeholder><BellIcon aria-hidden='true' /></:placeholder>
        <:title><@fields.cardTitle /></:title>
        <:subtitle><@fields.summary /></:subtitle>
      </FittedCard>
    </template>
  };
}
