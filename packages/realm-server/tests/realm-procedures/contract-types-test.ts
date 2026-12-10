import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type { Clearance } from '@cardstack/runtime-common/realm-procedures/clearance';
import type {
  BaseClearance,
  BaseDescriptor,
  ClearOutcome,
} from '@cardstack/runtime-common/realm-procedures/contract';
import type { RealmProcedure } from '@cardstack/runtime-common/realm-procedures/procedure';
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
import type { ServerProcedure } from '../../realm-procedures/procedure.ts';
import { listWorkspacesDescriptor } from '../../realm-procedures/procedures/list-workspaces.ts';

// The contract a realm and the realm server share (`contract.ts`, ADR 056
// §1.2). Most of what these tests pin is checked when the file compiles: a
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
  } at ${clearance.level}`;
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

type Workspaces = ServerProcedure<unknown, unknown, unknown>;
type DirectoryProcedure = RealmProcedure<
  ListDirectoryInput,
  DirectoryListing | undefined,
  ListDirectoryHost
>;

// Each server's procedure runs only under its own server's clearance. These
// are never called: they exist for the type check.
export function realmProcedureUnderServerClearance(
  procedure: DirectoryProcedure,
  clearance: ServerClearance,
  host: ListDirectoryHost,
) {
  // @ts-expect-error a realm procedure takes a realm's Clearance
  return procedure({ url: 'http://realm.test/' }, clearance, host);
}
export function serverProcedureUnderRealmClearance(
  procedure: Workspaces,
  clearance: Clearance,
) {
  // @ts-expect-error a realm-server procedure takes a ServerClearance
  return procedure({}, clearance, {});
}
export function realmProcedureUnderRealmClearance(
  procedure: DirectoryProcedure,
  clearance: Clearance,
  host: ListDirectoryHost,
) {
  return (
    describeRealmClearance(clearance) &&
    procedure({ url: 'http://realm.test/' }, clearance, host)
  );
}

module(`realm-procedures/${basename(import.meta.filename)}`, function () {
  module('the contract both servers share', function () {
    test("a realm-server clearance is read through the base's fields", function (assert) {
      let clearance: ServerClearance<UserRequester> = {
        requester,
        effectiveUser: USER,
        level: 'read',
        subject: { kind: 'caller' },
      };
      assert.strictEqual(
        describeClearance(clearance),
        `user acting as ${USER} at read`,
      );
      assert.strictEqual(describeServerOutcome(clearance), 'cleared');
    });

    test('a refusal is an outcome of either Clear', function (assert) {
      let refusal: Refusal = {
        refusal: true,
        kind: 'insufficient',
        reason: { code: 'forbidden' },
        requester,
        effectiveUser: USER,
        message: `${USER} may not read`,
      };
      assert.strictEqual(
        describeServerOutcome(refusal),
        'refused insufficient',
      );
      assert.strictEqual(describeRealmOutcome(refusal), 'refused insufficient');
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
});
