import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  PUBLISHED_COPY_EDITED,
  PublishedCopyEditedError,
} from '@cardstack/runtime-common/realm-operations';
import {
  confirmOverwriteEditsFor,
  publishRealm,
  type PublishOptions,
} from '../../src/commands/realm/publish.ts';
import type { ProfileManager } from '../../src/lib/profile-manager.ts';

// A realm server whose published copy was edited after its last publish: it
// refuses a publish that asks `refuseIfEdited`, and takes any other.

const SOURCE = 'http://localhost:4201/source/';
const PUBLISHED = 'http://published.localhost:4201/';

let calls: { path: string; body: Record<string, unknown> }[] = [];
// The status the server refuses every publish with, before it looks for edits.
let refusal: number | undefined;

const profileManager = {
  getActiveProfile: () => ({
    name: 'test',
    profile: { realmServerUrl: 'http://localhost:4201/' },
  }),
  authedRealmServerFetch: async (url: string, init?: RequestInit) => {
    let body = JSON.parse(String(init?.body));
    calls.push({ path: new URL(url).pathname, body });
    if (refusal) {
      return new Response('{"errors":[]}', { status: refusal });
    }
    if (body.refuseIfEdited) {
      return new Response(
        JSON.stringify({
          errors: [{ status: 409, code: PUBLISHED_COPY_EDITED }],
        }),
        { status: 409 },
      );
    }
    return new Response(
      JSON.stringify({
        data: {
          type: 'published_realm',
          id: 'pub-id',
          attributes: {
            sourceRealmURL: SOURCE,
            publishedRealmURL: PUBLISHED,
            lastPublishedAt: '1700000000000',
            status: 'pending',
          },
        },
      }),
      { status: 202 },
    );
  },
} as unknown as ProfileManager;

function publish(options: PublishOptions) {
  return publishRealm(SOURCE, PUBLISHED, {
    profileManager,
    force: true,
    waitForReady: false,
    ...options,
  });
}

describe('publishing over an edited copy', () => {
  beforeEach(() => {
    calls = [];
    refusal = undefined;
  });

  it('is refused without a confirmation, and never unpublishes the copy', async () => {
    await expect(publish({})).rejects.toThrow(PublishedCopyEditedError);
    expect(calls.map(({ path }) => path)).toEqual(['/_publish-realm']);
  });

  it('never unpublishes the copy when the server refuses the request itself', async () => {
    for (refusal of [400, 422]) {
      calls = [];
      await expect(publish({})).rejects.toThrow();
      expect(calls.map(({ path }) => path)).toEqual(['/_publish-realm']);
    }
  });

  it('is refused when the confirmation declines', async () => {
    await expect(
      publish({ confirmOverwriteEdits: async () => false }),
    ).rejects.toThrow(/was edited after it was last published/);
    expect(calls).toHaveLength(1);
  });

  it('replaces the edits once confirmed', async () => {
    let result = await publish({ confirmOverwriteEdits: async () => true });
    expect(result.publishedRealmURL).toBe(PUBLISHED);
    expect(calls.map(({ body }) => body.refuseIfEdited)).toEqual([
      true,
      undefined,
    ]);
  });

  it('replaces the edits without asking with overwriteEdits', async () => {
    let confirmOverwriteEdits = vi.fn(async () => false);
    await publish({ overwriteEdits: true, confirmOverwriteEdits });
    expect(confirmOverwriteEdits).not.toHaveBeenCalled();
    expect(calls.map(({ body }) => body.refuseIfEdited)).toEqual([undefined]);
  });
});

describe('confirmOverwriteEditsFor', () => {
  let error = new PublishedCopyEditedError(PUBLISHED);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('asks a terminal, and takes only a yes', async () => {
    for (let [answer, expected] of [
      ['y', true],
      ['Yes', true],
      ['', false],
      ['n', false],
    ] as const) {
      let printed: string[] = [];
      let confirmed = await confirmOverwriteEditsFor({
        isTTY: true,
        ask: async () => answer,
        print: (line) => printed.push(line),
      })(error);
      expect(confirmed).toBe(expected);
      expect(printed.join('\n')).toContain(PUBLISHED);
    }
  });

  it('declines without a terminal, and names the flag', async () => {
    let printed: string[] = [];
    let ask = vi.fn(async () => 'y');
    let confirmed = await confirmOverwriteEditsFor({
      isTTY: false,
      ask,
      print: (line) => printed.push(line),
    })(error);
    expect(confirmed).toBe(false);
    expect(ask).not.toHaveBeenCalled();
    expect(printed.join('\n')).toContain('--overwrite-edits');
  });
});
