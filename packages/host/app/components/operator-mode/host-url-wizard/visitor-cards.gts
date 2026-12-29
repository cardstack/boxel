import { concat, fn } from '@ember/helper';
import { on } from '@ember/modifier';
import { schedule } from '@ember/runloop';
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';

import Lock from '@cardstack/boxel-icons/lock';
import World from '@cardstack/boxel-icons/world';
import { Button } from '@cardstack/pretui/components/button';
import { Collapsible } from '@cardstack/pretui/components/collapsible';
import { VisuallyHidden } from '@cardstack/pretui/components/visually-hidden';
import { eq } from '@cardstack/pretui/helpers';

import type { VisitorAccessCard } from '@cardstack/runtime-common/realm-operations';

import { cardCount } from './card-count';

// The Host URLs wizard's review of what visitors can see: a workspace's cards
// in two lists, public and hidden, grouped by kind. A group opens into its
// cards, and each card has a button that moves it to the other list.

// How many cards an opened group shows before "Show more".
const PAGE = 100;

type Side = 'public' | 'hidden';

interface Group {
  key: string;
  name: string;
  cards: VisitorAccessCard[];
  // A few of the titles, for the closed group.
  sample: string;
}

interface Signature {
  Args: {
    realmURL: string;
    cards: VisitorAccessCard[];
    homeCardId: string | undefined;
    publicIds: Set<string>;
    isDisabled: boolean;
    onMove: (id: string, side: Side) => void;
  };
}

export default class VisitorCards extends Component<Signature> {
  // The group that is open, by its key. One is open at a time.
  @tracked private openGroup: string | undefined;
  @tracked private shown = PAGE;
  // What the last move did, for a screen reader.
  @tracked private announcement = '';

  private get sides() {
    let isPublic = ({ id }: VisitorAccessCard) => this.args.publicIds.has(id);
    let open = this.args.cards.filter(isPublic);
    let hidden = this.args.cards.filter((card) => !isPublic(card));
    return [
      {
        side: 'public' as const,
        title: `Anyone can see ${cardCount(open.length)}`,
        icon: World,
        groups: this.groupsOf('public', open),
      },
      {
        side: 'hidden' as const,
        title: `Only you and your team: ${cardCount(hidden.length)}`,
        icon: Lock,
        groups: this.groupsOf('hidden', hidden),
      },
    ];
  }

  private groupsOf(side: Side, cards: VisitorAccessCard[]): Group[] {
    let home = cards.filter(this.isHome);
    let byType = new Map<string, VisitorAccessCard[]>();
    for (let card of cards) {
      if (!this.isHome(card)) {
        let name = card.typeName ?? 'Card';
        byType.set(name, [...(byType.get(name) ?? []), card]);
      }
    }
    let kinds = [...byType].sort(([a], [b]) => a.localeCompare(b));
    if (home.length > 0) {
      kinds.unshift(['Home page', home]);
    }
    return kinds.map(([name, cards]) => ({
      key: `${side}:${name}`,
      name,
      cards,
      sample:
        cards
          .slice(0, 2)
          .map((card) => this.titleOf(card))
          .join(', ') + (cards.length > 2 ? '…' : ''),
    }));
  }

  private isHome = ({ id }: VisitorAccessCard) => id === this.args.homeCardId;

  private titleOf = (card: VisitorAccessCard) =>
    card.title || this.pathOf(card);

  private pathOf = ({ id }: VisitorAccessCard) =>
    id.startsWith(this.args.realmURL)
      ? id.slice(this.args.realmURL.length)
      : id;

  private isOpen = (group: Group) => this.openGroup === group.key;

  private toggle = (group: Group, open: boolean) => {
    this.openGroup = open ? group.key : undefined;
    this.shown = PAGE;
  };

  private shownOf = (group: Group) => group.cards.slice(0, this.shown);

  private hasMore = (group: Group) => group.cards.length > this.shown;

  private showMore = () => {
    this.shown += PAGE;
  };

  // The card's row leaves the list with the button that had focus, so focus
  // goes to the group it was in, or to the list when that was its last card.
  private move = (card: VisitorAccessCard, side: Side, event: Event) => {
    let button = event.currentTarget as HTMLElement;
    let group = button.closest<HTMLElement>('[data-visitor-group]');
    let list = button.closest<HTMLElement>('[data-visitor-side]');
    this.args.onMove(card.id, side);
    this.announcement = `${this.titleOf(card)} moved to the ${side} cards.`;
    schedule('afterRender', () => {
      let target = group?.isConnected
        ? group.querySelector<HTMLElement>('button')
        : list;
      target?.focus();
    });
  };

