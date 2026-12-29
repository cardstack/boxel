import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type { Clearance } from '@cardstack/runtime-common/realm-procedures/clearance';
import {
  ClearFailed,
  defineProcedure,
  executeProcedure,
  mint,
  noLimits,
  type BaseClearance,
  type BaseDescriptor,
  type ClearCall,
  type ClearOutcome,
  type LimitsStep,
  type Procedure,
  type ProcedureRun,
} from '@cardstack/runtime-common/realm-procedures/contract';
import {
  setProcedureCallSink,
  type ProcedureCallEvent,
  type ProcedureCallFacts,
} from '@cardstack/runtime-common/realm-procedures/call-telemetry';
import type { RealmProcedureHost } from '@cardstack/runtime-common/realm-procedures/procedure';
import {
  LIST_DIRECTORY,
  listDirectory,
  type DirectoryListing,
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
import {
  listWorkspaces,
  listWorkspacesDescriptor,
} from '../../realm-procedures/procedures/list-workspaces.ts';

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

type Workspaces = ProcedureRun<
  unknown,
  unknown,
  ServerClearance<UserRequester>,
  unknown
>;
type DirectoryRun = ProcedureRun<
  ListDirectoryInput,
  DirectoryListing | undefined,
  Clearance,
  RealmProcedureHost
>;

// Each server's procedure runs only under its own server's clearance. These
// are never called: they exist for the type check.
export function realmProcedureUnderServerClearance(
  run: DirectoryRun,
  clearance: ServerClearance,
  host: RealmProcedureHost,
) {
  // @ts-expect-error a realm procedure takes a realm's Clearance
  return run({ url: 'http://realm.test/' }, clearance, host);
}
export function serverProcedureUnderRealmClearance(
  run: Workspaces,
  clearance: Clearance,
) {
  // @ts-expect-error a realm-server procedure takes a ServerClearance
  return run({}, clearance, {}, { take: async () => undefined });
}
export function realmProcedureUnderRealmClearance(
  run: DirectoryRun,
  clearance: Clearance,
  host: RealmProcedureHost,
) {
  return (
    describeRealmClearance(clearance) &&
    run({ url: 'http://realm.test/' }, clearance, host, {
      take: async () => undefined,
    })
  );
}

// A procedure's work is reached only through `executeProcedure`: the value a
// procedure module exports has no `run` to call.
export function aProcedureHasNoRunToCall() {
  return [
    // @ts-expect-error a realm procedure's work runs only under its Clear
    listDirectory.run,
    // @ts-expect-error a realm-server procedure's work runs only under its Clear
    listWorkspaces.run,
  ];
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
// a target type and a host, with a Clear that records what it was asked.
// ---------------------------------------------------------------------------

interface ToyClearance extends BaseClearance<UserRequester> {
  realm: string;
}
interface ToyDescriptor extends BaseDescriptor<{ open?: true }> {}
interface ToyTarget {
  realm: string;
}
interface ToyHost {
  greeting: string;
}
type ToyProcedure<I, O> = Procedure<I, O, ToyClearance, ToyDescriptor, ToyHost>;

interface Greet {
  realm: string;
  name: string;
}

const GREET: ToyDescriptor = { name: 'greet', level: 'read', posture: {} };

const greeting: ProcedureRun<Greet, string, ToyClearance, ToyHost> = async (
  { name },
  clearance,
  host,
) =>
  `${host.greeting}, ${name}, from ${clearance.realm} for ${clearance.requester.bearer}`;

const greet: ToyProcedure<Greet, string> = defineProcedure(GREET, greeting);

const TOY_HOST: ToyHost = { greeting: 'hello' };

// What a toy call's line says of it: its target's realm, admitted outright.
// A refusal class a toy procedure's work throws, which the toy server
// answers as the refusal it is.
class ToyRefused extends Error {}

const TOY_FACTS: ProcedureCallFacts<ToyClearance, ToyTarget> = {
  realm: (target) => target.realm,
  admittedAs: () => 'allowed',
  refusalOfThrown: (_clearance, error) =>
    error instanceof ToyRefused ? refusal(error.message) : undefined,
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
  cleared: { descriptor: string; target: ToyTarget; transport: string }[];
}

function toyClear(
  log: ToyServerLog,
  options: {
    refuse?: Refusal;
    fail?: Error;
  } = {},
): ClearCall<ToyClearance, ToyDescriptor, ToyTarget> {
  return async (caller, descriptor, target, transport) => {
    log.cleared.push({ descriptor: descriptor.name, target, transport });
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
      realm: target.realm,
    });
  };
}

