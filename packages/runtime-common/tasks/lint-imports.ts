import {
  importedKey,
  importedTargets,
  mayNeedLookup,
  refsToLookUp,
  type ImportedTargets,
} from '../definition-resolver/imported-targets.ts';
import { RealmPaths } from '../index.ts';
import { parseModuleIR } from '../module-ir/parse.ts';
import { RealmModules } from '../node-definitions/node-definitions.ts';
import type { TaskArgs } from './index.ts';
import type { LintArgs } from './lint.ts';

// Every worker that lints keeps its own cache, and a source reaches few
// modules.
const MAX_CACHED_IRS = 100;

// Looks up what a source's definitions import, for the lint rule to judge the
// parents, field types and BXL helpers that other modules declare. It reads
// those modules as the realm serves them, so one that isn't saved yet has no
// answer here.
export class ImportLookup {
  #modules: RealmModules;
  #virtualNetwork: TaskArgs['virtualNetwork'];

  constructor(taskArgs: TaskArgs) {
    this.#modules = new RealmModules(taskArgs, {
      maxCachedIRs: MAX_CACHED_IRS,
    });
    this.#virtualNetwork = taskArgs.virtualNetwork;
  }

  // Rejects before the next file it would read once `signal` is aborted.
  async of(
    { source, filename, imports }: LintArgs,
    signal: AbortSignal,
  ): Promise<ImportedTargets | undefined> {
    if (!imports || !filename || !mayNeedLookup(source)) {
      return undefined;
    }
    let { realmURL, readAs } = imports;
    let url = new RealmPaths(new URL(realmURL)).fileURL(filename);
    let ir = await parseModuleIR(
      this.#virtualNetwork.unresolveURL(url.href),
      source,
    );
    let refs = refsToLookUp(ir);
    if (refs.length === 0) {
      return undefined;
    }
    this.#modules.startRun();
    let targets = await importedTargets({ ir, source }, (identifier) =>
      this.#modules.read(identifier, readAs, { signal }),
    );
    // Autofix writes a realm's URL as the prefix the realm is registered
    // under, and the rule sees the source after that.
    for (let ref of refs) {
      let target = targets[importedKey(ref)];
      if (target && /^https?:/.test(ref.specifier)) {
        let specifier = this.#virtualNetwork.unresolveURL(ref.specifier);
        targets[importedKey({ ...ref, specifier })] = target;
      }
    }
    return targets;
  }
}
