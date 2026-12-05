// What derived fields do when a card is written.
//
// A refresh queries the index. If the written card's row waited for its
// render-based index pass, the refresh would wait too. So the stored fields a
// write changed are put into the card's index row as soon as the write is
// durable, in one small index commit for the whole write.
//
// This runs after the write has answered for its bytes and never delays it. A
// failure here is logged and dropped: the write succeeded, and its own index
// pass builds the row either way.

import { isEqual } from 'lodash-es';
import { cardDefComputedFields } from '../constants.ts';
import type { Definition } from '../definitions.ts';
import type {
  PatchRowsOptions,
  PatchRowsResult,
  RowPatch,
} from '../index-writer.ts';
import type { Query } from '../query.ts';
import type { CardResource } from '../resource-types.ts';
import { same, type Doc } from './kernel.ts';
import { plainTypeOf } from './plain-fields.ts';
import { profileMark, profiling, since } from './profile.ts';
import { pause, pausing, trace, tracing } from './jitter.ts';
import type { LevelDefinitions } from './search-definitions.ts';
import {
  computedsLeftToRender,
  derivedFieldsRead,
  expressionPlan,
  expressionValues,
  expressionsReading,
  type ExpressionValues,
  type PlannedExpression,
} from './expressions.ts';
import { ruleTransforms, type RuleTransformRunner } from './transform.ts';
import { fieldsRulesRead, ownerKey, type ChangeFact } from './match.ts';
import { FRESH_READ_BUDGET_MS, refreshedWithin } from './read.ts';
import { rowIsRight } from './read-gate.ts';
import {
  fieldStates,
  type DerivedFieldState,
  type DerivedFieldStates,
} from '../derived-fields/field-state.ts';
import {
  Refresher,
  type LandedScope,
  type DerivedFieldsStatus,
} from '../derived-fields/refresh.ts';
import {
  resolveRuleType,
  ruleTypeRef,
  type LoweredRealmRules,
  type DerivedFieldRule,
} from './rules.ts';
import { cardFieldStatus, type CardFieldStatus } from './status.ts';
import {
  compoundDefinitions,
  relationshipName,
  storedValues,
  type CardFields,
  type ChangedFields,
  type CompoundLookup,
} from './stored-values.ts';
import {
  heldForm,
  heldShapes,
  isLiveQueryRefusal,
  isRecorded,
  keptPage,
  PAGE_FIELD,
  LIVE_QUERY_LEASE_MS,
  renewHolder,
  isStandIn,
  lowerLiveQuery,
  recordLiveQuery,
  standInUrl,
  type HeldShape,
  type LiveQueryRefusal,
  type StoredPage,
} from './live-queries.ts';
import {
  addOwners,
  currentGeneration,
  heldFields,
  indexedCards,
  overrideValues,
  ownerStatus,
  ownersStatus,
  removeLapsedStandIns,
  removeOwners,
  removeRuleWatches,
  resumeFields,
  storeValues,
  valuesFor,
  watchesOfOtherRules,
  type FilledValue,
  type Run,
  type WrittenValue,
} from './watches.ts';

// One card file a write changed.
export interface WrittenCard {
  // The card's file URL, which is the URL its index row is keyed by.
  url: string;
  // The file's path in the realm, as `realm_file_meta` spells it.
  path: string;
  kind: 'create' | 'update' | 'delete';
  // The card's type, as `<module>/<name>`. Undefined when the document does
  // not name one this can resolve.
  type: string | undefined;
  changed: ChangedFields;
  // The fields of the document the write left. Empty for a delete.
  fields: CardFields;
  // The fields of the document the write replaced or removed. Absent for a
  // create.
  before?: CardFields;
  // The content hash and modification time of the file the write left.
  contentHash?: string;
  lastModified?: number;
}

function cardData(text: string | undefined): any {
  if (text === undefined) {
    return undefined;
  }
  try {
    let data = JSON.parse(text)?.data;
    return data !== null && typeof data === 'object' && !Array.isArray(data)
      ? data
      : undefined;
  } catch {
    return undefined;
  }
}

function plainObject(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function fieldsOf(data: any): Required<CardFields> {
  return {
    attributes: plainObject(data?.attributes),
    relationships: plainObject(data?.relationships),
    typed: Object.keys(plainObject(data?.meta?.fields)),
  };
}

// The top-level attribute and relationship names whose values differ between
// the stored and the new document. A create has no stored document, so every
// field it carries is changed. A delete has no new one, so every stored field
// is.
export function changedFields(
  stored: CardFields | undefined,
  next: CardFields | undefined,
): ChangedFields {
  let before = fieldsOf(stored);
  let after = fieldsOf(next);
  let attributes = [
    ...new Set([
      ...Object.keys(before.attributes),
      ...Object.keys(after.attributes),
    ]),
  ].filter((name) => !isEqual(before.attributes[name], after.attributes[name]));

  // A link to many cards is stored one key a card (`friends.0`, `friends.1`),
  // so a relationship is compared as everything under its name.
  let grouped = (relationships: Record<string, unknown>) => {
    let groups = new Map<string, Record<string, unknown>>();
    for (let [key, value] of Object.entries(relationships)) {
      let name = relationshipName(key);
      let group = groups.get(name) ?? {};
      group[key] = value;
      groups.set(name, group);
    }
    return groups;
  };
  let beforeLinks = grouped(before.relationships);
  let afterLinks = grouped(after.relationships);
  let relationships = [
    ...new Set([...beforeLinks.keys(), ...afterLinks.keys()]),
  ].filter((name) => !isEqual(beforeLinks.get(name), afterLinks.get(name)));
  return { attributes: attributes.sort(), relationships: relationships.sort() };
}

// A card a write carried attribute values for, as the client sent them and
// before the realm left the computed ones out of the file. Only the values
// the stored file did not already hold: those are the ones this write gave.
export interface SentCard {
  url: string;
  type: string | undefined;
  attributes: Record<string, unknown>;
}

// Collects the cards a write changes while it is being committed. The stored
// document is handed over before the write replaces or removes it, because
// that is the last moment it can be read.
export class WriteCapture {
  #cards: WrittenCard[] = [];
  #sent = new Map<string, SentCard>();

  // The card document a write carries, before it is serialized for its
  // file. A computed field has no place in the file, so this is the only
  // moment a value sent for a derived field can be seen.
  sent(args: { url: string; data: unknown }): void {
    let data = args.data as
      | { attributes?: unknown; meta?: { adoptsFrom?: unknown } }
      | undefined;
    let attributes = plainObject(data?.attributes);
    if (Object.keys(attributes).length === 0) {
      return;
    }
    this.#sent.set(args.url, {
      url: args.url,
      type: resolveRuleType(data?.meta?.adoptsFrom, args.url),
      attributes: { ...attributes },
    });
  }

  // The cards this write carried values for.
  sentCards(): SentCard[] {
    return [...this.#sent.values()];
  }

  wrote(args: {
    url: string;
    path: string;
    stored: string | undefined;
    next: string;
    contentHash: string;
  }): void {
    let next = cardData(args.next);
    if (!next) {
      return;
    }
    let stored = cardData(args.stored);
    // A value the stored file held already was merged in from it, not sent.
    let sent = this.#sent.get(args.url);
    if (sent && stored) {
      let held = plainObject(stored.attributes);
      for (let name of Object.keys(sent.attributes)) {
        if (name in held && isEqual(held[name], sent.attributes[name])) {
          delete sent.attributes[name];
        }
      }
    }
    let changed = changedFields(stored, next);
    if (changed.attributes.length + changed.relationships.length === 0) {
      return;
    }
    this.#cards.push({
      url: args.url,
      path: args.path,
      kind: stored ? 'update' : 'create',
      type: resolveRuleType(next.meta?.adoptsFrom, args.url),
      changed,
      fields: fieldsOf(next),
      ...(stored ? { before: fieldsOf(stored) } : {}),
      contentHash: args.contentHash,
    });
  }

  removed(args: {
    url: string;
    path: string;
    stored: string | undefined;
  }): void {
    let stored = cardData(args.stored);
    if (!stored) {
      return;
    }
    this.#cards.push({
      url: args.url,
      path: args.path,
      kind: 'delete',
      type: resolveRuleType(stored.meta?.adoptsFrom, args.url),
      changed: changedFields(stored, undefined),
      fields: {},
      before: fieldsOf(stored),
    });
  }

  // The cards captured, with the modification time each file was left with.
  cards(results: { path: string; lastModified: number }[]): WrittenCard[] {
    let modified = new Map(results.map((r) => [r.path, r.lastModified]));
    return this.#cards.map((card) => ({
      ...card,
      ...(modified.has(card.path)
        ? { lastModified: modified.get(card.path) }
        : {}),
    }));
  }
}

// What happened to one written card, for the steps that match it against the
// rules that read its type.
export interface CardWriteOutcome {
  url: string;
  kind: WrittenCard['kind'];
  type: string | undefined;
  changedPaths: string[];
  // The changed fields as the index row held them before this write's patch.
  // Empty when the card had no row.
  oldValues: Record<string, unknown>;
  // The changed fields this could give a search-doc form, in that form.
  newValues: Record<string, unknown>;
  // The changed fields that were not patched, which the pass fills.
  leftOut: { field: string; reason: string }[];
  // What the patch did to the card's row:
  //  - patched: the row now holds `newValues`;
  //  - unchanged: it held them already, or there was nothing to patch;
  //  - superseded: a later write to the card is durable, so this one's values
  //    were not written;
  //  - missing: the card has no row yet and its first index pass builds it;
  //  - errored: the row records a failed index pass and was left alone.
  row: PatchRowsResult['rows'][number]['outcome'];
}

export interface WriteOutcome {
  // The generation the patch committed under, or the realm's current one when
  // it changed no row.
  generation: number;
  committed: boolean;
  cards: CardWriteOutcome[];
}

