// The consent a signed-in window asks for when a site started this tab's
// sign-in to connect its visitor (`security/connect.js`). It shows the site's
// origin and each workspace the site would act in as the visitor, as the
// realm server describes them, with what the site could do there. Allow gets
// a single-use code and goes back to the site's return address with it. A
// visitor whose consent for the site stands (the realm server says
// `remembered`) never sees the screen: the code is asked for at once, still
// under the secure session this window just checked.
// Cancel goes back to the page the visitor started on with nothing. A site the
// realm server won't connect ends here, never going back. Nor does this page
// offer a way back until the realm server has named the site's origin: the
// address comes from whoever opened this page, so following it unchecked would
// let anyone send a visitor anywhere from this origin.
import { on } from '@ember/modifier';
import type Owner from '@ember/owner';
import Component from '@glimmer/component';
import { trackedObject } from '@ember/reactive/collections';

import {
  connectCode,
  connectPreview,
  forgetConnect,
  isConnectRefusal,
  isConsentRequired,
} from '../../security/connect.js';
import { readConfig } from '../../security/session.js';
import AuthButton from '../../components/auth-button.gts';
import AuthContainer from '../../components/auth-container.gts';
import BusyMessage from '../../components/busy-message.gts';
import { navigation } from '../navigation.js';
import { asSentence } from '../sign-in-copy.js';
import { pageURL } from '../urls.js';

import MessagePage from './message-page.gts';

interface Connect {
  site: string;
  nonceHash: string;
  device: string;
}

interface Workspace {
  url: string;
  name: string;
  permission: string;
}

type State =
  | { name: 'loading' }
  | { name: 'consent'; origin: string; workspaces: Workspace[] }
  | { name: 'connecting' }
  | { name: 'refused' }
  | { name: 'failed'; error: string; retry: () => void };

interface Signature {
  Args: { connect: Connect };
}

const PERMISSION_LINES: Record<string, string> = {
  read: 'Can see what you can see here',
  write: 'Can see and change what you can here',
  policy: 'Can do what this workspace’s policy lets you do',
};

export function permissionLine(permission: string): string {
  return PERMISSION_LINES[permission] ?? PERMISSION_LINES.read!;
}

