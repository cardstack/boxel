import { concat, fn } from '@ember/helper';
import { on } from '@ember/modifier';
import { renderSettled } from '@ember/renderer';
import { schedule } from '@ember/runloop';
import { service } from '@ember/service';
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';

import { Alert } from '@cardstack/pretui/components/alert';
import { Button } from '@cardstack/pretui/components/button';
import { Input as PretInput } from '@cardstack/pretui/components/input';

import { legacyWorkspaceName } from '@cardstack/runtime-common';
import type {
  HostURLKind,
  LegacySite,
} from '@cardstack/runtime-common/realm-operations';

import { downloadRealm } from '@cardstack/host/lib/download-realm';
import focusOnInsert from '@cardstack/host/modifiers/focus-on-insert';
import type RealmService from '@cardstack/host/services/realm';
import type RealmServerService from '@cardstack/host/services/realm-server';
import { displayURL } from '@cardstack/host/utils/host-urls';

// The form that mounts a workspace at an address: the addresses it can have
// and doesn't yet, each with a Mount button, and a field that claims a site
// name.
//
// A site the workspace published with v1 can be served at one of those
// addresses. Its copy then blocks the mount, and the owner can unpublish the
// copy and use the address for the workspace. The copy's files are kept as a
// private workspace.

export interface MountTarget {
  kind: HostURLKind;
  label: string;
  url: string;
  // The v1 site served at the address.
  legacySite?: LegacySite;
}

interface Signature {
  Args: {
    realmName: string;
    targets: MountTarget[];
    // Whether to offer to claim a site name, and the domain it is under.
    offersSiteName: boolean;
    siteDomain: string;
    // Whether the workspace can't be mounted anywhere yet.
    isDisabled: boolean;
    // The URL a change is being made to.
    pendingURL: string | undefined;
    errorFor: (url: string) => string | undefined;
    onMount: (url: string) => void;
    // Claims the site name and mounts the workspace at `url`.
    onClaim: (url: string) => void;
    // Unpublishes the target's v1 site and serves the workspace at its
    // address.
    onTakeOver: (target: MountTarget) => Promise<void>;
  };
}

export default class HostURLMountTargets extends Component<Signature> {
  @service declare private realm: RealmService;
  @service declare private realmServer: RealmServerService;

  @tracked private siteName = '';
  // The v1 site whose unpublishing waits for the user to confirm it.
  @tracked private confirming: string | undefined;

  private get siteNameURL() {
    return `https://${this.siteName.trim()}.${this.args.siteDomain}/`;
  }

  // What the workspace that keeps the v1 site's files is named.
  private get keptName() {
    return legacyWorkspaceName(this.args.realmName);
  }

  private get isBlocked() {
    return this.args.isDisabled || this.args.pendingURL !== undefined;
  }

  private get isClaimDisabled() {
    return this.isBlocked || !this.siteName.trim();
  }

  private isPending = (url: string) => this.args.pendingURL === url;

  private isConfirming = (site: LegacySite) => this.confirming === site.url;

  private updateSiteName = (value: string) => {
    this.siteName = value;
  };

  private claim = () => {
    this.args.onClaim(this.siteNameURL);
  };

  private download = async (site: LegacySite) => {
    await downloadRealm({
      realmURL: site.url,
      serverURL: this.realmServer.url.href,
      token: this.realm.token(site.url),
    });
  };

  private askToTakeOver = (site: LegacySite) => {
    this.confirming = site.url;
  };

  // The confirmation closes with the button that had focus, so focus goes back
  // to the button that opened it.
  private cancelTakeOver = (event: Event) => {
    let row = (event.currentTarget as HTMLElement).closest('li');
    this.confirming = undefined;
    schedule('afterRender', () => {
      row?.querySelector<HTMLElement>('[data-take-over]')?.focus();
    });
  };

  // The message that holds focus while the address moves goes away with the
  // takeover. After a failed one, focus goes to the button that tries again.
  private takeOver = async (target: MountTarget, event: Event) => {
    let row = (event.currentTarget as HTMLElement).closest('li');
    this.confirming = undefined;
    await this.args.onTakeOver(target);
    if (this.args.errorFor(target.url)) {
      // The button comes back once the failure has rendered.
      await renderSettled();
      row?.querySelector<HTMLElement>('[data-take-over]')?.focus();
    }
  };

