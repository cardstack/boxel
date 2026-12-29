import { describe, it, expect } from 'vitest';
import {
  groupPushes,
  type HistoryEntry,
  type RevisionSummary,
} from '../../src/lib/realm-history.ts';

// Revisions newest first, named `<push><n>` for a push's revisions and
// `x<n>` for a lone write; `A1` is push A's newest.
function revision(name: string): RevisionSummary {
  let push = /^[A-Z]/.test(name) ? name[0] : undefined;
  return {
    id: name,
    author: '@writer:localhost',
    timestamp: '2026-12-01T00:00:00.000Z',
    message: name,
    trailers: push ? { 'Boxel-Push-Id': [`push-${push}`] } : {},
    changes: [],
  };
}

// Each entry as its push id and the revisions it holds, with `*` for another
// writer's revision inside it, and its continuation marks.
function describeEntries(entries: HistoryEntry[]): string[] {
  return entries.map((entry) => {
    if (entry.kind === 'revision') {
      return entry.revision.id;
    }
    let held = entry.revisions
      .map(({ revision, inPush }) => `${revision.id}${inPush ? '' : '*'}`)
      .join(',');
    return [
      `${entry.pushId}[${held}]`,
      entry.continued ? 'continued' : '',
      entry.continues ?? '',
    ]
      .filter(Boolean)
      .join(' ');
  });
}

function group(names: string[], hasMore = false): string[] {
  return describeEntries(groupPushes(names.map(revision), { hasMore }));
}

describe('groupPushes', () => {
  it('holds a lone write made during a push inside the push', () => {
    expect(group(['A1', 'x1', 'A2', 'x2'])).toEqual([
      'push-A[A1,x1*,A2]',
      'x2',
    ]);
  });

  it('lists a push with one revision on the page as that revision', () => {
    expect(group(['x1', 'A1', 'x2'])).toEqual(['x1', 'A1', 'x2']);
  });

  it('lists two pushes that ran at once in parts, in order', () => {
    expect(group(['A1', 'B1', 'A2', 'B2'])).toEqual([
      'push-A[A1] below',
      'push-B[B1] below',
      'push-A[A2] continued',
      'push-B[B2] continued',
    ]);
    expect(group(['A1', 'B1', 'B2', 'A2'])).toEqual([
      'push-A[A1] below',
      'push-B[B1,B2]',
      'push-A[A2] continued',
    ]);
  });

  it('marks a push that reaches the end of a page with more after it', () => {
    expect(group(['x1', 'A1', 'A2'], true)).toEqual([
      'x1',
      'push-A[A1,A2] next-page',
    ]);
    expect(group(['x1', 'A1', 'A2'], false)).toEqual(['x1', 'push-A[A1,A2]']);
    expect(group(['A1', 'A2', 'x1'], true)).toEqual(['push-A[A1,A2]', 'x1']);
    expect(group(['x1', 'x2', 'A1'], true)).toEqual([
      'x1',
      'x2',
      'push-A[A1] next-page',
    ]);
    expect(group(['x1', 'x2', 'A1'], false)).toEqual(['x1', 'x2', 'A1']);
  });
});
