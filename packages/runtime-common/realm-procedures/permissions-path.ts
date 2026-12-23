import type { RealmDescriptor } from './procedure.ts';

// The path the realm's permissions routes answer at.
export const PERMISSIONS_PATH = '_permissions';

// What an HTTP read of the realm's permissions path asks for when the
// permissions routes don't answer it: administer, which only the realm ACL
// admits a caller to, as those routes ask. The realm's catch-all for the path,
// and the listing, the card read and the source reads route choice serves
// there declare this one value.
export const PERMISSIONS_PATH_READ: RealmDescriptor = {
  name: 'permissions-path.read',
  level: 'administer',
  posture: { aclOnly: true },
};

// The same for a `HEAD` of the path: the realm's catch-all for the path, and
// the card read's, the source read's and realm discovery's `HEAD` route choice
// serves there, declare this one value.
export const PERMISSIONS_PATH_HEAD: RealmDescriptor = {
  name: 'permissions-path.head',
  level: 'administer',
  posture: { aclOnly: true },
};

// The same for a write of the path that the permissions routes don't answer:
// the realm's catch-all for the path, and the card and file removals route
// choice serves there, declare this one value, so an administrator can remove
// a file stored there before the path was reserved.
export const PERMISSIONS_PATH_WRITE: RealmDescriptor = {
  name: 'permissions-path.write',
  level: 'administer',
  posture: { aclOnly: true },
};
