import {
  createLinkedEvaluationPass,
  LinkedCompound,
  type LinkedCard,
  type LinkedCardMeta,
  type LinkedCardRead,
  type LinkedEvaluationStats,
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
import type { LinkedCardReader as SnapshotLinkedCardReader } from '../index-runner/linked-card-reader.ts';
import { internalKeyOf } from '../internal-key.ts';
import { isPlainObject } from '../is-plain-object.ts';
import { resolveRRIReference, rri } from '../realm-identifiers.ts';
import type { LooseCardResource } from '../resource-types.ts';
import { baseComputed, type ComputedFieldContext } from './base-computeds.ts';
import type { LinkedRead } from './index-deps.ts';
import {
  missingValue,
  readStoredFields,
  typeKeys,
  type CardContext,
  type StoredFields,
  type StoredValue,
} from './stored-fields.ts';

export interface ComputedFieldsInput
  extends CardContext, Pick<ComputedFieldContext, 'resolveURL'> {
  // The card's own resource, as its file holds it.
  resource: LooseCardResource;
  // What the realm keeps beside the card's fields, as the browser's index
  // visit gives it to the card: `lastModified` in epoch seconds, `realmInfo`,
  // and the `captures` the card has.
  meta?: LinkedCardMeta;
  // The index pass the card is computed in. Without one, the card gets a pass
  // of its own in which every link reads as one that couldn't be loaded.
  pass?: ComputedFieldsPass;
}

// What a card's row doesn't show of how its computed fields came to be. A path
// is the search doc's, such as `items[0].total`.
export interface ComputedFieldFacts {
  // See `NodeIndexResultFacts.undefinedReads`.
  undefinedReads: string[];
  // The fields that are `null` because they read themselves, on this card or
  // through links.
  nulledFields: { field: string; reason: 'computed-cycle' }[];
  // The fields that are `null` because their evaluation failed. The browser
  // gives `null` only for a spreadsheet error, such as `#DIV/0!`, and for any
  // other fails to index the card.
  failedFields: { field: string; error: string }[];
  // Every link target the card's computed fields read, found, missing or
  // broken, in the order first read, as `computeCardDeps` takes them. Each
  // joins the row's index deps.
  linkedReads: LinkedRead[];
  // The targets whose files no longer hold the bytes their committed rows were
  // built from. They read as broken, so a comparison with the browser's row
  // skips the card.
  supersededReads: string[];
  // The targets the indexing realm's identity couldn't read in a realm that
  // names a policy, which the browser may have read. They read as broken, and
  // a comparison sets the card aside.
  unreadableUnderPolicyReads: string[];
}

export interface ComputedFieldsPassOptions
  extends
    Pick<CardContext, 'lookupDefinition'>,
    Pick<ComputedFieldContext, 'resolveURL'> {
  // Where the pass reads linked cards. Without one, every link reads as one
  // that couldn't be loaded.
  links?: SnapshotLinkedCardReader;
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
// in `base-computeds.ts`, on the card or on a linked card it reads, since a
// row without it would be wrong. Throws too when a linked card the snapshot
// reads as indexed has a file the Node indexer can't read.
export async function evaluateComputedFields(
  stored: StoredFields,
  input: ComputedFieldsInput,
): Promise<ComputedFieldFacts> {
  let pass = input.pass ?? new ComputedFieldsPass(input);
  return await pass.evaluateCard(stored, input);
}

// What one card's evaluation found, while it runs.
interface CardEvaluation {
  input: ComputedFieldsInput;
  undefinedReads: Set<string>;
  nulledFields: ComputedFieldFacts['nulledFields'];
  failedFields: ComputedFieldFacts['failedFields'];
  reads: Set<string>;
}

// The computed fields of one index pass. Cards computed through the same pass
// read their linked cards once, from one view of the realm, and share every
// computed value: a linked card's field that one card read is not evaluated
// again for the next, as `beginComputePass` shares them in the browser.
export class ComputedFieldsPass {
  #options: ComputedFieldsPassOptions;
  #pass: LinkedEvaluationPass;
  // By the key of the definition. A type that reaches itself is the same
  // object there.
  #types = new Map<string, LinkedCardType>();
  // A type joins the map above before its fields are filled in, so that one
  // which reaches itself finds itself. Types are built one at a time, so a
  // card read beside a build never gets a type the build hasn't finished.
  #typeBuilds: Promise<unknown> = Promise.resolve();
  // The types the running build added, and those whose builds finished.
  #building: { key: string; type: LinkedCardType }[] = [];
  #complete = new WeakSet<LinkedCardType>();
  // By a type's fields, which are what a value the pass makes keeps of it.
  #definitions = new Map<LinkedFields, ResolvedDefinition>();
  // Each compound value as the pass holds it and as the row does.
  #compounds = new WeakMap<StoredFields, LinkedCompound>();
  #storedCompounds = new WeakMap<LinkedCompound, StoredFields>();
  // What each card the pass holds was read from, by its id without `.json`:
  // the files of the linked cards it read, and the cards computed through it.
  #resources = new Map<string, LooseCardResource>();
  // The targets of links whose field holds a file. Each is read from its
  // metadata document rather than its source.
  #files = new Set<string>();
  // The file targets that couldn't be read, which are broken links.
  #brokenFiles = new Set<string>();
  #superseded = new Set<string>();
  #underPolicy = new Set<string>();
  // Whether a definition is a file's, by its key.
  #isFile = new Map<string, Promise<boolean>>();

  constructor(options: ComputedFieldsPassOptions) {
    this.#options = options;
    this.#pass = createLinkedEvaluationPass({
      read: (id) => this.#read(id),
    });
  }

  // How much work the pass has done and saved, for every card computed
  // through it so far.
  stats(): LinkedEvaluationStats {
    return this.#pass.stats();
  }

  async evaluateCard(
    stored: StoredFields,
    input: ComputedFieldsInput,
  ): Promise<ComputedFieldFacts> {
    let evaluation: CardEvaluation = {
      input,
      undefinedReads: new Set(),
      nulledFields: [],
      failedFields: [],
      reads: new Set(),
    };
    this.#resources.set(cardKey(input.id), input.resource);
    let card: LinkedCard = {
      id: input.id,
      type: await this.#typeOf(stored.definition, input),
      fields: await this.#fieldsOf(stored, input),
      meta: input.meta,
    };
    await this.#evaluate(evaluation, card, stored, undefined, '', 0);
    let reads = [...evaluation.reads];
    return {
      undefinedReads: [...evaluation.undefinedReads].sort(),
      nulledFields: evaluation.nulledFields,
      failedFields: evaluation.failedFields,
      linkedReads: reads.map((id) =>
        this.#files.has(id)
          ? {
              kind: 'file',
              id,
              ...(this.#brokenFiles.has(id) ? { broken: true } : {}),
            }
          : {
              kind: 'card',
              id,
              ...(this.#resources.has(cardKey(id))
                ? { resource: this.#resources.get(cardKey(id)) }
                : {}),
            },
      ),
      supersededReads: reads.filter((id) => this.#superseded.has(id)),
      unreadableUnderPolicyReads: reads.filter((id) =>
        this.#underPolicy.has(id),
      ),
    };
  }

  // Reads a linked card for the evaluation. Its stored fields come from its
  // file, as the browser hydrates them, and its type from the definition its
  // file names.
  async #read(id: string): Promise<LinkedCardRead> {
    let { links, lookupDefinition } = this.#options;
    if (!links) {
      return { status: 'not-found' };
    }
    if (this.#files.has(id)) {
      return await this.#readFile(id, links);
    }
    let read = await links.read(id);
    switch (read.status) {
      case 'found': {
        let resource = (JSON.parse(read.content) as { data: LooseCardResource })
          .data;
        let context: CardContext = { id: rri(cardKey(id)), lookupDefinition };
        let stored = await readStoredFields(resource, context);
        this.#resources.set(cardKey(id), resource);
        return {
          status: 'found',
          type: await this.#typeOf(stored.definition, context),
          fields: await this.#fieldsOf(stored, context),
        };
      }
      case 'superseded':
        this.#superseded.add(id);
        return { status: 'error' };
      case 'error':
        if (read.reason === 'unreadable-under-policy') {
          this.#underPolicy.add(id);
        }
        return { status: 'error' };
      default:
        return { status: read.status };
    }
  }

  // Reads a linked file for the evaluation from its metadata document, which
  // holds what the file's definition extracted from it, as the browser's store
  // loads a linked file.
  async #readFile(
    id: string,
    links: SnapshotLinkedCardReader,
  ): Promise<LinkedCardRead> {
    let read = await links.readFile(id);
    if (read.status !== 'found') {
      this.#brokenFiles.add(id);
      if (read.status === 'not-found') {
        return { status: 'not-found' };
      }
      if (read.reason === 'unreadable-under-policy') {
        this.#underPolicy.add(id);
      }
      return { status: 'error' };
    }
    let resource = (JSON.parse(read.content) as { data: LooseCardResource })
      .data;
    let context: CardContext = {
      id: rri(read.fileURL),
      lookupDefinition: this.#options.lookupDefinition,
    };
    let stored = await readStoredFields(resource, context);
    return {
      status: 'found',
      type: await this.#typeOf(stored.definition, context),
      fields: await this.#fieldsOf(stored, context),
    };
  }

  // `path` is the value's path in the search doc, with a dot after it, or
  // empty for the card. A value a formula took from elsewhere in the card is
  // evaluated at both paths, the second time from the pass's memo.
  async #evaluate(
    evaluation: CardEvaluation,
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
        let { value, undefinedRead, tainted, reason, error, cardsRead } =
          await this.#pass.evaluateField(card, name, compound);
        // The browser runs a field before it finds that it read a query's
        // results, so what it read is still a dependency.
        for (let read of cardsRead) {
          evaluation.reads.add(read);
        }
        if (tainted) {
          continue;
        }
        if (undefinedRead) {
          evaluation.undefinedReads.add((path + name).replace(/\[\d+\]/g, ''));
        }
        if (reason === 'computed-cycle') {
          evaluation.nulledFields.push({ field: path + name, reason });
        } else if (reason) {
          evaluation.failedFields.push({
            field: path + name,
            error: error ?? '',
          });
        }
        let result = await this.#storedValue(evaluation, name, field, value);
        if (result && holdsInvalidDate(field, result)) {
          evaluation.failedFields.push({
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
          evaluation,
          card,
          item,
          await this.#compoundOf(item, evaluation.input),
          `${path}${name}${value.kind === 'compounds' ? `[${i}]` : ''}.`,
          isComputed ? depth + 1 : depth,
        );
      }
    }
  }

  // `context` is the card whose evaluation reached the type. The type is the
  // same for every card. `nested` is for a call from a type's build, which
  // may reach a type that build hasn't finished, such as itself.
  async #typeOf(
    definition: ResolvedDefinition,
    context: CardContext,
    nested = false,
  ): Promise<LinkedCardType> {
    let keys = typeKeys(definition);
    let known = this.#types.get(keys[0]);
    if (known && (nested || this.#complete.has(known))) {
      return known;
    }
    if (!nested) {
      let build = this.#typeBuilds.then(() =>
        this.#buildType(definition, context),
      );
      this.#typeBuilds = build.catch(() => undefined);
      return await build;
    }
    let fields: LinkedFields = {};
    let type: LinkedCardType = {
      fields,
      keys,
      displayName: definition.typeName ?? undefined,
    };
    this.#types.set(keys[0], type);
    this.#definitions.set(fields, definition);
    this.#building.push({ key: keys[0], type });
    for (let [name, id] of Object.entries(definition.fields)) {
      fields[name] = await this.#fieldOf(
        name,
        definition.fieldDefs[id],
        definition,
        context,
      );
    }
    return type;
  }

  // Builds a type and every type it reaches that the pass doesn't have yet.
  // Each is complete only once all of them are, since types can reach one
  // another. A build that fails leaves none of them behind.
  async #buildType(
    definition: ResolvedDefinition,
    context: CardContext,
  ): Promise<LinkedCardType> {
    try {
      let type = await this.#typeOf(definition, context, true);
      for (let { type: built } of this.#building) {
        this.#complete.add(built);
      }
      return type;
    } catch (error) {
      for (let { key, type: built } of this.#building) {
        this.#types.delete(key);
        this.#definitions.delete(built.fields);
      }
      throw error;
    } finally {
      this.#building = [];
    }
  }

  async #fieldOf(
    name: string,
    field: ResolvedFieldDefinition,
    definition: ResolvedDefinition,
    context: CardContext,
  ): Promise<LinkedFieldDefinition> {
    let isContained =
      field.type === 'contains' || field.type === 'containsMany';
    let empty =
      field.type === 'contains' && field.isPrimitive
        ? await missingValue(name, field, context, [])
        : undefined;
    return {
      type: field.type,
      ...(isContained && !field.isPrimitive
        ? await this.#typeNamed(field.fieldOrCard, context, true)
        : {}),
      ...(empty?.kind === 'primitive' ? { emptyValue: empty.value } : {}),
      ...(field.query || field.computed?.tainted ? { tainted: true } : {}),
      ...(field.isComputed
        ? { computed: await this.#computedOf(name, field, definition, context) }
        : {}),
    };
  }

  async #typeNamed(
    codeRef: CodeRef,
    context: CardContext,
    nested = false,
  ): Promise<LinkedCardType> {
    return await this.#typeOf(
      await context.lookupDefinition(codeRef),
      context,
      nested,
    );
  }

  async #computedOf(
    name: string,
    { computed, computedBy }: ResolvedFieldDefinition,
    definition: ResolvedDefinition,
    context: CardContext,
  ): Promise<LinkedComputed> {
    if (computed) {
      return await this.#formulaOf(name, computed, definition, context);
    }
    let native = computedBy && baseComputed(computedBy, name);
    if (!native) {
      throw new Error(
        `the Node indexer cannot compute '${name}' of ${internalKeyOf(definition.codeRef)}`,
      );
    }
    let { resolveURL } = this.#options;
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
    context: CardContext,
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
      ...(computed.as
        ? { as: await this.#typeNamed(computed.as, context, true) }
        : {}),
      translated:
        translation.status === 'translated' &&
        translation.fields.includes(name),
    };
  }

  // The stored fields of a card, or of a compound value in one, as the pass
  // reads them. `context` is the card they are on.
  async #fieldsOf(
    { definition, values }: StoredFields,
    context: CardContext,
  ): Promise<LinkedStoredFields> {
    let fields: LinkedStoredFields = {};
    let absolute = (reference: string | null) =>
      reference === null ? null : resolveRRIReference(reference, context.id);
    for (let [name, value] of values) {
      let field = definition.fieldDefs[definition.fields[name]];
      if (field.isComputed) {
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
          fields[name] = await this.#compoundOf(value.value, context);
          break;
        case 'compounds':
          fields[name] =
            value.values &&
            (await Promise.all(
              value.values.map((item) => this.#compoundOf(item, context)),
            ));
          break;
        case 'link':
          fields[name] = absolute(value.reference);
          break;
        case 'links':
          fields[name] = value.references.map(absolute);
          break;
      }
      if (value.kind === 'link' || value.kind === 'links') {
        if (await this.#holdsFiles(field, context)) {
          for (let target of [fields[name]].flat()) {
            if (typeof target === 'string') {
              this.#files.add(target);
            }
          }
        }
      }
    }
    return fields;
  }

  #holdsFiles(
    { fieldOrCard }: ResolvedFieldDefinition,
    context: CardContext,
  ): Promise<boolean> {
    let key = internalKeyOf(fieldOrCard);
    let isFile = this.#isFile.get(key);
    if (!isFile) {
      isFile = context
        .lookupDefinition(fieldOrCard)
        .then(({ type }) => type === 'file-def');
      this.#isFile.set(key, isFile);
    }
    return isFile;
  }

  async #compoundOf(
    stored: StoredFields,
    context: CardContext,
  ): Promise<LinkedCompound> {
    let compound = this.#compounds.get(stored);
    if (!compound) {
      compound = new LinkedCompound(
        await this.#typeOf(stored.definition, context),
        await this.#fieldsOf(stored, context),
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
    evaluation: CardEvaluation,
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
              value: await this.#storedCompound(evaluation, name, field, value),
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
          values.push(
            await this.#storedCompound(evaluation, name, field, item),
          );
        }
        return { kind: 'compounds', values: value && values };
      }
    }
  }

  // A compound value of a computed field. One without a type of its own is of
  // the type the field declares.
  async #storedCompound(
    evaluation: CardEvaluation,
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
        : new LinkedCompound(
            await this.#typeNamed(fieldOrCard, evaluation.input),
            value,
          );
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
        result = await missingValue(fieldName, field, evaluation.input, []);
      } else if (field.type === 'linksTo') {
        result = { kind: 'link', reference: held as string | null };
      } else if (field.type === 'linksToMany') {
        result = { kind: 'links', references: held as (string | null)[] };
      } else {
        result = await this.#storedValue(evaluation, fieldName, field, held);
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

// A card's id as the pass keys what it holds: without `.json`, which a link
// may spell.
function cardKey(id: string): string {
  return id.replace(/\.json$/, '');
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
