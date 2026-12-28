import type { Page } from '@playwright/test';
import type { PoolClient } from 'pg';
import { expect, test } from './fixtures.ts';
import {
  createRealm,
  createSubscribedUserAndLogin,
  getMatrixTestContext,
  getRoomId,
  getRoomEvents,
  openAiAssistant,
  postNewCard,
} from '../helpers/index.ts';
import { getRoomStateEventType, putEvent } from '../support/synapse/index.ts';
import {
  APP_BOXEL_MESSAGE_MSGTYPE,
  APP_BOXEL_TOOL_REQUESTS_KEY,
  APP_BOXEL_TOOL_RESULT_EVENT_TYPE,
} from '../support/matrix-constants.ts';
import { appURL, BasicSQLExecutor } from '../support/isolated-realm-server.ts';
import { SupportedMimeType } from '@cardstack/runtime-common/supported-mime-type';

// Recording end to end: writes the host makes, through the
// isolated stack's realm server, recorded by the stack's own realm-historian
// and read back through the realm's `readHistory` operation. The stack turns
// recording on for every realm a spec creates.

const serverIndexUrl = new URL(appURL).origin;
// The quiet period is 2 s and the maximum age 30 s, so a revision is normally
// there within a few seconds; the rest is headroom for a loaded CI runner.
const RECORDED_TIMEOUT_MS = 90_000;

interface PendingWrite {
  seq: number;
  author: string;
  channel: string;
  correlationId?: string;
  occurredAt: string;
  paths: string[];
}

interface Revision {
  id: string;
  author: string;
  timestamp: string;
  message: string;
  trailers: Record<string, string[]>;
  changes: { path: string; status: string }[];
}

interface HistoryAnswer {
  recordedThrough: number;
  pending: PendingWrite[];
  revisions: Revision[];
}

function uniqueRealmName(prefix: string) {
  return `${prefix}-${Math.random().toString(36).slice(2, 10)}`;
}

function matrixUserId(username: string) {
  return `@${username}:localhost`;
}

function cardDoc(name: string) {
  return {
    data: {
      attributes: { cardInfo: { name } },
      meta: {
        adoptsFrom: { module: '@cardstack/base/card-api', name: 'CardDef' },
      },
    },
  };
}

// `readHistory` of `href` (a card, a file, or the realm), as the signed-in
// user, through the realm's `/_operations` route.
async function readHistory(
  page: Page,
  realmURL: string,
  href: string,
): Promise<HistoryAnswer> {
  return await page.evaluate(
    async ({ realmURL, href, mimeType }) => {
      let token = JSON.parse(localStorage['boxel-session'])[realmURL];
      let response = await fetch(`${realmURL}_operations`, {
        method: 'POST',
        headers: {
          accept: mimeType,
          'content-type': mimeType,
          authorization: token,
        },
        body: JSON.stringify({
          'boxel:operations': [
            {
              op: 'invoke',
              'boxel:name': 'readHistory',
              href,
              data: { includeDiffs: false },
            },
          ],
        }),
      });
      if (!response.ok) {
        throw new Error(
          `readHistory of ${href} answered ${response.status}: ${await response.text()}`,
        );
      }
      return (await response.json())['atomic:results'][0];
    },
    { realmURL, href, mimeType: SupportedMimeType.BoxelOperations },
  );
}

