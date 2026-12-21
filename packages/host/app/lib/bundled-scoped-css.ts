import type { VirtualNetwork } from '@cardstack/runtime-common';

// Written by the `bundled-scoped-css` vite plugin: each bundled base or Pret
// UI module registers the scoped-CSS specifiers its compiled source imports
// and the bundled modules it pulls in, as it is evaluated. A sibling in the
// same package is named by its path; one in the other package by its full
// `@cardstack/base/…` or `@cardstack/pretui/…` specifier.
// See packages/host/lib/bundled-scoped-css.mjs.
export interface BundledModuleImports {
  css: string[];
  imports: string[];
}

export type BundledPackage = 'base' | 'pretui';

export const BUNDLED_PACKAGE_PREFIX: Record<BundledPackage, string> = {
  base: '@cardstack/base/',
  pretui: '@cardstack/pretui/',
};

const REGISTRY: Record<BundledPackage, string> = {
  base: '__boxelBundledBaseScopedCSS',
  pretui: '__boxelBundledPretuiScopedCSS',
};

export function scopedCSSRegistry(
  pkg: BundledPackage,
): Record<string, BundledModuleImports> {
  return (
    ((globalThis as Record<string, unknown>)[REGISTRY[pkg]] as
      | Record<string, BundledModuleImports>
      | undefined) ?? {}
  );
}

// `@cardstack/pretui/components/select` → ['pretui', 'components/select'];
// a bare sibling name stays in `pkg`.
function locate(
  pkg: BundledPackage,
  imported: string,
): [BundledPackage, string] {
  for (let [other, prefix] of Object.entries(BUNDLED_PACKAGE_PREFIX) as [
    BundledPackage,
    string,
  ][]) {
    if (imported.startsWith(prefix)) {
      return [other, imported.slice(prefix.length)];
    }
  }
  return [pkg, imported];
}

// The stylesheet specifiers of `name` together with those of every bundled
// module reachable from it. A module the loader is never asked for — one only
// ever reached from inside another module's chunk — gets no chance to declare
// its own stylesheet, so whatever pulls it in declares it on its behalf. A
// stylesheet in the module's own package is written relative to the module;
// one in the other package by its full specifier, since no relative path
// crosses between two realms.
export function scopedCSSDepsFor(pkg: BundledPackage, name: string): string[] {
  let deps: string[] = [];
  let seen = new Set<string>();
  let queue: [BundledPackage, string][] = [[pkg, name]];
  while (queue.length) {
    let [currentPkg, current] = queue.shift()!;
    let key = `${currentPkg}:${current}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    let entry = scopedCSSRegistry(currentPkg)[current];
    if (!entry) {
      continue;
    }
    for (let specifier of entry.css) {
      deps.push(
        currentPkg === pkg
          ? rebaseSpecifier(name, current, specifier)
          : `${BUNDLED_PACKAGE_PREFIX[currentPkg]}${resolvePath(current, specifier)}`,
      );
    }
    for (let imported of entry.imports) {
      queue.push(locate(currentPkg, imported));
    }
  }
  return deps;
}

// What a bundled module's shim declares it consumed. The loader resolves a
// declared dep against the module's own URL, which reads a relative stylesheet
// the same as the deps of a fetched module but would mangle a prefixed one, so
// those are resolved to their realm URL here.
export function declaredDeps(
  virtualNetwork: VirtualNetwork,
  pkg: BundledPackage,
  name: string,
): string[] {
  return scopedCSSDepsFor(pkg, name).map((dep) =>
    dep.startsWith('@') ? virtualNetwork.toURLHref(dep) : dep,
  );
}

// `specifier` as a path from the package root, resolved from `declaringName`'s
// directory.
function resolvePath(declaringName: string, specifier: string): string {
  let target = declaringName.split('/').slice(0, -1);
  for (let part of specifier.split('/')) {
    if (part === '.' || part === '') {
      continue;
    } else if (part === '..') {
      target.pop();
    } else {
      target.push(part);
    }
  }
  return target.join('/');
}

// A declared dep is resolved against the URL of the module that declared it,
// so a specifier borrowed from elsewhere in the bundle has to be rewritten to
// point at the same file from the borrower's directory. `./embedded.gts…css`,
// as `default-templates/embedded` spells it, becomes `./default-templates/
// embedded.gts…css` when `card-api` declares it.
function rebaseSpecifier(
  fromName: string,
  declaringName: string,
  specifier: string,
): string {
  if (fromName === declaringName) {
    return specifier;
  }
  let target = resolvePath(declaringName, specifier).split('/');
  let up = fromName
    .split('/')
    .slice(0, -1)
    .map(() => '..');
  return [...(up.length ? up : ['.']), ...target].join('/');
}