// What the refresher knows of the request behind a write, for the event that
// announces the write's own cards.
export interface WriteContext {
  // The id the writer's client gave its request. A tab that recognizes it
  // keeps what it holds of the cards it sent and does not reload them over
  // what is being typed.
  clientRequestId: string | null;
  // Which cards the client supplied the content of, as the write named them.
  clientAuthored?: string[];
  // False for a writer that asked for no realm events.
  realmEvents: boolean;
  // Given when the writer may ask for the events of its write before its
  // realm events reach it: the name it asks under, which is its request id.
  // The events the write's patch and its at-once refreshes send are then
  // kept for it, for a while. See `DerivedFields.writeEvents`.
  followUp?: string;
}

// The events one write caused, kept for its writer: the write's own patch,
// and what the refreshes that took its changes announced.
interface WriteRecord {
  events: unknown[];
  // The write's handling: its patch and its at-once refreshes.
  done?: Promise<unknown>;
  // Announcements begun for the write and not yet sent.
  sending: Set<Promise<unknown>>;
}

// The response header of a write that keeps its events for its writer: the
// URL to ask for them at.
export const WRITE_EVENTS_HEADER = 'X-Boxel-Derived-Write';

// How long the events of a write are kept for its writer to ask for.
const WRITE_EVENTS_KEPT_MS = 30_000;

// Index rows one commit changed, to be announced to the realm's subscribers.
export interface Announcement {
  // The cards' file URLs.
  urls: string[];
  generation: number;
  // The types of every row named, as the rows list them.
  types: string[];
  // Those of `urls` whose rows the commit removed.
  removed?: string[];
  // Given for a write's own cards. Absent for cards whose fields a rule
  // filled: nobody sent those, so every tab holding one reloads it.
  write?: WriteContext;
  // Given when no index row moved and only the state of derived fields did:
  // each named card's field states, by the card's file URL. A tab takes them
  // as the fields' `derived` annotations and does not read the card.
  states?: Record<string, DerivedFieldStates>;
}

// What the refresher needs of the realm it runs in.
export interface DerivedFieldsHost {
  realmURL: string;
  lookupDefinition(ref: {
    module: string;
    name: string;
  }): Promise<Definition | undefined>;
  // A type's definition with its adoption chain: the type and every type
  // above it, as an index row's `types` lists them. With this, a new card's
  // row is built at the write. Without it, the card waits for its pass.
  lookupDefinitionEntry?(ref: {
    module: string;
    name: string;
  }): Promise<{ definition: Definition; types: string[] } | undefined>;
  patchRows(
    patches: RowPatch[],
    opts?: PatchRowsOptions,
  ): Promise<PatchRowsResult>;
  // Runs a statement on the realm's database, outside any transaction.
  // Undefined where the database has no table for filled values.
  run: Run | undefined;
  // Tells this replica and the others that index rows moved.
  broadcast(): Promise<void>;
  // Asks for these owners' HTML to be rendered again, after the commit at
  // `generation` gave their rows new values.
  renderAgain?(ownerUrls: string[], generation: number): Promise<void>;
  // Asks for these owners to be indexed again: a computed of theirs that
  // only a render gives a value may read a derived field whose kept value
  // just changed. The pass renders their HTML too. Not waited for, and a
  // card asked for many times while a pass is running is indexed once more.
  indexAgain?(ownerUrls: string[]): void;
  // Tells the realm's subscribers which cards' index rows a commit changed,
  // with the event an index pass sends, so an open browser reloads them.
  // Answers the event it sent, if it sent one, so the event can be handed to
  // the writer too.
  announce(change: Announcement): unknown;
  logError(message: string, error: unknown): void;
  // The realm's lowered rules, by id. Without this, or with no rules, a
  // write patches its rows and nothing is refreshed.
  rules?(): Promise<Map<string, DerivedFieldRule> | undefined>;
  // The same rules with the ones refused and whether the look was whole.
  // Without it, the values of a field that is no longer derived stay in its
  // watches.
  loweredRules?(): Promise<LoweredRealmRules | undefined>;
  // Writes these values into their cards' files as ordinary stored fields,
  // in one write. A card whose file is gone is left out.
  keepAsStored?(
    values: { ownerUrl: string; field: string; value: unknown }[],
  ): Promise<void>;
  // The realm's own search over its index, which a refresh reads through.
  search?(
    query: Query,
    definitions?: LevelDefinitions,
  ): Promise<{ cards: CardResource[]; total: number }>;
  // Resolves when the index passes now queued or running have landed.
  // Undefined when there are none.
  indexing?(): Promise<void> | undefined;
  // Waits, for a bounded time, until no index job of the realm is queued or
  // running in any process, and answers whether that came true. Unlike
  // `indexing`, this sees a pass an earlier process queued before it
  // stopped.
  indexJobsSettled?(): Promise<boolean>;
}

// How many bounded waits for the realm's index jobs a starting refresher makes
// before it stops waiting for them.
const RECOVERY_WAITS = 20;

// How long an owner whose derived values were stored waits for what follows:
// the render of its HTML, or its index pass. Every value stored for the
// owner in that time is followed by the one render.
export const FOLLOW_UP_WINDOW_MS = 2000;

// A change whose effect the index does not show yet, held until the card's
// index pass has landed.
interface Parked {
  url: string;
  kind: 'create' | 'update' | 'delete';
  types: string[];
  changed: string[];
  old?: Doc;
  // Given for a change held only for these fields, which the row patch
  // could not write. The rules that read none of them were matched at the
  // write.
  landed?: string[];
}

export class DerivedFields {
  #host: DerivedFieldsHost;
  #settling = new Set<Promise<WriteOutcome | undefined>>();
  // Changes waiting for their cards' index passes.
  #awaitingIndex = new Set<Promise<void>>();
  #refresher: Refresher | undefined;
  #stopped = false;
  #recovering = false;
  // Called with each write's outcome, once its rows are patched and the
  // fields that refresh at once are current.
  observer: ((outcome: WriteOutcome) => void) | undefined;
  // Runs a rule's transform in place of what the process runs them with. With
  // neither, a rule with a transform fails its refresh and keeps the value it
  // had.
  transforms: RuleTransformRunner | undefined;
  // How long a read that asks for current fields waits for their refresh.
  freshReadBudgetMs = FRESH_READ_BUDGET_MS;
  // How long the owners whose derived values were stored are gathered before
  // their renders are asked for.
  followUpWindowMs = FOLLOW_UP_WINDOW_MS;
  // The owners waiting for that, each with whether it needs an index pass
  // and the generation of the last commit that gave it a value.
  #followUps = new Map<string, { index: boolean; generation: number }>();
  #followUpTimer: ReturnType<typeof setTimeout> | undefined;
  #followingUp = new Set<Promise<void>>();
  // For each card a write is handling whose own index pass has not landed,
  // that pass: it resolves with the generation the pass committed at, when
  // the caller knows it. The pass's render of the card's HTML is handed the
  // values stored before that commit (see `sourceForRender` in
  // index-writer.ts), so it needs no render of its own for them.
  #passes = new Map<string, Promise<number | undefined | void>>();
  // The events of recent writes whose writers may ask for them, by the
  // request id they ask under.
  #writeRecords = new Map<string, WriteRecord>();
  // The live queries whose pages each value commit stored, for the event
  // that announces the commit.
  #standInsStored = new WeakMap<PatchRowsResult, string[]>();

  constructor(host: DerivedFieldsHost) {
    this.#host = host;
  }

