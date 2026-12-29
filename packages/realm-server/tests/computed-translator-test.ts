import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { runSharedTest } from '@cardstack/runtime-common/helpers';
import computedTranslatorTests from '@cardstack/runtime-common/tests/computed-translator-test';

module(basename(import.meta.filename), function () {
  module('translateComputeVia', function () {
    for (let name of Object.keys(computedTranslatorTests)) {
      test(name, async function (assert) {
        await runSharedTest(computedTranslatorTests, assert, {});
      });
    }
  });
});
