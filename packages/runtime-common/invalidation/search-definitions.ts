import type { DefinitionLookup } from '../definition-lookup.ts';
import type { Definition } from '../definitions.ts';
import { profileAdd, profiling } from './profile.ts';

// The definitions the searches of one drain level look up, each looked up
// once. A level's searches all read the index as it stands when the level
// runs, so a definition looked up for one of them is the one the others would
// look up too; the map lives no longer than the level.
export type LevelDefinitions = Map<string, Promise<Definition>>;

// `lookup` with its definition lookups answered from `held` once made.
export function levelDefinitionLookup(
  lookup: DefinitionLookup,
  held: LevelDefinitions,
): DefinitionLookup {
  return new Proxy(lookup, {
    get(target, property) {
      if (property === 'lookupDefinition') {
        let lookupDefinition: DefinitionLookup['lookupDefinition'] = (
          ref,
          opts,
        ) => {
          let key = `${ref.module}\n${ref.name}`;
          let found = held.get(key);
          if (!found) {
            let started = profiling ? performance.now() : 0;
            found = target.lookupDefinition(ref, opts);
            if (profiling) {
              void found.then(
                () => profileAdd('definitionMs', performance.now() - started),
                () => undefined,
              );
            }
            held.set(key, found);
            // A lookup that failed is not kept: the next search asks again.
            found.catch(() => held.delete(key));
          }
          return found;
        };
        return lookupDefinition;
      }
      let value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
