// The `swap-key` page: one of the user's own keys put into a realm's share
// that stopped working, which then serves again under the same label with the
// user as its owner, so the cards using it keep working unchanged. A share
// stops working when it is suspended, or when the service refuses the key it
// holds (`keyRefused`), which leaves it active. A working share takes no other
// key. Only a key the user already has goes in: adding one is a change of its
// own, made on the key page. A share a realm administrator suspended can
// instead be resumed as it is, with its own key. Only a direct writer of the
// realm may swap a key in or resume the share; anyone else is told an
// administrator needs to set it up.
//
// Opened by `boxel keys swap` (`#cli_port=…&cli_state=…`), for a swap that
// grants the key a destination it has none for, the page tells the CLI's
// listener when the swap is made, or that it was cancelled when the user
// cancels or closes the window first (`KeysWindow`), and nothing else.
import { on } from '@ember/modifier';
import type Owner from '@ember/owner';
import { schedule } from '@ember/runloop';
import Component from '@glimmer/component';
import { trackedObject } from '@ember/reactive/collections';

import {
  listKeys,
  realmShares,
  resumeShare,
  swapKey,
  windowContext,
} from '../../security/keys.ts';
import BusyMessage from '../../components/busy-message.gts';
import { Button } from '@cardstack/pretui/components/button';
import { Field } from '@cardstack/pretui/components/field';
import { Alert } from '@cardstack/pretui/components/alert';
import Tag from '@cardstack/boxel-icons/tag';
import HatGlasses from '@cardstack/boxel-icons/hat-glasses';
import { navigation } from '../navigation.js';
import { pageURL } from '../urls.js';
import { pageTitle, withWayBack } from './trail.ts';

import {
  failureMessage,
  isSignedOut,
  LinkError,
  loadFailure,
  type LoadFailure,
} from './context.ts';
import type { KeyShare, UserKey, WindowContext } from './context.ts';
import DonePage from './done-page.gts';
import EditPage from './edit-page.gts';
import { servesVisitors } from './anonymous-use-fields.gts';
import KeyAudience from './key-audience.gts';
import KeyPicker from './key-picker.gts';
import KeysWindow, { type KeysWindowAPI } from './keys-window.gts';
import LoadFailed from './load-failed.gts';
import NeedsAdmin from './needs-admin.gts';
import OpenedForSummary from './opened-for-summary.gts';
import { cliOpenedFor, openedFor } from './opened-for.ts';
import { anonymousCapsClause } from './anonymous-caps.ts';

type State =
  | { name: 'loading' }
  | { name: 'load-failed'; failure: LoadFailure }
  | { name: 'needs-admin'; context: WindowContext }
  | { name: 'active'; context: WindowContext; share: KeyShare }
  | { name: 'choosing'; context: WindowContext; share: KeyShare }
  | { name: 'done'; context: WindowContext; share: KeyShare; key: string }
  | { name: 'resumed'; context: WindowContext; share: KeyShare };

// Why a share stopped serving, in the words its writers see.
const SUSPENDED_BECAUSE: Record<string, string> = {
  'owner-lost-write':
    'The person who shared its key no longer has direct write access to this workspace.',
  'suspended-by-writer': 'A realm administrator suspended the shared key.',
  'key-deleted': 'The person who shared its key deleted it.',
};

