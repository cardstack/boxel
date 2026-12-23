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

import {
  RuntimeLimitError,
  type NativeRuntimeLimits,
} from '../../jqtools/evaluate/runtimeState.ts';
import { parseBxlAst } from '../ast/index.ts';
import type { BuiltinLibraryName } from '../registry/index.ts';
import { DEFAULT_BUILTIN_LIBRARIES } from '../registry/index.ts';
import {
  GET_FIELDS_BRIDGE,
  materializeCardInput,
  type GetFieldsFn,
} from './card-input.ts';
import { CARD_DISPLAY_NAME, CARD_META } from './card-input-native.ts';
import { resolveLazyBuiltinLibrariesForExpressions } from './lazy-formulas.ts';
import { prepareNativeJqForRuntime, type PreparedNativeJq } from './native.ts';

export type LinkedFieldKind =
  | 'contains'
  | 'containsMany'
  | 'linksTo'
  | 'linksToMany';

/** A computed field's formula, as the resolved definition records it. */
export interface LinkedComputed {
  /** `tag` and `fx` are readable BXL; `jq` is raw jq. */
  mode: 'tag' | 'fx' | 'jq';
  source: string;
}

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
}

export type LinkedFields = Record<string, LinkedFieldDefinition>;

/** What the pass needs of a card's resolved type: its fields, flattened. */
export interface LinkedCardType {
  fields: LinkedFields;
  /** The type's display name, which `cardDisplayName()` answers. */
  displayName?: string;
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
}

export interface LinkedEvaluationPassOptions {
  /** Defaults to `DEFAULT_BUILTIN_LIBRARIES`; lazy families load on demand. */
  libraries?: BuiltinLibraryName[];
  /** Applied to each formula run, the root's and every linked card's. */
  runtimeLimits?: NativeRuntimeLimits;
}

export type LinkedNullReason = 'computed-cycle' | 'evaluation-error';

