// `readModuleDefinitions`: every card, field and file type one module of the
// realm exports, as the realm's definition cache holds them, as a procedure
// (ADR 055 §1.1, §1.3). The route `GET <realm>/_module-definitions?module=…`
// serves it, and a code ref field's Browse dialog reads it to list the types
// a module offers.
//
// It reads the module's cache entry the way `readDefinition` reads one of
// its types, under the same rules: a module outside the realm is refused, a
// run that has staged changes is refused, a cache miss renders the module and
// takes one token from the `definition-miss` bucket first, and a render not
// finished by the request deadline is answered as not ready. It answers every
// kind of type and leaves choosing among them to the caller.

import {
  DEFINITION_NOT_READY_CODE,
  DEFINITION_NOT_READY_TITLE,
  DEFINITION_RETRY_AFTER_SECONDS,
} from '../../definition-not-ready.ts';
import {
  isTransientModuleError,
  type DefinitionCacheEntry,
} from '../../definition-lookup.ts';
import type { DefinitionKind } from '../../definitions.ts';
import type { ErrorEntry } from '../../error.ts';
import type { RealmResourceIdentifier } from '../../realm-identifiers.ts';
import { isOperationFailure } from '../../card-operations/types.ts';
import type { Clearance } from '../clearance.ts';
import { defineProcedure, type WorkLimits } from '../contract.ts';
import type {
  RealmDescriptor,
  RealmProcedure,
  RealmProcedureHost,
} from '../procedure.ts';
import type { Refusal } from '../refusal.ts';
import { runStagedMessage } from './indexing-errors.ts';
import { normalizedModule, refusal } from './read-definition.ts';

export interface ReadModuleDefinitionsInput {
  // The module, in the realm running the procedure, in URL or prefix form.
  // Empty when the request named none.
  module: RealmResourceIdentifier;
}

// One type the module exports.
export interface ModuleExportSummary {
  name: string;
  kind: DefinitionKind;
  displayName: string | null;
}

export type ModuleDefinitionsRead =
  | {
      kind: 'definitions';
      module: RealmResourceIdentifier;
      exports: ModuleExportSummary[];
    }
  // The module couldn't be read just now; asking again after
  // `retryAfterSeconds` may find it.
  | {
      kind: 'not-ready';
      title: string;
      detail: string;
      retryAfterSeconds: number | undefined;
    }
  // No such module exists.
  | undefined;

// The realm ACL alone decides who may read the realm's code, as it does for
// one type's definition (`READ_DEFINITION`).
export const READ_MODULE_DEFINITIONS: RealmDescriptor = {
  name: 'module-definitions.read',
  level: 'read',
  posture: { aclOnly: true },
};

type Reads = Pick<
  RealmProcedureHost,
  'paths' | 'runHasStaged' | 'cachedModuleDefinitions' | 'moduleDefinitions'
>;

export const readModuleDefinitions: RealmProcedure<
  ReadModuleDefinitionsInput,
  ModuleDefinitionsRead,
  Reads
> = defineProcedure(READ_MODULE_DEFINITIONS, read);

async function read(
  { module: named }: ReadModuleDefinitionsInput,
  clearance: Clearance,
  host: Reads,
  limits: WorkLimits,
): Promise<ModuleDefinitionsRead | Refusal> {
  if (!named) {
    return refusal(
      clearance,
      { code: 'invalid-input' },
      'a module definitions read names a module',
    );
  }
  // Normalized before the membership check, for the reason `readDefinition`
  // gives.
  let module = normalizedModule(named);
  if (!module) {
    return refusal(
      clearance,
      { code: 'invalid-input' },
      `${named} is not a module URL or a prefix-form name without dot segments`,
    );
  }
  if (!host.paths.inRealm(module)) {
    return refusal(
      clearance,
      { code: 'invalid-input' },
      `${module} is not in the realm ${host.paths.url}`,
    );
  }
  let { run } = clearance;
  if (run && (await host.runHasStaged(run))) {
    return refusal(
      clearance,
      { code: 'run-staged', id: module },
      runStagedMessage('the module definitions'),
    );
  }

  let entry = await host.cachedModuleDefinitions(module);
  // A module cached as an error is read through too, as in `readDefinition`:
  // the read answers the row until it expires, then renders the module again,
  // so a caller retrying a broken or slow module gets a fresh answer. Only a
  // module the cache holds nothing for is rendered for this caller, so only
  // that takes from the bucket.
  if (!entry || entry.error) {
    if (!entry) {
      let limited = await limits.take('definition-miss');
      if (limited) {
        return limited;
      }
    }
    try {
      entry = await host.moduleDefinitions(module);
    } catch (e: unknown) {
      if (isOperationFailure(e) && e.error.code === DEFINITION_NOT_READY_CODE) {
        let retryAfterSeconds = e.error.meta?.retryAfterSeconds;
        return {
          kind: 'not-ready',
          title: e.error.title,
          detail: e.error.detail ?? e.message,
          retryAfterSeconds:
            typeof retryAfterSeconds === 'number'
              ? retryAfterSeconds
              : undefined,
        };
      }
      throw e;
    }
    if (!entry) {
      return undefined;
    }
  }
  return answerFor(module, entry, clearance);
}

function answerFor(
  module: RealmResourceIdentifier,
  entry: DefinitionCacheEntry,
  clearance: Clearance,
): ModuleDefinitionsRead | Refusal {
  let exports: ModuleExportSummary[] = [];
  let failed: ErrorEntry | undefined;
  // The entry keys each definition by its type's full key, `<module>/<name>`,
  // and an export name holds no slash.
  for (let [key, result] of Object.entries(entry.definitions)) {
    if ('definition' in result) {
      exports.push({
        name: key.slice(key.lastIndexOf('/') + 1),
        kind: result.definition.type,
        displayName: result.definition.displayName,
      });
    } else {
      failed ??= result;
    }
  }
  // A module whose render failed outright, or whose every type failed to
  // build, defines nothing. A render that didn't finish says nothing about
  // the module, so it is not ready; any other failure is the module's own,
  // which the caller can fix. A 404 here is one of the module's imports: the
  // cache keeps no row for a module that is itself missing.
  let error = entry.error ?? failed;
  if (error && exports.length === 0) {
    if (isTransientModuleError(error)) {
      return {
        kind: 'not-ready',
        title: DEFINITION_NOT_READY_TITLE,
        detail: `the module ${module} could not be rendered just now; retry shortly`,
        retryAfterSeconds: DEFINITION_RETRY_AFTER_SECONDS,
      };
    }
    return refusal(
      clearance,
      { code: 'unprocessable' },
      `the module ${module} did not load: ${error.error.message}`,
    );
  }
  exports.sort((a, b) => a.name.localeCompare(b.name));
  return { kind: 'definitions', module, exports };
}

// The JSON:API document the route answers with. Its id is the module.
export function moduleDefinitionsDocument(
  read: Extract<ModuleDefinitionsRead, { kind: 'definitions' }>,
) {
  return {
    data: {
      type: 'module-definitions' as const,
      id: read.module,
      attributes: { module: read.module, exports: read.exports },
    },
  };
}
