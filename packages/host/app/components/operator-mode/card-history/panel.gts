import { on } from '@ember/modifier';
import { service } from '@ember/service';
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';

import { Alert } from '@cardstack/pretui/components/alert';
import { Button } from '@cardstack/pretui/components/button';
import { EmptyState } from '@cardstack/pretui/components/empty-state';
import { LoadingState } from '@cardstack/pretui/components/loading-state';
import { dropTask, rawTimeout, restartableTask } from 'ember-concurrency';
import { modifier } from 'ember-modifier';

import {
  isCardInstance,
  nowDate,
  OperationsError,
  type LooseSingleCardDocument,
  type PendingWrite,
  type RealmResourceIdentifier,
  type RevisionSummary,
} from '@cardstack/runtime-common';

import CardRenderer from '@cardstack/host/components/card-renderer';
import RestoreDialog from '@cardstack/host/components/realm-history/restore-dialog';
import RevisionTimeline from '@cardstack/host/components/realm-history/revision-timeline';

import type NetworkService from '@cardstack/host/services/network';
import type OperatorModeStateService from '@cardstack/host/services/operator-mode-state-service';
import type RealmService from '@cardstack/host/services/realm';
import type RealmHistoryService from '@cardstack/host/services/realm-history';
import type { HistoryPage } from '@cardstack/host/services/realm-history';
import type StoreService from '@cardstack/host/services/store';

import type { CardDef } from '@cardstack/base/card-api';

// How long the panel waits before each read of the history while writes are
// pending, so a write made just before it opened becomes a revision without
// reopening it. Recording normally lands within a few seconds;
// after about two minutes the panel stops and offers to check again.
const PENDING_REFRESH_DELAYS_MS = [
  2_000, 2_000, 4_000, 8_000, 15_000, 30_000, 30_000, 30_000,
];

const PAGE_SIZE = 50;

interface Signature {
  Args: {
    cardId: RealmResourceIdentifier;
  };
}

// A card's history: its revisions and the writes not yet recorded, any
// earlier version rendered on demand, and a guarded restore of it.
//
// A version is rendered in this browser, under the viewer's authorization,
// from the JSON history holds and today's card code and linked cards. It is
// never cached, and never the prerendered or indexed HTML. The
// instance it renders carries no id, so it is not the live card and nothing
// saves it.
export default class CardHistoryPanel extends Component<Signature> {
  @service declare private network: NetworkService;
  @service declare private operatorModeStateService: OperatorModeStateService;
  @service declare private realm: RealmService;
  @service declare private realmHistory: RealmHistoryService;
  @service declare private store: StoreService;

  @tracked private revisions: RevisionSummary[] = [];
  @tracked private pending: PendingWrite[] = [];
  @tracked private authors: Record<string, string> = {};
  @tracked private hasMore = false;
  @tracked private nextBefore: string | undefined;
  @tracked private unavailable = false;
  @tracked private loadError: string | undefined;
  @tracked private loadedAt = nowDate();
  @tracked private pollProblem: string | undefined;
  @tracked private olderError: string | undefined;

  @tracked private selected: RevisionSummary | undefined;
  @tracked private snapshot: CardDef | undefined;
  @tracked private previewProblem: string | undefined;
  @tracked private restoring = false;
  @tracked private restoredMessage: string | undefined;

  private realmURL: string | undefined;

  constructor(owner: unknown, args: Signature['Args']) {
    super(owner as any, args);
    this.load.perform();
  }

  private get cardTitle(): string | undefined {
    let card = this.store.peek(this.args.cardId);
    return isCardInstance(card) ? (card as CardDef).cardTitle : undefined;
  }

  private get canView(): boolean {
    return this.operatorModeStateService.canInvokeHistory(this.args.cardId, [
      'readAtRevision',
    ]);
  }

  private get canRestore(): boolean {
    return this.operatorModeStateService.canInvokeHistory(this.args.cardId, [
      'dryRunRevert',
      'revertHistory',
    ]);
  }

  private readPage(before?: string) {
    return this.realmHistory.readHistory(this.realmURL!, this.args.cardId, {
      limit: PAGE_SIZE,
      includeDiffs: false,
      ...(before ? { before } : {}),
    });
  }

