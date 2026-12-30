// Evaluating computed fields that read through links, for a host that holds
// cards as stored data instead of live card-api instances.
//
// In the browser a formula reads a linked card through card-api's getters,
// and the store loads the target. A host without card-api, such as the Node
// indexer, supplies a `LinkedCardReader` instead: an async function that
// returns a target's stored fields and resolved type, or says the target is
// missing or broken. A `LinkedEvaluationPass` evaluates a formula along only
// the paths it reads, the way `beginComputePass` does in the browser:
//
// - Each card the pass reaches becomes a stand-in object carrying the same
//   `getFields` stamp card-api instances carry, so the formula meets it
//   through `materializeCardInput` exactly as it meets a live card: fields
//   materialize as the program touches them, and re-entering a card on the
//   traversal path yields a bounded `{ id }`.
// - jq evaluation is synchronous and the reader is not. An attempt runs the
//   formula against what the pass already holds; a link whose target hasn't
//   been read yet, or a formula that hasn't been prepared yet, reads as
//   `null` for that attempt and is queued. When the attempt queued anything,
//   its result is discarded, the queue is drained in parallel, and the
//   formula runs again. Only an attempt that queued nothing produces a
//   result, so every value comes from real data, and a program that maps
//   over many links reads all of them in one round of reads.
// - A computed whose run queued anything stays pending. When the only thing
//   its run queued came from one pending computed it reached, it waits on
//   that computed, which the next round resumes on its own, and runs again
//   once that computed has a kept result. Otherwise it runs again from its
//   start next round. So a chain of computeds through `d` links runs each
//   formula a few times, not once per round, and costs O(d) formula runs.
// - A target that is missing or broken reads as `null`. An evaluation error
//   makes the field it happened in `null`, so a bad formula on a linked card
//   blanks that card's field instead of failing the card that reads it.
// - A linked card's own computed fields are evaluated on demand, when the
//   path being read reaches them, and every completed evaluation is kept in
//   one memo for the whole pass, shared by every card evaluated through it.
// - A computed field whose evaluation reaches the same card and field again
//   is a computed cycle: every field on the loop evaluates to `null` with
//   the reason `computed-cycle`.
// - A field the host marks `tainted` isn't read. A computed whose run reads
//   one, itself or through another computed, is tainted too, whatever its
//   value, as card-api marks a computed that reads a query's results.
// - A computed field can be a function of the host's instead of a formula. It
//   is handed the same stand-in, reads it as JavaScript reads a card, and is
//   run again after a read it queued, as a formula is.

import {
  RuntimeLimitError,
  type NativeRuntimeLimits,
} from '../../jqtools/evaluate/runtimeState.ts';
import {
  READS_UNDEFINED,
  UndefinedReads,
} from '../../jqtools/evaluate/undefinedReads.ts';
import { RegexSizeError } from '../../jqtools/evaluate/utils/regex.ts';
import { bxlAstProgramFromNativeParsed } from '../ast/index.ts';
import type { BuiltinLibraryName } from '../registry/index.ts';
import { DEFAULT_BUILTIN_LIBRARIES } from '../registry/index.ts';
import {
  GET_FIELDS_BRIDGE,
  materializeCardInput,
  type GetFieldsFn,
} from './card-input.ts';
import {
  CARD_DISPLAY_NAME,
  CARD_META,
  CARD_REALM_INFO,
} from './card-input-native.ts';
import { resolveLazyBuiltinLibrariesForExpressions } from './lazy-formulas.ts';
import {
  parseNativeJqForRuntime,
  prepareParsedNativeJq,
  type PreparedNativeJq,
} from './native.ts';
import {
  callsOutOfScope,
  parseWithHelpers,
  programUnits,
  type HelperSource,
} from './with-helpers.ts';

export type LinkedFieldKind =
  | 'contains'
  | 'containsMany'
  | 'linksTo'
  | 'linksToMany';

/** A computed field's formula, as the resolved definition records it. */
export interface LinkedFormula {
  /** `tag` and `fx` are readable BXL; `jq` is raw jq. */
  mode: 'tag' | 'fx' | 'jq';
  source: string;
  /**
   * Every helper the formula reaches, those its helpers call included, each
   * under its `def` name.
   */
  helpers?: Record<string, HelperSource>;
  /** The type the formula's value is made an instance of, as `{ as }` does. */
  as?: LinkedCardType;
  /**
   * Whether the formula is a translation of a JavaScript body. The evaluation
   * then follows the `null` values JavaScript saw as `undefined`. A `null` the
   * JavaScript wrote itself is `js_null` in `source` and `helpers`.
   */
  translated?: boolean;
}

/**
 * A computed field the host implements as a function. It is handed the card
 * or compound value and reads fields from it as JavaScript does, so one that
 * isn't there is `undefined`. It can run several times, and a link whose
 * target isn't read yet is empty, so it must only read.
 */
export interface LinkedNative {
  native: (value: any, about: LinkedNativeContext) => unknown;
}

/** What a function reads of a card or compound value beside its fields. */
export interface LinkedNativeContext {
  /** The display name of its type. */
  displayName: string | undefined;
  /**
   * Where a relative URL in it resolves from: the card's id, or for a compound
   * value, the id of the card it sits on.
   */
  base: string | undefined;
  /** The card's metadata; a compound value has none. */
  meta: LinkedCardMeta | undefined;
}

