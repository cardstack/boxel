import { on } from '@ember/modifier';
import { service } from '@ember/service';
import Component from '@glimmer/component';

import { Alert } from '@cardstack/pretui/components/alert';
import { Button } from '@cardstack/pretui/components/button';
import { modifier } from 'ember-modifier';

import type MatrixService from '@cardstack/host/services/matrix-service';

// What a tab still lets the user do once another tab switched accounts:
// move around the page, select its text and copy it, and reload it.
const NAVIGATION_KEYS = new Set([
  'F5',
  'Tab',
  'Shift',
  'Control',
  'Alt',
  'Meta',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
]);

function leavesPageAlone(event: KeyboardEvent) {
  return (
    NAVIGATION_KEYS.has(event.key) ||
    ((event.metaKey || event.ctrlKey) &&
      ['a', 'c', 'r'].includes(event.key.toLowerCase()))
  );
}

// Events whose default action changes the page or acts on it.
const REFUSED = [
  'click',
  'auxclick',
  'dblclick',
  'submit',
  'beforeinput',
  'paste',
  'cut',
  'drop',
];
// Events the app's own handlers act on, but whose default action is what
// selects text, so only the handlers are kept from them. `input` and `change`
// are here because the arrow keys the hold lets through still change a
// focused radio button, range or select.
const UNHEARD = [
  'pointerdown',
  'mousedown',
  'touchstart',
  'dragstart',
  'input',
  'change',
];

// Holds the page still behind the alert: nothing outside it can act, while
// its text stays selectable and its fields can still be copied from.
const holdPageStill = modifier((alert: HTMLElement) => {
  // A modal dialog open on the page would cover the alert and make it inert,
  // and the hold would refuse every way of closing the dialog. Nothing in one
  // is lost by closing it: the hold would keep it from acting anyway.
  for (let dialog of document.querySelectorAll<HTMLDialogElement>(
    'dialog:modal',
  )) {
    dialog.close();
  }
  let outside = (event: Event) =>
    !(event.target instanceof Node && alert.contains(event.target));
  let refuse = (event: Event) => {
    if (outside(event)) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  };
  let unheard = (event: Event) => {
    if (outside(event)) {
      event.stopImmediatePropagation();
    }
  };
  let keydown = (event: KeyboardEvent) => {
    if (outside(event) && !leavesPageAlone(event)) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  };
  for (let type of REFUSED) {
    window.addEventListener(type, refuse, true);
  }
  for (let type of UNHEARD) {
    window.addEventListener(type, unheard, true);
  }
  window.addEventListener('keydown', keydown, true);
  return () => {
    for (let type of REFUSED) {
      window.removeEventListener(type, refuse, true);
    }
    for (let type of UNHEARD) {
      window.removeEventListener(type, unheard, true);
    }
    window.removeEventListener('keydown', keydown, true);
  };
});

const focusOnInsert = modifier((element: HTMLElement) => {
  element.focus();
});

// Shown once another tab has switched this browser to another account (ADR
// 060 §1.3): this tab's account has been signed out, and it acts as nobody
// until it loads again as the new account. The alert names that account and
// offers to reload. It isn't modal: the page stays visible and its text
// selectable, so whatever was typed here can be copied out first, but nothing
// on the page acts any more. It never reloads on its own.
export default class OtherTabSwitched extends Component {
  <template>
    {{#if this.matrixService.otherTabAccount}}
      <div class='other-tab-switched' {{holdPageStill}}>
        {{! Focus lands on the alert rather than on Reload: the switch
            usually lands while this tab is in the background, and a key
            pressed on coming back would otherwise reload away unsaved text.
            Reload is one Tab away. }}
        <Alert
          @tone='warning'
          @title='You switched accounts in another tab'
          tabindex='-1'
          {{focusOnInsert}}
          data-test-other-tab-switched
        >
          <:default>
            This browser is now signed in as
            <strong
              data-test-other-tab-account
            >{{this.matrixService.otherTabAccount}}</strong>. This tab is read
            only: copy anything you hadn’t saved, then reload to continue as
            that account.
          </:default>
          <:action>
            <Button
              @tone='primary'
              @appearance='accent'
              @shape='pill'
              {{on 'click' this.reload}}
              data-test-other-tab-reload
            >Reload</Button>
          </:action>
        </Alert>
      </div>
    {{/if}}

    <style scoped>
      .other-tab-switched {
        position: fixed;
        top: var(--boxel-sp-lg);
        left: 50%;
        z-index: var(--boxel-layer-modal-urgent);
        width: min(36rem, calc(100% - 2 * var(--boxel-sp-lg)));
        transform: translateX(-50%);
        box-shadow: var(--boxel-box-shadow-hover);
        border-radius: var(--boxel-border-radius);
      }
    </style>
  </template>

  @service declare private matrixService: MatrixService;

  private reload = () => {
    window.location.reload();
  };
}