  // What refreshes filled values, or undefined where the realm cannot: no
  // table for the values, or no search to read through.
  get refresher(): Refresher | undefined {
    let { run, rules, search } = this.#host;
    if (!run || !rules || !search) {
      return undefined;
    }
    return (this.#refresher ??= new Refresher({
      realmURL: this.#host.realmURL,
      run,
      rules: async () => this.#withLiveQueries(await rules.call(this.#host)),
      search: (query, definitions) =>
        search.call(this.#host, query, definitions),
      storeFilled: (values, opts) => this.storeFilled(values, opts),
      announceStored: (results) =>
        this.#announce(
          oneCommit(results),
          undefined,
          results.flatMap((result) => this.#standInsStored.get(result) ?? []),
        ),
      transforms: () => this.transforms ?? ruleTransforms()?.run,
      announceDue: (ownerUrls) => this.#announceDue(run, ownerUrls),
      retire: (ruleIds) => this.#retire(run, ruleIds),
      logError: (message, error) => this.#host.logError(message, error),
    }));
  }

  // A field that is no longer derived stops being filled and keeps the last
  // value it was filled with, as an ordinary stored value: the value is
  // written into its card's file, and then its watch is forgotten, so the
  // index pass of that write, and every pass after it, reads the value from
  // the file. A rule that is only refused is not gone (its last good version
  // goes on running, or its values stay as they are), and nothing is handed
  // over while a type could not be looked up, since its rules are not known.
  // A crash between the write and the forgetting leaves the watches, and the
  // next reconcile writes the same values again.
  async #retire(run: Run, ruleIds: string[]): Promise<void> {
    let { loweredRules, keepAsStored, realmURL } = this.#host;
    if (!loweredRules || !keepAsStored) {
      return;
    }
    let lowered = await loweredRules.call(this.#host);
    if (!lowered || lowered.degraded) {
      return;
    }
    let keep = new Set([
      ...ruleIds,
      ...lowered.rules.keys(),
      ...lowered.refused.map((refusal) => refusal.id),
    ]);
    let gone = await watchesOfOtherRules(run, realmURL, [...keep]);
    if (gone.length === 0) {
      return;
    }
    await keepAsStored.call(
      this.#host,
      gone
        .filter((watch) => watch.computed)
        .map(({ ownerUrl, field, value }) => ({ ownerUrl, field, value })),
    );
    await removeRuleWatches(run, realmURL, [
      ...new Set(gone.map((watch) => watch.ruleId)),
    ]);
  }

  // The realm's rules with the rule of each live query its tabs hold. A
  // realm with derived fields off has no rules, and holds no live query. The held
  // shapes are read from the database at each look, so a query another
  // process holds is matched against the writes this one handles.
  #liveQueryRules:
    | {
        base: Map<string, DerivedFieldRule>;
        signature: string;
        merged: Map<string, DerivedFieldRule>;
      }
    | undefined;
  async #withLiveQueries(
    base: Map<string, DerivedFieldRule> | undefined,
  ): Promise<Map<string, DerivedFieldRule> | undefined> {
    let run = this.#host.run;
    if (!base || !run) {
      return base;
    }
    let shapes = await heldShapes(run, this.#host.realmURL);
    if (shapes.length === 0) {
      return base;
    }
    let signature = shapes.map((shape) => shape.hash).join('\n');
    let cached = this.#liveQueryRules;
    if (cached && cached.base === base && cached.signature === signature) {
      return cached.merged;
    }
    let merged = new Map(base);
    for (let held of shapes) {
      let rule = await this.#lowerShape(held);
      if (!isLiveQueryRefusal(rule)) {
        merged.set(rule.id, rule);
      }
    }
    this.#liveQueryRules = { base, signature, merged };
    return merged;
  }

  async #lowerShape(
    held: HeldShape,
  ): Promise<ReturnType<typeof lowerLiveQuery>> {
    let type = held.shape.query.type;
    let definition =
      type === undefined
        ? undefined
        : await this.#host
            .lookupDefinition(ruleTypeRef(type))
            .catch(() => undefined);
    if (!definition) {
      return {
        refused: 'unknown-type',
        message: 'the queried type could not be found',
      };
    }
    return lowerLiveQuery(
      this.#host.realmURL,
      held.hash,
      held.shape,
      definition,
    );
  }

  // How long a holder's lease on a live query runs.
  liveQueryLeaseMs = LIVE_QUERY_LEASE_MS;
  #leaseSweep: ReturnType<typeof setInterval> | undefined;

  // Holds a live query for a tab: puts it in its canonical form, lowers its
  // shape to a rule, gives the holder a lease, and gives its stand-in record
  // a watch, due, unless it has one. Answers the hash the tab holds it
  // under, or why it is refused, in which case the tab searches as it does
  // without derived fields. Without a holder no lease is taken, and the record
  // stays until it is released some other way.
  async holdQuery(
    query: Query,
    holder?: string,
  ): Promise<
    { hash: string; ruleId: string; leaseMs: number } | LiveQueryRefusal
  > {
    let run = this.#host.run;
    let refresher = this.refresher;
    if (!run || !refresher || !(await this.#host.rules?.())) {
      return {
        refused: 'unavailable',
        message: 'this realm does not refresh derived values',
      };
    }
    let form = heldForm(query, this.#host.realmURL);
    if ('refused' in form) {
      return form;
    }
    let rule = await this.#lowerShape({
      hash: form.shapeHash,
      shape: form.shape,
    });
    if (isLiveQueryRefusal(rule)) {
      return 'refused' in rule
        ? rule
        : { refused: rule.code, message: rule.message };
    }
    let url = standInUrl(this.#host.realmURL, form.hash);
    // The lease first: a sweep that runs meanwhile then finds the record
    // held, or removes it before it is made again below.
    if (holder !== undefined) {
      await renewHolder(run, url, holder, this.liveQueryLeaseMs);
      this.#sweepLeases();
    }
    if (!(await recordLiveQuery(run, this.#host.realmURL, form))) {
      return {
        refused: 'hash-collision',
        message: 'another query is held under the same hash',
      };
    }
    if (
      (await addOwners(run, this.#host.realmURL, rule, [
        { url, key: ownerKey(rule, form.values) },
      ])) > 0
    ) {
      await refresher.due([rule.id]);
    }
    return { hash: form.hash, ruleId: rule.id, leaseMs: this.liveQueryLeaseMs };
  }

  // Renews a holder's lease on a query it registered, by its hash. A query
  // whose record has gone, because every lease on it lapsed, is not held,
  // and the holder registers it again.
  async renewQuery(
    hash: string,
    holder: string,
  ): Promise<{ hash: string; leaseMs: number } | LiveQueryRefusal> {
    let run = this.#host.run;
    let url = standInUrl(this.#host.realmURL, hash);
    if (!run || !(await isRecorded(run, url))) {
      return {
        refused: 'not-held',
        message: 'no holder holds this query any more; register it again',
      };
    }
    await renewHolder(run, url, holder, this.liveQueryLeaseMs);
    this.#sweepLeases();
    return { hash, leaseMs: this.liveQueryLeaseMs };
  }

  // Forgets the live queries whose every lease has lapsed, with their
  // watches. Run on a timer while this process holds any.
  async releaseLapsed(): Promise<string[]> {
    let run = this.#host.run;
    return run ? await removeLapsedStandIns(run, this.#host.realmURL) : [];
  }

  // Keeps a timer that releases lapsed queries, at half a lease, from the
  // first lease this process gives until it stops.
  #sweepLeases(): void {
    if (this.#leaseSweep || this.#stopped) {
      return;
    }
    this.#leaseSweep = setInterval(
      () => {
        this.releaseLapsed().catch((error: unknown) =>
          this.#host.logError(
            `Derived fields could not release the lapsed live queries of ${this.#host.realmURL}`,
            error,
          ),
        );
      },
      Math.max(1000, this.liveQueryLeaseMs / 2),
    );
    this.#leaseSweep.unref?.();
  }

  // The page a held query's watch keeps, or undefined when no tab holds it
  // or its first refresh has not run.
  async storedPage(hash: string): Promise<StoredPage | undefined> {
    return (await this.keptPage(hash))?.page;
  }

  // The state of a held query's page, as a derived field's annotation
  // states its own: whether it is due, its lag, its last error.
  async queryState(hash: string): Promise<DerivedFieldState | undefined> {
    let url = standInUrl(this.#host.realmURL, hash);
    return (await this.fieldStatesOf([url])).get(url)?.[PAGE_FIELD];
  }

  // Refreshes a held query's page now if it is due, whatever its lag, and
  // returns once it is not.
  async settleQuery(hash: string): Promise<void> {
    await this.refresher?.readFresh(standInUrl(this.#host.realmURL, hash), [
      PAGE_FIELD,
    ]);
  }

  // The same, with the realm generation the page was read at, which a
  // holder orders pages by.
  async keptPage(
    hash: string,
  ): Promise<{ page: StoredPage; generation: number } | undefined> {
    let run = this.#host.run;
    return run
      ? await keptPage(run, standInUrl(this.#host.realmURL, hash))
      : undefined;
  }

  // Gives every indexed owner its watches and runs what is due at once. A
  // write does this on its own the first time; this is for a realm that
  // wants its fields filled before anything is written.
  async reconcile(): Promise<void> {
    await this.refresher?.reconcile();
  }

  // Stops this refresher for good: its timers, and whatever it was holding
  // for an index pass. For a realm that is going away. Nothing it held is
  // lost, because none of it lives only here: the next refresher for the realm
  // finds what is due in the watch rows and what moved in the index.
  stop(): void {
    this.#stopped = true;
    clearInterval(this.#leaseSweep);
    this.#leaseSweep = undefined;
    this.#refresher?.stop();
    if (this.#followUpTimer) {
      clearTimeout(this.#followUpTimer);
      this.#followUpTimer = undefined;
    }
    this.#followUps.clear();
  }

  // Notes owners whose derived values a commit at `generation` stored. What
  // follows for each is one render: of its HTML alone, or an index pass when
  // `index` says a computed of its type needs one. It is asked for when the
  // window that the first owner opened closes, for every owner noted by
  // then. So an owner whose fields are stored one after another, as the
  // levels of a drain or the drains of a burst store them, is rendered once
  // for all of them, and a bulk load is one request for renders, not one a
  // commit.
  #followUp(ownerUrls: string[], index: boolean, generation: number): void {
    if (ownerUrls.length === 0 || this.#stopped) {
      return;
    }
    for (let url of ownerUrls) {
      let held = this.#followUps.get(url);
      this.#followUps.set(url, {
        index: index || (held?.index ?? false),
        generation: Math.max(generation, held?.generation ?? 0),
      });
    }
    if (!this.#followUpTimer) {
      this.#followUpTimer = setTimeout(
        () => void this.#followUpNow(),
        this.followUpWindowMs,
      );
      this.#followUpTimer.unref?.();
    }
  }

  // Notes owners whose HTML is behind the values a commit at `generation`
  // stored. An owner a write is handling, whose own pass has not landed, is
  // left to that pass's render when the pass commits after this commit: that
  // render reads the values as they are then. Only when the pass turns out
  // to have committed first, or its generation is not known, is the owner
  // noted as any other is.
  #htmlFollowUp(ownerUrls: string[], generation: number): void {
    let now: string[] = [];
    for (let url of ownerUrls) {
      let pass = this.#passes.get(url);
      if (!pass) {
        now.push(url);
        continue;
      }
      let decided = pass.then(
        (committed) => {
          if (typeof committed !== 'number' || committed < generation) {
            this.#followUp([url], false, generation);
          }
        },
        () => this.#followUp([url], false, generation),
      );
      this.#awaitingIndex.add(decided);
      void decided.finally(() => this.#awaitingIndex.delete(decided));
    }
    this.#followUp(now, false, generation);
  }

  // Asks now for the renders of every owner noted. Never rejects.
  #followUpNow(): Promise<void> {
    if (this.#followUpTimer) {
      clearTimeout(this.#followUpTimer);
      this.#followUpTimer = undefined;
    }
    let owners = [...this.#followUps];
    this.#followUps.clear();
    if (owners.length === 0 || this.#stopped) {
      return Promise.resolve();
    }
    // An index pass renders the HTML as well. Where one cannot be asked
    // for, the owner's HTML is rendered as every other owner's is.
    let again = this.#host.indexAgain
      ? owners.filter(([, owner]) => owner.index).map(([url]) => url)
      : [];
    let passed = new Set(again);
    let html = owners.filter(([url]) => !passed.has(url));
    let run = (async () => {
      if (again.length > 0) {
        this.#host.indexAgain!(again);
      }
      // A render that cannot be asked for is not a failed refresh: the
      // sweep for stale HTML finds the owner later.
      await this.#host.renderAgain?.(
        html.map(([url]) => url),
        Math.max(0, ...html.map(([, owner]) => owner.generation)),
      );
    })().catch((error: unknown) =>
      this.#host.logError('asking for owners to be rendered again', error),
    );
    this.#followingUp.add(run);
    void run.finally(() => this.#followingUp.delete(run));
    return run;
  }

  // What a refresher does once, when it is first used: picks up what an
  // earlier one for this realm left unfinished when its process stopped.
  // Fields that were due are still marked, and the reconcile that the first
  // use runs gives them their timers or runs them. A change that was being
  // held for an index pass left no mark, so once the index jobs that were
  // queued then have landed the watch rows are reconciled again, which marks
  // every field computed before the index last moved for the type its rule
  // queries. Held like a change waiting for a pass: `settled()` waits for it
  // only when no pass is still to land.
  #recover(): void {
    let settledJobs = this.#host.indexJobsSettled;
    if (this.#recovering || !settledJobs || !this.refresher) {
      return;
    }
    this.#recovering = true;
    let done = (async () => {
      for (let n = 0; n < RECOVERY_WAITS && !this.#stopped; n++) {
        if (await settledJobs.call(this.#host)) {
          break;
        }
      }
      if (!this.#stopped) {
        await this.refresher?.landed();
      }
    })().catch((error: unknown) =>
      this.#host.logError(
        `Derived fields could not pick up what was left unfinished in ${this.#host.realmURL}`,
        error,
      ),
    );
    this.#awaitingIndex.add(done);
    void done.finally(() => this.#awaitingIndex.delete(done));
  }

  // Takes up an index pass that no write handed over, or the realm's start.
  // `settled()` waits for it. Never rejects.
  indexLanded(scope?: LandedScope): Promise<void> {
    this.#recover();
    let run: Promise<undefined> = (
      this.refresher?.landed(scope) ?? Promise.resolve()
    ).then(
      () => undefined,
      (error: unknown) => {
        this.#host.logError(
          `Derived fields could not reconcile ${this.#host.realmURL} after an index pass`,
          error,
        );
        return undefined;
      },
    );
    this.#settling.add(run);
    void run.finally(() => this.#settling.delete(run));
    return run.then(() => undefined);
  }

  // Brings an owner's fields up to date now, whatever their lag, with
  // everything they read brought up first. Returns the owner's filled values.
  async readFresh(
    ownerUrl: string,
    fields?: string[],
  ): Promise<Record<string, unknown>> {
    return (await this.refresher?.readFresh(ownerUrl, fields)) ?? {};
  }

  // For a read that asks for an owner's fields to be current: waits for the
  // writes already in hand, refreshes the fields and waits, up to the budget. Answers whether the read is behind, which
  // it is when the refresh was still running at the budget or failed.
  // `refreshed` is how many fields a refresh was run for, the card's own and
  // those beneath them, when the refresh finished within the budget.
  async freshRead(
    ownerUrl: string,
  ): Promise<{ behind: boolean; refreshed?: number }> {
    let refresher = this.refresher;
    if (!refresher) {
      return { behind: false, refreshed: 0 };
    }
    let refreshed: number | undefined;
    let { behind } = await refreshedWithin(
      async () => {
        // A write this realm has answered may not have reached the refresher
        // yet: its rows are still being patched, or its change waits for its
        // index pass. A refresh begun now would read the index without it.
        // So the read first waits for what is in hand as it arrives, within
        // the same budget, and nothing that arrives after.
        await Promise.allSettled([...this.#settling, ...this.#awaitingIndex]);
        refreshed = (await refresher.readFreshCounted(ownerUrl)).refreshed;
      },
      this.freshReadBudgetMs,
      (message, error) =>
        this.#host.logError(
          `${message} (${ownerUrl} in ${this.#host.realmURL})`,
          error,
        ),
    );
    return { behind, ...(behind ? {} : { refreshed }) };
  }

  // Each rule field of one card: whether it is due, when it last ran and why
  // its last run failed. Undefined for a card with no index row and nothing
  // kept.
  async cardStatus(ownerUrl: string): Promise<CardFieldStatus[] | undefined> {
    let { run, realmURL } = this.#host;
    let rules = await this.#rules();
    if (!run) {
      return undefined;
    }
    let [kept, rows] = await Promise.all([
      ownerStatus(run, realmURL, ownerUrl),
      indexedCards(run, realmURL, [ownerUrl]),
    ]);
    let row = rows.get(ownerUrl);
    if (!row && kept.length === 0) {
      return undefined;
    }
    return cardFieldStatus(rules?.values() ?? [], row?.types ?? [], kept);
  }

  // How each rule field of one card stands, for the card's own read: one
  // query of its watch rows. Undefined when the realm has no rules to refresh
  // or the card has no watch, and then nothing is added to the read.
  async fieldStates(ownerUrl: string): Promise<DerivedFieldStates | undefined> {
    let { run, realmURL } = this.#host;
    let rules = await this.#rules();
    if (!run || !rules) {
      return undefined;
    }
    return fieldStates(
      rules.values(),
      await ownerStatus(run, realmURL, ownerUrl),
    );
  }

  // The same for a page of cards, in one query: the states of each card that
  // has a watch, by the card's file URL. Empty when the realm has no rules.
  async fieldStatesOf(
    ownerUrls: string[],
  ): Promise<Map<string, DerivedFieldStates>> {
    let { run, realmURL } = this.#host;
    let found = new Map<string, DerivedFieldStates>();
    let rules = await this.#rules();
    if (!run || !rules || rules.size === 0 || ownerUrls.length === 0) {
      return found;
    }
    for (let [ownerUrl, kept] of await ownersStatus(run, realmURL, ownerUrls)) {
      let states = fieldStates(rules.values(), kept);
      if (states) {
        found.set(ownerUrl, states);
      }
    }
    return found;
  }

  // Announces the rows of a commit that were changed, as one event.
  // `standIns` are the live queries whose pages the commit stored. They move
  // no index row, so the event names them beside the rows it does name.
  #announce(
    result: PatchRowsResult,
    write?: WriteContext,
    standIns: string[] = [],
  ): void {
    if (
      (!result.committed && standIns.length === 0) ||
      write?.realmEvents === false
    ) {
      return;
    }
    // A row built for a new card and a row marked deleted are changes too:
    // a search over the card's type gains or loses a member with this
    // commit, so a tab's live search over it runs again now and does not
    // wait for the card's index pass.
    let changed = result.rows.filter(
      (row) =>
        row.outcome === 'patched' ||
        row.outcome === 'created' ||
        row.outcome === 'removed',
    );
    if (changed.length === 0 && standIns.length === 0) {
      return;
    }
    // The writes this commit belongs to: the write itself, for its patch,
    // or the writes whose changes the refresh now running took.
    let records = write?.followUp
      ? [this.#writeRecords.get(write.followUp)].filter(
          (record): record is WriteRecord => record !== undefined,
        )
      : this.#recordsNow();
    try {
      let sent = this.#host.announce({
        urls: [...changed.map((row) => row.url), ...new Set(standIns)],
        generation: result.generation,
        types: [...new Set(changed.flatMap((row) => row.types))],
        ...(changed.some((row) => row.outcome === 'removed')
          ? {
              removed: changed
                .filter((row) => row.outcome === 'removed')
                .map((row) => row.url),
            }
          : {}),
        ...(write ? { write } : {}),
      });
      if (sent !== undefined) {
        records.forEach((record) => record.events.push(sent));
      }
    } catch (error) {
      this.#host.logError(
        `Derived fields could not announce the index rows it changed in ${this.#host.realmURL}`,
        error,
      );
    }
  }

  // Names owners whose fields have just become due and wait: for a period,
  // for a read, or for the rule above them, or whose fields have just stopped
  // being behind. No index row moved, so no commit announces them, and a
  // browser holding one would go on showing it as it was until the refresh
  // lands. The event carries each owner's field states as they now stand, so
  // a tab changes the fields' annotations and reads nothing: the card it
  // holds is still the card the index has, and the read that brings the new
  // values is caused by the event the values commit sends. An owner with no
  // states (its watches are gone) is named without any, and a tab reads it
  // again. It names no types: nothing a search matches on has changed.
  //
  // These are sent one after another, each reading the states when its turn
  // comes. Two read side by side could be sent in the other order, and a tab
  // would keep the older states: an owner announced as due by a refresh that
  // was still matching, after the read that brought it up to date said it
  // was not.
  #announcing: Promise<void> = Promise.resolve();
  #announceDue(run: Run, ownerUrls: string[]): Promise<void> {
    let records = this.#recordsNow();
    let turn = this.#announcing.then(async () => {
      let [generation, states] = await Promise.all([
        currentGeneration(run, this.#host.realmURL),
        this.fieldStatesOf(ownerUrls),
      ]);
      let sent = this.#host.announce({
        urls: ownerUrls,
        generation,
        types: [],
        ...(states.size > 0 ? { states: Object.fromEntries(states) } : {}),
      });
      if (sent !== undefined) {
        records.forEach((record) => record.events.push(sent));
      }
    });
    this.#announcing = turn.catch(() => undefined);
    for (let record of records) {
      record.sending.add(turn);
      let done = () => record.sending.delete(turn);
      turn.then(done, done);
    }
    return turn;
  }

  // The writes whose changes the refresh now running took.
  #recordsNow(): WriteRecord[] {
    return (this.#refresher?.stepTags ?? []) as WriteRecord[];
  }

  // Whether a write of these cards could move a derived field: a card of a
  // type some rule reads or owns, created or deleted, or with a changed field
  // some rule reads. Errs toward yes. A writer is told to ask for its write's
  // events only when this says yes, so a save that concerns no rule costs
  // nothing more.
  async mayMove(cards: WrittenCard[]): Promise<boolean> {
    let rules = await this.#rules();
    if (!rules || cards.length === 0) {
      return false;
    }
    let typesRead = new Set(
      [...rules.values()].flatMap((rule) => [
        rule.ownerType,
        ...(rule.queriedType ? [rule.queriedType] : []),
      ]),
    );
    let read = new Set(fieldsRulesRead(rules.values()));
    for (let card of cards) {
      if (card.type === undefined) {
        return true;
      }
      let types: string[];
      try {
        types = (
          await this.#host.lookupDefinitionEntry?.(ruleTypeRef(card.type))
        )?.types ?? [card.type];
      } catch {
        return true;
      }
      if (!types.some((type) => typesRead.has(type))) {
        continue;
      }
      if (
        card.kind !== 'update' ||
        [...card.changed.attributes, ...card.changed.relationships].some(
          (path) => read.has(path.split('.')[0]),
        )
      ) {
        return true;
      }
    }
    return false;
  }

  // Whether a write under this request id keeps its events for its writer.
  keepsWriteEvents(requestId: string): boolean {
    return this.#writeRecords.has(requestId);
  }

  // The events a write caused, for its writer, once the write's patch and
  // its at-once refreshes are done or `budgetMs` has passed: the write's own
  // index event and those of the refreshes that took its changes. Undefined
  // for a request id no write here kept events for. A change held for the
  // card's index pass is not waited for: its events reach the writer as they
  // reach everyone.
  async writeEvents(
    requestId: string,
    budgetMs = 2000,
  ): Promise<unknown[] | undefined> {
    let record = this.#writeRecords.get(requestId);
    if (!record) {
      return undefined;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let budget = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, budgetMs);
    });
    let handled = (async () => {
      await Promise.allSettled([record.done]);
      while (record.sending.size > 0) {
        await Promise.allSettled([...record.sending]);
      }
    })();
    try {
      await Promise.race([handled, budget]);
    } finally {
      clearTimeout(timer);
    }
    this.#writeRecords.delete(requestId);
    return [...record.events];
  }

  // How many fields are watched, how many are due, how many last failed, and
  // for each rule how long its longest-waiting field has been due. A field due
  // that only a fresh read refreshes is counted as behind, not pending.
  async status(): Promise<DerivedFieldsStatus> {
    let refresher = this.refresher;
    let rules = refresher ? await this.#rules() : undefined;
    return (
      (await refresher?.status(rules)) ?? {
        watches: 0,
        pending: 0,
        errored: 0,
        behind: 0,
        rules: {},
      }
    );
  }

  // The realm's rules that read cards, or undefined when there are none.
  async #rules(): Promise<Map<string, DerivedFieldRule> | undefined> {
    if (!this.refresher) {
      return undefined;
    }
    try {
      let rules = await this.#withLiveQueries(await this.#host.rules!());
      // With the lag each rule with no key runs at now, which is what a
      // field's state reports.
      return rules && rules.size > 0
        ? this.refresher!.heldLags(rules)
        : undefined;
    } catch (error) {
      this.#host.logError(
        `Derived fields could not read the rules of ${this.#host.realmURL}`,
        error,
      );
      return undefined;
    }
  }

  // Takes up the values a write sent for derived fields, once `after` (the
  // write's own patch) is done. `settled()` waits for it. Never rejects.
  overrides(sent: SentCard[], after?: Promise<unknown>): Promise<void> {
    let run: Promise<undefined> = Promise.resolve(after)
      .then(
        () => undefined,
        () => undefined,
      )
      .then(() => this.#override(sent))
      .then(
        () => undefined,
        (error: unknown) => {
          this.#host.logError(
            `Derived fields could not take up the derived fields written to ${sent.map((c) => c.url).join(', ')} in ${this.#host.realmURL}`,
            error,
          );
          return undefined;
        },
      );
    this.#settling.add(run);
    void run.finally(() => this.#settling.delete(run));
    return run.then(() => undefined);
  }

  // One rule for a value written to a field the server fills. A value that
  // differs from the one held is kept as the field's value, and the field is
  // marked as written over and is not filled. The value held, or none,
  // changes nothing. An empty value takes the mark off, and the field is due.
  //
  // The comparison is with what the server holds when the save lands, so a
  // person, an agent and a script are treated alike.
  async #override(sent: SentCard[]): Promise<void> {
    let rules = await this.#rules();
    let run = this.#host.run;
    if (!rules || !run || this.#stopped) {
      return;
    }
    let written: { url: string; rule: DerivedFieldRule; value: unknown }[] = [];
    // Nearly every save carries none, and is done here.
    let filled = new Set([...rules.values()].map((rule) => rule.field));
    for (let card of sent) {
      if (
        card.type === undefined ||
        !Object.keys(card.attributes).some((name) => filled.has(name))
      ) {
        continue;
      }
      let ref = ruleTypeRef(card.type);
      let entry = await (
        this.#host.lookupDefinitionEntry
          ? this.#host.lookupDefinitionEntry(ref)
          : this.#host
              .lookupDefinition(ref)
              .then((definition) =>
                definition ? { definition, types: [card.type!] } : undefined,
              )
      ).catch(() => undefined);
      let types = entry?.types ?? [card.type];
      for (let rule of rules.values()) {
        if (
          !types.includes(rule.ownerType) ||
          !Object.prototype.hasOwnProperty.call(card.attributes, rule.field)
        ) {
          continue;
        }
        let value = card.attributes[rule.field] ?? null;
        // A plain field holds a value of its own kind and no other.
        let id = entry?.definition.fields[rule.field];
        let kind =
          id === undefined
            ? undefined
            : plainTypeOf(entry!.definition.fieldDefs[id]);
        if (value !== null && kind && typeof value !== kind) {
          this.#host.logError(
            `Derived fields left ${rule.field} of ${card.url} as it was`,
            `a save wrote a value that is not a ${kind}`,
          );
          continue;
        }
        written.push({ url: card.url, rule, value });
      }
    }
    if (written.length === 0) {
      return;
    }

    // What a written value does, against what is held for its field.
    let effect = (
      field:
        | { value: unknown; computed: boolean; overridden: boolean }
        | undefined,
      value: unknown,
    ): 'clear' | 'keep' | undefined =>
      value === null
        ? field?.overridden
          ? 'clear'
          : undefined
        : !field?.computed || !same(field.value as Doc, value as Doc)
          ? 'keep'
          : undefined;
    // Most often the value written is the one held, and no commit is opened.
    let any = false;
    for (let url of new Set(written.map((w) => w.url))) {
      let held = await heldFields(run, this.#host.realmURL, url);
      any ||= written.some(
        (w) => w.url === url && effect(held.get(w.rule.field), w.value),
      );
    }
    if (!any) {
      return;
    }

    let kept: (WrittenValue & { old: unknown })[] = [];
    let resumed: { url: string; rule: DerivedFieldRule }[] = [];
    let owners = new Map<string, { types: string[]; doc: Doc }>();
    let expressions = new Map<string, Record<string, unknown>>();
    let result = await this.#host.patchRows([], {
      prepare: async (run) => {
        kept = [];
        resumed = [];
        // One owner's rows after another's, in the order every statement
        // takes watch rows in (see `lockedInOrder` in watches.ts).
        let urls = [...new Set(written.map((w) => w.url))].sort();
        for (let url of urls) {
          let held = await heldFields(run, this.#host.realmURL, url);
          let cleared: string[] = [];
          for (let { rule, value } of written.filter((w) => w.url === url)) {
            let field = held.get(rule.field);
            let does = effect(field, value);
            if (does === 'clear') {
              cleared.push(rule.field);
            } else if (does === 'keep') {
              kept.push({
                ownerUrl: url,
                field: rule.field,
                ruleId: rule.id,
                fingerprint: rule.fingerprint,
                value,
                old: field?.value ?? null,
              });
            }
          }
          let done = new Set(
            await resumeFields(run, this.#host.realmURL, url, cleared),
          );
          resumed.push(
            ...written.filter((w) => w.url === url && done.has(w.rule.field)),
          );
        }
        if (tracing && kept.length > 0) {
          trace('override', {
            kept: kept.map(
              (k) =>
                `${k.ownerUrl.split('/').slice(-2).join('/')} ${k.field} ${JSON.stringify(k.value)} was ${JSON.stringify(k.old)}`,
            ),
          });
        }
        await overrideValues(run, this.#host.realmURL, kept);
        for (let [url, row] of await indexedCards(
          run,
          this.#host.realmURL,
          urls,
        )) {
          owners.set(url, { types: row.types, doc: row.doc });
        }
        expressions = await this.#expressionsOver(run, kept);
        let byOwner = new Map<string, Record<string, unknown>>();
        for (let value of kept) {
          let fields = byOwner.get(value.ownerUrl) ?? {};
          fields[value.field] = value.value;
          byOwner.set(value.ownerUrl, fields);
        }
        for (let [ownerUrl, evaluated] of expressions) {
          Object.assign(byOwner.get(ownerUrl)!, evaluated);
        }
        return [...byOwner].map(([url, fields]) => ({
          url,
          searchDoc: fields,
          attributes: fields,
          readBack: Object.keys(fields),
          visited: false as const,
        }));
      },
    });
    if (result.committed) {
      await this.#host.broadcast();
      this.#announce(result);
      await this.#host
        .renderAgain?.(
          result.rows
            .filter((row) => row.outcome === 'patched')
            .map((row) => row.url),
          result.generation,
        )
        .catch((error) =>
          this.#host.logError('asking for owners to be rendered again', error),
        );
    }
    // The rules that read a field written over follow it as they follow a
    // refresh of it.
    let facts: ChangeFact[] = [];
    for (let value of kept) {
      let owner = owners.get(value.ownerUrl);
      if (!owner) {
        continue;
      }
      let evaluated = expressions.get(value.ownerUrl) ?? {};
      facts.push({
        url: value.ownerUrl,
        types: owner.types,
        kind: 'refresh',
        changed: [value.field, ...Object.keys(evaluated)],
        old: { ...owner.doc, [value.field]: value.old },
        new: { ...owner.doc, ...evaluated, [value.field]: value.value },
      });
    }
    if (facts.length > 0) {
      await this.refresher!.changed(facts);
    }
    if (resumed.length > 0) {
      // No index row moved, so nothing else tells a tab the field is due.
      this.refresher!.noteAnnouncedDue(
        resumed.map((r) => ({ ownerUrl: r.url, field: r.rule.field })),
      );
      await this.#announceDue(run, [...new Set(resumed.map((r) => r.url))]);
      await this.refresher!.due([...new Set(resumed.map((r) => r.rule.id))]);
    }
  }

  // Starts `onWrite` without waiting for it, and keeps hold of it so
  // `settled()` can. Never rejects.
  start(
    cards: WrittenCard[],
    write?: WriteContext,
    indexed?: Promise<number | undefined | void>,
    patched?: (rowsRight: boolean) => void,
  ): Promise<WriteOutcome | undefined> {
    this.#recover();
    if (indexed) {
      let urls = cards
        .filter((card) => card.kind !== 'delete')
        .map((card) => card.url);
      for (let url of urls) {
        this.#passes.set(url, indexed);
      }
      let forget = () => {
        for (let url of urls) {
          if (this.#passes.get(url) === indexed) {
            this.#passes.delete(url);
          }
        }
      };
      indexed.then(forget, forget);
    }
    let record: WriteRecord | undefined;
    if (write?.followUp) {
      let id = write.followUp;
      record = { events: [], sending: new Set() };
      this.#writeRecords.set(id, record);
      let forget = setTimeout(() => {
        if (this.#writeRecords.get(id) === record) {
          this.#writeRecords.delete(id);
        }
      }, WRITE_EVENTS_KEPT_MS);
      forget.unref?.();
    }
    let run = this.onWrite(cards, write, indexed, patched).then(
      (outcome) => {
        this.observer?.(outcome);
        return outcome;
      },
      (error: unknown) => {
        // Nothing can be said for the rows, so the write's reads wait for
        // its pass. A second call after the patch said its piece is ignored.
        patched?.(false);
        // This can come before the patch committed or after it. A change the
        // refresher could not match is kept for its next step and does not
        // come here.
        this.#host.logError(
          `Derived fields could not finish handling the write of ${cards.map((c) => c.url).join(', ')} in ${this.#host.realmURL}; their index pass builds any row it did not patch`,
          error,
        );
        return undefined;
      },
    );
    if (record) {
      record.done = run;
    }
    this.#settling.add(run);
    void run.finally(() => this.#settling.delete(run));
    return run;
  }

  // Resolves once every write started so far has been handled: its rows
  // patched, and the fields that refresh at once current. A change that waits
  // for an index pass is waited for only when no pass is still to land, so a
  // caller holding a pass back is not held with it. A period that has not
  // passed is never waited for. Nor is the window that gathers the owners to
  // render again: a caller that waits here has their renders asked for now.
  async settled(): Promise<void> {
    for (;;) {
      if (this.#settling.size > 0) {
        await Promise.all([...this.#settling]);
      } else if (this.#awaitingIndex.size > 0 && !this.#host.indexing?.()) {
        await Promise.all([...this.#awaitingIndex]);
      } else {
        await this.#refresher?.settled();
        if (this.#followUps.size > 0) {
          await this.#followUpNow();
          continue;
        }
        if (this.#followingUp.size > 0) {
          await Promise.all([...this.#followingUp]);
          continue;
        }
        if (
          this.#settling.size === 0 &&
          (this.#awaitingIndex.size === 0 || this.#host.indexing?.())
        ) {
          return;
        }
      }
    }
  }

  // Holds changes until their write's own index pass has landed, then matches
  // each against the index as it then is. `indexed` is that pass. The passes
  // in flight are not enough to wait for: the write's own may not have been
  // queued yet, and one already running may have read the card before the
  // write. Without `indexed`, a caller that started no pass of its own gets
  // the passes now in flight.
  #park(parked: Parked[], indexed?: Promise<number | undefined | void>): void {
    if (parked.length === 0) {
      return;
    }
    let landed = indexed ?? this.#host.indexing?.() ?? Promise.resolve();
    let parkedAt = performance.now();
    let done = landed
      .then(
        () => undefined,
        () => undefined,
      )
      .then(() => {
        profileMark('park.landed', {
          waited: since(parkedAt),
          cards: parked.length,
        });
        return this.#landed(parked);
      })
      .catch((error: unknown) =>
        this.#host.logError(
          `Derived fields could not match ${parked.map((p) => p.url).join(', ')} in ${this.#host.realmURL} after their index pass`,
          error,
        ),
      );
    this.#awaitingIndex.add(done);
    void done.finally(() => this.#awaitingIndex.delete(done));
  }

  async #landed(parked: Parked[]): Promise<void> {
    let refresher = this.refresher;
    if (!refresher || this.#stopped) {
      return;
    }
    let rows = await indexedCards(
      this.#host.run!,
      this.#host.realmURL,
      parked.filter((p) => p.kind !== 'delete').map((p) => p.url),
    );
    let facts: ChangeFact[] = [];
    for (let entry of parked) {
      let row = rows.get(entry.url);
      if (entry.kind === 'delete' || !row) {
        // A card with no readable row is in no search, so if it was in one
        // before it has left it.
        if (entry.old) {
          facts.push({
            url: entry.url,
            types: entry.types,
            kind: 'delete',
            changed: [],
            old: entry.old,
            oldUnseen: true,
          });
        }
      } else {
        facts.push({
          url: entry.url,
          types: row.types,
          kind: entry.old ? 'update' : 'create',
          changed: entry.changed,
          ...(entry.old ? { old: entry.old } : {}),
          new: row.doc,
          oldUnseen: true,
          ...(entry.landed ? { landed: entry.landed } : {}),
        });
      }
    }
    if (tracing) {
      trace('landed', {
        to: refresher.traceName,
        facts: facts.map((f) => ({
          url: f.url.split('/').slice(-2).join('/'),
          kind: f.kind,
          was: f.old && pick(f.old, f.changed),
          now: f.new && pick(f.new, f.changed),
          landed: f.landed,
        })),
      });
    }
    await refresher.changed(facts);
  }

  // The same-card expressions of a type that this process computes, in the
  // order they run. None where nothing here runs expressions.
  #plan(definition: Definition | undefined): PlannedExpression[] {
    let runner = ruleTransforms();
    return runner?.runExpressions
      ? expressionPlan(definition, runner.inspectExpression)
      : [];
  }

  // What a card's expressions give over these fields. One that cannot be run
  // is named and left to the card's index pass.
  async #evaluate(
    plan: PlannedExpression[],
    fields: Doc,
  ): Promise<ExpressionValues> {
    return await expressionValues(
      plan,
      fields,
      ruleTransforms()!.runExpressions!,
    );
  }

  // The expressions of the owners these values were stored for that read one
  // of the fields stored, evaluated over each owner's row with the new values
  // in it. Keyed by owner. Runs on the commit's own connection, so the rows
  // are the ones the commit patches.
  async #expressionsOver(
    run: Run,
    stored: { ownerUrl: string; field: string; value: unknown }[],
    // Filled with the owners that have a computed only a render gives a
    // value and that may read one of the fields stored.
    leftToRender?: Set<string>,
  ): Promise<Map<string, Record<string, unknown>>> {
    let found = new Map<string, Record<string, unknown>>();
    if (stored.length === 0) {
      return found;
    }
    let runs = Boolean(ruleTransforms()?.runExpressions);
    let byOwner = new Map<string, Record<string, unknown>>();
    for (let value of stored) {
      let fields = byOwner.get(value.ownerUrl) ?? {};
      fields[value.field] = value.value ?? null;
      byOwner.set(value.ownerUrl, fields);
    }
    let rows = await indexedCards(run, this.#host.realmURL, [
      ...byOwner.keys(),
    ]);
    let definitions = new Map<string, Promise<Definition | undefined>>();
    await Promise.all(
      [...byOwner].map(async ([ownerUrl, fields]) => {
        let row = rows.get(ownerUrl);
        // The card's own type is the first its row lists.
        let type = row?.types[0];
        if (!row || type === undefined) {
          return;
        }
        let held = definitions.get(type);
        if (!held) {
          held = this.#host
            .lookupDefinition(ruleTypeRef(type))
            .catch(() => undefined);
          definitions.set(type, held);
        }
        let definition = await held;
        let whole = this.#plan(definition);
        // The computeds every card has from the base card type are left to
        // the owner's next index pass: counting them would index every
        // owner again for every value stored.
        if (
          computedsLeftToRender(
            definition,
            whole,
            runs ? ruleTransforms()!.inspectExpression : undefined,
            Object.keys(fields),
          ).some((name) => !cardDefComputedFields.includes(name))
        ) {
          leftToRender?.add(ownerUrl);
        }
        let plan = expressionsReading(whole, Object.keys(fields));
        if (plan.length === 0) {
          return;
        }
        let { values, leftOut } = await this.#evaluate(plan, {
          ...row.doc,
          ...fields,
        });
        for (let left of leftOut) {
          this.#host.logError(
            `Derived fields could not evaluate ${left.field} of ${ownerUrl}`,
            left.reason,
          );
        }
        if (Object.keys(values).length > 0) {
          found.set(ownerUrl, values);
        }
      }),
    );
    return found;
  }

  // Keeps values rules have filled, and puts them into their owners' index
  // rows, in one commit. The owner's own expressions that read a field
  // stored here are evaluated again and go into the same commit: `expressions`
  // holds what each owner's gave. A value older than the one already kept for its
  // field is dropped. The owners are left out of the commit's visited URLs:
  // a pass in flight has nothing to re-read, and carries the values forward
  // from where they are kept when it promotes the owner's row.
  //
  // `announce: false` leaves announcing the commit's rows to the caller, as a
  // refresh does for all its levels at once.
  async storeFilled(
    values: FilledValue[],
    opts: { announce?: boolean } = {},
  ): Promise<{
    stored: FilledValue[];
    result: PatchRowsResult;
    expressions: Map<string, Record<string, unknown>>;
  }> {
    let stored: FilledValue[] = [];
    let expressions = new Map<string, Record<string, unknown>>();
    let leftToRender = new Set<string>();
    let began = performance.now();
    let prepared = 0;
    let result = await this.#host.patchRows([], {
      prepare: async (run) => {
        let preparing = performance.now();
        stored = await storeValues(run, this.#host.realmURL, values);
        leftToRender.clear();
        expressions = await this.#expressionsOver(run, stored, leftToRender);
        prepared = since(preparing);
        let byOwner = new Map<string, Record<string, unknown>>();
        for (let value of stored) {
          // A live query's stand-in record has no index row to patch: its
          // page is kept in its watch alone.
          if (isStandIn(value.ownerUrl)) {
            continue;
          }
          let fields = byOwner.get(value.ownerUrl) ?? {};
          fields[value.field] = value.value ?? null;
          byOwner.set(value.ownerUrl, fields);
        }
        for (let [ownerUrl, evaluated] of expressions) {
          Object.assign(byOwner.get(ownerUrl)!, evaluated);
        }
        return [...byOwner].map(([url, fields]) => ({
          url,
          searchDoc: fields,
          attributes: fields,
          readBack: Object.keys(fields),
          visited: false as const,
        }));
      },
    });
    let committedMs = since(began);
    let standIns = stored
      .filter((value) => isStandIn(value.ownerUrl))
      .map((value) => value.ownerUrl);
    if (standIns.length > 0) {
      this.#standInsStored.set(result, standIns);
      if (!result.committed && opts.announce !== false) {
        this.#announce(result, undefined, standIns);
      }
    }
    if (result.committed) {
      let broadcasting = performance.now();
      await this.#host.broadcast();
      profileMark('store.committed', {
        values: values.length,
        commitMs: committedMs,
        prepareMs: prepared,
        lockWaitMs: result.commitLockWaitMs,
        broadcastMs: since(broadcasting),
      });
      // One event for every owner this commit filled.
      if (opts.announce !== false) {
        this.#announce(result, undefined, standIns);
      }
      let changed = result.rows
        .filter((row) => row.outcome === 'patched')
        .map((row) => row.url);
      // What follows for each owner is one render, asked for when the
      // window closes: an index pass for an owner whose type has a computed
      // of its own that only a render gives a value, and its HTML alone for
      // every other.
      this.#followUp(
        changed.filter((url) => leftToRender.has(url)),
        true,
        result.generation,
      );
      this.#htmlFollowUp(
        changed.filter((url) => !leftToRender.has(url)),
        result.generation,
      );
    }
    return { stored, result, expressions };
  }

  // Puts the stored fields a write changed into its cards' index rows, as one
  // commit, then announces it. `write` is the request the cards came from,
  // when there is one, and `indexed` resolves when the write's own index
  // pass has landed. `patched` is called once the patch has committed and
  // this replica has dropped what it cached of the rows, before anything is
  // refreshed: with true when every card's row now holds what the write
  // stored, which is when a read of one no longer needs the pass.
  async onWrite(
    cards: WrittenCard[],
    write?: WriteContext,
    indexed?: Promise<number | undefined | void>,
    patched?: (rowsRight: boolean) => void,
  ): Promise<WriteOutcome> {
    let began = performance.now();
    profileMark('write.start', { cards: cards.length });
    let rules = await this.#rules();
    // What the rules read of a card, so the patch hands back the card as it
    // was and matching can test both versions.
    let ruleFields = rules ? fieldsRulesRead(rules.values()) : [];
    let readBack = (changedPaths: string[]) => [
      ...new Set([...changedPaths, ...ruleFields]),
    ];
    type Entry = { definition: Definition; types?: string[] } | undefined;
    let entries = new Map<string, Promise<Entry>>();
    let entryOf = (type: string | undefined): Promise<Entry> => {
      if (type === undefined) {
        return Promise.resolve(undefined);
      }
      let held = entries.get(type);
      if (!held) {
        let ref = ruleTypeRef(type);
        held = (
          this.#host.lookupDefinitionEntry
            ? this.#host.lookupDefinitionEntry(ref)
            : this.#host
                .lookupDefinition(ref)
                .then((definition) => (definition ? { definition } : undefined))
        ).catch(() => undefined);
        entries.set(type, held);
      }
      return held;
    };
    let definitionOf = async (type: string | undefined) =>
      (await entryOf(type))?.definition;
    // The compound types a card type's fields hold, found once a type.
    let compounds = new Map<string | undefined, Promise<CompoundLookup>>();
    let compoundsOf = (type: string | undefined): Promise<CompoundLookup> => {
      let held = compounds.get(type);
      if (!held) {
        held = definitionOf(type).then((definition) =>
          compoundDefinitions(definition, (ref) =>
            this.#host.lookupDefinition(ref),
          ),
        );
        compounds.set(type, held);
      }
      return held;
    };

    let built = await Promise.all(
      cards.map(async (card) => {
        let changedPaths = [
          ...card.changed.attributes,
          ...card.changed.relationships,
        ];
        // Every stored field as the replaced document held it, not only the
        // changed ones: a filter can test a field the write left alone, and
        // a card with no row yet has nowhere else to say what it held. The
        // row is read back too, but a pass that landed first has already put
        // the new values there.
        let before = card.before
          ? storedValues(
              await definitionOf(card.type),
              card.before,
              changedFields(card.before, undefined),
              card.url.replace(/\.json$/, ''),
              await compoundsOf(card.type),
            ).searchDoc
          : {};
        if (card.kind === 'delete') {
          // The card's row is marked deleted now, as its pass will mark it,
          // so no search returns it in the meantime. It is read first, for
          // what it held.
          return {
            card,
            changedPaths,
            before,
            values: undefined,
            whole: undefined,
            patch: {
              url: card.url,
              readBack: readBack(changedPaths),
              remove: true,
              source: { path: card.path, contentHash: '' },
            } as RowPatch,
          };
        }
        let definition = await definitionOf(card.type);
        let values = storedValues(
          definition,
          card.fields,
          card.changed,
          card.url.replace(/\.json$/, ''),
          await compoundsOf(card.type),
        );
        // The card's own expressions, over the document the write left and
        // the derived values kept for the card. Those that read a field this
        // write changed go into the patch with the stored fields, and count
        // as changed for the rules that read them.
        let plan = this.#plan(definition);
        let evaluated: ExpressionValues = { values: {}, leftOut: [] };
        if (plan.length > 0) {
          let kept =
            this.#host.run && derivedFieldsRead(definition!, plan).length > 0
              ? (
                  await valuesFor(this.#host.run, this.#host.realmURL, [
                    card.url,
                  ])
                ).get(card.url)
              : undefined;
          evaluated = await this.#evaluate(plan, {
            ...(card.fields.attributes as Doc),
            ...kept,
          });
          // An empty number or boolean has a search-doc form the render
          // decides, as it does for a stored one, so the pass fills it.
          for (let { field, kind } of plan) {
            if (kind !== 'string' && evaluated.values[field] === null) {
              delete evaluated.values[field];
              evaluated.leftOut.push({ field, reason: `an empty ${kind}` });
            }
          }
          let moved = new Set(
            (card.before
              ? expressionsReading(plan, card.changed.attributes)
              : plan
            ).map((planned) => planned.field),
          );
          for (let field of moved) {
            changedPaths.push(field);
            if (field in evaluated.values) {
              values.searchDoc[field] = evaluated.values[field];
              values.attributes[field] = evaluated.values[field];
              values.patched.push(field);
            }
          }
          values.leftOut.push(
            ...evaluated.leftOut.filter((left) => moved.has(left.field)),
          );
        }
        // The whole stored document in the same form, for a card with no row
        // to patch: the row is built from it. Only when the type's adoption
        // chain is known, which a row must list.
        let id = card.url.replace(/\.json$/, '');
        let entry = await entryOf(card.type);
        let whole =
          entry?.types && card.type !== undefined
            ? storedValues(
                entry.definition,
                card.fields,
                changedFields(undefined, card.fields),
                id,
                await compoundsOf(card.type),
              )
            : undefined;
        if (whole) {
          Object.assign(whole.searchDoc, evaluated.values);
          Object.assign(whole.attributes, evaluated.values);
          whole.leftOut.push(...evaluated.leftOut);
        }
        let patch: RowPatch = {
          url: card.url,
          readBack: readBack(changedPaths),
          searchDoc: values.searchDoc,
          ...(values.searchRemoved.length > 0
            ? { searchDocRemove: values.searchRemoved }
            : {}),
          attributes: values.attributes,
          relationships: values.relationships,
          ...(whole
            ? {
                create: {
                  types: entry!.types!,
                  resource: {
                    id,
                    type: 'card',
                    attributes: whole.attributes,
                    ...(Object.keys(whole.relationships).length > 0
                      ? { relationships: whole.relationships }
                      : {}),
                    meta: { adoptsFrom: ruleTypeRef(card.type!) },
                  },
                  searchDoc: { ...whole.searchDoc, id },
                },
              }
            : {}),
          ...(card.lastModified !== undefined
            ? { lastModified: card.lastModified }
            : {}),
          ...(card.contentHash !== undefined
            ? { source: { path: card.path, contentHash: card.contentHash } }
            : {}),
        };
        return { card, changedPaths, before, values, whole, patch };
      }),
    );

    let patchStart = performance.now();
    if (profiling) {
      let reasons: Record<string, number> = {};
      for (let b of built) {
        for (let left of b.values?.leftOut ?? []) {
          let key = `${left.field}: ${left.reason.replace(/\.\d+(\.|$)/g, '.N$1')}`;
          reasons[key] = (reasons[key] ?? 0) + 1;
        }
      }
      profileMark('write.built', { ms: since(began), leftOut: reasons });
    }
    let result = await this.#host.patchRows(built.map((b) => b.patch));
    profileMark('write.patched', {
      ms: since(patchStart),
      committed: result.committed,
      outcomes: result.rows.reduce<Record<string, number>>((n, row) => {
        n[row.outcome] = (n[row.outcome] ?? 0) + 1;
        return n;
      }, {}),
    });
    // A deleted card owns nothing, so what was kept for its fields goes.
    if (this.#host.run) {
      await removeOwners(
        this.#host.run,
        cards.filter((card) => card.kind === 'delete').map((card) => card.url),
      );
    }
    if (result.committed) {
      // The index writer sends nothing itself, so this is what makes the
      // other replicas drop what they cached of the patched rows.
      let broadcasting = performance.now();
      await this.#host.broadcast();
      profileMark('write.broadcast', { ms: since(broadcasting) });
      // And this is what makes an open browser reload them. It names the
      // write's request, so the writer's own tab keeps what it is typing.
      this.#announce(
        result,
        write ?? { clientRequestId: null, realmEvents: true },
      );
    }
    let rows = new Map(result.rows.map((row) => [row.url, row]));
    let outcome: WriteOutcome = {
      generation: result.generation,
      committed: result.committed,
      cards: built.map(({ card, changedPaths, values }) => {
        let row = rows.get(card.url);
        let old = row?.old ?? {};
        return {
          url: card.url,
          kind: card.kind,
          type: card.type,
          changedPaths,
          oldValues: Object.fromEntries(
            changedPaths.filter((path) => path in old).map((p) => [p, old[p]]),
          ),
          newValues: values?.searchDoc ?? {},
          leftOut: values?.leftOut ?? [],
          row: row?.outcome ?? 'missing',
        };
      }),
    };
    patched?.(
      outcome.cards.every((card, n) =>
        rowIsRight({
          row: card.row,
          // A row just built holds the whole document, so every field the
          // build left out counts, not only the changed ones.
          leftOut:
            card.row === 'created'
              ? (built[n].whole?.leftOut ?? card.leftOut)
              : card.leftOut,
          before: built[n].card.before,
          after:
            built[n].card.kind === 'delete' ? undefined : built[n].card.fields,
        }),
      ),
    );
    if (!rules) {
      return outcome;
    }

    // What each write changed, for the rules that read its card. A change
    // the index shows is matched now: a patched row, a row built for a new
    // card, a row marked deleted. One it does not show yet is held until the
    // card's pass has landed: a card whose row could not be built or marked,
    // a row that records a failed pass, and a write whose patch found a later
    // write to the card already on record. That later write's patch carries
    // only its own fields, so until a pass reads the file the row may be
    // without this write's. A refresh that ran before then would read the
    // index without the change and leave the field wrong. A field the patch
    // could not write holds the change in the same way, but only for the
    // rules that read that field.
    let read = new Set(ruleFields);
    let facts: ChangeFact[] = [];
    let parked: Parked[] = [];
    for (let [n, card] of outcome.cards.entries()) {
      let row = rows.get(card.url);
      let created = row?.outcome === 'created';
      let held =
        row &&
        !created &&
        row.outcome !== 'missing' &&
        row.outcome !== 'errored' &&
        !(row.outcome === 'superseded' && row.types.length === 0)
          ? (row.old as Doc)
          : undefined;
      let before = built[n].before as Doc;
      let old =
        card.kind !== 'create' && (held || Object.keys(before).length > 0)
          ? { ...held, ...before }
          : undefined;
      let written = built[n].values?.searchDoc ?? {};
      // The card's type and every type above it, as its row lists them. A
      // card with no row yet is known by its own type alone until it has one.
      let types = row?.types.length
        ? row.types
        : card.type !== undefined
          ? [card.type]
          : [];
      let entry = {
        url: card.url,
        types,
        changed: card.changedPaths,
        ...(old ? { old } : {}),
      };
      // The fields a rule reads that the row does not hold as the document
      // has them: of the changed ones for a patched row, of all of them for
      // a row just built.
      let unwritten = (created ? (built[n].whole?.leftOut ?? []) : card.leftOut)
        .map((left) => left.field)
        .filter((name) => read.has(name));
      if (card.kind === 'delete') {
        if (row?.outcome === 'removed') {
          facts.push({ ...entry, kind: 'delete' });
        } else {
          parked.push({ ...entry, kind: 'delete' });
        }
      } else if ((!held && !created) || row?.outcome === 'superseded') {
        parked.push({ ...entry, kind: old ? 'update' : 'create' });
      } else {
        // The row holds everything the write stored, but for the fields the
        // patch could not write. The rules that read none of those are
        // matched now. The ones that read one wait for the card's pass, and
        // are the only ones matched when it lands.
        let fact: ChangeFact = {
          ...entry,
          kind: old ? 'update' : 'create',
          new: created
            ? (built[n].patch.create!.searchDoc as Doc)
            : withoutKeys(
                { ...held, ...written },
                built[n].values?.searchRemoved ?? [],
              ),
          ...(unwritten.length > 0 ? { unwritten } : {}),
        };
        facts.push(fact);
        // The same change as the row saw it, when the row did not hold the
        // document this write replaced. That happens when the write before
        // it to the card has no patch on record: its patch was superseded by
        // this one, or is still waiting for the commit lock and will be. The
        // row then moves from what that earlier write's predecessor left to
        // what this write stored, and a refresh read the row, not the file.
        // Matched against the replaced document alone, a value both writes
        // changed reads as unmoved, so an owner that read it before the
        // earlier write is not made due and keeps a value the index no
        // longer gives, until the next write that moves the value again.
        // The replaced document is still matched too: a pass that landed
        // first leaves the row already holding this write's values, and the
        // write is then the only one that reports the change. Only the fields
        // this write's patch wrote are taken from the row: the others did not
        // move, and the row holds some, like stored derived values, that a
        // document never does.
        let rowMoved =
          held && !created
            ? card.changedPaths.filter(
                (key) =>
                  key in held &&
                  !isEqual(held[key] ?? null, before[key] ?? null),
              )
            : [];
        if (held && rowMoved.length > 0) {
          facts.push({
            ...fact,
            old: {
              ...fact.old,
              ...Object.fromEntries(rowMoved.map((key) => [key, held[key]])),
            },
          });
        }
        if (unwritten.length > 0) {
          parked.push({
            ...entry,
            kind: old ? 'update' : 'create',
            landed: unwritten,
          });
        }
      }
    }
    profileMark('write.handover', {
      ms: since(began),
      facts: facts.length,
      parked: parked.length,
      unwritten: [...new Set(facts.flatMap((fact) => fact.unwritten ?? []))],
    });
    if (tracing) {
      trace('handover', {
        to: this.refresher?.traceName,
        commit: result.generation,
        facts: facts.map((f) => ({
          url: f.url.split('/').slice(-2).join('/'),
          kind: f.kind,
          was: f.old && pick(f.old, f.changed),
          now: f.new && pick(f.new, f.changed),
          unwritten: f.unwritten,
        })),
        parked: parked.map((p) => p.url.split('/').slice(-2).join('/')),
        rows: result.rows.map(
          (r) => `${r.url.split('/').slice(-2).join('/')} ${r.outcome}`,
        ),
      });
    }
    if (pausing()) {
      await pause('write.patched', { urls: cards.map((card) => card.url) });
    }
    let handed = performance.now();
    try {
      await this.refresher!.changed(
        facts,
        cards.filter((card) => card.kind === 'delete').map((card) => card.url),
        write?.followUp ? this.#writeRecords.get(write.followUp) : undefined,
      );
    } finally {
      // Whatever became of the refreshes, the changes held for the pass are
      // still matched when it lands.
      this.#park(parked, indexed);
    }
    profileMark('write.refreshed', { ms: since(handed) });
    return outcome;
  }
}

