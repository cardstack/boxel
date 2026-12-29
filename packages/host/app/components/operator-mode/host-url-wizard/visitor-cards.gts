import { concat, fn } from '@ember/helper';
import { on } from '@ember/modifier';
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';

import Clipboard from '@cardstack/boxel-icons/clipboard-list';
import Lock from '@cardstack/boxel-icons/lock';
import World from '@cardstack/boxel-icons/world';
import { Button } from '@cardstack/pretui/components/button';
import { Collapsible } from '@cardstack/pretui/components/collapsible';

import type {
  VisitorAccessCard,
  VisitorAccessReport,
} from '@cardstack/runtime-common/realm-operations';

import { cardCount } from './card-count';

// The Host URLs wizard's lists of what its button does: the workspace's cards
// that become public, the ones that stay with the team, and the ones a policy
// rule decides about. Each list is grouped by kind, and a group opens into the
// names of its cards.

// How many names an opened group shows before "Show more".
const PAGE = 100;

type Access = VisitorAccessCard['access'];

interface Item {
  id: string;
  title: string;
  // Where the card is stored, when another in the group has the same title.
  path?: string;
}

interface Group {
  key: string;
  name: string;
  count: string;
  items: Item[];
  // A few of the titles, for the closed group.
  sample: string;
}

interface Signature {
  Args: {
    realmURL: string;
    report: VisitorAccessReport;
  };
}

export default class VisitorCards extends Component<Signature> {
  // The group that is open, by its key. One is open at a time.
  @tracked private openGroup: string | undefined;
  @tracked private shown = PAGE;

  private get lists() {
    let list = (access: Access) => {
      let cards = this.args.report.cards.filter(
        (card) => card.access === access,
      );
      return {
        access,
        count: cards.length,
        groups: this.groupsOf(access, cards),
      };
    };
    let open = list('public');
    let hidden = list('private');
    let policy = list('policy');
    let { files } = this.args.report;
    if (files.length > 0) {
      open.groups.push(
        groupOf(
          'public:files',
          'Images and files',
          `${files.length} ${files.length === 1 ? 'file' : 'files'}`,
          files.map((path) => ({ id: path, title: path })),
        ),
      );
    }
    return [
      {
        ...open,
        title: `Anyone can see ${cardCount(open.count)}`,
        icon: World,
        note: undefined,
      },
      {
        ...hidden,
        title: `Only you and your team: ${cardCount(hidden.count)}`,
        icon: Lock,
        note: undefined,
      },
      ...(policy.count > 0
        ? [
            {
              ...policy,
              title: `Set by your policy: ${cardCount(policy.count)}`,
              icon: Clipboard,
              note: 'Rules in your policy card decide who can see these, such as signed-in users only. They stay as they are.',
            },
          ]
        : []),
    ];
  }

  private groupsOf(access: Access, cards: VisitorAccessCard[]): Group[] {
    let { homeCardId } = this.args.report;
    let byKind = new Map<string, VisitorAccessCard[]>();
    let home: VisitorAccessCard[] = [];
    for (let card of cards) {
      if (card.id === homeCardId) {
        home.push(card);
        continue;
      }
      let kind = card.typeName ?? 'Card';
      byKind.set(kind, [...(byKind.get(kind) ?? []), card]);
    }
    let kinds = [...byKind].sort(([a], [b]) => a.localeCompare(b));
    if (home.length > 0) {
      kinds.unshift(['Home page', home]);
    }
    return kinds.map(([name, cards]) =>
      groupOf(
        `${access}:${name}`,
        name,
        cardCount(cards.length),
        this.itemsOf(cards),
      ),
    );
  }

  private itemsOf(cards: VisitorAccessCard[]): Item[] {
    let titles = new Map<string, number>();
    for (let { title } of cards) {
      if (title) {
        titles.set(title, (titles.get(title) ?? 0) + 1);
      }
    }
    return cards.map(({ id, title }) => {
      let path = id.startsWith(this.args.realmURL)
        ? id.slice(this.args.realmURL.length)
        : id;
      if (!title) {
        return { id, title: path };
      }
      return { id, title, ...(titles.get(title)! > 1 ? { path } : {}) };
    });
  }

  private isOpen = (group: Group) => this.openGroup === group.key;

  private toggle = (group: Group, open: boolean) => {
    this.openGroup = open ? group.key : undefined;
    this.shown = PAGE;
  };

  private shownOf = (group: Group) => group.items.slice(0, this.shown);

  private hasMore = (group: Group) => group.items.length > this.shown;

  private showMore = () => {
    this.shown += PAGE;
  };

