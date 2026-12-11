// What makes filled values move.
//
// When a card changes, the owners whose rules read it are found and marked
// due. A drain then runs each due owner's query against the index and stores
// the values that moved. A stored value is itself a change to its owner card,
// so the rules that read that field are matched in turn, lowest level first,
// until nothing is due at once.
//
// A mark that arrives while a refresh is reading is not lost to it, because
// the table says so: each mark is stamped with the realm's generation, a
// refresh notes the stamp before it reads, and it clears the mark only if the
// stamp has not moved, in the statement that stores the value (see
// `watches.ts`). That holds for any number of processes refreshing one realm.
//
// Within one process the steps also run one at a time, in the order the
// changes arrived. Nothing depends on that for being right. It keeps two
// drains from running the same owner's query twice.

import { executableExtensions } from '../executable-extensions.ts';
import type { PatchRowsResult } from '../index-writer.ts';
import type { Query } from '../query.ts';
import type { CardResource } from '../resource-types.ts';
import { get, same } from '../invalidation/kernel.ts';
import type { Ctx, Doc } from '../invalidation/kernel.ts';
import type { RuleTransformRunner } from '../invalidation/transform.ts';
import { profileMark, profileTake, since } from '../invalidation/profile.ts';
import { pause, pausing, trace, tracing } from '../invalidation/jitter.ts';

let refreshersMade = 0;
import type { LevelDefinitions } from '../invalidation/search-definitions.ts';
import {
  ownRows,
  unionKey,
  unionOwner,
  unionQuery,
} from '../invalidation/union-search.ts';
import { ownItemsOnly } from '../invalidation/own-items.ts';
import { isStandIn } from '../invalidation/live-queries.ts';
import {
  changedKeys,
  filterNeedsOwner,
  matchedNow,
  ownerReadNow,
  interested,
  docOfCard,
  ownerKey,
  ownerOfKey,
  reachedKeys,
  reachesPage,
  refreshQuery,
  selected,
  touches,
  type ChangeFact,
} from '../invalidation/match.ts';
import type { DerivedFieldRule } from '../invalidation/rules.ts';
import { refreshedByItself, selfRefreshing } from './field-state.ts';
import { TypeSizes } from '../invalidation/type-sizes.ts';
import {
  candidates,
  clearBehind,
  currentGeneration,
  databaseNow,
  indexedCards,
  markBehind,
  markDiffering,
  markBehindKeys,
  markChangedRule,
  markFailed,
  markKeys,
  markOwners,
  markRule,
  markDayPassed,
  filesWrittenSinceRuns,
  nothingMarked,
  ownersWatched,
  ownersWithout,
  pendingWatches,
  removeOwners,
  rulesWatching,
  settleWatches,
  upsertOwners,
  valuesFor,
  watchStatus,
  type FilledValue,
  type RuleStatus,
  type Run,
  type Settled,
  type WatchRow,
} from '../invalidation/watches.ts';

// How many owners' queries run at once.
const QUERIES_AT_ONCE = 8;
// And how many while writes are landing: a change was handed over within the
// last moments. The realm's writers share the database and this process with
// the refreshes, and what is refreshed now is likely to be due again when
// the changes that wait are matched, so the drain makes room for the writes
// until they stop.
const QUERIES_AT_ONCE_WHILE_WRITES_LAND = 2;
const WRITES_LAND_FOR_MS = 250;
const MS_PER_DAY = 86_400_000;
// A module's URL, as an index pass lists it beside the cards it rewrote.
const hasExecutableExtension = (url: string) =>
  executableExtensions.some((ext) => url.endsWith(ext)) &&
  !url.endsWith('.d.ts');
// How long after midnight UTC the daily sweep runs, so a timer that fires a
// moment early still finds the new day.
const NEW_DAY_SLACK_MS = 1000;
// The first wait before changes a step could not match are matched again,
// doubled with each failure in a row up to the second.
const OWED_RETRY_MS = 250;
const OWED_RETRY_MAX_MS = 30_000;

export interface RefreshHost {
  realmURL: string;
  run: Run;
  // The realm's lowered rules, by id. Undefined when it has none to read.
  rules(): Promise<Map<string, DerivedFieldRule> | undefined>;
  // The realm's own search over its index. The searches of one level share
  // `definitions`, so each type's definition is looked up once a level.
  search(
    query: Query,
    definitions?: LevelDefinitions,
  ): Promise<{ cards: CardResource[]; total: number }>;
  // `announce: false` leaves the commit's rows for `announceStored`.
  storeFilled(
    values: FilledValue[],
    opts?: { announce?: boolean },
  ): Promise<{
    stored: FilledValue[];
    result: PatchRowsResult;
    // What each owner's own expressions gave, for those that read a field
    // stored here and were evaluated again in the same commit.
    expressions?: Map<string, Record<string, unknown>>;
  }>;
  // Tells the realm's subscribers which owners' rows the commits of one
  // refresh changed, in one event. Without it each commit is announced as it
  // lands.
  announceStored?(results: PatchRowsResult[]): void;
  transforms(): RuleTransformRunner | undefined;
  // Tells the realm's subscribers that these owners have fields newly due
  // that are not refreshed at once, so a card open in a browser can say so
  // while it waits.
  announceDue?(ownerUrls: string[]): Promise<void>;
  // Hands the values of fields that are no longer derived to their cards as
  // ordinary stored values, and forgets their watches. `ruleIds` are the
  // rules the refresher has; the host knows which others are only refused.
  retire?(ruleIds: string[]): Promise<void>;
  logError(message: string, error: unknown): void;
}

export interface RefreshCounters {
  // Drains that found something due and refreshed it.
  drains: number;
  // Searches run for refreshes.
  queries: number;
  // Refreshes answered by a search another refresh of the same level ran.
  sharedQueries: number;
  // Owner fields a refresh was run for, whether or not a search was needed.
  refreshes: number;
  // Commits that stored filled values.
  valueCommits: number;
  // Values stored because they moved.
  stored: number;
  // Refreshes that failed.
  failed: number;
  // Changes that passed the key test and woke an owner, and those left asleep
  // by the filter or by the threshold.
  woken: number;
  byInterest: number;
  byThreshold: number;
  // Keys a changed list reached whose own items in it were as before.
  byItems: number;
}

export interface DerivedFieldsStatus {
  watches: number;
  pending: number;
  errored: number;
  // Fields not due themselves that read, at some depth, one that is.
  behind: number;
  rules: Record<string, RuleStatus>;
}

interface DrainOptions {
  // Rules whose due fields run in this drain whatever their lag: a period
  // that has passed, or what a read asked for.
  run?: Set<string>;
  // For these rules, only this owner's field runs.
  only?: Map<string, string>;
}

type Rules = Map<string, DerivedFieldRule>;

// The changes of one write, as a step takes them.
type Change = { facts: ChangeFact[]; removed: string[]; tag?: object };

// What an index pass that no write announced changed: the rows it
// invalidated and their types. Without types, any type.
export interface LandedScope {
  urls: string[];
  types?: string[];
}

export class Refresher {
  counters: RefreshCounters = {
    drains: 0,
    queries: 0,
    sharedQueries: 0,
    refreshes: 0,
    valueCommits: 0,
    stored: 0,
    failed: 0,
    woken: 0,
    byInterest: 0,
    byThreshold: 0,
    byItems: 0,
  };
  // Called as each refresh search starts, with the rule and the owner.
  onQuery: ((ruleId: string, ownerUrl: string) => void) | undefined;
  // Today as a day number: days since 1970-01-01, in UTC. Replaceable so a
  // test can move the date.
  //
  // The day turns at midnight UTC for every realm and every viewer. A realm
  // has no time zone of its own, and the viewers of one card can be in
  // several, so the only day every process that refreshes the realm agrees
  // on, and that does not move when a server is moved, is UTC's. A rule that
  // means a local day says so in its own fields (an offset in minutes, say,
  // which its filter and transform add).
  today: () => number = () => Math.floor(Date.now() / MS_PER_DAY);

