import Service, { service } from '@ember/service';

import { tracked } from '@glimmer/tracking';

import { canonicalRealmIdentifier } from '../lib/realm-utils';

import type NetworkService from './network';
import type SessionService from './session';
import type { RealmEventContent } from '@cardstack/base/matrix-event';

export default class MessageService extends Service {
  @tracked listenerCallbacks: Map<string, ((ev: RealmEventContent) => void)[]> =
    new Map();
  @service declare private network: NetworkService;
  @service declare private session: SessionService;
  // App-scoped wiring, like RealmServerService.eventSubscribers: a service
  // registers once in its constructor, so logout leaves these in place.
  private firstSubscriptionListeners = new Set<(realm: string) => void>();
  // App-scoped too: hears every realm's events, subscribed to or not. A
  // direct writer's session room carries the `job` and `automation` events of
  // every realm they write, whether or not a view of the realm is open.
  private everyRealmListeners = new Set<(ev: RealmEventContent) => void>();
  // Per realm, how many events this tab has received. Monotonic, and never
  // reset: a reader compares two readings to learn whether an event arrived
  // between them.
  #eventCounts = new Map<string, number>();
  // The index events a realm sent as it committed rows itself that this tab
  // has already relayed, by what they say, oldest first. Such an event can
  // reach the tab twice: from the realm's answer to the tab that wrote, and
  // again by the realm event stream. The second copy is dropped, so nothing
  // it names is read again.
  #relayedRowCommits = new Set<string>();
  // Per realm, the row-commit events held back while this tab waits for the
  // answer to a write of its own, which carries the same events with the
  // cards they name. See `holdRowCommits`.
  #held = new Map<string, { count: number; events: RealmEventContent[] }>();

  constructor(...args: ConstructorParameters<typeof Service>) {
    super(...args);
    this.session.register(this);
  }

  register() {
    (globalThis as any)._CARDSTACK_REALM_SUBSCRIBE = this;
  }

  resetState() {
    // Unlike RealmServerService.eventSubscribers (app-scoped wiring registered
    // once in a service constructor — must survive logout), these callbacks are
    // held by components and resources that subscribe on mount and unsubscribe
    // in their destructor. The <Auth/> swap on logout unmounts them, so this
    // wipe is normally redundant; it stays as a safety net for the test
    // environment, where subscribers aren't always torn down between sessions.
    // Re-login re-subscribes fresh (RealmResource.subscribe(), etc.), so a clear
    // here can't strand a live session's wiring.
    this.listenerCallbacks = new Map();
    if ((globalThis as any)._CARDSTACK_REALM_SUBSCRIBE === this) {
      delete (globalThis as any)._CARDSTACK_REALM_SUBSCRIBE;
    }
  }

  // Subscriptions and deliveries are keyed by the realm in the form card ids
  // carry, so a subscriber may name a realm by any of its spellings: an event
  // carries the URL the realm was started under (the alias for base), while a
  // subscriber may hold its prefix or the URL it is served from.
  private keyFor(realmURL: string): string {
    return canonicalRealmIdentifier(this.network.virtualNetwork, realmURL);
  }

  subscribe(realmURL: string, cb: (ev: RealmEventContent) => void): () => void {
    let key = this.keyFor(realmURL);
    if (!this.listenerCallbacks.has(key)) {
      this.listenerCallbacks.set(key, []);
      for (let listener of this.firstSubscriptionListeners) {
        listener(key);
      }
    }

    // TODO might want to consider making separate subscription methods so that
    // you can subscribe to a specific type of events instead of all of the
    // events...
    let wrapper = (ev: RealmEventContent) => {
      cb(ev);
    };
    this.listenerCallbacks.get(key)?.push(wrapper);

    return () => {
      this.removeSubscriptionCallback(key, wrapper);
    };
  }

  // How many events this tab has received for `realmURL`, under any of its
  // spellings. Advanced before any subscriber hears the event, so a subscriber
  // reacting to an event already reads the advanced count.
  realmEventCount(realmURL: string): number {
    return this.#eventCounts.get(this.keyFor(realmURL)) ?? 0;
  }

  // Calls `listener` with every realm event this tab receives, whatever the
  // realm. Answers the function that stops it.
  onEveryRealmEvent(listener: (ev: RealmEventContent) => void): () => void {
    this.everyRealmListeners.add(listener);
    return () => {
      this.everyRealmListeners.delete(listener);
    };
  }

  // The realms that have at least one subscriber.
  subscribedRealms(): string[] {
    return [...this.listenerCallbacks.keys()];
  }

