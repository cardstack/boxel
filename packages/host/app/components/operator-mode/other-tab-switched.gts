import { on } from '@ember/modifier';
import { service } from '@ember/service';
import Component from '@glimmer/component';

import { AlertDialog } from '@cardstack/pretui/components/alert-dialog';
import { Button } from '@cardstack/pretui/components/button';

import type MatrixService from '@cardstack/host/services/matrix-service';

// Blocks the page once another tab has switched this browser to another
// account (ADR 060 §1.3): this tab's account has been signed out, and it
// acts as nobody until it loads again as the new account. It names that
// account and offers to reload; it never reloads on its own, and nothing
// else dismisses it.
export default class OtherTabSwitched extends Component {
  <template>
    {{#if this.matrixService.otherTabAccount}}
      <AlertDialog
        @open={{true}}
        @title='You switched accounts in another tab'
        @dismissOnEscape={{false}}
        data-test-other-tab-switched
      >
        <:default>
          This browser is now signed in as
          <strong
            data-test-other-tab-account
          >{{this.matrixService.otherTabAccount}}</strong>. Reload this tab to
          continue as that account. Anything you hadn’t saved here stays on
          screen until you reload.
        </:default>
        <:footer>
          <Button
            @variant='primary'
            @shape='pill'
            {{on 'click' this.reload}}
            data-test-other-tab-reload
          >Reload</Button>
        </:footer>
      </AlertDialog>
    {{/if}}
  </template>

  @service declare private matrixService: MatrixService;

  private reload = () => {
    window.location.reload();
  };
}
