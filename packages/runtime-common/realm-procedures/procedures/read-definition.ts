// `readDefinition`: what a realm records about one exported card, field or
// file type, as a procedure (ADR 055 §1.1, §1.3). The definition route
// (`GET <realm>/_definition?module=…&name=…`) serves it, and `/mcp`'s
// in-process access runs it through `Realm.execute`
// (`RealmAccess.readDefinition`), so the two give one answer for one caller
// (ADR 057 §1.1). Both answer `definitionDocument` of what it reads.
//
// The answer is the type's definition as the realm's definition cache holds
// it: its kind, display name, every field (its own and the ones it inherits)
// and the operations it declares. It is a projection of the cached
// `Definition`, never the whole entry: the interned field ids and the lowered
// operation programs are the cache's own format, not an answer.
//
// The definition comes from the module realm's own render of the module,
// which runs as the realm's owner, so the lookup checks nothing about the
// caller. Clear on the realm that holds the module is that check, which is
// why a module outside the realm running the procedure is refused rather than
// looked up.
//
// Most reads are a cache hit, one database read. A miss renders the module in
// the prerender pool, so the work takes one token from the `definition-miss`
// bucket before it reads through the cache, and only then (`WorkLimits`). A
// module cached as an error takes none (see `read`). The
// read-through is bounded by the realm's request deadline: a definition that
// isn't built in time, or whose lookup failed in a way that says nothing about
// whether the type exists, is answered as not ready, with when to retry.
//
// A run that has staged a file or a removal in the realm is refused
// (`run-staged`, ADR 027 §1.3): the cache holds only what the realm's
// committed modules define.

import type { ResolvedCodeRef } from '../../code-ref.ts';
import { DEFINITION_NOT_READY_CODE } from '../../definition-not-ready.ts';
import { isFilterRefersToNonexistentTypeError } from '../../definition-lookup.ts';
import type { DefinitionKind, FieldDefinition } from '../../definitions.ts';
import {
  isAbsoluteIdentifier,
  isPrefixForm,
  rri,
  type RealmResourceIdentifier,
} from '../../realm-identifiers.ts';
import type { ModuleDefinitionResult } from '../../index.ts';
import {
  isOperationFailure,
  type OperationDefinition,
  type OperationParamDefinition,
} from '../../card-operations/types.ts';
import type { Clearance } from '../clearance.ts';
import { defineProcedure, type WorkLimits } from '../contract.ts';
import type {
  RealmDescriptor,
  RealmProcedure,
  RealmProcedureHost,
} from '../procedure.ts';
import type { Refusal, RefusalReason } from '../refusal.ts';
import { runStagedMessage } from './indexing-errors.ts';

export interface ReadDefinitionInput {
  // The type: its module, in the realm running the procedure, in URL or
  // prefix form, and the name the module exports it under. Either is empty
  // when the request named none.
  codeRef: ResolvedCodeRef;
}

// One field of a type, as its definition records it: its kind of field, and
// its own type, or for a link the card type it links to (`fieldOrCard`).
export type DefinitionFieldSummary = { name: string } & Pick<
  FieldDefinition,
  'type' | 'fieldOrCard' | 'isPrimitive' | 'isComputed'
>;

// One operation the type declares. Only declared operations are recorded:
// the base operations every card has are not.
export interface DefinitionOperationSummary {
  name: string;
  // The built-in behavior that carries the operation out, which tells a read
  // from a write.
  base: OperationDefinition['base'];
  params?: Record<string, OperationParamDefinition>;
}

// The answer for a type the cache holds a definition of.
export interface TypeDefinitionSummary {
  module: RealmResourceIdentifier;
  name: string;
  kind: DefinitionKind;
  displayName: string | null;
  fields: DefinitionFieldSummary[];
  operations: DefinitionOperationSummary[];
}

export type DefinitionRead =
  | { kind: 'definition'; definition: TypeDefinitionSummary }
  // The definition couldn't be read just now; asking again after
  // `retryAfterSeconds` may find it.
  | {
      kind: 'not-ready';
      title: string;
      detail: string;
      retryAfterSeconds: number | undefined;
    }
  // The module holds no such export, or no such module exists.
  | undefined;

// A definition comes from the realm's code, which no policy grant opens, so
// the realm ACL alone decides who may read it (`RouteOptions.aclOnly`), as it
// does for the realm's type summary and its indexing errors.
export const READ_DEFINITION: RealmDescriptor = {
  name: 'definition.read',
  level: 'read',
  posture: { aclOnly: true },
};

// What the procedure reads of the realm.
type Reads = Pick<
  RealmProcedureHost,
  'paths' | 'runHasStaged' | 'cachedDefinitionEntry' | 'definitionEntry'
>;

export const readDefinition: RealmProcedure<
  ReadDefinitionInput,
  DefinitionRead,
  Reads
> = defineProcedure(READ_DEFINITION, read);