  // Calls `listener` with each realm as it gains its first subscriber, starting
  // with the realms subscribed to already. A private realm's events arrive in
  // a room of their own, which RealmServerService joins this way.
  onFirstSubscription(listener: (realm: string) => void): () => void {
    this.firstSubscriptionListeners.add(listener);
    for (let realm of this.listenerCallbacks.keys()) {
      listener(realm);
    }
    return () => {
      this.firstSubscriptionListeners.delete(listener);
    };
  }

  private removeSubscriptionCallback(
    realmURL: string,
    cb: (ev: RealmEventContent) => void,
  ) {
    let callbacksForRealm = this.listenerCallbacks.get(realmURL);

    if (callbacksForRealm) {
      let callbackIndex = callbacksForRealm.indexOf(cb);
      if (callbackIndex === -1) {
        return;
      }
      callbacksForRealm.splice(callbackIndex, 1);
      if (callbacksForRealm.length === 0) {
        this.listenerCallbacks.delete(realmURL);
      }
    }
  }

  relayRealmEvent(event: RealmEventContent) {
    const realmURL = event.realmURL;
    if (!realmURL) {
      return;
    }
    let key = this.keyFor(realmURL);
    let held = this.#held.get(key);
    if (held && isRowCommit(event)) {
      held.events.push(event);
      return;
    }
    this.#deliver(key, event);
  }

  // Holds back the row-commit events of a realm until `until` settles, at
  // most `ms`, then relays them. A tab that wrote asks the realm for its
  // write's events, and the answer brings the cards they name too; relayed
  // first, a copy from the realm event stream would start a read of each
  // card that the answer was about to make unnecessary. The answer's own
  // events go out past the hold, by `relayAheadOfHold`, and their later
  // copies are dropped as usual.
  holdRowCommits(realmURL: string, until: Promise<unknown>, ms = 1500) {
    let key = this.keyFor(realmURL);
    let held = this.#held.get(key) ?? { count: 0, events: [] };
    held.count++;
    this.#held.set(key, held);
    let released = false;
    let release = () => {
      if (released) {
        return;
      }
      released = true;
      if (--held.count > 0) {
        return;
      }
      this.#held.delete(key);
      for (let event of held.events) {
        this.#deliver(key, event);
      }
    };
    let timer = setTimeout(release, ms);
    until.finally(() => {
      clearTimeout(timer);
      release();
    });
  }

  // Relays an event past any hold on its realm.
  relayAheadOfHold(event: RealmEventContent) {
    if (!event.realmURL) {
      return;
    }
    this.#deliver(this.keyFor(event.realmURL), event);
  }

  #deliver(key: string, event: RealmEventContent) {
    if (this.#seenBefore(event)) {
      return;
    }
    this.#eventCounts.set(key, (this.#eventCounts.get(key) ?? 0) + 1);
    // A callback can unsubscribe while the event is delivered, which removes
    // it from this list; iterating a copy keeps that from skipping the next
    // callback.
    let callbacks = this.listenerCallbacks.get(key);
    [...(callbacks ?? [])].forEach((cb) => {
      cb(event);
    });
    for (let listener of [...this.everyRealmListeners]) {
      listener(event);
    }
  }

  // Whether this is a second copy of an index event the realm sent at a row
  // commit, which this tab has relayed already. Recorded otherwise. Every
  // other event is relayed as it comes.
  #seenBefore(event: RealmEventContent): boolean {
    if (!isRowCommit(event)) {
      return false;
    }
    let { origin_server_ts: _ts, ...content } = event as RealmEventContent & {
      origin_server_ts?: unknown;
    };
    let id = stableJSON(content);
    if (this.#relayedRowCommits.has(id)) {
      this.#relayedRowCommits.delete(id);
      return true;
    }
    this.#relayedRowCommits.add(id);
    if (this.#relayedRowCommits.size > MAX_RELAYED_ROW_COMMITS) {
      let [oldest] = this.#relayedRowCommits;
      this.#relayedRowCommits.delete(oldest);
    }
    return false;
  }
}

// An index event a realm sent as it committed rows itself.
function isRowCommit(event: RealmEventContent): boolean {
  return (
    event.eventName === 'index' &&
    'atRowCommit' in event &&
    event.atRowCommit === true
  );
}

// How many row-commit events are remembered for telling a second copy.
const MAX_RELAYED_ROW_COMMITS = 500;

// JSON with object keys in order, so two copies of one event built apart
// spell the same.
function stableJSON(value: unknown): string {
  return JSON.stringify(value, (_key, inner) =>
    inner && typeof inner === 'object' && !Array.isArray(inner)
      ? Object.fromEntries(
          Object.keys(inner)
            .sort()
            .map((name) => [name, inner[name]]),
        )
      : inner,
  );
}

declare module '@ember/service' {
  interface Registry {
    'message-service': MessageService;
  }
}