class SwapKey extends Component<{ Args: { api: KeysWindowAPI } }> {
  <template>
    {{#if this.loading}}
      <BusyMessage class='busy' @title='Loading…' />
    {{else if this.loadFailed}}
      <LoadFailed
        @heading={{this.title}}
        @failure={{this.loadFailed.failure}}
        @onRetry={{this.load}}
      />
    {{else if this.needsAdmin}}
      <NeedsAdmin @realm={{this.needsAdmin.context.realm}} />
    {{else if this.active}}
      <EditPage @heading='This shared key is working' data-test-swap-key-active>
        <:intro><strong>{{this.active.share.label}}</strong>
          in
          <strong>{{this.active.context.realm.name}}</strong>
          isn’t suspended, and the service accepts the shared key, so there is
          nothing to replace.</:intro>
      </EditPage>
    {{else if this.done}}
      <DonePage @heading='Key shared' @onClose={{@api.close}}>
        <strong data-test-keys-done-label>{{this.done.share.label}}</strong>
        in
        <strong>{{this.done.context.realm.name}}</strong>
        now uses your key
        <strong>{{this.done.key}}</strong>, and works again.
      </DonePage>
    {{else if this.resumed}}
      <DonePage @heading='Shared key resumed' @onClose={{@api.close}}>
        <strong data-test-keys-done-label>{{this.resumed.share.label}}</strong>
        in
        <strong>{{this.resumed.context.realm.name}}</strong>
        works again with the original key.
      </DonePage>
    {{else if this.choosing}}
      <form
        novalidate
        data-form-type='other'
        {{on 'submit' this.save}}
        data-test-swap-key-form
      >
        <EditPage @heading={{this.title}} data-test-swap-key>
          <:intro>This shared key stopped working. Share one of your own keys in
            its place: every request in the workspace that uses this shared key
            then sends your key instead, to wherever that request goes, and runs
            on your account at the service. You become the person sharing it.{{#if
              this.resumable
            }}
              A realm administrator suspended this shared key, so you can also
              resume the shared key with the original key.{{/if}}</:intro>
          <:default>
            <OpenedForSummary
              @context={{this.choosing.context}}
              @reason={{this.opened.reason}}
            />
            <KeyAudience
              @kind='apiKey'
              @label='Shared key'
              @workspace={{this.choosing.context.realm.name}}
              @anonymous={{this.keyAllowsAnonymous}}
              @headline='Shared in {{this.choosing.context.realm.name}}'
              @line='The key you choose goes into this share, which keeps its label and the calls approved with it.'
              @headingId='swap-key-audience'
              data-test-swap-key-audience
            >
              <Field
                @reserveMessage={{false}}
                @orientation='horizontal'
                @labelTag='span'
                @label='Shared key'
                @icon={{Tag}}
                data-test-swap-share
              >
                <div class='share'>
                  <div class='share-label' data-test-swap-share-label>
                    {{this.choosing.share.label}}
                  </div>
                  <div
                    class='share-state'
                    data-test-swap-share-state
                  >{{this.shareState}}</div>
                </div>
              </Field>
              <KeyPicker
                @keys={{this.form.keys}}
                @selected={{this.form.selected}}
                @onSelect={{this.select}}
                @onGoToKeys={{this.goToKeys}}
              />
            </KeyAudience>
            {{#if this.keyAllowsAnonymous}}
              <Field
                @reserveMessage={{false}}
                @orientation='horizontal'
                @labelTag='span'
                @label='People who aren’t signed in'
                @icon={{HatGlasses}}
                data-test-swap-key-key-allows
              >
                <p class='visitors'>This workspace lets people who aren’t signed
                  in use the keys shared into it, so
                  <strong>they will use this key</strong>{{anonymousCapsClause
                    this.chosenKey
                  }}. It allows them.</p>
              </Field>
            {{else if this.keyRefusesAnonymous}}
              <Field
                @reserveMessage={{false}}
                @orientation='horizontal'
                @labelTag='span'
                @label='People who aren’t signed in'
                @icon={{HatGlasses}}
                data-test-swap-key-key-refuses
              >
                <div class='refuses'>
                  <p class='visitors'>This workspace lets people who aren’t
                    signed in use the keys shared into it, and this key doesn’t
                    allow them. Allow it on your key page first.</p>
                  <Button
                    type='button'
                    @variant='secondary'
                    @size='s'
                    data-test-swap-key-go-to-key
                    {{on 'click' this.goToKeys}}
                  >Go to your keys</Button>
                </div>
              </Field>
            {{/if}}
            {{#if this.form.stillSuspended}}
              <Alert @tone='warning' role='status'>
                <span
                  data-still-suspended
                  data-test-swap-key-still-suspended
                  tabindex='-1'
                >Boxel couldn’t resume the shared key, because the person who
                  shared the key is no longer a realm administrator. Choose one
                  of your keys, and then select Replace with this key.</span>
              </Alert>
            {{/if}}
            {{#if this.form.error}}
              <Alert @tone='danger' role='alert'>
                <span data-test-keys-error>{{this.form.error}}</span>
              </Alert>
            {{/if}}
          </:default>
          <:actions>
            {{#if @api.forCli}}
              <Button
                @variant='secondary'
                @disabled={{this.busy}}
                data-test-keys-cancel
                {{on 'click' @api.close}}
              >Cancel</Button>
            {{/if}}
            {{#if this.resumable}}
              <Button
                type='button'
                @tone='neutral'
                @appearance='outlined'
                @disabled={{this.form.saving}}
                @busy={{this.form.resuming}}
                data-test-swap-key-resume
                {{on 'click' this.resume}}
              >Resume the shared key</Button>
            {{/if}}
            <Button
              type='submit'
              @variant='primary'
              @disabled={{this.submitDisabled}}
              @loading={{this.form.saving}}
              data-test-swap-key-save
            >Replace with this key</Button>
          </:actions>
        </EditPage>
      </form>
    {{/if}}

    <style scoped>
      form {
        display: flex;
        flex-direction: column;
        flex: 1;
      }
      .busy {
        margin-top: var(--boxel-sp-xl);
      }
      .share {
        padding: var(--boxel-sp-xs) var(--boxel-sp-sm);
        border-radius: var(--boxel-border-radius);
        background-color: var(--card, var(--background));
        box-shadow: 0 0 0 1px var(--border);
        overflow-wrap: anywhere;
      }
      .refuses {
        display: grid;
        gap: var(--boxel-sp-xs);
        justify-items: start;
      }
      .visitors {
        margin: 0;
        font-size: var(--boxel-font-size-sm);
        line-height: var(--boxel-line-height-sm);
      }
      .share-label {
        font-size: var(--boxel-font-size-sm);
        line-height: var(--boxel-line-height-sm);
        font-weight: 600;
      }
      .share-state {
        margin-top: var(--boxel-sp-4xs);
        font-size: var(--boxel-font-size-xs);
        line-height: var(--boxel-line-height-xs);
        color: var(--muted-foreground);
      }
    </style>
  </template>

  private title = pageTitle('swap-key');

  private opened = openedFor();
  private page = trackedObject<{ state: State }>({
    state: { name: 'loading' },
  });
  private form = trackedObject({
    keys: [] as UserKey[],
    selected: undefined as string | undefined,
    saving: false,
    resuming: false,
    stillSuspended: false,
    error: undefined as string | undefined,
  });

  constructor(owner: Owner, args: { api: KeysWindowAPI }) {
    super(owner, args);
    this.load();
  }

  private get loading() {
    return this.page.state.name === 'loading';
  }
  private get loadFailed() {
    return this.page.state.name === 'load-failed' ? this.page.state : undefined;
  }
  private get needsAdmin() {
    return this.page.state.name === 'needs-admin' ? this.page.state : undefined;
  }
  private get active() {
    return this.page.state.name === 'active' ? this.page.state : undefined;
  }
  private get choosing() {
    return this.page.state.name === 'choosing' ? this.page.state : undefined;
  }
  private get done() {
    return this.page.state.name === 'done' ? this.page.state : undefined;
  }
  private get resumed() {
    return this.page.state.name === 'resumed' ? this.page.state : undefined;
  }

  // Only a suspension a realm administrator made is lifted as it is: a share
  // whose owner lost write, or deleted the key, needs another key. A window
  // `boxel keys swap` opened waits on a swap alone, so it offers no resume.
  private get resumable() {
    return (
      !this.args.api.forCli &&
      this.choosing?.share.suspensionReason === 'suspended-by-writer'
    );
  }

  private get busy() {
    return this.form.saving || this.form.resuming;
  }

  // Why the share stopped working: a suspension, with its reason, or the
  // service refusing the key of a share nobody suspended.
  private get shareState() {
    let share = this.choosing?.share;
    if (!share) {
      return '';
    }
    if (share.state === 'active') {
      return 'Active, but the service refused the shared key.';
    }
    let reason = share.suspensionReason;
    let because = (reason && SUSPENDED_BECAUSE[reason]) ?? '';
    return because ? `Suspended. ${because}` : 'Suspended.';
  }

  private load = async () => {
    let { realm, share: shareId } = this.opened;
    this.page.state = { name: 'loading' };
    let { config } = this.args.api;
    try {
      if (!realm || !shareId) {
        throw new LinkError(
          'this page names no workspace and shared key',
          'This link doesn’t name a workspace and a shared key.',
        );
      }
      let context = await windowContext(config, { realm });
      if (!context.realm.directWriter) {
        this.page.state = { name: 'needs-admin', context };
        this.args.api.visit.loaded();
        return;
      }
      let share = (await realmShares(config, context.realm.url)).find(
        (s) => s.id === shareId,
      );
      if (!share) {
        throw new LinkError(
          'that workspace has no such shared key',
          'This shared key isn’t in that workspace. It may have been removed.',
        );
      }
      if (share.state === 'active' && !share.keyRefused) {
        this.page.state = { name: 'active', context, share };
        this.args.api.visit.loaded();
        return;
      }
      // The key the service refused is not offered again: swapping it back
      // in would leave the share refused.
      let keys = (await listKeys(config)).filter(
        (k) => !(share.keyRefused && k.id === share.keyId),
      );
      this.form.keys = keys;
      let offered = keys.find((k) => k.id === this.opened.key)?.id;
      this.form.selected =
        offered ?? (keys.length === 1 ? keys[0].id : undefined);
      this.page.state = { name: 'choosing', context, share };
      this.args.api.visit.loaded();
    } catch (e) {
      if (isSignedOut(e)) {
        this.args.api.signedOut();
      } else {
        this.args.api.visit.loadFailed(e);
        this.page.state = {
          name: 'load-failed',
          failure: loadFailure(e),
        };
      }
    }
  };

  private get submitDisabled() {
    return this.busy || !this.form.selected || this.keyRefusesAnonymous;
  }

  private get chosenKey(): UserKey | undefined {
    return this.form.keys.find((k) => k.id === this.form.selected);
  }

  // Swapping a key in puts it where sharing would, so it is held to the same
  // rule: where the workspace's policy lets people who aren't signed in use a
  // shared key, they will use this one, and a key that doesn't allow them
  // isn't swapped in until its owner allows it on the key page.
  private get opensToAnonymous() {
    return this.choosing?.context.realm.opensToAnonymous === true;
  }

  private get keyAllowsAnonymous() {
    let key = this.chosenKey;
    return (
      this.opensToAnonymous &&
      key !== undefined &&
      servesVisitors(key) &&
      key.anonymous === true
    );
  }

  private get keyRefusesAnonymous() {
    let key = this.chosenKey;
    return (
      this.opensToAnonymous &&
      key !== undefined &&
      servesVisitors(key) &&
      !key.anonymous
    );
  }

  private select = (selected: string) => {
    this.form.selected = selected;
    this.form.error = undefined;
    this.form.stillSuspended = false;
  };

  // On to the key page, whose trail leads back here.
  private goToKeys = () => navigation.assign(withWayBack(pageURL('keys')));

  private save = async (event: Event) => {
    event.preventDefault();
    let choosing = this.choosing;
    let keyId = this.form.selected;
    if (this.submitDisabled || !choosing || !keyId) {
      return;
    }
    this.form.saving = true;
    this.form.error = undefined;
    await this.args.api.saving(async () => {
      try {
        let share = await swapKey(this.args.api.config, {
          keyId,
          shareId: choosing.share.id,
        });
        this.page.state = {
          name: 'done',
          context: choosing.context,
          share,
          key: this.form.keys.find((k) => k.id === keyId)?.name ?? '',
        };
        if (!this.args.api.tellCliDone()) {
          this.args.api.close();
        }
      } catch (e) {
        if (isSignedOut(e)) {
          this.args.api.signedOut();
          return;
        }
        this.form.error = failureMessage(e);
      } finally {
        this.form.saving = false;
      }
    });
  };

  private resume = async () => {
    let choosing = this.choosing;
    if (this.busy || !choosing || !this.resumable) {
      return;
    }
    this.form.resuming = true;
    this.form.error = undefined;
    await this.args.api.saving(async () => {
      try {
        let share = await resumeShare(this.args.api.config, {
          shareId: choosing.share.id,
        });
        // The realm server answers a share whose owner has since lost
        // direct write still suspended, for that reason: the page stays on
        // the form, which then offers only a replacement.
        if (share.state === 'suspended') {
          this.page.state = {
            name: 'choosing',
            context: choosing.context,
            share,
          };
          this.form.stillSuspended = true;
          // The Resume button that had focus is gone: focus moves to the
          // warning, which a screen reader then reads.
          schedule('afterRender', () =>
            document
              .querySelector<HTMLElement>('[data-still-suspended]')
              ?.focus(),
          );
          return;
        }
        this.page.state = { name: 'resumed', context: choosing.context, share };
        this.args.api.close();
      } catch (e) {
        if (isSignedOut(e)) {
          this.args.api.signedOut();
          return;
        }
        this.form.error = failureMessage(e);
      } finally {
        this.form.resuming = false;
      }
    });
  };
}

export default class SwapKeyPage extends Component {
  <template>
    <KeysWindow
      @title='Boxel · Your keys'
      @page='swap-key'
      @cli={{this.cli}}
      as |api|
    >
      <SwapKey @api={{api}} />
    </KeysWindow>
  </template>

  private cli = cliOpenedFor().cli;
}
