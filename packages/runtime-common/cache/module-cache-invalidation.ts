import type { LocalPath, RealmPaths } from '../paths.ts';
import { executableExtensions } from '../index.ts';
import { isUrlLike } from '../realm-identifiers.ts';
import type { VirtualNetwork } from '../virtual-network.ts';

export interface CachedModuleDependencyEntry {
  canonicalPath: LocalPath;
  dependencyKeys: Set<string>;
}

export function moduleDependencyKey(localPath: LocalPath): string {
  for (let extension of executableExtensions) {
    if (localPath.endsWith(extension)) {
      return localPath.slice(0, -extension.length);
    }
  }
  return localPath;
}

export function collectDependentModuleCacheInvalidations(
  changedDependencyKeys: Set<string>,
  cacheEntries: Iterable<CachedModuleDependencyEntry>,
): Set<LocalPath> {
  if (changedDependencyKeys.size === 0) {
    return new Set();
  }
  let depsByCanonicalPath = new Map<LocalPath, Set<string>>();
  for (let cachedEntry of cacheEntries) {
    if (!depsByCanonicalPath.has(cachedEntry.canonicalPath)) {
      depsByCanonicalPath.set(
        cachedEntry.canonicalPath,
        cachedEntry.dependencyKeys,
      );
    }
  }

  let invalidated = new Set<LocalPath>();
  let seenDependencyKeys = new Set(changedDependencyKeys);
  let pendingDependencyKeys = [...changedDependencyKeys];
  while (pendingDependencyKeys.length > 0) {
    let changedDependencyKey = pendingDependencyKeys.pop()!;
    for (let [modulePath, moduleDeps] of depsByCanonicalPath) {
      if (
        invalidated.has(modulePath) ||
        !moduleDeps.has(changedDependencyKey)
      ) {
        continue;
      }
      invalidated.add(modulePath);
      let dependencyKey = moduleDependencyKey(modulePath);
      if (!seenDependencyKeys.has(dependencyKey)) {
        seenDependencyKeys.add(dependencyKey);
        pendingDependencyKeys.push(dependencyKey);
      }
    }
  }
  return invalidated;
}

// The dependency keys of a module: the in-realm modules its import and
// export specifiers name, as `transpileModule` collects them.
export function extractModuleDependencyKeys(
  importSpecifiers: Iterable<string>,
  canonicalPath: LocalPath,
  paths: RealmPaths,
  virtualNetwork: VirtualNetwork,
): Set<string> {
  let dependencies = new Set<string>();
  let moduleRRI = paths.fileRRI(canonicalPath);
  for (let specifier of importSpecifiers) {
    // A bare specifier that is not a registered prefix (an npm package) names
    // nothing in any realm.
    if (
      !isUrlLike(specifier) &&
      !virtualNetwork.isRegisteredPrefix(specifier)
    ) {
      continue;
    }
    try {
      // Resolved to URL form so that an import of one of the realm's own
      // modules by its prefix lands on the same key as a relative import.
      // Relative and URL imports resolve in the realm's own URL space. A
      // prefix resolves to the realm's real URL, so when the realm is served
      // under a virtual URL that misses and is mapped back.
      let resolved = virtualNetwork.resolveURL(specifier, moduleRRI);
      if (
        !paths.inRealm(resolved) &&
        virtualNetwork.isRegisteredPrefix(specifier)
      ) {
        resolved =
          virtualNetwork.mapURL(resolved, 'real-to-virtual') ?? resolved;
      }
      if (!paths.inRealm(resolved)) {
        continue;
      }
      dependencies.add(moduleDependencyKey(paths.local(resolved)));
    } catch (_err) {
      // ignore unresolvable import specifiers
    }
  }
  return dependencies;
}
