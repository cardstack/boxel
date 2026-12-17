import { on } from '@ember/modifier';
import { service } from '@ember/service';
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';

import { Alert } from '@cardstack/pretui/components/alert';
import { AlertDialog } from '@cardstack/pretui/components/alert-dialog';
import { Button } from '@cardstack/pretui/components/button';
import { DiffBlock } from '@cardstack/pretui/components/diff-block';
import { LoadingState } from '@cardstack/pretui/components/loading-state';
import { restartableTask, dropTask } from 'ember-concurrency';

import {
  OperationsError,
  type RealmResourceIdentifier,
} from '@cardstack/runtime-common';

import type RealmHistoryService from '@cardstack/host/services/realm-history';
import type {
  RevertOutcome,
  RevertPlan,
} from '@cardstack/host/services/realm-history';

import { unifiedDiffLines } from './diff-lines';

// ============================================================================
// The guarded restore of a path to a revision: a dry run, a confirmation that
// shows its plan and warnings, then the revert with the dry run's preview
// token. When anything under the path changed after the preview, the realm
// refuses the revert with a 409 and nothing is written; the dialog says so,
// previews again, and asks again.
//
// Shared by every history view: a card's, a file's in code mode, and a
// directory's deleted files.
// ============================================================================

interface Signature {
  Args: {
    realmURL: string;
    // The card, file or directory to restore, by URL.
    path: RealmResourceIdentifier;
    revision: string;
    // How the dialog names what it restores, such as a card's title.
    subject?: string;
    onRestored: (outcome: RevertOutcome) => void;
    onClose: () => void;
  };
}

const ACTION_LABELS = {
  write: 'Restore',
  create: 'Recreate',
  delete: 'Remove',
} as const;

const OMITTED_LABELS = {
  binary: 'Binary file; no diff to show.',
  'too-large': 'Too large to show a diff.',
  budget: 'Diff not shown: the plan holds too many changes to show them all.',
} as const;

const NOT_RESTORABLE_LABELS = {
  'content-not-kept': "its content wasn't kept",
  'too-large': "it's too large",
  reserved: 'its path is reserved',
} as const;

// The realm refuses a history operation with 403, or 404 where it won't say
// the card exists, when the permission or grant the panel saw has gone. The
// user is told that, not the realm's own wording.
function errorMessage(e: unknown): string {
  if (e instanceof OperationsError && (e.status === 403 || e.status === 404)) {
    return "You don't have permission to restore this version.";
  }
  return e instanceof Error ? e.message : String(e);
}

export default class RestoreDialog extends Component<Signature> {
  @service declare private realmHistory: RealmHistoryService;

  @tracked private plan: RevertPlan | undefined;
  @tracked private conflict = false;
  @tracked private error: string | undefined;

  constructor(owner: unknown, args: Signature['Args']) {
    super(owner as any, args);
    this.preview.perform();
  }

  private preview = restartableTask(async () => {
    this.error = undefined;
    try {
      this.plan = await this.realmHistory.dryRunRevert(
        this.args.realmURL,
        this.args.path,
        this.args.revision,
      );
    } catch (e: unknown) {
      this.plan = undefined;
      this.error = errorMessage(e);
    }
  });

  private restore = dropTask(async () => {
    let plan = this.readyPlan;
    if (!plan || !this.canConfirm) {
      return;
    }
    this.error = undefined;
    try {
      let outcome = await this.realmHistory.revertHistory(
        this.args.realmURL,
        this.args.path,
        this.args.revision,
        plan.previewToken,
      );
      if (outcome.kind === 'reverted') {
        this.args.onRestored(outcome);
      } else {
        this.error =
          outcome.kind === 'revision-not-found'
            ? "Nothing was restored: history doesn't have this version."
            : "Nothing was restored: this workspace's history isn't available right now.";
      }
    } catch (e: unknown) {
      if (e instanceof OperationsError && e.status === 409) {
        this.conflict = true;
        await this.preview.perform();
        return;
      }
      this.error = errorMessage(e);
    }
  });

  private get readyPlan() {
    return this.plan?.kind === 'revert-plan' ? this.plan : undefined;
  }

  // A plan that changes nothing has nothing to confirm.
  private get canConfirm() {
    return (this.readyPlan?.plan.length ?? 0) > 0;
  }

  // Holds the dialog open while a confirm's work runs. A plan that can't be
  // restored shows no confirm at all, so it never waits on one.
  private get busy() {
    return this.preview.isRunning || this.restore.isRunning;
  }

  private get unavailable() {
    let kind = this.plan?.kind;
    return kind === 'revision-not-found' || kind === 'history-unavailable';
  }

  private get title() {
    return this.args.subject
      ? `Restore ${this.args.subject} to this version?`
      : 'Restore this version?';
  }

  private actionLabel = (action: keyof typeof ACTION_LABELS) =>
    ACTION_LABELS[action];

  private omittedLabel = (reason: keyof typeof OMITTED_LABELS) =>
    OMITTED_LABELS[reason];

