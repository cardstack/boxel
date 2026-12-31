import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type { RealmPermissions } from '@cardstack/runtime-common';
import type { Clearance } from '@cardstack/runtime-common/realm-procedures/clearance';
import {
  executeProcedure,
  mint,
  noLimits,
  type ClearCall,
  type Executed,
  type ProcedureHost,
} from '@cardstack/runtime-common/realm-procedures/contract';
import type {
  RealmDescriptor,
  RealmProcedure,
  RealmProcedureHost,
  RealmTarget,
} from '@cardstack/runtime-common/realm-procedures/procedure';
import {
  readPermissions,
  updatePermissions,
} from '@cardstack/runtime-common/realm-procedures/procedures/realm-permissions';
import {
  isRefusal,
  type Refusal,
} from '@cardstack/runtime-common/realm-procedures/refusal';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';

// The permissions routes' work as procedures run without HTTP: each through
// `executeProcedure`, with a stub Clear that admits the call and a stub host
// holding the realm's rows in memory. The tests pin what each asks Clear for,
// the change checks the update makes, and what it writes.

const REALM = 'http://realm.test/';
const OWNER = '@owner:example.test';
const ADMIN = '@admin:example.test';
const READER = '@reader:example.test';

const requester: UserRequester = {
  kind: 'user',
  bearer: ADMIN,
  via: 'session',
  limits: {},
};

interface Cleared {
  descriptor: string;
  level: string;
  posture: RealmDescriptor['posture'];
}

function admit(
  log: Cleared[],
): ClearCall<Clearance, RealmDescriptor, RealmTarget> {
  return async (caller, descriptor, _target, transport) => {
    log.push({
      descriptor: descriptor.name,
      level: descriptor.level,
      posture: descriptor.posture,
    });
    return mint<Clearance>({
      requester: caller,
      effectiveUser: ADMIN,
      level: descriptor.level,
      transport,
      coarse: 'allowed',
      rows: {},
      gateInputs: {},
    });
  };
}

async function execute<I, O, H extends Partial<RealmProcedureHost>>(
  procedure: RealmProcedure<I, O, H>,
  input: I,
  host: H,
): Promise<{ executed: Executed<O, Clearance>; cleared: Cleared[] }> {
  let cleared: Cleared[] = [];
  let executed = await executeProcedure(
    procedure,
    {
      requester,
      target: { url: `${REALM}_permissions` },
      input: async () => input,
      transport: 'http',
    },
    admit(cleared),
    noLimits,
    host,
    { realm: () => REALM, admittedAs: () => 'allowed' },
  );
  return { executed, cleared };
}

function resultOf<O>(executed: Executed<O, Clearance>): O {
  if (isRefusal(executed)) {
    throw new Error(`the call was refused: ${executed.message}`);
  }
  return executed.result;
}

function refusalOf<O>(executed: Executed<O, Clearance>): Refusal {
  if (!isRefusal(executed)) {
    throw new Error('the call was not refused');
  }
  return executed;
}

// A realm whose rows live in memory, where a user administers it when their
// own row includes write. `written` records each change the update wrote,
// with the rows it was judged against.
function realmHost(rows: RealmPermissions) {
  let written: { patch: RealmPermissions; current: RealmPermissions }[] = [];
  let host: ProcedureHost<typeof updatePermissions> = {
    realmURL: REALM,
    realmPermissions: async () => structuredClone(rows),
    hasAdministrator: (permissions) =>
      Object.values(permissions).some((actions) => actions.includes('write')),
    writePermissions: async (judge) => {
      let current = structuredClone(rows);
      let patch = judge(current);
      if (isRefusal(patch)) {
        return patch;
      }
      written.push({ patch: structuredClone(patch), current });
      for (let [user, actions] of Object.entries(patch)) {
        if (actions && actions.length > 0) {
          rows[user] = actions;
        } else {
          delete rows[user];
        }
      }
      return undefined;
    },
  };
  return { host, written };
}

