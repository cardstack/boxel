import { fn } from '@ember/helper';
import { on } from '@ember/modifier';
import Component from '@glimmer/component';
import { cached } from '@glimmer/tracking';

import { Button } from '@cardstack/pretui/components/button';
import { Chip } from '@cardstack/pretui/components/chip';
import {
  Timeline,
  type TimelineEvent,
} from '@cardstack/pretui/components/timeline';
import { eq } from '@cardstack/pretui/helpers';

import {
  SYSTEM_AUTHOR,
  TRAILERS,
  type PendingWrite,
  type RevisionSummary,
  type WriteChannel,
} from '@cardstack/runtime-common';

// ============================================================================
// A path's history as a timeline, newest first: the writes not yet recorded,
// then the recorded revisions. Each names its author, the authenticated user
// the realm recorded, by display name and Matrix id. A write the AI assistant
// or an MCP client applied carries an AI badge beside the author, never in
// place of them: the agent and room it names are advisory, and the author is
// still the person on whose behalf it was applied.
//
// Shared by every history view: a card's, a file's in code mode, and a
// directory's deleted files.
// ============================================================================

interface Signature {
  Args: {
    revisions: RevisionSummary[];
    pending: PendingWrite[];
    // Display names by Matrix user id.
    authors: Record<string, string>;
    // The revision shown, if any.
    selected?: string;
    onSelect?: (revision: RevisionSummary) => void;
    now?: Date;
    label?: string;
  };
  Element: HTMLElement;
}

interface Entry {
  event: TimelineEvent;
  author: string;
  channel?: string;
  pending?: PendingWrite;
  revision?: RevisionSummary;
  ai?: { label: string; agent?: string; room?: string };
  contentNotKept: boolean;
  // The authors of superseded writes this revision's diff also holds.
  includesSupersededBy: string[];
}

const AI_CHANNELS: readonly string[] = ['ai-assistant', 'mcp'];

const CHANNEL_LABELS: Record<WriteChannel, string> = {
  host: 'in the app',
  'ai-assistant': 'by the AI assistant',
  mcp: 'through an MCP client',
  'boxel-cli': 'with boxel-cli',
  operations: 'by an operation',
  api: 'through the API',
  system: 'by the system',
  deploy: 'by a deploy',
};

function trailer(revision: RevisionSummary, name: string): string[] {
  return revision.trailers[name] ?? [];
}

export function isContentNotKept(revision: RevisionSummary): boolean {
  return (
    revision.changes.length === 0 &&
    (trailer(revision, TRAILERS.superseded).length > 0 ||
      revision.message.endsWith('(content not kept)'))
  );
}

export default class RevisionTimeline extends Component<Signature> {
  @cached
  get entries(): Entry[] {
    let byId = new Map(this.args.revisions.map((r) => [r.id, r]));
    // The journal lists pending writes oldest first; the timeline is newest
    // first.
    let pending = [...this.args.pending].reverse().map(
      (write): Entry => ({
        event: {
          id: `pending-${write.seq}`,
          title: 'Not yet recorded',
          at: write.occurredAt,
          status: 'Pending',
          statusTone: 'neutral',
        },
        author: write.author,
        channel: write.channel,
        pending: write,
        ...(AI_CHANNELS.includes(write.channel)
          ? { ai: { label: aiLabel(write.channel) } }
          : {}),
        contentNotKept: false,
        includesSupersededBy: [],
      }),
    );
    let recorded = this.args.revisions.map((revision): Entry => {
      let channel = trailer(revision, TRAILERS.channel)[0];
      let agent = trailer(revision, TRAILERS.agent)[0];
      let room = trailer(revision, TRAILERS.room)[0];
      let includesSupersededBy = [
        ...new Set(
          trailer(revision, TRAILERS.includesSuperseded).map((value) => {
            let supersededRevision = value.slice(0, value.indexOf(' '));
            let author = byId.get(supersededRevision)?.author;
            return author ? this.nameOf(author) : 'another writer';
          }),
        ),
      ];
      return {
        event: {
          id: revision.id,
          title: revision.message,
          at: revision.timestamp,
          token: revision.id.slice(0, 7),
          ...(revision.gap ? { status: 'Gap', statusTone: 'warning' } : {}),
        },
        author: revision.author,
        channel,
        revision,
        ...(channel && AI_CHANNELS.includes(channel)
          ? { ai: { label: aiLabel(channel), agent, room } }
          : {}),
        contentNotKept: isContentNotKept(revision),
        includesSupersededBy,
      };
    });
    return [...pending, ...recorded];
  }

  get events(): TimelineEvent[] {
    return this.entries.map(({ event }) => event);
  }

  @cached
  private get entriesById(): Map<string, Entry> {
    return new Map(this.entries.map((entry) => [entry.event.id, entry]));
  }

  entryFor = (event: TimelineEvent): Entry | undefined =>
    this.entriesById.get(event.id);