async function read(
  { codeRef: named }: ReadDefinitionInput,
  clearance: Clearance,
  host: Reads,
  limits: WorkLimits,
): Promise<DefinitionRead | Refusal> {
  if (!named.module || !named.name) {
    return refusal(
      clearance,
      { code: 'invalid-input' },
      'a definition read names a module and the name it exports the type under',
    );
  }
  // The membership check below compares spellings, and the lookup reads the
  // module it normalizes to, so the module is normalized first: a module
  // spelled inside the realm that resolves outside it would otherwise be
  // looked up as its own realm's owner, past this realm's Clear.
  let module = normalizedModule(named.module);
  if (!module) {
    return refusal(
      clearance,
      { code: 'invalid-input' },
      `${named.module} is not a module URL or a prefix-form name without dot segments`,
    );
  }
  let codeRef: ResolvedCodeRef = { module, name: named.name };
  if (!host.paths.inRealm(codeRef.module)) {
    return refusal(
      clearance,
      { code: 'invalid-input' },
      `${codeRef.module} is not in the realm ${host.paths.url}`,
    );
  }
  let { run } = clearance;
  if (run && (await host.runHasStaged(run))) {
    return refusal(
      clearance,
      { code: 'run-staged', id: codeRef.module },
      runStagedMessage('the definition'),
    );
  }

  let cached = await host.cachedDefinitionEntry(codeRef);
  if (cached.status === 'found') {
    return summaryOf(codeRef, cached.entry);
  }
  if (cached.status === 'missing-export') {
    return undefined;
  }
  // Only a module the cache holds nothing for is rendered for this caller,
  // so only that takes from the bucket. A module cached as an error is read
  // through without a token: the lookup answers it from the cache until the
  // error expires, then renders it again at most once per expiry, whoever
  // asks, so a caller retrying a broken type is told why each time rather
  // than running out of tokens.
  if (cached.status === 'not-cached') {
    let limited = await limits.take('definition-miss');
    if (limited) {
      return limited;
    }
  }
  try {
    return summaryOf(codeRef, await host.definitionEntry(codeRef));
  } catch (e: unknown) {
    if (isOperationFailure(e) && e.error.code === DEFINITION_NOT_READY_CODE) {
      let retryAfterSeconds = e.error.meta?.retryAfterSeconds;
      return {
        kind: 'not-ready',
        title: e.error.title,
        detail: e.error.detail ?? e.message,
        retryAfterSeconds:
          typeof retryAfterSeconds === 'number' ? retryAfterSeconds : undefined,
      };
    }
    if (!isFilterRefersToNonexistentTypeError(e)) {
      throw e;
    }
    // The lookup says only that it found no definition. The cache, which the
    // read-through just wrote, says whether the module failed to load, which
    // the caller can fix, or holds no such type.
    let after = await host.cachedDefinitionEntry(codeRef);
    if (after.status === 'module-error') {
      return refusal(
        clearance,
        { code: 'unprocessable' },
        `the module ${codeRef.module} did not load, so ${codeRef.name} has no definition: ${causeOf(e)}`,
      );
    }
    return undefined;
  }
}

function summaryOf(
  codeRef: ResolvedCodeRef,
  { definition }: ModuleDefinitionResult,
): DefinitionRead {
  return {
    kind: 'definition',
    definition: {
      module: codeRef.module,
      name: codeRef.name,
      kind: definition.type,
      displayName: definition.displayName,
      fields: Object.entries(definition.fields).flatMap(([name, id]) => {
        let field = definition.fieldDefs[id];
        return field
          ? [
              {
                name,
                type: field.type,
                fieldOrCard: field.fieldOrCard,
                isPrimitive: field.isPrimitive,
                isComputed: field.isComputed,
              },
            ]
          : [];
      }),
      operations: Object.entries(definition.operations ?? {}).map(
        ([name, operation]) => ({
          name,
          base: operation.base,
          ...(operation.params ? { params: operation.params } : {}),
        }),
      ),
    },
  };
}

// A module as the lookup will read it: a URL with its dot segments resolved,
// or a name in prefix form as given. Undefined for a module that isn't a URL,
// or that still names a dot segment once its escapes are decoded, which the
// lookup could resolve differently from the spelling the realm checked.
export function normalizedModule(
  module: RealmResourceIdentifier,
): RealmResourceIdentifier | undefined {
  let normalized: string = module;
  if (!isPrefixForm(module)) {
    if (!isAbsoluteIdentifier(module)) {
      return undefined;
    }
    try {
      // eslint-disable-next-line @cardstack/boxel/no-url-from-realm-identifier -- the isPrefixForm and isAbsoluteIdentifier guards above admit only an http(s) URL here
      normalized = new URL(module).href;
    } catch {
      return undefined;
    }
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(normalized);
  } catch {
    return undefined;
  }
  return decoded.split(/[/\\]/).some((part) => part === '.' || part === '..')
    ? undefined
    : rri(normalized);
}

// The JSON:API document both the route and `/mcp` answer a definition with.
// Its id names the type as the request named it: its module and its name.
export function definitionDocument(definition: TypeDefinitionSummary) {
  return {
    data: {
      type: 'definition' as const,
      id: `${definition.module}/${definition.name}`,
      attributes: { ...definition },
    },
  };
}

// What the lookup recorded about why the module didn't load: the cached
// error's own message, or the lookup's words for an export that failed.
function causeOf(error: Error): string {
  let cause = (error as { cause?: unknown }).cause;
  if (typeof cause === 'string') {
    return cause;
  }
  if (
    typeof cause === 'object' &&
    cause !== null &&
    'error' in cause &&
    typeof (cause as { error?: { message?: unknown } }).error?.message ===
      'string'
  ) {
    return (cause as { error: { message: string } }).error.message;
  }
  return error.message;
}

export function refusal(
  clearance: Clearance,
  reason: RefusalReason,
  message: string,
): Refusal {
  return {
    refusal: true,
    kind: 'final',
    reason,
    requester: clearance.requester,
    ...(clearance.effectiveUser
      ? { effectiveUser: clearance.effectiveUser }
      : {}),
    message,
  };
}
