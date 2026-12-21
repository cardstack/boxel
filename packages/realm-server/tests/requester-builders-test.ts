import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { runSharedTest } from '@cardstack/runtime-common/helpers';
import requesterBuilderTests from '@cardstack/runtime-common/tests/requester-builders-test';

module(basename(import.meta.filename), function () {
  module('requester builders', function () {
    test('a call with no credential is anonymous', async function (assert) {
      await runSharedTest(requesterBuilderTests, assert, {});
    });

    test('a session that verifies is the user it names', async function (assert) {
      await runSharedTest(requesterBuilderTests, assert, {});
    });

    test('a session carries the assume-user header and its delegated realm', async function (assert) {
      await runSharedTest(requesterBuilderTests, assert, {});
    });

    test('an expired, invalid or rejected session is unidentified, with why', async function (assert) {
      await runSharedTest(requesterBuilderTests, assert, {});
    });

    test('a diagnostic or render session presents as its family, verified or not', async function (assert) {
      await runSharedTest(requesterBuilderTests, assert, {});
    });

    test('a run token is the run it names, and only on a run call', async function (assert) {
      await runSharedTest(requesterBuilderTests, assert, {});
    });

    test('an OAuth access token is the caller the lookup finds, or refused as a value', async function (assert) {
      await runSharedTest(requesterBuilderTests, assert, {});
    });

    test('a JWT in a realm that takes OAuth tokens is judged as a session', async function (assert) {
      await runSharedTest(requesterBuilderTests, assert, {});
    });

    test('a capture-URL token sits beside the call’s other credential', async function (assert) {
      await runSharedTest(requesterBuilderTests, assert, {});
    });

    test('a capture-URL token that does not verify still sits beside the call', async function (assert) {
      await runSharedTest(requesterBuilderTests, assert, {});
    });

    test('only a GET of a capture path carries a capture-URL token, and never a run or the realm itself', async function (assert) {
      await runSharedTest(requesterBuilderTests, assert, {});
    });

    test('a realm-internal call carries the session it was given', async function (assert) {
      await runSharedTest(requesterBuilderTests, assert, {});
    });
  });
});
