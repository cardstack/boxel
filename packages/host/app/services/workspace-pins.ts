import { associateDestroyableChild, destroy } from '@ember/destroyable';
import { getOwner, setOwner } from '@ember/owner';
import type Owner from '@ember/owner';
import { scheduleOnce } from '@ember/runloop';
import Service, { service } from '@ember/service';
import { cached, tracked } from '@glimmer/tracking';

import {
  isRealmIndexCardId,
  ri,
  rri,
  trimJsonExtension,
  type RealmResourceIdentifier,
} from '@cardstack/runtime-common';

import { WorkspacePins } from '../components/operator-mode/dashboard/workspace-pins';

import type NetworkService from './network';
import type RealmService from './realm';
import type RealmServerService from './realm-server';
import type SessionService from './session';

// A failed pin search is tried again on a later lookup, but no sooner than
// this, so a realm that is down isn't searched on every render.
const RETRY_FAILED_SEARCH_MS = 30_000;

type Reader = { owner: object; pins: WorkspacePins; failedAt?: number };
type Answer = { isWorkspace: boolean; cardIds: RealmResourceIdentifier[] };

// Each workspace's pins, kept current for the session, for the desks that
// show them and the card menus that pin and unpin. One search reads every
// workspace asked for, and each workspace is added to it once. A workspace
// that search fails for, alone or with the others, is read on its own.
export default class WorkspacePinsService extends Service {
  @service declare private network: NetworkService;
  @service declare private realm: RealmService;
  @service declare private realmServer: RealmServerService;
  @service declare private session: SessionService;

  // Every workspace asked for, by realm URL. A lookup during render can't
  // change what the search reads, so a new one joins it after the render.
  #requestedRealmURLs = new Set<string>();
  @tracked private searchedRealmURLs: string[] = [];
  // Every realm the user's realm list has named this session.
  #everListedRealmURLs = new Set<string>();

  // Each reader has its own owner, so logging out, or searching again after
  // a failure, can end its search and realm subscriptions.
  #combined: Reader | undefined;
  // A workspace the combined search fails for is read on its own until that
  // search answers for it again, so one failing workspace doesn't take the
  // others' pins with it.
  #realmReaders = new Map<string, Reader>();
  // The readers aren't tracked, so a lookup reads this to learn that one was
  // replaced or dropped and that it should read the one that answers now.
  @tracked private readersChanged = 0;
  // Each workspace's last answer, kept while the search that reads it next
  // loads: a workspace joining the combined search re-runs it, and a re-run
  // that fails hands every workspace to a reader of its own.
  #lastAnswers = new Map<string, Answer>();

  constructor(owner: Owner) {
    super(owner);
    this.session.register(this);
  }

