import { on } from '@ember/modifier';
import { service } from '@ember/service';
import Component from '@glimmer/component';

import { Button } from '@cardstack/pretui/components/button';
import { EmptyState } from '@cardstack/pretui/components/empty-state';

import type { CardErrorJSONAPI } from '@cardstack/host/services/store';

import type AccountMenuService from '../../services/account-menu';
import type MatrixService from '../../services/matrix-service';
import type OperatorModeStateService from '../../services/operator-mode-state-service';

// Whether a card's error is the realm refusing this account: a 401 or 403 on
// the card itself, or on the realm info the card needs, which the realm
// service reports as "Failed to fetch realm info for <realm>: 403". A realm
// whose policy hides a card from an account answers it 404, as it does a card
// that isn't there, so a 404 is taken as a refusal only when the realm admits
// the account through its policy alone (`judgedByPolicy`, the realm service's
// `admitsOnlyThroughPolicy`). Any other 404 is a missing card, including one
// in a realm the host doesn't know yet. Every other error is a fault in the
// card or the realm, and keeps its own message.
export function isRefusal(
  error: CardErrorJSONAPI,
  judgedByPolicy: boolean,
): boolean {
  if (error.status === 401 || error.status === 403) {
    return true;
  }
  if (error.status === 404 && judgedByPolicy && !error.awaitingIndex) {
    return true;
  }
  return [error.message, error.title].some(
    (text) =>
      typeof text === 'string' &&
      /Failed to fetch realm info for \S+: (401|403)\b/.test(text),
  );
}

// What a card shows in place of its error when the signed-in account may not
// open it, as after switching to an account without access: who is refused,
// and the two ways on, to another account or to the dashboard.
export default class RefusedCard extends Component {
  <template>
    <EmptyState
      class='refused-card'
      @title='{{this.name}} can’t open this card'
      @texture={{false}}
      data-test-refused-card
    >
      <:action>
        <div class='actions'>
          <Button
            @variant='primary'
            @shape='pill'
            {{on 'click' this.accountMenu.openToSwitch}}
            data-test-refused-card-switch-account
          >Switch account</Button>
          <Button
            @tone='neutral'
            @appearance='outlined'
            @shape='pill'
            {{on 'click' this.goHome}}
            data-test-refused-card-home
          >Go to home</Button>
        </div>
      </:action>
    </EmptyState>
    <style scoped>
      .refused-card {
        flex: 1;
        height: 100%;
      }
      .actions {
        display: flex;
        flex-wrap: wrap;
        justify-content: center;
        gap: var(--boxel-sp-xs);
      }
    </style>
  </template>

  @service declare private accountMenu: AccountMenuService;
  @service declare private matrixService: MatrixService;
  @service declare private operatorModeStateService: OperatorModeStateService;

  private get name() {
    return (
      this.matrixService.profile.displayName ||
      this.matrixService.userId ||
      'This account'
    );
  }

  private goHome = () => {
    this.operatorModeStateService.openWorkspaceChooser();
  };
}