// Holds realm-historian's visibility horizon below every
// write that follows: an open transaction with a transaction id keeps
// `pg_snapshot_xmin` from passing it, so realm-historian reads none of the
// later events until it ends. That makes a write's pending state observable
// for as long as a spec needs, whatever the save's own latency.
//
// The horizon covers the whole Postgres server, so a hold stops recording for
// every realm, not only the spec's own. The specs in this file run one at a
// time, though each still runs whether the other passed, so that one spec's
// hold never eats into another's wait for a revision.
async function holdRecording(): Promise<{ release(): Promise<void> }> {
  let sql = new BasicSQLExecutor(getMatrixTestContext().realmServerDb);
  let client: PoolClient = await sql.pool.connect();
  // A pool's idle listener doesn't cover a checked-out client, so without
  // this a connection that dies during the hold is an uncaught exception,
  // pinned on whichever test is running.
  let onError = (error: Error) =>
    console.warn(`error on the connection holding recording: ${error}`);
  client.on('error', onError);
  let close = async () => {
    client.removeListener('error', onError);
    client.release();
    await sql.pool.end();
  };
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_current_xact_id()');
  } catch (error) {
    await close();
    throw error;
  }
  let released = false;
  return {
    async release() {
      if (released) {
        return;
      }
      released = true;
      try {
        await client.query('ROLLBACK');
      } finally {
        await close();
      }
    },
  };
}