export interface LinkedFieldEvaluation {
  /**
   * The field's value as JSON. A linked card in the output is written as
   * `{ id }`, and a compound value as its stored data.
   */
  value: unknown;
  /** Why `value` is `null` when the formula itself didn't produce it. */
  reason?: LinkedNullReason;
  /** The error message, when `reason` is `evaluation-error`. */
  error?: string;
  /**
   * Every linked card the evaluation read, found, missing or broken,
   * through the root's formula and every computed field it reached.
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
   * Evaluate one computed field of `card`. The card joins the pass, so a
   * later link to its id reads these stored fields instead of the reader.
   * A pass reads one view of the realm, so a card's stored fields are fixed
   * for the pass: once it holds a card, by an earlier call or a link read,
   * that data is what every later call sees, whatever `card.fields` says.
   *
   * Rejects when the reader rejects, or when a runtime limit that says
   * nothing about the formula (an aborted `signal`, `maxMillis`,
   * `maxHeapGrowth`) stops a run.
   */
  evaluateField(
    card: LinkedCard,
    fieldName: string,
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
  fields: LinkedFields;
  stored: LinkedStoredFields;
  // The stand-in handed to `materializeCardInput`.
  view: object;
  memo: Map<string, Evaluated>;
}

interface Evaluated {
  value: unknown;
  reason?: LinkedNullReason;
  error?: string;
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
  computed: LinkedComputed;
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
}

// A runtime limit that says nothing about the formula, such as an aborted
// signal or the clock running out, rejects the evaluation instead of
// becoming a `null` that the memo would keep. The evaluator wraps what it
// catches, so the original is looked for down the `cause` chain.
function runtimeAbort(error: unknown): RuntimeLimitError | undefined {
  for (let current = error; current; ) {
    if (
      current instanceof RuntimeLimitError &&
      (current.limit === 'signal' ||
        current.limit === 'maxMillis' ||
        current.limit === 'maxHeapGrowth')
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
  #cards = new Map<string, CardSlot>();
  #compounds = new WeakMap<object, RecordNode>();
  #nodesByView = new WeakMap<object, RecordNode>();
  #programs = new Map<string, ProgramSlot>();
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
  ): Promise<LinkedFieldEvaluation> {
    let node = this.#rootNode(card);
    let definition = node.fields[fieldName];
    if (!definition?.computed) {
      throw new Error(
        `evaluateField: '${fieldName}' is not a computed field of ${card.id}`,
      );
    }
    let root: Pending = {
      node,
      field: fieldName,
      computed: definition.computed,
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
                value: this.#toJSON(evaluated.value),
                ...(evaluated.reason ? { reason: evaluated.reason } : {}),
                ...(evaluated.error !== undefined
                  ? { error: evaluated.error }
                  : {}),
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
      await Promise.all([...this.#queued.values()].map((run) => run()));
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
        pending.computed,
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
    let node = this.#makeNode(card.id, card.type.fields, card.fields, {
      displayName: card.type.displayName,
      meta: card.meta,
    });
    this.#cards.set(card.id, { state: 'found', node });
    return node;
  }

  #makeNode(
    id: string | undefined,
    fields: LinkedFields,
    stored: LinkedStoredFields,
    about: {
      displayName?: string;
      meta?: LinkedCardMeta;
      base?: string;
    } = {},
  ): RecordNode {
    let view: Record<string | symbol, unknown> = {};
    let base = id ?? about.base;
    let node: RecordNode = { id, base, fields, stored, view, memo: new Map() };
    // What the card-input builtins read: the type's display name, the card's
    // metadata, and, for a compound value, the card it sits on, under the
    // symbol card-api keeps a field value's location under.
    if (about.displayName !== undefined) {
      Object.defineProperty(view, CARD_DISPLAY_NAME, {
        value: about.displayName,
      });
    }
    if (about.meta !== undefined) {
      Object.defineProperty(view, CARD_META, { value: about.meta });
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
    if (definition.computed) {
      return this.#computeField(node, name, definition.computed).value;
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
        return stored === undefined ? null : stored;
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
    let node = this.#compounds.get(value);
    if (!node) {
      node = this.#makeNode(
        undefined,
        definition.fields!,
        value as LinkedStoredFields,
        { displayName: definition.displayName, base: owner.base },
      );
      this.#compounds.set(value, node);
    }
    return node.view;
  }

  #linkTarget(id: string): unknown {
    this.#recordRead(id);
    let slot = this.#cards.get(id);
    if (!slot || slot.state === 'reading') {
      this.#queue(`card:${id}`, () => this.#readCard(id));
      return null;
    }
    return slot.state === 'found' ? slot.node.view : null;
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
      // The card may have joined the pass as a root while it was read.
      if (this.#cards.get(id)?.state === 'found') {
        return;
      }
      this.#cards.set(
        id,
        read.status === 'found'
          ? {
              state: 'found',
              node: this.#makeNode(id, read.type.fields, read.fields, {
                displayName: read.type.displayName,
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
    computed: LinkedComputed,
  ): Evaluated {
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

    let program = this.#program(computed);
    if (!program) {
      this.#attach({
        node,
        field: name,
        computed,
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
    };
    let index = this.#frames.length;
    let queuingsBefore = this.#queuings;
    let evaluated: Evaluated;
    this.#frames.push(frame);
    try {
      if (program.state === 'failed') {
        throw new Error(program.error);
      }
      this.#stats.attempts++;
      let run = program.program.run(materializeCardInput(node.view), {
        runtimeLimits: this.#runtimeLimits,
      });
      // The memo keeps the values as the formula produced them, stand-ins
      // included, so a formula reading through this field can traverse
      // them. They become JSON when `evaluateField` returns.
      let outputs = run.outputs;
      evaluated = {
        value:
          outputs.length === 0
            ? null
            : outputs.length === 1
              ? outputs[0]
              : outputs,
        cardsRead: frame.cardsRead,
      };
    } catch (error) {
      let abort = runtimeAbort(error);
      if (abort) {
        throw abort;
      }
      evaluated = {
        value: null,
        reason: 'evaluation-error',
        error: error instanceof Error ? error.message : String(error),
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
        computed,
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

  #program(computed: LinkedComputed): ProgramSlot | undefined {
    let key = `${computed.mode}\0${computed.source}`;
    let slot = this.#programs.get(key);
    if (!slot) {
      this.#queue(`program:${key}`, () => this.#prepare(key, computed));
    }
    return slot;
  }

  async #prepare(key: string, computed: LinkedComputed): Promise<void> {
    if (this.#programs.has(key)) {
      return;
    }
    let readableSyntax = computed.mode !== 'jq';
    let slot: ProgramSlot;
    try {
      let libraries = await resolveLazyBuiltinLibrariesForExpressions(
        [computed.source],
        this.#libraries,
      );
      // The derive profile is checked on the parsed tree before preparing,
      // as `bxl()` does: preparation follows helper calls into their bodies.
      let issues = parseBxlAst(computed.source, {
        attachment: 'formula',
        libraries,
        profile: 'derive',
        readableSyntax,
      }).profileIssues.filter((issue) => issue.severity === 'error');
      if (issues.length > 0) {
        throw new Error(
          [
            'computeVia expression violates the derive profile:',
            ...issues.map((issue) => `${issue.code}: ${issue.message}`),
          ].join('\n'),
        );
      }
      slot = {
        state: 'ready',
        program: prepareNativeJqForRuntime(computed.source, {
          readableSyntax,
          libraries,
        }),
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
      return node.id !== undefined ? { id: node.id } : node.stored;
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
