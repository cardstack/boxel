import { module, test } from 'qunit';
import {
  click,
  fillIn,
  settled,
  triggerEvent,
  triggerKeyEvent,
  waitFor,
} from '@ember/test-helpers';

import { setupApplicationTest } from '@cardstack/host/tests/helpers/setup';
import {
  setupLocalIndexing,
  setupOnSave,
  testRealmURL,
  setupAcceptanceTestRealm,
  SYSTEM_CARD_FIXTURE_CONTENTS,
  visitOperatorMode,
  type TestContextWithSave,
} from '@cardstack/host/tests/helpers';
import { setupMockMatrix } from '@cardstack/host/tests/helpers/mock-matrix';

// @ts-expect-error import.meta is ESM, not CJS
const issueTrackerModule: string = new URL('./issue-tracker', import.meta.url)
  .href;

const projectId = `${testRealmURL}Projects/test-project`;
const boardId = `${testRealmURL}Boards/test-board`;

function makeIssue(
  issueId: string,
  status: string,
  filename: string,
): Record<string, Record<string, unknown>> {
  return {
    [filename]: {
      data: {
        type: 'card',
        attributes: { issueId, summary: `${issueId} issue`, status },
        relationships: { project: { links: { self: projectId } } },
        meta: { adoptsFrom: { module: issueTrackerModule, name: 'Issue' } },
      },
    },
  };
}

async function selectGroupBy(key: string) {
  await click('[data-test-group-by-selector] .ember-power-select-trigger');
  await waitFor('.ember-power-select-option');
  await click(`[data-test-group-by-option="${key}"]`);
}

function makeIssueWithFields(
  issueId: string,
  attrs: Record<string, unknown>,
  filename: string,
  extraRelationships: Record<string, unknown> = {},
): Record<string, Record<string, unknown>> {
  return {
    [filename]: {
      data: {
        type: 'card',
        attributes: { issueId, summary: `${issueId} issue`, ...attrs },
        relationships: {
          project: { links: { self: projectId } },
          ...extraRelationships,
        },
        meta: { adoptsFrom: { module: issueTrackerModule, name: 'Issue' } },
      },
    },
  };
}

function makeProject(
  issueStatusOptions?: { value: string; label: string; color?: string }[],
  opts?: {
    issueTypeOptions?: { value: string; label: string }[];
    issuePriorityOptions?: { value: string; label: string }[];
    projectStatusOptions?: { value: string; label: string }[];
  },
): Record<string, Record<string, unknown>> {
  return {
    'Projects/test-project.json': {
      data: {
        type: 'card',
        attributes: {
          projectCode: 'IT',
          projectName: 'Issue Tracker Test',
          projectStatus: 'active',
          ...(issueStatusOptions ? { issueStatusOptions } : {}),
          ...(opts?.issueTypeOptions
            ? { issueTypeOptions: opts.issueTypeOptions }
            : {}),
          ...(opts?.issuePriorityOptions
            ? { issuePriorityOptions: opts.issuePriorityOptions }
            : {}),
          ...(opts?.projectStatusOptions
            ? { projectStatusOptions: opts.projectStatusOptions }
            : {}),
        },
        meta: { adoptsFrom: { module: issueTrackerModule, name: 'Project' } },
      },
    },
  };
}

function makeBoard(
  columns?: {
    key: string;
    label: string | null;
    color: string | null;
    wipLimit: number | null;
    collapsed: boolean;
    sortOrder: number;
  }[],
  groupBy?: string,
): Record<string, Record<string, unknown>> {
  return {
    'Boards/test-board.json': {
      data: {
        type: 'card',
        attributes: {
          boardTitle: 'Test Board',
          ...(columns ? { columns } : {}),
          ...(groupBy !== undefined ? { groupBy } : {}),
        },
        relationships: { project: { links: { self: projectId } } },
        meta: {
          adoptsFrom: { module: issueTrackerModule, name: 'IssueTracker' },
        },
      },
    },
  };
}

