import type { ErrorDetails } from './error.ts';
import type { ModuleResource } from './resource-types.ts';
import { isCardResource, isModuleResource } from './resource-types.ts';
import type { LooseCardResource } from './index.ts';
import { mergeRelationships } from './merge-relationships.ts';

export type AtomicOperationType = 'add' | 'update' | 'remove';

export interface AtomicOperationDocument {
  'atomic:operations': AtomicOperation[];
}

export interface AtomicOperation {
  op: AtomicOperationType;
  href: string;
  data?: ModuleResource | LooseCardResource;
}

type AtomicPayloadErrorStatusCodes = 400 | 401 | 403 | 404 | 405 | 409 | 422;

export interface AtomicPayloadValidationError extends ErrorDetails {
  title: string;
  detail: string;
  status: AtomicPayloadErrorStatusCodes;
}
export interface AtomicOperationResult {
  data: {
    id: string; //full path
  };
  meta?: {
    href?: string; //local path
    created?: number | null;
    // Set on the result of a `remove`: the file at this id is gone.
    removed?: true;
  };
}

export function filterAtomicOperations(
  operations: AtomicOperation[],
): (AtomicOperation & { data: LooseCardResource | ModuleResource })[] {
  return operations.filter(
    (op): op is AtomicOperation & { data: LooseCardResource } =>
      (op.data != null && isCardResource(op.data)) || isModuleResource(op.data),
  );
}

//This helper ensures that the atomic document is re-ordered correctly
export function createAtomicDocument(
  operations: AtomicOperation[],
): AtomicOperationDocument {
  return {
    'atomic:operations': operations,
  };
}

// The operations of an atomic request that remove a file. A `remove` names
// the file by `href` and carries no `data`.
export function atomicRemovals(
  operations: AtomicOperation[],
): AtomicOperation[] {
  return operations.filter((op) => op.op === 'remove');
}

// What an `update` of a card does when its request asks for a merge
// (`_atomic?update=merge`): each top-level attribute and relationship the
// update names replaces the stored one whole, and every field it leaves out
// keeps what the file holds, a derived field's kept value among them. That is
// what a `PATCH` leaves for a document naming whole fields, and what a client
// sending only the fields it changed means. Without the request asking, an
// `update` replaces the card's document, as a file sync expects.
export function mergeCardUpdate(
  stored: LooseCardResource,
  update: LooseCardResource,
): LooseCardResource {
  let attributes = { ...(stored.attributes ?? {}) };
  for (let [name, value] of Object.entries(update.attributes ?? {})) {
    attributes[name] = value;
  }
  let meta = { ...(stored.meta ?? {}), ...(update.meta ?? {}) };
  // The field metadata of a field the update names is the update's: the
  // stored entries for it, and for its `<field>.<n>` members, describe the
  // value being replaced.
  let storedFields = { ...(stored.meta?.fields ?? {}) };
  for (let key of Object.keys(storedFields)) {
    let field = key.split('.')[0];
    if (
      update.attributes &&
      Object.prototype.hasOwnProperty.call(update.attributes, field)
    ) {
      delete storedFields[key];
    }
  }
  let fields = { ...storedFields, ...(update.meta?.fields ?? {}) };
  if (Object.keys(fields).length > 0) {
    meta.fields = fields;
  } else {
    delete meta.fields;
  }
  let relationships = mergeRelationships(
    stored.relationships,
    update.relationships,
  );
  let merged: LooseCardResource = {
    ...stored,
    ...update,
    attributes,
    meta: meta as LooseCardResource['meta'],
  };
  if (relationships && Object.keys(relationships).length > 0) {
    merged.relationships = relationships;
  } else {
    delete merged.relationships;
  }
  return merged;
}