  <template>
    <div class='lists' data-test-visitor-cards>
      {{#each this.lists key='access' as |list|}}
        <section
          class='list {{list.access}}'
          aria-labelledby={{concat 'visitor-cards-' list.access}}
          data-test-visitor-list={{list.access}}
        >
          <div class='list-head'>
            <h4 id={{concat 'visitor-cards-' list.access}} class='list-title'>
              <list.icon
                class='list-icon'
                width='16'
                height='16'
                aria-hidden='true'
              />
              {{list.title}}
            </h4>
            {{#if list.note}}
              <p class='list-note'>{{list.note}}</p>
            {{/if}}
          </div>
          {{#if list.groups.length}}
            <ul class='groups'>
              {{#each list.groups key='key' as |group|}}
                <li class='group' data-test-visitor-group={{group.key}}>
                  <Collapsible
                    @open={{this.isOpen group}}
                    @onOpenChange={{fn this.toggle group}}
                    @size='l'
                  >
                    <:trigger>
                      {{group.name}}
                      <span class='group-count'>{{group.count}}</span>
                      <span class='group-sample'>{{group.sample}}</span>
                    </:trigger>
                    <:default>
                      {{#if (this.isOpen group)}}
                        <div
                          class='names'
                          role='region'
                          aria-label={{concat group.name ', ' group.count}}
                          tabindex='0'
                        >
                          <ul class='name-list'>
                            {{#each (this.shownOf group) key='id' as |item|}}
                              <li
                                class='name'
                                data-test-visitor-card={{item.id}}
                              >
                                {{item.title}}
                                {{#if item.path}}
                                  <span
                                    class='muted'
                                    data-test-visitor-card-path
                                  >{{item.path}}</span>
                                {{/if}}
                              </li>
                            {{/each}}
                          </ul>
                          {{#if (this.hasMore group)}}
                            <Button
                              @appearance='plain'
                              @size='xs'
                              {{on 'click' this.showMore}}
                              data-test-show-more-cards
                            >Show more</Button>
                          {{/if}}
                        </div>
                      {{/if}}
                    </:default>
                  </Collapsible>
                </li>
              {{/each}}
            </ul>
          {{else}}
            <p class='empty muted'>No cards</p>
          {{/if}}
        </section>
      {{/each}}
    </div>

    <style scoped>
      .lists {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(min(16rem, 100%), 1fr));
        align-items: start;
        gap: var(--boxel-sp-sm);
      }
      .list {
        min-width: 0;
        border: 1px solid var(--border);
        border-radius: var(--boxel-border-radius);
      }
      .policy {
        grid-column: 1 / -1;
      }
      .list-head {
        padding: var(--boxel-sp-xs) var(--boxel-sp-sm);
        border-radius: var(--boxel-border-radius) var(--boxel-border-radius) 0 0;
        background: var(--muted);
      }
      .public .list-head {
        background: color-mix(in oklab, var(--success) 12%, var(--background));
      }
      .policy .list-head {
        background: color-mix(in oklab, var(--info) 12%, var(--background));
      }
      .list-title {
        display: flex;
        align-items: center;
        gap: var(--boxel-sp-xs);
        font-size: var(--boxel-font-size-sm);
        font-weight: 600;
        line-height: var(--boxel-line-height-sm);
      }
      .list-icon {
        flex: none;
      }
      .list-note {
        font-size: var(--boxel-font-size-sm);
        line-height: var(--boxel-line-height-sm);
      }
      .muted {
        color: var(--muted-foreground);
        font-size: var(--boxel-font-size-sm);
        line-height: var(--boxel-line-height-sm);
      }
      .groups,
      .name-list {
        margin: 0;
        padding: 0;
        list-style: none;
      }
      .group {
        padding: var(--boxel-sp-4xs) var(--boxel-sp-sm);
        border-top: 1px solid var(--border);
      }
      .group-count {
        margin-inline-start: var(--boxel-sp-4xs);
        font-weight: 400;
      }
      .group-sample {
        margin-inline-start: var(--boxel-sp-4xs);
        color: var(--muted-foreground);
        font-weight: 400;
      }
      /* A shade at an edge shows that the list scrolls past it. The first two
         layers scroll with the names, and cover the shade at each end. */
      .names {
        max-height: 11.5rem;
        overflow-y: auto;
        /* Keeps the background off the focus ring of the button above. */
        margin-block-start: var(--boxel-sp-3xs);
        padding-block-end: var(--boxel-sp-xs);
        background:
          linear-gradient(var(--background) 50%, transparent) top / 100% 1.5rem
            no-repeat local,
          linear-gradient(transparent, var(--background) 50%) bottom / 100%
            1.5rem no-repeat local,
          linear-gradient(var(--border), transparent) top / 100% 0.75rem
            no-repeat,
          linear-gradient(transparent, var(--border)) bottom / 100% 0.75rem
            no-repeat;
      }
      .names:focus-visible {
        outline: 2px solid var(--ring);
        outline-offset: -2px;
      }
      .name {
        padding: var(--boxel-sp-4xs);
        font-size: var(--boxel-font-size-sm);
        line-height: var(--boxel-line-height-sm);
        overflow-wrap: break-word;
      }
      .empty {
        padding: var(--boxel-sp-xs) var(--boxel-sp-sm);
        border-top: 1px solid var(--border);
      }
    </style>
  </template>
}

function groupOf(
  key: string,
  name: string,
  count: string,
  items: Item[],
): Group {
  return {
    key,
    name,
    count,
    items,
    sample:
      items
        .slice(0, 2)
        .map(({ title }) => title)
        .join(', ') + (items.length > 2 ? '…' : ''),
  };
}
