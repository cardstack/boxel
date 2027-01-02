import Service, { service } from '@ember/service';
import { tracked } from '@glimmer/tracking';

import window from 'ember-window-mock';

import {
  ensureTrailingSlash,
  RealmPaths,
  ri,
  rri,
} from '@cardstack/runtime-common';
import {
  CONNECT_RENEWAL_GRACE_SEC,
  CONNECT_SESSION_DEAD,
  CONNECT_SESSION_REALM_PATH,
  CONNECT_SESSION_RENEW_REALM_PATH,
} from '@cardstack/runtime-common/connect-session';

import ENV from '@cardstack/host/config/environment';
import {
  connectEntryURL,
  currentPageWithoutFragment,
  deviceId,
  forgetSession,
  hasExpired,
  isReturnPath,
  keepPendingConnect,
  millisUntilExpiry,
  newNonce,
  nonceHash,
  noteHandOffFailed,
  storedSession,
  storeSession,
  takeHandOffFailed,
  takePendingConnect,
  takeReturnCode,
  type ConnectSession,
} from '@cardstack/host/lib/boxel-connect';
import { isVisitorPreview } from '@cardstack/host/lib/visitor-preview';
import { ConnectSessionLocalStorageKey } from '@cardstack/host/utils/local-storage-keys';

import type HostModeService from './host-mode-service';
import type NetworkService from './network';

// Where this page stands with Boxel Connect.
// - `unavailable`: not a site that lets visitors connect, or not known yet.
// - `signed-out`: the visitor can connect; they hold no session.
// - `sign-in-again`: their session ran out; they can connect again.
// - `connected`: they hold a session for the site's realm.
export type ConnectStatus =
  | 'unavailable'
  | 'signed-out'
  | 'sign-in-again'
  | 'connected';

// A session is renewed once it has less than this left.
const RENEW_BEFORE_MS = 10 * 60 * 1000;
// How long the realm still renews a session after it expired. A session
// expired by more than this is never presented.
const RENEWABLE_AFTER_EXPIRY_MS = 24 * 60 * 60 * 1000;
// How long to wait before renewing again when the realm couldn't be reached.
// Shorter than the realm's grace for a replaced session, so a renewal whose
// answer was lost is retried while the realm still answers it with the
// successor rather than ending the connection as reused.
const RENEW_RETRY_MS = (CONNECT_RENEWAL_GRACE_SEC * 1000) / 3;
// The longest a timer may wait.
const MAX_TIMER_MS = 2 ** 31 - 1;

// The Web Lock a renewal holds, per site, until it has stored its result.
function renewalLockName(siteRealm: string): string {
  return `boxel-connect-renew:${siteRealm}`;
}

// What a renewal came to: a new session, the realm's refusal (the session is
// dropped), or no answer (the session is kept and renewal is tried again).
type Renewal = 'renewed' | 'refused' | 'unreachable';

// Boxel Connect on a site served at its own host URL: lets the visitor
// connect their Boxel account to the site's realm, and holds the session the
// realm issues for it. That session goes only to that realm: its own requests
// and its own `_search`. It is never sent to a realm-server route, never
// minted again through Matrix, and a realm refusing it is never retried
// signed out.
export default class BoxelConnectService extends Service {
  @service declare private hostModeService: HostModeService;
  @service declare private network: NetworkService;

  @tracked status: ConnectStatus = 'unavailable';
  @tracked session: ConnectSession | undefined;
  // Why the visitor holds no session: the realm ended it, or the hand-off this
  // tab came back from failed.
  @tracked error: string | undefined;

