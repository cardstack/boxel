import {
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
    this.#modules = new RealmModules(taskArgs, MAX_CACHED_IRS);
    this.#virtualNetwork = taskArgs.virtualNetwork;
  }

  // Rejects before the next module it would read once `signal` is aborted.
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
    if (refsToLookUp(ir).length === 0) {
      return undefined;
    }
    this.#modules.startRun();
    return await importedTargets({ ir, source }, async (identifier) => {
      signal.throwIfAborted();
      return await this.#modules.read(identifier, readAs);
    });
  }
}
