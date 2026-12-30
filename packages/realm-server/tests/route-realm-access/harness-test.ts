import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { recordProcedureCall } from '@cardstack/runtime-common/realm-procedures/call-telemetry';
import { ProcedureFailure } from '@cardstack/runtime-common/realm-procedures/contract';
import { compareCell, normalizer, sideDuring, type Side } from './harness.ts';

// The route ↔ `RealmAccess` table passes only when its comparison fails a
// mismatch, so a deliberate one is injected here, where no realm runs: the
// comparison must fail it, naming the cell.

// An assert that records what the comparison asserted instead of failing.
function recorder() {
  let failures: string[] = [];
  return {
    failures,
    assert: {
      deepEqual(actual: unknown, expected: unknown, message?: string) {
        if (!QUnit.equiv(actual, expected)) {
          failures.push(message ?? '');
        }
      },
    } as Pick<Assert, 'deepEqual'>,
  };
}

const CLEARANCE = {
  requester: { kind: 'user', bearer: '@reader:localhost', via: 'oauth' },
  effectiveUser: '@reader:localhost',
  level: 'read',
  coarse: 'allowed',
};

function sideOf(executed: unknown, procedure = 'card.read'): Side {
  return [{ procedure, executed: normalizer()(executed) }];
}

module(`route-realm-access/${basename(import.meta.filename)}`, function () {
  test('a result that differs fails its cell, by name', function (assert) {
    let { assert: cellAssert, failures } = recorder();
    compareCell(
      cellAssert,
      'policy | reader | readCard person-1',
      sideOf({
        result: { kind: 'assembled', assembly: { body: 'Mango' } },
        clearance: { ...CLEARANCE, transport: 'http' },
      }),
      sideOf({
        result: { kind: 'assembled', assembly: { body: 'Papaya' } },
        clearance: { ...CLEARANCE, transport: 'mcp' },
      }),
    );
    assert.deepEqual(failures, ['policy | reader | readCard person-1']);
  });

  test('a refusal that differs fails its cell, by name', function (assert) {
    let { assert: cellAssert, failures } = recorder();
    let refusal = (code: string) => ({
      refusal: true,
      kind: 'final',
      reason: { code },
      requester: CLEARANCE.requester,
      message: 'refused',
    });
    compareCell(
      cellAssert,
      'private | stranger | deleteFile a file the realm holds',
      sideOf(refusal('forbidden'), 'source.delete'),
      sideOf(refusal('not-found'), 'source.delete'),
    );
    assert.deepEqual(failures, [
      'private | stranger | deleteFile a file the realm holds',
    ]);
  });

  test('a side that ran no procedure fails its cell, by name', function (assert) {
    let { assert: cellAssert, failures } = recorder();
    compareCell(
      cellAssert,
      'public | writer | writeBinary',
      [],
      sideOf({ result: {}, clearance: CLEARANCE }, 'binary.write'),
    );
    assert.deepEqual(failures, [
      'public | writer | writeBinary: each side runs the procedure',
    ]);
  });

  test('a throw that differs fails its cell, by name', async function (assert) {
    // A procedure call that throws `error`, recorded as `executeProcedure`
    // records one.
    let throwing = (error: Error) => () =>
      recordProcedureCall(
        { procedure: 'card.read', realm: null, transport: 'http' },
        async () => {
          throw error;
        },
      ).catch(() => undefined);
    let { assert: cellAssert, failures } = recorder();
    compareCell(
      cellAssert,
      'policy | reader | readCard person-1',
      await sideDuring(
        ['card.read'],
        normalizer(),
        throwing(new ProcedureFailure(500, 'the read failed')),
      ),
      await sideDuring(
        ['card.read'],
        normalizer(),
        throwing(new TypeError('no such property')),
      ),
    );
    assert.deepEqual(failures, ['policy | reader | readCard person-1']);
  });

  test('what differs only by transport passes', function (assert) {
    let { assert: cellAssert, failures } = recorder();
    let oauth = (resource: Record<string, unknown>) => ({
      kind: 'user',
      bearer: '@owner:localhost',
      via: 'oauth',
      oauth: { clientId: 'boxel-cli', scopes: ['boxel:read'], ...resource },
    });
    compareCell(
      cellAssert,
      'archived-public | owner, boxel:read | readCard no-such-card',
      sideOf({
        result: {
          kind: 'missing',
          missing: { kind: 'not-found' },
          cacheOutcome: 'miss',
        },
        clearance: {
          ...CLEARANCE,
          requester: oauth({ resourceScopes: ['boxel:read', 'boxel:write'] }),
          transport: 'http',
        },
      }),
      sideOf({
        result: { kind: 'assembled', assembly: { kind: 'not-found' } },
        clearance: {
          ...CLEARANCE,
          requester: oauth({
            resourceScopes: ['boxel:read'],
            connector: true,
            grant: { id: 'grant', userId: 'user' },
          }),
          transport: 'mcp',
        },
      }),
    );
    assert.deepEqual(failures, []);
  });

  test('a scope refusal names the scopes it asks for, whichever check refused', function (assert) {
    let scopeRefusal = (code: string, scope: string[], message: string) => ({
      refusal: true,
      kind: 'final',
      reason: { code, scope },
      requester: CLEARANCE.requester,
      message,
    });
    let alike = recorder();
    compareCell(
      alike.assert,
      'private | owner, boxel:read | writeSource',
      sideOf(
        scopeRefusal(
          'insufficient-scope',
          ['boxel:write'],
          'insufficient scope',
        ),
        'source.write',
      ),
      sideOf(
        scopeRefusal('ceiling-exceeded', ['boxel:write'], 'requires write'),
        'source.write',
      ),
    );
    assert.deepEqual(alike.failures, [], 'the two checks refuse alike');

    let apart = recorder();
    compareCell(
      apart.assert,
      'private | owner, boxel:read | writeSource',
      sideOf(
        scopeRefusal(
          'insufficient-scope',
          ['boxel:write'],
          'insufficient scope',
        ),
        'source.write',
      ),
      sideOf(
        scopeRefusal('ceiling-exceeded', [], 'requires write'),
        'source.write',
      ),
    );
    assert.deepEqual(
      apart.failures,
      ['private | owner, boxel:read | writeSource'],
      'scopes that differ fail the cell',
    );
  });
});
