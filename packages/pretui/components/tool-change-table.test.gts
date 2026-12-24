// Pretui — ToolChangeTable unit tests: "Show N more" and where focus goes.
//
// Run with `boxel test`; deployment leaves `*.test.gts` off the realm.
import { module, test } from 'qunit';
import { render, click, settled } from '@ember/test-helpers';
import { tracked } from '@glimmer/tracking';
import { setupCardTest } from '@cardstack/host/tests/helpers';
import { ToolChangeTable } from './tool-change-table';
import type { ToolChangeRow } from './tool-change-table';

module('Pretui | components/tool-change-table', function (hooks) {
  setupCardTest(hooks);

  test('"Show N more" reveals the rest and moves focus to the first row it revealed', async function (assert) {
    const rows: ToolChangeRow[] = ['A', 'B', 'C', 'D', 'E', 'F'].map((card) => ({ card, change: 'Became a Regular' }));
    await render(<template><ToolChangeTable @rows={{rows}} /></template>);
    assert.dom('[data-test-pretui-tool-change-row]').exists({ count: 4 });
    assert.dom('[data-test-pretui-tool-change-table-more]').hasText('Show 2 more');
    await click('[data-test-pretui-tool-change-table-more]');
    assert.dom('[data-test-pretui-tool-change-row]').exists({ count: 6 });
    assert.dom('[data-test-pretui-tool-change-table-more]').doesNotExist();
    assert.strictEqual(document.activeElement, document.querySelector('[data-test-pretui-tool-change-row="E"]'), 'focus lands on the first new row');
  });

  test('focus stays on its row when @rows is replaced', async function (assert) {
    const row = (card: string, change = 'Became a Regular'): ToolChangeRow => ({ card, change });
    class State {
      @tracked rows = [row('A'), row('B'), row('C')];
    }
    let state = new State();
    const SELECTED = ['B'];
    await render(<template><ToolChangeTable @rows={{state.rows}} @selectable={{true}} @selected={{SELECTED}} /></template>);
    let focused = document.querySelector('[data-test-pretui-tool-change-pick="B"]') as HTMLInputElement;
    focused.focus();

    state.rows = [row('A'), row('B', 'Left'), row('C')];
    await settled();
    assert.strictEqual(document.activeElement, focused, 'the same cards in new objects');
    assert.dom(focused.closest('tr')).includesText('Left', 'which shows its new change');

    state.rows = [row('C'), row('B'), row('B')];
    await settled();
    assert.strictEqual(document.activeElement, focused, 'the rows around it reordered, removed and repeated');
    assert.true(focused.checked, 'and it keeps its check');
    assert.dom('[data-test-pretui-tool-change-row]').exists({ count: 3 });
  });

  test('a pick the owner declines is undone', async function (assert) {
    const rows: ToolChangeRow[] = [{ card: 'A', change: 'Left' }, { card: 'B', change: 'Left' }];
    const SELECTED = ['A'];
    await render(<template><ToolChangeTable @rows={{rows}} @selectable={{true}} @selected={{SELECTED}} /></template>);
    await click('[data-test-pretui-tool-change-pick="A"]');
    await click('[data-test-pretui-tool-change-pick="B"]');
    assert.dom('[data-test-pretui-tool-change-pick="A"]').isChecked();
    assert.dom('[data-test-pretui-tool-change-pick="B"]').isNotChecked();
    await click('[data-test-pretui-tool-change-table-all]');
    assert.dom('[data-test-pretui-tool-change-table-all]').isNotChecked('the header box too');
  });

  test('a pick the owner takes stays', async function (assert) {
    const rows: ToolChangeRow[] = [{ card: 'A', change: 'Left' }];
    class State {
      @tracked selected: string[] = [];
      select = (cards: string[]) => (this.selected = cards);
    }
    let state = new State();
    await render(<template>
      <ToolChangeTable @rows={{rows}} @selectable={{true}} @selected={{state.selected}} @onSelectionChange={{state.select}} />
    </template>);
    await click('[data-test-pretui-tool-change-pick="A"]');
    assert.dom('[data-test-pretui-tool-change-pick="A"]').isChecked();
    await click('[data-test-pretui-tool-change-pick="A"]');
    assert.dom('[data-test-pretui-tool-change-pick="A"]').isNotChecked();
    await click('[data-test-pretui-tool-change-table-all]');
    assert.dom('[data-test-pretui-tool-change-table-all]').isChecked('the header box too');
    assert.dom('[data-test-pretui-tool-change-pick="A"]').isChecked();
    await click('[data-test-pretui-tool-change-table-all]');
    assert.dom('[data-test-pretui-tool-change-table-all]').isNotChecked();
  });
});
