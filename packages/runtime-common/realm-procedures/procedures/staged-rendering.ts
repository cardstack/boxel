// What an automation run's read of what indexing made for a path meets when
// the run has staged something it depends on (ADR 027 §1.3). The index holds
// only what the realm made from its committed files, so the read can't answer
// for a path the run staged or removed, nor for one whose index rows depend on
// a file the run staged. The reads that answer from the index (a card's HTML
// and markdown, and the dependency reports) each take this as a result, which
// their adapter words: the path is gone (`removed`), or the read is
// unavailable for the run (`staged`, `depends`).

import type { LocalPath, RealmPaths } from '../../paths.ts';

export type StagedRendering =
  // The run staged the removal of `path`, so it sees nothing there.
  | { kind: 'removed'; path: LocalPath }
  // The run staged a file at one of the paths.
  | { kind: 'staged' }
  // The paths' index rows depend on `on`, which the run staged or removed.
  | { kind: 'depends'; on: string };

// The paths a dependency report reads for the URL it is asked about: a card
// is named by its URL or by its document's. Undefined for a URL outside the
// realm, or one that doesn't parse, which no staged file of the run's in this
// realm can touch.
export function dependencyPathsOf(
  paths: RealmPaths,
  toURL: (href: string) => URL,
  href: string,
): LocalPath[] | undefined {
  let url: URL;
  try {
    url = toURL(href);
  } catch {
    return undefined;
  }
  if (!paths.inRealm(url)) {
    return undefined;
  }
  let local = paths.local(url).replace(/\.json$/, '') || 'index';
  return [`${local}.json` as LocalPath, paths.local(url)];
}
