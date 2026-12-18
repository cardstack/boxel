import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { FITTED_FORMATS } from '@cardstack/runtime-common';
import { viewTool } from '@cardstack/mcp-server/src/tools/view';

// `boxel_view` can't import the app's fitted sizes (ADR 057 §1.1), so its
// description names them itself; this keeps the two lists in step.
module(basename(import.meta.filename), function () {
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
