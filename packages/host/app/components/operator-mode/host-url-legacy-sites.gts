import { concat, fn } from '@ember/helper';
import { on } from '@ember/modifier';
import { renderSettled } from '@ember/renderer';
import { schedule } from '@ember/runloop';
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';

import { Alert } from '@cardstack/pretui/components/alert';
import { Button } from '@cardstack/pretui/components/button';
import { Link } from '@cardstack/pretui/components/typography';
import { task } from 'ember-concurrency';

import focusOnInsert from '@cardstack/host/modifiers/focus-on-insert';
import { displayURL } from '@cardstack/host/utils/host-urls';

// The sites a workspace published with v1, each with one action, once the user
// confirms it: Remove, or Unpublish for a site the workspace has replaced at
// its address, which keeps the site's files as a private workspace.

interface Signature {
  Args: {
    urls: string[];
    // Whether the workspace itself answers at the site's address.
    isReplaced: (url: string) => boolean;
    // What the workspace that keeps a replaced site's files is named.
    keptName: string;
    remove: (url: string) => Promise<void>;
  };
}

export default class HostURLLegacySites extends Component<Signature> {
  // The site whose removal waits for the user to confirm it.
  @tracked private confirming: string | undefined;
  // The last removal that failed.
  @tracked private failure: { url: string; message: string } | undefined;

  private isConfirming = (url: string) => this.confirming === url;

  private errorFor = (url: string) =>
    this.failure?.url === url ? this.failure.message : undefined;

  private ask = (url: string) => {
    this.confirming = url;
  };

  // The confirmation closes with the button that had focus, so focus goes back
  // to the button that opened it.
  private cancel = (event: Event) => {
    let row = (event.currentTarget as HTMLElement).closest('li');
    this.confirming = undefined;
    schedule('afterRender', () => {
      row?.querySelector<HTMLElement>('[data-remove]')?.focus();
    });
  };

  // After a failed removal, focus goes to the button that tries again.
  private confirm = async (url: string, event: Event) => {
    let row = (event.currentTarget as HTMLElement).closest('li');
    await this.removeTask.perform(url);
    if (this.errorFor(url)) {
      // The button is disabled until the failure has rendered.
      await renderSettled();
      row?.querySelector<HTMLElement>('[data-remove]')?.focus();
    }
  };

  private removeTask = task(async (url: string) => {
    this.failure = undefined;
    try {
      await this.args.remove(url);
    } catch (error) {
      this.failure = {
        url,
        message: error instanceof Error ? error.message : String(error),
      };
    } finally {
      this.confirming = undefined;
    }
  });

  <template>
    <section class='section' aria-labelledby='host-urls-v1'>
      <h4 id='host-urls-v1' class='section-title'>Legacy published workspaces</h4>
      <p class='muted'>
        These are separate copies at their own addresses. They don’t show
        changes to this workspace.
      </p>
      <ul class='rows'>
        {{#each @urls key='@identity' as |url|}}
          <li class='row' data-test-v1-site={{url}}>
            <Link
              class='url'
              @href={{url}}
              @external={{true}}
              @variant='quiet'
            >{{displayURL url}}</Link>
            <Button
              @appearance='outlined'
              @size='sm'
              @disabled={{this.removeTask.isRunning}}
              data-remove
              {{on 'click' (fn this.ask url)}}
              data-test-remove-v1-site={{url}}
            >{{if (@isReplaced url) 'Unpublish' 'Remove'}}</Button>
            {{#let (this.errorFor url) as |error|}}
              {{#if error}}
                <p
                  class='row-error'
                  role='alert'
                  data-test-v1-site-error={{url}}
                >{{error}}</p>
              {{/if}}
            {{/let}}
            {{#if (this.isConfirming url)}}
              <Alert
                class='confirm'
                @tone='warning'
                @title={{if
                  (@isReplaced url)
                  'Unpublish this site?'
                  'Remove this site?'
                }}
                role='group'
                aria-label={{concat
                  (if (@isReplaced url) 'Unpublish ' 'Remove ')
                  (displayURL url)
                }}
                tabindex='-1'
                {{focusOnInsert}}
                data-test-confirm-remove-v1-site={{url}}
              >
                <:default>
                  {{#if (@isReplaced url)}}
                    Visitors already see this workspace at
                    {{displayURL url}}. The legacy workspace becomes “{{@keptName}}”,
                    a private workspace only you can open.
                  {{else}}
                    The copy at
                    {{displayURL url}}
                    and any edits made in it are deleted, and the address stops
                    serving it. This can’t be undone.
                  {{/if}}
                </:default>
                <:action>
                  <Button
                    @tone='neutral'
                    @appearance='plain'
                    @size='sm'
                    @disabled={{this.removeTask.isRunning}}
                    {{on 'click' this.cancel}}
                    data-test-cancel-remove-v1-site
                  >Cancel</Button>
                  <Button
                    @tone={{if (@isReplaced url) 'primary' 'danger'}}
                    @appearance='accent'
                    @size='sm'
                    @busy={{this.removeTask.isRunning}}
                    {{on 'click' (fn this.confirm url)}}
                    data-test-confirm-remove-v1-site-button
                  >{{if (@isReplaced url) 'Unpublish' 'Remove'}}</Button>
                </:action>
              </Alert>
            {{/if}}
          </li>
        {{/each}}
      </ul>
    </section>

    <style scoped>
      .section {
        display: flex;
        flex-direction: column;
        gap: var(--boxel-sp-xs);
      }
      .section-title {
        font-size: var(--boxel-font-size-sm);
        font-weight: 600;
        line-height: var(--boxel-line-height-sm);
      }
      .muted {
        color: var(--muted-foreground);
        font-size: var(--boxel-font-size-sm);
        line-height: var(--boxel-line-height-sm);
      }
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
      .url {
        --pretui-link-ink: var(--foreground);
        flex: 1 1 14rem;
        min-width: 0;
        overflow-wrap: break-word;
      }
      .confirm,
      .row-error {
        flex: 1 1 100%;
        min-width: 0;
      }
      .row-error {
        color: var(--destructive-ink);
        font-size: var(--boxel-font-size-sm);
        line-height: var(--boxel-line-height-sm);
      }
    </style>
  </template>
}