export type LinkedComputed = LinkedFormula | LinkedNative;

export interface LinkedFieldDefinition {
  type: LinkedFieldKind;
  computed?: LinkedComputed;
  /**
   * The fields of a compound value held by a `contains` or `containsMany`
   * field, so the value's own computed fields and links can be read. Omit
   * it for a primitive, whose stored value is read as is.
   */
  fields?: LinkedFields;
  /**
   * The display name of a compound value's field type, which
   * `cardDisplayName()` answers for the value.
   */
  displayName?: string;
  /** As on `LinkedCardType`, for a compound value's field type. */
  keys?: string[];
  /** As on `LinkedCardType`, for a compound value's field type. */
  members?: readonly string[];
  /**
   * What a primitive `contains` field holds when its JavaScript computes
   * `undefined`, such as `false` for a boolean.
   */
  emptyValue?: unknown;
  /**
   * Whether the host has no value to give for the field, such as a query's
   * results, or a computed field that depends on them. It isn't run or read,
   * and a computed field that reads it is `tainted`.
   */
  tainted?: boolean;
}

export type LinkedFields = Record<string, LinkedFieldDefinition>;

/** What the pass needs of a card's resolved type: its fields, flattened. */
export interface LinkedCardType {
  fields: LinkedFields;
  /** The type's display name, which `cardDisplayName()` answers. */
  displayName?: string;
  /**
   * What identifies the type, then each type it adopts from. `{ as }` keeps a
   * value that already is one of the type it names.
   */
  keys?: string[];
  /**
   * The names the type's class gives its instances other than by a field:
   * getters, methods and plain properties. A formula reads `null` for one. The
   * JavaScript a formula was translated from reads the member's own value, which
   * the pass doesn't have, so a computed field that does so is `tainted`.
   */
  members?: readonly string[];
}

/**
 * A compound value with a type of its own, where its field's type isn't
 * enough: the card's file can name a subtype for one value or list item. The
 * host puts one in a card's stored fields in place of the value's data.
 */
export class LinkedCompound {
  readonly type: LinkedCardType;
  readonly fields: LinkedStoredFields;

  constructor(type: LinkedCardType, fields: LinkedStoredFields) {
    this.type = type;
    this.fields = fields;
  }

  toJSON(): LinkedStoredFields {
    return this.fields;
  }
}

/**
 * The metadata the realm keeps beside a card's fields, such as
 * `lastModified`, which `cardMeta(key)` answers.
 */
export type LinkedCardMeta = Record<string, unknown>;

/**
 * A card's stored fields, keyed by field name, as read from its file. A
 * `linksTo` field holds its target's id or `null`, and a `linksToMany`
 * field holds an array of ids, each resolved to an absolute id by the host.
 */
export type LinkedStoredFields = Record<string, unknown>;

export interface LinkedCard {
  id: string;
  type: LinkedCardType;
  fields: LinkedStoredFields;
  meta?: LinkedCardMeta;
}

export type LinkedCardRead =
  | {
      status: 'found';
      type: LinkedCardType;
      fields: LinkedStoredFields;
      meta?: LinkedCardMeta;
    }
  | { status: 'not-found' }
  | { status: 'error' };

/**
 * Reads a linked card for the pass. A rejected promise is a failure of the
 * host, not of the card, and rejects the evaluation that asked for it.
 */
export interface LinkedCardReader {
  read(id: string): Promise<LinkedCardRead>;
  /**
   * What `realmName()` answers for a card. Called only for a card that a
   * formula asks it of. Without it, every card's is `null`.
   */
  readRealm?(cardId: string): Promise<LinkedRealmRead>;
}

export interface LinkedRealmRead {
  name: string | null;
  /**
   * What the name was read from, which joins the evaluation's `cardsRead`:
   * a change to it can change the value.
   */
  source?: string;
}

export interface LinkedEvaluationPassOptions {
  /** Defaults to `DEFAULT_BUILTIN_LIBRARIES`; lazy families load on demand. */
  libraries?: BuiltinLibraryName[];
  /** Applied to each formula run, the root's and every linked card's. */
  runtimeLimits?: NativeRuntimeLimits;
}

export type LinkedNullReason = 'computed-cycle' | 'evaluation-error';

/**
 * The limit an evaluation went over: a runtime limit, or `regexSize` for a
 * pattern too large to compile.
 */
export type EvaluationLimit = RuntimeLimitError['limit'] | 'regexSize';