  // The realm the site serves, as this page addresses it (its host URL).
  @tracked private siteRealm: string | undefined;
  // The realm's own URL, as the realm server names it. Usually the same.
  @tracked private realm: string | undefined;
  // Sessions this page held that a realm refused, so a request still in
  // flight with one is never retried another way.
  private deadTokens = new Set<string>();
  // The renewal this tab has in flight, so its callers share one request.
  private renewal: Promise<Renewal> | undefined;
  private renewTimer: ReturnType<typeof setTimeout> | undefined;
  private onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === ConnectSessionLocalStorageKey) {
      this.adoptStoredSession();
    }
  };

  // A visitor preview frame shows the site as a visitor who isn't signed in
  // sees it, so it doesn't take up the session this browser holds for it.
  get isEnabled(): boolean {
    return (
      Boolean(ENV.featureFlags?.boxelConnect) &&
      this.hostModeService.isActive &&
      !isVisitorPreview()
    );
  }

  get user(): string | undefined {
    return this.session?.user;
  }

  // Runs as the app boots, before the router reads the address: finishes a
  // hand-off at the return path, or picks up the session this browser holds
  // for the site, then asks whether the site lets visitors connect.
  async start(): Promise<void> {
    if (!this.isEnabled) {
      return;
    }
    let origin = this.hostModeService.hostModeOrigin;
    if (!origin) {
      return;
    }
    this.siteRealm = ensureTrailingSlash(origin);
    if (isReturnPath()) {
      await this.finishHandOff();
      return;
    }
    // Tabs share the session in storage: one renews it, the others pick the
    // new one up from here.
    globalThis.addEventListener('storage', this.onStorage);
    await this.restore();
    let handOffFailed = takeHandOffFailed();
    await this.checkStatus();
    if (handOffFailed && !this.session) {
      this.error = 'We couldn’t sign you in to this site. Try again.';
    }
  }

  willDestroy(): void {
    super.willDestroy();
    globalThis.removeEventListener('storage', this.onStorage);
    clearTimeout(this.renewTimer);
  }

  // Sends the visitor to the secure origin to sign in and allow the site.
  async signIn(): Promise<void> {
    let realm = this.realm ?? this.siteRealm;
    if (!realm) {
      return;
    }
    let nonce = newNonce();
    let page = currentPageWithoutFragment();
    keepPendingConnect({ nonce, page, realm });
    window.location.assign(
      connectEntryURL(page, await nonceHash(nonce), deviceId()),
    );
  }

  // Ends the connection at the realm and forgets the session here. The
  // session is forgotten even when the realm can't be told.
  async disconnect(): Promise<void> {
    let session = this.session;
    if (!session) {
      return;
    }
    try {
      let response = await this.network.fetch(
        `${session.realm}${CONNECT_SESSION_REALM_PATH}`,
        {
          method: 'DELETE',
          headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${session.token}`,
          },
        },
      );
      if (!response.ok && response.status !== 401) {
        console.error(
          `Boxel Connect: ending the connection answered ${response.status}`,
        );
      }
    } catch (e) {
      console.error('Boxel Connect: could not end the connection', e);
    } finally {
      this.drop('signed-out');
    }
  }

  // The session to send with a request to `url`: only to the connected
  // realm, and never to a realm-server route the site's origin also answers.
  tokenFor(url: string): string | undefined {
    let session = this.session;
    if (!session || !this.covers(url)) {
      return undefined;
    }
    let path = new URL(url).pathname;
    if (
      /(^|\/)_federated-/.test(path) ||
      path.endsWith(`/${CONNECT_SESSION_REALM_PATH}`) ||
      path.endsWith(`/${CONNECT_SESSION_RENEW_REALM_PATH}`)
    ) {
      return undefined;
    }
    return session.token;
  }

  // Whether every one of `realms` is the connected realm, so a search over
  // them goes to the realm's own `_search` with the session.
  searchesOwnRealm(realms: string[]): boolean {
    return (
      Boolean(this.session) &&
      realms.length > 0 &&
      realms.every((realm) => this.isConnectedRealm(realm))
    );
  }

  // Whether a search over `realms` reaches the connected realm among others,
  // so it is split into one search per realm, each to the realm's own
  // `_search`.
  splitsSearch(realms: string[]): boolean {
    return (
      Boolean(this.session) &&
      realms.length > 1 &&
      realms.some((realm) => this.isConnectedRealm(realm))
    );
  }

  // Whether `token` is, or was, this page's connect session.
  isConnectToken(token: string | undefined): boolean {
    if (!token) {
      return false;
    }
    let bare = token.replace(/^Bearer /, '');
    return this.session?.token === bare || this.deadTokens.has(bare);
  }

  // The session that replaced `token`, once a renewal in flight settles. A
  // request refused for a session that was being renewed is sent once more
  // with its successor, and with nothing else.
  async renewedToken(token: string): Promise<string | undefined> {
    await this.renewal;
    let current = this.session?.token;
    return current && current !== token.replace(/^Bearer /, '')
      ? current
      : undefined;
  }

  // Called with a realm's 401 to a request that carried the connect
  // session. A dead session is dropped, never retried signed out.
  async refused(token: string, response: Response): Promise<void> {
    if (!this.isConnectToken(token)) {
      return;
    }
    let status = await this.connectStatusOf(response);
    if (this.session?.token !== token.replace(/^Bearer /, '')) {
      return;
    }
    // Another tab's renewal may have rotated the session at the realm without
    // its successor stored yet: the renewal holds this lock until it stores
    // it, so waiting for the lock settles which it was.
    await this.untilRenewalLockFree();
    if (this.session?.token !== token.replace(/^Bearer /, '')) {
      return;
    }
    // Another tab may have renewed the session before this one heard of it:
    // its successor, already stored, is taken up rather than ended.
    let stored = this.siteRealm ? storedSession(this.siteRealm) : undefined;
    if (stored && stored.token !== this.session.token) {
      this.adoptStoredSession();
      return;
    }
    // A renewal in flight settles the session itself.
    if (this.renewal) {
      return;
    }
    // A session the realm says merely expired may still be renewed, which
    // ends it itself when the realm refuses.
    if (status === 'sign-in-again') {
      await this.renewSession();
      return;
    }
    this.end(status);
  }

  // Resolves once no tab holds the renewal lock for this site.
  private async untilRenewalLockFree(): Promise<void> {
    let locks = (globalThis.navigator as Navigator | undefined)?.locks;
    if (locks && this.siteRealm) {
      await locks.request(renewalLockName(this.siteRealm), () => {});
    }
  }

  // Renews the session now rather than waiting for its time, once per tab and
  // once across tabs. Resolves with how that went.
  renewSession(): Promise<Renewal> {
    this.renewal ??= this.renewAcrossTabs().finally(() => {
      this.renewal = undefined;
    });
    return this.renewal;
  }

  // What a realm's 401 says the visitor has to do. A refusal that says nothing
  // more still ends the session, as `sign-in-again`.
  private async connectStatusOf(
    response: Response,
  ): Promise<'sign-in-again' | 'signed-out'> {
    try {
      let json = await response.clone().json();
      let error = json?.errors?.[0];
      if (
        error?.code === CONNECT_SESSION_DEAD &&
        error?.meta?.connectStatus === 'signed-out'
      ) {
        return 'signed-out';
      }
    } catch {
      // Nothing more to read.
    }
    return 'sign-in-again';
  }

  // The session is over: forgotten here, and the visitor told.
  private end(status: 'sign-in-again' | 'signed-out'): void {
    this.drop(status);
    this.error =
      status === 'sign-in-again'
        ? 'Your Boxel session for this site ended. Sign in again to continue.'
        : 'This site is no longer connected to your Boxel account.';
  }

  private covers(url: string): boolean {
    return [this.siteRealm, this.session?.realm, this.realm].some(
      (realm) => realm && new RealmPaths(ri(realm)).inRealm(rri(url)),
    );
  }

  private isConnectedRealm(realm: string): boolean {
    let normalized = ensureTrailingSlash(realm);
    return [this.siteRealm, this.session?.realm, this.realm].some(
      (candidate) => candidate === normalized,
    );
  }

  private async restore(): Promise<void> {
    let siteRealm = this.siteRealm!;
    let session = storedSession(siteRealm);
    if (!session) {
      return;
    }
    // A visitor who comes back after the session expired is renewed before
    // the page goes on, as long as the realm would still renew it.
    if (hasExpired(session)) {
      if (millisUntilExpiry(session) < -RENEWABLE_AFTER_EXPIRY_MS) {
        forgetSession(siteRealm);
        this.status = 'sign-in-again';
        return;
      }
      this.session = session;
      this.status = 'connected';
      if ((await this.renewSession()) === 'unreachable') {
        // Nothing to present until the realm can be reached again.
        clearTimeout(this.renewTimer);
        this.session = undefined;
        this.status = 'sign-in-again';
      }
      return;
    }
    this.session = session;
    this.status = 'connected';
    this.scheduleRenewal();
  }

  // Takes the session another tab stored, or drops ours when another tab
  // ended it.
  private adoptStoredSession(): void {
    let siteRealm = this.siteRealm;
    if (!siteRealm) {
      return;
    }
    let stored = storedSession(siteRealm);
    if (!stored) {
      if (this.session) {
        this.deadTokens.add(this.session.token);
        this.session = undefined;
        this.status = 'signed-out';
        clearTimeout(this.renewTimer);
      }
      return;
    }
    if (stored.token !== this.session?.token) {
      if (this.session) {
        this.deadTokens.add(this.session.token);
      }
      this.session = stored;
      this.status = 'connected';
      this.error = undefined;
      this.scheduleRenewal();
    }
  }

  // Renews the session shortly before it expires.
  private scheduleRenewal(retryIn?: number): void {
    clearTimeout(this.renewTimer);
    let session = this.session;
    if (!session) {
      return;
    }
    let wait = retryIn ?? millisUntilExpiry(session) - RENEW_BEFORE_MS;
    this.renewTimer = setTimeout(
      () => {
        this.renewSession().catch((e) => {
          console.error('Boxel Connect: could not renew the session', e);
        });
      },
      Math.min(Math.max(wait, 0), MAX_TIMER_MS),
    );
  }

  // One tab at a time renews: the tab that holds the lock renews, and the rest
  // find the new session in storage when they get it. Without Web Locks every
  // tab renews and the realm's grace answers the ones that raced.
  private async renewAcrossTabs(): Promise<Renewal> {
    let siteRealm = this.siteRealm;
    if (!siteRealm || !this.session) {
      return 'refused';
    }
    let presented = this.session.token;
    let run = () => this.renewOnce(siteRealm, presented);
    let locks = (globalThis.navigator as Navigator | undefined)?.locks;
    return locks
      ? await locks.request(renewalLockName(siteRealm), run)
      : await run();
  }

  private async renewOnce(
    siteRealm: string,
    presented: string,
  ): Promise<Renewal> {
    // Another tab may have renewed while this one waited its turn.
    let stored = storedSession(siteRealm);
    if (stored && stored.token !== presented && !hasExpired(stored)) {
      this.adoptStoredSession();
      return 'renewed';
    }
    let session = stored ?? this.session;
    if (!session) {
      return 'refused';
    }
    try {
      let response = await this.network.fetch(
        `${session.realm}${CONNECT_SESSION_RENEW_REALM_PATH}`,
        {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${session.token}`,
          },
        },
      );
      if (response.ok) {
        let json = await response.json();
        if (
          typeof json?.token === 'string' &&
          typeof json?.user === 'string' &&
          typeof json?.expiresAt === 'string'
        ) {
          let renewed: ConnectSession = {
            token: json.token,
            realm: session.realm,
            user: json.user,
            expiresAt: json.expiresAt,
          };
          this.deadTokens.add(session.token);
          storeSession(siteRealm, renewed);
          this.session = renewed;
          this.status = 'connected';
          this.error = undefined;
          this.scheduleRenewal();
          return 'renewed';
        }
      }
      if (response.status === 401) {
        this.end(await this.connectStatusOf(response));
        return 'refused';
      }
    } catch (e) {
      console.warn('Boxel Connect: could not renew the session', e);
    }
    // Not answered: keep the session and try again soon.
    if (
      this.session &&
      !hasExpired(this.session, Date.now() - RENEWABLE_AFTER_EXPIRY_MS)
    ) {
      this.scheduleRenewal(RENEW_RETRY_MS);
    }
    return 'unreachable';
  }

  private async checkStatus(): Promise<void> {
    let available = false;
    let answered = false;
    try {
      let url = new URL('_connect-status', ENV.realmServerURL);
      url.searchParams.set('site', new URL(this.siteRealm!).origin);
      let response = await this.network.fetch(url.href);
      if (response.ok) {
        answered = true;
        let json = await response.json();
        available = json?.available === true;
        if (available && typeof json.realm === 'string') {
          this.realm = ensureTrailingSlash(json.realm);
        }
      }
    } catch (e) {
      console.warn(
        'Boxel Connect: could not ask whether this site connects',
        e,
      );
    }
    if (!available) {
      // A site that says it stopped letting visitors connect ends the
      // session here too; the realm refuses it anyway. A site that couldn't
      // be asked keeps it, and the realm decides.
      if (answered && this.session) {
        this.drop('unavailable');
      }
      if (!this.session) {
        this.status = 'unavailable';
      }
      return;
    }
    if (this.status === 'unavailable') {
      this.status = 'signed-out';
    }
  }

  private async finishHandOff(): Promise<void> {
    let code = takeReturnCode();
    let pending = takePendingConnect();
    let page = pending?.page ?? this.siteRealm!;
    try {
      if (!code || !pending) {
        throw new Error('This page didn’t start a sign-in, or it was used.');
      }
      let response = await this.network.fetch(
        `${pending.realm}${CONNECT_SESSION_REALM_PATH}`,
        {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ code, nonce: pending.nonce }),
        },
      );
      if (!response.ok) {
        throw new Error(`Signing in answered ${response.status}`);
      }
      let json = await response.json();
      if (
        typeof json?.token !== 'string' ||
        typeof json?.user !== 'string' ||
        typeof json?.expiresAt !== 'string'
      ) {
        throw new Error('Signing in answered with no session');
      }
      let session: ConnectSession = {
        token: json.token,
        realm: ensureTrailingSlash(
          typeof json.realm === 'string' ? json.realm : pending.realm,
        ),
        user: json.user,
        expiresAt: json.expiresAt,
      };
      storeSession(this.siteRealm!, session);
      this.session = session;
      this.status = 'connected';
    } catch (e) {
      console.error('Boxel Connect: could not finish signing in', e);
      noteHandOffFailed();
    }
    // The return path is no page of the site: go back to where the visitor
    // started, which picks up the session from storage.
    window.location.replace(page);
  }

  private drop(status: ConnectStatus): void {
    clearTimeout(this.renewTimer);
    let session = this.session;
    if (session) {
      this.deadTokens.add(session.token);
    }
    if (this.siteRealm) {
      forgetSession(this.siteRealm);
    }
    this.session = undefined;
    this.status = status;
  }
}

declare module '@ember/service' {
  interface Registry {
    'boxel-connect': BoxelConnectService;
  }
}
