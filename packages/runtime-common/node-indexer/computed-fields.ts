import {
  createLinkedEvaluationPass,
  LinkedCompound,
  type EvaluationLimit,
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
  type LinkedRealmRead,
  type LinkedStoredFields,
} from '@cardstack/bxl';
import { RuntimeLimitError } from '@cardstack/bxl/jqtools/evaluate/runtimeState';

import type { CodeRef } from '../code-ref.ts';
import type { DefinitionKind } from '../definitions.ts';
import type {
  ComputedField,
  ResolvedDefinition,
  ResolvedFieldDefinition,
} from '../definition-resolver/types.ts';
import type {
  LinkedCardReader as SnapshotLinkedCardReader,
  LinkCheck,
  LinkedFileRead,
  LinkStatus,
} from '../index-runner/linked-card-reader.ts';
import type {
  ErrorRowRead,
  NodeIndexResultFacts,
  UnreadLinkCheck,
} from '../index-runner/compare-index-results.ts';
import { internalKeyOf } from '../internal-key.ts';
import { isPlainObject } from '../is-plain-object.ts';
import type { BrokenLinkSummary } from '../index.ts';
import { resolveRRIReference, rri } from '../realm-identifiers.ts';
import { realmNameIn, UNNAMED_REALM } from '../realm-name.ts';
import type { LooseCardResource } from '../resource-types.ts';
import { baseComputed, type ComputedFieldContext } from './base-computeds.ts';
import { DefinitionUnsupportedError } from './definition-errors.ts';
import type { LinkedRead } from './index-deps.ts';
import {
  buildSearchDoc,
  MAX_COMPUTED_DEPTH,
  settleBranches,
  type WalkedCard,
} from './search-doc.ts';
import {
  missingValue,
  readStoredFields,
  typeKeys,
  type CardContext,
  type StoredFields,
  type StoredValue,
} from './stored-fields.ts';
import type { VisitClock } from './visit-clock.ts';

export interface ComputedFieldsInput
  extends CardContext, Pick<ComputedFieldContext, 'resolveURL'> {
  // The card's own resource, as its file holds it.
  resource: LooseCardResource;
  // What the realm keeps beside the card's fields, as the browser's index
  // visit gives it to the card: `lastModified` in epoch seconds and the
  // `captures` the card has.
  meta?: LinkedCardMeta;
  // The index pass the card is computed in. Without one, the card gets a pass
  // of its own in which every link reads as one that couldn't be loaded.
  pass?: ComputedFieldsPass;
}

export interface FailedField {
  field: string;
  error: string;
  // The limit the formula went over, when that is why it failed.
  limit?: EvaluationLimit;
}

// A formula that ran out of time. That depends on how busy the process is, so
// it fails the card's visit rather than the field.
export class EvaluationTimeoutError extends Error {
  name = 'EvaluationTimeoutError';
  readonly field: string;

  constructor(field: string, cause: RuntimeLimitError) {
    super(cause.message, { cause });
    this.field = field;
  }
}

// What the evaluation of a card gives beside the values of its computed fields.
// A path is the search doc's, such as `items[0].total`, and one in a linked
// card that the search doc expands starts at the link, as in `customer.total`.
export interface ComputedFieldFacts {
  // The card's fields as search values, with its searchable routes expanded.
  searchDoc: Record<string, unknown>;
  // See `NodeIndexResultFacts.unexpandedLinks`.
  unexpandedLinks: string[];
  // Every broken link in the card's stored values, whether or not anything
  // read it, then those the evaluation met in the linked cards it read. Each
  // target is among `linkedReads`, so an entry goes once its target is mended.
  // A link nothing reads that breaks later is listed only when the card is next
  // indexed for another reason.
  brokenLinks: BrokenLinkSummary[];
  // See `NodeIndexResultFacts.undefinedReads`.
  undefinedReads: string[];
  // The fields that are `null` because they read themselves, on this card or
  // through links, and those that are where the JavaScript may have caught an
  // error and returned a fallback. A field that would be `null` without the
  // error is among the second, since the formula can't tell the two apart.
  nulledFields: NonNullable<NodeIndexResultFacts['nulledFields']>;
  // The fields that are `null` because their evaluation failed. The browser
  // gives `null` only for a spreadsheet error, such as `#DIV/0!`, and for any
  // other fails to index the card.
  failedFields: FailedField[];
  // Every link target the card's computed fields and searchable routes read,
  // found, missing or broken, in the order first read, then the target of each
  // broken link that nothing read, as `computeCardDeps` takes them. Each joins
  // the row's index deps. The `realm.json` of each realm whose name a field
  // read is one, without a resource: the row takes nothing from its type.
  linkedReads: LinkedRead[];
  // The targets whose files no longer hold the bytes their committed rows were
  // built from. They read as broken, so a comparison with the browser's row
  // skips the card.
  supersededReads: string[];
  // The targets whose read failed for a reason that says nothing about them,
  // such as a realm that didn't answer. They read as broken links, as they do in
  // the browser, so a comparison with the browser's row skips the card.
  failedReads: string[];
  // The targets the indexing realm's identity couldn't read in a realm that
  // names a policy, which the browser may have read. They read as broken, and
  // a comparison sets the card aside.
  unreadableUnderPolicyReads: string[];
  // See `NodeIndexResultFacts.errorRowReads`.
  errorRowReads: ErrorRowRead[];
  // See `NodeIndexResultFacts.linkChecks`.
  linkChecks: UnreadLinkCheck[];
}