  #host: RefreshHost;
  #queue: Promise<unknown> = Promise.resolve();
  // The changes handed over and not yet matched, in the order they came.
  #arrived: Change[] = [];
  // When the last change came, and the one before it.
  #lastArrival = 0;
  // What the level now running has spent, for the profile marks.
  #levelStats:
    | {
        start: number;
        searchesEndMs: number;
        transformsEndMs: number;
        queries: number;
        queryMs: number;
        transforms: number;
        transformMs: number;
      }
    | undefined;
  #arrivalBefore = 0;
  // What the watch rows were last reconciled against: every rule's id and
  // fingerprint. When the rules differ from this, the rows are reconciled.
  #reconciled: string | undefined;
  // How many times the watch rows have been reconciled.
  #reconciles = 0;
  #timers = new Map<string, ReturnType<typeof setTimeout>>();
  // The size of each type a rule with no key queries, which decides whether
  // the rule runs at once or is held to once a second.
  readonly typeSizes = new TypeSizes();
  // Whether each such rule was held when the rules were last read.
  #heldLags = new Map<string, boolean>();
  // Fires just after the next midnight UTC while some rule reads `$today`.
  #dayTimer: ReturnType<typeof setTimeout> | undefined;
  // The rules whose due fields a drain now running refreshes for every owner,
  // with how many such drains there are. A mark on one of them starts no
  // timer while it is in here, and is looked at again when the drain ends.
  #draining = new Map<string, number>();
  #heldTimers = new Set<string>();
  // The fields an event has named as due, as owner and field, and that no
  // event has named as settled since. A refresh that stores a new value
  // commits it, and that commit's event tells a tab. One that finds the value
  // unchanged, or fails, commits nothing, so the tab would keep showing the
  // field as due; for those the refresher sends the owner's states again.
  #announcedDue = new Set<string>();
  #stopped = false;
  #working = new Set<Promise<unknown>>();
  // Changes a step could not match, because a statement failed for a reason
  // other than a deadlock (which the statement retries itself). They are
  // matched again by the next step, or, when no change comes, by a step of
  // their own after a wait that grows with each failure. A process that
  // stops holding some loses nothing: its realm's start reconciles every
  // rule, which makes due every field that reads the index (see
  // `#reconcile`).
  #owed: Change[] = [];
  #owedTimer: ReturnType<typeof setTimeout> | undefined;
  #owedFailures = 0;
  // False runs each step as it arrives, beside whatever is already running,
  // as two processes would. For tests of that.
  serial = true;

  // Names this refresher in a trace.
  readonly traceName = `r${++refreshersMade}`;
  constructor(host: RefreshHost) {
    this.#host = host;
  }

  // Notes fields an event has just named as due, so their settling is
  // announced too.
  noteAnnouncedDue(fields: { ownerUrl: string; field: string }[]): void {
    for (let { ownerUrl, field } of fields) {
      this.#announcedDue.add(`${ownerUrl}\n${field}`);
    }
  }

  // How many period timers are waiting to fire.
  get timers(): number {
    return this.#timers.size;
  }