export function runTests() {
  module('Issue Tracker | issue formats', function (hooks) {
    setupApplicationTest(hooks);
    setupLocalIndexing(hooks);
    setupOnSave(hooks);

    let mockMatrixUtils = setupMockMatrix(hooks, {
      loggedInAs: '@testuser:localhost',
      activeRealms: [testRealmURL],
    });

    hooks.beforeEach(async function () {
      await setupAcceptanceTestRealm({
        realmURL: testRealmURL,
        mockMatrixUtils,
        contents: {
          ...SYSTEM_CARD_FIXTURE_CONTENTS,
          ...makeProject(),
          ...makeIssueWithFields(
            'IT-1',
            { status: 'done' },
            'Issues/done-dependency.json',
          ),
          ...makeIssueWithFields(
            'IT-2',
            {
              status: 'in_progress',
              comments: [
                {
                  author: 'Test User',
                  body: 'A visible comment by default.',
                },
              ],
            },
            'Issues/sequenced-issue.json',
            {
              'blockedBy.0': {
                links: { self: `${testRealmURL}Issues/done-dependency` },
              },
            },
          ),
          ...makeIssueWithFields(
            'IT-3',
            { status: 'blocked' },
            'Issues/blocked-dependency.json',
          ),
          ...makeIssueWithFields(
            'IT-4',
            { status: 'backlog' },
            'Issues/blocked-consumer.json',
            {
              'blockedBy.0': {
                links: { self: `${testRealmURL}Issues/blocked-dependency` },
              },
            },
          ),
          ...makeBoard(),
        },
      });
    });

    test('comments and dependency details are expanded and labeled clearly by default', async function (assert) {
      let issueId = `${testRealmURL}Issues/sequenced-issue`;

      await visitOperatorMode({
        stacks: [[{ id: issueId, format: 'isolated' }]],
      });
      await waitFor('#comments');

      assert
        .dom('#comments')
        .hasAttribute('aria-expanded', 'true', 'isolated comments are open');
      assert
        .dom('#section-comments')
        .hasAttribute('aria-hidden', 'false', 'isolated comments are visible');
      assert
        .dom('[data-test-dependencies-heading]')
        .hasText('Depends On', 'isolated view describes normal dependencies');

      await visitOperatorMode({
        stacks: [[{ id: issueId, format: 'edit' }]],
      });
      await waitFor('[data-test-issue-edit]');

      assert
        .dom('#comments')
        .hasAttribute('aria-expanded', 'true', 'edit comments are open');
      assert
        .dom('#section-comments')
        .hasAttribute('aria-hidden', 'false', 'edit comments are visible');
      assert
        .dom('[data-test-dependencies-heading]')
        .hasText('Depends On', 'edit view describes normal dependencies');
    });

    test('fitted cards distinguish dependencies from blocked dependencies', async function (assert) {
      await visitOperatorMode({
        stacks: [[{ id: boardId, format: 'isolated' }]],
      });
      await waitFor('[data-test-dependency-label="IT-4"]');

      assert
        .dom('[data-test-dependency-label="IT-2"]')
        .hasText(
          'Depends on IT-1',
          'completed dependency is normal sequencing',
        );
      assert
        .dom('[data-test-blocked-dependency-dot="IT-2"]')
        .doesNotExist('normal dependency has no blocked warning');
      assert
        .dom('[data-test-dependency-label="IT-4"]')
        .hasText(
          'Blocked by IT-3',
          'a directly blocked dependency prevents the issue from proceeding',
        );
      assert
        .dom('[data-test-blocked-dependency-dot="IT-4"]')
        .exists('blocked dependency has a warning indicator');
    });
  });

  module('Issue Tracker | board interactions', function (hooks) {
    setupApplicationTest(hooks);
    setupLocalIndexing(hooks);
    setupOnSave(hooks);

    let mockMatrixUtils = setupMockMatrix(hooks, {
      loggedInAs: '@testuser:localhost',
      activeRealms: [testRealmURL],
    });

    // ── issue placement ───────────────────────────────────────────────────────
    module('issue placement', function (hooks) {
      hooks.beforeEach(async function () {
        await setupAcceptanceTestRealm({
          realmURL: testRealmURL,
          mockMatrixUtils,
          contents: {
            ...SYSTEM_CARD_FIXTURE_CONTENTS,
            ...makeProject(),
            ...makeIssue('IT-1', 'backlog', 'Issues/issue-backlog.json'),
            ...makeIssue(
              'IT-2',
              'in_progress',
              'Issues/issue-in-progress.json',
            ),
            ...makeIssue('IT-3', 'done', 'Issues/issue-done.json'),
            ...makeBoard(),
          },
        });
      });

      test('issues appear in the correct column based on status', async function (assert) {
        await visitOperatorMode({
          stacks: [[{ id: boardId, format: 'isolated' }]],
        });
        await waitFor('[data-test-issue-id]');

        assert.dom('[data-test-issue-tracker-card-count]').hasText('3 cards');
        assert
          .dom(`[data-kanban-column="backlog"] [data-test-issue-id]`)
          .hasText('IT-1', 'backlog issue is in the Backlog column');
        assert
          .dom(`[data-kanban-column="in_progress"] [data-test-issue-id]`)
          .hasText('IT-2', 'in-progress issue is in the In Progress column');
        assert
          .dom(`[data-kanban-column="done"] [data-test-issue-id]`)
          .hasText('IT-3', 'done issue is in the Done column');
      });

      test('"hide empty" toggle hides columns with no cards', async function (assert) {
        // backlog, in_progress, done have 1 card each; blocked and review are empty
        await visitOperatorMode({
          stacks: [[{ id: boardId, format: 'isolated' }]],
        });
        await waitFor('[data-test-issue-id]');

        assert
          .dom('[data-kanban-column]')
          .exists({ count: 5 }, 'all 5 status columns visible before toggle');

        await click('[data-test-hide-empty-switch]');

        assert
          .dom('[data-kanban-column]')
          .exists(
            { count: 3 },
            'only 3 non-empty columns visible after toggle',
          );
        assert
          .dom(`[data-kanban-column="blocked"]`)
          .doesNotExist('blocked column hidden');
        assert
          .dom(`[data-kanban-column="review"]`)
          .doesNotExist('review column hidden');
      });

      for (let format of ['isolated', 'edit'] as const) {
        test(`a click on the hide-empty text toggles the switch once in ${format} format`, async function (assert) {
          let text =
            '[data-test-hide-empty-field] [data-test-boxel-field-label]';
          await visitOperatorMode({ stacks: [[{ id: boardId, format }]] });
          await waitFor(text);

          await click(text);
          assert
            .dom('[data-test-hide-empty-switch]')
            .hasAttribute('aria-checked', 'true')
            .hasAria('label', 'Hide empty columns');

          await click(text);
          assert
            .dom('[data-test-hide-empty-switch]')
            .hasAttribute('aria-checked', 'false');
        });
      }

      test<TestContextWithSave>('collapsing a column updates the persisted collapsed state', async function (assert) {
        let savedBoardDocPromise = new Promise<any>((resolve) => {
          this.onSave((url, doc) => {
            if (url.href === boardId) {
              resolve(doc);
            }
          });
        });

        await visitOperatorMode({
          stacks: [[{ id: boardId, format: 'isolated' }]],
        });
        await waitFor('[data-test-issue-id]');

        assert.dom(`[data-kanban-column="backlog"]`).exists();

        await click(`[data-test-column-collapse-button="backlog"]`);
        await waitFor('[data-test-show-hidden-column="backlog"]');

        assert
          .dom(`[data-kanban-column="backlog"]`)
          .doesNotExist('backlog column is hidden after collapsing');
        assert
          .dom('[data-test-show-hidden-column="backlog"]')
          .exists('hidden tray contains the collapsed backlog column');

        let savedBoardDoc = await savedBoardDocPromise;
        let savedColumns = savedBoardDoc.data.attributes.columns;
        let backlogColumn = savedColumns.find(
          (column: { key: string }) => column.key === 'backlog',
        );

        assert.true(
          backlogColumn?.collapsed,
          'backlog collapsed state is persisted on the board model',
        );
      });

      test<TestContextWithSave>('sidebar visibility toggle persists collapsed state and can reveal the column again', async function (assert) {
        let savedBoardDocs: any[] = [];
        this.onSave((url, doc) => {
          if (url.href === boardId) {
            savedBoardDocs.push(doc);
          }
        });

        await visitOperatorMode({
          stacks: [[{ id: boardId, format: 'isolated' }]],
        });
        await waitFor('[data-test-issue-id]');

        await click('[data-test-configure-columns-btn]');
        await click('[data-test-col-config-toggle-visible="backlog"]');
        await waitFor('[data-test-show-hidden-column="backlog"]');

        assert
          .dom(`[data-kanban-column="backlog"]`)
          .doesNotExist(
            'backlog column is hidden after collapsing from the sidebar',
          );

        let collapsedSave = savedBoardDocs[savedBoardDocs.length - 1];
        let collapsedBacklog = collapsedSave.data.attributes.columns.find(
          (column: { key: string }) => column.key === 'backlog',
        );
        assert.true(
          collapsedBacklog?.collapsed,
          'sidebar collapse persists backlog as collapsed',
        );

        await click('[data-test-col-config-toggle-visible="backlog"]');
        await waitFor(`[data-kanban-column="backlog"]`);

        assert
          .dom(`[data-kanban-column="backlog"]`)
          .exists(
            'backlog column is shown again after revealing from the sidebar',
          );

        let revealedSave = savedBoardDocs[savedBoardDocs.length - 1];
        let revealedBacklog = revealedSave.data.attributes.columns.find(
          (column: { key: string }) => column.key === 'backlog',
        );
        assert.false(
          revealedBacklog?.collapsed,
          'sidebar reveal persists backlog as expanded',
        );
      });

      test('turning hide empty off reveals empty columns even if they were hidden from the sidebar', async function (assert) {
        await visitOperatorMode({
          stacks: [[{ id: boardId, format: 'isolated' }]],
        });
        await waitFor('[data-test-issue-id]');

        assert
          .dom(`[data-kanban-column="blocked"]`)
          .exists('blocked starts visible while hide-empty is off');

        await click('[data-test-configure-columns-btn]');
        await click('[data-test-col-config-toggle-visible="blocked"]');
        await waitFor('[data-test-show-hidden-column="blocked"]');

        assert
          .dom(`[data-kanban-column="blocked"]`)
          .doesNotExist('blocked is hidden after sidebar toggle');

        await click('[data-test-hide-empty-switch]');
        await click('[data-test-hide-empty-switch]');

        assert
          .dom(`[data-kanban-column="blocked"]`)
          .exists(
            'blocked is visible again after hide-empty is turned back off',
          );
      });

      test('sidebar visibility toggle is disabled for empty columns when hide-empty is on', async function (assert) {
        // backlog, in_progress, done have 1 card each; blocked and review are empty
        await visitOperatorMode({
          stacks: [[{ id: boardId, format: 'isolated' }]],
        });
        await waitFor('[data-test-issue-id]');

        await click('[data-test-configure-columns-btn]');

        assert
          .dom('[data-test-col-config-toggle-visible="blocked"]')
          .isNotDisabled('blocked toggle enabled while hide-empty is off');
        assert
          .dom('[data-test-col-config-toggle-visible="review"]')
          .isNotDisabled('review toggle enabled while hide-empty is off');
        assert
          .dom('[data-test-col-config-toggle-visible="backlog"]')
          .isNotDisabled(
            'non-empty backlog toggle enabled while hide-empty is off',
          );

        await click('[data-test-hide-empty-switch]');
        await waitFor('[data-test-hidden-columns]');

        assert
          .dom('[data-test-col-config-toggle-visible="blocked"]')
          .isDisabled(
            'blocked toggle disabled when hide-empty is on and column is empty',
          );
        assert
          .dom('[data-test-col-config-toggle-visible="review"]')
          .isDisabled(
            'review toggle disabled when hide-empty is on and column is empty',
          );
        assert
          .dom('[data-test-col-config-toggle-visible="backlog"]')
          .isNotDisabled(
            'non-empty backlog toggle stays enabled when hide-empty is on',
          );
      });

      test<TestContextWithSave>('turning hide-empty off uncollapses the previously-hidden empty columns', async function (assert) {
        let boardSaves: any[] = [];
        this.onSave((url, doc) => {
          if (url.href === boardId) {
            boardSaves.push(doc);
          }
        });

        await visitOperatorMode({
          stacks: [[{ id: boardId, format: 'isolated' }]],
        });
        await waitFor('[data-test-issue-id]');

        // Turn on hide-empty — blocked and review (empty) disappear
        await click('[data-test-hide-empty-switch]');
        await waitFor('[data-test-hidden-columns]');

        assert
          .dom('[data-test-hide-empty-switch]')
          .hasAttribute('aria-checked', 'true');

        // Turn hide-empty back off
        await click('[data-test-hide-empty-switch]');

        assert
          .dom('[data-test-hide-empty-switch]')
          .hasAttribute('aria-checked', 'false', 'switch is off');
        assert
          .dom('[data-kanban-column]')
          .exists({ count: 5 }, 'all columns visible again');
        assert
          .dom('[data-test-hidden-columns]')
          .doesNotExist('hidden tray gone');

        let lastSave = boardSaves[boardSaves.length - 1];
        let savedColumns = lastSave?.data.attributes.columns;
        let blockedColumn = savedColumns?.find(
          (c: { key: string }) => c.key === 'blocked',
        );
        let reviewColumn = savedColumns?.find(
          (c: { key: string }) => c.key === 'review',
        );
        assert.false(
          blockedColumn?.collapsed,
          'blocked column is no longer collapsed after turning off hide-empty',
        );
        assert.false(
          reviewColumn?.collapsed,
          'review column is no longer collapsed after turning off hide-empty',
        );
      });

      test('collapsing one column from the header leaves all other columns visible', async function (assert) {
        await visitOperatorMode({
          stacks: [[{ id: boardId, format: 'isolated' }]],
        });
        await waitFor('[data-test-issue-id]');

        assert.dom('[data-kanban-column]').exists({ count: 5 });

        await click(`[data-test-column-collapse-button="backlog"]`);
        await waitFor('[data-test-show-hidden-column="backlog"]');

        assert
          .dom('[data-kanban-column]')
          .exists({ count: 4 }, 'only the collapsed column is removed');
        assert
          .dom(`[data-kanban-column="backlog"]`)
          .doesNotExist('backlog is hidden');
        assert
          .dom(`[data-kanban-column="in_progress"]`)
          .exists('in_progress still visible');
        assert.dom(`[data-kanban-column="done"]`).exists('done still visible');
      });

      test('can hide a column from the header and reveal it from the sidebar, and vice versa', async function (assert) {
        await visitOperatorMode({
          stacks: [[{ id: boardId, format: 'isolated' }]],
        });
        await waitFor('[data-test-issue-id]');

        // Hide backlog from the column header
        await click(`[data-test-column-collapse-button="backlog"]`);
        await waitFor('[data-test-show-hidden-column="backlog"]');
        assert
          .dom(`[data-kanban-column="backlog"]`)
          .doesNotExist('backlog hidden via column header');

        // Reveal backlog from the sidebar toggle
        await click('[data-test-configure-columns-btn]');
        await click('[data-test-col-config-toggle-visible="backlog"]');
        await waitFor(`[data-kanban-column="backlog"]`);
        assert
          .dom(`[data-kanban-column="backlog"]`)
          .exists('backlog revealed via sidebar toggle');

        // Hide in-progress from the sidebar toggle
        await click('[data-test-col-config-toggle-visible="in_progress"]');
        await waitFor('[data-test-show-hidden-column="in_progress"]');
        assert
          .dom(`[data-kanban-column="in_progress"]`)
          .doesNotExist('in-progress hidden via sidebar toggle');

        // Reveal in-progress from the hidden-columns tray in the header
        await click('[data-test-show-hidden-column="in_progress"]');
        await waitFor(`[data-kanban-column="in_progress"]`);
        assert
          .dom(`[data-kanban-column="in_progress"]`)
          .exists('in-progress revealed via hidden-columns tray');
        assert.dom('[data-test-hidden-columns]').doesNotExist('tray gone');
      });

      test('after hiding columns from both header and sidebar, hide-empty toggle is on; turning it off reveals only the empty-hidden columns', async function (assert) {
        await visitOperatorMode({
          stacks: [[{ id: boardId, format: 'isolated' }]],
        });
        await waitFor('[data-test-issue-id]');

        // Turn on hide-empty — blocked (col 2) and review (col 3) are empty
        await click('[data-test-hide-empty-switch]');
        await waitFor('[data-test-hidden-columns]');

        assert
          .dom('[data-test-hide-empty-switch]')
          .hasAttribute('aria-checked', 'true', 'switch is on');
        assert
          .dom('[data-kanban-column]')
          .exists({ count: 3 }, 'two empty columns hidden');

        // Also collapse backlog from the column header
        await click(`[data-test-column-collapse-button="backlog"]`);
        await waitFor('[data-test-hidden-column-count]');
        assert
          .dom('[data-test-hidden-column-count]')
          .hasText('3', '3 columns hidden total');

        // Also collapse in-progress from the sidebar
        await click('[data-test-configure-columns-btn]');
        await click('[data-test-col-config-toggle-visible="in_progress"]');
        await waitFor('[data-test-show-hidden-column="in_progress"]');
        assert
          .dom('[data-test-hidden-column-count]')
          .hasText('4', '4 columns hidden total');

        // Switch must still appear ON
        assert
          .dom('[data-test-hide-empty-switch]')
          .hasAttribute('aria-checked', 'true', 'switch still on');

        // Turn off hide-empty — reveals only the empty-hidden columns
        await click('[data-test-hide-empty-switch]');

        assert
          .dom('[data-test-hide-empty-switch]')
          .hasAttribute('aria-checked', 'false', 'switch now off');
        assert
          .dom(`[data-kanban-column="blocked"]`)
          .exists('blocked is visible again (was empty-hidden)');
        assert
          .dom(`[data-kanban-column="review"]`)
          .exists('review is visible again (was empty-hidden)');
        assert
          .dom(`[data-kanban-column="backlog"]`)
          .doesNotExist(
            'backlog stays hidden (was manually collapsed, has cards)',
          );
        assert
          .dom(`[data-kanban-column="in_progress"]`)
          .doesNotExist(
            'in-progress stays hidden (was manually collapsed, has cards)',
          );
      });
    });

    // ── column config sync ────────────────────────────────────────────────────
    module('column config sync', function (hooks) {
      hooks.beforeEach(async function () {
        await setupAcceptanceTestRealm({
          realmURL: testRealmURL,
          mockMatrixUtils,
          contents: {
            ...SYSTEM_CARD_FIXTURE_CONTENTS,
            ...makeProject([
              { value: 'todo', label: 'To Do' },
              { value: 'doing', label: 'Doing' },
              { value: 'done', label: 'Done' },
            ]),
            ...makeBoard(),
          },
        });
      });

      test<TestContextWithSave>('renaming a column in the sidebar updates the matching project issueStatusOption label, and recoloring updates its color', async function (assert) {
        let savedBoardDocs: any[] = [];
        let savedProjectDocs: any[] = [];
        this.onSave((url, doc) => {
          if (url.href === boardId) savedBoardDocs.push(doc);
          if (url.href === projectId) savedProjectDocs.push(doc);
        });

        await visitOperatorMode({
          stacks: [
            [{ id: boardId, format: 'isolated' }],
            [{ id: projectId, format: 'isolated' }],
          ],
        });
        await waitFor('[data-kanban-column]');
        await waitFor('[data-test-operator-mode-stack="1"]');

        // Open sidebar and rename "To Do" → "Planning"
        await click('[data-test-configure-columns-btn]');
        await fillIn('[data-test-col-config-label="todo"]', 'Planning');

        let afterLabelDoc = savedBoardDocs[savedBoardDocs.length - 1];
        let columnsAfterRename = afterLabelDoc?.data?.attributes?.columns;
        let todoColumn = columnsAfterRename?.find(
          (c: { key: string }) => c.key === 'todo',
        );
        assert.strictEqual(
          todoColumn?.label,
          'Planning',
          'board column label updated to match sidebar rename',
        );
        let doingColumn = columnsAfterRename?.find(
          (c: { key: string }) => c.key === 'doing',
        );
        assert.strictEqual(
          doingColumn?.label,
          'Doing',
          'other column labels unchanged',
        );

        // Recolor the first column and verify the board column color syncs
        let colorInput = document.querySelector(
          '[data-test-col-config-color="todo"]',
        ) as HTMLInputElement;
        colorInput.value = '#ff0000';
        await triggerEvent(colorInput, 'input');

        let afterColorDoc = savedBoardDocs[savedBoardDocs.length - 1];
        let columnsAfterRecolor = afterColorDoc?.data?.attributes?.columns;
        let todoColumnAfterRecolor = columnsAfterRecolor?.find(
          (c: { key: string }) => c.key === 'todo',
        );
        assert.strictEqual(
          todoColumnAfterRecolor?.color,
          '#ff0000',
          'board column color updated to match sidebar recolor',
        );
        assert.strictEqual(
          todoColumnAfterRecolor?.label,
          'Planning',
          'label is preserved after recolor',
        );

        // The project card is open in the second stack — verify its
        // issueStatusOptions were synced and saved.
        let projectDoc = savedProjectDocs[savedProjectDocs.length - 1];
        let projectOptions = projectDoc?.data?.attributes?.issueStatusOptions;
        assert.strictEqual(
          projectOptions?.[0]?.label,
          'Planning',
          'project issueStatusOption label synced and persisted',
        );
        assert.strictEqual(
          projectOptions?.[0]?.color,
          '#ff0000',
          'project issueStatusOption color synced and persisted',
        );
      });
      test<TestContextWithSave>('reordering a column in the sidebar persists the new order and is respected on reload', async function (assert) {
        let savedBoardDocs: any[] = [];
        this.onSave((url, doc) => {
          if (url.href === boardId) savedBoardDocs.push(doc);
        });

        await visitOperatorMode({
          stacks: [[{ id: boardId, format: 'isolated' }]],
        });
        await waitFor('[data-kanban-column]');

        await click('[data-test-configure-columns-btn]');
        await click('[data-test-move-col-down-btn="todo"]');

        let savedDoc = savedBoardDocs[savedBoardDocs.length - 1];
        let savedColumns = savedDoc?.data?.attributes?.columns;
        assert.strictEqual(
          savedColumns?.[0]?.key,
          'doing',
          'doing is first in saved columns after reorder',
        );
        assert.strictEqual(
          savedColumns?.[1]?.key,
          'todo',
          'todo moved to second position in saved columns',
        );
        assert.strictEqual(
          savedColumns?.[0]?.sortOrder,
          1,
          'doing sortOrder updated to 1',
        );
        assert.strictEqual(
          savedColumns?.[1]?.sortOrder,
          2,
          'todo sortOrder updated to 2',
        );
        assert.strictEqual(
          savedColumns?.[2]?.sortOrder,
          3,
          'done sortOrder unchanged at 3',
        );

        // Reload the board and verify the stored order is respected
        await visitOperatorMode({
          stacks: [[{ id: boardId, format: 'isolated' }]],
        });
        await waitFor('[data-kanban-column]');

        let colEls = document.querySelectorAll('[data-kanban-column]');
        assert.strictEqual(
          colEls[0]?.getAttribute('data-kanban-column'),
          'doing',
          'doing appears first after reload',
        );
        assert.strictEqual(
          colEls[1]?.getAttribute('data-kanban-column'),
          'todo',
          'todo appears second after reload',
        );
      });

      test<TestContextWithSave>('changing the WIP limit in the sidebar persists to the board', async function (assert) {
        let savedBoardDocs: any[] = [];
        this.onSave((url, doc) => {
          if (url.href === boardId) savedBoardDocs.push(doc);
        });

        await visitOperatorMode({
          stacks: [[{ id: boardId, format: 'isolated' }]],
        });
        await waitFor('[data-kanban-column]');

        await click('[data-test-configure-columns-btn]');
        await fillIn('[data-test-col-config-wip="todo"]', '3');

        let savedDoc = savedBoardDocs[savedBoardDocs.length - 1];
        let savedColumns = savedDoc?.data?.attributes?.columns;
        let todoColumn = savedColumns?.find(
          (c: { key: string }) => c.key === 'todo',
        );
        assert.strictEqual(
          todoColumn?.wipLimit,
          3,
          'todo WIP limit persisted as 3',
        );

        let doingColumn = savedColumns?.find(
          (c: { key: string }) => c.key === 'doing',
        );
        assert.strictEqual(
          doingColumn?.wipLimit,
          0,
          'other column WIP limits unchanged',
        );
      });
    });

    // ── column config with non-status groupBy ────────────────────────────────
    module('column config with non-status groupBy', function (hooks) {
      hooks.beforeEach(async function () {
        await setupAcceptanceTestRealm({
          realmURL: testRealmURL,
          mockMatrixUtils,
          contents: {
            ...SYSTEM_CARD_FIXTURE_CONTENTS,
            ...makeProject(),
            // IT-1 has a priority so it lands in a real column
            ...makeIssueWithFields(
              'IT-1',
              { status: 'backlog', priority: 'high' },
              'Issues/issue-1.json',
            ),
            // IT-2 has no priority, which triggers the Uncategorized column
            ...makeIssueWithFields(
              'IT-2',
              { status: 'done' },
              'Issues/issue-2.json',
            ),
            ...makeBoard(undefined, 'priority'),
          },
        });
      });

      test<TestContextWithSave>('collapsing a column persists collapsed state and does not save the Uncategorized column', async function (assert) {
        let savedBoardDocs: any[] = [];
        this.onSave((url, doc) => {
          if (url.href === boardId) savedBoardDocs.push(doc);
        });

        await visitOperatorMode({
          stacks: [[{ id: boardId, format: 'isolated' }]],
        });
        await waitFor('[data-kanban-column]');

        assert
          .dom('[data-kanban-column="uncategorized"]')
          .exists(
            'Uncategorized column is present because IT-2 has no priority',
          );

        await click('[data-test-column-collapse-button="high"]');
        await waitFor('[data-test-show-hidden-column="high"]');

        let savedDoc = savedBoardDocs[savedBoardDocs.length - 1];
        let savedColumns = savedDoc?.data?.attributes?.columns;

        let highColumn = savedColumns?.find(
          (c: { key: string }) => c.key === 'high',
        );
        assert.true(
          highColumn?.collapsed,
          'high column collapsed state is persisted',
        );

        assert.false(
          savedColumns?.some((c: { key: string }) => c.key === 'uncategorized'),
          'Uncategorized column is not persisted in model.columns',
        );
      });

      test<TestContextWithSave>('renaming a priority column persists the label and survives a re-render', async function (assert) {
        let savedBoardDocs: any[] = [];
        this.onSave((url, doc) => {
          if (url.href === boardId) savedBoardDocs.push(doc);
        });

        await visitOperatorMode({
          stacks: [[{ id: boardId, format: 'isolated' }]],
        });
        await waitFor('[data-kanban-column]');

        await click('[data-test-configure-columns-btn]');
        await fillIn('[data-test-col-config-label="high"]', 'Urgent');

        let savedDoc = savedBoardDocs[savedBoardDocs.length - 1];
        let savedColumns = savedDoc?.data?.attributes?.columns;

        assert.strictEqual(
          savedColumns?.find((c: { key: string }) => c.key === 'high')?.label,
          'Urgent',
          'renamed label is persisted on the board model',
        );
        assert.false(
          savedColumns?.some((c: { key: string }) => c.key === 'uncategorized'),
          'Uncategorized is excluded from saved columns, so storedMatchesCurrent stays true on re-render',
        );

        // Trigger a re-render by visiting again — if storedMatchesCurrent were
        // broken the columns getter would rebuild from issuePriorityOptions and
        // the label would revert to 'High'.
        await visitOperatorMode({
          stacks: [[{ id: boardId, format: 'isolated' }]],
        });
        await waitFor('[data-kanban-column]');

        await click('[data-test-configure-columns-btn]');
        assert
          .dom('[data-test-col-config-label="high"]')
          .hasValue('Urgent', 'renamed label survives a re-render');
      });

      test('clicking the column header hide button hides the Uncategorized column', async function (assert) {
        await visitOperatorMode({
          stacks: [[{ id: boardId, format: 'isolated' }]],
        });
        await waitFor('[data-kanban-column="uncategorized"]');

        await click('[data-test-column-collapse-button="uncategorized"]');
        await waitFor('[data-test-show-hidden-column="uncategorized"]');

        assert
          .dom('[data-kanban-column="uncategorized"]')
          .doesNotExist(
            'Uncategorized column is hidden after clicking collapse',
          );
        assert
          .dom('[data-test-show-hidden-column="uncategorized"]')
          .exists('Uncategorized appears in the hidden-columns tray');
      });

      test('clicking the hidden-columns tray reveals the Uncategorized column again', async function (assert) {
        await visitOperatorMode({
          stacks: [[{ id: boardId, format: 'isolated' }]],
        });
        await waitFor('[data-kanban-column="uncategorized"]');

        await click('[data-test-column-collapse-button="uncategorized"]');
        await waitFor('[data-test-show-hidden-column="uncategorized"]');

        await click('[data-test-show-hidden-column="uncategorized"]');
        await waitFor('[data-kanban-column="uncategorized"]');

        assert
          .dom('[data-kanban-column="uncategorized"]')
          .exists('Uncategorized column is visible again after revealing');
        assert
          .dom('[data-test-hidden-columns]')
          .doesNotExist('hidden-columns tray is gone');
      });
    });

    // ── unknown status ────────────────────────────────────────────────────────
    module('unknown status', function (hooks) {
      hooks.beforeEach(async function () {
        await setupAcceptanceTestRealm({
          realmURL: testRealmURL,
          mockMatrixUtils,
          contents: {
            ...SYSTEM_CARD_FIXTURE_CONTENTS,
            ...makeProject(),
            ...makeIssue('IT-1', 'unknown_xyz', 'Issues/issue-unknown.json'),
            ...makeBoard(),
          },
        });
      });

      test('issue with unrecognised status is placed in the Backlog column', async function (assert) {
        await visitOperatorMode({
          stacks: [[{ id: boardId, format: 'isolated' }]],
        });
        await waitFor('[data-test-issue-id]');

        assert
          .dom('[data-kanban-column="uncategorized"]')
          .doesNotExist('no Uncategorized column for status groupBy');
        assert
          .dom('[data-kanban-column="backlog"]')
          .exists('Backlog column is present');
        assert
          .dom('[data-kanban-column="backlog"] [data-test-issue-id]')
          .hasText('IT-1', 'card with unknown status is placed in Backlog');
      });
    });

    // ── custom project columns ────────────────────────────────────────────────
    module('custom project status options', function (hooks) {
      hooks.beforeEach(async function () {
        await setupAcceptanceTestRealm({
          realmURL: testRealmURL,
          mockMatrixUtils,
          contents: {
            ...SYSTEM_CARD_FIXTURE_CONTENTS,
            ...makeProject([
              { value: 'todo', label: 'To Do' },
              { value: 'doing', label: 'Doing' },
              { value: 'done', label: 'Done' },
            ]),
            ...makeIssue('IT-1', 'todo', 'Issues/issue-todo.json'),
            ...makeIssue('IT-2', 'done', 'Issues/issue-done.json'),
            ...makeBoard(),
          },
        });
      });

      test('board columns are driven by project issueStatusOptions', async function (assert) {
        await visitOperatorMode({
          stacks: [[{ id: boardId, format: 'isolated' }]],
        });
        await waitFor('[data-test-issue-id]');

        assert
          .dom('[data-kanban-column]')
          .exists({ count: 3 }, 'exactly 3 custom columns rendered');
        assert
          .dom('[data-kanban-column="todo"] [data-test-issue-id]')
          .hasText('IT-1', 'IT-1 in first custom column (todo)');
        assert
          .dom('[data-kanban-column="done"] [data-test-issue-id]')
          .hasText('IT-2', 'IT-2 in last custom column (done)');
      });
    });

    // ── status edit from issue view ───────────────────────────────────────────
    module('status edit from issue view', function (hooks) {
      hooks.beforeEach(async function () {
        await setupAcceptanceTestRealm({
          realmURL: testRealmURL,
          mockMatrixUtils,
          contents: {
            ...SYSTEM_CARD_FIXTURE_CONTENTS,
            ...makeProject(),
            ...makeIssue('IT-1', 'backlog', 'Issues/issue-backlog.json'),
            ...makeBoard(),
          },
        });
      });

      test('editing status in the issue view moves the card to the new column', async function (assert) {
        await visitOperatorMode({
          stacks: [[{ id: boardId, format: 'isolated' }]],
        });
        await waitFor('[data-test-issue-id]');

        assert
          .dom(`[data-kanban-column="backlog"] [data-test-issue-id]`)
          .hasText('IT-1', 'IT-1 starts in backlog');

        await click(`[data-test-card="${testRealmURL}Issues/issue-backlog"]`);
        await waitFor('[data-test-stack-card-index="1"]');
        await click('[data-test-stack-card-index="1"] [data-test-edit-button]');
        await waitFor('[data-test-issue-edit]');
        await click(
          '[data-test-issue-edit-status] .ember-power-select-trigger',
        );
        await waitFor('.ember-power-select-option');

        let inProgressOption = Array.from(
          document.querySelectorAll('.ember-power-select-option'),
        ).find((el) => el.textContent?.includes('In Progress'));
        await click(inProgressOption as HTMLElement);

        assert
          .dom(
            `[data-test-stack-card-index="0"] [data-kanban-column="in_progress"] [data-test-issue-id]`,
          )
          .hasText('IT-1', 'IT-1 moved to In Progress after status edit');
        assert
          .dom(
            `[data-test-stack-card-index="0"] [data-kanban-column="backlog"] [data-test-issue-id]`,
          )
          .doesNotExist('IT-1 no longer in backlog');
      });
    });

    // ── keyboard drag ─────────────────────────────────────────────────────────
    module('keyboard drag', function (hooks) {
      hooks.beforeEach(async function () {
        await setupAcceptanceTestRealm({
          realmURL: testRealmURL,
          mockMatrixUtils,
          contents: {
            ...SYSTEM_CARD_FIXTURE_CONTENTS,
            ...makeProject(),
            ...makeIssue('IT-1', 'backlog', 'Issues/issue-backlog-1.json'),
            ...makeIssue('IT-2', 'backlog', 'Issues/issue-backlog-2.json'),
            ...makeBoard(),
          },
        });
      });

      test<TestContextWithSave>('moving a card to another column updates its status', async function (assert) {
        let savedIssueDocs: any[] = [];
        this.onSave((url, doc) => {
          if (url.href === `${testRealmURL}Issues/issue-backlog-1`) {
            savedIssueDocs.push(doc);
          }
        });

        await visitOperatorMode({
          stacks: [[{ id: boardId, format: 'isolated' }]],
        });
        await waitFor('[data-test-issue-id]');

        assert
          .dom(`[data-kanban-column="backlog"] [data-test-issue-id]`)
          .hasText('IT-1', 'IT-1 starts in backlog');

        await triggerKeyEvent('[data-card-index="0"]', 'keydown', ' ');
        await triggerKeyEvent(
          '[data-test-kanban-board]',
          'keydown',
          'ArrowRight',
        );
        await triggerKeyEvent('[data-test-kanban-board]', 'keydown', ' ');

        assert
          .dom(`[data-kanban-column="in_progress"] [data-test-issue-id]`)
          .hasText('IT-1', 'IT-1 moved to In Progress column');
        assert
          .dom(`[data-kanban-column="backlog"] [data-test-issue-id="IT-1"]`)
          .doesNotExist('IT-1 no longer in backlog');

        let savedIssueDoc = savedIssueDocs[savedIssueDocs.length - 1];
        assert.strictEqual(
          savedIssueDoc?.data?.attributes?.status,
          'in_progress',
          'issue status is persisted as in_progress',
        );
      });

      test('moving a card down within the same column reorders it', async function (assert) {
        await visitOperatorMode({
          stacks: [[{ id: boardId, format: 'isolated' }]],
        });
        await waitFor('[data-test-issue-id]');

        let backlogIds = () =>
          [
            ...document.querySelectorAll(
              '[data-kanban-column="backlog"] [data-test-issue-id]',
            ),
          ].map((el) => el.textContent?.trim());

        assert.deepEqual(
          backlogIds(),
          ['IT-1', 'IT-2'],
          'IT-1 appears before IT-2 initially',
        );

        await triggerKeyEvent('[data-card-index="0"]', 'keydown', ' ');
        await triggerKeyEvent(
          '[data-test-kanban-board]',
          'keydown',
          'ArrowDown',
        );
        await triggerKeyEvent('[data-test-kanban-board]', 'keydown', ' ');

        assert.deepEqual(
          backlogIds(),
          ['IT-2', 'IT-1'],
          'IT-2 appears before IT-1 after moving IT-1 down',
        );
      });
    });

    // ── add card button ───────────────────────────────────────────────────────
    module('"add card" button', function (hooks) {
      hooks.beforeEach(async function () {
        await setupAcceptanceTestRealm({
          realmURL: testRealmURL,
          mockMatrixUtils,
          contents: {
            ...SYSTEM_CARD_FIXTURE_CONTENTS,
            ...makeProject(),
            ...makeBoard(),
          },
        });
      });

      test('creates a new Issue in selected column', async function (assert) {
        await visitOperatorMode({
          stacks: [[{ id: boardId, format: 'isolated' }]],
        });
        await waitFor('[data-kanban-column]');

        assert.dom('[data-test-issue-tracker-card]').doesNotExist();

        await click(`[data-test-column-add-button="in_progress"]`);
        await waitFor('[data-test-stack-card-index="1"]');

        assert
          .dom('[data-test-stack-card-index="1"] [data-test-issue-edit]')
          .exists('new Issue opened in edit mode');

        await fillIn('[data-test-summary-field] input', 'Issue 1');
        await click('[data-test-close-button]');

        assert.dom('[data-test-issue-tracker-card]').exists({ count: 1 });
        assert
          .dom(
            `[data-kanban-column="in_progress"] [data-test-issue-tracker-card="0"]`,
          )
          .containsText('Issue 1');
      });
    });

    // ── autoplace fallback ────────────────────────────────────────────────────
    module('autoplace fallback', function (hooks) {
      hooks.beforeEach(async function () {
        await setupAcceptanceTestRealm({
          realmURL: testRealmURL,
          mockMatrixUtils,
          contents: {
            ...SYSTEM_CARD_FIXTURE_CONTENTS,
            ...makeProject(),
            ...makeIssue(
              'IT-99',
              'nonexistent_status',
              'Issues/issue-unknown.json',
            ),
            ...makeBoard(),
          },
        });
      });

      test('a card with an unknown status is placed in the Backlog column', async function (assert) {
        await visitOperatorMode({
          stacks: [[{ id: boardId, format: 'isolated' }]],
        });
        await waitFor('[data-test-issue-id]');

        assert
          .dom('[data-kanban-column="uncategorized"]')
          .doesNotExist('no Uncategorized column for status groupBy');
        assert
          .dom('[data-kanban-column="backlog"]')
          .exists('Backlog column is present');
        assert
          .dom('[data-kanban-column="backlog"] [data-test-issue-id]')
          .hasText('IT-99', 'card with unknown status is placed in Backlog');
      });
    });

    // ── group by ──────────────────────────────────────────────────────────────
    module('group by', function () {
      module('groupBy=priority', function (hooks) {
        hooks.beforeEach(async function () {
          await setupAcceptanceTestRealm({
            realmURL: testRealmURL,
            mockMatrixUtils,
            contents: {
              ...SYSTEM_CARD_FIXTURE_CONTENTS,
              ...makeProject(),
              ...makeIssueWithFields(
                'IT-1',
                { status: 'backlog', priority: 'critical' },
                'Issues/issue-1.json',
              ),
              ...makeIssueWithFields(
                'IT-2',
                { status: 'in_progress', priority: 'medium' },
                'Issues/issue-2.json',
              ),
              ...makeIssueWithFields(
                'IT-3',
                { status: 'done' },
                'Issues/issue-3.json',
              ),
              ...makeBoard(undefined, 'priority'),
            },
          });
        });

        test('columns are the four priority options', async function (assert) {
          await visitOperatorMode({
            stacks: [[{ id: boardId, format: 'isolated' }]],
          });
          await waitFor('[data-kanban-column]');
          // 4 priority columns + 1 Uncategorized (IT-3 has no priority)
          assert
            .dom('[data-kanban-column]')
            .exists(
              { count: 5 },
              '4 priority columns + Uncategorized rendered',
            );
          assert.dom('[data-kanban-column="critical"]').exists();
          assert.dom('[data-kanban-column="high"]').exists();
          assert.dom('[data-kanban-column="medium"]').exists();
          assert.dom('[data-kanban-column="low"]').exists();
          assert.dom('[data-kanban-column="uncategorized"]').exists();
        });

        test('cards are placed in their priority column; cards with no priority land in Uncategorized', async function (assert) {
          await visitOperatorMode({
            stacks: [[{ id: boardId, format: 'isolated' }]],
          });
          await waitFor('[data-test-issue-id]');

          assert
            .dom('[data-kanban-column="critical"] [data-test-issue-id]')
            .hasText('IT-1', 'IT-1 is in the critical column');
          assert
            .dom('[data-kanban-column="medium"] [data-test-issue-id]')
            .hasText('IT-2', 'IT-2 is in the medium column');
          assert
            .dom('[data-kanban-column="uncategorized"]')
            .exists('Uncategorized column appears for cards with no priority');
          assert
            .dom('[data-kanban-column="uncategorized"] [data-test-issue-id]')
            .hasText(
              'IT-3',
              'IT-3 with no priority is placed in Uncategorized',
            );
          assert
            .dom('[data-kanban-column="critical"] [data-test-issue-id="IT-3"]')
            .doesNotExist('IT-3 is not placed in the first regular column');
        });

        test<TestContextWithSave>('dragging a card into Uncategorized clears its priority field', async function (assert) {
          let savedIssueDocs: any[] = [];
          this.onSave((url, doc) => {
            if (url.href === `${testRealmURL}Issues/issue-1`) {
              savedIssueDocs.push(doc);
            }
          });

          await visitOperatorMode({
            stacks: [[{ id: boardId, format: 'isolated' }]],
          });
          await waitFor('[data-test-issue-id]');

          assert
            .dom('[data-kanban-column="critical"] [data-test-issue-id]')
            .hasText('IT-1', 'IT-1 starts in critical');

          // critical → high → medium → low → uncategorized
          await triggerKeyEvent('[data-card-index="0"]', 'keydown', ' ');
          for (let i = 0; i < 4; i++) {
            await triggerKeyEvent(
              '[data-test-kanban-board]',
              'keydown',
              'ArrowRight',
            );
          }
          await triggerKeyEvent('[data-test-kanban-board]', 'keydown', ' ');

          assert
            .dom('[data-kanban-column="uncategorized"] [data-test-issue-id]')
            .includesText('IT-1', 'IT-1 is now in the Uncategorized column');
          assert
            .dom('[data-kanban-column="critical"] [data-test-issue-id="IT-1"]')
            .doesNotExist('IT-1 is no longer in the critical column');

          let savedDoc = savedIssueDocs[savedIssueDocs.length - 1];
          assert.strictEqual(
            savedDoc?.data?.attributes?.priority,
            null,
            'priority field is cleared when card is moved to Uncategorized',
          );
        });
      });

      module('groupBy=issueType', function (hooks) {
        hooks.beforeEach(async function () {
          await setupAcceptanceTestRealm({
            realmURL: testRealmURL,
            mockMatrixUtils,
            contents: {
              ...SYSTEM_CARD_FIXTURE_CONTENTS,
              ...makeProject(),
              ...makeIssueWithFields(
                'IT-1',
                { status: 'backlog', issueType: 'feature' },
                'Issues/issue-feature.json',
              ),
              ...makeIssueWithFields(
                'IT-2',
                { status: 'in_progress', issueType: 'bug' },
                'Issues/issue-bug.json',
              ),
              ...makeBoard(undefined, 'issueType'),
            },
          });
        });

        test('all twelve issue-type columns are rendered and cards appear in the correct column', async function (assert) {
          await visitOperatorMode({
            stacks: [[{ id: boardId, format: 'isolated' }]],
          });
          await waitFor('[data-test-issue-id]');

          assert
            .dom('[data-kanban-column]')
            .exists({ count: 12 }, 'exactly 12 issue type columns rendered');
          assert.dom('[data-kanban-column="bootstrap"]').exists();
          assert.dom('[data-kanban-column="feature"]').exists();
          assert.dom('[data-kanban-column="adjustment"]').exists();
          assert.dom('[data-kanban-column="bug"]').exists();
          assert.dom('[data-kanban-column="task"]').exists();
          assert.dom('[data-kanban-column="research"]').exists();
          assert.dom('[data-kanban-column="infrastructure"]').exists();
          assert.dom('[data-kanban-column="analysis"]').exists();
          assert.dom('[data-kanban-column="design"]').exists();
          assert.dom('[data-kanban-column="hardening"]').exists();
          assert.dom('[data-kanban-column="enhancement"]').exists();
          assert.dom('[data-kanban-column="defect"]').exists();
          assert
            .dom('[data-kanban-column="feature"] [data-test-issue-id]')
            .hasText('IT-1', 'IT-1 is in the feature column');
          assert
            .dom('[data-kanban-column="bug"] [data-test-issue-id]')
            .hasText('IT-2', 'IT-2 is in the bug column');
        });
      });

      module('groupBy=issueType with saved columns', function (hooks) {
        hooks.beforeEach(async function () {
          await setupAcceptanceTestRealm({
            realmURL: testRealmURL,
            mockMatrixUtils,
            contents: {
              ...SYSTEM_CARD_FIXTURE_CONTENTS,
              ...makeProject(),
              ...makeIssueWithFields(
                'IT-1',
                { status: 'backlog', issueType: 'design' },
                'Issues/issue-design.json',
              ),
              ...makeIssueWithFields(
                'IT-2',
                { status: 'backlog', issueType: 'feature' },
                'Issues/issue-feature.json',
              ),
              ...makeBoard(
                ['bootstrap', 'feature'].map((key, i) => ({
                  key,
                  label: key,
                  color: null,
                  wipLimit: null,
                  collapsed: false,
                  sortOrder: i + 1,
                })),
                'issueType',
              ),
            },
          });
        });

        test('an issue whose type has no saved column is Uncategorized, not in the first column', async function (assert) {
          await visitOperatorMode({
            stacks: [[{ id: boardId, format: 'isolated' }]],
          });
          await waitFor('[data-test-issue-id]');

          assert
            .dom('[data-kanban-column="uncategorized"] [data-test-issue-id]')
            .hasText('IT-1');
          assert
            .dom('[data-kanban-column="bootstrap"] [data-test-issue-id]')
            .doesNotExist();
        });

        test<TestContextWithSave>('moving a card keeps the type of the Uncategorized ones', async function (assert) {
          let savedTypes: Record<string, unknown> = {};
          this.onSave((url, doc: any) => {
            if (url.href.startsWith(`${testRealmURL}Issues/`)) {
              savedTypes[url.href.slice(testRealmURL.length)] =
                doc.data.attributes.issueType;
            }
          });
          await visitOperatorMode({
            stacks: [[{ id: boardId, format: 'isolated' }]],
          });
          await waitFor('[data-test-issue-id]');

          let card = document
            .querySelector(
              '[data-kanban-column="feature"] [data-test-issue-id]',
            )!
            .closest('[data-card-index]')!;
          await triggerKeyEvent(card, 'keydown', ' ');
          await triggerKeyEvent(
            '[data-test-kanban-board]',
            'keydown',
            'ArrowLeft',
          );
          await triggerKeyEvent('[data-test-kanban-board]', 'keydown', ' ');

          assert
            .dom('[data-kanban-column="bootstrap"] [data-test-issue-id]')
            .hasText('IT-2');
          assert.deepEqual(savedTypes, { 'Issues/issue-feature': 'bootstrap' });
        });
      });

      module('groupBy=status with saved columns', function (hooks) {
        hooks.beforeEach(async function () {
          await setupAcceptanceTestRealm({
            realmURL: testRealmURL,
            mockMatrixUtils,
            contents: {
              ...SYSTEM_CARD_FIXTURE_CONTENTS,
              ...makeProject(),
              ...makeIssueWithFields(
                'IT-1',
                { status: 'blocked', issueType: 'feature' },
                'Issues/issue-blocked.json',
              ),
              ...makeIssueWithFields(
                'IT-2',
                { status: 'in_progress', issueType: 'feature' },
                'Issues/issue-in-progress.json',
              ),
              ...makeBoard(
                ['backlog', 'in_progress', 'done'].map((key, i) => ({
                  key,
                  label: key,
                  color: null,
                  wipLimit: null,
                  collapsed: false,
                  sortOrder: i + 1,
                })),
                'status',
              ),
            },
          });
        });

        test<TestContextWithSave>('moving a card keeps a status that has no column', async function (assert) {
          let savedStatuses: Record<string, unknown> = {};
          this.onSave((url, doc: any) => {
            if (url.href.startsWith(`${testRealmURL}Issues/`)) {
              savedStatuses[url.href.slice(testRealmURL.length)] =
                doc.data.attributes.status;
            }
          });
          await visitOperatorMode({
            stacks: [[{ id: boardId, format: 'isolated' }]],
          });
          await waitFor('[data-test-issue-id]');
          assert
            .dom('[data-kanban-column="backlog"] [data-test-issue-id]')
            .hasText('IT-1');

          let card = document
            .querySelector(
              '[data-kanban-column="in_progress"] [data-test-issue-id]',
            )!
            .closest('[data-card-index]')!;
          await triggerKeyEvent(card, 'keydown', ' ');
          await triggerKeyEvent(
            '[data-test-kanban-board]',
            'keydown',
            'ArrowRight',
          );
          await triggerKeyEvent('[data-test-kanban-board]', 'keydown', ' ');

          assert
            .dom('[data-kanban-column="done"] [data-test-issue-id]')
            .hasText('IT-2');
          assert.deepEqual(savedStatuses, {
            'Issues/issue-in-progress': 'done',
          });
        });
      });

      module('custom project issueTypeOptions', function (hooks) {
        hooks.beforeEach(async function () {
          await setupAcceptanceTestRealm({
            realmURL: testRealmURL,
            mockMatrixUtils,
            contents: {
              ...SYSTEM_CARD_FIXTURE_CONTENTS,
              ...makeProject(undefined, {
                issueTypeOptions: [
                  { value: 'spike', label: 'Spike' },
                  { value: 'chore', label: 'Chore' },
                ],
              }),
              ...makeIssueWithFields(
                'IT-1',
                { status: 'backlog', issueType: 'spike' },
                'Issues/issue-spike.json',
              ),
              ...makeIssueWithFields(
                'IT-2',
                { status: 'in_progress', issueType: 'chore' },
                'Issues/issue-chore.json',
              ),
              ...makeBoard(undefined, 'issueType'),
            },
          });
        });

        test('columns are driven by project issueTypeOptions, not the defaults', async function (assert) {
          await visitOperatorMode({
            stacks: [[{ id: boardId, format: 'isolated' }]],
          });
          await waitFor('[data-test-issue-id]');

          assert
            .dom('[data-kanban-column]')
            .exists({ count: 2 }, 'exactly 2 custom type columns rendered');
          assert.dom('[data-kanban-column="spike"]').exists();
          assert.dom('[data-kanban-column="chore"]').exists();
          assert
            .dom('[data-kanban-column="feature"]')
            .doesNotExist('default type columns are not rendered');
          assert
            .dom('[data-kanban-column="spike"] [data-test-issue-id]')
            .hasText('IT-1', 'IT-1 is in the spike column');
          assert
            .dom('[data-kanban-column="chore"] [data-test-issue-id]')
            .hasText('IT-2', 'IT-2 is in the chore column');
        });
      });

      module('custom project issuePriorityOptions', function (hooks) {
        hooks.beforeEach(async function () {
          await setupAcceptanceTestRealm({
            realmURL: testRealmURL,
            mockMatrixUtils,
            contents: {
              ...SYSTEM_CARD_FIXTURE_CONTENTS,
              ...makeProject(undefined, {
                issuePriorityOptions: [
                  { value: 'p0', label: 'P0' },
                  { value: 'p1', label: 'P1' },
                ],
              }),
              ...makeIssueWithFields(
                'IT-1',
                { status: 'backlog', priority: 'p0' },
                'Issues/issue-p0.json',
              ),
              ...makeIssueWithFields(
                'IT-2',
                { status: 'in_progress', priority: 'p1' },
                'Issues/issue-p1.json',
              ),
              ...makeBoard(undefined, 'priority'),
            },
          });
        });

        test('columns are driven by project issuePriorityOptions, not the defaults', async function (assert) {
          await visitOperatorMode({
            stacks: [[{ id: boardId, format: 'isolated' }]],
          });
          await waitFor('[data-test-issue-id]');

          assert
            .dom('[data-kanban-column]')
            .exists({ count: 2 }, 'exactly 2 custom priority columns rendered');
          assert.dom('[data-kanban-column="p0"]').exists();
          assert.dom('[data-kanban-column="p1"]').exists();
          assert
            .dom('[data-kanban-column="critical"]')
            .doesNotExist('default priority columns are not rendered');
          assert
            .dom('[data-kanban-column="p0"] [data-test-issue-id]')
            .hasText('IT-1', 'IT-1 is in the p0 column');
          assert
            .dom('[data-kanban-column="p1"] [data-test-issue-id]')
            .hasText('IT-2', 'IT-2 is in the p1 column');
        });
      });

      module('changing group by from UI', function (hooks) {
        hooks.beforeEach(async function () {
          await setupAcceptanceTestRealm({
            realmURL: testRealmURL,
            mockMatrixUtils,
            contents: {
              ...SYSTEM_CARD_FIXTURE_CONTENTS,
              ...makeProject(),
              ...makeIssueWithFields(
                'IT-1',
                { status: 'backlog', priority: 'high', issueType: 'feature' },
                'Issues/issue-1.json',
              ),
              ...makeBoard(),
            },
          });
        });

        test('group-by selector shows all three options', async function (assert) {
          await visitOperatorMode({
            stacks: [[{ id: boardId, format: 'isolated' }]],
          });
          await waitFor('[data-test-group-by-selector]');

          await click(
            '[data-test-group-by-selector] .ember-power-select-trigger',
          );
          await waitFor('.ember-power-select-option');

          assert.dom('[data-test-group-by-option="status"]').exists();
          assert.dom('[data-test-group-by-option="priority"]').exists();
          assert.dom('[data-test-group-by-option="issueType"]').exists();
        });

        test('switching group-by re-renders columns and re-places cards', async function (assert) {
          await visitOperatorMode({
            stacks: [[{ id: boardId, format: 'isolated' }]],
          });
          await waitFor('[data-kanban-column]');

          assert
            .dom('[data-kanban-column="backlog"]')
            .exists('starts grouped by status');

          await selectGroupBy('priority');
          await settled();

          assert
            .dom('[data-kanban-column="backlog"]')
            .doesNotExist('status columns gone after switching to priority');
          assert
            .dom('[data-kanban-column="high"] [data-test-issue-id]')
            .hasText('IT-1', 'IT-1 placed in high priority column');

          await selectGroupBy('issueType');
          await settled();

          assert
            .dom('[data-kanban-column="high"]')
            .doesNotExist('priority columns gone after switching to issueType');
          assert
            .dom('[data-kanban-column="feature"] [data-test-issue-id]')
            .hasText('IT-1', 'IT-1 placed in feature type column');
        });

        test('switching back to status grouping restores status columns', async function (assert) {
          await visitOperatorMode({
            stacks: [[{ id: boardId, format: 'isolated' }]],
          });
          await waitFor('[data-kanban-column]');

          await selectGroupBy('priority');
          await settled();
          assert
            .dom('[data-kanban-column="high"]')
            .exists('in priority grouping');

          await selectGroupBy('status');
          await settled();

          assert
            .dom('[data-kanban-column="backlog"]')
            .exists('status columns restored');
          assert
            .dom('[data-kanban-column="high"]')
            .doesNotExist('priority columns gone');
          assert
            .dom('[data-kanban-column="backlog"] [data-test-issue-id]')
            .hasText('IT-1', 'IT-1 back in backlog column');
        });

        test<TestContextWithSave>('switching group by persists the value to the board model', async function (assert) {
          let savedBoardDocs: any[] = [];
          this.onSave((url, doc) => {
            if (url.href === boardId) savedBoardDocs.push(doc);
          });

          await visitOperatorMode({
            stacks: [[{ id: boardId, format: 'isolated' }]],
          });
          await waitFor('[data-kanban-column]');

          await selectGroupBy('issueType');
          await settled();

          let savedDoc = savedBoardDocs[savedBoardDocs.length - 1];
          assert.strictEqual(
            savedDoc?.data?.attributes?.groupBy,
            'issueType',
            'groupBy is persisted as issueType on the board model',
          );
        });

        test('hide-empty stays effective after switching group by', async function (assert) {
          await visitOperatorMode({
            stacks: [[{ id: boardId, format: 'isolated' }]],
          });
          await waitFor('[data-kanban-column]');

          // Turn on hide-empty while grouped by status.
          // IT-1 is in backlog so the other 4 status columns are empty and hidden.
          await click('[data-test-hide-empty-switch]');
          await waitFor('[data-test-hidden-columns]');
          assert
            .dom('[data-kanban-column]')
            .exists({ count: 1 }, 'only 1 status column visible (has a card)');

          // Switch to priority. IT-1 has priority=high, so only the high column
          // is non-empty. The other three priority columns should be hidden.
          await selectGroupBy('priority');
          await settled();

          assert
            .dom('[data-kanban-column="high"]')
            .exists('high priority column visible (IT-1 is here)');
          assert
            .dom('[data-kanban-column="critical"]')
            .doesNotExist('critical hidden — empty and hide-empty is on');
          assert
            .dom('[data-kanban-column="medium"]')
            .doesNotExist('medium hidden — empty and hide-empty is on');
          assert
            .dom('[data-kanban-column="low"]')
            .doesNotExist('low hidden — empty and hide-empty is on');
        });
      });
    });
  });
}