// The named fields of a doc, for a trace line.
function pick(doc: Doc, names: string[]): Doc {
  return Object.fromEntries(names.map((name) => [name, doc[name] ?? null]));
}

// A search doc without the keys a patch removed from it.
function withoutKeys(doc: Doc, keys: string[]): Doc {
  if (keys.length === 0) {
    return doc;
  }
  let rest = { ...doc };
  for (let key of keys) {
    delete rest[key];
  }
  return rest;
}

// The commits of one refresh as the one commit they are announced as: every
// row any of them changed, each once, where it first appeared, with the
// latest outcome that changed it, at the latest generation, which is the one
// a tab reading the rows now finds.
function oneCommit(results: PatchRowsResult[]): PatchRowsResult {
  let changes = (row: PatchRowsResult['rows'][number]) =>
    row.outcome === 'patched' ||
    row.outcome === 'created' ||
    row.outcome === 'removed';
  let rows = new Map<string, PatchRowsResult['rows'][number]>();
  for (let result of results) {
    for (let row of result.rows) {
      let seen = rows.get(row.url);
      if (!seen || changes(row) || !changes(seen)) {
        rows.set(row.url, row);
      }
    }
  }
  return {
    generation: Math.max(...results.map((result) => result.generation)),
    committed: results.some((result) => result.committed),
    rows: [...rows.values()],
    commitLockWaitMs: results.reduce(
      (total, result) => total + result.commitLockWaitMs,
      0,
    ),
  };
}
