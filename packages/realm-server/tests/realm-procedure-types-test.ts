import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { runSharedTest } from '@cardstack/runtime-common/helpers';
import realmProcedureTypesTests from '@cardstack/runtime-common/tests/realm-procedure-types-test';

module(basename(import.meta.filename), function () {
  module('realm procedure types', function () {
    test('a realm-internal dispatch is the realm-internal requester', async function (assert) {
      await runSharedTest(realmProcedureTypesTests, assert, {});
    });

    test('a run token call is a run requester acting as its person', async function (assert) {
      await runSharedTest(realmProcedureTypesTests, assert, {});
    });

    test('an OAuth caller is a user via oauth with its ceiling and client', async function (assert) {
      await runSharedTest(realmProcedureTypesTests, assert, {});
    });

    test('an OAuth caller whose scopes allow nothing has no ceiling', async function (assert) {
      await runSharedTest(realmProcedureTypesTests, assert, {});
    });

    test('a tab token is a user via tab with the purpose of its tab', async function (assert) {
      await runSharedTest(realmProcedureTypesTests, assert, {});
    });

    test('a diagnostic session is a user via diagnostic', async function (assert) {
      await runSharedTest(realmProcedureTypesTests, assert, {});
    });

    test("a diagnostic session scoped to its card's realm is bound to that realm", async function (assert) {
      await runSharedTest(realmProcedureTypesTests, assert, {});
    });

    test('a session the public path verified carries its issue time', async function (assert) {
      await runSharedTest(realmProcedureTypesTests, assert, {});
    });

    test('a delegated session the public path verified is bound to its realm', async function (assert) {
      await runSharedTest(realmProcedureTypesTests, assert, {});
    });

    test('a delegated session is bound to its realm, spelled with a trailing slash', async function (assert) {
      await runSharedTest(realmProcedureTypesTests, assert, {});
    });

    test('a render session carries realm authority as a limit', async function (assert) {
      await runSharedTest(realmProcedureTypesTests, assert, {});
    });

    test('a session vouched for as itself is a user whose bearer is the principal', async function (assert) {
      await runSharedTest(realmProcedureTypesTests, assert, {});
    });

    test('a context that names only the effective user reads as a session user', async function (assert) {
      await runSharedTest(realmProcedureTypesTests, assert, {});
    });

    test('the most specific marker wins when a context carries several', async function (assert) {
      await runSharedTest(realmProcedureTypesTests, assert, {});
    });

    test('a call with no credential is anonymous', async function (assert) {
      await runSharedTest(realmProcedureTypesTests, assert, {});
    });

    test('an admitted anonymous caller carries its address', async function (assert) {
      await runSharedTest(realmProcedureTypesTests, assert, {});
    });

    test('a call with no credential a private realm refused is anonymous', async function (assert) {
      await runSharedTest(realmProcedureTypesTests, assert, {});
    });

    test('a caller the policy admitted to a private realm is anonymous at its address', async function (assert) {
      await runSharedTest(realmProcedureTypesTests, assert, {});
    });

    test('an admitted anonymous caller with no address is anonymous', async function (assert) {
      await runSharedTest(realmProcedureTypesTests, assert, {});
    });

    test('a credential that failed on a public read is unidentified', async function (assert) {
      await runSharedTest(realmProcedureTypesTests, assert, {});
    });

    test('the ACL refusing nobody is unauthenticated', async function (assert) {
      await runSharedTest(realmProcedureTypesTests, assert, {});
    });

    test('the ACL refusing a known user is insufficient', async function (assert) {
      await runSharedTest(realmProcedureTypesTests, assert, {});
    });

    test('the ACL refusing administration is final, whoever asked', async function (assert) {
      await runSharedTest(realmProcedureTypesTests, assert, {});
    });

    test('a credential the realm cannot accept is final', async function (assert) {
      await runSharedTest(realmProcedureTypesTests, assert, {});
    });

    test('the archived seal is final', async function (assert) {
      await runSharedTest(realmProcedureTypesTests, assert, {});
    });

    test('an error that is no refusal has no kind', async function (assert) {
      await runSharedTest(realmProcedureTypesTests, assert, {});
    });

    test('a refusal keeps the requester it refused and the user it acted as', async function (assert) {
      await runSharedTest(realmProcedureTypesTests, assert, {});
    });

    test('isRefusal tells a refusal from a result that looks like one', async function (assert) {
      await runSharedTest(realmProcedureTypesTests, assert, {});
    });

    test('an allowed call clears at its level with the rows it was judged against', async function (assert) {
      await runSharedTest(realmProcedureTypesTests, assert, {});
    });

    test('a realm-internal call is unjudged', async function (assert) {
      await runSharedTest(realmProcedureTypesTests, assert, {});
    });

    test('a call the ACL declined for nobody is declined for everything', async function (assert) {
      await runSharedTest(realmProcedureTypesTests, assert, {});
    });

    test('a reader the ACL declined for writing is declined for writes only', async function (assert) {
      await runSharedTest(realmProcedureTypesTests, assert, {});
    });

    test('a declined administer call is final, whoever asked', async function (assert) {
      await runSharedTest(realmProcedureTypesTests, assert, {});
    });

    test('the deferred seal, the run and the anonymous caller pass through', async function (assert) {
      await runSharedTest(realmProcedureTypesTests, assert, {});
    });

    test('a declined context without its refusal is an error, not a verdict', async function (assert) {
      await runSharedTest(realmProcedureTypesTests, assert, {});
    });

    test('a clearance names the requester Clear was given, without its credential', async function (assert) {
      await runSharedTest(realmProcedureTypesTests, assert, {});
    });

    test("an OAuth caller's clearance carries the ceiling Clear found", async function (assert) {
      await runSharedTest(realmProcedureTypesTests, assert, {});
    });

    test("a capture-URL token's call reads as the token's user", async function (assert) {
      await runSharedTest(realmProcedureTypesTests, assert, {});
    });

    test('a caller the policy admitted without a session is anonymous at its address', async function (assert) {
      await runSharedTest(realmProcedureTypesTests, assert, {});
    });
  });
});
