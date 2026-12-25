import {
  importedHelperNames,
  importedHelpers,
  type ImportedHelperNames,
} from '../definition-resolver/helper-names.ts';
import { RealmPaths } from '../index.ts';
import { parseModuleIR } from '../module-ir/parse.ts';
import { RealmModules } from '../node-definitions/node-definitions.ts';
import type { TaskArgs } from './index.ts';
import type { LintArgs } from './lint.ts';

// Every worker that lints keeps its own cache, and a source imports few
// helpers.
const MAX_CACHED_IRS = 100;

// Looks up the `def` names of the BXL helpers a source imports, for the lint
// rule to check `bxl.with` keys against. It reads the modules that declare them
// as the realm serves them, so a helper that isn't saved yet has no name here.
export class HelperNameLookup {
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
  ): Promise<ImportedHelperNames | undefined> {
    // Most sources pass no helpers, and needn't be parsed to tell.
    if (!imports || !filename || !/\bwith\s*\(/.test(source)) {
      return undefined;
    }
    let { realmURL, readAs } = imports;
    let url = new RealmPaths(new URL(realmURL)).fileURL(filename);
    let ir = await parseModuleIR(
      this.#virtualNetwork.unresolveURL(url.href),
      source,
    );
    if (importedHelpers(ir).length === 0) {
      return undefined;
    }
    this.#modules.startRun();
    return await importedHelperNames({ ir, source }, async (identifier) => {
      signal.throwIfAborted();
      return await this.#modules.read(identifier, readAs);
    });
  }
}