export interface ComputedFieldsPassOptions
  extends
    Pick<CardContext, 'lookupDefinition'>,
    Pick<ComputedFieldContext, 'resolveURL'> {
  // Where the pass reads linked cards. Without one, every link reads as one
  // that couldn't be loaded.
  links?: SnapshotLinkedCardReader;
  // What the indexed realm says of itself. Its `name` is what a card there
  // reads when `links` can't read the realm's `realm.json`.
  realmInfo?: Record<string, unknown>;
  // A URL in the prefix form of the realm it is in, when that realm has one,
  // which is how a card there spells its own id. Defaults to the URL as it is.
  unresolveURL?(url: string): string;
  // Whether a type is a card's or a file's. Unlike `lookupDefinition`, it can
  // answer for one the indexer can't compute, since a card that only stores a
  // link takes nothing else from the link's type. Defaults to what
  // `lookupDefinition` gives.
  kindOf?(codeRef: CodeRef): Promise<DefinitionKind>;
  // Told of the time the pass spends evaluating formulas.
  clock?: VisitClock;
}

// Evaluates the computed fields of a card, and of every compound value in it,
// adds their values to the stored ones, and builds the card's search doc from
// both. A field whose value depends on a query's results has none, as the
// browser's row leaves it out, which shows when it runs: a formula can name a
// query's field and return before it reads it. Nor has one that reads a path
// nothing is known about, which isn't run, or a computed link that links to
// nothing. A field whose evaluation fails is `null`.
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
  root: HeldCard;
  undefinedReads: Set<string>;
  nulledFields: ComputedFieldFacts['nulledFields'];
  failedFields: ComputedFieldFacts['failedFields'];
  // The targets read, each with the paths of the fields and links that read it.
  reads: Map<string, Set<string>>;
}

// A card, or a file, as the pass holds it.
interface HeldCard extends WalkedCard {
  card: LinkedCard;
  resource: LooseCardResource;
  // Records what reading it took.
  context: CardContext;
}

// What it took to make something the pass keeps: the definitions looked up, and
// what the types it is made of took.
interface Uses {
  lookups: Set<CodeRef>;
  types: Set<Uses>;
}

