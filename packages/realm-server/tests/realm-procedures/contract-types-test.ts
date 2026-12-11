import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type { Clearance } from '@cardstack/runtime-common/realm-procedures/clearance';
import {
  ClearFailed,
  executeProcedure,
  mint,
  type BaseClearance,
  type BaseDescriptor,
  type ClearOutcome,
  type Procedure,
  type ProcedureServer,
} from '@cardstack/runtime-common/realm-procedures/contract';
import type { RealmProcedureRun } from '@cardstack/runtime-common/realm-procedures/procedure';
import {
  LIST_DIRECTORY,
  type DirectoryListing,
  type ListDirectoryHost,
  type ListDirectoryInput,
} from '@cardstack/runtime-common/realm-procedures/procedures/list-directory';
import {
  isRefusal,
  type Refusal,
} from '@cardstack/runtime-common/realm-procedures/refusal';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import type {
  ServerClearance,
  ServerOutcome,
} from '../../realm-procedures/clearance.ts';
import type { ServerProcedureRun } from '../../realm-procedures/procedure.ts';
import { listWorkspacesDescriptor } from '../../realm-procedures/procedures/list-workspaces.ts';

// The contract a realm and the realm server share (`contract.ts`, ADR 055
// §1.1, ADR 056 §1.2), and `executeProcedure`, the one runner (ADR 055
// §1.5). Much of what these tests pin is checked when the file compiles: a
// line marked `@ts-expect-error` fails the type check the moment the error
// it expects goes away.

const USER = '@contract-user:example.test';

const requester: UserRequester = {
  kind: 'user',
  bearer: USER,
  via: 'session',
  limits: {},
};

// Code that handles any server's clearance reads the base's fields one way.
function describeClearance(clearance: BaseClearance): string {
  return `${clearance.requester.kind} acting as ${
    clearance.effectiveUser ?? 'nobody'
  } at ${clearance.level} over ${clearance.transport}`;
}

// Code that handles any server's outcome tells a refusal apart one way.
function describeOutcome(outcome: ClearOutcome): string {
  return isRefusal(outcome) ? `refused ${outcome.kind}` : 'cleared';
}

// Code that lists any server's operation reads the base's fields one way.
function describeDescriptor(descriptor: BaseDescriptor): string {
  return `${descriptor.name} at ${descriptor.level}`;
}

// Both servers' clearances and outcomes are the base's.
function describeRealmClearance(clearance: Clearance): string {
  return describeClearance(clearance);
}
function describeRealmOutcome(outcome: ClearOutcome<Clearance>): string {
  return describeOutcome(outcome);
}
function describeServerOutcome(outcome: ServerOutcome): string {
  return describeOutcome(outcome);
}

type Workspaces = ServerProcedureRun<unknown, unknown, unknown>;
type DirectoryRun = RealmProcedureRun<
  ListDirectoryInput,
  DirectoryListing | undefined,
  ListDirectoryHost
>;

// Each server's procedure runs only under its own server's clearance. These
// are never called: they exist for the type check.
export function realmProcedureUnderServerClearance(
  run: DirectoryRun,
  clearance: ServerClearance,
  host: ListDirectoryHost,
) {
  // @ts-expect-error a realm procedure takes a realm's Clearance
  return run({ url: 'http://realm.test/' }, clearance, host);
}
export function serverProcedureUnderRealmClearance(
  run: Workspaces,
  clearance: Clearance,
) {
  // @ts-expect-error a realm-server procedure takes a ServerClearance
  return run({}, clearance, {});
}
export function realmProcedureUnderRealmClearance(
  run: DirectoryRun,
  clearance: Clearance,
  host: ListDirectoryHost,
) {
  return (
    describeRealmClearance(clearance) &&
    run({ url: 'http://realm.test/' }, clearance, host)
  );
}

// A clearance is Clear's to make: a literal with every field is not one.
export function aLiteralIsNoClearance(): ServerClearance<UserRequester> {
  // @ts-expect-error only Clear mints a clearance
  return {
    requester,
    effectiveUser: USER,
    level: 'read',
    transport: 'http',
    subject: { kind: 'caller' },
  };
}

// ---------------------------------------------------------------------------
// A toy server for `executeProcedure`: a clearance type, a descriptor type,
// a call type and a host, with a Clear that records what it was asked.
// ---------------------------------------------------------------------------

