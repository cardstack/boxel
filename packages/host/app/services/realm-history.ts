import Service, { service } from '@ember/service';
import { tracked } from '@glimmer/tracking';

import { v4 as uuidv4 } from 'uuid';

import type {
  PendingWrite,
  RealmResourceIdentifier,
  RevisionSummary,
} from '@cardstack/runtime-common';

import type OperationsService from './operations';

// ============================================================================
// The host's client for a realm's history: the four history operations
// (`readHistory`, `readAtRevision`, `dryRunRevert`, `revertHistory`), sent to
// the realm through `OperationsService.send`.
//
// Each reads or reverts a path in the realm: a file, a directory ending in
// `/`, or the realm's root. A card's id names its `.json`, which the realm
// settles itself, so a caller may pass either.
//
// All four need the realm's write permission (or a grant), so even the reads
// travel as a POST: the realm refuses a history read in a QUERY batch, which
// is authorized only to read.
// ============================================================================

// How far recording has got, which every answer carries beside its result.
export interface RecordingProgress {
  recordedThrough: number;
  // The writes under the path not yet recorded, oldest first.
  pending: PendingWrite[];
  pendingTruncated?: true;
  // Display names by Matrix user id, for the authors the answer names.
  authors: Record<string, string>;
}

export type HistoryPage =
  | (RecordingProgress & {
      kind: 'history';
      path: string;
      revisions: RevisionSummary[];
      hasMore: boolean;
      // Where the next page continues when this one is short.
      nextBefore?: string;
      diffsTruncated?: true;
    })
  | { kind: 'revision-not-found' | 'history-unavailable' };

export type FileAtRevision =
  | (RecordingProgress & {
      kind: 'file';
      content: string;
      binary: boolean;
      size: number;
    })
  | (RecordingProgress & {
      kind: 'directory';
      entries: { name: string; kind: 'file' | 'directory' }[];
    })
  | (RecordingProgress & {
      kind: 'too-large' | 'content-not-kept';
      size: number;
    })
  | {
      kind:
        | 'revision-not-found'
        | 'path-not-found-at-revision'
        | 'path-deleted-at-revision'
        | 'history-unavailable';
    };

export interface PlannedRevertChange {
  path: string;
  action: 'create' | 'write' | 'delete';
  diff?: string;
  diffOmitted?: 'binary' | 'too-large' | 'budget';
}

export interface NotRestorable {
  path: string;
  size: number;
  reason: 'content-not-kept' | 'too-large' | 'reserved';
}

export type RevertPlan =
  | (RecordingProgress & {
      kind: 'revert-plan';
      path: string;
      revision: string;
      plan: PlannedRevertChange[];
      diffsTruncated?: true;
      warnings: {
        notRestorable: NotRestorable[];
        brokenLinks: { from: string; to: string }[];
        // The link analysis read an index that may be behind the files.
        incomplete?: true;
      };
      previewToken: string;
    })
  | { kind: 'revision-not-found' | 'history-unavailable' };

export type RevertOutcome =
  | {
      kind: 'reverted';
      path: string;
      revision: string;
      forced?: true;
      changes: { path: string; action: PlannedRevertChange['action'] }[];
      notRestorable: NotRestorable[];
    }
  | { kind: 'revision-not-found' | 'history-unavailable' };

export interface ReadHistoryOptions {
  limit?: number;
  before?: string;
  includeDiffs?: boolean;
  status?: 'A' | 'M' | 'D';
  correlationId?: string;
}

export default class RealmHistoryService extends Service {
  @service declare private operations: OperationsService;

  @tracked private revertsInFlight = 0;

  // A revert lands whether or not anything is left to report it, so views
  // that would tear down the one waiting on it hold off while this is true.
  get isReverting(): boolean {
    return this.revertsInFlight > 0;
  }

  async readHistory(
    realmURL: string,
    path: RealmResourceIdentifier,
    opts: ReadHistoryOptions = {},
  ): Promise<HistoryPage> {
    return (await this.invoke(realmURL, 'readHistory', path, {
      ...opts,
    })) as HistoryPage;
  }

  async readAtRevision(
    realmURL: string,
    path: RealmResourceIdentifier,
    revision: string,
  ): Promise<FileAtRevision> {
    return (await this.invoke(realmURL, 'readAtRevision', path, {
      revision,
    })) as FileAtRevision;
  }

  async dryRunRevert(
    realmURL: string,
    path: RealmResourceIdentifier,
    revision: string,
  ): Promise<RevertPlan> {
    return (await this.invoke(realmURL, 'dryRunRevert', path, {
      revision,
    })) as RevertPlan;
  }

  // Applies the plan a dry run previewed. Throws an `OperationsError` with
  // status 409 when anything under the path changed after the preview; the
  // caller previews again.
  async revertHistory(
    realmURL: string,
    path: RealmResourceIdentifier,
    revision: string,
    previewToken: string,
  ): Promise<RevertOutcome> {
    this.revertsInFlight++;
    try {
      return await this.revert(realmURL, path, revision, previewToken);
    } finally {
      this.revertsInFlight--;
    }
  }

  private async revert(
    realmURL: string,
    path: RealmResourceIdentifier,
    revision: string,
    previewToken: string,
  ): Promise<RevertOutcome> {
    return (await this.invoke(
      realmURL,
      'revertHistory',
      path,
      { revision, previewToken },
      // Not an `instance:` id: a revert writes content the realm computed, so
      // the store must reload the cards it touches when the revert's index
      // event comes back, rather than take it for a save of what it holds.
      `history-revert:${uuidv4()}`,
    )) as RevertOutcome;
  }

  private async invoke(
    realmURL: string,
    name: string,
    path: RealmResourceIdentifier,
    data: Record<string, unknown>,
    clientRequestId?: string,
  ): Promise<Record<string, unknown>> {
    let answer = await this.operations.send(
      realmURL,
      'POST',
      {
        'boxel:operations': [
          { op: 'invoke', 'boxel:name': name, href: path, data },
        ],
      },
      clientRequestId ? { clientRequestId } : undefined,
    );
    return answer['atomic:results'][0] as Record<string, unknown>;
  }
}

declare module '@ember/service' {
  interface Registry {
    'realm-history': RealmHistoryService;
  }
}