function noteRead({ reads }: CardEvaluation, id: string, path: string) {
  if (!reads.has(id)) {
    reads.set(id, new Set());
  }
  reads.get(id)!.add(path);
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
  // The linked cards and files the pass read, by id. A card computed through
  // the pass isn't one until a link to it is read, so that what a link leads to
  // doesn't depend on which cards were computed first.
  #held = new Map<string, HeldCard>();
  #loads = new Map<string, Promise<LinkedCardRead>>();
  // The targets that couldn't be read, which are broken links.
  #broken = new Map<string, Exclude<LinkStatus, 'found'>>();
  // The targets of links whose field holds a file. Each is read from its
  // metadata document rather than its source.
  #files = new Set<string>();
  #superseded = new Set<string>();
  #failed = new Set<string>();
  #underPolicy = new Set<string>();
  #errorRows = new Set<string>();
  // Set for a pass that computes one card and reads a link back to it as that
  // card, whatever its row says.
  #only: { id: string; read: LinkedCardRead } | undefined;
  // By the context that records them, or the type that was built.
  #uses = new WeakMap<CardContext | LinkedCardType, Uses>();
  // The work done in the passes of cards computed on their own.
  #statsAlone: LinkedEvaluationStats[] = [];

  constructor(options: ComputedFieldsPassOptions) {
    this.#options = options;
    this.#pass = createLinkedEvaluationPass({
      read: (id) => this.#load(id),
      readRealm: (cardId) => this.#readRealm(cardId),
    });
  }

  // Whether a target's read failed for a reason that says nothing about it. The
  // pass keeps the link broken, so a card computed after such a read needs a new
  // pass to have it tried again.
  get hasFailedReads(): boolean {
    return this.#failed.size > 0;
  }

  // How much work the pass has done and saved, for every card computed
  // through it so far.
  stats(): LinkedEvaluationStats {
    let total = this.#pass.stats();
    for (let stats of this.#statsAlone) {
      total.attempts += stats.attempts;
      total.cardsRead += stats.cardsRead;
      total.evaluations += stats.evaluations;
      total.memoHits += stats.memoHits;
    }
    return total;
  }

  // The link targets a card whose evaluation fails reads, the target it fails
  // on included, and those of every other link in the cards it reads. The card
  // is evaluated again in a pass of its own, since this one also holds what
  // other cards read, and the result can't depend on which came before. Throws
  // what the evaluation does when `isFatal` says it isn't the card's failure.
  async linksReadBy(
    stored: StoredFields,
    input: ComputedFieldsInput,
    isFatal: (error: unknown) => boolean,
  ): Promise<LinkedRead[]> {
    let alone = new ComputedFieldsPass(this.#options);
    try {
      await alone.#evaluateCard(stored, input);
    } catch (error) {
      if (isFatal(error)) {
        throw error;
      }
    } finally {
      this.#statsAlone.push(alone.stats());
    }
    return await alone.#linksReachedFrom(stored);
  }

  // Every link target that can be reached from a card through the cards the
  // pass holds.
  async #linksReachedFrom(stored: StoredFields): Promise<LinkedRead[]> {
    let reads = new Map<string, LinkedRead>();
    let pending = [stored];
    // An array grows safely while it is iterated.
    for (let from of pending) {
      for (let { field, reference } of linksIn(from)) {
        let id = await this.#idOfTarget(reference, field);
        if (reads.has(id)) {
          continue;
        }
        let held = this.#held.get(id);
        if (this.#files.has(id)) {
          reads.set(id, {
            kind: 'file',
            id,
            ...(this.#broken.has(id) ? { broken: true } : {}),
          });
        } else {
          reads.set(id, {
            kind: 'card',
            id,
            ...(held ? { resource: held.resource } : {}),
          });
        }
        if (held) {
          pending.push(held.stored);
        }
      }
    }
    return [...reads.values()];
  }

  // A card whose own links lead back to it reads itself, as it does in the
  // browser, even when it has no row or a broken one. Other cards read it as
  // broken then, so it is computed in a pass of its own, and nothing it reads
  // through itself is shared with them.
  async evaluateCard(
    stored: StoredFields,
    input: ComputedFieldsInput,
  ): Promise<ComputedFieldFacts> {
    let facts = await this.#evaluateCard(stored, input);
    if (!this.#broken.has(input.id)) {
      return facts;
    }
    let alone = new ComputedFieldsPass(this.#options);
    alone.#only = {
      id: input.id,
      read: {
        status: 'found',
        type: await alone.#typeOf(stored.definition, input),
        fields: await alone.#fieldsOf(stored, input),
        meta: input.meta,
      },
    };
    try {
      return await alone.#evaluateCard(stored, input);
    } finally {
      this.#statsAlone.push(alone.stats());
    }
  }

  async #evaluateCard(
    stored: StoredFields,
    given: ComputedFieldsInput,
  ): Promise<ComputedFieldFacts> {
    let input = this.#recording(given);
    let card: LinkedCard = {
      id: input.id,
      type: await this.#typeOf(stored.definition, input),
      fields: await this.#fieldsOf(stored, input),
      meta: input.meta,
    };
    let root = {
      id: input.id,
      card,
      stored,
      resource: input.resource,
      context: input,
    };
    let evaluation: CardEvaluation = {
      input,
      root,
      undefinedReads: new Set(),
      nulledFields: [],
      failedFields: [],
      reads: new Map(),
    };
    await this.#evaluate(evaluation, card, stored, undefined, '', 0);
    let unexpandedLinks: string[] = [];
    let searchDoc = await buildSearchDoc<HeldCard>(root, {
      lookupDefinition: input.lookupDefinition,
      valueOf: (...args) => this.#valueOf(evaluation, ...args),
      follow: (...args) => this.#follow(evaluation, ...args),
      leaveUnexpanded: (path) => unexpandedLinks.push(path),
    });
    let { brokenLinks, linkChecks } = await this.#brokenLinksOf(evaluation);
    let reads = [...evaluation.reads.keys()];
    await this.#lookUpAgain(given, [
      input,
      ...reads.flatMap((id) => this.#held.get(id)?.context ?? []),
    ]);
    return {
      searchDoc,
      unexpandedLinks: unexpandedLinks.sort(),
      brokenLinks,
      undefinedReads: [...evaluation.undefinedReads].sort(),
      nulledFields: evaluation.nulledFields,
      failedFields: evaluation.failedFields,
      linkedReads: [
        ...reads.map(
          (id): LinkedRead =>
            this.#files.has(id)
              ? {
                  kind: 'file',
                  id,
                  ...(this.#broken.has(id) ? { broken: true } : {}),
                }
              : {
                  kind: 'card',
                  id,
                  ...(id === root.id
                    ? { resource: root.resource }
                    : this.#held.has(id)
                      ? { resource: this.#held.get(id)!.resource }
                      : {}),
                },
        ),
        ...linkChecks
          .filter(({ status }) => status !== 'found')
          .map(
            ({ id }): LinkedRead =>
              this.#files.has(id)
                ? { kind: 'file', id, broken: true }
                : { kind: 'card', id },
          ),
      ],
      supersededReads: reads.filter((id) => this.#superseded.has(id)),
      failedReads: reads.filter((id) => this.#failed.has(id)),
      unreadableUnderPolicyReads: reads.filter((id) =>
        this.#underPolicy.has(id),
      ),
      errorRowReads: reads.flatMap((id) =>
        this.#errorRows.has(id)
          ? [{ id, fields: [...evaluation.reads.get(id)!].sort() }]
          : [],
      ),
      linkChecks,
    };
  }

  // The same context, recording the definitions looked up through it and the
  // types built or found for it.
  #recording<T extends CardContext>(context: T): T {
    let uses: Uses = { lookups: new Set(), types: new Set() };
    let recording = {
      ...context,
      lookupDefinition: (codeRef: CodeRef) => {
        uses.lookups.add(codeRef);
        return context.lookupDefinition(codeRef);
      },
    };
    this.#uses.set(recording, uses);
    return recording;
  }

  // Looks up every definition behind the given contexts, those of the types and
  // linked cards the pass already had included. The caller then sees all the
  // definitions a card uses, whichever cards were computed before it.
  async #lookUpAgain(card: CardContext, contexts: CardContext[]) {
    let uses = new Set(contexts.map((context) => this.#uses.get(context)!));
    let codeRefs = new Map<string, CodeRef>();
    // A set grows safely while it is iterated.
    for (let { lookups, types } of uses) {
      for (let codeRef of lookups) {
        codeRefs.set(internalKeyOf(codeRef), codeRef);
      }
      types.forEach((type) => uses.add(type));
    }
    for (let codeRef of codeRefs.values()) {
      await card.lookupDefinition(codeRef);
    }
  }

  // The value the search doc has for a field of a card or of a compound value
  // in it. The indexed card's computed fields have been evaluated. Those of a
  // card a route leads to are evaluated when the walk reaches them.
  async #valueOf(
    evaluation: CardEvaluation,
    { id, card }: HeldCard,
    stored: StoredFields,
    name: string,
    path: string,
  ): Promise<StoredValue | 'omitted' | undefined> {
    let { fields, fieldDefs, codeRef } = stored.definition;
    if (!Object.hasOwn(fields, name)) {
      // A link's target needn't be of the type the link declares.
      throw new Error(`${internalKeyOf(codeRef)} does not have '${name}'`);
    }
    let field = fieldDefs[fields[name]];
    if (!field.isComputed || id === evaluation.input.id) {
      return stored.queryDependent.has(name)
        ? 'omitted'
        : stored.values.get(name);
    }
    return await this.#evaluateField(
      evaluation,
      card,
      name,
      field,
      stored.isCard
        ? undefined
        : await this.#compoundOf(stored, evaluation.input),
      path,
    );
  }

  // The target of a link that a searchable route names. It joins the card's
  // reads, broken or not.
  async #follow(
    evaluation: CardEvaluation,
    reference: string,
    field: ResolvedFieldDefinition,
    path: string,
  ): Promise<HeldCard | undefined> {
    let id = await this.#idOfTarget(reference, field);
    noteRead(evaluation, id, path);
    if (id === evaluation.root.id) {
      return evaluation.root;
    }
    await this.#load(id);
    return this.#held.get(id);
  }

  // The broken links `getBrokenLinks` in `packages/base/field-support.ts` finds
  // in the browser's card, which has tried only the links something read, and
  // every other one in the card's own data. A linked card's links count only
  // when the evaluation read them. `linkChecks` holds what was found of the
  // targets nothing read.
  async #brokenLinksOf({ reads, root }: CardEvaluation): Promise<{
    brokenLinks: BrokenLinkSummary[];
    linkChecks: UnreadLinkCheck[];
  }> {
    let links: { id: string; fieldName: string; reference: string }[] = [];
    let visited = new Set<StoredFields>();
    let visit = async (stored: StoredFields, isOwn: boolean) => {
      if (visited.has(stored)) {
        return;
      }
      visited.add(stored);
      for (let { name, field, reference } of linksIn(stored)) {
        let id = await this.#idOfTarget(reference, field);
        let isRead = reads.has(id);
        if (id === root.id || (!isOwn && !isRead)) {
          continue;
        }
        links.push({ id, fieldName: name, reference });
        if (isRead && this.#held.has(id)) {
          await visit(this.#held.get(id)!.stored, false);
        }
      }
    };
    await visit(root.stored, true);
    let statuses = await this.#statusesOf(
      [...new Set(links.map(({ id }) => id))],
      reads,
    );
    return {
      brokenLinks: links.flatMap(({ id, fieldName, reference }) => {
        let kind = statuses.get(id)!.status;
        return kind === 'found' ? [] : [{ fieldName, reference, kind }];
      }),
      linkChecks: [...statuses].flatMap(([id, check]) =>
        reads.has(id) ? [] : [{ id, ...check }],
      ),
    };
  }

  // A target the card read has the status that read gave. Any other has the
  // status of its row, even when another card in the pass read it.
  async #statusesOf(
    ids: string[],
    reads: CardEvaluation['reads'],
  ): Promise<Map<string, LinkCheck>> {
    let unread = ids.filter((id) => !reads.has(id));
    let checked =
      (await this.#options.links?.linkStatuses(
        unread.map((id) => ({
          id,
          kind: this.#files.has(id) ? 'file' : 'card',
        })),
      )) ?? unread.map(() => ({ status: 'not-found' as const }));
    let statuses = new Map(unread.map((id, i) => [id, checked[i]]));
    return new Map(
      ids.map((id) => [
        id,
        statuses.get(id) ?? { status: this.#broken.get(id) ?? 'found' },
      ]),
    );
  }

  // Reads a link's target once for the pass, whether a formula or a route gets
  // to it first. A read that threw is tried again.
  #load(id: string): Promise<LinkedCardRead> {
    if (id === this.#only?.id) {
      return Promise.resolve(this.#only.read);
    }
    let load = this.#loads.get(id);
    if (!load) {
      load = this.#read(id).then((read) => {
        if (read.status !== 'found') {
          this.#broken.set(id, read.status);
        }
        return read;
      });
      this.#loads.set(id, load);
      load.catch(() => this.#loads.delete(id));
    }
    return load;
  }

  // The name of the realm a card is in, from that realm's `realm.json`. It is
  // read through the same view as linked cards are, so that a name newer than
  // the row being compared shows as a superseded read.
  async #readRealm(cardId: string): Promise<LinkedRealmRead> {
    let { links, realmInfo, unresolveURL } = this.#options;
    let realm = await links?.realmOf(cardId);
    if (!links || !realm) {
      return { name: null };
    }
    let url = `${realm.url}realm`;
    let source = unresolveURL?.(url) ?? url;
    let read = await links.read(source);
    if (read.status === 'superseded') {
      this.#superseded.add(source);
    } else if (read.status === 'error') {
      this.#noteError(source, read);
    }
    if (read.status === 'not-found' || read.status === 'error') {
      this.#broken.set(source, read.status);
    }
    let name: unknown;
    if (read.status === 'found') {
      name = realmNameIn(JSON.parse(read.content));
    } else if (read.status === 'not-found') {
      name = UNNAMED_REALM;
    } else if (realm.isIndexingRealm) {
      name = realmInfo?.name;
    }
    return { name: typeof name === 'string' ? name : null, source };
  }

  // The id a link's target has for itself, which the link may spell another
  // way: with `.json`, or by the URL of a realm that has a prefix. A file keeps
  // its extension.
  async #idOfTarget(
    reference: string,
    field: ResolvedFieldDefinition,
  ): Promise<string> {
    let id = this.#options.unresolveURL?.(reference) ?? reference;
    if (await this.#holdsFiles(field)) {
      this.#files.add(id);
      return id;
    }
    return cardKey(id);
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
        return await this.#hold(id, resource, {
          id: rri(id),
          lookupDefinition,
        });
      }
      case 'superseded':
        this.#superseded.add(id);
        return { status: 'error' };
      case 'error':
        this.#noteError(id, read);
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
      if (read.status === 'not-found') {
        return { status: 'not-found' };
      }
      this.#noteError(id, read);
      return { status: 'error' };
    }
    let resource = (JSON.parse(read.content) as { data: LooseCardResource })
      .data;
    return await this.#hold(id, resource, {
      id: rri(read.fileURL),
      lookupDefinition: this.#options.lookupDefinition,
    });
  }

  #noteError(
    id: string,
    { reason }: Extract<LinkedFileRead, { status: 'error' }>,
  ) {
    if (reason === 'unreadable-under-policy') {
      this.#underPolicy.add(id);
    } else if (reason === 'error-row') {
      this.#errorRows.add(id);
    } else if (reason === 'read-failed') {
      this.#failed.add(id);
    }
  }

  async #hold(
    id: string,
    resource: LooseCardResource,
    given: CardContext,
  ): Promise<LinkedCardRead> {
    let context = this.#recording(given);
    let stored = await readStoredFields(resource, context);
    let type = await this.#typeOf(stored.definition, context);
    let fields = await this.#fieldsOf(stored, context);
    this.#held.set(id, {
      id,
      card: { id, type, fields },
      stored,
      resource,
      context,
    });
    return { status: 'found', type, fields };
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
      if (field.isComputed) {
        let result = await this.#evaluateField(
          evaluation,
          card,
          name,
          field,
          compound,
          path + name,
        );
        // A card computed again in a pass of its own has the first values.
        if (result === 'omitted') {
          stored.queryDependent.add(name);
        } else {
          stored.queryDependent.delete(name);
        }
        if (result && result !== 'omitted') {
          stored.values.set(name, result);
        } else {
          stored.values.delete(name);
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

  // One computed field of a card, or of `compound` in it, as a stored value.
  // `omitted` for one whose value depends on a query's results, and undefined
  // for a link that links to nothing. `path` is the field's.
  async #evaluateField(
    evaluation: CardEvaluation,
    card: LinkedCard,
    name: string,
    field: ResolvedFieldDefinition,
    compound: LinkedCompound | undefined,
    path: string,
  ): Promise<StoredValue | 'omitted' | undefined> {
    if (field.computed?.tainted?.reason === 'unresolved-read') {
      return 'omitted';
    }
    let {
      value,
      isUndefined,
      undefinedRead,
      tainted,
      reason,
      error,
      limit,
      cardsRead,
    } = await this.#run(async () => {
      try {
        return await this.#pass.evaluateField(card, name, compound);
      } catch (error) {
        throw error instanceof RuntimeLimitError && error.limit === 'maxMillis'
          ? new EvaluationTimeoutError(path, error)
          : error;
      }
    });
    // The browser runs a field before it finds that it read a query's
    // results, so what it read is still a dependency.
    for (let read of cardsRead) {
      noteRead(evaluation, read, path);
    }
    if (tainted) {
      return 'omitted';
    }
    if (undefinedRead) {
      evaluation.undefinedReads.add(path.replace(/\[\d+\]/g, ''));
    }
    if (reason === 'computed-cycle') {
      evaluation.nulledFields.push({ field: path, reason });
    } else if (reason) {
      evaluation.failedFields.push({
        field: path,
        error: error ?? '',
        ...(limit ? { limit } : {}),
      });
    } else if (value === null && field.computed?.caught) {
      let { text } = field.computed.caught;
      evaluation.nulledFields.push({
        field: path,
        reason: 'fallback-null',
        ...(text === undefined ? {} : { fallback: text }),
      });
    }
    if (isUndefined) {
      return { kind: 'primitive', value: undefined };
    }
    let result = await this.#storedValue(evaluation, name, field, value);
    if (result && holdsInvalidDate(field, result)) {
      evaluation.failedFields.push({
        field: path,
        error: 'Invalid time value',
      });
      return { kind: 'primitive', value: null };
    }
    return result;
  }

  #run<T>(evaluate: () => Promise<T>): Promise<T> {
    let { clock } = this.#options;
    return clock ? clock.measure('evaluation', evaluate) : evaluate();
  }

  // `context` is the card whose evaluation reached the type. The type is the
  // same for every card. `nested` is for a call from a type's build, which
  // may reach a type that build hasn't finished, such as itself.
  async #typeOf(
    definition: ResolvedDefinition,
    context: CardContext,
    nested = false,
  ): Promise<LinkedCardType> {
    let type = await this.#findOrBuildType(definition, context, nested);
    this.#uses.get(context)?.types.add(this.#uses.get(type)!);
    return type;
  }

  async #findOrBuildType(
    definition: ResolvedDefinition,
    context: CardContext,
    nested: boolean,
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
      members: definition.otherMembers,
    };
    this.#types.set(keys[0], type);
    this.#definitions.set(fields, definition);
    this.#building.push({ key: keys[0], type });
    let recording = this.#recording(context);
    this.#uses.set(type, this.#uses.get(recording)!);
    for (let [name, id] of Object.entries(definition.fields)) {
      fields[name] = await this.#fieldOf(
        name,
        definition.fieldDefs[id],
        definition,
        recording,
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
      ...(field.query || field.computed?.tainted?.reason === 'unresolved-read'
        ? { tainted: true }
        : {}),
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
      throw new DefinitionUnsupportedError(
        `the Node indexer cannot compute '${name}' of ${internalKeyOf(definition.codeRef)}`,
        ['no-node-computed'],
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
    for (let [name, value] of values) {
      let field = definition.fieldDefs[definition.fields[name]];
      if (field.isComputed) {
        continue;
      }
      let targetOf = async (reference: string | null) =>
        reference === null
          ? null
          : await this.#idOfTarget(
              resolveRRIReference(reference, context.id),
              field,
            );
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
            (await settleBranches(
              value.values.map((item) => this.#compoundOf(item, context)),
            ));
          break;
        case 'link':
          fields[name] = await targetOf(value.reference);
          break;
        case 'links':
          fields[name] = await settleBranches(value.references.map(targetOf));
          break;
      }
    }
    return fields;
  }

  // Asked each time, so that a caller sees what every card takes.
  async #holdsFiles({ fieldOrCard }: ResolvedFieldDefinition) {
    let { kindOf, lookupDefinition } = this.#options;
    let kind = kindOf
      ? await kindOf(fieldOrCard)
      : (await lookupDefinition(fieldOrCard)).type;
    return kind === 'file-def';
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
    stored = {
      definition,
      isCard: false,
      base: evaluation.input.id,
      values,
      subtypes: new Map(),
      queryDependent: new Set(),
    };
    this.#pair(stored, compound);
    return stored;
  }
}

// The links a card's file holds, those inside its compound values included, but
// for a query field's. References are absolute.
function* linksIn({ definition, values, base }: StoredFields): Generator<{
  name: string;
  field: ResolvedFieldDefinition;
  reference: string;
}> {
  let { fields, fieldDefs } = definition;
  for (let [name, fieldId] of Object.entries(fields)) {
    let value = values.get(name);
    let field = fieldDefs[fieldId];
    if (!value || field.isComputed || field.query) {
      continue;
    }
    switch (value.kind) {
      case 'compound':
        yield* linksIn(value.value);
        break;
      case 'compounds':
        for (let item of value.values ?? []) {
          yield* linksIn(item);
        }
        break;
      case 'link':
      case 'links':
        for (let link of value.kind === 'link'
          ? [value.reference]
          : value.references) {
          if (link !== null) {
            yield { name, field, reference: resolveRRIReference(link, base) };
          }
        }
        break;
    }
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