  channelLabel = (channel: string | undefined): string | undefined =>
    channel ? CHANNEL_LABELS[channel as WriteChannel] : undefined;

  nameOf = (author: string): string =>
    this.args.authors[author] ?? (author === SYSTEM_AUTHOR ? 'System' : author);

  hasName = (author: string): boolean => author in this.args.authors;

  // The agent and room the client reported for an AI write, shown as text
  // under the author so they read without hovering. Advisory: the client
  // supplies them, and only the author is authenticated.
  aiDetail = (ai: Entry['ai']): string | undefined => {
    if (!ai?.agent && !ai?.room) {
      return undefined;
    }
    return [
      'Reported by the client:',
      ai.agent ? `agent ${this.nameOf(ai.agent)}` : undefined,
      ai.room ? `in room ${ai.room}` : undefined,
    ]
      .filter(Boolean)
      .join(' ');
  };

  viewLabel = (entry: Entry): string =>
    `View this version, from ${new Date(
      entry.revision!.timestamp,
    ).toLocaleString()} (${entry.revision!.id.slice(0, 7)})`;

  <template>
    <Timeline
      @events={{this.events}}
      @now={{@now}}
      @label={{if @label @label 'Revisions'}}
      class='revision-timeline'
      data-test-revision-timeline
      ...attributes
    >
      <:default as |event|>
        {{#let (this.entryFor event) as |entry|}}
          {{#if entry}}
            <div
              class='entry'
              data-test-history-entry={{event.id}}
              data-test-history-pending={{if entry.pending 'true'}}
              data-test-history-gap={{if entry.revision.gap 'true'}}
            >
              <div class='who'>
                <span class='author' data-test-history-author>
                  <span class='author-name'>{{this.nameOf entry.author}}</span>
                  {{#if (this.hasName entry.author)}}
                    <span
                      class='author-id'
                      data-test-history-author-id
                    >{{entry.author}}</span>
                  {{/if}}
                </span>
                {{#if entry.ai}}
                  <Chip
                    @label={{entry.ai.label}}
                    @tone='info'
                    @appearance='soft'
                    data-test-history-ai-badge
                  />
                {{else if (this.channelLabel entry.channel)}}
                  <span class='channel' data-test-history-channel>
                    {{this.channelLabel entry.channel}}
                  </span>
                {{/if}}
              </div>
              {{#let (this.aiDetail entry.ai) as |detail|}}
                {{#if detail}}
                  <p class='note' data-test-history-ai-detail>{{detail}}</p>
                {{/if}}
              {{/let}}
              {{#if entry.revision.gap}}
                <p class='note' data-test-history-gap-note>
                  Changes made while history wasn't being recorded.
                </p>
              {{/if}}
              {{#if entry.contentNotKept}}
                <p class='note' data-test-history-content-not-kept>
                  A newer change replaced this one before it was recorded, so
                  its content wasn't kept.
                </p>
              {{/if}}
              {{#each entry.includesSupersededBy as |name|}}
                <p class='note' data-test-history-includes-superseded>
                  Also includes an earlier change by
                  {{name}}
                  that was replaced before it was recorded.
                </p>
              {{/each}}
              {{#if entry.revision}}
                {{#unless entry.contentNotKept}}
                  {{#if @onSelect}}
                    <Button
                      @size='s'
                      @appearance={{if
                        (eq @selected entry.revision.id)
                        'filled'
                        'outlined'
                      }}
                      aria-pressed={{if
                        (eq @selected entry.revision.id)
                        'true'
                        'false'
                      }}
                      class='view'
                      aria-label={{this.viewLabel entry}}
                      data-history-view={{entry.revision.id}}
                      data-test-history-view={{entry.revision.id}}
                      {{on 'click' (fn @onSelect entry.revision)}}
                    >View this version</Button>
                  {{/if}}
                {{/unless}}
              {{/if}}
            </div>
          {{/if}}
        {{/let}}
      </:default>
    </Timeline>
    <style scoped>
      .entry {
        display: flex;
        flex-direction: column;
        align-items: flex-start;
        gap: var(--boxel-sp-4xs);
      }
      .who {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--boxel-sp-xs);
      }
      .author {
        display: inline-flex;
        flex-wrap: wrap;
        align-items: baseline;
        gap: var(--boxel-sp-4xs);
      }
      .author-name {
        font-weight: 600;
      }
      .author-id,
      .channel {
        color: var(--muted-foreground);
        font-size: var(--boxel-font-size-xs);
      }
      .note {
        margin: 0;
        max-width: 100%;
        overflow-wrap: break-word;
        color: var(--muted-foreground);
        font-size: var(--boxel-font-size-xs);
      }
      .view {
        margin-top: var(--boxel-sp-4xs);
      }
    </style>
  </template>
}

function aiLabel(channel: string): string {
  return channel === 'mcp' ? 'AI · MCP' : 'AI assistant';
}
