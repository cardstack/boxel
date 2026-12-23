import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { trimExecutableExtension } from '@cardstack/runtime-common';
import { lowerOperationDeclarations } from '@cardstack/runtime-common/card-operations';
import type { ResolverContext } from '@cardstack/runtime-common/definition-resolver/types';
import { parseModuleIR } from '@cardstack/runtime-common/module-ir/parse';
import type { ModuleIR } from '@cardstack/runtime-common/module-ir/types';
import { lookupPlatformIconModuleIR } from '../../lib/platform-icon-modules.ts';

const packages = fileURLToPath(new URL('../../..', import.meta.url));
// Realms whose authored source is in this repository.
export const REPO_REALMS = {
  '@cardstack/base/': join(packages, 'base'),
  '@cardstack/pretui/': join(packages, 'pretui'),
};

const repoModules = new Map<string, Promise<ModuleIR | 'missing'>>();

export function repoModule(identifier: string): Promise<ModuleIR | 'missing'> {
  let pending = repoModules.get(identifier);
  if (!pending) {
    pending = (async () => {
      for (let [prefix, dir] of Object.entries(REPO_REALMS)) {
        for (let extension of ['.gts', '.ts']) {
          let path = join(dir, identifier.slice(prefix.length) + extension);
          if (identifier.startsWith(prefix) && existsSync(path)) {
            return await parseModuleIR(
              identifier + extension,
              readFileSync(path, 'utf8'),
            );
          }
        }
      }
      return 'missing' as const;
    })();
    repoModules.set(identifier, pending);
  }
  return pending;
}

const lowerOperations =
  lowerOperationDeclarations as ResolverContext['lowerOperations'];

// The resolver's view of a realm holding `files`, beside the base realm.
export function contextFor(
  realmURL: string,
  files: Record<string, string>,
): ResolverContext {
  return {
    async lookupModuleIR(identifier) {
      if (identifier.startsWith(realmURL)) {
        let file = Object.keys(files).find(
          (name) => trimExecutableExtension(realmURL + name) === identifier,
        );
        return file
          ? await parseModuleIR(realmURL + file, files[file])
          : 'missing';
      }
      return identifier.startsWith('@cardstack/')
        ? await repoModule(identifier)
        : 'non-realm';
    },
    lookupIconModuleIR: lookupPlatformIconModuleIR,
    lowerOperations,
  };
}