  // Resolves once no step is running or queued. A period that has not passed
  // yet is not waited for.
  async settled(): Promise<void> {
    while (this.#working.size > 0) {
      await Promise.all([...this.#working]);
    }
  }

  // Stops every timer, and every step not yet begun. For a realm that is
  // shutting down.
  stop(): void {
    this.#stopped = true;
    for (let timer of this.#timers.values()) {
      clearTimeout(timer);
    }
    this.#timers.clear();
    clearTimeout(this.#dayTimer);
    this.#dayTimer = undefined;
    clearTimeout(this.#owedTimer);
    this.#owedTimer = undefined;
  }

  // How many changes wait to be matched again after a failure.
  get owed(): number {
    return this.#owed.length;
  }

  // Keeps changes a step could not match for the next step, and makes sure
  // one comes.
  #owe(changes: Change[], error: unknown): void {
    this.#owed.push(...changes);
    let urls = new Set(
      changes.flatMap((change) => [
        ...change.facts.map((fact) => fact.url),
        ...change.removed,
      ]),
    );
    this.#host.logError(
      `Derived fields could not mark the fields that read ${[...urls].join(', ')} in ${this.#host.realmURL}; they are matched again at its next step`,
      error,
    );
    this.#owedLater();
  }

  #owedLater(): void {
    this.#owedFailures++;
    if (this.#owedTimer || this.#stopped) {
      return;
    }
    let ms = Math.min(
      OWED_RETRY_MS * 2 ** (this.#owedFailures - 1),
      OWED_RETRY_MAX_MS,
    );
    let timer = setTimeout(() => {
      this.#owedTimer = undefined;
      if (this.#owed.length === 0) {
        return;
      }
      void this.#enqueue(async () => {
        let rules: Rules | undefined;
        try {
          rules = await this.#rules();
        } catch (error) {
          // Failed on the database a stopping realm closed: nothing to tell.
          if (this.#stopped) {
            return;
          }
          this.#host.logError(
            `Derived fields could not read the rules of ${this.#host.realmURL} to match again the changes it owes`,
            error,
          );
          this.#owedLater();
          return;
        }
        if (rules) {
          await this.#step(rules, []);
        }
      }).catch((error: unknown) =>
        this.#host.logError(
          `Derived fields could not match again the changes it owes in ${this.#host.realmURL}`,
          error,
        ),
      );
    }, ms);
    timer.unref?.();
    this.#owedTimer = timer;
  }

  // Whether the daily sweep's timer is set.
  get dayTimerSet(): boolean {
    return this.#dayTimer !== undefined;
  }

  // The daily sweep: every field whose rule reads `$today` and whose value
  // was computed for an earlier day is due, and what refreshes at once runs.
  // Each such refresh records the day after its own as the day its value
  // stops being right (`valid_until`), so the day compared is the day the
  // refresh used, not the clock it ran at.
  // The timer calls it just after midnight UTC; a realm that starts calls the
  // same marking from its first reconcile, so a day that turned while no
  // process ran is caught up then. Two processes that both sweep mark the
  // same fields, and each field is refreshed once.
  newDay(): Promise<void> {
    return this.#enqueue(async () => {
      let rules = await this.#rules();
      if (!rules) {
        return;
      }
      await this.#markEarlierDays(rules);
      await this.#drain(rules, {});
    });
  }

  // Marks the fields of the rules that read `$today` whose value was
  // computed for an earlier day, and gives each such rule its timer.
  async #markEarlierDays(rules: Rules): Promise<void> {
    let today = this.today();
    for (let rule of rules.values()) {
      if (!rule.readsToday) {
        continue;
      }
      let { marked } = await markDayPassed(
        this.#host.run,
        this.#host.realmURL,
        rule.id,
        today,
      );
      if (marked > 0) {
        this.#marked(rules, rule);
      }
    }
  }

  // Lets the host hand over the values of fields whose rules are gone. It
  // writes cards, so it runs beside the queue, not in it; `settled()` waits
  // for it.
  #retire(rules: Rules): void {
    let retire = this.#host.retire;
    if (!retire || this.#stopped) {
      return;
    }
    let work = retire
      .call(this.#host, [...rules.keys()])
      .catch((error: unknown) =>
        this.#host.logError(
          `Derived fields could not hand over the values of fields no longer derived in ${this.#host.realmURL}`,
          error,
        ),
      );
    this.#working.add(work);
    void work.finally(() => this.#working.delete(work));
  }

  // Sets the daily sweep's timer while some rule reads `$today`, and clears
  // it when none does.
  #armDay(rules: Rules): void {
    let wanted = [...rules.values()].some((rule) => rule.readsToday);
    if (!wanted) {
      clearTimeout(this.#dayTimer);
      this.#dayTimer = undefined;
      return;
    }
    if (this.#dayTimer !== undefined || this.#stopped) {
      return;
    }
    let ms = Math.min(
      MS_PER_DAY + NEW_DAY_SLACK_MS,
      Math.max(
        NEW_DAY_SLACK_MS,
        (Math.floor(Date.now() / MS_PER_DAY) + 1) * MS_PER_DAY -
          Date.now() +
          NEW_DAY_SLACK_MS,
      ),
    );
    let timer = setTimeout(() => {
      this.#dayTimer = undefined;
      this.newDay()
        .catch((error: unknown) =>
          this.#host.logError(
            `Derived fields could not refresh the fields that read today's date in ${this.#host.realmURL}`,
            error,
          ),
        )
        .finally(() => {
          // The next day's timer, unless the rules that read the date are
          // gone or the realm stopped.
          void this.#enqueue(async () => {
            let now = await this.#rules();
            if (now) {
              this.#armDay(now);
            }
          });
        });
    }, ms);
    timer.unref?.();
    this.#dayTimer = timer;
  }

  // Runs `work` after everything queued before it. Never rejects the queue.
  #enqueue<T>(work: () => Promise<T>): Promise<T> {
    let begin = () =>
      this.#stopped ? (Promise.resolve(undefined) as Promise<T>) : work();
    let run = this.serial ? this.#queue.then(begin) : begin();
    if (this.serial) {
      this.#queue = run.catch(() => undefined);
    }
    this.#working.add(run);
    let done = () => this.#working.delete(run);
    run.then(done, done);
    return run;
  }

  // The rules that read cards, with the watch rows brought in line with them
  // when the rules are new to this process or have changed. `scope` is the
  // index pass that is being taken up, if one is.
  //
  // Each rule with no key is handed over with the lag its queried type's size
  // calls for. The sizes are counted again whenever the rows are reconciled
  // (for a pass, the types it touched), and `recount` asks for that without a
  // change of the rules.
  async #rules(
    scope?: LandedScope,
    recount = false,
  ): Promise<Rules | undefined> {
    let all = await this.#host.rules();
    if (!all || all.size === 0) {
      return undefined;
    }
    // A rule over a log is refreshed by appends, which this does not handle.
    let lowered: Rules = new Map(
      [...all].filter(([, rule]) => rule.source === 'cards'),
    );
    if (lowered.size === 0) {
      return undefined;
    }
    let signature = [...lowered.values()]
      .map((rule) => `${rule.id}\n${rule.fingerprint}`)
      .sort()
      .join('\n');
    let reconciling = signature !== this.#reconciled;
    await this.typeSizes.count(
      this.#host.run,
      this.#host.realmURL,
      lowered.values(),
      reconciling || recount
        ? (type) => !scope?.types || scope.types.includes(type)
        : undefined,
    );
    let rules = this.#heldBySize(lowered);
    if (reconciling) {
      // The first look of this process reconciles everything. A later change
      // of the rules found while a pass is taken up reconciles against what
      // that pass changed, with every rule's fingerprint checked.
      let first = this.#reconciled === undefined;
      await this.#reconcile(rules, first ? undefined : scope, true);
      this.#reconciled = signature;
      this.#armDay(rules);
    }
    return rules;
  }

  // The rules with the lag each one with no key runs at now. A rule that has
  // just become held is given its timer, so a field it left due while it ran
  // at once is refreshed within the second. One that has just stopped being
  // held runs its due fields in the drain that follows, as every rule at
  // once does, and the timer it may still have finds nothing left to do.
  #heldBySize(lowered: Rules): Rules {
    let rules = this.typeSizes.apply(lowered);
    for (let rule of rules.values()) {
      if (!rule.holdable) {
        continue;
      }
      let before = this.#heldLags.get(rule.id);
      this.#heldLags.set(rule.id, rule.lagHeld);
      if (before === false && rule.lagHeld) {
        this.#marked(rules, rule);
      }
    }
    return rules;
  }

  // The rules with the lag each one with no key runs at now, by the sizes
  // last counted, for what reports a field's lag.
  heldLags(rules: Rules): Rules {
    return this.typeSizes.apply(rules);
  }

  // Brings the watch rows in line with the rules and the index: a watch
  // computed under an older version of its rule is due again, an indexed
  // owner with no watch gets one, an owner whose key moved is followed, and
  // a watch computed before the index last moved for the type its rule
  // queries is due. A few statements a rule and no search: a search runs
  // only for a watch this leaves due.
  //
  // `scope` is what one index pass changed. Given, only the rules that own
  // or query one of its types are looked at, and of their owners only the
  // ones the pass touched are checked for a moved key.
  //
  // `rulesChanged` says the rules differ from the ones last reconciled: every
  // rule's fingerprint is checked then, and every rule gets watches for the
  // owners it has none for, so an edited rule is due and a new one is filled
  // for every card of its type.
  //
  // A pass that indexed a module rewrote the rows of the cards the module
  // defines, mostly from files it did not touch. Such a pass alone moves no
  // value a rule reads: what a module can change under a rule is in its
  // fingerprint (see `withInputs` in rules.ts). So of the cards it lists,
  // only those whose files were written since the rule's fields last ran
  // make anything due.
  async #reconcile(
    rules: Rules,
    scope?: LandedScope,
    rulesChanged = false,
  ): Promise<void> {
    let { run, realmURL } = this.#host;
    this.#reconciles++;
    let touched = (type: string | undefined) =>
      !scope?.types || (type !== undefined && scope.types.includes(type));
    let modulePass = !!scope?.urls.some((url) => hasExecutableExtension(url));
    let cardsInPass = modulePass
      ? scope!.urls.filter((url) => !hasExecutableExtension(url))
      : [];
    for (let rule of rules.values()) {
      if (!scope || rulesChanged) {
        await markChangedRule(run, realmURL, rule);
      }
      let written = modulePass
        ? new Set(
            await filesWrittenSinceRuns(run, realmURL, rule.id, cardsInPass),
          )
        : undefined;
      if (rulesChanged || touched(rule.ownerType)) {
        let owners = await ownersWithout(
          run,
          realmURL,
          rule.ownerType,
          rule.field,
        );
        // An owner the pass rewrote may hold other values where its key or
        // its transform reads them, and nothing says what it held before,
        // so it is due. Without a pass to name them, the owners whose key
        // no longer matches their watch are.
        let watched = await ownersWatched(run, realmURL, rule.id, scope?.urls);
        let moved = !scope
          ? watched.filter((owner) => ownerKey(rule, owner.doc) !== owner.key)
          : written
            ? watched.filter(
                (owner) =>
                  written.has(owner.url) ||
                  ownerKey(rule, owner.doc) !== owner.key,
              )
            : watched;
        await upsertOwners(
          run,
          realmURL,
          rule,
          [...owners, ...moved].map((owner) => ({
            url: owner.url,
            key: ownerKey(rule, owner.doc),
          })),
        );
      }
      if (touched(rule.queriedType) && (!written || written.size > 0)) {
        await markBehind(run, realmURL, rule);
      }
    }
    if (!scope || rulesChanged) {
      this.#retire(rules);
    }
    // A field that reads the date and was last refreshed on an earlier day,
    // as at a realm's start after midnight passed with no process running.
    // And a field whose row lost the value it was filled with.
    if (!scope) {
      await this.#markEarlierDays(rules);
      await markDiffering(run, realmURL);
    }
    // Whatever is due, from now or from before this process began, is given
    // its timer. Fields that refresh at once run in the drain that follows.
    for (let [id, status] of await watchStatus(run, realmURL)) {
      let rule = rules.get(id);
      if (rule && status.pending > 0) {
        this.#marked(rules, rule);
      }
    }
  }

  // Takes up an index pass that no write announced, or the realm's start:
  // reconciles the watch rows against what the pass changed, or against
  // everything when it names nothing, and runs what is due at once.
  landed(scope?: LandedScope): Promise<void> {
    return this.#enqueue(async () => {
      let before = this.#reconciles;
      let rules = await this.#rules(scope, true);
      if (!rules) {
        return;
      }
      // Reading the rules reconciles everything when they are new to this
      // process or have changed, which covers any pass.
      if (this.#reconciles === before) {
        await this.#reconcile(rules, scope);
      }
      await this.#drain(rules, {});
    });
  }

  // Reconciles the watch rows now, whether or not the rules changed, and runs
  // what is due at once.
  reconcile(): Promise<void> {
    return this.#enqueue(async () => {
      this.#reconciled = undefined;
      let rules = await this.#rules();
      if (rules) {
        await this.#drain(rules, {});
      }
    });
  }

  // Whether writes are landing: a change came within the last moments, and
  // either one is waiting to be matched or the one before it came within the
  // same span. The second keeps a stream of writes slow between the moment a
  // drain takes the changes that wait and the moment the next one comes,
  // while one write on its own is refreshed at full width.
  #writesLanding(): boolean {
    let now = Date.now();
    return (
      now - this.#lastArrival < WRITES_LAND_FOR_MS &&
      (this.#arrived.length > 0 ||
        this.#lastArrival - this.#arrivalBefore < WRITES_LAND_FOR_MS)
    );
  }

  // Takes the changes of one write: marks the owners they concern and runs
  // what is due at once. `removed` are cards that no longer exist.
  //
  // A step takes every change that has arrived by the time it starts, not
  // only its own, and one drain refreshes what they all made due. So the
  // writes that land while a drain is running are matched together when it
  // ends and their owners are refreshed once, not once a write. The step
  // queued for a change another step took finds nothing left to do, and it
  // runs after that step, so its caller is still answered only once the
  // change's owners are current.
  //
  // `tag`, when given, stands for the write the change came from: while the
  // step that takes the change runs, it is among `stepTags`, so what the step
  // announces can be kept for that write's writer.
  changed(
    facts: ChangeFact[],
    removed: string[] = [],
    tag?: object,
  ): Promise<void> {
    let own = { facts, removed, tag };
    this.#arrived.push(own);
    this.#arrivalBefore = this.#lastArrival;
    this.#lastArrival = Date.now();
    return this.#enqueue(async () => {
      // Without the queue each step runs beside the others, with its own
      // change alone.
      let taken = this.serial
        ? this.#arrived.splice(0)
        : this.#arrived.splice(this.#arrived.indexOf(own), 1);
      if (taken.length === 0) {
        return;
      }
      this.typeSizes.note(taken.flatMap((change) => change.facts));
      let rules: Rules | undefined;
      try {
        rules = await this.#rules();
      } catch (error) {
        // The steps queued for the other changes take them up themselves.
        this.#arrived.unshift(...taken.filter((change) => change !== own));
        this.#owe([own], error);
        return;
      }
      if (!rules) {
        return;
      }
      if (pausing()) {
        await pause('step.taken', {
          who: this,
          urls: taken.flatMap((change) => change.facts.map((f) => f.url)),
        });
      }
      this.#stepTags = taken.flatMap((change) =>
        change.tag ? [change.tag] : [],
      );
      try {
        await this.#step(rules, taken);
      } finally {
        this.#stepTags = [];
      }
    });
  }

  // The tags of the changes the step now running took. Empty outside such a
  // step, as for a period's refresh.
  get stepTags(): object[] {
    return this.#stepTags;
  }
  #stepTags: object[] = [];

  async #step(rules: Rules, given: Change[]): Promise<void> {
    // What earlier steps could not match goes first, with what this one took.
    let owing = this.#owed.length > 0;
    let taken = [...this.#owed.splice(0), ...given];
    // One change that cannot be matched does not keep the others from
    // being matched, or what is due from being refreshed. A change that
    // fails is owed to the next step (see `#owe`).
    let failed: Change[] = [];
    let failure: unknown;
    let stepStart = performance.now();
    for (let change of taken) {
      try {
        // Again, inside the queue: a refresh in flight when the card was
        // deleted may have stored a value for it since.
        await removeOwners(this.#host.run, change.removed);
        await this.#owners(rules, change.facts);
      } catch (error) {
        failed.push(change);
        failure ??= error;
      }
    }
    let ownersMs = since(stepStart);
    try {
      await this.#match(
        rules,
        taken.flatMap((change) => change.facts),
      );
    } catch (error) {
      // The marks are one statement for all of them, so all are owed.
      failed = taken;
      failure ??= error;
    }
    if (failed.length > 0) {
      this.#owe(failed, failure);
    } else if (owing) {
      this.#owedFailures = 0;
    }
    profileMark('step.matched', {
      changes: taken.length,
      facts: taken.reduce((n, change) => n + change.facts.length, 0),
      ownersMs,
      matchMs: since(stepStart) - ownersMs,
    });
    await this.#drain(rules, {});
    profileMark('step.drained', { ms: since(stepStart) });
  }

  // Takes up fields of these rules that were made due from outside a change:
  // each rule is given its timer or runs now, by its lag.
  due(ruleIds: string[]): Promise<void> {
    return this.#enqueue(async () => {
      let rules = await this.#rules();
      if (!rules) {
        return;
      }
      for (let id of ruleIds) {
        let rule = rules.get(id);
        if (rule) {
          this.#marked(rules, rule);
        }
      }
      await this.#drain(rules, {});
    });
  }

  // Brings an owner's fields up to date now, whatever their lag, after first
  // bringing up every field they read, lowest level first. Returns the
  // owner's filled values.
  async readFresh(
    ownerUrl: string,
    fields?: string[],
  ): Promise<Record<string, unknown>> {
    return (await this.readFreshCounted(ownerUrl, fields)).values;
  }

  // The same, answering also how many fields a refresh was run for: the
  // owner's and those beneath them.
  readFreshCounted(
    ownerUrl: string,
    fields?: string[],
  ): Promise<{ values: Record<string, unknown>; refreshed: number }> {
    return this.#enqueue(async () => {
      let ranBefore = this.counters.refreshes;
      let { run, realmURL } = this.#host;
      let rules = await this.#rules();
      if (rules) {
        let watching = new Set(await rulesWatching(run, ownerUrl));
        let tops = [...rules.values()].filter(
          (rule) =>
            watching.has(rule.id) && (!fields || fields.includes(rule.field)),
        );
        let beneath = new Set<string>();
        let walk = (rule: DerivedFieldRule) => {
          for (let id of rule.reads) {
            let lower = rules!.get(id);
            if (lower && !beneath.has(id)) {
              beneath.add(id);
              walk(lower);
            }
          }
        };
        tops.forEach(walk);
        let only = new Map<string, string>();
        for (let rule of tops) {
          if (!beneath.has(rule.id)) {
            only.set(rule.id, ownerUrl);
          }
        }
        // A read is one of the things that runs a failed field again: the
        // owner's own, and those of every rule beneath them.
        let asOf = await databaseNow(run);
        await markFailed(run, realmURL, {
          ownerUrl,
          fields: tops.map((rule) => rule.field),
          ruleIds: [...beneath],
        });
        await this.#drain(rules, {
          run: new Set([...beneath, ...tops.map((rule) => rule.id)]),
          only,
        });
        // Everything beneath has run, so what was behind when the read began
        // and is not due now is behind nothing.
        let caughtUp = await clearBehind(
          run,
          realmURL,
          {
            ownerUrl,
            fields: tops.map((rule) => rule.field),
            ruleIds: [...beneath],
          },
          asOf,
        );
        // The owner is named too: another tab holding it shows it as behind
        // until it hears otherwise, and a refresh that found its value
        // unchanged commits nothing that would tell it. The event carries the
        // states, so no tab reads the card for it.
        if (caughtUp.length > 0 && this.#host.announceDue) {
          await this.#host.announceDue(caughtUp);
        }
      }
      let values = (await valuesFor(run, realmURL, [ownerUrl])).get(ownerUrl);
      return {
        values: Object.fromEntries(
          Object.entries(values ?? {}).filter(
            ([field]) => !fields || fields.includes(field),
          ),
        ),
        refreshed: this.counters.refreshes - ranBefore,
      };
    });
  }

  // `pending` counts the fields the realm owes a refresh it will run by
  // itself; a field due that only a fresh read refreshes is counted under
  // `behind`. Without `rules` every due field is taken to be owed.
  async status(rules?: Rules): Promise<DerivedFieldsStatus> {
    let counts = await watchStatus(this.#host.run, this.#host.realmURL);
    let refreshing = rules ? selfRefreshing(rules.values()) : undefined;
    let total = { watches: 0, pending: 0, errored: 0, behind: 0 };
    let byRule: Record<string, RuleStatus> = {};
    for (let [id, count] of counts) {
      let status: RuleStatus;
      if (
        !refreshing ||
        !rules!.has(id) ||
        refreshedByItself(refreshing, id, true)
      ) {
        status = {
          watches: count.watches,
          pending: count.pending,
          errored: count.errored,
          behind: count.behind,
          oldestPending: count.oldestPending,
        };
      } else {
        // Only a fresh read refreshes these, except a field never computed
        // of a rule that is filled once without being asked.
        let owed = refreshedByItself(refreshing, id, false)
          ? count.pendingUncomputed
          : 0;
        status = {
          watches: count.watches,
          pending: owed,
          errored: count.errored,
          behind: count.behind + count.pending - owed,
          oldestPending: owed > 0 ? count.oldestPendingUncomputed : null,
        };
      }
      byRule[id] = status;
      total.watches += status.watches;
      total.pending += status.pending;
      total.errored += status.errored;
      total.behind += status.behind;
    }
    return { ...total, rules: byRule };
  }

  // -- owners ---------------------------------------------------------------

  // A card of a type that has rules owns a watch for each. It gets them when
  // it is first indexed, and a change to a field its key or its transform
  // reads moves the key and makes the field due.
  async #owners(rules: Rules, facts: ChangeFact[]): Promise<void> {
    for (let rule of rules.values()) {
      let reads = new Set(
        [...rule.ownerPaths, ...rule.ownerReads].map((p) => p.split('.')[0]),
      );
      let owners = facts
        .filter(
          (fact) =>
            fact.new &&
            fact.types.includes(rule.ownerType) &&
            ownerReadNow(rule, fact) &&
            (fact.kind === 'create' ||
              (fact.kind === 'update' &&
                fact.changed.some((name) => reads.has(name)))),
        )
        .map((fact) => ({ url: fact.url, key: ownerKey(rule, fact.new) }));
      if (
        (await upsertOwners(
          this.#host.run,
          this.#host.realmURL,
          rule,
          owners,
        )) > 0
      ) {
        this.#marked(rules, rule);
      }
    }
  }

  // -- matching -------------------------------------------------------------

  // Marks the owners each change concerns: by key, then by interest, then by
  // threshold. One statement a rule, or a read and a write for a rule whose
  // test needs each owner's own values.
  async #match(rules: Rules, facts: ChangeFact[]): Promise<void> {
    let { run, realmURL } = this.#host;
    let today = this.today();
    // Owners with a field these changes made due that waits: for its period,
    // for a read, or for the rule above it.
    let waiting = new Set<string>();
    let newlyDue: { rule: DerivedFieldRule; ownerUrls: string[] }[] = [];
    // Each rule's marks are rows of its own, so the rules are marked side by
    // side rather than one database round trip after another.
    await Promise.all(
      [...rules.values()].map(async (rule) => {
        let hits = facts.filter(
          (fact) =>
            fact.types.includes(rule.queriedType!) &&
            touches(rule, fact) &&
            matchedNow(rule, fact),
        );
        if (hits.length === 0) {
          return;
        }
        let keyed = rule.joinKeys.length > 0;
        let perOwner =
          (rule.limit !== undefined && !!rule.sort) ||
          (!!rule.filter && !rule.usesToday && filterNeedsOwner(rule));
        // The keys a change reaches: every one the card holds, as it was or
        // as it is, or only those whose own items of a list changed.
        let keysOf = (fact: ChangeFact) => {
          let reached = [
            ...new Set([
              ...reachedKeys(rule, fact.old),
              ...reachedKeys(rule, fact.new),
            ]),
          ];
          let own = changedKeys(rule, fact);
          if (!own) {
            return reached;
          }
          this.counters.byItems += reached.length - own.length;
          return own;
        };
        let marked = nothingMarked;

        if (!perOwner) {
          if (!keyed) {
            // The filter binds nothing of the owner, so one test stands for
            // every owner.
            let wake = hits.some((fact) => interested(rule, {}, fact, today));
            this.counters[wake ? 'woken' : 'byInterest'] += hits.length;
            if (wake) {
              marked = await markRule(run, realmURL, rule.id);
            }
          } else {
            let keys = new Set<string>();
            for (let fact of hits) {
              for (let key of keysOf(fact)) {
                if (interested(rule, ownerOfKey(rule, key), fact, today)) {
                  keys.add(key);
                  this.counters.woken++;
                } else {
                  this.counters.byInterest++;
                }
              }
            }
            marked = await markKeys(run, realmURL, rule.id, [...keys]);
          }
        } else {
          let byFact = hits.map((fact) => ({
            fact,
            keys: keyed ? new Set(keysOf(fact)) : undefined,
          }));
          let watches = await candidates(
            run,
            realmURL,
            rule.id,
            keyed
              ? [...new Set(byFact.flatMap((f) => [...f.keys!]))]
              : undefined,
          );
          let wake: string[] = [];
          for (let watch of watches) {
            let woken = false;
            for (let { fact, keys } of byFact) {
              if (keys && !keys.has(watch.keyValue ?? '')) {
                continue;
              }
              // An owner whose row cannot be read is woken, as the kernel
              // wakes one it cannot test.
              if (!watch.ownerDoc) {
                woken = true;
              } else if (!interested(rule, watch.ownerDoc, fact, today)) {
                this.counters.byInterest++;
              } else if (!reachesPage(rule, watch, fact)) {
                this.counters.byThreshold++;
              } else {
                woken = true;
              }
              if (woken) {
                this.counters.woken++;
                break;
              }
            }
            if (woken) {
              wake.push(watch.ownerUrl);
            }
          }
          marked = await markOwners(run, realmURL, rule.id, wake);
        }
        if (tracing) {
          trace('mark', {
            who: this.traceName,
            field: rule.field,
            facts: hits.map((f) => ({
              url: f.url.split('/').slice(-2).join('/'),
              kind: f.kind,
              old: f.old ? reachedKeys(rule, f.old) : null,
              new: f.new ? reachedKeys(rule, f.new) : null,
              changed: f.changed,
            })),
            marked: marked.marked,
          });
        }
        if (marked.marked > 0) {
          this.#marked(rules, rule);
        }
        if (rule.lag.kind !== 'zero') {
          marked.newlyDue.forEach((url) => {
            waiting.add(url);
            this.#announcedDue.add(`${url}\n${rule.field}`);
          });
        }
        if (marked.newlyDue.length > 0) {
          newlyDue.push({ rule, ownerUrls: marked.newlyDue });
        }
      }),
    );
    // The fields behind them are marked one rule after another: two rules
    // can be read by the same field, whose rows are then marked once.
    for (let { rule, ownerUrls } of newlyDue) {
      (await this.#behind(rules, rule, ownerUrls)).forEach((url) =>
        waiting.add(url),
      );
    }
    if (waiting.size > 0 && this.#host.announceDue) {
      // Not waited for here, so the refreshes that run at once start no
      // later for it. `settled` still waits for it.
      let sent = this.#host
        .announceDue([...waiting])
        .catch((error) =>
          this.#host.logError(
            `Derived fields could not announce the fields newly due in ${realmURL}`,
            error,
          ),
        );
      this.#working.add(sent);
      let done = () => this.#working.delete(sent);
      sent.then(done, done);
    }
  }

  // Fields of `rule` on these cards were just marked, due or behind, and
  // nothing refreshes them until they are read. Each field that waits for a
  // read and reads them is then behind, and so is each such field above it:
  // the kernel's walk from a marked field to its readers, taken through the
  // readers it leaves to the read. Marked here, once, so a read of a card
  // finds it in the card's own watch row. Returns the owners newly behind.
  async #behind(
    rules: Rules,
    rule: DerivedFieldRule,
    ownerUrls: string[],
    seen = new Set<string>(),
  ): Promise<string[]> {
    if (
      ownerUrls.length === 0 ||
      seen.has(rule.id) ||
      (rule.lag.kind !== 'read' && rule.lag.kind !== 'downstream')
    ) {
      return [];
    }
    seen.add(rule.id);
    let readers = [...rules.values()].filter(
      (reader) => reader.lag.kind === 'read' && reader.reads.includes(rule.id),
    );
    if (readers.length === 0) {
      return [];
    }
    let { run, realmURL } = this.#host;
    let cards = await indexedCards(run, realmURL, ownerUrls);
    let newly: string[] = [];
    for (let reader of readers) {
      let read = [...cards.values()].filter((card) =>
        card.types.includes(reader.queriedType!),
      );
      if (read.length === 0) {
        continue;
      }
      let marked = await markBehindKeys(
        run,
        realmURL,
        reader.id,
        reader.joinKeys.length > 0
          ? [...new Set(read.flatMap((card) => reachedKeys(reader, card.doc)))]
          : undefined,
      );
      newly.push(
        ...marked.newly,
        ...(await this.#behind(rules, reader, marked.newly, seen)),
      );
    }
    return newly;
  }

  // A rule has fields newly due. One that refreshes at once runs in the drain
  // that follows. One with a period is given its timer. A downstream field is
  // not refreshed for its own sake: it makes each rule that reads it due to
  // pull it, by that reader's lag.
  #marked(
    rules: Rules,
    rule: DerivedFieldRule,
    seen = new Set<string>(),
  ): void {
    if (seen.has(rule.id)) {
      return;
    }
    seen.add(rule.id);
    if (rule.lag.kind === 'period') {
      this.#timer(rule.id, rule.lag.ms);
    } else if (rule.lag.kind === 'downstream') {
      for (let reader of rules.values()) {
        if (reader.reads.includes(rule.id)) {
          this.#marked(rules, reader, seen);
        }
      }
    }
  }

  // One timer a rule: the first mark starts it and every mark until it fires
  // rides it, so a burst is one refresh and its last change is in it.
  #timer(ruleId: string, ms: number): void {
    if (this.#timers.has(ruleId) || this.#stopped) {
      return;
    }
    if (this.#draining.has(ruleId)) {
      this.#heldTimers.add(ruleId);
      return;
    }
    let timer = setTimeout(() => {
      this.#timers.delete(ruleId);
      this.#enqueue(async () => {
        let rules = await this.#rules();
        if (rules) {
          await this.#drain(rules, { run: new Set([ruleId]) });
        }
      }).catch((error: unknown) =>
        this.#host.logError(
          `Derived fields could not refresh ${ruleId} in ${this.#host.realmURL} when its period passed`,
          error,
        ),
      );
    }, ms);
    timer.unref?.();
    this.#timers.set(ruleId, timer);
  }

  // -- refresh --------------------------------------------------------------

  // Runs everything that is due, lowest level first, each field once. The
  // values one level produces are stored in one commit, and then matched as
  // changes, which is what makes the level above due.
  async #drain(rules: Rules, options: DrainOptions): Promise<void> {
    // The rules whose due fields run here: those that refresh at once, those
    // asked for, and each downstream rule that one of them reads.
    let active = new Set<string>(options.run ?? []);
    for (let rule of rules.values()) {
      if (rule.lag.kind === 'zero') {
        active.add(rule.id);
      }
    }
    for (let grew = true; grew; ) {
      grew = false;
      for (let reader of rules.values()) {
        if (!active.has(reader.id)) {
          continue;
        }
        for (let id of reader.reads) {
          if (rules.get(id)?.lag.kind === 'downstream' && !active.has(id)) {
            active.add(id);
            grew = true;
          }
        }
      }
    }

    // A field that waits for a read is still filled once without being asked,
    // when its watch is first made: otherwise it is empty in every plain read
    // until somebody asks for it fresh. So the rules that wait for a read
    // run here too, for the watches that have never been computed and no
    // others, and so do the downstream rules they read. After that the field
    // is left to the reads that ask for it. The kernel this follows leaves
    // such a field empty until its first read.
    let first = new Set<string>();
    for (let rule of rules.values()) {
      if (rule.lag.kind === 'read' && !active.has(rule.id)) {
        first.add(rule.id);
      }
    }
    for (let grew = true; grew; ) {
      grew = false;
      for (let id of [...first]) {
        for (let lower of rules.get(id)!.reads) {
          if (
            rules.get(lower)?.lag.kind === 'downstream' &&
            !active.has(lower) &&
            !first.has(lower)
          ) {
            first.add(lower);
            grew = true;
          }
        }
      }
    }

    let whole = [...active].filter((ruleId) => !options.only?.has(ruleId));
    for (let ruleId of whole) {
      this.#draining.set(ruleId, (this.#draining.get(ruleId) ?? 0) + 1);
    }
    try {
      await this.#rounds(rules, active, options, first);
    } finally {
      for (let ruleId of whole) {
        let left = (this.#draining.get(ruleId) ?? 1) - 1;
        if (left > 0) {
          this.#draining.set(ruleId, left);
        } else {
          this.#draining.delete(ruleId);
        }
      }
    }
    // A mark that arrived for a period rule while this drain was running it
    // started no timer. If the drain had read past it, the field is still
    // due, and its period starts now.
    let held = [...this.#heldTimers].filter((id) => !this.#draining.has(id));
    if (held.length > 0) {
      held.forEach((id) => this.#heldTimers.delete(id));
      let status = await watchStatus(this.#host.run, this.#host.realmURL);
      for (let id of held) {
        let rule = rules.get(id);
        if (rule?.lag.kind === 'period' && (status.get(id)?.pending ?? 0) > 0) {
          this.#timer(id, rule.lag.ms);
        }
      }
    }
  }

  async #rounds(
    rules: Rules,
    active: Set<string>,
    options: DrainOptions,
    // Rules that run only for the watches never computed.
    first = new Set<string>(),
  ): Promise<void> {
    // The commits of every level are announced together once the refresh is
    // over, as one event naming every owner any level moved: a tab reads each
    // of them once, at its final value, rather than once a level. The fields
    // that settled unchanged are still announced in their level (see
    // `quiet`), since nothing else tells a tab showing them as due to stop.
    let commits: PatchRowsResult[] = [];
    let announceStored = this.#host.announceStored;
    try {
      await this.#roundsStoring(
        rules,
        active,
        options,
        first,
        announceStored ? commits : undefined,
      );
    } finally {
      if (announceStored && commits.length > 0) {
        try {
          announceStored.call(this.#host, commits);
        } catch (error) {
          this.#host.logError(
            `Derived fields could not announce the fields it refreshed in ${this.#host.realmURL}`,
            error,
          );
        }
      }
    }
  }

  async #roundsStoring(
    rules: Rules,
    active: Set<string>,
    options: DrainOptions,
    first: Set<string>,
    // Given, each level's commit is added here rather than announced.
    commits: PatchRowsResult[] | undefined,
  ): Promise<void> {
    let { run, realmURL } = this.#host;
    let ruleIds = [...active, ...first];
    let done = new Set<string>();
    let id = (watch: WatchRow) => `${watch.ownerUrl}\n${watch.field}`;
    // Each round runs one level, and a level's values can only make higher
    // levels due, so the rounds are bounded by the number of levels.
    for (let round = 0; round <= rules.size; round++) {
      let roundStart = performance.now();
      let level_ = {
        queries: 0,
        queryMs: 0,
        transforms: 0,
        transformMs: 0,
        // When, from the level's start, the last search and the last
        // transform ended.
        searchesEndMs: 0,
        transformsEndMs: 0,
        start: performance.now(),
      };
      this.#levelStats = level_;
      let due = (await pendingWatches(run, realmURL, ruleIds)).filter(
        (watch) => {
          let rule = rules.get(watch.ruleId);
          let only = options.only?.get(watch.ruleId);
          return (
            rule !== undefined &&
            rule.field === watch.field &&
            !done.has(id(watch)) &&
            (only === undefined || only === watch.ownerUrl) &&
            (!first.has(watch.ruleId) || !watch.computed)
          );
        },
      );
      if (due.length === 0) {
        return;
      }
      if (round === 0) {
        this.counters.drains++;
      }
      let level = Math.min(...due.map((w) => rules.get(w.ruleId)!.level));
      let batch = due.filter((w) => rules.get(w.ruleId)!.level === level);
      if (pausing()) {
        await pause('refresh.read', { who: this });
      }
      let generation = await currentGeneration(run, realmURL);
      if (tracing) {
        trace('read', {
          who: this.traceName,
          generation,
          batch: batch.map(
            (w) =>
              `${w.ownerUrl.split('/').slice(-2).join('/')} ${w.field} noted=${w.markedGeneration}`,
          ),
        });
      }
      if (pausing()) {
        await pause('refresh.generation', { who: this });
      }
      let readMs = since(roundStart);

      let values: FilledValue[] = [];
      let settled: Settled[] = [];
      let moved = new Map<string, { watch: WatchRow; value: unknown }>();
      // The refreshes that found the value the watch held when it was read
      // as due, with what each would store.
      let unchanged = new Map<string, FilledValue>();
      let atOnce = () =>
        this.#writesLanding()
          ? QUERIES_AT_ONCE_WHILE_WRITES_LAND
          : QUERIES_AT_ONCE;
      // The searches of this level, by query. Fields that ask the same
      // question of the index, of one owner or of several, are answered by
      // one search: they run in the same level, against the same index.
      let searches: Searches = {
        found: new Map(),
        definitions: new Map(),
        unions: new Map(),
        today: this.today(),
      };
      // The owners of each rule searched once for many owners.
      for (let watch of batch) {
        let rule = rules.get(watch.ruleId)!;
        let key = unionKey(rule);
        if (
          key === undefined ||
          !watch.ownerDoc ||
          rule.ownerPaths.some((path) => get(watch.ownerDoc!, path) == null) ||
          !unionOwner(rule, watch.ownerDoc as Doc)
        ) {
          continue;
        }
        let union = searches.unions.get(key);
        if (!union) {
          union = { rule, owners: new Map() };
          searches.unions.set(key, union);
        }
        union.owners.set(watch.ownerUrl, watch.ownerDoc as Doc);
      }
      await inBatches(batch, atOnce, async (watch) => {
        done.add(id(watch));
        let rule = rules.get(watch.ruleId)!;
        // An owner with no readable row is left due. It is picked up when
        // its row is.
        if (!watch.ownerDoc) {
          return;
        }
        this.counters.refreshes++;
        let validUntil = rule.readsToday ? searches.today + 1 : null;
        try {
          let { value, threshold } = await this.#evaluate(
            rule,
            watch,
            searches,
          );
          if (pausing()) {
            await pause('refresh.searched', {
              who: this,
              ownerUrl: watch.ownerUrl,
              field: watch.field,
            });
          }
          let filled: FilledValue = {
            ownerUrl: watch.ownerUrl,
            field: watch.field,
            ruleId: rule.id,
            fingerprint: rule.fingerprint,
            keyValue: watch.keyValue,
            value,
            computedGeneration: generation,
            threshold,
            noted: watch.markedGeneration,
            validUntil,
          };
          if (tracing) {
            trace('computed', {
              who: this.traceName,
              owner: watch.ownerUrl.split('/').slice(-2).join('/'),
              field: watch.field,
              noted: watch.markedGeneration,
              generation,
              was: watch.value,
              value,
            });
          }
          moved.set(id(watch), { watch, value });
          if (watch.computed && same(watch.value, value)) {
            unchanged.set(id(watch), filled);
            settled.push({
              ownerUrl: watch.ownerUrl,
              field: watch.field,
              clear: true,
              generation,
              threshold,
              error: null,
              noted: watch.markedGeneration,
              value: watch.value,
              validUntil,
            });
          } else {
            values.push(filled);
          }
        } catch (error) {
          // As the kernel does: the reason is kept, the value stays, and the
          // field is no longer due. It runs again when a change matches it,
          // when its rule changes, or when it is read. Left due, a rule that
          // always fails would run on every save to the realm.
          this.counters.failed++;
          settled.push({
            ownerUrl: watch.ownerUrl,
            field: watch.field,
            clear: true,
            generation: null,
            threshold: null,
            error: {
              message: String((error as Error)?.message ?? error),
              generation,
            },
            noted: watch.markedGeneration,
            validUntil,
          });
        }
      });

      let batchMs = since(roundStart) - readMs;
      if (pausing()) {
        await pause('refresh.store', { who: this });
      }
      let settleStart = performance.now();
      // A value another refresher stored since this one read the watch is
      // not the value this refresh compared with, so "unchanged" no longer
      // says the kept value is right. Those are stored like any other.
      let applied = new Set(await settleWatches(run, settled));
      if (tracing && settled.length > 0) {
        trace('settled', {
          who: this.traceName,
          applied: [...applied].map((k) =>
            k.split('/').slice(-2).join('/').replace('\n', ' '),
          ),
        });
      }
      let settleMs = since(settleStart);
      // Fields a tab may hold as due that settled here without a commit:
      // unchanged, or failed. Their owners' states are sent again, so a tab
      // stops showing them as due, or shows the error. A field that waits is
      // shown as due from the moment it is marked, by an event or by the
      // card's own read, so each one settled here is announced. One that
      // refreshes at once is announced only when an event named it as due.
      let waits = new Set(
        batch
          .filter((watch) => rules.get(watch.ruleId)?.lag.kind !== 'zero')
          .map(id),
      );
      let quiet = new Set<string>();
      for (let entry of settled) {
        let key = `${entry.ownerUrl}\n${entry.field}`;
        let named = this.#announcedDue.delete(key);
        if (applied.has(key) && (named || waits.has(key))) {
          quiet.add(entry.ownerUrl);
        }
      }
      if (quiet.size > 0 && this.#host.announceDue) {
        try {
          await this.#host.announceDue([...quiet]);
        } catch (error) {
          this.#host.logError(
            `Derived fields could not announce the fields it settled in ${realmURL}`,
            error,
          );
        }
      }
      let storeStart = performance.now();
      for (let [key, filled] of unchanged) {
        if (!applied.has(key)) {
          values.push(filled);
        }
      }

      let facts: ChangeFact[] = [];
      if (values.length > 0) {
        let { stored, expressions, result } = await this.#host.storeFilled(
          values,
          commits ? { announce: false } : undefined,
        );
        // A live query's value moves no index row, and is announced with
        // the refresh all the same.
        if (
          commits &&
          (result.committed ||
            stored.some((value) => isStandIn(value.ownerUrl)))
        ) {
          commits.push(result);
        }
        if (tracing) {
          trace('stored', {
            who: this.traceName,
            commit: result.generation,
            asked: values.map(
              (v) =>
                `${v.ownerUrl.split('/').slice(-2).join('/')} ${v.field} gen=${v.computedGeneration} noted=${v.noted}`,
            ),
            stored: stored.map(
              (v) => `${v.ownerUrl.split('/').slice(-2).join('/')} ${v.field}`,
            ),
          });
        }
        this.counters.valueCommits++;
        this.counters.stored += stored.length;
        for (let value of stored) {
          this.#announcedDue.delete(`${value.ownerUrl}\n${value.field}`);
          let { watch } = moved.get(`${value.ownerUrl}\n${value.field}`)!;
          // The owner's own expressions that read the field were evaluated
          // again in the same commit, and moved with it.
          let evaluated = expressions?.get(watch.ownerUrl) ?? {};
          facts.push({
            url: watch.ownerUrl,
            types: watch.ownerTypes,
            kind: 'refresh',
            changed: [watch.field, ...Object.keys(evaluated)],
            old: { ...watch.ownerDoc, [watch.field]: watch.value },
            new: {
              ...watch.ownerDoc,
              ...evaluated,
              [watch.field]: value.value ?? null,
            },
          });
        }
      }
      let storeMs = since(storeStart);
      let matchStart = performance.now();
      if (pausing()) {
        await pause('refresh.stored', {
          who: this,
          urls: facts.map((fact) => fact.url),
        });
      }
      if (facts.length > 0) {
        await this.#match(rules, facts);
      }
      profileMark('drain.level', {
        round,
        level,
        due: due.length,
        batch: batch.length,
        rules: new Set(batch.map((w) => w.ruleId)).size,
        readMs,
        batchMs,
        ...{ ...level_, start: undefined },
        ...profileTake(),
        settleMs,
        storeMs,
        stored: values.length,
        matchMs: since(matchStart),
        totalMs: since(roundStart),
      });
    }
  }

  // What a rule gives for one owner, read from the index as it is now.
  async #evaluate(
    rule: DerivedFieldRule,
    watch: WatchRow,
    searches: Searches,
  ): Promise<{
    value: unknown;
    threshold: { score: unknown; members: number } | null;
  }> {
    let owner = watch.ownerDoc as Doc;
    if (rule.ownerPaths.some((path) => get(owner, path) == null)) {
      return { value: null, threshold: null };
    }
    let runner = this.#host.transforms();
    if (rule.transform !== undefined && !runner) {
      throw new Error(
        'the rule has a transform and this realm has nothing to run transforms with',
      );
    }
    // The level's day, so the filter, the transform and the day recorded
    // with the value are one day even across midnight.
    let today = searches.today;
    this.onQuery?.(rule.id, watch.ownerUrl);
    let stats = this.#levelStats;
    let queryStart = performance.now();
    let unionAt = unionKey(rule);
    let union =
      unionAt === undefined ? undefined : searches.unions.get(unionAt);
    let docs: Doc[];
    let total: number;
    if (union && union.owners.size > 1 && union.owners.has(watch.ownerUrl)) {
      // One search for the rows of every owner of the rule due in this
      // level, sorted out here.
      if (!union.rows) {
        this.counters.queries++;
        union.rows = this.#host
          .search(
            unionQuery(union.rule, [...union.owners.values()], searches.today),
            searches.definitions,
          )
          .then(({ cards }) =>
            cards.map((card) => {
              let doc = docOfCard(card);
              return { doc, row: doc };
            }),
          );
      } else {
        this.counters.sharedQueries++;
      }
      docs = ownRows(rule, await union.rows, owner, searches.today);
      total = docs.length;
    } else {
      let query = refreshQuery(rule, owner, today);
      let key = JSON.stringify(query);
      let search = searches.found.get(key);
      if (!search) {
        this.counters.queries++;
        search = this.#host.search(query, searches.definitions);
        searches.found.set(key, search);
      } else {
        this.counters.sharedQueries++;
      }
      let found = await search;
      docs = found.cards.map(docOfCard);
      total = found.total;
    }
    if (stats) {
      stats.queries++;
      stats.queryMs += since(queryStart);
      stats.searchesEndMs = Math.max(stats.searchesEndMs, since(stats.start));
    }
    // A live query's value holds the total, which a card created or deleted
    // beyond the page moves, so the page's last score is not kept for it and
    // every change its filter is interested in makes it due.
    if (rule.standIn) {
      return {
        value: { ids: docs.map((doc) => String(doc.id)), total },
        threshold: null,
      };
    }
    let threshold =
      rule.limit !== undefined && rule.sort
        ? {
            score: docs.length
              ? (get(docs[docs.length - 1], rule.sort.by) ?? null)
              : null,
            members: docs.length,
          }
        : null;
    if (rule.transform === undefined) {
      return {
        value: rule.limit === undefined ? total : docs.length,
        threshold,
      };
    }
    let ctx: Ctx = {
      today: () => today,
      // Reading a linked card from a transform comes with the transform
      // runner that knows how to load one.
      link: () => undefined,
    };
    let transformStart = performance.now();
    let value = await runner!(
      rule.transform,
      ownItemsOnly(rule, selected(rule, docs), owner),
      owner,
      ctx,
    );
    if (stats) {
      stats.transforms++;
      stats.transformMs += since(transformStart);
      stats.transformsEndMs = Math.max(
        stats.transformsEndMs,
        since(stats.start),
      );
    }
    return { value: value ?? null, threshold };
  }
}

// One level's searches, by the query each answers, and the definitions they
// looked up.
interface Searches {
  found: Map<string, Promise<{ cards: CardResource[]; total: number }>>;
  definitions: LevelDefinitions;
  // The rules searched once for all their owners due in the level, by
  // `unionKey`, with the rows once searched.
  unions: Map<
    string,
    {
      rule: DerivedFieldRule;
      owners: Map<string, Doc>;
      rows?: Promise<{ doc: Doc; row: Doc }[]>;
    }
  >;
  today: number;
}

// Runs `work` for every item, as many at once as `atOnce` says each time one
// is about to start.
async function inBatches<T>(
  items: T[],
  atOnce: () => number,
  work: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  let running = 0;
  let failure: { error: unknown } | undefined;
  await new Promise<void>((resolve) => {
    let start = () => {
      while (
        !failure &&
        next < items.length &&
        running < Math.max(1, atOnce())
      ) {
        running++;
        work(items[next++])
          .catch((error: unknown) => {
            failure ??= { error };
          })
          .finally(() => {
            running--;
            start();
          });
      }
      if (running === 0 && (failure || next >= items.length)) {
        resolve();
      }
    };
    start();
  });
  if (failure) {
    throw failure.error;
  }
}