  <template>
    <ul class='rows' data-test-mount-targets>
      {{#each @targets key='url' as |target|}}
        <li class='row' data-test-mount-target={{target.kind}}>
          <div class='row-main'>
            <span class='target-label'>{{target.label}}</span>
            <span class='url'>{{displayURL target.url}}</span>
          </div>
          {{#unless target.legacySite}}
            <Button
              @tone='primary'
              @appearance='accent'
              @size='sm'
              @disabled={{this.isBlocked}}
              @busy={{this.isPending target.url}}
              {{on 'click' (fn @onMount target.url)}}
              data-test-mount={{target.kind}}
            >Mount</Button>
          {{/unless}}
          {{#let (@errorFor target.url) as |error|}}
            {{#if error}}
              <p
                class='row-error'
                role='alert'
                data-test-mount-error={{target.kind}}
              >{{error}}</p>
            {{/if}}
          {{/let}}
          {{#let target.legacySite as |site|}}
            {{#if site}}
              {{#if (this.isPending target.url)}}
                <Alert
                  class='wide'
                  @tone='info'
                  @title='Moving the address'
                  tabindex='-1'
                  {{focusOnInsert}}
                  data-test-taking-over={{target.kind}}
                >
                  It keeps working while
                  {{@realmName}}
                  takes over.
                </Alert>
              {{else if (this.isConfirming site)}}
                <Alert
                  class='wide'
                  @tone='warning'
                  @title='Unpublish the legacy workspace?'
                  role='group'
                  aria-label={{concat
                    'Unpublish the legacy workspace at '
                    (displayURL site.url)
                  }}
                  tabindex='-1'
                  {{focusOnInsert}}
                  data-test-confirm-take-over={{target.kind}}
                >
                  <:default>
                    Visitors to this address will see
                    {{@realmName}}
                    as it is now. The legacy workspace becomes “{{this.keptName}}”,
                    a private workspace only you can open.
                  </:default>
                  <:action>
                    <Button
                      @tone='neutral'
                      @appearance='plain'
                      @size='sm'
                      {{on 'click' this.cancelTakeOver}}
                      data-test-cancel-take-over
                    >Cancel</Button>
                    <Button
                      @tone='primary'
                      @appearance='accent'
                      @size='sm'
                      @disabled={{this.isBlocked}}
                      {{on 'click' (fn this.takeOver target)}}
                      data-test-confirm-take-over-button
                    >Unpublish</Button>
                  </:action>
                </Alert>
              {{else}}
                <Alert
                  class='wide'
                  @tone='warning'
                  @title='Your legacy published workspace uses this address'
                  data-test-legacy-site-blocks={{target.kind}}
                >
                  <:default>
                    {{#if site.canTakeOver}}
                      Unpublish it to use the address here. Your site keeps
                      working while the address moves, and the legacy workspace
                      is kept as a private one, “{{this.keptName}}”.
                    {{else}}
                      The address can’t be moved here. To use it, remove the
                      legacy workspace first.
                    {{/if}}
                  </:default>
                  <:action>
                    {{#if site.canTakeOver}}
                      <Button
                        class='take-over'
                        @tone='primary'
                        @appearance='accent'
                        @size='sm'
                        @disabled={{this.isBlocked}}
                        data-take-over
                        {{on 'click' (fn this.askToTakeOver site)}}
                        data-test-take-over
                      >Unpublish old published workspace and use this address</Button>
                    {{else}}
                      <Button
                        class='download'
                        @tone='neutral'
                        @appearance='outlined'
                        @size='sm'
                        {{on 'click' (fn this.download site)}}
                        data-test-download-legacy-site
                      >Download a copy</Button>
                    {{/if}}
                  </:action>
                </Alert>
              {{/if}}
            {{/if}}
          {{/let}}
        </li>
      {{/each}}
      {{#if @offersSiteName}}
        <li class='row' data-test-mount-target='site-name-claim'>
          <div class='row-main'>
            <label class='target-label' for='host-url-site-name'>Site name</label>
            <div class='site-name'>
              <div class='site-name-field'>
                <PretInput
                  @controlId='host-url-site-name'
                  @value={{this.siteName}}
                  placeholder='your-site'
                  @onInput={{this.updateSiteName}}
                  data-test-site-name-input
                />
              </div>
              <span class='domain'>.{{@siteDomain}}</span>
            </div>
          </div>
          <Button
            @tone='primary'
            @appearance='accent'
            @size='sm'
            @disabled={{this.isClaimDisabled}}
            @busy={{this.isPending this.siteNameURL}}
            {{on 'click' this.claim}}
            data-test-claim-site-name
          >Claim and mount</Button>
          {{#let (@errorFor this.siteNameURL) as |error|}}
            {{#if error}}
              <p
                class='row-error'
                role='alert'
                data-test-mount-error='site-name-claim'
              >{{error}}</p>
            {{/if}}
          {{/let}}
        </li>
      {{/if}}
    </ul>

    <style scoped>
      .rows {
        display: flex;
        flex-direction: column;
        gap: var(--boxel-sp-xs);
        margin: 0;
        padding: 0;
        list-style: none;
      }
      /* In a narrow dialog the button goes under the address. */
      .row {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--boxel-sp-xs) var(--boxel-sp);
        padding: var(--boxel-sp-xs) var(--boxel-sp-sm);
        border: 1px solid var(--border);
        border-radius: var(--boxel-border-radius);
      }
      .row-main {
        display: flex;
        flex: 1 1 14rem;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--boxel-sp-xs);
        min-width: 0;
      }
      .wide,
      .row-error {
        flex: 1 1 100%;
        min-width: 0;
      }
      /* Its label is longer than a narrow dialog is wide. */
      .take-over {
        white-space: normal;
      }
      /* Stands out from the alert's tint. */
      .download {
        --pretui-button-secondary-bg: var(--background);
      }
      .row-error {
        color: var(--destructive-ink);
        font-size: var(--boxel-font-size-sm);
        line-height: var(--boxel-line-height-sm);
      }
      .url {
        min-width: 0;
        overflow-wrap: break-word;
      }
      .target-label {
        font-weight: 600;
      }
      .site-name {
        display: flex;
        flex: 1 1 12rem;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--boxel-sp-2xs);
        min-width: 0;
      }
      .site-name-field {
        flex: 0 1 10rem;
        min-width: 7rem;
      }
      .domain {
        color: var(--muted-foreground);
        font-size: var(--boxel-font-size-sm);
        line-height: var(--boxel-line-height-sm);
      }
    </style>
  </template>
}