function emptyLog(): ToyServerLog {
  return { cleared: [] };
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
        toyClear(log),
        noLimits,
        TOY_HOST,
        TOY_FACTS,
      );
      assert.deepEqual(log.cleared, [
        {
          descriptor: 'greet',
          target: { realm: 'http://realm.test/' },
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

    test('the Limits step runs after Clear and before the input is decoded, and its refusal is the answer', async function (assert) {
      let log = emptyLog();
      let order: string[] = [];
      let ran = 0;
      let counting: typeof greet = defineProcedure(GREET, async (...args) => {
        ran++;
        return greeting(...args);
      });
      let call = {
        requester,
        target: { realm: 'http://realm.test/' },
        input: async () => {
          order.push('decode');
          return { realm: 'http://realm.test/', name: 'Ada' };
        },
        transport: 'mcp' as const,
      };
      let limited: { clearance: string; descriptor: string }[] = [];
      let admitting: LimitsStep<ToyClearance, ToyDescriptor> = async (
        clearance,
        descriptor,
      ) => {
        order.push(`limits after ${log.cleared.length} clear`);
        limited.push({
          clearance: describeClearance(clearance),
          descriptor: descriptor.name,
        });
        return undefined;
      };
      let executed = await executeProcedure(
        counting,
        call,
        toyClear(log),
        admitting,
        TOY_HOST,
        TOY_FACTS,
      );
      assert.false(isRefusal(executed));
      assert.deepEqual(order, ['limits after 1 clear', 'decode']);
      assert.deepEqual(limited, [
        {
          clearance: `user acting as ${USER} at read over mcp`,
          descriptor: 'greet',
        },
      ]);
      assert.strictEqual(ran, 1);

      order = [];
      let refusing: LimitsStep<ToyClearance, ToyDescriptor> = async () =>
        refusal('over the limit');
      let refused = await executeProcedure(
        counting,
        call,
        toyClear(log),
        refusing,
        TOY_HOST,
        TOY_FACTS,
      );
      assert.true(isRefusal(refused));
      assert.strictEqual((refused as Refusal).message, 'over the limit');
      assert.deepEqual(order, [], 'the input is never decoded');
      assert.strictEqual(ran, 1, "the work doesn't run");
    });

    test('the work takes a bucket it learns it needs through the step, under the call’s clearance, and returns its refusal', async function (assert) {
      let taken: { bucket: string; clearance: string }[] = [];
      let left = 1;
      let counting: LimitsStep<ToyClearance, ToyDescriptor> = Object.assign(
        async () => undefined,
        {
          take: async (bucket: 'definition-miss', clearance: ToyClearance) => {
            taken.push({ bucket, clearance: describeClearance(clearance) });
            return left-- > 0 ? undefined : refusal('no definition loads left');
          },
        },
      );
      let missing: typeof greet = defineProcedure(
        GREET,
        async (input, clearance, host, limits) => {
          let refused = await limits.take('definition-miss');
          if (refused) {
            return refused;
          }
          return greeting(input, clearance, host, limits);
        },
      );
      let call = {
        requester,
        target: { realm: 'http://realm.test/' },
        input: async () => ({ realm: 'http://realm.test/', name: 'Ada' }),
        transport: 'mcp' as const,
      };
      let first = await executeProcedure(
        missing,
        call,
        toyClear(emptyLog()),
        counting,
        TOY_HOST,
        TOY_FACTS,
      );
      assert.false(isRefusal(first), 'a token was left');
      let second = await executeProcedure(
        missing,
        call,
        toyClear(emptyLog()),
        counting,
        TOY_HOST,
        TOY_FACTS,
      );
      assert.strictEqual(
        (second as Refusal).message,
        'no definition loads left',
        "the bucket's refusal is the answer",
      );
      assert.deepEqual(taken, [
        {
          bucket: 'definition-miss',
          clearance: `user acting as ${USER} at read over mcp`,
        },
        {
          bucket: 'definition-miss',
          clearance: `user acting as ${USER} at read over mcp`,
        },
      ]);

      let unlimited = await executeProcedure(
        missing,
        call,
        toyClear(emptyLog()),
        noLimits,
        TOY_HOST,
        TOY_FACTS,
      );
      assert.false(
        isRefusal(unlimited),
        'a runner whose step counts no bucket answers the take with nothing',
      );
    });

    test("Clear's refusal comes before the Limits step, which isn't asked", async function (assert) {
      let log = emptyLog();
      let asked = 0;
      let executed = await executeProcedure(
        greet,
        {
          requester,
          target: { realm: 'http://realm.test/' },
          input: async () => ({ realm: 'http://realm.test/', name: 'Ada' }),
          transport: 'http',
        },
        toyClear(log, { refuse: refusal('no') }),
        async () => {
          asked++;
          return undefined;
        },
        TOY_HOST,
        TOY_FACTS,
      );
      assert.strictEqual((executed as Refusal).message, 'no');
      assert.strictEqual(asked, 0);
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
        toyClear(log, { refuse: refusal('no') }),
        noLimits,
        TOY_HOST,
        TOY_FACTS,
      );
      assert.true(isRefusal(executed));
      assert.strictEqual((executed as Refusal).message, 'no');
      assert.strictEqual(decoded, 0, 'rule A: the body is decoded after Clear');
    });

    test("a refusal from the input decode is the answer, and the work doesn't run", async function (assert) {
      let log = emptyLog();
      let ran = 0;
      let counting: typeof greet = defineProcedure(GREET, async (...args) => {
        ran++;
        return greeting(...args);
      });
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
        toyClear(log),
        noLimits,
        TOY_HOST,
        TOY_FACTS,
      );
      assert.true(isRefusal(executed));
      assert.strictEqual((executed as Refusal).reason.code, 'invalid-input');
      assert.strictEqual(ran, 0);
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
        await executeProcedure(
          greet,
          call,
          toyClear(log, { fail }),
          noLimits,
          TOY_HOST,
          TOY_FACTS,
        );
        assert.ok(false, 'should have thrown');
      } catch (e) {
        assert.true(e instanceof ClearFailed);
        assert.strictEqual((e as ClearFailed).cause, fail);
        assert.strictEqual((e as ClearFailed).descriptor, 'greet');
      }
      let failing: typeof greet = defineProcedure(GREET, async () => {
        throw new Error('the work failed');
      });
      try {
        await executeProcedure(
          failing,
          call,
          toyClear(log),
          noLimits,
          TOY_HOST,
          TOY_FACTS,
        );
        assert.ok(false, 'should have thrown');
      } catch (e) {
        assert.false(e instanceof ClearFailed);
        assert.strictEqual((e as Error).message, 'the work failed');
      }
    });

    test('a procedure returns its own refusal as the answer', async function (assert) {
      let log = emptyLog();
      let refusing: typeof greet = defineProcedure(
        GREET,
        async (): Promise<string | Refusal> => refusal('the procedure says no'),
      );
      let executed = await executeProcedure(
        refusing,
        {
          requester,
          target: { realm: 'http://realm.test/' },
          input: async () => ({ realm: 'http://realm.test/', name: 'Ada' }),
          transport: 'http',
        },
        toyClear(log),
        noLimits,
        TOY_HOST,
        TOY_FACTS,
      );
      assert.true(isRefusal(executed));
      assert.strictEqual(
        (executed as Refusal).message,
        'the procedure says no',
      );
    });

    test('logs each call once, naming the step that refused it, or that it failed', async function (assert) {
      let lines: ProcedureCallEvent[] = [];
      setProcedureCallSink((line) => lines.push(line));
      try {
        let call = (transport: 'http' | 'mcp') => ({
          requester,
          target: { realm: 'http://realm.test/' },
          input: async () => ({ realm: 'http://realm.test/', name: 'Ada' }),
          transport,
        });
        let run = (
          clear: ReturnType<typeof toyClear>,
          limits: LimitsStep<ToyClearance, ToyDescriptor> = noLimits,
          procedure: ToyProcedure<Greet, unknown> = greet,
        ) =>
          executeProcedure(
            procedure,
            call('mcp'),
            clear,
            limits,
            TOY_HOST,
            TOY_FACTS,
          ).catch(() => undefined);
        await run(toyClear(emptyLog()));
        await run(toyClear(emptyLog(), { refuse: refusal('no') }));
        await run(toyClear(emptyLog()), async () => refusal('over'));
        await run(
          toyClear(emptyLog()),
          noLimits,
          defineProcedure(GREET, async () => refusal('not this one')),
        );
        await run(toyClear(emptyLog(), { fail: new Error('away') }));
        await run(
          toyClear(emptyLog()),
          noLimits,
          defineProcedure(GREET, async () => {
            throw new ToyRefused('thrown, not returned');
          }),
        );
        await run(
          toyClear(emptyLog()),
          noLimits,
          defineProcedure(GREET, async () => {
            throw new Error('the work failed');
          }),
        );
      } finally {
        setProcedureCallSink(undefined);
      }
      assert.deepEqual(
        lines.map(
          ({
            outcome,
            refusedBy,
            refusal,
            clearance,
            gate,
          }): Partial<ProcedureCallEvent> => ({
            outcome,
            refusedBy,
            refusal,
            clearance,
            gate,
          }),
        ),
        (
          [
            { outcome: 'answered', clearance: 'allowed', gate: 'none' },
            {
              outcome: 'refused',
              refusedBy: 'clear',
              refusal: 'forbidden',
              clearance: 'forbidden',
              gate: 'none',
            },
            {
              outcome: 'refused',
              refusedBy: 'limits',
              refusal: 'forbidden',
              clearance: 'allowed',
              gate: 'none',
            },
            {
              outcome: 'refused',
              refusedBy: 'work',
              refusal: 'forbidden',
              clearance: 'allowed',
              gate: 'none',
            },
            { outcome: 'failed', clearance: 'failed', gate: 'none' },
            {
              outcome: 'refused',
              refusedBy: 'work',
              refusal: 'forbidden',
              clearance: 'allowed',
              gate: 'none',
            },
            { outcome: 'failed', clearance: 'allowed', gate: 'none' },
          ] as Partial<ProcedureCallEvent>[]
        ).map((line) => ({
          refusedBy: undefined,
          refusal: undefined,
          ...line,
        })),
      );
      assert.true(
        lines.every(
          ({ procedure, realm, transport, totalMs, clearanceMs }) =>
            procedure === 'greet' &&
            realm === 'http://realm.test/' &&
            transport === 'mcp' &&
            totalMs >= clearanceMs,
        ),
        'each names the procedure, the realm its target names and how the call came in',
      );
    });

    test('a value that only looks like a procedure is not run', async function (assert) {
      let log = emptyLog();
      let lookalike: typeof greet = { descriptor: GREET };
      try {
        await executeProcedure(
          lookalike,
          {
            requester,
            target: { realm: 'http://realm.test/' },
            input: async () => ({ realm: 'http://realm.test/', name: 'Ada' }),
            transport: 'http',
          },
          toyClear(log),
          noLimits,
          TOY_HOST,
          TOY_FACTS,
        );
        assert.ok(false, 'should have thrown');
      } catch (e) {
        assert.false(e instanceof ClearFailed);
        assert.strictEqual(
          (e as Error).message,
          'greet was not made by defineProcedure',
        );
      }
      assert.deepEqual(log.cleared, [], 'nothing is cleared for it');
    });
  });
});
