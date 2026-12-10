import type { ReadAtRevisionResult } from '../realm-history.ts';
import type { OperationCore } from './dispatch.ts';
import type { GateDecision } from './gate.ts';
import {
  authorNames,
  contentAtRevision,
  historyFailure,
  historyPathOf,
  historyUnavailable,
  HistoryVisibility,
  invalidParam,
  recordedHistoryRead,
  stringParam,
  visiblePending,
} from './read-history.ts';
import type { OperationHistoryResult, OperationRequest } from './types.ts';

// ============================================================================
// The `readAtRevision` executor: a file as it was at a revision, or a
// directory's listing then, deleted files included. See `read-history.ts` for
// what both history reads share, who may make them, and what a caller admitted
// only through a grant never sees.
//
// A file's content is UTF-8 text, or base64 with `binary` set, so the answer
// always fits a JSON batch. A file larger than the reader's response limit
// answers `too-large` with its size, unless `range` asks for part of it; a
// range is always base64, so the parts join back into the file's bytes.
// ============================================================================

export async function readAtRevisionOperation(
  core: OperationCore,
  request: OperationRequest,
  decision: GateDecision | undefined,
): Promise<OperationHistoryResult> {
  let history = core.history;
  if (!history) {
    return historyUnavailable();
  }
  let target = historyPathOf(core, request);
  let revision = stringParam(request, 'revision');
  if (!revision) {
    throw invalidParam(request, '`revision` is required');
  }
  let range = rangeParam(request);
  return await recordedHistoryRead(core, 'readAtRevision', async () => {
    let recording = await history.recording(target.path);
    if (!recording) {
      return historyUnavailable();
    }
    let visibility = new HistoryVisibility(
      core,
      decision,
      contentAtRevision(history, recording.realmId),
    );
    // A path the caller may not see, now or at the revision, is answered as
    // one history never held, whatever it held.
    if (
      target.path !== '' &&
      (await visibility.hidesAt(target.path, [revision]))
    ) {
      return await answer({ kind: 'path-not-found-at-revision' });
    }
    let result: ReadAtRevisionResult;
    try {
      result = await history.reader.readAtRevision(
        recording.realmId,
        revision,
        target.path === '' ? '/' : target.path,
        range,
      );
    } catch (e: unknown) {
      throw historyFailure(request, e);
    }
    // A path named without its trailing slash names a file. Where it was a
    // directory at the revision, it held no file of that name.
    if (result.kind === 'directory' && !target.directory) {
      return await answer({ kind: 'path-not-found-at-revision' });
    }
    if (result.kind === 'directory' && visibility.grantOnly) {
      let entries = [];
      for (let entry of result.entries) {
        let path = `${target.path}${entry.name}${entry.kind === 'directory' ? '/' : ''}`;
        if (!(await visibility.hides(path))) {
          entries.push(entry);
        }
      }
      result = { ...result, entries };
    }
    return await answer(result);

    async function answer(
      result: ReadAtRevisionResult,
    ): Promise<OperationHistoryResult> {
      if (result.kind === 'history-unavailable') {
        return historyUnavailable();
      }
      let pending = await visiblePending(recording!.pending, visibility);
      return {
        history: {
          ...result,
          path: target.path === '' ? '/' : target.path,
          revision,
          recordedThrough: recording!.recordedThrough,
          pending,
          ...(recording!.pendingTruncated ? { pendingTruncated: true } : {}),
          authors: await authorNames(
            history!,
            pending.map(({ author }) => author),
          ),
        },
      };
    }
  });
}

function rangeParam(
  request: OperationRequest,
): { start: number; length: number } | undefined {
  let range = request.params?.range;
  if (range === undefined || range === null) {
    return undefined;
  }
  let { start, length } = (range ?? {}) as Record<string, unknown>;
  if (
    typeof start !== 'number' ||
    typeof length !== 'number' ||
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(length) ||
    start < 0 ||
    length < 1
  ) {
    throw invalidParam(
      request,
      '`range` should be `{ start, length }`, a byte offset of 0 or more and a length of 1 or more',
    );
  }
  return { start, length };
}
