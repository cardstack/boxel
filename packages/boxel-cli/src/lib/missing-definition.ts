import { ensureTrailingSlash } from '@cardstack/runtime-common/paths';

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
// takes the file's path in the realm, so a module in the realm is named by
// that path, as a `.gts` file where the module is named without its
// extension; one elsewhere is a placeholder for its file.
export function lintCommandFor(
  module: string | undefined,
  realm: string,
): string {
  let base = ensureTrailingSlash(realm);
  let file = '<module file>';
  if (module?.startsWith(base) && module.length > base.length) {
    let path = module.slice(base.length);
    file = HAS_EXTENSION.test(path) ? path : `${path}.gts`;
  }
  return `boxel lint ${file} --realm ${realm}`;
}

// What to say beside a refusal that reads as "no such type or operation".
export function missingDefinitionHint(
  module: string | undefined,
  realm: string,
): string {
  return `A card type whose module fails to load has no definition in its realm, so none of its operations exist there; a declaration its \`@operation\` decorator refuses, such as a label over 80 characters, makes the module fail. \`${lintCommandFor(module, realm)}\` shows why`;
}