export interface LinkedFieldEvaluation {
  /**
   * The field's value as JSON. A linked card in the output is written as
   * `{ id }`, and a compound value as its stored data, or as the
   * `LinkedCompound` that holds it when it has a type of its own.
   */
  value: unknown;
  /**
   * Set when `value` is `null` where JavaScript computes `undefined`: the
   * formula is a translation of JavaScript that gives it, or the field is a
   * host's function that returned it, and the field's type has no empty value.
   */
  isUndefined?: true;
  /** Why `value` is `null` when the formula itself didn't produce it. */
  reason?: LinkedNullReason;
  /** The error message, when `reason` is `evaluation-error`. */
  error?: string;
  /** The limit the formula went over, when that is why it failed. */
  limit?: EvaluationLimit;
  /**
   * Set when a value JavaScript saw as `undefined`, and BXL reads as `null`,
   * reached the field's value, through its own formula, when that is a
   * translated one, or through a computed field it read.
   */
  undefinedRead?: true;
  /** Set when the evaluation read a `tainted` field. `value` isn't the field's. */
  tainted?: true;
  /**
   * Every linked card the evaluation read, found, missing or broken,
   * through the root's formula and every computed field it reached, and the
   * `source` of every realm name it read.
   */
  cardsRead: string[];
}

export interface LinkedEvaluationStats {
  /** Formula runs, including runs discarded because they queued a read. */
  attempts: number;
  /** Calls to the reader. */
  cardsRead: number;
  /** Computed fields evaluated to a kept result. */
  evaluations: number;
  /** Computed field reads answered from the memo. */
  memoHits: number;
}

export interface LinkedEvaluationPass {
  /**
   * Evaluate one computed field of `card`. The reader decides what a link to
   * the card leads to, from its own fields too: where it finds the card, the
   * link reads the stored fields given here and shares their computed values.
   * A pass reads one view of the realm, so a card's stored fields are fixed
   * for the pass: once it holds a card, by an earlier call or a link read,
   * that data is what every later call sees, whatever `card.fields` says.
   * `within` is the compound value of the card's that has the field, when the
   * field isn't the card's own.
   *
   * Rejects when the reader rejects, or when a runtime limit that says
   * nothing about the formula (an aborted `signal`, `maxMillis`) stops a run.
   */
  evaluateField(
    card: LinkedCard,
    fieldName: string,
    within?: LinkedCompound,
  ): Promise<LinkedFieldEvaluation>;
  stats(): LinkedEvaluationStats;
}

export function createLinkedEvaluationPass(
  reader: LinkedCardReader,
  options: LinkedEvaluationPassOptions = {},
): LinkedEvaluationPass {
  return new Pass(reader, options);
}

// A card or a compound value the pass can read fields from.
interface RecordNode {
  // The card's id; `undefined` for a compound value, which has none.
  id: string | undefined;
  // Where a relative URL in this record resolves from: a card's own id, or
  // for a compound value, the id of the card it sits on.
  base: string | undefined;
  displayName: string | undefined;
  meta: LinkedCardMeta | undefined;
  fields: LinkedFields;
  stored: LinkedStoredFields;
  // The type's keys, when the host gives them.
  keys: string[] | undefined;
  // The names the type gives other than by a field.
  members: readonly string[] | undefined;
  // For a compound value, what its owner's stored fields hold: `stored`
  // itself, or the `LinkedCompound` it is in.
  value: unknown;
  // The stand-in handed to `materializeCardInput`.
  view: object;
  memo: Map<string, Evaluated>;
}

interface Evaluated {
  // `undefined` when JavaScript would have computed it and the field's type
  // has no empty value.
  value: unknown;
  reason?: LinkedNullReason;
  error?: string;
  limit?: EvaluationLimit;
  undefinedRead?: boolean;
  tainted?: boolean;
  cardsRead: Set<string>;
}

type CardSlot =
  | { state: 'reading'; promise: Promise<void> }
  | { state: 'found'; node: RecordNode }
  | { state: 'not-found' }
  | { state: 'error' };

type ProgramSlot =
  | { state: 'ready'; program: PreparedNativeJq }
  | { state: 'failed'; error: string };

// A computed whose last run queued a read or a preparation, so it has no
// kept result yet. It waits on at most one pending computed, its `child`, so
// the pending computeds of an evaluation form one chain from the root down.
interface Pending {
  node: RecordNode;
  field: string;
  definition: LinkedFieldDefinition;
  // How many queuings its last run made, its pending child's included.
  queuings: number;
  parent?: Pending;
  child?: Pending;
}

type Resumed =
  | { kind: 'done'; evaluated: Evaluated }
  | { kind: 'blocked'; child?: Pending }
  | { kind: 'rerun'; from: Pending };

interface Frame {
  node: RecordNode;
  field: string;
  // Set on the frames standing in for a resumed computed's pending
  // ancestors, which aren't running. They are on the stack only so a run that
  // reaches one of them is seen as the cycle it would be in a full run.
  resumes?: Pending;
  cyclic: boolean;
  // The stack index of the outermost frame a cycle through this frame
  // re-entered. This frame's `computed-cycle` verdict holds only if that
  // frame's run is kept: the outer run may have reached the cycle by
  // branching on a placeholder `null`.
  cycleAnchor?: number;
  // Verdicts of nested cyclic frames anchored at this frame, kept only if
  // this frame's run is kept.
  deferred: { node: RecordNode; field: string; evaluated: Evaluated }[];
  // Pending computeds this frame's run reached.
  blocked: Pending[];
  cardsRead: Set<string>;
  // Whether this frame's run read a computed whose value an `undefined`
  // changed.
  undefinedRead: boolean;
  // Whether this frame's run read a tainted field.
  tainted: boolean;
}

