import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { runSharedTest } from '@cardstack/runtime-common/helpers';
import exceedsCeilingTests from '@cardstack/runtime-common/tests/exceeds-ceiling-test';

module(basename(import.meta.filename), function () {
  module('exceedsCeiling', function () {
    test('a level at or under the ceiling is not over it', async function (assert) {
      await runSharedTest(exceedsCeilingTests, assert, {});
    });

    test('a write is over a read ceiling', async function (assert) {
      await runSharedTest(exceedsCeilingTests, assert, {});
    });

    test('administering is over every ceiling', async function (assert) {
      await runSharedTest(exceedsCeilingTests, assert, {});
    });

    test('a caller whose scopes allow nothing is over every ceiling', async function (assert) {
      await runSharedTest(exceedsCeilingTests, assert, {});
    });

    test('the nine pairs together', async function (assert) {
      await runSharedTest(exceedsCeilingTests, assert, {});
    });
  });
});
