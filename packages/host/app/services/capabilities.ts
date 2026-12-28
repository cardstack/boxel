import { registerDestructor } from '@ember/destroyable';
import type Owner from '@ember/owner';
import Service, { service } from '@ember/service';

import { buildWaiter } from '@ember/test-waiters';

import window from 'ember-window-mock';

import { TrackedMap } from 'tracked-built-ins';

import {
  CAPABILITY_CHECK_CAP,
  getCardDirectoryName,
  identifyCard,
  isResolvedCodeRef,
  rri,
  SupportedMimeType,
  type CapabilityAnswer,
  type CapabilityCheck,
  type GrantedPathsAnswer,
  type KeyReadiness,
  type ResolvedCodeRef,
} from '@cardstack/runtime-common';

import type MessageService from './message-service';
import type NetworkService from './network';
import type OperatorModeStateService from './operator-mode-state-service';
import type RealmService from './realm';
import type SecureWindowService from './secure-window';
import type SessionService from './session';
import type { SessionParticipant } from './session';

import type { CardDef } from '@cardstack/base/card-api';
import type { RealmEventContent } from '@cardstack/base/matrix-event';

// ============================================================================
// `@context.canInvoke(operation, target)` — may this session invoke this
// operation on this card, or create a card of this type?
//
// A card author asks it where they would otherwise render a control and let
// the refusal arrive after the click. It answers the way a template needs an
// answer: synchronously, from what this session already knows, with `undefined`
// while the realm is still being asked. The first read of a pair it has no
// answer for enrols the pair; the answer lands on a tracked cell and the
// template re-reads it.
//
// The answer is advisory and nothing may treat it as authorization. The realm
// decides again when the operation is invoked, against the state as it is then
// — so a `true` here is what the answer was a moment ago, not a promise about
// the call. Hiding a control on a `false` is the whole intent; skipping the
// call on a `true` is always available and always wrong.
//
// **Coalescing is what makes the endpoint worth having.** A list of thirty
// cards each gating three controls reads ninety pairs in one render pass, and
// ninety requests would cost more than rendering all ninety controls. So a
// read enrols rather than fetches, and the enrolments made in one pass go out
// together on the microtask that follows it — after the pass, because the
// answers are what the next render reads and writing them during this one is
// what a backtracking-rerender assertion is for.
//
// The realm caps how many pairs one request may carry, so a pass that enrols
// more than the cap goes out as more than one request. The client splits
// rather than being refused: the cap bounds the work per request, and a view
// larger than one request's worth is the view's business.
//
// **An answer follows its inputs.** What the realm answers depends on the
// target's stored values, the realm's policy and the caller's permissions, and
// any of them can change while a view is open. Two things keep an answer from
// outliving them. A realm's index event names the cards it changed, and every
// answer about one of them, or about any card when the realm's own config
// moved, is asked again at once. The policy card commonly lives in a realm
// this session cannot read, and a permission change broadcasts nothing a pair
// could be matched against, so neither reaches here as an event. For those, an
// answer older than `ANSWER_MAX_AGE_MS` is asked again by the next read of it,
// which is served the held answer meanwhile, so the control does not flicker.
//
// `@context.keyReadiness(operation, target)` rides on the same request, as a
// pair that also asks for readiness: whether a `callApi` would have the
// credentials it sends, and if not, what would fix it (`KeyReadiness`). It is
// coalesced, held and asked again exactly as `canInvoke` is. What changes it
// most often happens in the secure window — a key added, an operation
// approved — which the app learns about only by asking, so every readiness
// answer is asked again when the user comes back from that window. A change
// made in a secure window the app didn't open — a key shared from the key
// page in another tab — gives no such return, so any time the page takes
// focus, every readiness answer that has gone stale is asked again too. A
// card needs no focus handling of its own for either.
// ============================================================================

const waiter = buildWaiter('capabilities:check');

// How long a held answer is served before the next read of it asks again. The
// same five seconds the realm's compiled-policy cache holds a policy for
// without revalidating it, and the live search cache holds a result whose
// dependency it cannot see: it is the platform's staleness bound for what the
// signals miss. Asking sooner could only return what the realm itself is still
// answering from memory.
const ANSWER_MAX_AGE_MS = 5_000;

// An answer as a template reads it. `undefined` is "not known": the value a
// pair has while the realm is being asked, after a request that could not be
// answered, while the realm a card is in is being looked up, and forever where
// there is nothing to ask (an unsaved card, a URL that names no realm, a
// render).
type Held = boolean | undefined;

// What a pair names: a stored card, by the card or its URL, or a type a card
// would be created from, by its class.
type Target = CardDef | string | typeof CardDef;

