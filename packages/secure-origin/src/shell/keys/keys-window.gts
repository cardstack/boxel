// The secure window's key pages, around whichever one is open: a bar with the
// Boxel logo, what the window is for and a Close button, and the page under
// it while the window has a session of its own, beneath the trail of key
// pages the window came through to reach it (`trail.ts`): each page above
// this one is a link back to it as it was opened, and this page is last,
// unlinked. A page reached from none has no trail.
//
// The key pages never sign in, as they never sign out: the window's session
// is the one signing in to Boxel on this origin leaves here. Without one, or
// once it ends while the window is open (the user signs out of the app, which
// ends it too, or signs in as someone else in another window), the window
// says to sign in to Boxel from the window it was opened from, and shows
// nothing else. It learns that a session has ended from this origin's
// storage, from the realm server when the window comes back into view or
// focus, and from any request of its pages that the server refuses as signed
// out.
//
// A window opened for the CLI (`@cli`, the listener the CLI waits on) tells
// that listener how it ended, once: `done` when its page has made the change,
// or `cancelled` when the user closes the window or cancels before then, from
// whatever the window shows, so the terminal stops waiting at once. A close
// while a page's change is being saved (`api.saving`) waits for the save to
// settle: a save that made the change has told the CLI `done` by then, and
// only one that didn't leaves `cancelled` to tell. Closing
// the browser's own window or tab tells it nothing: a page that is closing
// can't start the navigation that reaches the listener, and the origin's
// `connect-src` names no loopback address for a request to. The CLI waits
// out its timeout then.
import { on } from '@ember/modifier';
import type Owner from '@ember/owner';
import Component from '@glimmer/component';
import { trackedObject } from '@ember/reactive/collections';
import { Breadcrumb } from '@cardstack/pretui/components/breadcrumb';

import {
  liveSession,
  noteSignedOut,
  onStoredSessionChange,
  readConfig,
} from '../../security/session.js';
import type { Session } from '../../security/session.js';
import BusyMessage from '../../components/busy-message.gts';
import { Button } from '@cardstack/pretui/components/button';
import BoxelIcon from '../../components/icons/boxel-icon.gts';
import IconX from '../../components/icons/icon-x.gts';
import { handToCli } from '../../security/cli-handoff.js';
import type { CliCallback } from '../../security/cli-handoff.js';
import { navigation } from '../navigation.js';
import { pageAwaitsData, sessionSignedOut } from '../telemetry.ts';
import type { PageVisit } from '../../telemetry/instrument.ts';

import EditPage from './edit-page.gts';
import { goBackTo, trail, type Crumb } from './trail.ts';

export type Config = ReturnType<typeof readConfig>;

type State = 'checking' | 'signed-out' | 'signed-in';

export interface KeysWindowAPI {
  config: Config;
  // What a page calls when the server refuses a request as signed out.
  signedOut: () => void;
  // Where a page reports how loading its data ended, for the telemetry.
  visit: PageVisit;
  // Closes the window, or for a window opened for the CLI that hasn't told
  // it yet, tells it the change was cancelled.
  close: () => void;
  // Whether the window was opened for the CLI.
  forCli: boolean;
  // Tells the CLI the change is made, and answers whether it did: false when
  // the window wasn't opened for the CLI, or has told it already.
  tellCliDone: () => boolean;
  // Runs a page's save, during which a close waits for it to settle.
  saving: <T>(save: () => Promise<T>) => Promise<T>;
}

interface Signature {
  Args: {
    // What the bar says the window is for.
    title: string;
    // Which key page this is, for tests to tell the pages apart while the
    // window shows only that it is signed out.
    page: string;
    // The CLI listener the window was opened for, if any.
    cli?: CliCallback;
    // What the signed-out window tells the user to open again once signed
    // in: "your keys" unless the page says otherwise.
    reopen?: string;
  };
  Blocks: { default: [KeysWindowAPI] };
}

