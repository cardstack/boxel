import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { runSharedTest } from '@cardstack/runtime-common/helpers';
import accessDecisionTests from '@cardstack/runtime-common/tests/access-decision-test';

module(basename(import.meta.filename), function () {
  module('access decision', function () {
    test('a call with no credential reads an open realm as anonymous', async function (assert) {
      await runSharedTest(accessDecisionTests, assert, {});
    });

    test('a call with no credential to a private realm needs one', async function (assert) {
      await runSharedTest(accessDecisionTests, assert, {});
    });

    test('a HEAD answers without credentials, unless it is a probe', async function (assert) {
      await runSharedTest(accessDecisionTests, assert, {});
    });

    test('an operational endpoint answers anyone, but never administers', async function (assert) {
      await runSharedTest(accessDecisionTests, assert, {});
    });

    test('an operational endpoint identifies no one by a connect session, whichever realm it names', async function (assert) {
      await runSharedTest(accessDecisionTests, assert, {});
    });

    test('an expired, invalid or rejected credential is refused on the main path', async function (assert) {
      await runSharedTest(accessDecisionTests, assert, {});
    });

    test('a credential that failed is no one on an open read, and a verifier error goes on up', async function (assert) {
      await runSharedTest(accessDecisionTests, assert, {});
    });

    test('a session whose claim matches reads and writes as its principal', async function (assert) {
      await runSharedTest(accessDecisionTests, assert, {});
    });

    test('a session for a copy this realm replaced at its address writes nothing here', async function (assert) {
      await runSharedTest(accessDecisionTests, assert, {});
    });

    test('a session whose permission claim no longer matches is refused', async function (assert) {
      await runSharedTest(accessDecisionTests, assert, {});
    });

    test('a user short of the level is refused, keeping who they are', async function (assert) {
      await runSharedTest(accessDecisionTests, assert, {});
    });

    test('a direct writer administers the realm', async function (assert) {
      await runSharedTest(accessDecisionTests, assert, {});
    });

    test('a revoked session is refused, delegated or not', async function (assert) {
      await runSharedTest(accessDecisionTests, assert, {});
    });

    test('a session on an open read identifies its user without vouching for it', async function (assert) {
      await runSharedTest(accessDecisionTests, assert, {});
    });

    test('a caller who may assume a user acts as them, and is not the principal', async function (assert) {
      await runSharedTest(accessDecisionTests, assert, {});
    });

    test('the realm’s own Matrix user may do anything', async function (assert) {
      await runSharedTest(accessDecisionTests, assert, {});
    });

    test('a delegated session reads only, in its own realm, as a user who may read', async function (assert) {
      await runSharedTest(accessDecisionTests, assert, {});
    });

    test('a diagnostic session reads as its owner, on the diagnostic channel', async function (assert) {
      await runSharedTest(accessDecisionTests, assert, {});
    });

    test('a diagnostic or render session presented for an open write is refused', async function (assert) {
      await runSharedTest(accessDecisionTests, assert, {});
    });

    test('a render session reads as its user, and the realm’s own account reads its own realm', async function (assert) {
      await runSharedTest(accessDecisionTests, assert, {});
    });

    test('a command session is good only in the realm it names', async function (assert) {
      await runSharedTest(accessDecisionTests, assert, {});
    });

    test('a policy claim the realm no longer backs is refused, and an unreadable pointer is warned about', async function (assert) {
      await runSharedTest(accessDecisionTests, assert, {});
    });
  });
});
