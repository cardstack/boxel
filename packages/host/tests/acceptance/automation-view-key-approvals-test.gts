import { click, settled, waitFor, waitUntil } from '@ember/test-helpers';

import { getService } from '@universal-ember/test-support';
import { module, test } from 'qunit';

import { testRealmInfo } from '@cardstack/runtime-common';
import { APP_BOXEL_REALM_EVENT_TYPE } from '@cardstack/runtime-common/matrix-constants';

import { testRealmURL } from '../helpers';

import {
  setupAutomationView,
  AUTOMATION,
  ACTIVE,
  automationJSON,
  openIsolated,
  openFormat,
  text,
  waitForStatus,
} from '../helpers/automation-view';
import { setupCatalogTestSubset } from '../helpers/catalog-test-subset';
import { setupApplicationTest } from '../helpers/setup';

module('Acceptance | automation view | key approvals', function (hooks) {
  setupApplicationTest(hooks);
  setupCatalogTestSubset(hooks);
  let view = setupAutomationView(hooks);

  let opened: string[];

  hooks.beforeEach(function () {
    opened = [];
    let secureWindow = getService('secure-window');
    secureWindow.open = (url: string) => {
      opened.push(url);
      return 'opened';
    };
  });

  // A read still held when an assertion fails would keep the test from
  // settling, and hang the run.
  let answerReads: (() => void) | undefined;
  hooks.afterEach(() => answerReads?.());

  function holdReads() {
    view.holdApprovalReads = new Promise((resolve) => {
      answerReads = () => {
        view.holdApprovalReads = undefined;
        resolve();
      };
    });
  }

  const INBOX_MODULE = `${testRealmURL}inbox`;
  const ME = '@testuser:localhost';
  const COLLEAGUE = '@colleague:localhost';

  function operationWith(operation: string, slots: object[]) {
    return {
      operation,
      targetType: { module: INBOX_MODULE, name: 'Inbox' },
      state: 'missing',
      slots,
    };
  }

  function withApprovals(
    operations: object[],
    { approved = false, state = 'waiting-for-key-approval' } = {},
  ) {
    return {
      ...ACTIVE,
      state,
      nextRun: null,
      keyApprovals: { approved, operations },
    };
  }

  // The fragment of the secure window URL the view opened, as a record,
  // leaving out the one line of reason the window shows, which every
  // opening carries.
  function openedFor(url: string) {
    let { reason, ...fragment } = Object.fromEntries(
      new URLSearchParams(new URL(url).hash.slice(1)),
    );
    return reason ? fragment : { ...fragment, reason: 'missing' };
  }

  function slotText(slot: string) {
    return text(`[data-test-automation-key-approval-slot="${slot}"]`);
  }

  test('the isolated view asks for key approvals, and the fitted view does not', async function (assert) {
    view.answer = { status: 200, attributes: ACTIVE };
    await openIsolated();
    await waitForStatus();
    assert.true(
      view.askedKeyApprovals.every(Boolean),
      'every status read of the isolated view asks for key approvals',
    );
    await openFormat('fitted');
    await settled();
    // Code mode renders the isolated view before the fitted format is
    // picked, so only the fitted view's own reads count from here: an
    // `automation` event makes it read again.
    view.askedKeyApprovals = [];
    view.mockMatrixUtils.simulateRemoteMessage(
      view.mockMatrixUtils.getRoomIdForRealmAndUser(testRealmURL, ME),
      testRealmInfo.realmUserId!,
      {
        eventName: 'automation',
        automation: AUTOMATION,
        realmURL: testRealmURL,
      },
      { type: APP_BOXEL_REALM_EVENT_TYPE },
    );
    await waitUntil(() => view.askedKeyApprovals.length > 0, {
      timeout: 10000,
    });
    assert.false(
      view.askedKeyApprovals.some(Boolean),
      'the fitted view, which lists in the console, checks no approvals',
    );
  });

  test('all approved: each key names its owner and when the owner approved the automation', async function (assert) {
    view.answer = {
      status: 200,
      attributes: withApprovals(
        [
          {
            ...operationWith('list', [
              {
                slot: 'userKey',
                kind: 'userKey',
                state: 'approved',
                key: { name: 'Vendor key' },
                viewerIsKeyOwner: true,
                keyOwner: ME,
                approvedAt: '2030-01-01T09:00:00.000Z',
              },
            ]),
            state: 'approved',
          },
          {
            ...operationWith('shared', [
              {
                slot: 'apiKey',
                kind: 'apiKey',
                state: 'approved',
                share: { id: 'share-1', label: 'Team vendor' },
                viewerIsKeyOwner: false,
                keyOwner: COLLEAGUE,
                approvedAt: '2030-01-02T09:00:00.000Z',
              },
            ]),
            state: 'approved',
          },
        ],
        { approved: true, state: 'active' },
      ),
    };
    await openIsolated();
    await waitFor('[data-test-automation-key-approvals]', { timeout: 10000 });
    assert
      .dom('[data-test-automation-key-approval-state="approved"]')
      .exists({ count: 2 });
    assert.true(
      slotText('userKey')?.includes(
        'You approved the automation’s use of the key “Vendor key”.',
      ),
      slotText('userKey'),
    );
    assert.true(
      slotText('apiKey')?.includes(
        `${COLLEAGUE} approved the automation’s use of the shared key “Team vendor”.`,
      ),
      slotText('apiKey'),
    );
    assert
      .dom('[data-test-automation-key-approval-since]')
      .exists({ count: 2 });
    assert.dom('[data-test-automation-key-approval-fix]').doesNotExist();
  });

  test('waiting on the viewer: the approve button opens the secure window for the automation', async function (assert) {
    view.answer = {
      status: 200,
      attributes: withApprovals([
        operationWith('list', [
          {
            slot: 'userKey',
            kind: 'userKey',
            state: 'waiting',
            viewerIsKeyOwner: true,
            keyOwner: ME,
            fix: 'approve',
          },
        ]),
      ]),
    };
    await openIsolated();
    await waitFor('[data-test-automation-key-approval-fix="approve"]', {
      timeout: 10000,
    });
    assert
      .dom('[data-test-automation-key-approval-fix="approve"]')
      .hasText('Approve your keys');
    assert.true(
      slotText('userKey')?.includes(
        'You need to approve the automation’s use of the key.',
      ),
      slotText('userKey'),
    );
    let section = '[data-test-automation-key-approvals]';
    assert
      .dom(`${section} [data-test-automation-approval-code]`)
      .hasText(
        'K7-4QF',
        'the code the popup asks the viewer to match shows before it opens',
      );
    assert.deepEqual(
      [
        ...document.querySelectorAll(
          `${section} [data-test-automation-approval-line]`,
        ),
      ].map((line) => line.textContent?.trim()),
      ['First approval', 'New call: Inbox list'],
      'and so do the changes',
    );
    assert.true(
      view.askedApprovals.every((automation) => automation === AUTOMATION),
      'the code asked for covers only the automation the popup opens for',
    );
    assert.deepEqual(opened, [], 'nothing opens until the viewer asks');
    await click('[data-test-automation-key-approval-fix="approve"]');
    await waitUntil(() => opened.length > 0, { timeout: 10000 });
    assert.true(opened[0].includes('/approve'), opened[0]);
    assert.deepEqual(openedFor(opened[0]), { automation: AUTOMATION });
    assert
      .dom('[data-test-automation-key-approvals-window-blocked]')
      .doesNotExist();

    let secureWindow = getService('secure-window');
    secureWindow.open = () => 'blocked';
    await click('[data-test-automation-key-approval-fix="approve"]');
    await waitFor('[data-test-automation-key-approvals-window-blocked]', {
      timeout: 10000,
    });
    assert
      .dom('[data-test-automation-key-approvals-window-blocked]')
      .includesText('The browser blocked the popup')
      .includesText(
        'The browser kept Boxel from opening the popup. Press Approve your keys to open the popup.',
      );

    secureWindow.open = () => {
      throw new Error('the popup failed');
    };
    await click('[data-test-automation-key-approval-fix="approve"]');
    await waitFor('[data-test-automation-key-approvals-window-failure]', {
      timeout: 10000,
    });
    assert
      .dom('[data-test-automation-key-approvals-window-failure]')
      .includesText('Boxel couldn’t open the popup')
      .includesText('the popup failed');
    assert
      .dom('[data-test-automation-key-approvals-window-blocked]')
      .doesNotExist('a failed opening replaces the blocked state');
  });

  const APPROVE = '[data-test-automation-key-approval-fix="approve"]';

  function waitingOnViewer() {
    return {
      status: 200,
      attributes: withApprovals([
        operationWith('list', [
          {
            slot: 'userKey',
            kind: 'userKey',
            state: 'waiting',
            viewerIsKeyOwner: true,
            keyOwner: ME,
            fix: 'approve',
          },
        ]),
      ]),
    };
  }

  function automationEdited() {
    view.mockMatrixUtils.simulateRemoteMessage(
      view.mockMatrixUtils.getRoomIdForRealmAndUser(testRealmURL, ME),
      testRealmInfo.realmUserId!,
      {
        eventName: 'automation',
        automation: AUTOMATION,
        realmURL: testRealmURL,
      },
      { type: APP_BOXEL_REALM_EVENT_TYPE },
    );
  }

  test('an automation whose file name has a space and an accent shows its code', async function (assert) {
    await view.realm.write(
      'automations/my café.json',
      JSON.stringify(automationJSON),
    );
    view.answer = waitingOnViewer();
    await openIsolated(new URL('automations/my café', testRealmURL).href);
    await waitFor(APPROVE, { timeout: 10000 });
    assert.dom('[data-test-automation-approval-code]').hasText('K7-4QF');
    assert.dom('[data-test-automation-approval-failure]').doesNotExist();
  });

  test('no code shows when the answer covers other automations, or the realm server lists none to the viewer', async function (assert) {
    view.alsoWaiting = `${testRealmURL}automations/denver`;
    view.answer = waitingOnViewer();
    await openIsolated();
    await waitFor('[data-test-automation-approval-failure]', {
      timeout: 10000,
    });
    assert
      .dom('[data-test-automation-approval-failure]')
      .includesText('older version of Boxel');
    assert.dom('[data-test-automation-approval-code]').doesNotExist();
    assert.dom(APPROVE).doesNotExist();

    view.alsoWaiting = undefined;
    view.approval = { status: 404 };
    await click('[data-test-automation-approval-retry]');
    await waitUntil(
      () =>
        text('[data-test-automation-approval-failure]')?.includes(
          'The realm server didn’t list your approvals',
        ),
      { timeout: 10000 },
    );
    assert
      .dom('[data-test-automation-approval-none]')
      .doesNotExist('a refusal doesn’t read as nothing to approve');
  });

  test('Approve pressed while the code is read again opens the popup only when the code still holds', async function (assert) {
    view.answer = waitingOnViewer();
    await openIsolated();
    await waitFor(APPROVE, { timeout: 10000 });
    let editedAndPressed = async () => {
      let reads = view.askedApprovals.length;
      automationEdited();
      await waitUntil(() => view.askedApprovals.length > reads, {
        timeout: 10000,
      });
      document.querySelector<HTMLElement>(APPROVE)!.click();
      await waitFor(`${APPROVE}[aria-disabled="true"]`, { timeout: 10000 });
    };

    assert.dom('[data-test-automation-approval-changed]').hasNoText();

    holdReads();
    view.approval = { lines: ['New call: Inbox send'], code: 'FG-HJK' };
    await editedAndPressed();
    answerReads?.();
    await waitFor(`${APPROVE}:not([aria-disabled])`, { timeout: 10000 });
    assert.dom('[data-test-automation-approval-code]').hasText('FG-HJK');
    assert.deepEqual(opened, [], 'no popup opens for the code that left');
    assert
      .dom('[data-test-automation-approval-changed]')
      .includesText('the popup didn’t open', 'the press isn’t left unanswered');

    holdReads();
    await editedAndPressed();
    assert.deepEqual(opened, [], 'the press waits for the read');
    answerReads?.();
    await waitUntil(() => opened.length > 0, { timeout: 10000 });
    assert.strictEqual(opened.length, 1, 'the same code opens the popup');
  });

  test('Approve reads the code again on each press, since a call’s request can change with no event for the automation', async function (assert) {
    view.answer = waitingOnViewer();
    await openIsolated();
    await waitFor(APPROVE, { timeout: 10000 });
    assert.dom('[data-test-automation-approval-code]').hasText('K7-4QF');

    view.approval = { lines: ['Request changed: Inbox list'], code: 'FG-HJK' };
    await click(APPROVE);
    await waitFor(`${APPROVE}:not([aria-disabled])`, { timeout: 10000 });
    assert.deepEqual(opened, [], 'no popup opens beside the old code');
    assert.dom('[data-test-automation-approval-code]').hasText('FG-HJK');
    assert
      .dom('[data-test-automation-approval-line]')
      .hasText('Request changed: Inbox list');
    assert
      .dom('[data-test-automation-approval-changed]')
      .includesText('the popup didn’t open');

    await click(APPROVE);
    await waitUntil(() => opened.length > 0, { timeout: 10000 });
    assert.strictEqual(opened.length, 1, 'the code now shown opens the popup');
    assert.dom('[data-test-automation-approval-changed]').hasNoText();
  });

  test('a run that moves reads no code again, and a request that comes back never starts with the code already approved', async function (assert) {
    view.answer = waitingOnViewer();
    await openIsolated();
    await waitFor(APPROVE, { timeout: 10000 });
    let codeReads = view.askedApprovals.length;
    let statusReads = view.askedKeyApprovals.length;
    view.mockMatrixUtils.simulateRemoteMessage(
      view.mockMatrixUtils.getRoomIdForRealmAndUser(testRealmURL, ME),
      testRealmInfo.realmUserId!,
      {
        eventName: 'job',
        automation: AUTOMATION,
        realmURL: testRealmURL,
        runId: 'run-live',
        state: 'running',
        step: 'script',
        milestone: null,
      },
      { type: APP_BOXEL_REALM_EVENT_TYPE },
    );
    await waitUntil(() => view.askedKeyApprovals.length > statusReads, {
      timeout: 10000,
    });
    await settled();
    assert.strictEqual(view.askedApprovals.length, codeReads);

    view.answer = {
      status: 200,
      attributes: withApprovals(
        [
          {
            ...operationWith('list', [
              {
                slot: 'userKey',
                kind: 'userKey',
                state: 'approved',
                viewerIsKeyOwner: true,
                keyOwner: ME,
                approvedAt: '2030-01-01T09:00:00.000Z',
              },
            ]),
            state: 'approved',
          },
        ],
        { approved: true, state: 'active' },
      ),
    };
    automationEdited();
    await waitFor('[data-test-automation-key-approval-state="approved"]', {
      timeout: 10000,
    });
    assert.dom('[data-test-automation-approval-code]').doesNotExist();

    holdReads();
    codeReads = view.askedApprovals.length;
    view.answer = waitingOnViewer();
    view.approval = { lines: ['New call: Inbox send'], code: 'FG-HJK' };
    automationEdited();
    await waitUntil(() => view.askedApprovals.length > codeReads, {
      timeout: 10000,
    });
    await waitFor('[data-test-automation-key-approval-state="waiting"]', {
      timeout: 10000,
    });
    assert
      .dom('[data-test-automation-approval-code]')
      .doesNotExist('the code already approved doesn’t come back');
    assert.dom(APPROVE).doesNotExist();
    answerReads?.();
    await waitFor(APPROVE, { timeout: 10000 });
    assert.dom('[data-test-automation-approval-code]').hasText('FG-HJK');
  });

  test('no approve button without a code to compare: a failed read offers another, an edit shows the new code, and nothing to give says so', async function (assert) {
    view.approval = { status: 500 };
    view.answer = waitingOnViewer();
    await openIsolated();
    await waitFor('[data-test-automation-approval-failure]', {
      timeout: 10000,
    });
    assert
      .dom('[data-test-automation-key-approval-fix="approve"]')
      .doesNotExist('the popup can’t open with nothing to match it with');
    view.approval = { lines: ['First approval'], code: 'AB-CDE' };
    await click('[data-test-automation-approval-retry]');
    await waitFor('[data-test-automation-key-approval-fix="approve"]', {
      timeout: 10000,
    });
    assert.dom('[data-test-automation-approval-code]').hasText('AB-CDE');
    assert
      .dom('[data-test-automation-approval-request]')
      .isFocused('focus moves from Try again, which left, to what it read');

    view.approval = { lines: ['New call: Inbox send'], code: 'FG-HJK' };
    automationEdited();
    await waitUntil(
      () => text('[data-test-automation-approval-code]')?.trim() === 'FG-HJK',
      { timeout: 10000 },
    );
    assert
      .dom('[data-test-automation-approval-line]')
      .hasText('New call: Inbox send');

    view.approval = undefined;
    automationEdited();
    await waitFor('[data-test-automation-approval-none]', { timeout: 10000 });
    assert
      .dom('[data-test-automation-key-approval-fix="approve"]')
      .doesNotExist('nor when the viewer has no approval to give');
  });

  test('a row fix the browser blocks: the blocked callout names the row’s button', async function (assert) {
    view.answer = {
      status: 200,
      attributes: withApprovals([
        operationWith('unshared', [
          {
            slot: 'apiKey',
            kind: 'apiKey',
            state: 'no-share',
            viewerIsKeyOwner: false,
            keyOwner: null,
            fix: 'share-key',
          },
        ]),
      ]),
    };
    let secureWindow = getService('secure-window');
    secureWindow.open = () => 'blocked';
    await openIsolated();
    await waitFor('[data-test-automation-key-approval-fix="share-key"]', {
      timeout: 10000,
    });
    assert
      .dom('[data-test-automation-key-approval-fix="approve"]')
      .doesNotExist('nothing waits on the viewer’s approval');
    await click('[data-test-automation-key-approval-fix="share-key"]');
    await waitFor('[data-test-automation-key-approvals-window-blocked]', {
      timeout: 10000,
    });
    assert
      .dom('[data-test-automation-key-approvals-window-blocked]')
      .includesText(
        'The browser kept Boxel from opening the popup. Press Share a key to open the popup.',
      )
      .doesNotIncludeText('Approve your keys');
  });

  test('waiting on someone else: the row names who acts, only under ADR 011, and offers no link', async function (assert) {
    view.answer = {
      status: 200,
      attributes: withApprovals([
        operationWith('shared', [
          {
            slot: 'apiKey',
            kind: 'apiKey',
            state: 'waiting',
            share: { id: 'share-1', label: 'Team vendor' },
            viewerIsKeyOwner: false,
            keyOwner: COLLEAGUE,
            actor: 'key-owner',
          },
        ]),
        operationWith('list', [
          {
            slot: 'userKey',
            kind: 'userKey',
            state: 'waiting',
            viewerIsKeyOwner: false,
            keyOwner: null,
            actor: 'key-owner',
          },
        ]),
      ]),
    };
    await openIsolated();
    await waitFor('[data-test-automation-key-approvals]', { timeout: 10000 });
    assert.true(
      slotText('apiKey')?.includes(
        `${COLLEAGUE} needs to approve the automation’s use of the shared key “Team vendor”.`,
      ),
      slotText('apiKey'),
    );
    assert.true(
      slotText('userKey')?.includes(
        'The key’s owner needs to approve the automation’s use of the key.',
      ),
      'a key owner the viewer shares no realm grant with goes unnamed',
    );
    assert.dom('[data-test-automation-key-approval-fix]').doesNotExist();
  });

  test('needs reapproval, a suspended share, a rejected key and no share each link to the page that fixes them', async function (assert) {
    view.answer = {
      status: 200,
      attributes: withApprovals([
        operationWith('list', [
          {
            slot: 'userKey',
            kind: 'userKey',
            state: 'needs-reapproval',
            key: { name: 'Vendor key' },
            viewerIsKeyOwner: true,
            keyOwner: ME,
            fix: 'review-changes',
          },
        ]),
        operationWith('shared', [
          {
            slot: 'apiKey',
            kind: 'apiKey',
            state: 'share-suspended',
            share: {
              id: 'share-1',
              label: 'Team vendor',
              suspensionReason: 'owner-lost-write',
            },
            viewerIsKeyOwner: false,
            keyOwner: COLLEAGUE,
            fix: 'swap-key',
          },
        ]),
        operationWith('rejected', [
          {
            slot: 'userKey',
            kind: 'userKey',
            state: 'key-rejected',
            key: { name: 'Old key' },
            viewerIsKeyOwner: true,
            keyOwner: ME,
            approvedAt: '2030-01-01T09:00:00.000Z',
            fix: 'replace-key',
          },
        ]),
        operationWith('unshared', [
          {
            slot: 'apiKey',
            kind: 'apiKey',
            state: 'no-share',
            viewerIsKeyOwner: false,
            keyOwner: null,
            fix: 'share-key',
          },
        ]),
      ]),
    };
    await openIsolated();
    await waitFor('[data-test-automation-key-approvals]', { timeout: 10000 });
    let expected: [string, string, Record<string, string>][] = [
      [
        'review-changes',
        '/review-changes',
        {
          module: INBOX_MODULE,
          name: 'Inbox',
          realm: testRealmURL,
          operation: 'list',
        },
      ],
      ['swap-key', '/swap-key', { realm: testRealmURL, share: 'share-1' }],
      [
        'replace-key',
        '/replace-key',
        {
          module: INBOX_MODULE,
          name: 'Inbox',
          realm: testRealmURL,
          operation: 'rejected',
        },
      ],
      ['share-key', '/share-key', { realm: testRealmURL }],
    ];
    for (let [fix, page, fragment] of expected) {
      opened = [];
      await click(`[data-test-automation-key-approval-fix="${fix}"]`);
      await waitUntil(() => opened.length > 0, { timeout: 10000 });
      assert.true(opened[0].includes(page), `${fix}: ${opened[0]}`);
      assert.deepEqual(openedFor(opened[0]), fragment, fix);
    }
    for (let state of [
      'needs-reapproval',
      'share-suspended',
      'key-rejected',
      'no-share',
    ]) {
      assert
        .dom(`[data-test-automation-key-approval-state="${state}"]`)
        .exists(state);
    }
    assert
      .dom('[data-test-automation-key-approval="shared"]')
      .includesText(
        'Boxel suspended the shared key “Team vendor” because the key’s owner is no longer a realm administrator. A realm administrator needs to replace the shared key with another key.',
      );
  });

  test('a refused shared key links another realm administrator to replace the shared key', async function (assert) {
    view.answer = {
      status: 200,
      attributes: withApprovals([
        operationWith('shared', [
          {
            slot: 'apiKey',
            kind: 'apiKey',
            state: 'key-rejected',
            share: { id: 'share-1', label: 'Team vendor' },
            viewerIsKeyOwner: false,
            keyOwner: COLLEAGUE,
            approvedAt: '2030-01-01T09:00:00.000Z',
            fix: 'swap-key',
          },
        ]),
      ]),
    };
    await openIsolated();
    await waitFor('[data-test-automation-key-approvals]', { timeout: 10000 });
    assert
      .dom('[data-test-automation-key-approval="shared"]')
      .includesText(
        `The service refused the shared key “Team vendor”. A realm administrator needs to replace the shared key with another key, or ${COLLEAGUE} needs to replace the key.`,
      );
    assert
      .dom('[data-test-automation-key-approval-fix="swap-key"]')
      .hasText('Replace the shared key');
    opened = [];
    await click('[data-test-automation-key-approval-fix="swap-key"]');
    await waitUntil(() => opened.length > 0, { timeout: 10000 });
    assert.true(opened[0].includes('/swap-key'), opened[0]);
    assert.deepEqual(openedFor(opened[0]), {
      realm: testRealmURL,
      share: 'share-1',
    });
  });

  test('a run’s event during the key check doesn’t drop the check', async function (assert) {
    let waitingSlot = {
      slot: 'userKey',
      kind: 'userKey',
      state: 'waiting',
      viewerIsKeyOwner: true,
      keyOwner: ME,
      fix: 'approve',
    };
    view.answer = {
      status: 200,
      attributes: withApprovals([operationWith('list', [waitingSlot])]),
    };
    await openIsolated();
    await waitFor('[data-test-automation-key-approval-state="waiting"]', {
      timeout: 10000,
    });

    function simulate(content: Record<string, unknown>) {
      view.mockMatrixUtils.simulateRemoteMessage(
        view.mockMatrixUtils.getRoomIdForRealmAndUser(testRealmURL, ME),
        testRealmInfo.realmUserId!,
        { automation: AUTOMATION, realmURL: testRealmURL, ...content },
        { type: APP_BOXEL_REALM_EVENT_TYPE },
      );
    }

    // The approval lands; the key check it sets off is slow.
    view.answer = {
      status: 200,
      attributes: withApprovals(
        [
          {
            ...operationWith('list', [
              {
                ...waitingSlot,
                state: 'approved',
                fix: undefined,
                approvedAt: '2030-01-01T09:00:00.000Z',
              },
            ]),
            state: 'approved',
          },
        ],
        { approved: true, state: 'active' },
      ),
    };
    let release!: () => void;
    view.holdKeyedReads = new Promise<void>((resolve) => (release = resolve));
    try {
      let before = view.askedKeyApprovals.length;
      simulate({ eventName: 'automation' });
      await waitUntil(() => view.askedKeyApprovals.length > before, {
        timeout: 10000,
      });
      // A run moves while the key check is still out: its read replaces
      // the keyed one, so it has to make the check itself.
      simulate({
        eventName: 'job',
        runId: 'run-live',
        state: 'running',
        step: 'script',
        milestone: null,
      });
      await waitUntil(() => view.askedKeyApprovals.length > before + 1, {
        timeout: 10000,
      });
      assert.true(
        view.askedKeyApprovals[view.askedKeyApprovals.length - 1],
        'the run’s read makes the key check the read it replaced still owed',
      );
    } finally {
      view.holdKeyedReads = undefined;
      release();
    }
    await waitFor('[data-test-automation-key-approval-state="approved"]', {
      timeout: 10000,
    });
    assert
      .dom('[data-test-automation-key-approval-state="waiting"]')
      .doesNotExist();
  });

  test('an approval that lands updates the section without a reload', async function (assert) {
    let waiting = withApprovals([
      operationWith('list', [
        {
          slot: 'userKey',
          kind: 'userKey',
          state: 'waiting',
          viewerIsKeyOwner: true,
          keyOwner: ME,
          fix: 'approve',
        },
      ]),
    ]);
    view.answer = { status: 200, attributes: waiting };
    await openIsolated();
    await waitFor('[data-test-automation-key-approval-state="waiting"]', {
      timeout: 10000,
    });

    view.answer = {
      status: 200,
      attributes: withApprovals(
        [
          {
            ...operationWith('list', [
              {
                slot: 'userKey',
                kind: 'userKey',
                state: 'approved',
                viewerIsKeyOwner: true,
                keyOwner: ME,
                approvedAt: '2030-01-01T09:00:00.000Z',
              },
            ]),
            state: 'approved',
          },
        ],
        { approved: true, state: 'active' },
      ),
    };
    view.mockMatrixUtils.simulateRemoteMessage(
      view.mockMatrixUtils.getRoomIdForRealmAndUser(testRealmURL, ME),
      testRealmInfo.realmUserId!,
      {
        eventName: 'automation',
        automation: AUTOMATION,
        realmURL: testRealmURL,
      },
      { type: APP_BOXEL_REALM_EVENT_TYPE },
    );
    await waitFor('[data-test-automation-key-approval-state="approved"]', {
      timeout: 10000,
    });
    assert.dom('[data-test-automation-key-approval-fix]').doesNotExist();
    assert.dom('[data-test-automation-state="On"]').exists();
  });
});