  private showPage(page: HistoryPage & { kind: 'history' }) {
    this.revisions = page.revisions;
    this.hasMore = page.hasMore;
    this.nextBefore =
      page.nextBefore ?? page.revisions[page.revisions.length - 1]?.id;
  }

  // The first page, read again from the top. While writes are pending it
  // reads the newest page again, less and less often, and adds the revisions
  // they became to the top of the list, leaving older pages already loaded
  // where they are.
  private load = restartableTask(async () => {
    // An older page read against the list this replaces would append to the
    // wrong place.
    this.loadOlder.cancelAll();
    this.loadError = undefined;
    this.pollProblem = undefined;
    this.realmURL ??= await this.realm.findRealmURLOf(this.args.cardId);
    if (!this.realmURL) {
      this.loadError = "This card's workspace could not be found.";
      return;
    }
    let page;
    try {
      page = await this.readPage();
    } catch (e: unknown) {
      this.loadError =
        e instanceof OperationsError && (e.status === 403 || e.status === 404)
          ? "You don't have permission to see this card's history."
          : e instanceof Error
            ? e.message
            : String(e);
      return;
    }
    this.loadedAt = nowDate();
    if (page.kind !== 'history') {
      this.unavailable = true;
      return;
    }
    this.unavailable = false;
    this.showPage(page);
    this.pending = page.pending;
    this.authors = page.authors;

    let failures = 0;
    for (let delay of PENDING_REFRESH_DELAYS_MS) {
      if (this.pending.length === 0) {
        return;
      }
      // Not the runloop's `timeout`: tests settle on runloop timers, and this
      // one repeats while writes stay pending.
      await rawTimeout(delay);
      try {
        page = await this.readPage();
      } catch {
        // One failed read is retried at the next interval; a second in a row
        // stops checking.
        if (++failures > 1) {
          this.pollProblem =
            "Couldn't check whether the pending changes have been recorded.";
          return;
        }
        continue;
      }
      failures = 0;
      if (page.kind !== 'history') {
        return;
      }
      this.loadedAt = nowDate();
      let known = new Set(this.revisions.map((r) => r.id));
      let added = page.revisions.filter((r) => !known.has(r.id));
      if (added.length === page.revisions.length && page.hasMore) {
        // More was recorded than one page holds, so the new page doesn't
        // reach the list loaded before: start the list again from it.
        this.loadOlder.cancelAll();
        this.showPage(page);
      } else if (added.length > 0) {
        this.revisions = [...added, ...this.revisions];
      }
      this.pending = page.pending;
      this.authors = { ...this.authors, ...page.authors };
    }
    if (this.pending.length > 0) {
      this.pollProblem =
        'Some changes are taking longer than usual to be recorded.';
    }
  });

  private loadOlder = dropTask(async () => {
    if (!this.realmURL || !this.nextBefore) {
      return;
    }
    this.olderError = undefined;
    let page;
    try {
      page = await this.readPage(this.nextBefore);
    } catch (e: unknown) {
      this.olderError = `Couldn't load older versions: ${
        e instanceof Error ? e.message : String(e)
      }`;
      return;
    }
    if (page.kind !== 'history') {
      this.hasMore = false;
      return;
    }
    let known = new Set(this.revisions.map((r) => r.id));
    this.revisions = [
      ...this.revisions,
      ...page.revisions.filter((r) => !known.has(r.id)),
    ];
    this.authors = { ...this.authors, ...page.authors };
    this.hasMore = page.hasMore;
    this.nextBefore =
      page.nextBefore ?? page.revisions[page.revisions.length - 1]?.id;
  });