export default class ConnectConsent extends Component<Signature> {
  <template>
    {{#if this.consent}}
      <MessagePage @heading='Connect {{this.consent.origin}}?' @focus={{true}}>
        <p class='info' data-test-secure-connect-intro>
          This site wants to use your Boxel account. It can act as you in these
          workspaces, and nowhere else:
        </p>
        <ul
          class='workspaces'
          aria-label='Workspaces this site can act in'
          data-test-secure-connect-workspaces
        >
          {{#each this.consent.workspaces as |workspace|}}
            <li class='workspace' data-test-secure-connect-workspace>
              <span class='name'>{{workspace.name}}</span>
              <span class='url'>{{workspace.url}}</span>
              <span class='permission' data-test-secure-connect-permission>
                {{permissionLine workspace.permission}}
              </span>
            </li>
          {{/each}}
        </ul>
        <div class='button-wrapper'>
          <AuthButton
            type='button'
            @variant='primary'
            data-test-secure-connect-allow
            {{on 'click' this.allow}}
          >Allow</AuthButton>
          <AuthButton
            type='button'
            @variant='secondary'
            data-test-secure-connect-cancel
            {{on 'click' this.cancel}}
          >Cancel</AuthButton>
        </div>
      </MessagePage>
    {{else if this.refused}}
      <MessagePage @heading='This site can’t connect' @focus={{true}}>
        <p class='info' data-test-secure-connect-refused>
          The site that sent you here isn’t set up to let visitors connect their
          Boxel account. Nothing was shared with it. You can close this window.
        </p>
      </MessagePage>
    {{else if this.failure}}
      <MessagePage @heading='That didn’t work' @focus={{true}}>
        <div class='error' role='alert' data-test-secure-error>
          {{this.failure.error}}
        </div>
        <div class='button-wrapper'>
          <AuthButton
            type='button'
            @variant='secondary'
            data-test-secure-connect-retry
            {{on 'click' this.failure.retry}}
          >Try again</AuthButton>
          {{#if this.siteConfirmed}}
            <AuthButton
              type='button'
              @variant='secondary'
              data-test-secure-connect-cancel
              {{on 'click' this.cancel}}
            >Cancel</AuthButton>
          {{/if}}
        </div>
      </MessagePage>
    {{else}}
      <AuthContainer>
        <BusyMessage
          @title={{if this.connecting 'Connecting you…' 'One moment…'}}
          data-test-secure-connecting
        />
      </AuthContainer>
    {{/if}}

    <style scoped>
      .info {
        margin-top: 0;
        margin-bottom: var(--boxel-sp-sm);
        letter-spacing: var(--boxel-lsp);
        line-height: var(--boxel-line-height-sm);
        color: var(--foreground);
      }
      .workspaces {
        list-style: none;
        margin: 0;
        padding: 0;
        display: flex;
        flex-direction: column;
        gap: var(--boxel-sp-xs);
      }
      .workspace {
        display: flex;
        flex-direction: column;
        gap: var(--boxel-sp-5xs);
        padding: var(--boxel-sp-xs) var(--boxel-sp-sm);
        border: 1px solid var(--border);
        border-radius: var(--boxel-border-radius);
      }
      .name {
        font: 600 var(--boxel-font-sm);
        color: var(--foreground);
        overflow-wrap: anywhere;
      }
      .url {
        font: var(--boxel-font-xs);
        color: var(--muted-foreground);
        overflow-wrap: anywhere;
      }
      .permission {
        font: var(--boxel-font-xs);
        color: var(--foreground);
      }
      .error {
        color: var(--destructive-ink);
        padding: 0;
        font: 500 var(--boxel-font-xs);
        margin: var(--boxel-sp-2xs) auto 0 auto;
      }
      .button-wrapper {
        width: 100%;
        margin-top: var(--boxel-sp-xl);
        display: flex;
        flex-direction: column;
        justify-content: center;
        align-items: center;
        gap: var(--boxel-sp-sm);
      }
    </style>
  </template>

  private config = readConfig();
  // `siteConfirmed`: the realm server named the site's origin as one that can
  // connect, so its address may be gone back to.
  private page = trackedObject<{ state: State; siteConfirmed: boolean }>({
    state: { name: 'loading' },
    siteConfirmed: false,
  });

  constructor(owner: Owner, args: Signature['Args']) {
    super(owner, args);
    this.load();
  }

  private get consent() {
    return this.page.state.name === 'consent' ? this.page.state : undefined;
  }

  private get siteConfirmed() {
    return this.page.siteConfirmed;
  }

  private get connecting() {
    return this.page.state.name === 'connecting';
  }

  private get refused() {
    return this.page.state.name === 'refused';
  }

  private get failure() {
    return this.page.state.name === 'failed' ? this.page.state : undefined;
  }

  // What went wrong, or undefined once the page has moved on to handle it.
  private failed(e: any, retry: () => void) {
    if (e?.code === 'signed-out') {
      // Signed in again, the connect this tab is waiting on follows.
      navigation.replace(pageURL('sign-in'));
      return;
    }
    if (isConnectRefusal(e)) {
      forgetConnect();
      this.page.state = { name: 'refused' };
      return;
    }
    this.page.state = {
      name: 'failed',
      error: asSentence(e?.message ?? 'Something went wrong.'),
      retry,
    };
  }

  private load = async () => {
    this.page.state = { name: 'loading' };
    let preview;
    try {
      preview = await connectPreview(this.config, this.args.connect.site);
      if (preview.origin !== new URL(this.args.connect.site).origin) {
        throw new Error('Boxel answered for a different site.');
      }
      this.page.siteConfirmed = true;
    } catch (e) {
      this.failed(e, this.load);
      return;
    }
    if (preview.remembered === true) {
      await this.issue(false, this.load);
      return;
    }
    this.page.state = {
      name: 'consent',
      origin: preview.origin,
      workspaces: preview.workspaces ?? [],
    };
  };

  private allow = () => this.issue(true, this.allow);

  // Asks for the code and goes back to the site with it. `allowed` is the
  // visitor pressing Allow; otherwise their remembered consent stands in. If
  // that was cleared meanwhile, the consent screen is shown after all.
  private async issue(allowed: boolean, retry: () => void) {
    this.page.state = { name: 'connecting' };
    let answer;
    try {
      answer = await connectCode(this.config, this.args.connect, { allowed });
    } catch (e) {
      if (!allowed && isConsentRequired(e)) {
        await this.askConsent();
        return;
      }
      this.failed(e, retry);
      return;
    }
    forgetConnect();
    // Replaced, not pushed: Back from the site mustn't land on this page.
    navigation.replace(answer.returnURL);
  }

  // Shows the consent screen for a connect the visitor hasn't allowed.
  private async askConsent() {
    let preview;
    try {
      preview = await connectPreview(this.config, this.args.connect.site);
    } catch (e) {
      this.failed(e, this.load);
      return;
    }
    this.page.state = {
      name: 'consent',
      origin: preview.origin,
      workspaces: preview.workspaces ?? [],
    };
  }

  private cancel = () => {
    if (!this.siteConfirmed) {
      return;
    }
    let site = this.args.connect.site;
    forgetConnect();
    navigation.replace(site);
  };
}
