import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import {
  FITTED_FORMATS,
  ON_DEMAND_CAPTURE_FORMATS,
} from '@cardstack/runtime-common';
import { CAPTURE_SYNC_WAIT_BUDGET_MS } from '@cardstack/runtime-common/jobs/capture';
import { DEFAULT_LIMITS } from '@cardstack/mcp-server/src/limits';
import { VIEW_FORMATS, viewTool } from '@cardstack/mcp-server/src/tools/view';

// `boxel_view` can't import the realm's lists (ADR 057 §1.1), so it names the
// formats and the app's fitted sizes itself; these keep them in step, and keep
// a view's wait for its render inside the call's time limit.
module(basename(import.meta.filename), function () {
  test('boxel_view offers exactly the formats a capture draws', function (assert) {
    assert.deepEqual([...VIEW_FORMATS], [...ON_DEMAND_CAPTURE_FORMATS]);
  });

  test("a capture's wait for its render ends well inside a tool call's time limit", function (assert) {
    // The capture answers `unavailable` once its wait runs out, which leaves
    // room for that answer and the lookups before it.
    assert.ok(
      CAPTURE_SYNC_WAIT_BUDGET_MS + 15_000 <= DEFAULT_LIMITS.callTimeoutMs,
      `${CAPTURE_SYNC_WAIT_BUDGET_MS} ms wait, ${DEFAULT_LIMITS.callTimeoutMs} ms limit`,
    );
  });

  test("boxel_view's description names every fitted size the app previews, and no other", function (assert) {
    let description = viewTool.definition.description ?? '';
    let sizes = FITTED_FORMATS.flatMap(({ specs }) =>
      specs.map(({ title, width, height }) => `${title} ${width}x${height}`),
    );
    for (let size of sizes) {
      assert.ok(description.includes(size), `it names ${size}`);
    }
    let named = description.match(/[A-Z][A-Za-z ]+ \d+x\d+/g) ?? [];
    assert.deepEqual(
      named,
      sizes,
      'in the order the app lists them, and nothing else',
    );
  });
});
