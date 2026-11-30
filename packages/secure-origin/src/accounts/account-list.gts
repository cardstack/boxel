// The account list the app's account menu frames: a row for each other
// account this browser can switch to, drawn from an `AccountFrame`, which
// decides everything said to the app. This only draws it and reports to it
// what is picked and typed. With no other account, it draws nothing, and the
// menu shows only its own actions.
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
              @slow={{this.slow}}
              @error={{row.error}}
              @signingIn={{row.signingIn}}
              @onPick={{fn this.choose row.user}}
              @onSignIn={{fn this.signIn row.user}}
            />
          </li>
        {{/each}}
      </ul>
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
    </style>
  </template>

  private get rows() {
    this.args.changes.consume();
    let frame = this.args.frame;
    return frame.rows.map((row) => ({
      ...row,
      state: row.state as AccountRowState,
      error: row.user === frame.passwordFor ? frame.error : undefined,
      signingIn: row.user === frame.passwordFor && frame.signingIn,
    }));
  }

  private get slow() {
    this.args.changes.consume();
    return this.args.frame.slow;
  }

  private choose = (user: string) => void this.args.frame.choose(user);

  private signIn = (user: string, password: string) =>
    void this.args.frame.signIn(user, password);
}