export default class KeysWindow extends Component<Signature> {
  <template>
    <div
      class='keys-window'
      data-theme='light'
      data-test-secure-page
      data-test-keys-page={{@page}}
    >
      <header class='bar'>
        <span class='logo' aria-hidden='true'><BoxelIcon /></span>
        <span class='bar-title' data-test-keys-window-title>{{@title}}</span>
        <Button
          class='close'
          @variant='ghost'
          @size='s'
          aria-label='Close'
          data-test-keys-close
          {{on 'click' this.close}}
        ><IconX class='close-icon' aria-hidden='true' /><span
            class='close-label'
          >Close</span></Button>
      </header>
      {{#if (this.is 'signed-in')}}
        {{#if this.hasTrail}}
          <Breadcrumb
            class='trail'
            data-theme='dark'
            @items={{this.crumbs}}
            @onSelect={{this.goBack}}
            data-test-breadcrumbs
          />
        {{/if}}
      {{/if}}
      <div class='body' data-test-keys-panel>
        {{#if (this.is 'checking')}}
          <BusyMessage
            class='checking'
            @title='Checking your sign-in…'
            data-test-keys-checking
          />
        {{else if (this.is 'signed-out')}}
          <EditPage
            @heading={{if
              this.page.wasSignedIn
              'You’re signed out'
              'You’re not signed in'
            }}
            data-test-keys-signed-out
          >
            <:intro>Sign in to Boxel in the Boxel window you opened this from,
              then open
              {{this.reopen}}
              from there.</:intro>
            <:actions>
              <Button
                @variant='primary'
                data-test-keys-signed-out-close
                {{on 'click' this.close}}
              >Close this window</Button>
            </:actions>
          </EditPage>
        {{else}}
          {{yield this.api}}
        {{/if}}
      </div>
    </div>

    <style scoped>
      /* The window is the sign-in page's purple, and its page sits on it in
         a white panel with the purple showing all round. */
      .keys-window {
        min-height: 100dvh;
        display: flex;
        flex-direction: column;
        background-color: var(--auth-page-background);
        color: var(--foreground);
      }
      .bar {
        display: flex;
        align-items: center;
        gap: var(--boxel-sp-sm);
        padding: var(--boxel-sp-xs) var(--boxel-sp);
        color: var(--boxel-light);
      }
      .logo {
        --icon-color: var(--boxel-highlight);
        display: inline-flex;
        width: 1.5rem;
        height: 1.5rem;
      }
      .logo :deep(svg) {
        width: 100%;
        height: 100%;
      }
      .bar-title {
        flex: 1;
        font-size: var(--boxel-font-size-sm);
        line-height: var(--boxel-line-height-sm);
        font-weight: 600;
        letter-spacing: var(--boxel-lsp-xs);
      }
      .close {
        color: var(--boxel-light);
      }
      /* The trail sits on the purple, so it takes the dark theme's inks, as
         AuthContainer does on the same background. */
      .trail {
        padding: 0 var(--boxel-sp) var(--boxel-sp-xs);
      }
      .close-icon {
        --icon-color: var(--boxel-light);
        width: 0.625rem;
        height: 0.625rem;
      }
      /* On the white panel the theme's teal is 1.31:1, too faint for an
         indicator, so focus rings, whether drawn in --ring or as the global
         --boxel-outline, take the primary ink (4.95:1) there. Pret UI's
         checkboxes and radio buttons are edged in the muted foreground
         unchosen, which marks them clearly where the theme's input edge is
         too faint, and in the primary ink chosen, around a checkbox's teal
         fill; a chosen radio is filled with the primary ink, under its white
         dot, and a chosen radio tile is ringed in it. The bar keeps
         the teal, which reads on the purple. */
      .body {
        --ring: var(--primary-ink);
        --boxel-outline-color: var(--ring);
        --boxel-outline: var(--boxel-outline-width) var(--boxel-outline-style)
          var(--boxel-outline-color);
        --pretui-control-border: var(--muted-foreground);
        --pretui-control-checked-border: var(--primary-ink);
        --pretui-radio-checked-fill: var(--primary-ink);
        --pretui-choice-card-tone: var(--primary-ink);
        /* Pret UI's controls set their text in the panel's sizes: the
           --pretui-size-* steps, and --text-ui-* for those that don't read
           the steps yet. */
        --pretui-size-m: var(--boxel-font-size-sm);
        --pretui-size-s: var(--boxel-font-size-xs);
        --text-ui-md: var(--boxel-font-size-sm);
        --text-ui-sm: var(--boxel-font-size-xs);
        flex: 1;
        display: flex;
        flex-direction: column;
        margin: 0 var(--boxel-sp) var(--boxel-sp);
        border-radius: var(--boxel-border-radius-lg);
        background-color: var(--background);
        overflow: hidden;
      }
      .checking {
        margin-top: var(--boxel-sp-xxl);
      }
    </style>
  </template>

  private config = readConfig();
  // `wasSignedIn`: whether the session ended while the window was open, rather
  // than the window opening without one.
  private page = trackedObject<{ state: State; wasSignedIn: boolean }>({
    state: 'checking',
    wasSignedIn: false,
  });
  // The page under it reports through this when its data has loaded.
  private visit = pageAwaitsData();
  private stopListening: (() => void) | undefined;
  private signedInAs: string | undefined;
  // Read from the address once, when the window first shows the trail.
  private trailCrumbs: Crumb[] | undefined;

  constructor(owner: Owner, args: Signature['Args']) {
    super(owner, args);
    this.check();
  }

  willDestroy() {
    super.willDestroy();
    this.stopListening?.();
    document.removeEventListener('visibilitychange', this.recheck);
    window.removeEventListener('focus', this.recheck);
  }

  private is = (state: State) => this.page.state === state;

  private get reopen(): string {
    return this.args.reopen ?? 'your keys';
  }

  private get crumbs(): Crumb[] {
    return (this.trailCrumbs ??= trail());
  }

  private get hasTrail() {
    return this.crumbs.length > 1;
  }

  // A crumb goes where `goBackTo` sends it, back through the browser's
  // history or by loading its address in this page's place, never by
  // following its link, which would add a page to the history.
  private goBack = (crumb: Crumb, event: MouseEvent) => {
    event.preventDefault();
    goBackTo(crumb, this.crumbs);
  };

  private get api(): KeysWindowAPI {
    return {
      config: this.config,
      signedOut: this.ended,
      close: this.close,
      visit: this.visit,
      forCli: Boolean(this.args.cli),
      tellCliDone: () => this.tellCli('done'),
      saving: this.saving,
    };
  }

  private async check() {
    let session = await liveSession(this.config);
    if (session) {
      this.begin(session);
    } else {
      sessionSignedOut('opening', 'no-session');
      this.visit.signedOut();
      this.page.state = 'signed-out';
    }
  }

  private begin(session: Session) {
    this.signedInAs = session.user;
    this.page.state = 'signed-in';
    this.stopListening = onStoredSessionChange(
      (stored: Session | undefined) => {
        if (stored?.user !== this.signedInAs) {
          noteSignedOut(stored ? 'other-account' : 'changed-elsewhere', stored);
          this.ended();
        }
      },
    );
    document.addEventListener('visibilitychange', this.recheck);
    window.addEventListener('focus', this.recheck);
  }

  // Coming back into view or focus, the window asks the server whether its
  // session still stands: the sign-out of the app this window handed its
  // sign-in to ends it on the server without touching this origin's storage,
  // and so do a password change and an operator revoking the user's sessions.
  private recheck = async () => {
    if (document.visibilityState !== 'visible' || !this.is('signed-in')) {
      return;
    }
    let session = await liveSession(this.config);
    if (session && session.user !== this.signedInAs) {
      noteSignedOut('other-account', session);
    }
    if (!session || session.user !== this.signedInAs) {
      this.ended();
    }
  };

  private ended = () => {
    if (this.page.state !== 'signed-in') {
      return;
    }
    this.page.wasSignedIn = true;
    // A page's own refusal reaches here through `api.signedOut`, after
    // `authorizedRequest` noted why.
    sessionSignedOut('open', 'request-refused');
    this.visit.signedOut();
    this.stopListening?.();
    document.removeEventListener('visibilitychange', this.recheck);
    window.removeEventListener('focus', this.recheck);
    this.page.state = 'signed-out';
  };

  private toldCli = false;
  private tellCli(outcome: 'done' | 'cancelled'): boolean {
    let { cli } = this.args;
    if (!cli || this.toldCli) {
      return false;
    }
    this.toldCli = true;
    handToCli(cli, { window: outcome });
    return true;
  }
  private saves = 0;
  private closeAfterSave = false;
  private saving = async <T,>(save: () => Promise<T>): Promise<T> => {
    this.saves++;
    try {
      return await save();
    } finally {
      this.saves--;
      if (this.saves === 0 && this.closeAfterSave) {
        this.closeAfterSave = false;
        // A save that made the change has sent the window to the CLI's
        // listener already; closing now could stop that navigation.
        if (!this.toldCli) {
          this.close();
        }
      }
    }
  };
  private close = () => {
    if (this.args.cli && !this.toldCli && this.saves > 0) {
      this.closeAfterSave = true;
      return;
    }
    if (!this.tellCli('cancelled')) {
      navigation.close();
    }
  };
}