  private preview = restartableTask(async (revision: RevisionSummary) => {
    this.selected = revision;
    this.snapshot = undefined;
    this.previewProblem = undefined;
    this.restoredMessage = undefined;
    if (!this.realmURL) {
      return;
    }
    let file;
    try {
      file = await this.realmHistory.readAtRevision(
        this.realmURL,
        this.args.cardId,
        revision.id,
      );
    } catch (e: unknown) {
      this.previewProblem = `This version couldn't be loaded: ${
        e instanceof Error ? e.message : String(e)
      }`;
      return;
    }
    if (file.kind !== 'file' || file.binary) {
      this.previewProblem =
        file.kind === 'path-deleted-at-revision'
          ? 'The card was deleted in this version.'
          : file.kind === 'content-not-kept'
            ? "This version's content wasn't kept."
            : "This version can't be shown.";
      return;
    }
    let doc: LooseSingleCardDocument;
    try {
      doc = JSON.parse(file.content);
    } catch {
      this.previewProblem = 'This version is not a card document.';
      return;
    }
    try {
      this.snapshot = await this.store.createDetached<CardDef>(
        doc,
        this.network.virtualNetwork.toURL(this.args.cardId),
      );
    } catch (e: unknown) {
      this.previewProblem = `This version can't be rendered with today's code: ${
        e instanceof Error ? e.message : String(e)
      }`;
    }
  });

  private selectRevision = (revision: RevisionSummary) => {
    this.preview.perform(revision);
  };

  private closePreview = () => {
    let revisionId = this.selected?.id;
    this.preview.cancelAll();
    this.selected = undefined;
    this.snapshot = undefined;
    this.previewProblem = undefined;
    this.focusViewButton = revisionId;
  };

  // The revision whose View button takes focus once the preview that hid
  // the focused control is gone.
  private focusViewButton: string | undefined;

  private returnFocus = modifier((element: HTMLElement) => {
    // Read first so the modifier runs again when the preview closes.
    let selected = this.selected;
    let id = this.focusViewButton;
    if (selected || !id) {
      return;
    }
    this.focusViewButton = undefined;
    element
      .querySelector<HTMLElement>(`[data-history-view="${CSS.escape(id)}"]`)
      ?.focus();
  });

  // The preview renders above the timeline, possibly off-screen, so it takes
  // focus when it opens.
  private focusOnInsert = modifier((element: HTMLElement) => {
    element.focus();
  });

  // Shown, not used: a click in the earlier version neither follows a link
  // nor reaches the operator-mode overlays, which would open the live card
  // an embedded card's click lands on. Its content stays readable to
  // assistive technology.
  private blockClicks = modifier((element: HTMLElement) => {
    let block = (event: Event) => {
      event.preventDefault();
      event.stopPropagation();
    };
    element.addEventListener('click', block, { capture: true });
    return () => element.removeEventListener('click', block, { capture: true });
  });

  private openRestore = () => {
    this.restoring = true;
  };

  private closeRestore = () => {
    this.restoring = false;
  };

  private onRestored = () => {
    let revision = this.selected;
    this.restoring = false;
    this.closePreview();
    this.restoredMessage = revision
      ? `Restored the version from ${new Date(revision.timestamp).toLocaleString()}.`
      : 'Restored.';
    this.load.perform();
  };

  private get revisionLabel() {
    return this.selected?.id.slice(0, 7);
  }