  <template>
    <div class='sides' data-test-visitor-cards>
      {{#each this.sides key='side' as |list|}}
        <section
          class='side'
          aria-labelledby={{concat 'visitor-cards-' list.side}}
          tabindex='-1'
          data-visitor-side={{list.side}}
          data-test-visitor-side={{list.side}}
        >
          <h4 id={{concat 'visitor-cards-' list.side}} class='side-title'>
            <list.icon
              class='side-icon'
              width='16'
              height='16'
              aria-hidden='true'
            />
            {{list.title}}
          </h4>
          {{#if list.groups.length}}
            <ul class='groups'>
              {{#each list.groups key='key' as |group|}}
                <li
                  class='group'
                  data-visitor-group={{group.key}}
                  data-test-visitor-group={{group.key}}
                >
                  <Collapsible
                    @open={{this.isOpen group}}
                    @onOpenChange={{fn this.toggle group}}
                    @size='l'
                  >
                    <:trigger>
                      {{group.name}}
                      <span class='group-count'>{{cardCount
                          group.cards.length
                        }}</span>
                      <span class='group-sample'>{{group.sample}}</span>
                    </:trigger>
                    <:default>
                      {{#if (this.isOpen group)}}
                        <ul class='cards'>
                          {{#each (this.shownOf group) key='id' as |card|}}
                            <li
                              class='card'
                              data-test-visitor-card={{this.pathOf card}}
                            >
                              <span
                                class='visitor-card-title'
                                title={{this.pathOf card}}
                              >
                                {{this.titleOf card}}
                              </span>
                              {{#if (this.isHome card)}}
                                <span class='fixed'>Always public</span>
                              {{else if card.openedByOtherRule}}
                                <span class='fixed'>Public by another rule</span>
                              {{else if (eq list.side 'public')}}
                                <Button
                                  class='move'
                                  @appearance='outlined'
                                  @size='xs'
                                  @disabled={{@isDisabled}}
                                  aria-label={{concat
                                    'Hide '
                                    (this.titleOf card)
                                  }}
                                  {{on 'click' (fn this.move card 'hidden')}}
                                  data-test-hide-card={{this.pathOf card}}
                                >Hide</Button>
                              {{else}}
                                <Button
                                  class='move'
                                  @appearance='outlined'
                                  @size='xs'
                                  @disabled={{@isDisabled}}
                                  aria-label={{concat
                                    'Make public: '
                                    (this.titleOf card)
                                  }}
                                  {{on 'click' (fn this.move card 'public')}}
                                  data-test-show-card={{this.pathOf card}}
                                >Make public</Button>
                              {{/if}}
                            </li>
                          {{/each}}
                          {{#if (this.hasMore group)}}
                            <li>
                              <Button
                                @appearance='plain'
                                @size='xs'
                                {{on 'click' this.showMore}}
                                data-test-show-more-cards
                              >Show more</Button>
                            </li>
                          {{/if}}
                        </ul>
                      {{/if}}
                    </:default>
                  </Collapsible>
                </li>
              {{/each}}
            </ul>
          {{else}}
            <p class='empty'>No cards</p>
          {{/if}}
        </section>
      {{/each}}
      <VisuallyHidden role='status'>{{this.announcement}}</VisuallyHidden>
    </div>

    <style scoped>
      .sides {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(min(16rem, 100%), 1fr));
        align-items: start;
        gap: var(--boxel-sp-sm);
      }
      .side {
        min-width: 0;
        border: 1px solid var(--border);
        border-radius: var(--boxel-border-radius);
      }
      .side:focus-visible {
        outline: 2px solid var(--ring);
        outline-offset: 2px;
      }
      .side-title {
        display: flex;
        align-items: center;
        gap: var(--boxel-sp-xs);
        padding: var(--boxel-sp-xs) var(--boxel-sp-sm);
        border-radius: var(--boxel-border-radius) var(--boxel-border-radius) 0 0;
        background: var(--muted);
        font-size: var(--boxel-font-size-sm);
        font-weight: 600;
        line-height: var(--boxel-line-height-sm);
      }
      .side-icon {
        flex: none;
      }
      .groups,
      .cards {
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
      /* Six cards and half of the next, which shows that the list scrolls. */
      .cards {
        max-height: 13rem;
        overflow-y: auto;
        padding-block: var(--boxel-sp-4xs) var(--boxel-sp-xs);
      }
      .card {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--boxel-sp-xs);
        min-height: 2rem;
        padding-inline: var(--boxel-sp-4xs);
        font-size: var(--boxel-font-size-sm);
        line-height: var(--boxel-line-height-sm);
      }
      .visitor-card-title {
        min-width: 0;
        overflow-wrap: break-word;
      }
      .fixed,
      .empty {
        color: var(--muted-foreground);
        font-size: var(--boxel-font-size-sm);
        line-height: var(--boxel-line-height-sm);
      }
      .fixed,
      .move {
        flex: none;
      }
      .empty {
        padding: var(--boxel-sp-xs) var(--boxel-sp-sm);
        border-top: 1px solid var(--border);
      }
    </style>
  </template>
}