// The limit an error says was exceeded, if any. The evaluator wraps what it
// catches, so the original is looked for down the `cause` chain.
function limitError(
  error: unknown,
): RuntimeLimitError | RegexSizeError | undefined {
  for (let current = error; current; ) {
    if (
      current instanceof RuntimeLimitError ||
      current instanceof RegexSizeError
    ) {
      return current;
    }
    current =
      typeof current === 'object'
        ? (current as { cause?: unknown }).cause
        : undefined;
  }
  return undefined;
}

class Pass implements LinkedEvaluationPass {
  #reader: LinkedCardReader;
  #libraries: BuiltinLibraryName[];
  #runtimeLimits: NativeRuntimeLimits | undefined;
  // What a link to each card leads to, which only the reader decides.
  #cards = new Map<string, CardSlot>();
  // The cards evaluated through the pass before a link to them was read. One
  // the reader then finds is used for the link, so its computed values are
  // shared.
  #roots = new Map<string, RecordNode>();
  // The realm of each card that a formula asked the realm name of.
  #realms = new Map<string, LinkedRealmRead>();
  #compounds = new WeakMap<object, RecordNode>();
  #nodesByView = new WeakMap<object, RecordNode>();
  #programs = new Map<string, ProgramSlot>();
  #programKeys = new WeakMap<LinkedFormula, string>();
  // Reads and preparations the current attempt needs before its result can
  // be kept, keyed so an attempt queues each one once.
  #queued = new Map<string, () => Promise<void>>();
  // Counts every queuing, so a computed can tell whether its own run queued
  // anything even when the key was already queued by an earlier read.
  #queuings = 0;
  #frames: Frame[] = [];
  // Where a pending computed goes when no running frame is above it: the
  // computed a round resumed, when its own run queued anything.
  #detached: Pending | undefined;
  // The outermost pending ancestor that a resumed computed's run re-entered,
  // with its stack index.
  #rerunFrom: { pending: Pending; index: number } | undefined;
  #stats: LinkedEvaluationStats = {
    attempts: 0,
    cardsRead: 0,
    evaluations: 0,
    memoHits: 0,
  };

  constructor(reader: LinkedCardReader, options: LinkedEvaluationPassOptions) {
    this.#reader = reader;
    this.#libraries = options.libraries ?? DEFAULT_BUILTIN_LIBRARIES;
    this.#runtimeLimits = options.runtimeLimits;
  }

  stats(): LinkedEvaluationStats {
    return { ...this.#stats };
  }

  async evaluateField(
    card: LinkedCard,
    fieldName: string,
    within?: LinkedCompound,
  ): Promise<LinkedFieldEvaluation> {
    let node = this.#rootNode(card);
    if (within) {
      node = this.#compoundNode(within, within.type, node);
    }
    let definition = node.fields[fieldName];
    if (!definition?.computed) {
      throw new Error(
        `evaluateField: '${fieldName}' is not a computed field of ${card.id}`,
      );
    }
    let root: Pending = {
      node,
      field: fieldName,
      definition,
      queuings: 0,
    };
    // The bottom of the chain, which the next round resumes first.
    let leaf = root;
    for (;;) {
      // A round is synchronous, so a concurrent evaluation on the same pass
      // can't interleave with it and see its queue.
      this.#queued = new Map();
      let next = leaf;
      let pending: Pending | undefined = leaf;
      while (pending) {
        let resumed = this.#resume(pending);
        switch (resumed.kind) {
          case 'done': {
            let parent: Pending | undefined = pending.parent;
            if (!parent) {
              let { evaluated } = resumed;
              let cardsRead = [...evaluated.cardsRead].filter(
                (id) => id !== card.id,
              );
              return {
                value: this.#toJSON(evaluated.value ?? null),
                ...(evaluated.value === undefined
                  ? { isUndefined: true as const }
                  : {}),
                ...(evaluated.reason ? { reason: evaluated.reason } : {}),
                ...(evaluated.undefinedRead
                  ? { undefinedRead: true as const }
                  : {}),
                ...(evaluated.tainted ? { tainted: true as const } : {}),
                ...(evaluated.error !== undefined
                  ? { error: evaluated.error }
                  : {}),
                ...(evaluated.limit ? { limit: evaluated.limit } : {}),
                cardsRead,
              };
            }
            // The parent's run can use its child's kept result now, so it
            // runs in this round.
            parent.child = undefined;
            pending = parent;
            break;
          }
          case 'blocked':
            pending.child = resumed.child;
            next = pending;
            while (next.child) {
              next.child.parent = next;
              next = next.child;
            }
            pending = undefined;
            break;
          case 'rerun':
            // Whatever waited below the ancestor is stale once it runs again
            // from its start.
            resumed.from.child = undefined;
            pending = resumed.from;
            break;
        }
      }
      // All of them end before one's failure is thrown, so none still uses the
      // reader once the evaluation has failed.
      let runs = [...this.#queued.values()].map((run) => run());
      await Promise.allSettled(runs);
      await Promise.all(runs);
      leaf = next;
    }
  }

  // Runs a pending computed on its own, with its pending ancestors standing
  // on the stack below it, so that reaching one of them is a cycle as it
  // would be in a run from the root. A run that reaches one can't keep the
  // verdict, because the cycle's frames above it aren't running: the pass
  // runs that ancestor again from the start instead, which is what a run
  // from the root would have done.
  #resume(pending: Pending): Resumed {
    let ancestors: Frame[] = [];
    for (let above = pending.parent; above; above = above.parent) {
      ancestors.unshift({
        node: above.node,
        field: above.field,
        resumes: above,
        cyclic: false,
        deferred: [],
        blocked: [],
        cardsRead: new Set(),
        undefinedRead: false,
        tainted: false,
      });
    }
    this.#frames = ancestors;
    this.#detached = undefined;
    let queuingsBefore = this.#queuings;
    let evaluated: Evaluated;
    let rerunFrom: Pending | undefined;
    try {
      evaluated = this.#computeField(
        pending.node,
        pending.field,
        pending.definition,
      );
    } finally {
      this.#frames = [];
      rerunFrom = this.#rerunFrom?.pending;
      this.#rerunFrom = undefined;
    }
    if (rerunFrom) {
      return { kind: 'rerun', from: rerunFrom };
    }
    if (this.#queuings !== queuingsBefore) {
      return { kind: 'blocked', child: this.#detachedChild() };
    }
    return { kind: 'done', evaluated };
  }

  #rootNode(card: LinkedCard): RecordNode {
    let slot = this.#cards.get(card.id);
    if (slot?.state === 'found') {
      return slot.node;
    }
    let node = this.#roots.get(card.id);
    if (!node) {
      node = this.#makeNode(card.id, card.type, card.fields, {
        meta: card.meta,
      });
      this.#roots.set(card.id, node);
    }
    return node;
  }

  #makeNode(
    id: string | undefined,
    { fields, displayName, keys, members }: LinkedCardType,
    stored: LinkedStoredFields,
    about: {
      meta?: LinkedCardMeta;
      base?: string;
      value?: unknown;
    } = {},
  ): RecordNode {
    let view: Record<string | symbol, unknown> = {};
    let base = id ?? about.base;
    let node: RecordNode = {
      id,
      base,
      displayName,
      meta: about.meta,
      fields,
      stored,
      keys,
      members,
      value: about.value ?? stored,
      view,
      memo: new Map(),
    };
    // What the card-input builtins read: the type's display name, the card's
    // metadata and realm, and, for a compound value, the card it sits on, under
    // the symbol card-api keeps a field value's location under.
    if (displayName !== undefined) {
      Object.defineProperty(view, CARD_DISPLAY_NAME, { value: displayName });
    }
    if (about.meta !== undefined) {
      Object.defineProperty(view, CARD_META, { value: about.meta });
    }
    if (id !== undefined) {
      Object.defineProperty(view, CARD_REALM_INFO, {
        get: () => this.#realmOf(id),
      });
    }
    if (id === undefined && base !== undefined) {
      Object.defineProperty(view, Symbol.for('cardstack-relative-to'), {
        value: base,
      });
    }
    let getFields: GetFieldsFn = (_instance, options) => {
      let map: ReturnType<GetFieldsFn> = {};
      for (let [name, definition] of Object.entries(fields)) {
        if (definition.computed && !options?.includeComputeds) {
          continue;
        }
        map[name] = { fieldType: definition.type };
      }
      return map;
    };
    Object.defineProperty(view, GET_FIELDS_BRIDGE, { value: getFields });
    Object.defineProperty(view, READS_UNDEFINED, {
      value: (name: string) => {
        let definition = Object.hasOwn(fields, name) ? fields[name] : undefined;
        if (!definition || (name === 'id' && id !== undefined)) {
          // Only the run of a translated formula asks, for a name it reads.
          let reader = this.#frames.at(-1);
          if (reader && !definition && members?.includes(name)) {
            reader.tainted = true;
          }
          return !Object.hasOwn(view, name);
        }
        // A computed that has no kept result was read as a placeholder, and
        // the run that read it will be discarded.
        return definition.computed
          ? node.memo.has(name) && node.memo.get(name)!.value === undefined
          : this.#readField(node, name, definition) === undefined;
      },
    });
    // Output accounting stringifies a formula's result. Without this, a
    // returned card would be serialized through its getters, reading every
    // link and computed field it can reach.
    if (!('toJSON' in fields)) {
      Object.defineProperty(view, 'toJSON', {
        value: () => (id !== undefined ? { id } : stored),
      });
    }
    if (id !== undefined) {
      Object.defineProperty(view, 'id', { value: id, enumerable: true });
    }
    for (let [name, definition] of Object.entries(fields)) {
      if (name === 'id' && id !== undefined) {
        continue;
      }
      Object.defineProperty(view, name, {
        enumerable: true,
        get: () => this.#readField(node, name, definition),
      });
    }
    this.#nodesByView.set(view, node);
    return node;
  }

  #readField(
    node: RecordNode,
    name: string,
    definition: LinkedFieldDefinition,
  ): unknown {
    let reader = this.#frames.at(-1);
    if (definition.tainted) {
      if (reader) {
        reader.tainted = true;
      }
      return null;
    }
    if (definition.computed) {
      let evaluated = this.#computeField(node, name, definition);
      // A reader sees a value that is itself `undefined` as one, and what it
      // does with it decides. Any other value an `undefined` reached is
      // already changed.
      if (reader && evaluated.undefinedRead && evaluated.value !== undefined) {
        reader.undefinedRead = true;
      }
      if (reader && evaluated.tainted) {
        reader.tainted = true;
      }
      return evaluated.value;
    }
    let stored = node.stored[name];
    switch (definition.type) {
      case 'linksTo':
        return typeof stored === 'string' ? this.#linkTarget(stored) : null;
      case 'linksToMany':
        return Array.isArray(stored)
          ? stored.map((id) =>
              typeof id === 'string' ? this.#linkTarget(id) : null,
            )
          : [];
      case 'containsMany':
        if (!Array.isArray(stored)) {
          return [];
        }
        return definition.fields
          ? stored.map((entry) => this.#compound(entry, definition, node))
          : stored;
      case 'contains':
        if (definition.fields) {
          // An absent compound value reads as an empty one, as card-api's
          // empty value for a field type does.
          return stored === undefined
            ? this.#compound({}, definition, node)
            : this.#compound(stored, definition, node);
        }
        return stored;
    }
  }

  // What card-api gives a field whose JavaScript computes `undefined`.
  #emptyValue(node: RecordNode, definition: LinkedFieldDefinition): unknown {
    switch (definition.type) {
      case 'containsMany':
      case 'linksToMany':
        return [];
      case 'linksTo':
        return null;
      case 'contains':
        return definition.fields
          ? this.#compound({}, definition, node)
          : definition.emptyValue;
    }
  }

  #compound(
    value: unknown,
    definition: LinkedFieldDefinition,
    owner: RecordNode,
  ): unknown {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return value ?? null;
    }
    return this.#compoundNode(value, definition as LinkedCardType, owner).view;
  }

  // `declared` is the type of a value that doesn't have its own.
  #compoundNode(
    value: object,
    declared: LinkedCardType,
    owner: RecordNode,
  ): RecordNode {
    let node = this.#compounds.get(value);
    if (!node) {
      let [type, stored] =
        value instanceof LinkedCompound
          ? [value.type, value.fields]
          : [declared, value as LinkedStoredFields];
      node = this.#makeNode(undefined, type, stored, {
        base: owner.base,
        value,
      });
      this.#compounds.set(value, node);
    }
    return node;
  }

  // A formula's value as an instance of the type its `{ as }` names, or a
  // list of them, as `bxl()` makes it (`materializeAs`).
  #instanceOf(
    value: unknown,
    type: LinkedCardType,
    owner: RecordNode,
  ): unknown {
    if (Array.isArray(value)) {
      return value.map((entry) => this.#instanceOf(entry, type, owner));
    }
    let stored = this.#storedAs(value, type);
    return stored instanceof LinkedCompound
      ? this.#compoundNode(stored, type, owner).view
      : stored;
  }

  // The same, as a card's stored fields hold it. Only the fields `type` stores
  // are copied, and a value that already is one of the type is kept.
  #storedAs(value: unknown, type: LinkedCardType): unknown {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return value ?? null;
    }
    let source = this.#nodesByView.get(value);
    if (source && type.keys && source.keys?.includes(type.keys[0])) {
      return source.id !== undefined
        ? value
        : source.value instanceof LinkedCompound
          ? source.value
          : new LinkedCompound(
              {
                fields: source.fields,
                displayName: source.displayName,
                keys: source.keys,
                members: source.members,
              },
              source.stored,
            );
    }
    let fields: LinkedStoredFields = {};
    for (let [name, field] of Object.entries(type.fields)) {
      let held = Object.hasOwn(value, name)
        ? (value as Record<string, unknown>)[name]
        : undefined;
      if (field.computed || held === undefined) {
        continue;
      }
      switch (field.type) {
        case 'contains':
          fields[name] = field.fields
            ? this.#storedAs(held, field as LinkedCardType)
            : held;
          break;
        case 'containsMany':
          fields[name] = !Array.isArray(held)
            ? []
            : field.fields
              ? held.map((entry) =>
                  this.#storedAs(entry, field as LinkedCardType),
                )
              : held;
          break;
        case 'linksTo':
          fields[name] = this.#idOf(held);
          break;
        case 'linksToMany':
          fields[name] = Array.isArray(held)
            ? held.map((entry) => this.#idOf(entry))
            : [];
          break;
      }
    }
    return new LinkedCompound(type, fields);
  }

  #idOf(value: unknown): string | null {
    let node =
      value !== null && typeof value === 'object'
        ? this.#nodesByView.get(value)
        : undefined;
    return node?.id ?? null;
  }

  #linkTarget(id: string): unknown {
    this.#recordRead(id);
    let slot = this.#cards.get(id);
    if (!slot || slot.state === 'reading') {
      this.#queue(`card:${id}`, () => this.#readCard(id));
      return null;
    }
    // JavaScript reads a link it couldn't load as `undefined`.
    return slot.state === 'found' ? slot.node.view : undefined;
  }

  #realmOf(cardId: string): LinkedRealmRead | null {
    let readRealm = this.#reader.readRealm?.bind(this.#reader);
    if (!readRealm) {
      return null;
    }
    let realm = this.#realms.get(cardId);
    if (!realm) {
      this.#queue(`realm:${cardId}`, async () => {
        this.#realms.set(cardId, await readRealm(cardId));
      });
      return null;
    }
    if (realm.source !== undefined) {
      this.#recordRead(realm.source);
    }
    return realm;
  }

  #readCard(id: string): Promise<void> {
    let slot = this.#cards.get(id);
    if (slot?.state === 'reading') {
      return slot.promise;
    }
    if (slot) {
      return Promise.resolve();
    }
    let promise = (async () => {
      let read: LinkedCardRead;
      try {
        this.#stats.cardsRead++;
        read = await this.#reader.read(id);
      } catch (error) {
        this.#cards.delete(id);
        throw error;
      }
      this.#cards.set(
        id,
        read.status === 'found'
          ? {
              state: 'found',
              node:
                this.#roots.get(id) ??
                this.#makeNode(id, read.type, read.fields, {
                  meta: read.meta,
                }),
            }
          : { state: read.status },
      );
    })();
    this.#cards.set(id, { state: 'reading', promise });
    return promise;
  }

  #computeField(
    node: RecordNode,
    name: string,
    definition: LinkedFieldDefinition,
  ): Evaluated {
    let computed = definition.computed!;
    let memoized = node.memo.get(name);
    if (memoized) {
      this.#stats.memoHits++;
      for (let id of memoized.cardsRead) {
        this.#recordRead(id);
      }
      return memoized;
    }

    let reentered = this.#frames.findIndex(
      (frame) => frame.node === node && frame.field === name,
    );
    if (reentered !== -1) {
      let resumes = this.#frames[reentered].resumes;
      if (resumes && (!this.#rerunFrom || reentered < this.#rerunFrom.index)) {
        this.#rerunFrom = { pending: resumes, index: reentered };
      }
      for (let frame of this.#frames.slice(reentered)) {
        frame.cyclic = true;
        frame.cycleAnchor = Math.min(frame.cycleAnchor ?? reentered, reentered);
      }
      return { value: null, reason: 'computed-cycle', cardsRead: new Set() };
    }

    let program = 'native' in computed ? undefined : this.#program(computed);
    if (!program && !('native' in computed)) {
      this.#attach({
        node,
        field: name,
        definition,
        queuings: 1,
      });
      return { value: null, cardsRead: new Set() };
    }

    let frame: Frame = {
      node,
      field: name,
      cyclic: false,
      deferred: [],
      blocked: [],
      cardsRead: new Set(),
      undefinedRead: false,
      tainted: false,
    };
    let index = this.#frames.length;
    let queuingsBefore = this.#queuings;
    let evaluated: Evaluated;
    this.#frames.push(frame);
    try {
      if (program?.state === 'failed') {
        throw new Error(program.error);
      }
      this.#stats.attempts++;
      // The memo keeps the values as the formula produced them, stand-ins
      // included, so a formula reading through this field can traverse
      // them. They become JSON when `evaluateField` returns.
      let { value, undefinedRead } =
        'native' in computed
          ? { value: computed.native(node.view, node), undefinedRead: false }
          : this.#run(program!.program, computed, node);
      evaluated = {
        value: value === undefined ? this.#emptyValue(node, definition) : value,
        undefinedRead: undefinedRead || frame.undefinedRead,
        cardsRead: frame.cardsRead,
      };
    } catch (error) {
      let exceeded = limitError(error);
      let limit: EvaluationLimit | undefined =
        exceeded instanceof RuntimeLimitError
          ? exceeded.limit
          : exceeded && 'regexSize';
      // These say nothing about the formula, so they reject the evaluation
      // instead of becoming a `null` that the memo would keep.
      if (limit === 'signal' || limit === 'maxMillis') {
        throw exceeded;
      }
      evaluated = {
        value: null,
        reason: 'evaluation-error',
        error: error instanceof Error ? error.message : String(error),
        ...(limit ? { limit } : {}),
        cardsRead: frame.cardsRead,
      };
    } finally {
      this.#frames.pop();
    }
    if (frame.cyclic) {
      evaluated = {
        value: null,
        reason: 'computed-cycle',
        cardsRead: frame.cardsRead,
      };
    }
    evaluated.tainted = frame.tainted;
    // A run that queued a read or a preparation saw a placeholder `null`,
    // so its result is not the field's value and must not be kept.
    if (this.#queuings !== queuingsBefore) {
      // The computed waits on its pending child only when that child is the
      // one thing its run queued. Then every later round of a run from the
      // root would reach the child the same way, since the run's reads before
      // the child are all resolved, so resuming the child on its own does
      // what that run would. Anything else its run queued may have come from
      // a branch taken on the child's placeholder `null`, so the computed
      // runs again from its start instead, as a run from the root would. So
      // does the outermost frame of a cycle, whose pending child would
      // only re-enter it.
      let queuings = this.#queuings - queuingsBefore;
      let [child] = frame.blocked;
      let waits =
        frame.blocked.length === 1 &&
        child.queuings === queuings &&
        frame.cycleAnchor !== index;
      let entry: Pending = {
        node,
        field: name,
        definition,
        queuings,
        child: waits ? child : undefined,
      };
      this.#attach(entry);
      return evaluated;
    }
    let verdicts = [{ node, field: name, evaluated }, ...frame.deferred];
    if (frame.cycleAnchor !== undefined && frame.cycleAnchor < index) {
      this.#frames[frame.cycleAnchor].deferred.push(...verdicts);
    } else {
      for (let verdict of verdicts) {
        verdict.node.memo.set(verdict.field, verdict.evaluated);
        this.#stats.evaluations++;
      }
    }
    return evaluated;
  }

  // Runs a formula once. The value is `undefined` when it is a translation of
  // JavaScript that gives `undefined`.
  #run(
    program: PreparedNativeJq,
    formula: LinkedFormula,
    node: RecordNode,
  ): { value: unknown; undefinedRead: boolean } {
    let undefinedReads = formula.translated ? new UndefinedReads() : undefined;
    let { outputs } = program.run(materializeCardInput(node.view), {
      runtimeLimits: this.#runtimeLimits,
      undefinedReads,
    });
    let value =
      outputs.length === 0 ? null : outputs.length === 1 ? outputs[0] : outputs;
    if (undefinedReads?.gaveUndefined && outputs.length === 1) {
      value = undefined;
    } else if (formula.as) {
      value = this.#instanceOf(value, formula.as, node);
    }
    return { value, undefinedRead: undefinedReads?.reached ?? false };
  }

  // The pending computed the last resumed run left below itself, if any.
  #detachedChild(): Pending | undefined {
    return this.#detached?.child;
  }

  // Places a pending computed under the running frame that reached it.
  #attach(entry: Pending) {
    let parent = this.#frames[this.#frames.length - 1];
    if (parent && !parent.resumes) {
      parent.blocked.push(entry);
    } else {
      this.#detached = entry;
    }
  }

  #recordRead(id: string) {
    for (let frame of this.#frames) {
      frame.cardsRead.add(id);
    }
  }

  #queue(key: string, run: () => Promise<void>) {
    this.#queuings++;
    if (!this.#queued.has(key)) {
      this.#queued.set(key, run);
    }
  }

  #program(computed: LinkedFormula): ProgramSlot | undefined {
    let key = this.#programKeys.get(computed);
    if (key === undefined) {
      key = JSON.stringify([
        computed.mode,
        computed.source,
        computed.helpers ?? {},
      ]);
      this.#programKeys.set(computed, key);
    }
    let slot = this.#programs.get(key);
    if (!slot) {
      let queued = key;
      this.#queue(`program:${key}`, () => this.#prepare(queued, computed));
    }
    return slot;
  }

  async #prepare(key: string, formula: LinkedFormula): Promise<void> {
    if (this.#programs.has(key)) {
      return;
    }
    let { source, helpers } = formula;
    let readableSyntax = formula.mode !== 'jq';
    let slot: ProgramSlot;
    try {
      let libraries = await resolveLazyBuiltinLibrariesForExpressions(
        [source, ...Object.values(helpers ?? {}).map(({ source }) => source)],
        this.#libraries,
      );
      let joined =
        helpers && Object.keys(helpers).length > 0
          ? parseWithHelpers(source, helpers, { readableSyntax })
          : undefined;
      let parsed =
        joined ?? parseNativeJqForRuntime(source, { readableSyntax });
      // Checked before preparing, as `bxl()` does: preparation follows helper
      // calls into their bodies.
      let problems = bxlAstProgramFromNativeParsed(parsed, {
        attachment: 'formula',
        libraries,
        profile: 'derive',
        readableSyntax,
      })
        .profileIssues.filter((issue) => issue.severity === 'error')
        .map((issue) => `${issue.code}: ${issue.message}`);
      if (problems.length > 0) {
        throw new Error(
          [
            'computeVia expression violates the derive profile:',
            ...problems,
          ].join('\n'),
        );
      }
      if (joined) {
        let [unknown] = callsOutOfScope(programUnits(joined), libraries);
        if (unknown) {
          throw new Error(unknown.message);
        }
      }
      slot = {
        state: 'ready',
        program: prepareParsedNativeJq(parsed, { readableSyntax, libraries }),
      };
    } catch (error) {
      slot = {
        state: 'failed',
        error: error instanceof Error ? error.message : String(error),
      };
    }
    this.#programs.set(key, slot);
  }

  // Outputs come back with lazy views already replaced by their targets, so
  // what remains to convert is the pass's own stand-ins.
  #toJSON(value: unknown): unknown {
    if (value === null || typeof value !== 'object') {
      return value;
    }
    let node = this.#nodesByView.get(value);
    if (node) {
      return node.id !== undefined ? { id: node.id } : node.value;
    }
    if (Array.isArray(value)) {
      return value.map((entry) => this.#toJSON(entry));
    }
    if (Object.getPrototypeOf(value) === Object.prototype) {
      return Object.fromEntries(
        Object.entries(value).map(([key, entry]) => [key, this.#toJSON(entry)]),
      );
    }
    return value;
  }
}