test.describe('Realm revision history: recording (R1a)', () => {
  // See holdRecording.
  test.describe.configure({ mode: 'default' });

  test('a host save is pending, then a revision authored by the user', async ({
    page,
  }) => {
    test.setTimeout(240_000);
    let { username } = await createSubscribedUserAndLogin(
      page,
      'history-save',
      serverIndexUrl,
    );
    let user = matrixUserId(username);
    let realmName = uniqueRealmName('history-save');
    await createRealm(page, realmName);
    let realmURL = new URL(`${username}/${realmName}/`, serverIndexUrl).href;
    let cardId = await postNewCard(page, realmURL, cardDoc('Before'));

    await page.goto(
      `${realmURL}?operatorModeState=${encodeURIComponent(
        JSON.stringify({
          stacks: [],
          codePath: cardId,
          fileView: 'browser',
          submode: 'code',
        }),
      )}`,
    );
    await page.locator('[data-test-format-chooser="edit"]').click();
    let nameInput = page.locator('[data-test-field="cardInfo-name"] input');
    await expect(nameInput).toHaveValue('Before');

    let hold = await holdRecording();
    try {
      let save = page.waitForResponse(
        (response) =>
          response.request().method() === 'PATCH' &&
          response.url().startsWith(cardId) &&
          (response.request().postData() ?? '').includes('After'),
        { timeout: 60_000 },
      );
      await nameInput.fill('After');
      expect((await save).ok(), 'the save succeeded').toBe(true);

      let saved = await readHistory(page, realmURL, cardId);
      let pending = saved.pending.filter((write) => write.channel === 'host');
      expect(
        pending.length,
        `the save is pending: ${JSON.stringify(saved.pending)}`,
      ).toBeGreaterThan(0);
      for (let write of pending) {
        expect(write.author).toBe(user);
        expect(Number.isNaN(Date.parse(write.occurredAt))).toBe(false);
      }
      expect(
        saved.revisions.some(
          (revision) => revision.trailers['Boxel-Channel']?.[0] === 'host',
        ),
        'nothing the host saved is recorded while the horizon is held',
      ).toBe(false);
    } finally {
      await hold.release();
    }

    let recorded: HistoryAnswer | undefined;
    await expect
      .poll(
        async () => {
          recorded = await readHistory(page, realmURL, cardId);
          return {
            pending: recorded.pending.length,
            latestChannel: recorded.revisions[0]?.trailers['Boxel-Channel'],
          };
        },
        {
          timeout: RECORDED_TIMEOUT_MS,
          message: 'the save is recorded and no longer pending',
        },
      )
      .toEqual({ pending: 0, latestChannel: ['host'] });
    let [revision] = recorded!.revisions;
    expect(revision.author).toBe(user);
    expect(revision.message.split('\n')[0]).toMatch(/^Update .*\.json/);
  });

  test('writes applied for the AI assistant keep the human as author, one revision per tool call', async ({
    page,
  }) => {
    test.setTimeout(240_000);
    let { username, password, credentials } =
      await createSubscribedUserAndLogin(page, 'history-ai', serverIndexUrl);
    let user = matrixUserId(username);
    let realmName = uniqueRealmName('history-ai');
    await createRealm(page, realmName);
    let realmURL = new URL(`${username}/${realmName}/`, serverIndexUrl).href;
    // Two cards, so neither tool call's write can supersede the other's.
    let firstCard = await postNewCard(page, realmURL, cardDoc('First'));
    let secondCard = await postNewCard(page, realmURL, cardDoc('Second'));

    await page.goto(realmURL);
    await openAiAssistant(page);
    let roomId = await getRoomId(page);
    let activeLLM = await getRoomStateEventType(
      credentials.accessToken,
      roomId,
      'app.boxel.active-llm',
    );
    // A new room starts with its model in its state, and the host sends it
    // as the write's agent.
    let agent: string = activeLLM?.model;
    expect(agent, 'the room names its model').toBeTruthy();

    let suffix = Math.random().toString(36).slice(2, 10);
    let toolCalls = [
      { id: `history-call-1-${suffix}`, cardId: firstCard, name: 'First, AI' },
      {
        id: `history-call-2-${suffix}`,
        cardId: secondCard,
        name: 'Second, AI',
      },
    ];
    // One assistant turn that asks for both tool calls.
    await putEvent(credentials.accessToken, roomId, 'm.room.message', suffix, {
      msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
      format: 'org.matrix.custom.html',
      body: 'Renaming both cards',
      isStreamingFinished: true,
      [APP_BOXEL_TOOL_REQUESTS_KEY]: toolCalls.map(({ id, cardId, name }) => ({
        id,
        name: 'patchCardInstance',
        arguments: {
          description: `Rename ${cardId}`,
          attributes: {
            cardId,
            patch: { attributes: { cardInfo: { name } } },
          },
        },
      })),
    });

    // Both calls are applied before either result is awaited, so their writes
    // land well inside one quiet period. Only the change of tool call can then
    // split them into two revisions.
    for (let { id } of toolCalls) {
      let toolCall = page.locator(`[data-test-tool-call-id="${id}"]`);
      await toolCall.waitFor();
      await toolCall
        .locator('[data-test-pretui-tool-gate-action="apply"]')
        .click();
    }
    await expect(async () => {
      let events = await getRoomEvents(username, password, roomId);
      for (let { id } of toolCalls) {
        expect(
          events.find(
            (event: any) =>
              event.type === APP_BOXEL_TOOL_RESULT_EVENT_TYPE &&
              event.content?.commandRequestId === id,
          ),
          `the tool call ${id} reported its result`,
        ).toBeDefined();
      }
    }).toPass({ timeout: 60_000 });

    let aiRevisions: Revision[] = [];
    await expect
      .poll(
        async () => {
          let answer = await readHistory(page, realmURL, realmURL);
          aiRevisions = answer.revisions.filter(
            (revision) =>
              revision.trailers['Boxel-Channel']?.[0] === 'ai-assistant',
          );
          return aiRevisions
            .map((revision) => revision.trailers['Boxel-Correlation-Ids'])
            .flat()
            .sort();
        },
        {
          timeout: RECORDED_TIMEOUT_MS,
          message: 'each tool call is recorded as a revision of its own',
        },
      )
      .toEqual(toolCalls.map(({ id }) => id).sort());

    expect(aiRevisions).toHaveLength(2);
    for (let revision of aiRevisions) {
      expect(revision.author, 'the human stays the author').toBe(user);
      expect(revision.trailers['Boxel-Room']).toEqual([roomId]);
      expect(revision.trailers['Boxel-Agent']).toEqual([agent]);
    }
    // Each tool call's revision changes only its own card. The two calls run
    // at once, so their writes may land in either order.
    for (let { id, cardId } of toolCalls) {
      let revision = aiRevisions.find(
        (revision) => revision.trailers['Boxel-Correlation-Ids']?.[0] === id,
      );
      expect(revision?.changes.map((change) => change.path)).toEqual([
        `${cardId.slice(realmURL.length)}.json`,
      ]);
    }
  });
});
