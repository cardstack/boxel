import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { runSharedTest } from '@cardstack/runtime-common/helpers';
import runCommandTaskTests from '@cardstack/runtime-common/tests/run-command-task-shared-tests';

module(basename(import.meta.filename), function () {
  module('run-command task', function () {
    test('returns error when runAs has no realm permissions', async function (assert) {
      await runSharedTest(runCommandTaskTests, assert, {});
    });

    test('returns error when command specifier is invalid', async function (assert) {
      await runSharedTest(runCommandTaskTests, assert, {});
    });

    test('normalizes legacy /commands URL and defaults export name', async function (assert) {
      await runSharedTest(runCommandTaskTests, assert, {});
    });

    test('passes scoped command through unchanged', async function (assert) {
      await runSharedTest(runCommandTaskTests, assert, {});
    });

    test('mints the union of the wildcard grant and the runner row', async function (assert) {
      await runSharedTest(runCommandTaskTests, assert, {});
    });

    test('mints the union of the users grant for a runner with a Boxel account', async function (assert) {
      await runSharedTest(runCommandTaskTests, assert, {});
    });

    test('runs for a runner whose only access is the wildcard grant', async function (assert) {
      await runSharedTest(runCommandTaskTests, assert, {});
    });

    test('holds a session only for its own realm, not every realm the runner can reach', async function (assert) {
      await runSharedTest(runCommandTaskTests, assert, {});
    });

    test('holds a session for each realm its caller names', async function (assert) {
      await runSharedTest(runCommandTaskTests, assert, {});
    });

    test('refuses a named realm the runner has no permissions in, naming it', async function (assert) {
      await runSharedTest(runCommandTaskTests, assert, {});
    });

    test('holds a session for the realm its command module is served from', async function (assert) {
      await runSharedTest(runCommandTaskTests, assert, {});
    });

    test('holds a session for the innermost realm its command module is served from', async function (assert) {
      await runSharedTest(runCommandTaskTests, assert, {});
    });

    test('refuses a command that names too many realms', async function (assert) {
      await runSharedTest(runCommandTaskTests, assert, {});
    });

    test('leaves out a named realm this realm server does not serve', async function (assert) {
      await runSharedTest(runCommandTaskTests, assert, {});
    });
  });
});
