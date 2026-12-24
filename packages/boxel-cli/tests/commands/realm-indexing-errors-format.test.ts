import { describe, it, expect } from 'vitest';

import {
  formatEntry,
  parseWaitSeconds,
  writeOutcomeSummary,
  shortTransientRetriesExhausted,
  type TransientRenderRetriesExhaustedEntry,
} from '../../src/commands/realm/indexing-errors.js';

// A row whose transient render failures used up their retries keeps its last
// good content, so it reads as healthy; `boxel realm indexing-errors` is where
// it shows. These hold its one-line summary to saying so, rather than falling
// through to another finding's formatter.

function exhausted(
  attributes: Partial<TransientRenderRetriesExhaustedEntry['attributes']> = {},
): TransientRenderRetriesExhaustedEntry {
  return {
    type: 'transient-render-retries-exhausted',
    id: 'instance::https://example.test/example-realm/Note/1.json',
    attributes: {
      url: 'https://example.test/example-realm/Note/1.json',
      entryType: 'instance',
      channel: 'html',
      failedRenders: 4,
      transientRenderError: {
        status: 504,
        title: 'Render timeout',
        message: 'Render timed-out after 60000 ms',
      },
      ...attributes,
    },
  };
}

describe('realm indexing-errors: transient-render-retries-exhausted', () => {
  it('says the render kept failing transiently, how often, and why', () => {
    expect(formatEntry(exhausted())).toBe(
      '[instance] https://example.test/example-realm/Note/1.json  stale: html render kept failing transiently (4 failed renders): Render timeout',
    );
  });

  it('names the index channel, and reads a missing count or error', () => {
    expect(
      shortTransientRetriesExhausted(
        exhausted({
          channel: 'index',
          failedRenders: null,
          transientRenderError: null,
        }),
      ),
    ).toBe(
      'stale: index render kept failing transiently (failed renders): <no error document>',
    );
  });

  it('never reads as a broken-link finding', () => {
    expect(formatEntry(exhausted())).not.toContain('broken links');
  });
});

describe('realm indexing-errors: a report on one write', () => {
  it('says how the write indexed, and what to do next', () => {
    expect(
      writeOutcomeSummary(
        {
          touchedBy: 'w1',
          outcome: 'clean',
          indexedURLs: ['https://example.test/a.gts', 'https://example.test/b'],
        },
        0,
      ),
    ).toBe(
      'Write w1 indexed cleanly (2 files indexed, its dependents included).',
    );
    expect(writeOutcomeSummary({ touchedBy: 'w1', outcome: 'errors' }, 1)).toBe(
      '1 indexing finding for write w1:',
    );
    expect(
      writeOutcomeSummary(
        { touchedBy: 'w1', outcome: 'errors', complete: false },
        3,
      ),
    ).toBe(
      '3 indexing findings for write w1, in the part of its indexing this report followed:',
    );
    expect(
      writeOutcomeSummary({ touchedBy: 'w1', outcome: 'pending' }, 0),
    ).toBe(
      'Write w1 is still indexing. Run the command again, or wait longer with --wait <seconds>.',
    );
    expect(
      writeOutcomeSummary(
        { touchedBy: 'w1', outcome: 'index-failed', failure: 'worker died' },
        0,
      ),
    ).toBe('Indexing write w1 failed: worker died');
    expect(
      writeOutcomeSummary({ touchedBy: 'w1', outcome: 'no-index-pass' }, 0),
    ).toContain('No index job in this realm carries client request id w1');
    expect(
      writeOutcomeSummary({ touchedBy: 'w1', outcome: 'incomplete' }, 0),
    ).toContain('Run the command without --touched-by');
  });

  it('takes --wait in seconds, from 0 to 50, and only with --touched-by', () => {
    expect(parseWaitSeconds('0', 'w1')).toBe(0);
    expect(parseWaitSeconds('2.5', 'w1')).toBe(2500);
    expect(parseWaitSeconds('.5', 'w1')).toBe(500);
    expect(parseWaitSeconds('50', 'w1')).toBe(50_000);
    expect(parseWaitSeconds('50.5', 'w1')).toMatch(/from 0 to 50/);
    expect(parseWaitSeconds('-1', 'w1')).toMatch(/from 0 to 50/);
    expect(parseWaitSeconds('soon', 'w1')).toMatch(/from 0 to 50/);
    expect(parseWaitSeconds('', 'w1')).toMatch(/from 0 to 50/);
    expect(parseWaitSeconds('5', undefined)).toBe(
      '--wait is only taken with --touched-by',
    );
  });
});
