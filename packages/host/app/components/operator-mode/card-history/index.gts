import { on } from '@ember/modifier';
import { service } from '@ember/service';
import Component from '@glimmer/component';

import { SlideOver } from '@cardstack/pretui/components/slide-over';

import type OperatorModeStateService from '@cardstack/host/services/operator-mode-state-service';

import CardHistoryPanel from './panel';

// The card version history panel, opened from a card's menu ("History") or by
// the `open-card-history` tool, which set the card it shows.
export default class CardHistory extends Component {
  @service declare private operatorModeStateService: OperatorModeStateService;

  private get payload() {
    return this.operatorModeStateService.cardHistoryPayload;
  }

  // One item, keyed by the card, so opening another card's history while
  // this one is open starts the panel over rather than mixing the two.
  private get cardIds() {
    return this.payload ? [this.payload.cardId] : [];
  }

  private close = () => {
    this.operatorModeStateService.dismissCardHistory();
  };

  // A click in the panel stays in the panel: the operator-mode overlays open
  // any card an embedded card's click lands on, and a historical version's
  // linked cards are embedded cards.
  private stopPropagation = (event: Event) => {
    event.stopPropagation();
  };

  <template>
    {{#if this.payload}}
      <SlideOver
        @open={{true}}
        @onClose={{this.close}}
        @label='Version history'
        class='card-history'
        data-test-card-history
        {{on 'click' this.stopPropagation}}
      >
        <:title>Version history</:title>
        <:default>
          {{#each this.cardIds key='@identity' as |cardId|}}
            <CardHistoryPanel @cardId={{cardId}} />
          {{/each}}
        </:default>
      </SlideOver>
    {{/if}}
    <style scoped>
      .card-history {
        --pretui-drawer-size: 40rem;
      }
    </style>
  </template>
}