function body(permissions: unknown): string {
  return JSON.stringify({
    data: { type: 'permissions', attributes: { permissions } },
  });
}

module(`realm-procedures/${basename(import.meta.filename)}`, function () {
  module('readPermissions', function () {
    test("asks for administer on the ACL alone, and answers the realm's rows", async function (assert) {
      let rows: RealmPermissions = {
        [OWNER]: ['read', 'write', 'realm-owner'],
        '*': ['read'],
      };
      let { executed, cleared } = await execute(
        readPermissions,
        {},
        realmHost(rows).host,
      );
      assert.deepEqual(cleared, [
        {
          descriptor: 'permissions.read',
          level: 'administer',
          posture: { aclOnly: true },
        },
      ]);
      assert.deepEqual(resultOf(executed), {
        realmURL: REALM,
        permissions: rows,
      });
    });
  });

  module('updatePermissions', function () {
    const ROWS: RealmPermissions = {
      [OWNER]: ['read', 'realm-owner'],
      [ADMIN]: ['read', 'write'],
      [READER]: ['read'],
    };

    async function refusedFor(
      requestBody: string,
      rows: RealmPermissions = ROWS,
    ): Promise<Refusal> {
      let { host, written } = realmHost(structuredClone(rows));
      let { executed } = await execute(
        updatePermissions,
        { body: requestBody },
        host,
      );
      let refusal = refusalOf(executed);
      if (written.length > 0) {
        throw new Error('a refused change was written');
      }
      return refusal;
    }

    test('asks for administer on the ACL alone', async function (assert) {
      let { executed, cleared } = await execute(
        updatePermissions,
        { body: body({ [READER]: ['read', 'write'] }) },
        realmHost(structuredClone(ROWS)).host,
      );
      resultOf(executed);
      assert.deepEqual(cleared, [
        {
          descriptor: 'permissions.update',
          level: 'administer',
          posture: { aclOnly: true },
        },
      ]);
    });

    test('a body that is no permissions document is refused as invalid input, in the words the route answers with', async function (assert) {
      let notJson = '{"data":';
      let parseError = (() => {
        try {
          JSON.parse(notJson);
        } catch (e: any) {
          return e.message;
        }
      })();
      let cases: [string, string][] = [
        [notJson, `The request body was not json: ${parseError}`],
        ['null', 'The request body was missing permissions'],
        [
          JSON.stringify({ data: { attributes: {} } }),
          'The request body was missing permissions',
        ],
        [
          body('everyone'),
          'The request body does not specify realm permissions correctly: permissions must be an object',
        ],
        // An array's indices aren't user names.
        [
          body([['read']]),
          'The request body does not specify realm permissions correctly: permissions must be an object',
        ],
        [
          body([]),
          'The request body does not specify realm permissions correctly: permissions must be an object',
        ],
        [
          body({ [READER]: 'read' }),
          'The request body does not specify realm permissions correctly: permissions must be an array or null',
        ],
        [
          body({ [READER]: ['read', 'assume-user'] }),
          "The request body does not specify realm permissions correctly: 'assume-user' is not a valid permission",
        ],
        // A row names a user by their full Matrix id, or is `*` or `users`.
        ...[
          '0',
          'mary',
          '@mary',
          'mary:example.test',
          '@mary:',
          'Users',
          '@mary:example.test ',
          '@ma ry:example.test',
          '@mary:/example.test',
          '@Mary:example.test',
        ].map((name): [string, string] => [
          body({ [name]: ['read', 'write'] }),
          `The request body does not specify realm permissions correctly: ${JSON.stringify(name)} is not a user: name a user by their full Matrix id, such as @someone:example.com, or use * or users`,
        ]),
      ];
      for (let [requestBody, message] of cases) {
        let refusal = await refusedFor(requestBody);
        assert.deepEqual(
          {
            kind: refusal.kind,
            reason: refusal.reason,
            message: refusal.message,
          },
          { kind: 'final', reason: { code: 'invalid-input' }, message },
          requestBody,
        );
      }
    });

    test('a change the realm may not take is refused, and nothing is written', async function (assert) {
      let cases: [RealmPermissions, string][] = [
        [
          { [OWNER]: ['write'] },
          `cannot remove read permission from ${OWNER}, the user this realm is indexed as`,
        ],
        [
          { [OWNER]: [] },
          `cannot remove read permission from ${OWNER}, the user this realm is indexed as`,
        ],
        [
          { [READER]: ['read', 'realm-owner'] },
          `cannot make ${READER} the user this realm is indexed as`,
        ],
        [
          { [READER]: ['write'] },
          `write permission requires read permission for ${READER}`,
        ],
        [
          { [ADMIN]: ['read'] },
          'the realm must keep at least one administrator: a person whose own permissions include write, or a service account with write on a realm it created under its own name',
        ],
      ];
      for (let [patch, message] of cases) {
        let refusal = await refusedFor(body(patch));
        assert.deepEqual(
          { reason: refusal.reason, message: refusal.message },
          { reason: { code: 'invalid-input' }, message },
          JSON.stringify(patch),
        );
      }
    });

    test('a realm that has no administrator may take a change that leaves it with none', async function (assert) {
      let rows: RealmPermissions = {
        [OWNER]: ['read', 'realm-owner'],
        [READER]: ['read'],
      };
      let { host, written } = realmHost(rows);
      let { executed } = await execute(
        updatePermissions,
        { body: body({ [READER]: null }) },
        host,
      );
      assert.deepEqual(resultOf(executed).permissions, {
        [OWNER]: ['read', 'realm-owner'],
      });
      assert.strictEqual(written.length, 1);
    });

    test('a change is judged against the rows the write finds, not an earlier read', async function (assert) {
      // The realm had a second administrator when the call came in, whose
      // `write` another change removed before this one is written.
      const OTHER = '@other:example.test';
      let { host, written } = realmHost(structuredClone(ROWS));
      host.realmPermissions = async () => ({
        ...structuredClone(ROWS),
        [OTHER]: ['read', 'write'],
      });
      let { executed } = await execute(
        updatePermissions,
        { body: body({ [ADMIN]: ['read'] }) },
        host,
      );
      assert.strictEqual(
        refusalOf(executed).message,
        'the realm must keep at least one administrator: a person whose own permissions include write, or a service account with write on a realm it created under its own name',
      );
      assert.strictEqual(written.length, 0, 'nothing was written');
    });

    test('a row stored under a name that is no Matrix id can still be removed', async function (assert) {
      let rows: RealmPermissions = { ...structuredClone(ROWS), mary: ['read'] };
      let { host, written } = realmHost(rows);
      let { executed } = await execute(
        updatePermissions,
        { body: body({ mary: null }) },
        host,
      );
      assert.deepEqual(resultOf(executed).permissions, ROWS);
      assert.strictEqual(written.length, 1);
    });

    test("writes the change, keeping the owner's flag, and answers the rows as they stand after it", async function (assert) {
      let { host, written } = realmHost(structuredClone(ROWS));
      let { executed } = await execute(
        updatePermissions,
        {
          body: body({
            [OWNER]: ['read', 'write'],
            [READER]: [],
            '*': ['read'],
          }),
        },
        host,
      );
      assert.deepEqual(written, [
        {
          patch: {
            [OWNER]: ['read', 'write', 'realm-owner'],
            [READER]: [],
            '*': ['read'],
          },
          current: ROWS,
        },
      ]);
      assert.deepEqual(resultOf(executed), {
        realmURL: REALM,
        permissions: {
          [OWNER]: ['read', 'write', 'realm-owner'],
          [ADMIN]: ['read', 'write'],
          '*': ['read'],
        },
      });
    });
  });
});