  <template>
    <div
      class='card-history-panel'
      data-test-card-history-panel
      {{this.returnFocus}}
    >
      {{#if this.cardTitle}}
        <h3 class='subject' data-test-card-history-title>{{this.cardTitle}}</h3>
      {{/if}}

      {{#if this.restoredMessage}}
        <Alert @tone='success' data-test-card-history-restored>
          {{this.restoredMessage}}
        </Alert>
      {{/if}}

      {{#if this.selected}}
        <section
          class='preview'
          aria-label='Earlier version'
          tabindex='-1'
          data-test-card-history-preview={{this.selected.id}}
          {{this.focusOnInsert}}
        >
          <div class='preview-head'>
            <span class='preview-name'>Version {{this.revisionLabel}}</span>
            <div class='preview-actions'>
              <Button
                @size='s'
                @appearance='outlined'
                data-test-card-history-close-preview
                {{on 'click' this.closePreview}}
              >Back to history</Button>
              {{#if this.canRestore}}
                <Button
                  @size='s'
                  @tone='primary'
                  @appearance='accent'
                  @disabled={{if this.snapshot false true}}
                  data-test-card-history-restore
                  {{on 'click' this.openRestore}}
                >Restore this version</Button>
              {{/if}}
            </div>
          </div>
          <p class='preview-label' data-test-card-history-preview-label>
            Historical data shown with today's code and linked cards. It may not
            match what was seen at the time.
          </p>
          {{#if this.preview.isRunning}}
            <LoadingState @label='Loading this version' />
          {{else if this.previewProblem}}
            <Alert @tone='warning' data-test-card-history-preview-problem>
              {{this.previewProblem}}
            </Alert>
          {{else if this.snapshot}}
            <div
              class='snapshot'
              data-test-card-history-snapshot
              {{this.blockClicks}}
            >
              <CardRenderer @card={{this.snapshot}} @format='isolated' />
            </div>
          {{/if}}
        </section>
      {{/if}}

      {{#if this.loadError}}
        <Alert @tone='danger' data-test-card-history-error>
          {{this.loadError}}
        </Alert>
      {{else if this.unavailable}}
        <EmptyState
          @title='History not available'
          @message="This card's workspace doesn't have its history available."
          @size='s'
          data-test-card-history-unavailable
        />
      {{else if this.load.isRunning}}
        {{#unless this.revisions.length}}
          <LoadingState @label='Loading history' />
        {{/unless}}
      {{/if}}

      {{#if this.pollProblem}}
        <Alert @tone='info' data-test-card-history-poll-problem>
          {{this.pollProblem}}
          <Button
            @size='s'
            @appearance='outlined'
            class='check-again'
            data-test-card-history-check-again
            {{on 'click' this.load.perform}}
          >Check again</Button>
        </Alert>
      {{/if}}

      {{#if (this.hasEntries)}}
        <RevisionTimeline
          @revisions={{this.revisions}}
          @pending={{this.pending}}
          @authors={{this.authors}}
          @selected={{this.selected.id}}
          @onSelect={{if this.canView this.selectRevision}}
          @now={{this.loadedAt}}
          @label='Versions of this card'
        />
        {{#if this.hasMore}}
          <Button
            @size='s'
            @appearance='outlined'
            @busy={{this.loadOlder.isRunning}}
            class='older'
            data-test-card-history-load-older
            {{on 'click' this.loadOlder.perform}}
          >Show older versions</Button>
        {{/if}}
        {{#if this.olderError}}
          <Alert @tone='danger' data-test-card-history-older-error>
            {{this.olderError}}
          </Alert>
        {{/if}}
      {{/if}}
    </div>

    {{#if this.restoring}}
      {{#if this.selected}}
        {{#if this.realmURL}}
          <RestoreDialog
            @realmURL={{this.realmURL}}
            @path={{@cardId}}
            @revision={{this.selected.id}}
            @subject={{this.cardTitle}}
            @onRestored={{this.onRestored}}
            @onClose={{this.closeRestore}}
          />
        {{/if}}
      {{/if}}
    {{/if}}

    <style scoped>
      .card-history-panel {
        display: flex;
        flex-direction: column;
        gap: var(--boxel-sp);
      }
      .subject {
        margin: 0;
        font-size: var(--boxel-font-size);
        font-weight: 600;
      }
      .preview {
        outline-offset: 2px;
        display: flex;
        flex-direction: column;
        gap: var(--boxel-sp-xs);
        padding: var(--boxel-sp-sm);
        border: 1px solid var(--border);
        border-radius: var(--boxel-border-radius);
        background-color: var(--muted);
      }
      .preview-head {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: var(--boxel-sp-xs);
      }
      .preview-name {
        font-weight: 600;
      }
      .preview-actions {
        display: flex;
        gap: var(--boxel-sp-xs);
      }
      .preview-label {
        margin: 0;
        color: var(--muted-foreground);
        font-size: var(--boxel-font-size-xs);
      }
      .snapshot {
        max-height: 30rem;
        overflow: auto;
        border-radius: var(--boxel-border-radius);
        background-color: var(--card);
      }
      .older {
        align-self: flex-start;
      }
      .check-again {
        margin-top: var(--boxel-sp-xs);
      }
    </style>
  </template>

  private hasEntries = () =>
    this.revisions.length > 0 || this.pending.length > 0;
}
