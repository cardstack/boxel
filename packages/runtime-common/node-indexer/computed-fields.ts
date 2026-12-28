import {
  createLinkedEvaluationPass,
  LinkedCompound,
  type LinkedCard,
  type LinkedCardMeta,
  type LinkedCardType,
  type LinkedComputed,
  type LinkedEvaluationPass,
  type LinkedFieldDefinition,
  type LinkedFields,
  type LinkedFormula,
  type LinkedStoredFields,
} from '@cardstack/bxl';

import type { CodeRef } from '../code-ref.ts';
import type {
  ComputedField,
  ResolvedDefinition,
  ResolvedFieldDefinition,
} from '../definition-resolver/types.ts';
import { internalKeyOf } from '../internal-key.ts';
import { isPlainObject } from '../is-plain-object.ts';
import { resolveRRIReference } from '../realm-identifiers.ts';
import { baseComputed, type ComputedFieldContext } from './base-computeds.ts';
import {
  missingValue,
  typeKeys,
  type CardContext,
  type StoredFields,
  type StoredValue,
} from './stored-fields.ts';

export interface ComputedFieldsInput
  extends CardContext, Pick<ComputedFieldContext, 'resolveURL'> {
  // What the realm keeps beside the card's fields, as the browser's index
  // visit gives it to the card: `lastModified` in epoch seconds, `realmInfo`,
  // and the `captures` the card has.
  meta?: LinkedCardMeta;
}

// What a card's row doesn't show of how its computed fields came to be. A path
// is the search doc's, such as `items[0].total`.
export interface ComputedFieldFacts {
  // See `NodeIndexResultFacts.undefinedReads`.
  undefinedReads: string[];
  // The fields that are `null` because they read themselves.
  nulledFields: { field: string; reason: 'computed-cycle' }[];
  // The fields that are `null` because their evaluation failed. The browser
  // gives `null` only for a spreadsheet error, such as `#DIV/0!`, and for any
  // other fails to index the card.
  failedFields: { field: string; error: string }[];
}

// How many computed values can nest, one computed inside another. Only a type
// that computes a value of its own type inside itself gets near it, and one
// that does so without end fails the browser's render too.
const MAX_COMPUTED_DEPTH = 16;

// Evaluates the computed fields of a card, and of every compound value in it,
// and adds their values to the stored ones. A field whose value depends on a
// query's results has none, as the browser's row leaves it out: one the
// definition marks `tainted` isn't run, and any other shows it when it runs.
// Nor has a computed link that links to nothing. A field whose evaluation fails
// is `null`.
//
// Throws for a computed field of the base realm's that has no implementation
// in `base-computeds.ts`, since a row without it would be wrong.
export async function evaluateComputedFields(
  stored: StoredFields,
  input: ComputedFieldsInput,
): Promise<ComputedFieldFacts> {
  let evaluation = new Evaluation(input);
  await evaluation.evaluateCard(stored);
  return {
    undefinedReads: [...evaluation.undefinedReads].sort(),
    nulledFields: evaluation.nulledFields,
    failedFields: evaluation.failedFields,
  };
}

class Evaluation {
  undefinedReads = new Set<string>();
  nulledFields: ComputedFieldFacts['nulledFields'] = [];
  failedFields: ComputedFieldFacts['failedFields'] = [];
  #input: ComputedFieldsInput;
  #pass: LinkedEvaluationPass;
  // By the key of the definition. A type that reaches itself is the same
  // object there.
  #types = new Map<string, LinkedCardType>();
  // By a type's fields, which are what a value the pass makes keeps of it.
  #definitions = new Map<LinkedFields, ResolvedDefinition>();
  // Each compound value as the pass holds it and as the row does.
  #compounds = new Map<StoredFields, LinkedCompound>();
  #storedCompounds = new Map<LinkedCompound, StoredFields>();