interface ToyClearance extends BaseClearance<UserRequester> {
  realm: string;
}
interface ToyDescriptor extends BaseDescriptor<{ open?: true }> {}
interface ToyCall {
  realm: string;
}
interface ToyHost {
  greeting: string;
}
type ToyProcedure<I extends T, T, O> = Procedure<
  I,
  T,
  O,
  ToyClearance,
  ToyDescriptor,
  ToyCall,
  ToyHost
>;

interface Greet {
  realm: string;
  name: string;
}
type GreetTarget = Pick<Greet, 'realm'>;

const GREET: ToyDescriptor = { name: 'greet', level: 'read', posture: {} };

const greet: ToyProcedure<Greet, GreetTarget, string> = {
  descriptor: GREET,
  callOf: ({ realm }) => ({ realm }),
  run: async ({ name }, clearance, host) =>
    `${host.greeting}, ${name}, from ${clearance.realm} for ${clearance.requester.bearer}`,
};

function refusal(message: string): Refusal {
  return {
    refusal: true,
    kind: 'insufficient',
    reason: { code: 'forbidden' },
    requester,
    effectiveUser: USER,
    message,
  };
}

interface ToyServerLog {
  cleared: { descriptor: string; call: ToyCall; transport: string }[];
  limited: string[];
  ran: number;
}

function toyServer(
  log: ToyServerLog,
  options: {
    refuse?: Refusal;
    fail?: Error;
    limit?: Refusal;
  } = {},
): ProcedureServer<ToyClearance, ToyDescriptor, ToyCall, ToyHost> {
  return {
    async clear(caller, descriptor, call, transport) {
      log.cleared.push({ descriptor: descriptor.name, call, transport });
      if (options.fail) {
        throw options.fail;
      }
      if (options.refuse) {
        return options.refuse;
      }
      return mint<ToyClearance>({
        requester: caller as UserRequester,
        effectiveUser: caller.kind === 'user' ? caller.bearer : undefined,
        level: descriptor.level,
        transport,
        realm: call.realm,
      });
    },
    ...(options.limit
      ? {
          async limits(_clearance, descriptor) {
            log.limited.push(descriptor.name);
            return options.limit;
          },
        }
      : {}),
    host: { greeting: 'hello' },
  };
}

function emptyLog(): ToyServerLog {
  return { cleared: [], limited: [], ran: 0 };
}