interface Asked {
  realmURL: string;
  check: CapabilityCheck;
}

export default class CapabilitiesService
  extends Service
  implements SessionParticipant
{
  @service declare private messageService: MessageService;
  @service declare private network: NetworkService;
  @service declare private operatorModeStateService: OperatorModeStateService;
  @service declare private realm: RealmService;
  @service declare private secureWindow: SecureWindowService;
  @service declare private session: SessionService;

  // The answers, keyed by realm, operation and target together, because the
  // answer depends on all three. Tracked per key, so a pair that is answered
  // invalidates the templates that read that pair and no others. Written only
  // when an answer lands, never while a template is reading it: a read that
  // wrote here would dirty a value the same render had just consumed.
  #held: TrackedMap<string, boolean | KeyReadiness> = new TrackedMap();
  // When each held answer was given. Untracked: its age decides only whether
  // the next read asks again, never what a template shows.
  #answeredAt: Map<string, number> = new Map();
  // Every pair this session has asked about, so a realm event that changes
  // one can ask it again without a template having to read it first.
  #asked: Map<string, Asked> = new Map();
  // The pairs that have been asked about and not answered yet. Untracked for
  // the same reason as the answers, since a read is what adds to it.
  #asking: Set<string> = new Set();
  // Enrolled and not yet sent, per realm — the realm is what a request is
  // addressed to, so a view spanning two realms sends two.
  #enrolled: Map<string, Map<string, CapabilityCheck>> = new Map();
  // Whether a flush is scheduled and has not yet taken the enrolled pairs.
  // Cleared the moment it takes them, not when their requests answer, so a
  // pair enrolled while a request is in flight schedules a flush of its own.
  #scheduled = false;
  // The flush scheduled last, settled once its requests have answered.
  #flushed: Promise<void> = Promise.resolve();
  // Which session a request was asked for. A request that answers after the
  // session ended belongs to its caller, not to whoever signed in next.
  #generation = 0;
  #subscriptions: Map<string, () => void> = new Map();

  constructor(owner: Owner) {
    super(owner);
    this.session.register(this);
    let stopWatching = this.secureWindow.onReturn(() =>
      this.#askReadinessAgain(),
    );
    let focused = () => this.#askStaleReadinessAgain();
    window.addEventListener('focus', focused);
    registerDestructor(this, () => {
      this.#unsubscribe();
      stopWatching();
      window.removeEventListener('focus', focused);
    });
  }

  // May this session invoke `operation` on `target`?
  //
  // `target` is a saved card, its URL, or a card class. A card with no URL yet
  // is not something the realm can be asked about — there is no stored state
  // for a predicate to read — so it answers `undefined` and enrols nothing. A
  // class asks whether a card of that type may be created, or a query that
  // type declares run, in `opts.realm`, or where the call names no realm, in
  // the realm a class-scoped create lands in when it names none.
  canInvoke = (
    operation: string,
    target: Target,
    opts?: { realm?: string },
  ): Held => this.#read(operation, target, opts, false) as Held;

  // Would the `callApi` named by `operation` on `target` have the credentials
  // it sends, if this session invoked it from a card, and if not, what would
  // fix it? Answers as `canInvoke` does — synchronously, `undefined` while
  // the realm is being asked and in any render — on the same request.
  // `undefined` also where the realm has no readiness to give: a caller it
  // won't let invoke the operation, or a realm that sends no request to an
  // outside service.
  keyReadiness = (
    operation: string,
    target: Target,
    opts?: { realm?: string },
  ): KeyReadiness | undefined =>
    this.#read(operation, target, opts, true) as KeyReadiness | undefined;

  // Settles once the realm has answered `canInvoke` for this pair, for a
  // caller that decides something once, such as the format a card it just
  // created opens in, and wants that decision and every later read of the
  // pair to see the same answer. A pair already being asked about by an
  // earlier request may settle before that request answers, so a caller
  // reads `canInvoke` afterwards and treats `undefined` as no.
  async answered(
    operation: string,
    target: Target,
    opts?: { realm?: string },
  ): Promise<void> {
    if (this.canInvoke(operation, target, opts) === undefined) {
      await this.#flushed;
    }
  }

  #read(
    operation: string,
    target: Target,
    opts: { realm?: string } | undefined,
    readiness: boolean,
  ): boolean | KeyReadiness | undefined {
    if (!operation) {
      return undefined;
    }
    // Nothing is asked inside the dedicated prerender app, and nothing is
    // answered. That app authenticates as itself so it can render any card,
    // and its identity is not the identity of whoever is later served the HTML
    // it produces — so an answer resolved there would bake one session's
    // permissions into a rendering everyone reads. The live render that
    // follows the prerendered HTML asks for itself.
    if ((globalThis as any).__boxelPrerenderApp) {
      return undefined;
    }
    let asked = this.#pairFor(operation, target, opts);
    if (!asked) {
      return undefined;
    }
    if (readiness) {
      asked.check.readiness = true;
    }
    let key = keyFor(asked);
    // Read first, so a template that reads a pair before it is answered is
    // subscribed to the answer when it lands.
    let held = this.#held.get(key);
    // A pair the realm answered with nothing to hold — a readiness it has no
    // answer for — is asked again only once its answer is stale, like any
    // other.
    if (
      (held === undefined && !this.#answeredAt.has(key)) ||
      this.#isStale(key)
    ) {
      this.#ask(key, asked);
    }
    return held;
  }

  // Every answer is session-scoped: who is asking is half the question, and a
  // pair says nothing about who asked it. So the session's end drops them all,
  // along with any request still in flight for it, and the next read of any
  // pair asks again as whoever signed in next.
  resetState(): void {
    this.#generation++;
    this.#held.clear();
    this.#answeredAt.clear();
    this.#asked.clear();
    this.#asking.clear();
    this.#enrolled.clear();
    this.#unsubscribe();
  }

  #pairFor(
    operation: string,
    target: Target,
    opts: { realm?: string } | undefined,
  ): Asked | undefined {
    if (typeof target === 'function') {
      let ref = identifyCard(target);
      let realmURL =
        opts?.realm ?? this.operatorModeStateService.defaultCreateRealmURL;
      return ref && isResolvedCodeRef(ref) && realmURL
        ? { realmURL, check: { target: ref, operation } }
        : undefined;
    }
    let id = typeof target === 'string' ? target : target.id;
    if (!id) {
      return undefined;
    }
    let realmURL = this.realm.realmOf(rri(id));
    if (!realmURL) {
      // A realm this session has not learned about yet. A signed-out visitor's
      // page registers no realm of its own accord — a published site knows
      // only the base realm — so the card it shows is in a realm the realm
      // service has never been told of. `info()` looks that realm up in the
      // background, and reading it here subscribes the caller to the lookup,
      // so the read that follows finds the realm known and enrols the pair.
      // The check then needs no session: the realm answers an anonymous
      // caller for itself.
      this.realm.info(id);
      return undefined;
    }
    return { realmURL, check: { target: id, operation } };
  }

  #isStale(key: string): boolean {
    let answeredAt = this.#answeredAt.get(key);
    return (
      answeredAt === undefined || Date.now() - answeredAt >= ANSWER_MAX_AGE_MS
    );
  }

  #ask(key: string, asked: Asked): void {
    if (this.#asking.has(key)) {
      return;
    }
    this.#asking.add(key);
    this.#asked.set(key, asked);
    let pending = this.#enrolled.get(asked.realmURL);
    if (!pending) {
      pending = new Map();
      this.#enrolled.set(asked.realmURL, pending);
    }
    pending.set(key, asked.check);
    // One flush per pass, whatever enrolled during it. Scheduled on the
    // microtask queue rather than the run loop so it runs once the pass that
    // read these pairs has finished, and held under a waiter so a test settles
    // on the answers rather than on the render that has not got them yet.
    if (!this.#scheduled) {
      this.#scheduled = true;
      let token = waiter.beginAsync();
      this.#flushed = Promise.resolve()
        .then(() => this.#flush())
        .finally(() => waiter.endAsync(token));
    }
  }

  async #flush(): Promise<void> {
    // Taking the pairs and clearing the flag happen together, so anything
    // enrolled from here on schedules the next flush rather than waiting on a
    // request that will never carry it.
    this.#scheduled = false;
    let enrolled = [...this.#enrolled];
    this.#enrolled.clear();
    let generation = this.#generation;
    // Subscribed here rather than where a pair is read, since a read happens
    // during a render and a subscription is not something a render should be
    // registering.
    for (let [realmURL] of enrolled) {
      this.#subscribe(realmURL);
    }
    await Promise.all(
      enrolled.map(([realmURL, pending]) =>
        this.#send(realmURL, [...pending], generation),
      ),
    );
  }

  async #send(
    realmURL: string,
    pending: [string, CapabilityCheck][],
    generation: number,
  ): Promise<void> {
    for (let start = 0; start < pending.length; start += CAPABILITY_CHECK_CAP) {
      let chunk = pending.slice(start, start + CAPABILITY_CHECK_CAP);
      let answers = await this.#request(
        realmURL,
        chunk.map(([, check]) => check),
      );
      if (generation !== this.#generation) {
        // Asked for a session that has since ended. Its answers are about who
        // was signed in then, and nothing of this one's is waiting on them.
        return;
      }
      let now = Date.now();
      chunk.forEach(([key, asked], index) => {
        this.#asking.delete(key);
        // A request that failed leaves the pair unanswered rather than denied,
        // and free to be asked again by the next read of it. A denial would
        // hide a control the caller may well be able to use, when a realm that
        // could not answer has said nothing about whether they can. Nothing is
        // written for it, so the failure itself causes no re-render and no
        // retry loop: the next ask waits for something else to render.
        let answer = answers?.[index];
        if (answer) {
          this.#answeredAt.set(key, now);
          let value = asked.readiness ? answer.readiness : answer.allowed;
          if (value === undefined) {
            if (this.#held.has(key)) {
              this.#held.delete(key);
            }
          } else if (this.#held.get(key) !== value) {
            this.#held.set(key, value);
          }
        }
      });
    }
  }

  async #request(
    realmURL: string,
    checks: CapabilityCheck[],
  ): Promise<CapabilityAnswer[] | undefined> {
    try {
      return await this.#post(realmURL, checks);
    } catch {
      return undefined;
    }
  }

  // Asks the realm about each pair now, as the session's caller, and answers
  // in the order they were asked: for a caller that wants the answer at the
  // moment it asks rather than as a template reads it, such as a Realm Runner
  // script. Nothing is held, and no held answer is served. A list longer than
  // the realm's cap goes out as more than one request. A realm that doesn't
  // answer throws, since the caller has no later read to retry on.
  //
  // The answers are as advisory as `canInvoke`'s: the realm decides again
  // when the operation is invoked.
  async check(
    realmURL: string,
    checks: CapabilityCheck[],
  ): Promise<CapabilityAnswer[]> {
    let answers: CapabilityAnswer[] = [];
    for (let start = 0; start < checks.length; start += CAPABILITY_CHECK_CAP) {
      let chunk = checks.slice(start, start + CAPABILITY_CHECK_CAP);
      let answered = await this.#post(realmURL, chunk);
      if (answered.length !== chunk.length) {
        throw new Error(
          `${realmURL} answered ${answered.length} of the ${chunk.length} pairs of a capability check`,
        );
      }
      answers.push(...answered);
    }
    return answers;
  }

  // Under which paths this session may invoke `operation` on cards of `type`
  // in `realmURL`, asked now: for a create, the paths its cards may land
  // under. Undefined where the realm tells this session nothing about its
  // paths — to a caller who may not read it — or doesn't answer. As advisory
  // as `canInvoke`.
  async grantedPaths(
    realmURL: string,
    type: ResolvedCodeRef,
    operation: string,
  ): Promise<GrantedPathsAnswer['paths'] | undefined> {
    try {
      let response = await this.network.authedFetch(
        `${realmURL}_capabilities`,
        {
          method: 'POST',
          headers: {
            Accept: SupportedMimeType.JSON,
            'Content-Type': SupportedMimeType.JSON,
          },
          body: JSON.stringify({
            grantedPaths: [
              { type: { module: type.module, name: type.name }, operation },
            ],
          }),
        },
      );
      if (!response.ok) {
        return undefined;
      }
      let body = (await response.json()) as {
        grantedPaths?: GrantedPathsAnswer[];
      };
      return body.grantedPaths?.[0]?.paths;
    } catch {
      return undefined;
    }
  }

  // Whether `paths`, as `grantedPaths` answers them for a create, let the
  // card be created in some directory a caller can aim it at. A list that
  // names only files does not: a create is aimed at a directory, and the
  // realm names the file.
  grantsCreateDirectory(
    paths: GrantedPathsAnswer['paths'] | undefined,
  ): boolean {
    return (
      paths === 'every' ||
      (Array.isArray(paths) && paths.some((path) => path.endsWith('/')))
    );
  }

  // The directories a create of `type` may be aimed at under `paths`, as
  // `grantedPaths` answers them for a create: relative to the realm, each
  // with a trailing slash, and the realm root as ''. A grant names where a
  // card lands, which is beneath its type's directory in the directory the
  // create is aimed at, so a grant on that type directory is the directory
  // above it. A path that names one file is no directory to aim at.
  grantedCreateDirectories(
    paths: GrantedPathsAnswer['paths'] | undefined,
    type: ResolvedCodeRef,
  ): string[] {
    if (paths === 'every') {
      return [''];
    }
    if (!Array.isArray(paths)) {
      return [];
    }
    let typeDirectory = `${getCardDirectoryName(type)}/`;
    let aimedAt = paths
      .filter((path) => path.endsWith('/'))
      .map((path) =>
        path === typeDirectory
          ? ''
          : path.endsWith(`/${typeDirectory}`)
            ? path.slice(0, -typeDirectory.length)
            : path,
      );
    return [...new Set(aimedAt)];
  }

  async #post(
    realmURL: string,
    checks: CapabilityCheck[],
  ): Promise<CapabilityAnswer[]> {
    let response = await this.network.authedFetch(`${realmURL}_capabilities`, {
      method: 'POST',
      headers: {
        Accept: SupportedMimeType.JSON,
        'Content-Type': SupportedMimeType.JSON,
      },
      body: JSON.stringify({ checks }),
    });
    if (!response.ok) {
      // A script's error reaches the model as it is, and a proxy can answer
      // with a whole page, so only the start of the body is quoted.
      let detail = (await response.text().catch(() => '')).slice(0, 500);
      throw new Error(
        `${realmURL} did not answer the capability check: ${response.status} ${response.statusText}${detail ? ` ${detail}` : ''}`,
      );
    }
    let body = (await response.json()) as { checks?: CapabilityAnswer[] };
    if (!Array.isArray(body.checks)) {
      throw new Error(`${realmURL} answered the capability check with no list`);
    }
    return body.checks;
  }

  // Listen to a realm this session has asked about, once.
  #subscribe(realmURL: string): void {
    if (this.#subscriptions.has(realmURL)) {
      return;
    }
    this.#subscriptions.set(
      realmURL,
      this.messageService.subscribe(realmURL, (event) =>
        this.#onRealmEvent(realmURL, event),
      ),
    );
  }

  #unsubscribe(): void {
    for (let unsubscribe of this.#subscriptions.values()) {
      unsubscribe();
    }
    this.#subscriptions.clear();
  }

  // Ask again about every readiness pair, once the user is back from the
  // secure window. Whatever happened there reaches this page as no event, so
  // every answer it could have moved is asked again; the held ones stay in
  // place meanwhile.
  #askReadinessAgain(): void {
    for (let [key, asked] of this.#asked) {
      if (asked.check.readiness) {
        this.#ask(key, asked);
      }
    }
  }

  // Ask again about every readiness pair whose answer has gone stale, when
  // the page takes focus. Coming back from anywhere may follow a change made
  // elsewhere, and a template reads a pair again only when something else
  // re-renders it. A fresh answer is the one the realm would give anyway.
  #askStaleReadinessAgain(): void {
    for (let [key, asked] of this.#asked) {
      if (asked.check.readiness && this.#isStale(key)) {
        this.#ask(key, asked);
      }
    }
  }

  // Ask again about every pair an index event may have changed the answer to.
  //
  // A stored card's answer rests on its own stored values, so an event naming
  // the card asks again about it. A type's answer rests on its definition and
  // the realm's policy, which an event does not name pair by pair, so every
  // type pair in the realm is asked again on any of the realm's index events.
  // A change to the realm's own config can move the policy the realm names,
  // and an event that carries no list of what it changed can have changed
  // anything, so either asks again about the whole realm.
  //
  // The held answer stays in place until the new one lands, so a control does
  // not vanish and reappear while the realm is being asked.
  #onRealmEvent(realmURL: string, event: RealmEventContent): void {
    if (event.eventName !== 'index') {
      return;
    }
    if (event.indexType !== 'incremental' && event.indexType !== 'full') {
      return;
    }
    // A full index and a realm-wide incremental name nothing, so either may
    // have moved the config.
    let invalidations =
      event.indexType === 'incremental' && !('realmWide' in event)
        ? new Set(event.invalidations)
        : undefined;
    let configMoved =
      !invalidations ||
      invalidations.has(`${realmURL}realm`) ||
      invalidations.has(`${realmURL}realm.json`);
    for (let [key, asked] of this.#asked) {
      if (asked.realmURL !== realmURL) {
        continue;
      }
      let { target } = asked.check;
      if (
        configMoved ||
        typeof target !== 'string' ||
        invalidations!.has(target) ||
        invalidations!.has(`${target}.json`)
      ) {
        this.#ask(key, asked);
      }
    }
  }
}

function keyFor({ realmURL, check }: Asked): string {
  let { target, operation, readiness } = check;
  let named =
    typeof target === 'string'
      ? target
      : `type:${target.module}#${target.name}`;
  // Readiness is its own answer about the same pair.
  return `${realmURL}|${operation}|${named}${readiness ? '|readiness' : ''}`;
}
