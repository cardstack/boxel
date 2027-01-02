import type { Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { putEvent } from '../support/synapse/index.ts';
import {
  getRoomId,
  openAiAssistant,
  createSubscribedUserAndLogin,
  getRoomEvents,
  showAllCards,
  createRealm,
  postNewCard,
  postCardSource,
} from '../helpers/index.ts';
import { getMatrixTestContext } from '../helpers/index.ts';
import { registerUser, loginUser } from '../support/synapse/index.ts';
import {
  APP_BOXEL_MESSAGE_MSGTYPE,
  APP_BOXEL_TOOL_REQUESTS_KEY,
  APP_BOXEL_TOOL_RESULT_EVENT_TYPE,
  APP_BOXEL_TOOL_RESULT_WITH_OUTPUT_MSGTYPE,
  APP_BOXEL_TOOL_RESULT_REL_TYPE,
} from '../support/matrix-constants.ts';
import { appURL } from '../support/isolated-realm-server.ts';

const serverIndexUrl = new URL(appURL).origin;

function uniqueRealmName(prefix: string) {
  return `${prefix}-${Math.random().toString(36).slice(2, 10)}`;
}

// The functionName the host gives the run-realm-code tool: its name plus a
// hash of its code ref.
const RUN_REALM_CODE_TOOL_NAME = 'run-realm-code_6b92';

// How long a run-realm-code call that writes a .gts module may take to reach
// `applied`. The host lints each .gts/.ts write before saving it, and the lint
// runs in a per-worker thread that exits once it has been idle, so a write
// that lands on a worker whose thread has gone idle loads the lint engines
// first. On a busy CI runner that load plus the lint takes 9-20 s, which can
// spend the default 15 s expect timeout on its own. This budget covers the
// slowest of those more than twice over. It is narrower than the tool's own
// limits (55 s for the run, 100 s for the call), so a save slower than this
// fails here, naming the state the call was stuck in, rather than running on
// to the test timeout.
const GTS_WRITE_APPLY_TIMEOUT_MS = 45_000;

// Attaches a skill that declares run-realm-code without requiring approval.
// The room's default skill (the skills index) may declare the same tool, and
// the host resolves a tool request against the first skill that declares it,
// so `runRealmCode` still approves the call when it waits for a click.
async function attachRunRealmCodeSkill(page: Page, realmURL: string) {
  let skillId = await postNewCard(page, realmURL, {
    data: {
      attributes: {
        cardTitle: 'Run Realm Code',
        instructions: 'Use run-realm-code to edit realm source files.',
        commands: [
          {
            codeRef: {
              module: '@cardstack/boxel-host/tools/run-realm-code',
              name: 'default',
            },
            requiresApproval: false,
          },
        ],
      },
      meta: {
        adoptsFrom: {
          module: 'https://cardstack.com/base/skill',
          name: 'Skill',
        },
      },
    },
  });
  await page
    .locator('[data-test-skill-menu][data-test-pill-menu-button]')
    .click();
  await page
    .locator('[data-test-skill-menu] [data-test-pill-menu-add-button]')
    .click();
  await page.locator(`[data-test-item-button="${skillId}"]`).click();
  await page.locator('[data-test-card-chooser-go-button]').click();
  await expect(
    page.locator(`[data-test-pill-menu-item="${skillId}"]`),
  ).toHaveCount(1);
  await page.locator('[data-test-pill-menu-detail-close]').click();
}

// Sends a run-realm-code tool request as the bot, waits for the host to run
// it, and checks that the tool result attaches each touched file: those
// attachments are what the AI bot runs its correctness check on.
async function runRealmCode({
  page,
  username,
  password,
  botAccessToken,
  roomId,
  agentId,
  realmURL,
  code,
  touchedFiles,
  applyTimeout,
}: {
  page: Page;
  username: string;
  password: string;
  botAccessToken: string;
  roomId: string;
  agentId: string;
  realmURL: string;
  code: string;
  touchedFiles: string[];
  // Overrides the expect timeout for each wait on the apply state.
  applyTimeout?: number;
}) {
  let toolCallId = `run-realm-code-${Date.now()}-${Math.random()
    .toString(36)
    .slice(2, 6)}`;
  await putEvent(botAccessToken, roomId, 'm.room.message', toolCallId, {
    body: '',
    msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
    format: 'org.matrix.custom.html',
    isStreamingFinished: true,
    data: {
      context: {
        agentId,
      },
    },
    [APP_BOXEL_TOOL_REQUESTS_KEY]: [
      {
        id: toolCallId,
        name: RUN_REALM_CODE_TOOL_NAME,
        arguments: {
          description: 'Edit realm source files',
          attributes: {
            code,
            realm: realmURL,
            roomId,
          },
        },
      },
    ],
  });

  let startedAt = Date.now();
  let toolCall = page.locator(`[data-test-tool-call-id="${toolCallId}"]`);
  // the apply state is a hidden marker on the row, so it is waited for as
  // attached, not visible
  let applyState = toolCall.locator('[data-test-tool-call-apply]');
  let gate: string | null = null;
  let followingAtGate: string | null = null;
  try {
    // A call that needs no approval reads `applying` until it has run, so
    // this first wait can span the whole run, not just the gate.
    await expect(applyState).toHaveAttribute(
      'data-test-tool-call-apply',
      /^(ready|applied)$/,
      { timeout: applyTimeout },
    );
    gate = await applyState.getAttribute('data-test-tool-call-apply');
    followingAtGate = await page
      .locator('[data-test-ai-assistant-conversation]')
      .getAttribute('data-following');
    if (gate === 'ready') {
      await toolCall
        .locator('[data-test-pretui-tool-gate-action="apply"]')
        .click();
    }
    await expect(applyState).toHaveAttribute(
      'data-test-tool-call-apply',
      'applied',
      { timeout: applyTimeout },
    );
  } finally {
    // One line per call. When the apply runs long, the worker's
    // `lint-source` lines for the same window show whether its lint thread
    // started cold, and the realm server's `_lint` line shows the request's
    // duration. When a call stays `ready` after the click, `following=false`
    // says the transcript had stopped following its end, so the gate may have
    // been below the fold, where the click has to scroll to it.
    console.log(
      `[run-realm-code] request=${toolCallId} gate=${gate} following=${followingAtGate} elapsedMs=${
        Date.now() - startedAt
      } finalState=${await applyState
        .getAttribute('data-test-tool-call-apply', { timeout: 1_000 })
        .catch(() => 'unknown')}`,
    );
  }

  let toolResultEvent: any;
  await expect(async () => {
    let events = await getRoomEvents(username, password, roomId);
    toolResultEvent = events.find(
      (e: any) =>
        e.type === APP_BOXEL_TOOL_RESULT_EVENT_TYPE &&
        e.content.commandRequestId === toolCallId,
    );
    expect(toolResultEvent).toBeDefined();
  }).toPass();
  expect(toolResultEvent.content['m.relates_to']?.key).toStrictEqual('applied');
  let data =
    typeof toolResultEvent.content.data === 'string'
      ? JSON.parse(toolResultEvent.content.data)
      : toolResultEvent.content.data;
  expect(
    (data.attachedFiles ?? []).map(
      (file: { sourceUrl?: string }) => file.sourceUrl,
    ),
  ).toEqual(touchedFiles);
}

// The script a run-realm-code call runs for one exact-text replacement.
function replaceScript(fileUrl: string, search: string, replacement: string) {
  return `await realm.fs.replace(${JSON.stringify(fileUrl)}, ${JSON.stringify(
    search,
  )}, ${JSON.stringify(replacement)});`;
}

test.describe('Correctness Checks', () => {
  test(`checkCorrectness command executes and returns CorrectnessResultCard`, async ({
    page,
  }) => {
    const { username, password, credentials } =
      await createSubscribedUserAndLogin(
        page,
        'correctness-check',
        serverIndexUrl,
      );
    const realmName = uniqueRealmName('correctness-check');
    await createRealm(page, realmName);
    const realmURL = new URL(`${username}/${realmName}/`, serverIndexUrl).href;

    // Create a card to check correctness on
    const cardId = await postNewCard(page, realmURL, {
      data: {
        attributes: {
          name: 'Billy',
          hasError: false,
        },
        meta: {
          adoptsFrom: {
            module: `${appURL}/boom-pet`,
            name: 'Pet',
          },
        },
      },
    });

    await page.goto(realmURL);
    await openAiAssistant(page);
    let roomId = await getRoomId(page);
    await showAllCards(page);
    let testCard = page.locator(`[data-test-cards-grid-item="${cardId}"]`);
    await testCard.waitFor();
    await testCard.click();
    await expect(
      page.locator(`[data-test-stack-card="${cardId}"]`),
    ).toHaveCount(1);
    await attachRunRealmCodeSkill(page, realmURL);

    // Use the existing agentId from sessionStorage (same source the host uses) so the command auto-applies
    let agentId = await page.evaluate(() => {
      let existing = window.sessionStorage.getItem('agentId');
      if (existing) {
        return existing;
      }
      let generated =
        (window.crypto as Crypto | undefined)?.randomUUID?.() ||
        Math.random().toString(36).slice(2, 10);
      window.sessionStorage.setItem('agentId', generated);
      return generated;
    });

    const commandRequestId = `check-correctness-${Date.now()}`;

    // Ensure bot user exists and is in the room
    const { synapse } = getMatrixTestContext();
    const botPassword = 'bot-password';
    try {
      await registerUser(synapse, 'aibot', botPassword);
    } catch {
      // user may already exist
    }
    let botCredentials = await loginUser('aibot', botPassword);
    await fetch(
      `http://localhost:${synapse.port}/_matrix/client/v3/rooms/${roomId}/join`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${botCredentials.accessToken}` },
      },
    );

    // Simulate a correctness check message from the AI bot (same approach as commands.spec.ts)
    let toolRequests = [
      {
        id: commandRequestId,
        name: 'checkCorrectness',
        arguments: {
          description: `Check correctness of test card`,
          attributes: {
            targetType: 'card',
            targetRef: cardId,
            cardId: cardId,
            roomId: roomId,
          },
        },
      },
    ];

    await putEvent(
      credentials.accessToken,
      roomId,
      'm.room.message',
      commandRequestId,
      {
        body: '',
        msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
        format: 'org.matrix.custom.html',
        isStreamingFinished: true,
        data: {
          context: {
            agentId,
          },
        },
        [APP_BOXEL_TOOL_REQUESTS_KEY]: toolRequests,
      },
    );

    // Wait for the command to render
    let commandContainer = page.locator(
      `[data-test-tool-call-id="${commandRequestId}"]`,
    );
    await commandContainer.waitFor();

    // Wait for the command to auto-apply
    await commandContainer
      .locator('[data-test-tool-call-apply="applied"]')
      .waitFor({ state: 'attached' });

    // Verify the command didn't fail
    await expect(commandContainer).not.toHaveClass(/is-failed/);

    // A check's row names what it checked: the last segment of the target
    await expect(
      commandContainer.locator('[data-test-pretui-tool-row-title]'),
    ).toContainText(`Checked ${cardId.split('/').pop()}`);

    // Verify the command result event was dispatched with correct data
    let toolResultEvent: any;
    await expect(async () => {
      let events = await getRoomEvents(username, password, roomId);
      toolResultEvent = events.find(
        (e: any) => e.type === APP_BOXEL_TOOL_RESULT_EVENT_TYPE,
      );
      expect(toolResultEvent).toBeDefined();
    }).toPass();

    // Verify the command result has the correct structure
    expect(toolResultEvent!.content.msgtype).toStrictEqual(
      APP_BOXEL_TOOL_RESULT_WITH_OUTPUT_MSGTYPE,
    );
    expect(toolResultEvent!.content['m.relates_to']?.rel_type).toStrictEqual(
      APP_BOXEL_TOOL_RESULT_REL_TYPE,
    );
    expect(toolResultEvent!.content['m.relates_to']?.key).toStrictEqual(
      'applied',
    );
    expect(toolResultEvent!.content.commandRequestId).toStrictEqual(
      commandRequestId,
    );

    // Verify the result contains a CorrectnessResultCard FileDef
    let commandResultData =
      typeof toolResultEvent!.content.data === 'string'
        ? JSON.parse(toolResultEvent!.content.data)
        : toolResultEvent!.content.data;
    expect(commandResultData.card).toBeDefined();
    expect(commandResultData.card.contentType).toStrictEqual(
      'application/vnd.card+json',
    );
    expect(commandResultData.card.url).toBeDefined();

    // Fetch the actual CorrectnessResultCard content from the matrix server
    let cardUrl = commandResultData.card.url;
    let cardFileUrl = `${cardId}.json`;

    let response: Response | undefined;
    await expect(async () => {
      response = await fetch(cardUrl, {
        headers: {
          Authorization: `Bearer ${credentials.accessToken}`,
        },
      });
      expect(response.ok).toBe(true);
    }).toPass();

    expect(response).toBeDefined();
    let cardJson = await response!.json();

    // Verify the CorrectnessResultCard structure
    expect(cardJson.data).toBeDefined();
    expect(cardJson.data.attributes).toBeDefined();

    // Verify the CorrectnessResultCard fields
    expect(typeof cardJson.data.attributes.correct).toBe('boolean');
    expect(Array.isArray(cardJson.data.attributes.errors)).toBe(true);
    expect(Array.isArray(cardJson.data.attributes.warnings)).toBe(true);

    // Since we're checking a valid card, correctness should be true with no errors
    expect(cardJson.data.attributes.correct).toBe(true);
    expect(cardJson.data.attributes.errors).toHaveLength(0);

    // --- Break the card with a run-realm-code tool call ---
    await runRealmCode({
      page,
      username,
      password,
      botAccessToken: botCredentials.accessToken,
      roomId,
      agentId,
      realmURL,
      code: replaceScript(cardFileUrl, `"hasError": false`, `"hasError": true`),
      touchedFiles: [cardFileUrl],
    });

    // --- Run correctness check again; this time expect errors ---
    const failingCommandRequestId = `check-correctness-${Date.now()}`;
    let failingCommandRequests = [
      {
        id: failingCommandRequestId,
        name: 'checkCorrectness',
        arguments: {
          description: `Check correctness of broken test card`,
          attributes: {
            targetType: 'card',
            targetRef: cardId,
            cardId: cardId,
            roomId: roomId,
          },
        },
      },
    ];

    await putEvent(
      credentials.accessToken,
      roomId,
      'm.room.message',
      failingCommandRequestId,
      {
        body: '',
        msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
        format: 'org.matrix.custom.html',
        isStreamingFinished: true,
        data: {
          context: {
            agentId,
          },
        },
        [APP_BOXEL_TOOL_REQUESTS_KEY]: failingCommandRequests,
      },
    );

    let failingCommandContainer = page.locator(
      `[data-test-tool-call-id="${failingCommandRequestId}"]`,
    );
    await failingCommandContainer.waitFor();

    await failingCommandContainer
      .locator('[data-test-tool-call-apply="applied-with-error"]')
      .waitFor({ state: 'attached' });

    let failingCommandResultEvent: any;
    await expect(async () => {
      let events = await getRoomEvents(username, password, roomId);
      failingCommandResultEvent = events.find(
        (e: any) =>
          e.type === APP_BOXEL_TOOL_RESULT_EVENT_TYPE &&
          e.content.commandRequestId === failingCommandRequestId,
      );
      expect(failingCommandResultEvent).toBeDefined();
    }).toPass();

    let failingCommandResultData =
      typeof failingCommandResultEvent!.content.data === 'string'
        ? JSON.parse(failingCommandResultEvent!.content.data)
        : failingCommandResultEvent!.content.data;
    expect(failingCommandResultData.card).toBeDefined();
    expect(failingCommandResultData.card.contentType).toStrictEqual(
      'application/vnd.card+json',
    );
    expect(failingCommandResultData.card.url).toBeDefined();

    let failingCardUrl = failingCommandResultData.card.url;
    let failingResponse: Response | undefined;
    await expect(async () => {
      failingResponse = await fetch(failingCardUrl, {
        headers: {
          Authorization: `Bearer ${credentials.accessToken}`,
        },
      });
      expect(failingResponse.ok).toBe(true);
    }).toPass();
    expect(failingResponse).toBeDefined();
    let failingCardJson = await failingResponse!.json();

    expect(failingCardJson.data).toBeDefined();
    expect(failingCardJson.data.attributes).toBeDefined();
    expect(failingCardJson.data.attributes.correct).toBe(false);
    expect(Array.isArray(failingCardJson.data.attributes.errors)).toBe(true);
    expect(failingCardJson.data.attributes.errors.length).toBeGreaterThan(0);
    expect(
      failingCardJson.data.attributes.errors.some((err: string) =>
        err.includes(
          `hasError was set to true because we deliberately want to get this card to a broken state`,
        ),
      ),
    ).toBe(true);

    // The card should be flagged with an instance error when viewed on the stack
    let errorCard = page.locator(`[data-test-stack-card="${cardId}"]`);
    await errorCard.waitFor();

    await expect(
      page
        .locator(`[data-test-stack-card="${cardId}"] [data-test-error-message]`)
        .first(),
    ).toContainText(
      'hasError was set to true because we deliberately want to get this card to a broken state',
    );

    // --- Revert the card with a run-realm-code tool call and verify correctness is restored ---
    await runRealmCode({
      page,
      username,
      password,
      botAccessToken: botCredentials.accessToken,
      roomId,
      agentId,
      realmURL,
      code: replaceScript(cardFileUrl, `"hasError": true`, `"hasError": false`),
      touchedFiles: [cardFileUrl],
    });

    // Run correctness check again
    const finalCommandRequestId = `check-correctness-${Date.now()}`;
    let finalCommandRequests = [
      {
        id: finalCommandRequestId,
        name: 'checkCorrectness',
        arguments: {
          description: `Check correctness after revert`,
          attributes: {
            targetType: 'card',
            targetRef: cardId,
            cardId: cardId,
            roomId: roomId,
          },
        },
      },
    ];

    await putEvent(
      credentials.accessToken,
      roomId,
      'm.room.message',
      finalCommandRequestId,
      {
        body: '',
        msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
        format: 'org.matrix.custom.html',
        isStreamingFinished: true,
        data: {
          context: {
            agentId,
          },
        },
        [APP_BOXEL_TOOL_REQUESTS_KEY]: finalCommandRequests,
      },
    );

    let finalCommandContainer = page.locator(
      `[data-test-tool-call-id="${finalCommandRequestId}"]`,
    );
    await finalCommandContainer.waitFor();
    await finalCommandContainer
      .locator('[data-test-tool-call-apply="applied"]')
      .waitFor({ state: 'attached' });

    let finalCommandResultEvent: any;
    await expect(async () => {
      let events = await getRoomEvents(username, password, roomId);
      finalCommandResultEvent = events.find(
        (e: any) =>
          e.type === APP_BOXEL_TOOL_RESULT_EVENT_TYPE &&
          e.content.commandRequestId === finalCommandRequestId,
      );
      expect(finalCommandResultEvent).toBeDefined();
    }).toPass();

    let finalCommandResultData =
      typeof finalCommandResultEvent!.content.data === 'string'
        ? JSON.parse(finalCommandResultEvent!.content.data)
        : finalCommandResultEvent!.content.data;
    expect(finalCommandResultData.card).toBeDefined();
    expect(finalCommandResultData.card.contentType).toStrictEqual(
      'application/vnd.card+json',
    );
    expect(finalCommandResultData.card.url).toBeDefined();

    let finalCardUrl = finalCommandResultData.card.url;
    let finalResponse: Response | undefined;
    await expect(async () => {
      finalResponse = await fetch(finalCardUrl, {
        headers: {
          Authorization: `Bearer ${credentials.accessToken}`,
        },
      });
      expect(finalResponse.ok).toBe(true);
    }).toPass();
    expect(finalResponse).toBeDefined();
    let finalCardJson = await finalResponse!.json();

    expect(finalCardJson.data).toBeDefined();
    expect(finalCardJson.data.attributes).toBeDefined();
    expect(finalCardJson.data.attributes.correct).toBe(true);
    expect(Array.isArray(finalCardJson.data.attributes.errors)).toBe(true);
    expect(finalCardJson.data.attributes.errors).toHaveLength(0);
  });

  test('one checkCorrectness request checks several cards', async ({
    page,
  }) => {
    const { username, password, credentials } =
      await createSubscribedUserAndLogin(
        page,
        'correctness-batch',
        serverIndexUrl,
      );
    const realmName = uniqueRealmName('correctness-batch');
    await createRealm(page, realmName);
    const realmURL = new URL(`${username}/${realmName}/`, serverIndexUrl).href;
    let cardIds: string[] = [];
    for (let name of ['Billy', 'Molly']) {
      cardIds.push(
        await postNewCard(page, realmURL, {
          data: {
            attributes: { name, hasError: false },
            meta: { adoptsFrom: { module: `${appURL}/boom-pet`, name: 'Pet' } },
          },
        }),
      );
    }

    await page.goto(realmURL);
    await openAiAssistant(page);
    let roomId = await getRoomId(page);
    let agentId = await page.evaluate(() => {
      let existing = window.sessionStorage.getItem('agentId');
      if (existing) {
        return existing;
      }
      let generated = window.crypto.randomUUID();
      window.sessionStorage.setItem('agentId', generated);
      return generated;
    });

    // The request names neither the room nor the reply: the host runs it in
    // the room it arrived in.
    const commandRequestId = `check-correctness-batch-${Date.now()}`;
    await putEvent(
      credentials.accessToken,
      roomId,
      'm.room.message',
      commandRequestId,
      {
        body: '',
        msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
        format: 'org.matrix.custom.html',
        isStreamingFinished: true,
        data: { context: { agentId } },
        [APP_BOXEL_TOOL_REQUESTS_KEY]: [
          {
            id: commandRequestId,
            name: 'checkCorrectness',
            arguments: {
              description: 'Check 2 cards',
              attributes: {
                targets: cardIds.map((ref) => ({ type: 'card', ref })),
              },
            },
          },
        ],
      },
    );

    let commandContainer = page.locator(
      `[data-test-tool-call-id="${commandRequestId}"]`,
    );
    await commandContainer
      .locator('[data-test-tool-call-apply="applied"]')
      .waitFor({ state: 'attached' });
    await expect(commandContainer).not.toHaveClass(/is-failed/);
    await expect(
      commandContainer.locator('[data-test-pretui-tool-row-title]'),
    ).toContainText('Checked 2 cards');

    let toolResultEvent: any;
    await expect(async () => {
      let events = await getRoomEvents(username, password, roomId);
      toolResultEvent = events.find(
        (e: any) =>
          e.type === APP_BOXEL_TOOL_RESULT_EVENT_TYPE &&
          e.content.commandRequestId === commandRequestId,
      );
      expect(toolResultEvent).toBeDefined();
    }).toPass();
    expect(toolResultEvent.content['m.relates_to']?.key).toStrictEqual(
      'applied',
    );
    let resultData =
      typeof toolResultEvent.content.data === 'string'
        ? JSON.parse(toolResultEvent.content.data)
        : toolResultEvent.content.data;
    let response: Response | undefined;
    await expect(async () => {
      response = await fetch(resultData.card.url, {
        headers: { Authorization: `Bearer ${credentials.accessToken}` },
      });
      expect(response.ok).toBe(true);
    }).toPass();
    let attributes = (await response!.json()).data.attributes;
    expect(attributes.correct).toBe(true);
    expect(attributes.checkedCount).toBe(2);
    expect(attributes.passedCount).toBe(2);
    expect(attributes.targetResults).toHaveLength(0);
  });

  test('checkCorrectness surfaces module errors and verifies fix for gts files', async ({
    page,
  }) => {
    // The check can run more than once while the realm reindexes the module.
    test.slow();
    const { username, password, credentials } =
      await createSubscribedUserAndLogin(
        page,
        'correctness-gts',
        serverIndexUrl,
      );
    const realmName = uniqueRealmName('correctness-gts');
    await createRealm(page, realmName);
    const realmURL = new URL(`${username}/${realmName}/`, serverIndexUrl).href;

    const modulePath = 'import-check.gts';
    const moduleUrl = `${realmURL}${modulePath}`;
    const originalModuleSource = `
import { CardDef, field, contains, StringField } from '@cardstack/base/card-api';
import { Component } from '@cardstack/base/card-api';
export class ImportCheck extends CardDef {
  @field title = contains(StringField);
  static isolated = class Isolated extends Component<typeof this> {
    <template>
      Hello <@fields.cardTitle />
    </template>
  };
}
`.trim();
    const originalModuleContent = `${originalModuleSource}\n`;
    const originalImport = `import { CardDef, field, contains, StringField } from '@cardstack/base/card-api';`;
    const brokenImport = originalImport.replace(
      `@cardstack/base/card-api'`,
      `@cardstack/base/card-api-broken'`,
    );

    await postCardSource(page, realmURL, modulePath, originalModuleContent);

    await page.goto(realmURL);
    await openAiAssistant(page);
    let roomId = await getRoomId(page);

    let agentId = await page.evaluate(() => {
      let existing = window.sessionStorage.getItem('agentId');
      if (existing) {
        return existing;
      }
      let generated =
        (window.crypto as Crypto | undefined)?.randomUUID?.() ||
        Math.random().toString(36).slice(2, 10);
      window.sessionStorage.setItem('agentId', generated);
      return generated;
    });

    const { synapse } = getMatrixTestContext();
    const botPassword = 'bot-password';
    try {
      await registerUser(synapse, 'aibot', botPassword);
    } catch {
      // user may already exist
    }
    let botCredentials = await loginUser('aibot', botPassword);
    await fetch(
      `http://localhost:${synapse.port}/_matrix/client/v3/rooms/${roomId}/join`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${botCredentials.accessToken}` },
      },
    );

    let operatorModeState = encodeURIComponent(
      JSON.stringify({
        aiAssistantOpen: true,
        cardPreviewFormat: 'isolated',
        codePath: moduleUrl,
        fileView: 'inspector',
        moduleInspector: 'schema',
        openDirs: {},
        stacks: [[{ format: 'isolated', id: `${realmURL}index` }]],
        submode: 'code',
        trail: [],
      }),
    );
    await page.goto(`${realmURL}?operatorModeState=${operatorModeState}`);
    await expect(page.locator(`[data-test-editor]`)).toContainText(
      'import { CardDef',
    );
    await expect(page.locator(`[data-test-card-url-bar] input`)).toHaveValue(
      moduleUrl,
    );

    await attachRunRealmCodeSkill(page, realmURL);

    await runRealmCode({
      page,
      username,
      password,
      botAccessToken: botCredentials.accessToken,
      roomId,
      agentId,
      realmURL,
      code: replaceScript(moduleUrl, originalImport, brokenImport),
      touchedFiles: [moduleUrl],
      applyTimeout: GTS_WRITE_APPLY_TIMEOUT_MS,
    });

    // The run-realm-code result says the module was saved, not that the realm
    // has reindexed it, and the check reads the index. A check that runs
    // first reports the previous state, so the check is sent again until it
    // reports the expected result.
    async function runCorrectnessCommand(
      description: string,
      expectCorrect: boolean,
    ) {
      let resultJson: any;
      let attempt = 0;
      let startedAt = Date.now();
      await expect(async () => {
        attempt++;
        let commandRequestId = `check-module-${Date.now()}-${Math.random()
          .toString(36)
          .slice(2, 6)}`;
        let toolRequests = [
          {
            id: commandRequestId,
            name: 'checkCorrectness',
            arguments: {
              description,
              attributes: {
                targetType: 'file',
                targetRef: moduleUrl,
                fileUrl: moduleUrl,
                roomId,
              },
            },
          },
        ];

        await putEvent(
          credentials.accessToken,
          roomId,
          'm.room.message',
          commandRequestId,
          {
            body: '',
            msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
            format: 'org.matrix.custom.html',
            isStreamingFinished: true,
            data: {
              context: {
                agentId,
              },
            },
            [APP_BOXEL_TOOL_REQUESTS_KEY]: toolRequests,
          },
        );

        let commandContainer = page.locator(
          `[data-test-tool-call-id="${commandRequestId}"]`,
        );
        await commandContainer
          .locator(
            '[data-test-tool-call-apply="applied"], [data-test-tool-call-apply="applied-with-error"]',
          )
          .waitFor({ state: 'attached' });

        let toolResultEvent: any;
        await expect(async () => {
          let events = await getRoomEvents(username, password, roomId);
          toolResultEvent = events.find(
            (e: any) =>
              e.type === APP_BOXEL_TOOL_RESULT_EVENT_TYPE &&
              e.content.commandRequestId === commandRequestId,
          );
          expect(toolResultEvent).toBeDefined();
        }).toPass();

        let commandResultData =
          typeof toolResultEvent!.content.data === 'string'
            ? JSON.parse(toolResultEvent!.content.data)
            : toolResultEvent!.content.data;
        expect(commandResultData.card).toBeDefined();
        expect(commandResultData.card.url).toBeDefined();

        let cardUrl = commandResultData.card.url;
        let response: Response | undefined;
        await expect(async () => {
          response = await fetch(cardUrl, {
            headers: {
              Authorization: `Bearer ${credentials.accessToken}`,
            },
          });
          expect(response.ok).toBe(true);
        }).toPass();

        resultJson = await response!.json();
        // One line per attempt. When the check keeps returning the wrong
        // answer, these show whether each attempt saw the same errors (a
        // stale module render) or different ones, and how long it took.
        console.log(
          `[correctness-check] "${description}" attempt=${attempt} elapsedMs=${
            Date.now() - startedAt
          } request=${commandRequestId} expectCorrect=${expectCorrect} correct=${
            resultJson.data.attributes.correct
          } errors=${JSON.stringify(
            resultJson.data.attributes.errors ?? [],
          ).slice(0, 1_000)}`,
        );
        expect(resultJson.data.attributes.correct).toBe(expectCorrect);
        await expect(
          commandContainer.locator(
            `[data-test-tool-call-apply="${
              expectCorrect ? 'applied' : 'applied-with-error'
            }"]`,
          ),
        ).toHaveCount(1);
      }).toPass({ intervals: [1_000, 2_000, 5_000] });
      return resultJson;
    }

    let failingResult = await runCorrectnessCommand(
      'Check correctness of broken module',
      false,
    );

    expect(failingResult.data.attributes.correct).toBe(false);
    expect(
      failingResult.data.attributes.errors.some(
        (err: string) =>
          err.includes(moduleUrl.replace('.gts', '')) &&
          err.includes('@cardstack/base/card-api-broken not found'),
      ),
    ).toBe(true);

    await runRealmCode({
      page,
      username,
      password,
      botAccessToken: botCredentials.accessToken,
      roomId,
      agentId,
      realmURL,
      // The lint step that runs before each save can re-wrap the import, so
      // the fix searches only the broken module specifier, which stays
      // unique however the line is wrapped.
      code: replaceScript(
        moduleUrl,
        `'@cardstack/base/card-api-broken'`,
        `'@cardstack/base/card-api'`,
      ),
      touchedFiles: [moduleUrl],
      applyTimeout: GTS_WRITE_APPLY_TIMEOUT_MS,
    });

    let fixedResult = await runCorrectnessCommand(
      'Check correctness after fixing module import',
      true,
    );

    expect(fixedResult.data.attributes.correct).toBe(true);
    expect(fixedResult.data.attributes.errors).toHaveLength(0);
  });
});
