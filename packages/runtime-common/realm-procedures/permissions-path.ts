import type { RealmDescriptor } from './procedure.ts';

// The path the realm's permissions routes answer at.
export const PERMISSIONS_PATH = '_permissions';

// What a read of the permissions path asks for when the permissions routes
// don't answer it, whichever route or procedure does: administer, which only
// the realm ACL admits a caller to, as those routes ask. The realm's catch-all
// for the path and the procedures that serve a read of it declare this one
// value, so route choice and procedure ask Clear for the same level.
export const PERMISSIONS_PATH_READ: RealmDescriptor = {
  name: 'permissions-path.read',
  level: 'administer',
  posture: { aclOnly: true },
};