  resetState() {
    for (let reader of [this.#combined, ...this.#realmReaders.values()]) {
      if (reader) {
        destroy(reader.owner);
      }
    }
    this.#combined = undefined;
    this.#realmReaders.clear();
    this.#lastAnswers.clear();
    this.#requestedRealmURLs.clear();
    this.#everListedRealmURLs.clear();
    this.searchedRealmURLs = [];
  }

  // The workspace's pinned cards' ids, in its order: none until they load.
  cardIdsOf(realm: string): RealmResourceIdentifier[] {
    return this.answerFor(this.realmURLOf(realm))?.cardIds ?? [];
  }

  // What a card's menu offers: undefined while the card's workspace pins
  // load, and whenever the user can't pin it — they can't write to its
  // realm, the realm's index card isn't a Workspace, or it is the index card.
  pinStateFor(
    cardId: RealmResourceIdentifier,
  ): { pinned: boolean } | undefined {
    let realmKey = this.realm.realmURLOf(cardId);
    if (!realmKey || !this.realm.canWrite(realmKey)) {
      return undefined;
    }
    let id = rri(trimJsonExtension(cardId));
    if (isRealmIndexCardId(id, ri(realmKey), this.network.virtualNetwork)) {
      return undefined;
    }
    let answer = this.answerFor(this.realmURLOf(realmKey));
    if (!answer?.isWorkspace) {
      return undefined;
    }
    // A pin may name its card by URL or by registered prefix, so both sides
    // are compared by the URL they name.
    let target = this.urlOf(id);
    return {
      pinned: answer.cardIds.some((pinId) => this.urlOf(pinId) === target),
    };
  }

  private urlOf(id: RealmResourceIdentifier): string {
    return trimJsonExtension(this.network.virtualNetwork.keyForIdentifier(id));
  }

  // A realm named by URL or by registered prefix, as the URL it names.
  private realmURLOf(realm: string): string {
    return this.network.virtualNetwork.toURL(ri(realm)).href;
  }

  // The workspace's pins as its search answers them, or its last answer
  // while that search loads: undefined until a search first answers, once
  // the workspace's own search fails, and once it is no longer searched.
  private answerFor(realmURL: string): Answer | undefined {
    let pins = this.pinsFor(realmURL);
    let isWorkspace = pins.isWorkspace(realmURL);
    if (isWorkspace === undefined) {
      if (
        pins.failedFor(realmURL) ||
        !this.realmURLsToSearch.includes(realmURL)
      ) {
        this.#lastAnswers.delete(realmURL);
      }
      return this.#lastAnswers.get(realmURL);
    }
    let answer = { isWorkspace, cardIds: pins.cardIdsOf(realmURL) };
    this.#lastAnswers.set(realmURL, answer);
    return answer;
  }

  private pinsFor(realmURL: string): WorkspacePins {
    if (!this.#requestedRealmURLs.has(realmURL)) {
      this.#requestedRealmURLs.add(realmURL);
      scheduleOnce('afterRender', this, this.searchRequestedRealms);
    }
    void this.readersChanged;
    this.#combined = this.#current(
      this.#combined,
      () => this.realmURLsToSearch,
      (pins) => pins.failed,
    );
    let combined = this.#combined.pins;
    let reader = this.#realmReaders.get(realmURL);
    // A workspace gets a reader of its own only once the combined search
    // fails for it, and keeps it until that search answers for it again.
    if (
      combined.isWorkspace(realmURL) !== undefined ||
      !this.realmURLsToSearch.includes(realmURL) ||
      (!reader && !combined.failedFor(realmURL))
    ) {
      if (this.#realmReaders.size > 0) {
        scheduleOnce('afterRender', this, this.dropRealmReaders);
      }
      return combined;
    }
    reader = this.#current(
      reader,
      () => (this.realmURLsToSearch.includes(realmURL) ? [realmURL] : []),
      (pins) => pins.failedFor(realmURL),
    );
    this.#realmReaders.set(realmURL, reader);
    return reader.pins;
  }

  // The reader, or a new one when it failed long enough ago to try again.
  #current(
    reader: Reader | undefined,
    getRealmURLs: () => string[],
    hasFailed: (pins: WorkspacePins) => boolean,
  ): Reader {
    if (reader && hasFailed(reader.pins)) {
      reader.failedAt ??= Date.now();
      if (Date.now() - reader.failedAt >= RETRY_FAILED_SEARCH_MS) {
        destroy(reader.owner);
        reader = undefined;
        scheduleOnce('afterRender', this, this.noteReadersChanged);
      }
    } else if (reader) {
      reader.failedAt = undefined;
    }
    if (!reader) {
      // The search looks its services up through its parent's owner.
      let owner = associateDestroyableChild(this, {});
      setOwner(owner, getOwner(this)!);
      reader = { owner, pins: new WorkspacePins(owner, getRealmURLs) };
    }
    return reader;
  }

  // A workspace's own reader goes once the combined search answers for it,
  // or once it's no longer searched.
  private dropRealmReaders() {
    if (this.isDestroying) {
      return;
    }
    let combined = this.#combined?.pins;
    let searched = new Set(this.realmURLsToSearch);
    let dropped = false;
    for (let [realmURL, reader] of this.#realmReaders) {
      if (
        combined?.isWorkspace(realmURL) !== undefined ||
        !searched.has(realmURL)
      ) {
        destroy(reader.owner);
        this.#realmReaders.delete(realmURL);
        dropped = true;
      }
    }
    if (dropped) {
      this.readersChanged++;
    }
  }

  private noteReadersChanged() {
    if (!this.isDestroying) {
      this.readersChanged++;
    }
  }

  // The requested workspaces the user lists, and those they can write to
  // without listing them, less any that left the list this session. A search
  // naming a deleted realm is refused whole, which would take every other
  // workspace's pins with it, and a realm deleted elsewhere leaves the list
  // but keeps its session here.
  @cached
  private get realmURLsToSearch(): string[] {
    let listed = new Set(
      this.realmServer.availableRealmIdentifiers.map((realm) =>
        this.realmURLOf(realm),
      ),
    );
    for (let realmURL of listed) {
      this.#everListedRealmURLs.add(realmURL);
    }
    return this.searchedRealmURLs.filter(
      (realmURL) =>
        listed.has(realmURL) ||
        (!this.#everListedRealmURLs.has(realmURL) &&
          this.realm.canWrite(realmURL)),
    );
  }

  private searchRequestedRealms() {
    if (this.isDestroying) {
      return;
    }
    if (this.#requestedRealmURLs.size > this.searchedRealmURLs.length) {
      this.searchedRealmURLs = [...this.#requestedRealmURLs];
    }
  }
}

declare module '@ember/service' {
  interface Registry {
    'workspace-pins': WorkspacePinsService;
  }
}
