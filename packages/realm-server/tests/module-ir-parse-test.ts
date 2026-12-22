import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { runSharedTest } from '@cardstack/runtime-common/helpers';
import moduleIRParseTests from '@cardstack/runtime-common/tests/module-ir-parse-test';

module(basename(import.meta.filename), function () {
  module('parseModuleIR', function () {
    for (let name of Object.keys(moduleIRParseTests)) {
      test(name, async function (assert) {
        await runSharedTest(moduleIRParseTests, assert, {});
      });
    }
  });
});
