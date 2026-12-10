import { BaseDef } from './card-api';

// A path in a realm: a file, a directory, or the whole realm. It is what the
// realm's history operations run against (`readHistory`, `readAtRevision`,
// `dryRunRevert`, `revertHistory`), and what a policy rule names as its
// `targetType` to grant them, narrowed by the rule's and the grant's path
// specifiers. A grant of `revertHistory` restores any file under its paths
// to any earlier content, so it is as broad as write access to them.
//
// No card or file descends from it, so a rule on `CardDef` or `FileDef` never
// grants a history operation, and a rule on `RealmPath` grants nothing else.
// A path has no fields for a grant's `where` to read: a condition on a
// `RealmPath` grant reads only `actor()`, `realmConfig()` and `policy()`.
export class RealmPath extends BaseDef {
  static displayName = 'Realm Path';
}
