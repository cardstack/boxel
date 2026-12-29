import { expect, test } from './fixtures.ts';
import type { Page } from '@playwright/test';
import {
  login,
  logout,
  createRoom,
  getRoomId,
  openAiAssistant,
  openRoom,
  assertMessages,
  sendMessage,
  reloadAndOpenAiAssistant,
  isInRoom,
  showAllCards,
  createSubscribedUser,
  createSubscribedUserAndLogin,
  createRealm,
} from '../helpers/index.ts';
import { appURL, skillsRealmURL } from '../support/isolated-realm-server.ts';
import { randomUUID } from 'crypto';

test.describe('Skills', () => {
  let firstUser: { username: string; password: string; credentials: any };
  let secondUser: { username: string; password: string; credentials: any };

  test.beforeEach(async () => {
    firstUser = await createSubscribedUser('user-1');
    secondUser = await createSubscribedUser('user-2');
  });

  async function attachSkill(
    page: Page,
    cardId: string,
    openSkillMenu = false,
  ) {
    if (openSkillMenu) {
      await expect(page.locator('[data-test-skill-menu]')).toHaveCount(1);
      await page
        .locator('[data-test-skill-menu][data-test-pill-menu-button]')
        .click();
    }
    await page.locator('[data-test-pill-menu-add-button]').click();
    await page.locator(`[data-test-item-button="${cardId}"]`).click();
    await page.locator('[data-test-card-chooser-go-button]').click();

    await expect(
      page.locator(`[data-test-pill-menu-item="${cardId}"]`),
    ).toHaveCount(1);
    await expect(
      page.locator(`[data-test-skill-toggle="${cardId}-on"]`),
    ).toHaveAttribute('aria-checked', 'true');
  }

  // The skills index is the default skill for every new room. Room state keys
  // a `.md` skill by the realm's own absolute file URL, so this is the id the
  // skill menu renders — not the `@cardstack/skills/` reference the system card
  // stores.
  const defaultSkillId = `${skillsRealmURL}index.md`;
  const skillCard1 = `${appURL}/skill-pirate-speak`;
  const skillCard2 = `${appURL}/skill-seo`;
  const skillCard3 = `${appURL}/skill-card-title-editing`;
  const serverIndexUrl = new URL(appURL).origin;

  test(`it can attach skill cards and toggle activation`, async ({ page }) => {
    await login(page, firstUser.username, firstUser.password, {
      url: appURL,
      openAiAssistant: true,
    });
    await getRoomId(page);
    await expect(page.locator('[data-test-new-session]')).toHaveCount(1);
    await expect(page.locator('[data-test-skill-menu]')).toHaveCount(1);

    await expect(page.locator('[data-test-active-skills-count]')).toContainText(
      '1 Skill',
    );
    await page
      .locator('[data-test-skill-menu][data-test-pill-menu-button]')
      .click();
    await expect(page.locator('[data-test-skill-menu]')).toContainText(
      'Skills: 1 of 1 active',
    );
    await expect(page.locator('[data-test-pill-menu-item]')).toHaveCount(1);
    await expect(
      page.locator(`[data-test-pill-menu-item="${defaultSkillId}"]`),
    ).toHaveCount(1);
    await expect(
      page.locator(`[data-test-skill-toggle="${defaultSkillId}-on"]`),
    ).toHaveCount(1);
    await expect(page.locator('[data-test-pill-menu-add-button]')).toHaveCount(
      1,
    );

    await attachSkill(page, skillCard1);
    await expect(
      page.locator(`[data-test-pill-menu-item="${skillCard1}"]`),
    ).toContainText('Talk Like a Pirate');
    await expect(page.locator('[data-test-pill-menu-header]')).toContainText(
      'Skills: 2 of 2 active',
    );

    await page.locator(`[data-test-skill-toggle="${skillCard1}-on"]`).click();
    await expect(
      page.locator(`[data-test-skill-toggle="${skillCard1}-off"]`),
    ).toHaveAttribute('aria-checked', 'false');
    await expect(
      page.locator(`[data-test-skill-toggle="${skillCard1}-on"]`),
    ).toHaveCount(0);
    await expect(page.locator('[data-test-pill-menu-header]')).toContainText(
      'Skills: 1 of 2 active',
    );

    await attachSkill(page, skillCard2);
    await expect(
      page.locator(`[data-test-pill-menu-item="${skillCard2}"]`),
    ).toContainText('SEO');
    await expect(page.locator('[data-test-pill-menu-header]')).toContainText(
      'Skills: 2 of 3 active',
    );

    await page.locator(`[data-test-skill-toggle="${skillCard1}-off"]`).click();
    await expect(page.locator('[data-test-pill-menu-header]')).toContainText(
      'Skills: 3 of 3 active',
    );

    await attachSkill(page, skillCard3);
    await expect(
      page.locator(`[data-test-pill-menu-item="${skillCard3}"]`),
    ).toContainText('Card Title & Description Editing');
    await expect(page.locator('[data-test-pill-menu-header]')).toContainText(
      'Skills: 4 of 4 active',
    );

    await page.locator(`[data-test-skill-toggle="${skillCard3}-on"]`).click();
    await expect(page.locator('[data-test-pill-menu-header]')).toContainText(
      'Skills: 3 of 4 active',
    );

    await page.locator('[data-test-pill-menu-detail-close]').click();
    await expect(page.locator('[data-test-active-skills-count]')).toContainText(
      '3 Skills',
    );
  });

  test(`room skills state does not leak when switching rooms`, async ({
    page,
  }) => {
    await login(page, firstUser.username, firstUser.password, {
      url: appURL,
      openAiAssistant: true,
    });
    let room1 = await getRoomId(page);

    await attachSkill(page, skillCard1, true);
    await attachSkill(page, skillCard2);
    await attachSkill(page, skillCard3);
    await expect(page.locator('[data-test-skill-menu]')).toContainText(
      'Skills: 4 of 4 active',
    );
    await sendMessage(page, room1, 'Room 1'); // sending a message to be able to create new room

    let room2 = await createRoom(page);
    await expect(page.locator('[data-test-active-skills-count]')).toContainText(
      '1 Skill',
    );
    await attachSkill(page, skillCard2, true);
    await expect(page.locator('[data-test-skill-menu]')).toContainText(
      'Skills: 2 of 2 active',
    );
    await sendMessage(page, room2, 'Room 2'); // sending a message to be able to create new room

    let room3 = await createRoom(page);
    await expect(page.locator('[data-test-active-skills-count]')).toContainText(
      '1 Skill',
    );
    await attachSkill(page, skillCard3, true);
    await attachSkill(page, skillCard2);
    await page.locator(`[data-test-skill-toggle="${skillCard2}-on"]`).click();
    await expect(page.locator('[data-test-skill-menu]')).toContainText(
      'Skills: 2 of 3 active',
    );

    await page.locator('[data-test-pill-menu-button]').click();
    await openRoom(page, room1);
    await isInRoom(page, room1);
    await expect(page.locator('[data-test-active-skills-count]')).toContainText(
      '4 Skills',
    );

    await openRoom(page, room2);
    await isInRoom(page, room2);
    await expect(page.locator('[data-test-active-skills-count]')).toContainText(
      '2 Skills',
    );

    await openRoom(page, room3);
    await isInRoom(page, room3);
    await expect(page.locator('[data-test-active-skills-count]')).toContainText(
      '2 Skills',
    );
  });

  test(`can attach more skills during chat`, async ({ page }) => {
    await login(page, firstUser.username, firstUser.password, {
      url: appURL,
      openAiAssistant: true,
    });
    let room1 = await getRoomId(page);
    await attachSkill(page, skillCard2, true);
    await sendMessage(page, room1, 'Message 1');
    await assertMessages(page, [
      { from: firstUser.username, message: 'Message 1' },
    ]);
    await attachSkill(page, skillCard1);
    await attachSkill(page, skillCard3);
    await sendMessage(page, room1, 'Message 2');
    await assertMessages(page, [
      { from: firstUser.username, message: 'Message 1' },
      { from: firstUser.username, message: 'Message 2' },
    ]);
  });

  test(`can disable all skills`, async ({ page }) => {
    await login(page, firstUser.username, firstUser.password, {
      url: appURL,
      openAiAssistant: true,
    });
    let room1 = await getRoomId(page);
    await attachSkill(page, skillCard1, true);
    await attachSkill(page, skillCard2);
    await page.locator('[data-test-pill-menu-button]').click();
    await sendMessage(page, room1, 'Message 1');
    await assertMessages(page, [
      { from: firstUser.username, message: 'Message 1' },
    ]);

    expect(page.locator('[data-test-active-skills-count]')).toHaveText(
      '3 Skills',
    );
    await page.locator('[data-test-skill-menu]').hover();
    await page
      .locator('[data-test-skill-menu][data-test-pill-menu-button]')
      .click();
    await page
      .locator(`[data-test-skill-toggle="${defaultSkillId}-on"]`)
      .click(); // toggle off the default skill
    await page.locator(`[data-test-skill-toggle="${skillCard1}-on"]`).click(); // toggle off skill 1
    await page.locator(`[data-test-skill-toggle="${skillCard2}-on"]`).click(); // toggle off skill 2
    await expect(
      page.locator(`[data-test-skill-toggle="${defaultSkillId}-off"]`),
    ).toHaveCount(1);
    await expect(
      page.locator(`[data-test-skill-toggle="${skillCard1}-off"]`),
    ).toHaveCount(1);
    await expect(
      page.locator(`[data-test-skill-toggle="${skillCard2}-off"]`),
    ).toHaveCount(1);
    await page.locator('[data-test-pill-menu-button]').click();
    await sendMessage(page, room1, 'Message 2');
    await assertMessages(page, [
      { from: firstUser.username, message: 'Message 1' },
      { from: firstUser.username, message: 'Message 2' },
    ]);
    await expect(page.locator('[data-test-active-skills-count]')).toHaveText(
      '0 Skills',
    );
  });

  test(`previously disabled skills can be enabled`, async ({ page }) => {
    await login(page, firstUser.username, firstUser.password, {
      url: appURL,
      openAiAssistant: true,
    });
    let room1 = await getRoomId(page);
    await attachSkill(page, skillCard1, true);
    await attachSkill(page, skillCard2);
    await page.locator(`[data-test-skill-toggle="${skillCard2}-on"]`).click(); // toggle off skill 2
    await expect(
      page.locator(`[data-test-skill-toggle="${skillCard2}-off"]`),
    ).toHaveCount(1);
    await page.locator('[data-test-pill-menu-button]').click();
    await sendMessage(page, room1, 'Message 1');
    await assertMessages(page, [
      { from: firstUser.username, message: 'Message 1' },
    ]);

    await page.locator('[data-test-skill-menu]').hover();
    await page
      .locator('[data-test-skill-menu][data-test-pill-menu-button]')
      .click();
    await page.locator(`[data-test-skill-toggle="${skillCard2}-off"]`).click(); // toggle on skill 2
    await expect(
      page.locator(`[data-test-skill-toggle="${skillCard2}-on"]`),
    ).toHaveCount(1);
    await sendMessage(page, room1, 'Message 2');
    await assertMessages(page, [
      { from: firstUser.username, message: 'Message 1' },
      { from: firstUser.username, message: 'Message 2' },
    ]);
  });

  test(`skills are persisted per room and do not leak between different users`, async ({
    page,
  }) => {
    await login(page, firstUser.username, firstUser.password, {
      url: appURL,
      openAiAssistant: true,
    });
    let room1 = await getRoomId(page);
    await attachSkill(page, skillCard1, true);
    await attachSkill(page, skillCard2);
    await page.locator(`[data-test-skill-toggle="${skillCard1}-on"]`).click();
    await expect(page.locator('[data-test-skill-menu]')).toContainText(
      'Skills: 2 of 3 active',
    );

    await reloadAndOpenAiAssistant(page);
    await openRoom(page, room1);
    await expect(page.locator('[data-test-active-skills-count]')).toContainText(
      '2 Skill',
    );

    await logout(page);
    await login(page, secondUser.username, secondUser.password, {
      url: appURL,
      openAiAssistant: true,
    });
    await getRoomId(page);
    await expect(page.locator('[data-test-active-skills-count]')).toContainText(
      '1 Skill',
    );
    await attachSkill(page, skillCard3, true);
    await expect(page.locator('[data-test-skill-menu]')).toContainText(
      'Skills: 2 of 2 active',
    );

    await logout(page);
    await login(page, firstUser.username, firstUser.password, {
      url: appURL,
      openAiAssistant: true,
    });
    await openRoom(page, room1);
    await expect(page.locator('[data-test-active-skills-count]')).toContainText(
      '2 Skills',
    );
  });

  test('ensure that the skill card from boxel index is not overwritten by the skill card from matrix store', async ({
    page,
  }) => {
    const { username } = await createSubscribedUserAndLogin(
      page,
      'skills-overwrite',
      serverIndexUrl,
    );
    const realmName = `skills-${randomUUID()}`;
    await createRealm(page, realmName);
    const realmURL = new URL(`${username}/${realmName}/`, serverIndexUrl).href;
    await page.goto(realmURL);
    await openAiAssistant(page);
    await showAllCards(page);

    // create a skill card — open the chooser via the index-agnostic
    // operator-mode "New" button rather than the CardsGrid-only + button.
    await page.locator('[data-test-new-file-button]').click();
    await page
      .locator('[data-test-boxel-menu-item-text="Choose a card type..."]')
      .click();
    await page.locator('[data-test-search-field]').fill('Skill');
    await page
      .locator(
        '[data-test-item-button="https://cardstack.com/base/cards/skill"]',
      )
      .click();
    await page.locator('[data-test-card-chooser-go-button]').click();
    await page
      .locator('[data-test-field="cardTitle"] input')
      .fill('Automatic Switch Command');
    await page
      .locator('[data-test-field="instructions"] textarea')
      .fill(
        'Here is a command you might find useful: * switch-submode: use this with "code" to go to code mode and "interact" to go to interact mode.',
      );
    await page
      .locator('[data-test-field="commands"] [data-test-add-new]')
      .click();
    await page
      .locator('[data-test-field="codeRef"] input')
      .fill('@cardstack/boxel-host/commands/switch-submode/default');
    await page.waitForSelector('[data-test-last-saved]');
    // The new skill opens as stack item 1, above the workspace index. Take
    // its id from that stack item: `[data-test-card]` also matches every
    // card in the index's Library grid (the realm card among them), which
    // render on their own schedule and sit before the skill in DOM order.
    // The stack item carries the id only once the card's first save has
    // returned, which can trail `[data-test-last-saved]` (it shows "Unsaved
    // changes" while that save is in flight), so wait for the id itself.
    const newSkillStackItem = page.locator('[data-test-stack-card-index="1"]');
    const stackCards = () =>
      page
        .locator('[data-test-stack-card-index]')
        .evaluateAll((els) =>
          els.map(
            (el) =>
              `${el.getAttribute('data-test-stack-card-index')}:${el.getAttribute('data-test-stack-card')}`,
          ),
        );
    try {
      await expect(newSkillStackItem).toHaveAttribute(
        'data-test-stack-card',
        /\/Skill\/[^/]+$/,
      );
    } catch (e) {
      console.log(
        `[skills-overwrite] stack item 1 never held a saved Skill card; stack=${JSON.stringify(await stackCards())}`,
      );
      throw e;
    }
    const skillCard = await newSkillStackItem.getAttribute(
      'data-test-stack-card',
    );
    console.log(
      `[skills-overwrite] new skill card=${skillCard} stack=${JSON.stringify(await stackCards())}`,
    );

    // close the Skill card
    await page.locator('[data-test-close-button]').click();

    // Add the skill card to the assistant
    await page
      .locator('[data-test-skill-menu][data-test-pill-menu-button]')
      .click();
    await page
      .locator('[data-test-skill-menu] [data-test-pill-menu-add-button]')
      .click();
    await page
      .locator('[data-test-item-button]', {
        hasText: 'Automatic Switch Command',
      })
      .first()
      .click();
    await page.locator('[data-test-card-chooser-go-button]').click();

    // fill in message field with "Switch to code mode"
    await page
      .locator('[data-test-boxel-input-id="ai-chat-input"]')
      .fill('Switch to code mode');
    await page.locator('[data-test-send-message-btn]').click();
    // Wait for the optimistic bubble's real echo to land before editing the
    // skill card and reloading — otherwise a reload mid-send leaves a failed
    // pending bubble hydrated from localStorage.
    await page
      .locator(
        '[data-test-message-idx="0"]:not([data-test-ai-assistant-message-pending])',
      )
      .waitFor();

    // Update the uploaded skill card — reach the realm's card grid (CardsGrid's
    // "All Cards" or the Workspace Library) and open the skill directly by its
    // id, rather than the CardsGrid-only "Skill" type filter.
    await showAllCards(page);
    await page.locator(`[data-cards-grid-item="${skillCard}"]`).click();
    // Scope the edit toggle to the skill's own stack item: the workspace card
    // beneath it has an edit button too, and an unscoped click can land on
    // that one before the skill's stack item has opened.
    const skillStackItem = page.locator(
      `[data-test-stack-card="${skillCard}"]`,
    );
    await skillStackItem.locator('[data-test-edit-button]').click();
    await skillStackItem
      .locator('[data-test-field="instructions"] textarea')
      .fill(
        'Here is an updated command you might find useful: * switch-submode: use this with "code" to go to code mode and "interact" to go to interact mode.',
      );
    await skillStackItem.locator('[data-test-last-saved]').waitFor();
    await skillStackItem.locator('[data-test-edit-button]').click();
    await page.locator('[data-test-close-ai-assistant]').click();

    // after reloading the page, the skill card will be instantiated from boxel index
    // and then when the ai panel is opened, the skill card from matrix store will be retrieved.
    // ensure that the skill card from boxel index is used.
    await page.reload();
    await expect(
      page.locator('[data-test-field="instructions"] .content'),
    ).toHaveText(
      'Here is an updated command you might find useful: * switch-submode: use this with "code" to go to code mode and "interact" to go to interact mode.',
    );
    await openAiAssistant(page);
    await expect(
      page.locator('[data-test-field="instructions"] .content'),
    ).toHaveText(
      'Here is an updated command you might find useful: * switch-submode: use this with "code" to go to code mode and "interact" to go to interact mode.',
    );
  });
});
