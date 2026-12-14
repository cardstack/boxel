import { on } from '@ember/modifier';
import { service } from '@ember/service';
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';

import { Alert } from '@cardstack/pretui/components/alert';
import { Button } from '@cardstack/pretui/components/button';
import { EmptyState } from '@cardstack/pretui/components/empty-state';
import { LoadingState } from '@cardstack/pretui/components/loading-state';
import { dropTask, rawTimeout, restartableTask } from 'ember-concurrency';

import {
  isCardInstance,
  type LooseSingleCardDocument,
  type PendingWrite,
  type RevisionSummary,
} from '@cardstack/runtime-common';

import CardRenderer from '@cardstack/host/components/card-renderer';
import RestoreDialog from '@cardstack/host/components/realm-history/restore-dialog';
import RevisionTimeline from '@cardstack/host/components/realm-history/revision-timeline';

import type RealmService from '@cardstack/host/services/realm';
import type RealmHistoryService from '@cardstack/host/services/realm-history';
import type StoreService from '@cardstack/host/services/store';

import type { CardDef } from '@cardstack/base/card-api';

// How often the panel reads the history again while writes are pending, so a
// write made just before it opened becomes a revision without reopening it.
// Recording normally lands within a few seconds (spec §12.2).
export const PENDING_REFRESH_MS = 2_000;

const PAGE_SIZE = 50;

interface Signature {
  Args: {
    cardId: string;
  };
}

// A card's history: its revisions and the writes not yet recorded, any
// earlier version rendered on demand, and a guarded restore of it.
//
// A version is rendered in this browser, under the viewer's authorization,
// from the JSON history holds and today's card code and linked cards. It is
// never cached, and never the prerendered or indexed HTML (spec §7 U3). The
// instance it renders carries no id, so it is not the live card and nothing
// saves it.
export default class CardHistoryPanel extends Component<Signature> {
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
  @tracked private loadedAt = new Date();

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

  // The first page, read again from the top. While writes are pending it
  // keeps reading until they have all been recorded.
  private load = restartableTask(async () => {
    this.loadError = undefined;
    this.realmURL ??= await this.realm.findRealmURLOf(this.args.cardId);
    if (!this.realmURL) {
      this.loadError = "This card's workspace could not be found.";
      return;
    }
    for (;;) {
      let page;
      try {
        page = await this.realmHistory.readHistory(
          this.realmURL,
          this.args.cardId,
          { limit: PAGE_SIZE, includeDiffs: false },
        );
      } catch (e: unknown) {
        this.loadError = e instanceof Error ? e.message : String(e);
        return;
      }
      this.loadedAt = new Date();
      if (page.kind !== 'history') {
        this.unavailable = true;
        return;
      }
      this.unavailable = false;
      this.revisions = page.revisions;
      this.pending = page.pending;
      this.authors = page.authors;
      this.hasMore = page.hasMore;
      this.nextBefore =
        page.nextBefore ?? page.revisions[page.revisions.length - 1]?.id;
      if (page.pending.length === 0) {
        return;
      }
      // Not the runloop's `timeout`: tests settle on runloop timers, and this
      // one repeats for as long as writes stay pending.
      await rawTimeout(PENDING_REFRESH_MS);
    }
  });

  private loadOlder = dropTask(async () => {
    if (!this.realmURL || !this.nextBefore) {
      return;
    }
    let page = await this.realmHistory.readHistory(
      this.realmURL,
      this.args.cardId,
      { limit: PAGE_SIZE, includeDiffs: false, before: this.nextBefore },
    );
    if (page.kind !== 'history') {
      this.hasMore = false;
      return;
    }
    this.revisions = [...this.revisions, ...page.revisions];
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
    let file = await this.realmHistory.readAtRevision(
      this.realmURL,
      this.args.cardId,
      revision.id,
    );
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
        new URL(this.args.cardId),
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
    this.preview.cancelAll();
    this.selected = undefined;
    this.snapshot = undefined;
    this.previewProblem = undefined;
  };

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
    <div class='card-history-panel' data-test-card-history-panel>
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
          data-test-card-history-preview={{this.selected.id}}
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
              <Button
                @size='s'
                @tone='primary'
                @appearance='accent'
                @disabled={{if this.snapshot false true}}
                data-test-card-history-restore
                {{on 'click' this.openRestore}}
              >Restore this version</Button>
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
            {{! Shown, not used: inert keeps its controls and links from
                acting, so nothing typed or clicked here reaches a card. }}
            <div class='snapshot' data-test-card-history-snapshot>
              <div inert>
                <CardRenderer @card={{this.snapshot}} @format='isolated' />
              </div>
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
          @title='No history yet'
          @message="This workspace hasn't recorded any history for this card."
          @size='s'
          data-test-card-history-unavailable
        />
      {{else if this.load.isRunning}}
        {{#unless this.revisions.length}}
          <LoadingState @label='Loading history' />
        {{/unless}}
      {{/if}}

      {{#if (this.hasEntries)}}
        <RevisionTimeline
          @revisions={{this.revisions}}
          @pending={{this.pending}}
          @authors={{this.authors}}
          @selected={{this.selected.id}}
          @onSelect={{this.selectRevision}}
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
    </style>
  </template>

  private hasEntries = () =>
    this.revisions.length > 0 || this.pending.length > 0;
}
