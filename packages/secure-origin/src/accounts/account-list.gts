// The account list the app's account menu frames: a row for each other
// account this browser keeps, drawn from an `AccountFrame`, which decides
// everything said to the app. This only draws it and reports to it what is
// picked. With no other account, it says so in a line.
import { fn } from '@ember/helper';
import Component from '@glimmer/component';

import AccountRow, {
  type AccountRowState,
} from '../components/account-row.gts';
import type { AccountFrame } from '../security/account-frame.js';
import type { Changes } from '../credentials/changes.ts';

interface Signature {
  Args: {
    frame: AccountFrame;
    changes: Changes;
  };
}

export default class AccountList extends Component<Signature> {
  <template>
    {{#if this.rows.length}}
      <ul class='accounts' aria-label='Other accounts' data-test-account-list>
        {{#each this.rows key='user' as |row|}}
          <li>
            <AccountRow
              @user={{row.user}}
              @displayName={{row.displayName}}
              @state={{row.state}}
              @onPick={{fn this.choose row.user}}
              @onRemove={{fn this.remove row.user}}
            />
          </li>
        {{/each}}
      </ul>
    {{else}}
      <p class='empty' data-test-account-list-empty>No other accounts in this
        browser</p>
    {{/if}}

    <style scoped>
      .accounts {
        list-style: none;
        margin: 0;
        padding: var(--boxel-sp-4xs);
        display: flex;
        flex-direction: column;
        gap: var(--boxel-sp-5xs);
      }
      .empty {
        margin: 0;
        padding: var(--boxel-sp-xs) var(--boxel-sp-sm);
        font-size: var(--boxel-font-size-xs);
        color: var(--muted-foreground);
      }
    </style>
  </template>

  private get rows() {
    this.args.changes.consume();
    return this.args.frame.rows.map((row) => ({
      ...row,
      state: row.state as AccountRowState,
    }));
  }

  private choose = (user: string) => this.args.frame.choose(user);

  private remove = (user: string) => void this.args.frame.remove(user);
}