module(`realm-procedures/${basename(import.meta.filename)}`, function () {
  module('the contract both servers share', function () {
    test("a realm-server clearance is read through the base's fields", function (assert) {
      let clearance = mint<ServerClearance<UserRequester>>({
        requester,
        effectiveUser: USER,
        level: 'read',
        transport: 'http',
        subject: { kind: 'caller' },
      });
      assert.strictEqual(
        describeClearance(clearance),
        `user acting as ${USER} at read over http`,
      );
      assert.strictEqual(describeServerOutcome(clearance), 'cleared');
    });

    test('a refusal is an outcome of either Clear', function (assert) {
      let refused = refusal(`${USER} may not read`);
      assert.strictEqual(
        describeServerOutcome(refused),
        'refused insufficient',
      );
      assert.strictEqual(describeRealmOutcome(refused), 'refused insufficient');
    });

    test("both servers' descriptors are read through the base's fields", function (assert) {
      assert.strictEqual(
        describeDescriptor(LIST_DIRECTORY),
        'directory.list at read',
      );
      assert.strictEqual(
        describeDescriptor(listWorkspacesDescriptor),
        'listWorkspaces at read',
      );
    });
  });

  module('executeProcedure', function () {
    test('clears the call once from its target, then decodes the input, then runs the work', async function (assert) {
      let log = emptyLog();
      let decoded = 0;
      let executed = await executeProcedure(
        greet,
        {
          requester,
          target: { realm: 'http://realm.test/' },
          input: async () => {
            decoded++;
            assert.strictEqual(
              log.cleared.length,
              1,
              'the input is decoded after Clear',
            );
            return { realm: 'http://realm.test/', name: 'Ada' };
          },
          transport: 'mcp',
        },
        toyServer(log),
      );
      assert.deepEqual(log.cleared, [
        {
          descriptor: 'greet',
          call: { realm: 'http://realm.test/' },
          transport: 'mcp',
        },
      ]);
      assert.strictEqual(decoded, 1);
      assert.false(isRefusal(executed));
      if (!isRefusal(executed)) {
        assert.strictEqual(
          executed.result,
          `hello, Ada, from http://realm.test/ for ${USER}`,
        );
        assert.strictEqual(
          describeClearance(executed.clearance),
          `user acting as ${USER} at read over mcp`,
        );
      }
    });

    test('a refusal from Clear is the answer, and the input is never decoded', async function (assert) {
      let log = emptyLog();
      let decoded = 0;
      let executed = await executeProcedure(
        greet,
        {
          requester,
          target: { realm: 'http://realm.test/' },
          input: async () => {
            decoded++;
            return { realm: 'http://realm.test/', name: 'Ada' };
          },
          transport: 'http',
        },
        toyServer(log, { refuse: refusal('no') }),
      );
      assert.true(isRefusal(executed));
      assert.strictEqual((executed as Refusal).message, 'no');
      assert.strictEqual(decoded, 0, 'rule A: the body is decoded after Clear');
    });

    test("a refusal from the input decode is the answer, and the work doesn't run", async function (assert) {
      let log = emptyLog();
      let ran = 0;
      let counting: typeof greet = {
        ...greet,
        run: async (...args) => {
          ran++;
          return greet.run(...args);
        },
      };
      let executed = await executeProcedure(
        counting,
        {
          requester,
          target: { realm: 'http://realm.test/' },
          input: async () => ({
            refusal: true,
            kind: 'final',
            reason: { code: 'invalid-input' },
            requester,
            message: 'the body is not JSON',
          }),
          transport: 'http',
        },
        toyServer(log),
      );
      assert.true(isRefusal(executed));
      assert.strictEqual((executed as Refusal).reason.code, 'invalid-input');
      assert.strictEqual(ran, 0);
    });

    test("the server's limits are applied after Clear and before the input decode", async function (assert) {
      let log = emptyLog();
      let decoded = 0;
      let limit: Refusal = {
        refusal: true,
        kind: 'final',
        reason: { code: 'forbidden' },
        requester,
        message: 'too many calls',
      };
      let executed = await executeProcedure(
        greet,
        {
          requester,
          target: { realm: 'http://realm.test/' },
          input: async () => {
            decoded++;
            return { realm: 'http://realm.test/', name: 'Ada' };
          },
          transport: 'http',
        },
        toyServer(log, { limit }),
      );
      assert.deepEqual(log.limited, ['greet']);
      assert.strictEqual(decoded, 0);
      assert.strictEqual(executed, limit);
    });

    test('a throw from Clear is told apart from a throw in the work', async function (assert) {
      let log = emptyLog();
      let call = {
        requester,
        target: { realm: 'http://realm.test/' },
        input: async () => ({ realm: 'http://realm.test/', name: 'Ada' }),
        transport: 'http' as const,
      };
      let fail = new Error('the database is away');
      try {
        await executeProcedure(greet, call, toyServer(log, { fail }));
        assert.ok(false, 'should have thrown');
      } catch (e) {
        assert.true(e instanceof ClearFailed);
        assert.strictEqual((e as ClearFailed).cause, fail);
        assert.strictEqual((e as ClearFailed).descriptor, 'greet');
      }
      let failing: typeof greet = {
        ...greet,
        run: async () => {
          throw new Error('the work failed');
        },
      };
      try {
        await executeProcedure(failing, call, toyServer(log));
        assert.ok(false, 'should have thrown');
      } catch (e) {
        assert.false(e instanceof ClearFailed);
        assert.strictEqual((e as Error).message, 'the work failed');
      }
    });

    test('a procedure returns its own refusal as the answer', async function (assert) {
      let log = emptyLog();
      let refusing: typeof greet = {
        ...greet,
        run: async () => refusal('the procedure says no'),
      };
      let executed = await executeProcedure(
        refusing,
        {
          requester,
          target: { realm: 'http://realm.test/' },
          input: async () => ({ realm: 'http://realm.test/', name: 'Ada' }),
          transport: 'http',
        },
        toyServer(log),
      );
      assert.true(isRefusal(executed));
      assert.strictEqual(
        (executed as Refusal).message,
        'the procedure says no',
      );
    });
  });
});