  private notRestorableLabel = (reason: keyof typeof NOT_RESTORABLE_LABELS) =>
    NOT_RESTORABLE_LABELS[reason];

  private diffLines = (diff: string) => unifiedDiffLines(diff);

  private onConfirm = () => {
    this.restore.perform();
  };

  private onOpenChange = (open: boolean) => {
    if (!open) {
      this.args.onClose();
    }
  };

  <template>
    <AlertDialog
      @open={{true}}
      @onOpenChange={{this.onOpenChange}}
      @title={{this.title}}
      @tone='primary'
      @busy={{this.busy}}
      @size='l'
      @onConfirm={{this.onConfirm}}
      @dismissOnEscape={{if this.restore.isRunning false true}}
      data-test-restore-dialog
    >
      <:default>
        {{#if this.conflict}}
          <Alert
            @tone='warning'
            @title='Changed since the preview'
            data-test-restore-conflict
          >
            Someone changed this after the plan below was made, so nothing was
            restored. The plan has been updated; review it and restore again.
          </Alert>
        {{/if}}
        {{#if this.error}}
          <Alert @tone='danger' data-test-restore-error>{{this.error}}</Alert>
        {{/if}}
        {{#if this.preview.isRunning}}
          <LoadingState @label='Planning the restore' />
        {{else if this.unavailable}}
          <p data-test-restore-unavailable>
            This version can't be restored: history doesn't have it.
          </p>
        {{else if this.readyPlan}}
          {{#let this.readyPlan as |plan|}}
            <p class='intro'>
              Restoring saves the earlier version as a new change. Nothing in
              the history is removed.
            </p>
            {{#if plan.warnings.incomplete}}
              <Alert @tone='info' data-test-restore-incomplete>
                Links were checked against an index that is still catching up,
                so some broken links may not be listed.
              </Alert>
            {{/if}}
            {{#each plan.warnings.brokenLinks as |link|}}
              <Alert @tone='warning' data-test-restore-broken-link>
                <span class='wrap'>{{link.from}}</span>
                will link to
                <span class='wrap'>{{link.to}}</span>, which won't exist.
              </Alert>
            {{/each}}
            {{#each plan.warnings.notRestorable as |entry|}}
              <Alert @tone='warning' data-test-restore-not-restorable>
                <span class='wrap'>{{entry.path}}</span>
                can't be restored and stays as it is:
                {{this.notRestorableLabel entry.reason}}.
              </Alert>
            {{/each}}
            {{#if plan.plan.length}}
              <ul class='plan' data-test-restore-plan>
                {{#each plan.plan as |change|}}
                  <li data-test-restore-plan-change={{change.path}}>
                    <span class='action'>{{this.actionLabel
                        change.action
                      }}</span>
                    <span class='path'>{{change.path}}</span>
                    {{#if change.diff}}
                      <DiffBlock
                        @lines={{this.diffLines change.diff}}
                        @filename={{change.path}}
                        @maxLines={{12}}
                        @lineNumbers={{true}}
                      />
                    {{else if change.diffOmitted}}
                      <p class='omitted' data-test-restore-diff-omitted>
                        {{this.omittedLabel change.diffOmitted}}
                      </p>
                    {{/if}}
                  </li>
                {{/each}}
              </ul>
            {{else}}
              <p data-test-restore-nothing>
                This already matches that version, so restoring changes nothing.
              </p>
            {{/if}}
          {{/let}}
        {{/if}}
      </:default>
      <:footer as |confirm cancel|>
        {{! Cancel first, as in the default footer, so it takes focus. It can't
            close the dialog while the revert runs: the revert would still
            land, with nothing left to report it. }}
        <Button
          @tone='neutral'
          @appearance='outlined'
          @disabled={{this.restore.isRunning}}
          data-test-pretui-alertdialog-cancel
          {{on 'click' cancel}}
        >{{if this.canConfirm 'Cancel' 'Close'}}</Button>
        {{#if this.canConfirm}}
          <Button
            @tone='primary'
            @appearance='accent'
            @busy={{this.busy}}
            data-test-pretui-alertdialog-confirm
            {{on 'click' confirm}}
          >Restore</Button>
        {{/if}}
      </:footer>
    </AlertDialog>
    <style scoped>
      .intro {
        margin: 0 0 var(--boxel-sp-xs);
      }
      .plan {
        list-style: none;
        margin: var(--boxel-sp-xs) 0 0;
        padding: 0;
        display: flex;
        flex-direction: column;
        gap: var(--boxel-sp-sm);
      }
      .action {
        font-weight: 600;
        margin-inline-end: var(--boxel-sp-xxs);
      }
      .path {
        font-family: var(--boxel-monospace-font-family);
        font-size: var(--boxel-font-size-sm);
        overflow-wrap: break-word;
      }
      .plan > li {
        min-width: 0;
      }
      .wrap {
        overflow-wrap: break-word;
      }
      .omitted {
        margin: var(--boxel-sp-4xs) 0 0;
        color: var(--muted-foreground);
        font-size: var(--boxel-font-size-xs);
      }
    </style>
  </template>
}
