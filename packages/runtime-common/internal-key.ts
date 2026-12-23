import type { CodeRef } from './code-ref.ts';
import type { RealmResourceIdentifier } from './realm-identifiers.ts';

// The key the index stores a type under, in `types` and elsewhere.
// `moduleKey` gives the canonical spelling of a module; a ref whose module is
// already canonical, as a resolved definition's is, needs none.
export function internalKeyOf(
  ref: CodeRef,
  moduleKey: (module: RealmResourceIdentifier) => string = (module) => module,
): string {
  if (!('type' in ref)) {
    return `${moduleKey(ref.module)}/${ref.name}`;
  }
  let card = internalKeyOf(ref.card, moduleKey);
  switch (ref.type) {
    case 'ancestorOf':
      return `${card}/ancestor`;
    case 'fieldOf':
      return `${card}/fields/${ref.field}`;
  }
}