  constructor(input: ComputedFieldsInput) {
    this.#input = input;
    // Linked cards aren't read: each reads as one that couldn't be loaded.
    this.#pass = createLinkedEvaluationPass({
      read: async () => ({ status: 'not-found' }),
    });
  }

  async evaluateCard(stored: StoredFields) {
    let card: LinkedCard = {
      id: this.#input.id,
      type: await this.#typeOf(stored.definition),
      fields: await this.#fieldsOf(stored),
      meta: this.#input.meta,
    };
    await this.#evaluate(card, stored, undefined, '', 0);
  }

  // `path` is the value's path in the search doc, with a dot after it, or
  // empty for the card. A value a formula took from elsewhere in the card is
  // evaluated at both paths, the second time from the pass's memo.
  async #evaluate(
    card: LinkedCard,
    stored: StoredFields,
    compound: LinkedCompound | undefined,
    path: string,
    depth: number,
  ) {
    let { fields, fieldDefs } = stored.definition;
    for (let [name, id] of Object.entries(fields)) {
      let field: ResolvedFieldDefinition = fieldDefs[id];
      if (field.isComputed && !field.computed?.tainted) {
        let { value, undefinedRead, tainted, reason, error } =
          await this.#pass.evaluateField(card, name, compound);
        if (tainted) {
          continue;
        }
        if (undefinedRead) {
          this.undefinedReads.add((path + name).replace(/\[\d+\]/g, ''));
        }
        if (reason === 'computed-cycle') {
          this.nulledFields.push({ field: path + name, reason });
        } else if (reason) {
          this.failedFields.push({ field: path + name, error: error ?? '' });
        }
        let result = await this.#storedValue(name, field, value);
        if (result && holdsInvalidDate(field, result)) {
          this.failedFields.push({
            field: path + name,
            error: 'Invalid time value',
          });
          result = { kind: 'primitive', value: null };
        }
        if (result) {
          stored.values.set(name, result);
        }
      }
    }
    for (let [name, value] of stored.values) {
      let isComputed = fieldDefs[fields[name]].isComputed;
      if (isComputed && depth === MAX_COMPUTED_DEPTH) {
        throw new Error(`computed field '${name}' computes values without end`);
      }
      let inner =
        value.kind === 'compound'
          ? [value.value]
          : value.kind === 'compounds'
            ? (value.values ?? [])
            : [];
      for (let [i, item] of inner.entries()) {
        await this.#evaluate(
          card,
          item,
          await this.#compoundOf(item),
          `${path}${name}${value.kind === 'compounds' ? `[${i}]` : ''}.`,
          isComputed ? depth + 1 : depth,
        );
      }
    }
  }

  async #typeOf(definition: ResolvedDefinition): Promise<LinkedCardType> {
    let keys = typeKeys(definition);
    let known = this.#types.get(keys[0]);
    if (known) {
      return known;
    }
    let fields: LinkedFields = {};
    let type: LinkedCardType = {
      fields,
      keys,
      displayName: definition.typeName ?? undefined,
    };
    this.#types.set(keys[0], type);
    this.#definitions.set(fields, definition);
    for (let [name, id] of Object.entries(definition.fields)) {
      fields[name] = await this.#fieldOf(
        name,
        definition.fieldDefs[id],
        definition,
      );
    }
    return type;
  }

  async #fieldOf(
    name: string,
    field: ResolvedFieldDefinition,
    definition: ResolvedDefinition,
  ): Promise<LinkedFieldDefinition> {
    let isContained =
      field.type === 'contains' || field.type === 'containsMany';
    let empty =
      field.type === 'contains' && field.isPrimitive
        ? await missingValue(name, field, this.#input, [])
        : undefined;
    return {
      type: field.type,
      ...(isContained && !field.isPrimitive
        ? await this.#typeNamed(field.fieldOrCard)
        : {}),
      ...(empty?.kind === 'primitive' ? { emptyValue: empty.value } : {}),
      ...(field.query || field.computed?.tainted ? { tainted: true } : {}),
      ...(field.isComputed
        ? { computed: await this.#computedOf(name, field, definition) }
        : {}),
    };
  }

  async #typeNamed(codeRef: CodeRef): Promise<LinkedCardType> {
    return await this.#typeOf(await this.#input.lookupDefinition(codeRef));
  }

  async #computedOf(
    name: string,
    { computed, computedBy }: ResolvedFieldDefinition,
    definition: ResolvedDefinition,
  ): Promise<LinkedComputed> {
    if (computed) {
      return await this.#formulaOf(name, computed, definition);
    }
    let native = computedBy && baseComputed(computedBy, name);
    if (!native) {
      throw new Error(
        `the Node indexer cannot compute '${name}' of ${internalKeyOf(definition.codeRef)}`,
      );
    }
    let { resolveURL } = this.#input;
    return {
      native: (self, { displayName, base, meta }) =>
        native(self, {
          displayName: displayName ?? null,
          base,
          meta,
          resolveURL,
        }),
    };
  }

  async #formulaOf(
    name: string,
    computed: ComputedField,
    { helpers, translation }: ResolvedDefinition,
  ): Promise<LinkedFormula> {
    let reached: NonNullable<LinkedFormula['helpers']> = {};
    let reach = (key: string) => {
      // The key is the helper's name, which `#2` can follow.
      let [helperName] = key.split('#');
      if (!Object.hasOwn(reached, helperName)) {
        let { mode, source, calls } = helpers[key];
        reached[helperName] = { mode, source };
        calls.forEach(reach);
      }
    };
    Object.values(computed.with).forEach(reach);
    return {
      mode: computed.mode,
      source: computed.source,
      helpers: reached,
      ...(computed.as ? { as: await this.#typeNamed(computed.as) } : {}),
      translated:
        translation.status === 'translated' &&
        translation.fields.includes(name),
    };
  }

  async #fieldsOf({
    definition,
    values,
  }: StoredFields): Promise<LinkedStoredFields> {
    let fields: LinkedStoredFields = {};
    let absolute = (reference: string | null) =>
      reference === null
        ? null
        : resolveRRIReference(reference, this.#input.id);
    for (let [name, value] of values) {
      if (definition.fieldDefs[definition.fields[name]].isComputed) {
        continue;
      }
      switch (value.kind) {
        case 'primitive':
          fields[name] = value.value;
          break;
        case 'primitives':
          fields[name] = value.values;
          break;
        case 'compound':
          fields[name] = await this.#compoundOf(value.value);
          break;
        case 'compounds':
          fields[name] =
            value.values &&
            (await Promise.all(
              value.values.map((item) => this.#compoundOf(item)),
            ));
          break;
        case 'link':
          fields[name] = absolute(value.reference);
          break;
        case 'links':
          fields[name] = value.references.map(absolute);
          break;
      }
    }
    return fields;
  }

  async #compoundOf(stored: StoredFields): Promise<LinkedCompound> {
    let compound = this.#compounds.get(stored);
    if (!compound) {
      compound = new LinkedCompound(
        await this.#typeOf(stored.definition),
        await this.#fieldsOf(stored),
      );
      this.#pair(stored, compound);
    }
    return compound;
  }

  #pair(stored: StoredFields, compound: LinkedCompound) {
    this.#compounds.set(stored, compound);
    this.#storedCompounds.set(compound, stored);
  }

  // A computed field's value, as a stored one is held. Undefined for a link
  // that links to nothing.
  async #storedValue(
    name: string,
    field: ResolvedFieldDefinition,
    value: unknown,
  ): Promise<StoredValue | undefined> {
    switch (field.type) {
      case 'linksTo': {
        let reference = idOf(value);
        return reference === null ? undefined : { kind: 'link', reference };
      }
      case 'linksToMany': {
        let references = Array.isArray(value) ? value.map(idOf) : [];
        return references.some((reference) => reference !== null)
          ? { kind: 'links', references }
          : undefined;
      }
      case 'contains':
        return field.isPrimitive || value === null
          ? { kind: 'primitive', value }
          : {
              kind: 'compound',
              value: await this.#storedCompound(name, field, value),
            };
      case 'containsMany': {
        if (value !== null && !Array.isArray(value)) {
          throw new Error(`Expected array for field value ${name}`);
        }
        if (field.isPrimitive) {
          return { kind: 'primitives', values: value };
        }
        let values: StoredFields[] = [];
        for (let item of value ?? []) {
          values.push(await this.#storedCompound(name, field, item));
        }
        return { kind: 'compounds', values: value && values };
      }
    }
  }

  // A compound value of a computed field. One without a type of its own is of
  // the type the field declares.
  async #storedCompound(
    name: string,
    { fieldOrCard }: ResolvedFieldDefinition,
    value: unknown,
  ): Promise<StoredFields> {
    if (!isPlainObject(value) && !(value instanceof LinkedCompound)) {
      throw new Error(
        `computed field '${name}' holds a value that is not a ${internalKeyOf(fieldOrCard)}`,
      );
    }
    let compound =
      value instanceof LinkedCompound
        ? value
        : new LinkedCompound(await this.#typeNamed(fieldOrCard), value);
    let stored = this.#storedCompounds.get(compound);
    if (stored) {
      return stored;
    }
    let definition = this.#definitions.get(compound.type.fields)!;
    let values: StoredFields['values'] = new Map();
    for (let [fieldName, id] of Object.entries(definition.fields)) {
      let field = definition.fieldDefs[id];
      if (field.isComputed) {
        continue;
      }
      let held = Object.hasOwn(compound.fields, fieldName)
        ? compound.fields[fieldName]
        : undefined;
      let result: StoredValue | undefined;
      if (held === undefined) {
        result = await missingValue(fieldName, field, this.#input, []);
      } else if (field.type === 'linksTo') {
        result = { kind: 'link', reference: held as string | null };
      } else if (field.type === 'linksToMany') {
        result = { kind: 'links', references: held as (string | null)[] };
      } else {
        result = await this.#storedValue(fieldName, field, held);
      }
      if (result) {
        values.set(fieldName, result);
      }
    }
    stored = { definition, isCard: false, values, subtypes: new Map() };
    this.#pair(stored, compound);
    return stored;
  }
}

// Whether a date field holds a date that isn't one, which its serializer can't
// write: the field itself, or one in its compound value.
function holdsInvalidDate(
  { serializerName }: ResolvedFieldDefinition,
  stored: StoredValue,
): boolean {
  let isInvalid = (value: unknown) =>
    (serializerName === 'date' || serializerName === 'datetime') &&
    value instanceof Date &&
    Number.isNaN(value.getTime());
  let within = ({ definition, values }: StoredFields) =>
    [...values].some(([name, value]) =>
      holdsInvalidDate(definition.fieldDefs[definition.fields[name]], value),
    );
  switch (stored.kind) {
    case 'primitive':
      return isInvalid(stored.value);
    case 'primitives':
      return stored.values?.some(isInvalid) ?? false;
    case 'compound':
      return within(stored.value);
    case 'compounds':
      return stored.values?.some(within) ?? false;
    default:
      return false;
  }
}

// The id of a linked card in the pass's output.
function idOf(value: unknown): string | null {
  return isPlainObject(value) && typeof value.id === 'string' ? value.id : null;
}
