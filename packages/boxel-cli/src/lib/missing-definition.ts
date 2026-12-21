import { RealmPaths } from '@cardstack/runtime-common/paths';
import type {
  RealmIdentifier,
  RealmResourceIdentifier,
} from '@cardstack/runtime-common/realm-identifiers';

// A card module that throws as it loads leaves its realm with no definition
// for the types it exports, so the realm answers about one of them as about a
// type that isn't there: an operation invoked on the type is
// `target-not-found`, one invoked on a card of it is `unknown-operation`, and
// an approval batch for it is refused 404. The `@operation` decorator throws
// for a declaration it refuses, such as a `label` over 80 characters, so the
// refusal can name an operation the module does declare. `boxel lint` reports
// the declaration the decorator refuses.

const HAS_EXTENSION = /\.[a-z]+$/i;

// The `boxel lint` command that checks `module` in `realm`. `boxel lint`
// takes the file's path in the realm, extension included, so a module named
// with its extension is linted alone. One named without it, or not in the
// realm, is linted with the rest of the realm, which names each file it
// reports.
export function lintCommandFor(
  module: string | undefined,
  realm: string,
): string {
  let paths = new RealmPaths(realm as RealmIdentifier);
  if (module && paths.inRealm(module as RealmResourceIdentifier)) {
    let path = paths.local(module as RealmResourceIdentifier);
    if (HAS_EXTENSION.test(path)) {
      return `boxel lint ${path} --realm ${realm}`;
    }
  }
  return `boxel lint --realm ${realm}`;
}

// What to say beside a refusal that reads as "no such type or operation",
// after the caller's condition ("If … are right, ").
export function missingDefinitionHint(
  module: string | undefined,
  realm: string,
): string {
  return `the card type may have no definition: a module that fails to load has none, and every operation on its types reads as missing. A declaration the \`@operation\` decorator refuses, such as a label over 80 characters, makes the module fail. \`${lintCommandFor(module, realm)}\` shows why`;
}
