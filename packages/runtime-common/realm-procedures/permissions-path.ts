import type { RealmDescriptor } from './procedure.ts';

// What an HTTP read of the realm's permissions path asks for when the
// permissions routes don't answer it: administer, which only the realm ACL
// admits a caller to, as those routes ask. The realm's catch-all for the path,
// and the listing and the card read route choice serves there, declare this
// one value.
export const PERMISSIONS_PATH_READ: RealmDescriptor = {
  name: 'permissions-path.read',
  level: 'administer',
  posture: { aclOnly: true },
};

// The same for a `HEAD` of the path: the realm's catch-all for the path and
// the card read's `HEAD` route choice serves there declare this one value.
export const PERMISSIONS_PATH_HEAD: RealmDescriptor = {
  name: 'permissions-path.head',
  level: 'administer',
  posture: { aclOnly: true },
};
