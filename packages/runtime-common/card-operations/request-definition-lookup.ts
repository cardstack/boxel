import type { ResolvedCodeRef } from '../code-ref.ts';
import {
  isTransientDefinitionLookupError,
  type DefinitionCacheEntry,
  type DefinitionLookup,
  type DefinitionLookupOptions,
} from '../definition-lookup.ts';
import type { Definition, ModuleDefinitionResult } from '../index.ts';
import { userInitiatedPriority } from '../queue.ts';
import type { OperationDefinitionLookup } from './dispatch.ts';
import { definitionNotReady, transientDefinitionRefusal } from './types.ts';

// How long a request waits for a definition before it is turned away. A cache
// miss renders the module, which takes a few seconds on an idle prerenderer;
// past this the render is waiting on the queue, and holding the request open
// only invites the caller to retry on top of it.
export const REQUEST_DEFINITION_DEADLINE_MS = 20_000;

// The reads of `DefinitionLookup` a request makes, each taking the priority a
// cache miss renders at.
export interface RequestPathLookup {
  lookupDefinition(
    codeRef: ResolvedCodeRef,
    opts?: DefinitionLookupOptions,
  ): Promise<Definition>;
  lookupDefinitionEntry(
    codeRef: ResolvedCodeRef,
    opts?: DefinitionLookupOptions,
  ): Promise<ModuleDefinitionResult>;
  definitionGeneration?(): number;
}

// The lookup an operation reads through, as the realm's lookup answers it: a
// type that cannot be resolved is a refusal, never an undefined answer.
export interface RequestDefinitionLookup extends OperationDefinitionLookup {
  lookupDefinition(codeRef: ResolvedCodeRef): Promise<Definition>;
  lookupDefinitionEntry(
    codeRef: ResolvedCodeRef,
  ): Promise<ModuleDefinitionResult>;
}

// The realm's definition lookup as a request reaches it.
//
// Two things separate it from the lookup the indexer uses. A cache miss renders
// the module at `userInitiatedPriority`, so a caller waiting on an answer is
// served ahead of a background re-index, whose card renders run at
// `systemInitiatedPriority`: without it the render goes in at the page pool's
// default of 0, below every card render the re-index queued, and a realm with
// a few thousand instances of the module answers nothing until they drain. And
// the wait is bounded: a lookup still unanswered at the deadline refuses with a
// retryable `definition-not-ready` 503 instead of holding the request open. The
// render is left running, so the definition it populates is there for the
// retry.
//
// A lookup that fails transiently refuses with the same 503. Its own error
// would reach readers that turn an unresolvable type into `undefined`, which
// would read the type as one that does not exist.
export function requestDefinitionLookup(
  lookup: RequestPathLookup,
  opts: { deadlineMs?: number } = {},
): RequestDefinitionLookup {
  let deadlineMs = opts.deadlineMs ?? REQUEST_DEFINITION_DEADLINE_MS;
  let options = { priority: userInitiatedPriority };
  return {
    lookupDefinition: (codeRef) =>
      withinDeadline(
        lookup.lookupDefinition(codeRef, options),
        codeRef,
        deadlineMs,
      ),
    lookupDefinitionEntry: (codeRef) =>
      withinDeadline(
        lookup.lookupDefinitionEntry(codeRef, options),
        codeRef,
        deadlineMs,
      ),
    definitionGeneration: lookup.definitionGeneration?.bind(lookup),
  };
}

// A module's whole cache entry, read through the cache as a request reads a
// type: a miss renders the module at `userInitiatedPriority`, and a read still
// unanswered at the deadline refuses with the same retryable 503. Undefined
// where no such module exists.
export async function requestModuleDefinitions(
  lookup: Pick<DefinitionLookup, 'getCachedDefinitions'>,
  moduleURL: string,
  opts: { deadlineMs?: number } = {},
): Promise<DefinitionCacheEntry | undefined> {
  return await withinDeadline(
    lookup.getCachedDefinitions(moduleURL, {
      priority: userInitiatedPriority,
    }),
    moduleURL,
    opts.deadlineMs ?? REQUEST_DEFINITION_DEADLINE_MS,
  );
}

async function withinDeadline<T>(
  pending: Promise<T>,
  codeRef: ResolvedCodeRef | string,
  deadlineMs: number,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () =>
        reject(
          definitionNotReady(
            undefined,
            codeRef,
            `is still being rendered after ${deadlineMs} ms`,
          ),
        ),
      deadlineMs,
    );
  });
  // The race holds a handler on the lookup, so one abandoned at the deadline
  // settles later without surfacing as an unhandled rejection.
  try {
    return await Promise.race([pending, expired]);
  } catch (err: unknown) {
    if (isTransientDefinitionLookupError(err)) {
      throw transientDefinitionRefusal(err.codeRef);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
