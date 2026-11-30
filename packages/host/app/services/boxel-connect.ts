import Service, { service } from '@ember/service';
import { tracked } from '@glimmer/tracking';

import window from 'ember-window-mock';

import { ensureTrailingSlash } from '@cardstack/runtime-common';

import {
  connectSessionClaims,
  connectSessionExpired,
  connectSignInURL,
  currentPageWithoutFragment,
  forgetConnectNonce,
  forgetConnectSession,
  heldConnectSession,
  holdConnectSession,
  keepConnectNonce,
  keptConnectNonce,
  newConnectNonce,
  takeConnectHandOff,
  type HeldConnectSession,
} from '@cardstack/host/lib/boxel-connect';

import type HostModeService from './host-mode-service';
import type NetworkService from './network';
import type RealmService from './realm';

// Boxel Connect on a page served at a host URL (ADR 052): connects the
// visitor with a session for the site's realm alone, which realm requests
// then carry as the realm's session. Card code reaches it as the
// `boxel-connect` service.
export default class BoxelConnectService extends Service {
  @service declare private hostModeService: HostModeService;
  @service declare private network: NetworkService;
  @service declare private realm: RealmService;

  @tracked private held: HeldConnectSession | undefined;

  // Whether this page may connect at all: a page of a site, in a build with
  // host URLs.
  get isAvailable(): boolean {
    return this.hostModeService.isActive && this.hostModeService.isHostModeV2;
  }

  // The realm the page's host URL serves. Connect requires the `/` path
  // prefix, so that is the realm at the host URL's origin.
  get realmURL(): string | undefined {
    if (!this.isAvailable) {
      return undefined;
    }
    let origin = this.hostModeService.hostModeOrigin;
    return origin ? ensureTrailingSlash(origin) : undefined;
  }

  get isConnected(): boolean {
    return this.held !== undefined;
  }

  get connectedUser(): string | undefined {
    return this.held ? connectSessionClaims(this.held.token)?.user : undefined;
  }

  // Runs as the app boots, before anything else reads the address: takes a
  // connect session the secure origin handed back out of the fragment and
  // holds it when it brings back the nonce this tab kept, or else picks up
  // the one this origin already holds. Anything else leaves the visitor
  // anonymous.
  start(): void {
    if (!this.isAvailable) {
      return;
    }
    try {
      let handOff = takeConnectHandOff();
      if (handOff) {
        let kept = keptConnectNonce();
        if (kept && handOff.nonce === kept) {
          forgetConnectNonce();
          if (this.hold(handOff.token)) {
            return;
          }
        } else {
          console.warn(
            'Boxel Connect: ignored a connect session that did not bring back the nonce this page kept',
          );
        }
      }
      this.restore();
    } catch (e) {
      console.error('Boxel Connect: could not start', e);
      try {
        this.forget();
      } catch {
        // The visitor stays anonymous either way.
      }
    }
  }

  // Sends the visitor to the secure origin to sign in and connect, coming
  // back to this page.
  beginConnect(): void {
    if (!this.isAvailable) {
      throw new Error('Boxel Connect is only available on a site page');
    }
    let nonce = newConnectNonce();
    keepConnectNonce(nonce);
    window.location.assign(
      connectSignInURL(currentPageWithoutFragment(), nonce),
    );
  }

  // Ends the connection on the server and forgets the session here. The
  // session is forgotten even when the server can't be told: it then ends
  // with its expiry.
  async disconnect(): Promise<void> {
    let held = this.held;
    if (!held) {
      return;
    }
    try {
      let response = await this.network.fetch(
        `${held.realmURL}_connect-session`,
        {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${held.token}` },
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
      this.forget();
    }
  }

  // Called when the realm refuses a request made with `token`. A connect
  // session is never minted again here, so a refused one is forgotten and
  // the visitor carries on anonymously. Answers whether `token` was the
  // connect session.
  refused(token: string | undefined): boolean {
    let held = this.held ?? heldConnectSession();
    if (!token || !held || held.token !== token) {
      return false;
    }
    this.forget();
    return true;
  }

  private hold(token: string): boolean {
    let realmURL = this.realmURL;
    if (
      !realmURL ||
      !connectSessionClaims(token) ||
      connectSessionExpired(token)
    ) {
      console.warn('Boxel Connect: ignored a connect session it cannot use');
      return false;
    }
    let previous = heldConnectSession();
    if (previous && previous.realmURL !== realmURL) {
      this.forget();
    }
    let session = { realmURL, token };
    // Held before the realm takes it, so the realm knows it for a connect
    // session from the start and never tries to mint it again.
    holdConnectSession(session);
    this.held = session;
    this.realm.getOrCreateRealmResource(realmURL, undefined, {
      exact: true,
    }).token = token;
    return true;
  }

  private restore(): void {
    let held = heldConnectSession();
    if (!held) {
      return;
    }
    if (held.realmURL !== this.realmURL || connectSessionExpired(held.token)) {
      this.forget(held);
      return;
    }
    this.held = held;
    let resource = this.realm.getOrCreateRealmResource(
      held.realmURL,
      undefined,
      { exact: true },
    );
    if (resource.token !== held.token) {
      resource.token = held.token;
    }
  }

  private forget(held = this.held ?? heldConnectSession()): void {
    forgetConnectSession();
    this.held = undefined;
    if (held) {
      this.realm
        .getOrCreateRealmResource(held.realmURL, undefined, { exact: true })
        .clearRealmSession();
    }
  }
}

declare module '@ember/service' {
  interface Registry {
    'boxel-connect': BoxelConnectService;
  }
}
