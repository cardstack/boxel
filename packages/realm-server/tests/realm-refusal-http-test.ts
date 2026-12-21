import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { runSharedTest } from '@cardstack/runtime-common/helpers';
import realmRefusalHttpTests from '@cardstack/runtime-common/tests/realm-refusal-http-test';

module(basename(import.meta.filename), function () {
  module('realm refusal http mapper', function () {
    for (let name of Object.keys(realmRefusalHttpTests)) {
      test(name, async function (assert) {
        await runSharedTest(realmRefusalHttpTests, assert, {});
      });
    }
  });
});
