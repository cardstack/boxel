// `readPermissions` and `updatePermissions`: the realm's permission rows, read
// and changed, as procedures (ADR 055 §1.1, §1.3). The work of the
// permissions routes (`GET` and `PATCH _permissions`), which the realm serves
// through `Realm.serve`.
//
// The permissions are the realm's administrators' alone to see and change, so
// both ask for administer, and are answered on the realm ACL alone: they act
// on no card, so no policy grant can admit a caller the ACL refuses. Clear
// decides that; the work judges only what a change asks for.

import type { RealmPermissions } from '../../index.ts';
import { isMatrixUserId } from '../../matrix-client.ts';
import type { Clearance } from '../clearance.ts';
import { defineProcedure } from '../contract.ts';
import type {
  RealmDescriptor,
  RealmProcedure,
  RealmProcedureHost,
} from '../procedure.ts';
import type { Refusal } from '../refusal-value.ts';
import { invalidInput } from '../work-refusal.ts';

export const READ_PERMISSIONS: RealmDescriptor = {
  name: 'permissions.read',
  level: 'administer',
  posture: { aclOnly: true },
};

export const UPDATE_PERMISSIONS: RealmDescriptor = {
  name: 'permissions.update',
  level: 'administer',
  posture: { aclOnly: true },
};

// A change to the realm's permissions: the request body, a JSON:API document
// whose `data.attributes.permissions` maps each user to change to the
// permissions they get. An empty list or `null` removes the user's row.
export interface UpdatePermissionsInput {
  body: string;
}

// The realm's permission rows, and the realm they are for.
export interface PermissionsRead {
  realmURL: string;
  permissions: RealmPermissions;
}

type ReadHost = Pick<RealmProcedureHost, 'realmURL' | 'realmPermissions'>;
type UpdateHost = Pick<
  RealmProcedureHost,
  'realmURL' | 'realmPermissions' | 'hasAdministrator' | 'writePermissions'
>;

export const readPermissions: RealmProcedure<
  Record<string, never>,
  PermissionsRead,
  ReadHost
> = defineProcedure(READ_PERMISSIONS, read);

// Answers the realm's permissions as they stand once the change is written.
export const updatePermissions: RealmProcedure<
  UpdatePermissionsInput,
  PermissionsRead,
  UpdateHost
> = defineProcedure(UPDATE_PERMISSIONS, update);

async function read(
  _input: Record<string, never>,
  _clearance: Clearance,
  host: ReadHost,
): Promise<PermissionsRead> {
  return {
    realmURL: host.realmURL,
    permissions: await host.realmPermissions(),
  };
}

async function update(
  { body }: UpdatePermissionsInput,
  clearance: Clearance,
  host: UpdateHost,
): Promise<PermissionsRead | Refusal> {
  // JSON `null` parses, but has no `data` to read the permissions from.
  let json: {
    data?: { attributes?: { permissions?: RealmPermissions } };
  } | null;
  try {
    json = JSON.parse(body);
  } catch (e: any) {
    return invalidInput(
      clearance,
      `The request body was not json: ${e.message}`,
    );
  }
  let patch = json?.data?.attributes?.permissions;
  if (!patch) {
    return invalidInput(clearance, `The request body was missing permissions`);
  }
  try {
    assertRealmPermissions(patch);
  } catch (e: any) {
    return invalidInput(
      clearance,
      `The request body does not specify realm permissions correctly: ${e.message}`,
    );
  }

  // The change is judged against the rows as the write finds them, so two
  // changes made at once can't each pass a check the other undoes.
  let refusal = await host.writePermissions((current) =>
    judge(patch, current, clearance, host),
  );
  if (refusal) {
    return refusal;
  }
  return await read({}, clearance, host);
}

// The rows `patch` writes over `current`, or why the realm may not take it.
function judge(
  patch: RealmPermissions,
  current: RealmPermissions,
  clearance: Clearance,
  host: Pick<UpdateHost, 'hasAdministrator'>,
): RealmPermissions | Refusal {
  let toWrite: RealmPermissions = { ...patch };
  for (let [user, permissions] of Object.entries(toWrite)) {
    // The `realm-owner` flag marks the user the realm is indexed as and
    // grants nothing (ADR 006 §1.2), so that user's row keeps `read` and the
    // flag. Their `write`, like anyone's, is the administrators' to change.
    if (current[user]?.includes('realm-owner')) {
      if (!permissions?.includes('read')) {
        return invalidInput(
          clearance,
          `cannot remove read permission from ${user}, the user this realm is indexed as`,
        );
      }
      if (!permissions.includes('realm-owner')) {
        toWrite[user] = [...permissions, 'realm-owner'];
      }
    } else if (permissions?.includes('realm-owner')) {
      return invalidInput(
        clearance,
        `cannot make ${user} the user this realm is indexed as`,
      );
    }
    if (permissions?.includes('write') && !permissions.includes('read')) {
      return invalidInput(
        clearance,
        `write permission requires read permission for ${user}`,
      );
    }
  }

  // Only an administrator can change permissions here, so a change that
  // leaves the realm with none would leave no one able to change them back.
  let patched: RealmPermissions = { ...current };
  for (let [user, permissions] of Object.entries(toWrite)) {
    if (permissions && permissions.length > 0) {
      patched[user] = permissions;
    } else {
      delete patched[user];
    }
  }
  if (host.hasAdministrator(current) && !host.hasAdministrator(patched)) {
    return invalidInput(
      clearance,
      `the realm must keep at least one administrator: a person whose own permissions include write, or a service account with write on a realm it created under its own name`,
    );
  }
  return toWrite;
}

function assertRealmPermissions(
  realmPermissions: any,
): asserts realmPermissions is RealmPermissions {
  // An array is an object too, but its indices would be read as user names.
  if (typeof realmPermissions !== 'object' || Array.isArray(realmPermissions)) {
    throw new Error(`permissions must be an object`);
  }
  for (let [user, permissions] of Object.entries(realmPermissions)) {
    if (typeof user !== 'string') {
      throw new Error(`user ${user} must be a string`); // could be a symbol
    }
    if (!Array.isArray(permissions) && permissions !== null) {
      throw new Error(`permissions must be an array or null`);
    }
    if (permissions && permissions.length > 0) {
      // A row grants to everyone (`*`), to every signed-in user (`users`),
      // or to one user by their full Matrix id. Removing a row names no one
      // new, so a row stored under any other name can still be removed.
      if (user !== '*' && user !== 'users' && !isMatrixUserId(user)) {
        throw new Error(
          `${JSON.stringify(user)} is not a user: name a user by their full Matrix id, such as @someone:example.com, or use * or users`,
        );
      }
      for (let permission of permissions) {
        if (!['read', 'write', 'realm-owner'].includes(permission)) {
          throw new Error(`'${permission}' is not a valid permission`);
        }
      }
    }
  }
}
