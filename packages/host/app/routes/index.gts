import { action } from '@ember/object';
import Route from '@ember/routing/route';
import type RouterService from '@ember/routing/router-service';
import type Transition from '@ember/routing/transition';
import { service } from '@ember/service';
import { isTesting } from '@embroider/macros';

import window from 'ember-window-mock';
import stringify from 'safe-stable-stringify';

import {
  HOST_APP_QUERY_PARAMS,
  isCardErrorJSONAPI,
  isRedirectRoutingRule,
} from '@cardstack/runtime-common';
import { isFileDefInstance } from '@cardstack/runtime-common/code-ref';

import { Submodes } from '@cardstack/host/components/submode-switcher';
import ENV from '@cardstack/host/config/environment';
import type IndexController from '@cardstack/host/controllers';
import { resolvedRealmURLHref } from '@cardstack/host/lib/realm-utils';
import {
  clearRedirectGuard,
  framing,
  holdSignInAs,
  peekSignInAs,
  redirectedRecently,
  stripSignInAs,
} from '@cardstack/host/lib/secure-sign-in';
import type { StackItemType } from '@cardstack/host/lib/stack-item';

import type BillingService from '@cardstack/host/services/billing-service';
import type CardService from '@cardstack/host/services/card-service';
import type HostModeService from '@cardstack/host/services/host-mode-service';
import type { DynamicRoutedPath } from '@cardstack/host/services/host-mode-service';
import type HostModeStateService from '@cardstack/host/services/host-mode-state-service';
import { AccountSwitchError } from '@cardstack/host/services/matrix-service';
import type MatrixService from '@cardstack/host/services/matrix-service';
import type NetworkService from '@cardstack/host/services/network';
import type OperatorModeStateService from '@cardstack/host/services/operator-mode-state-service';
import type { SerializedState as OperatorModeSerializedState } from '@cardstack/host/services/operator-mode-state-service';
import type RealmService from '@cardstack/host/services/realm';
import type RealmServerService from '@cardstack/host/services/realm-server';
import type StoreService from '@cardstack/host/services/store';
import {
  consumeLoginTokenFromUrl,
  peekLoginToken,
  stripLoginNonce,
} from '@cardstack/host/utils/login-token';

const { hostsOwnAssets } = ENV;

export type ErrorModel = {
  message: string;
  loadType: 'index' | 'card' | 'stack';
  operatorModeState: string;
};

// A dynamic route whose lookup failed or was refused. The index route's
// error state shows it, so the visitor sees that the page could not be
// loaded rather than that it does not exist. The message is for a site
// visitor: the lookup's detail (its URL and status) goes to the console
// and the host-mode log only.
class HostRouteResolutionError extends Error implements ErrorModel {
  loadType = 'card' as const;
  operatorModeState = '';
  constructor() {
    super('This page could not be loaded. Try again in a moment.');
    this.name = 'HostRouteResolutionError';
  }
}

export default class Card extends Route {
  queryParams = {
    hostModeStack: {
      refreshModel: true,
    },
    operatorModeState: {
      refreshModel: true, // Enabled so that back-forward navigation works in operator mode
    },

    // `sid` and `clientSecret` come from email verification process to reset password
    sid: { refreshModel: true },
    clientSecret: { refreshModel: true },
  } as const;

  @service declare private billingService: BillingService;
  @service declare private cardService: CardService;
  @service declare private hostModeService: HostModeService;
  @service declare private hostModeStateService: HostModeStateService;
  @service declare private matrixService: MatrixService;
  @service declare private operatorModeStateService: OperatorModeStateService;
  @service declare private router: RouterService;
  @service declare private store: StoreService;
  @service declare private network: NetworkService;
  @service declare realm: RealmService;
  @service declare realmServer: RealmServerService;

  didMatrixServiceStart = false;
  // True while `switchAccount` runs; the runs of the model hook it causes come
  // in between, before the switch is over.
  private switchingAccounts = false;
  initialLoading = true;

  @action
  loading(transition: Transition) {
    transition.finally(() => {
      // The loading template will be shown only during the initial load of the app
      this.initialLoading = false;
    });

    return this.initialLoading && !this.hostModeService.isActive;
  }

  // WARNING! Make sure we are _very_ careful with our async in this model. This
  // model hook is called _every_  time
  // OperatorModeStateService.schedulePersist() is called (due to the fact we
  // care about the back button, see note at bottom). Because of that make sure
  // that there is as little async as possible in this model hook.
  async model(
    params: {
      authRedirect?: string;
      cardPath?: string;
      path: string;
      operatorModeState: string;
      openProfileSettings?: string | null;
    },
    transition: Transition,
  ) {
    if (this.hostModeService.isActive) {
      let normalizedPath = params.path ?? '';
      // CS-10055: a routing rule in the realm config can map a bare path
      // to a target card. When the path matches a serve rule, use the
      // rule's target id directly; otherwise resolve the path as a card
      // URL under the host-mode origin. A redirect rule is never
      // rendered — navigate to its target instead, mirroring the 3xx
      // the server answers for a full-page request to this path, query
      // string included (`params` holds only the pathname).
      let routed = this.hostModeService.resolveRoutedPath(
        normalizedPath || '/',
      );
      if (routed) {
        // Leaving through a fixed route leaves no dynamic page behind to
        // keep: coming back to one runs its lookup again.
        this.hostModeService.rememberDynamicRoutedPath(normalizedPath);
      }
      if (routed && isRedirectRoutingRule(routed)) {
        this.hostModeService.redirectTo(
          routed.redirectTo,
          this.forwardableQueryParams(transition),
        );
        return;
      }
      // A path no fixed rule matches goes through the realm's dynamic
      // routes, as a full page load of it does on the server: a card id
      // template, a field match, a nested or a dynamic redirect route. A
      // lookup that fails shows an error state, not the not-found page.
      // When no route resolves the path, it loads as a card URL.
      let dynamic: DynamicRoutedPath | undefined;
      if (!routed) {
        dynamic =
          await this.hostModeService.resolveDynamicRoutedPath(normalizedPath);
        // The visitor may have moved on while the lookup ran. A result for
        // a transition that was aborted is neither rendered nor followed,
        // so a late redirect cannot replace the page they went to.
        if (transition.isAborted) {
          return;
        }
        // Only now is this the page the visitor is on, so only now may the
        // result be kept for it.
        this.hostModeService.rememberDynamicRoutedPath(normalizedPath, dynamic);
        if (dynamic?.kind === 'redirect') {
          this.hostModeService.redirectTo(
            dynamic.redirectTo,
            this.forwardableQueryParams(transition),
          );
          return;
        }
        if (dynamic?.kind === 'error') {
          console.error(
            `host route lookup for /${normalizedPath} failed`,
            dynamic.error,
          );
          throw new HostRouteResolutionError();
        }
      }
      let cardUrl =
        dynamic?.kind === 'card'
          ? dynamic.cardHref
          : (routed?.id ??
            `${this.hostModeService.hostModeOrigin}/${normalizedPath}`);
      let card = await this.store.get(cardUrl);
      // A page that simulates host mode knows its site by the realm of the
      // card it shows, which its links are followed within. A visitor who
      // isn't signed in knows no realm until it is looked up.
      if (this.hostModeService.simulatingHostMode) {
        await this.realm.findRealmURLOf(cardUrl);
      }
      return card;
    }

    let { operatorModeState, cardPath } = params;

    // A link that names the account to sign in as (`?signInAs=`, from an
    // older boxel-cli's `boxel browse` on an OAuth profile). Signed in as another
    // account, the stored session isn't booted: <SecureSignIn> sends the user
    // to the secure origin to sign in as the named account, and the login
    // token it hands back switches accounts below. Signed out, or holding a
    // session for that account, the app boots as usual and drops the
    // parameter once that session is up; should the stored session be dead,
    // <SecureSignIn> names the account it holds. A frame is never navigated,
    // and a page back from the secure origin without switching boots the
    // stored account rather than going round again.
    let signInAs = peekLoginToken() ? undefined : peekSignInAs();
    if (signInAs && !this.didMatrixServiceStart) {
      await this.matrixService.ready;
      let storedUser = this.matrixService.persistedUserId;
      if (storedUser && storedUser !== signInAs) {
        if (!framing.isFramed() && !redirectedRecently()) {
          return;
        }
        stripSignInAs();
      } else {
        holdSignInAs(signInAs);
      }
    } else if (signInAs) {
      stripSignInAs();
    }

    // Account switch: a loginToken next to a session stored in this browser
    // means "switch to the token's account" (`boxel browse --profile B` against
    // a browser signed in as A). Run this BEFORE booting the stored session — a
    // days-old session may be revoked server-side, and booting it first would
    // fail, drop the unregistered token in logout()'s transition, and skip the
    // switch entirely. When there is no stored session the browser is logged
    // out, so <SecureSignIn> consumes the token instead; we don't handle that
    // here.
    let loginToken = peekLoginToken();
    let controller = this.operatorModeStateService.operatorModeController;
    let confirmed = controller.confirmedSignIn;
    controller.confirmedSignIn = null;
    if (!loginToken) {
      // A nonce handed back with no token, as when the user went back from
      // the secure origin without signing in, is only noise in the address.
      stripLoginNonce();
    }
    if (loginToken) {
      // `persistedUserId` reads the storage handle that `loadState` assigns
      // (behind an awaited `requestStorageAccess()` on the iframe path). Await
      // `ready` before gating on it, or a cold load reads `undefined` and falls
      // through to booting the stored session — the behavior this block removes.
      await this.matrixService.ready;
    }
    // Single-use: stripped up front so a refresh can't retry. A hand-off
    // missing its account or device comes back null and switches nothing.
    let handoff =
      confirmed?.handoff ??
      (loginToken && this.matrixService.persistedUserId
        ? consumeLoginTokenFromUrl()
        : null);
    let redeemed = confirmed?.auth;
    // A token the app didn't ask for (`boxel browse`'s `?loginToken`) is
    // redeemed first to name its account, and switches only once the user
    // agrees: anyone can send a link carrying a token for their own account
    // (ADR 005 §1.7). A token for the account already signed in asks nothing.
    if (handoff?.unsolicited && !redeemed) {
      try {
        redeemed = await this.matrixService.redeemLoginToken(handoff);
      } catch (e) {
        controller.accountSwitchFailed = true;
        console.error('Login token failed to redeem; showing failure page', e);
        return;
      }
      if (redeemed.user_id !== this.matrixService.persistedUserId) {
        controller.pendingSignIn = { handoff, auth: redeemed };
        return;
      }
    }
    if (handoff) {
      let didStart = this.didMatrixServiceStart;
      controller.accountSwitchFailed = false;
      try {
        // switchAccount boots the new account with refreshRoutes, which
        // re-enters this hook; set the one-shot flag first so that re-run skips
        // the boot below (the new session is already up).
        this.didMatrixServiceStart = true;
        this.switchingAccounts = true;
        try {
          await this.matrixService.switchAccount(handoff, redeemed);
        } finally {
          this.switchingAccounts = false;
        }
        // The confirmation page stays up through the switch: the old account
        // is signed out before the new one boots, and the sign-in page shown
        // in between would send the user to the secure origin.
        controller.pendingSignIn = null;
        // Signed in: the next signed-out arrival is a new one, which
        // redirects, as after <SecureSignIn>'s own sign-in.
        clearRedirectGuard();
        if (confirmed && cardPath) {
          // The switch signed the old account out while the confirmation page
          // was up, which put an empty workspace in the URL beside the link's
          // card, so the new session opened the workspace chooser. Open the
          // card the link named instead.
          let queryParams = { cardPath, operatorModeState: undefined };
          if (params.path) {
            this.router.transitionTo('index', params.path, { queryParams });
          } else {
            this.router.transitionTo('index-root', { queryParams });
          }
        }
        return;
      } catch (e) {
        this.didMatrixServiceStart = didStart;
        controller.pendingSignIn = null;
        if (e instanceof AccountSwitchError && e.phase === 'redeem') {
          // The token was bad/expired and nothing was torn down, so the current
          // account is intact. Show the "couldn't switch accounts" page instead
          // of booting; its "Back to home" recovers into the current account.
          controller.accountSwitchFailed = true;
          console.error(
            'Account switch failed before teardown; showing failure page',
            e,
          );
          return;
        }
        // A post-teardown (boot) or unknown failure means the previous account
        // is already gone. Fall through: the boot below re-establishes whichever
        // account is persisted now — recovering the switch or landing on login.
        console.error('Error consuming loginToken; falling back to boot', e);
      }
    }

    if (!this.didMatrixServiceStart) {
      await this.matrixService.ready;
      await this.matrixService.start();
      this.didMatrixServiceStart = true;
      if (signInAs && this.matrixService.isLoggedIn) {
        stripSignInAs();
      }
    } else if (this.matrixService.needsPostLoginRecovery) {
      // `start()` above is a one-shot (guarded by `didMatrixServiceStart`). If
      // `postLoginCompleted` was cleared after that first start while there's
      // still persisted auth to boot from — a `resetState()` racing a
      // re-navigation — the guard alone would strand the app on the login form.
      // Re-run `start()` to re-establish the post-login session before falling
      // through.
      if (isTesting()) {
        console.warn(
          `[login-diag] index route recovering post-login session: ` +
            JSON.stringify(this.matrixService.loginReadinessDebug),
        );
      }
      await this.matrixService.start();
      if (isTesting() && !this.matrixService.isLoggedIn) {
        console.warn(
          `[login-diag] index route post-login recovery did not restore session: ` +
            JSON.stringify(this.matrixService.loginReadinessDebug),
        );
      }
    }

    // Any path that reaches the boot has moved past a prior failed switch (the
    // failure return is above this point), so clear the flag. "Back to home"
    // relies on this: it navigates here without clearing the flag itself, so the
    // failure page stays up through the boot (the loading template covers it)
    // rather than flashing the login form, and clears only once we're booted.
    this.operatorModeStateService.operatorModeController.accountSwitchFailed = false;
    // A switch the user agreed to clears it itself once it is over. Any other
    // run is past the confirmation page, as after the user declined it, even
    // when the stored session failed to boot and the sign-in page comes next.
    if (!this.switchingAccounts) {
      this.operatorModeStateService.operatorModeController.pendingSignIn = null;
    }

    if (!this.matrixService.isLoggedIn) {
      if (isTesting()) {
        console.warn(
          `[login-diag] index route rendering login form: didMatrixServiceStart=${this.didMatrixServiceStart} ` +
            JSON.stringify(this.matrixService.loginReadinessDebug),
        );
      }
      return; // Show login component
    }

    if (params.authRedirect) {
      window.location.href = params.authRedirect;
      return;
    }

    // Read from `params`, not the controller: `Route#setup` does not write this
    // transition's params onto the controller until after `model()` resolves.
    this.consumeProfileSettingsDeepLink(params.openProfileSettings);

    if (!isTesting()) {
      // we don't want to fetch subscription data in integration tests
      // we need to fetch the subscription data right after login
      await this.billingService.initializeSubscriptionData();
    }
    // Do not need to wait for these to complete,
    // in the workspace chooser we'll retrigger login and wait for them to complete
    // and when fetching cards or files we have reauthentication mechanism.
    this.matrixService.loginToRealms();

    let pathOrCardPath = cardPath ?? params.path;

    let resolvedItem = pathOrCardPath
      ? await this.resolvePathToStackItem(pathOrCardPath)
      : undefined;
    let stacks: { id: string; format: string; type?: StackItemType }[][] = [];
    if (resolvedItem) {
      // Only carry `type` when the resolved instance is a file. The canonical
      // serializer (OperatorModeStateService.rawStateWithSavedCardsOnly)
      // omits `type` for cards, so emitting `type: 'card'` here would diverge
      // from the canonical string and trip the equality guard on every
      // subsequent model refresh.
      let stackItem: { id: string; format: string; type?: StackItemType } = {
        id: resolvedItem.id,
        format: 'isolated',
      };
      if (resolvedItem.type === 'file') {
        stackItem.type = 'file';
      }
      stacks = [[stackItem]];
    }
    let operatorModeStateObject = operatorModeState
      ? JSON.parse(operatorModeState)
      : undefined;
    if (
      !operatorModeStateObject ||
      (operatorModeStateObject.submode === Submodes.Interact &&
        operatorModeStateObject.stacks.length === 0 &&
        operatorModeStateObject.workspaceChooserOpened !== true)
    ) {
      let routeName = params.path ? 'index' : 'index-root';
      let routeArgs = params.path ? [params.path] : [];

      this.router.transitionTo(routeName, ...routeArgs, {
        queryParams: {
          cardPath: undefined,
          // Consumed just above when there is a session to act on it, and
          // dropped here either way: the router would otherwise rebuild this
          // param from its own cache and put the request back in the URL after
          // the modal has already been opened.
          openProfileSettings: undefined,
          operatorModeState: stringify({
            stacks,
            submode: Submodes.Interact,
            aiAssistantOpen: this.operatorModeStateService.aiAssistantOpen,
            workspaceChooserOpened: stacks.length === 0,
          } as OperatorModeSerializedState),
        },
      });
      return;
    } else {
      if (this.operatorModeStateService.serialize() === operatorModeState) {
        // If the operator mode state in the query param is the same as the one we have in memory,
        // we don't want to restore it again, because it will lead to rerendering of the stack items, which can
        // bring various annoyances, e.g reloading of the items in the index card.
        // We will reach this point when the user manipulates the stack and the operator state service will set the
        // query param, which will trigger a refresh of the model, which will call the model hook again.
        // The model refresh happens automatically because we have operatorModeState: { refreshModel: true } in the queryParams.
        // We have that because we want to support back-forward navigation in operator mode.
        return;
      }
      await this.operatorModeStateService.restore(
        operatorModeStateObject || { stacks: [] },
      );

      return;
    }
  }

  // `?openProfileSettings` deep link — a marketing page links straight into
  // the profile settings modal, optionally scrolled to a section.
  //
  // Called from two points, because the request can be lost at either one:
  //
  //   - from `model()`, ahead of the redirect it performs for a URL carrying no
  //     `operatorModeState`. That redirect aborts the transition before the
  //     router has written this param onto the controller, and it rebuilds the
  //     param set from the router's own cache — which never learned the value,
  //     so the request would be dropped from both the controller and the URL.
  //   - from `setupController`, which runs immediately after `Route#setup`
  //     rewrites every declared param onto the controller from the transition's
  //     captured values. Without this, a transition that captured the param
  //     before it was consumed puts it straight back.
  //
  // Consuming on the route rather than when a component is constructed is what
  // makes the timing irrelevant: both points run at fixed places in the
  // transition, whereas the submode layout is mounted and unmounted by the
  // authentication gate and so reads the param at whatever moment the session
  // happens to settle.
  //
  // A logged-out arrival renders <Auth /> instead of the modal, so the request
  // is left in the URL to outlive the login form; the post-login route refresh
  // brings it back here with a session to open it against.
  //
  // Nulled on consumption, like `sid` in matrix/auth.gts, so the modal does not
  // reopen on the model refresh every `schedulePersist()` triggers, and so the
  // request does not survive into a URL someone might share.
  private consumeProfileSettingsDeepLink(requested?: string | null) {
    let controller = this.operatorModeStateService.operatorModeController;
    requested = requested ?? controller.openProfileSettings;
    if (!requested) {
      return;
    }
    if (!this.matrixService.isLoggedIn) {
      if (isTesting()) {
        console.warn(
          `[profile-deep-link] holding ${requested} for the login form`,
        );
      }
      return;
    }
    controller.openProfileSettings = null;
    if (isTesting()) {
      console.warn(`[profile-deep-link] opening settings on ${requested}`);
    }
    // An unrecognized value still opens settings: this param is linked from
    // external pages, so a stale or mistyped link degrades to the modal's
    // default view rather than doing nothing.
    this.operatorModeStateService.openProfileSettings(
      requested === 'subscription' ? 'subscription' : undefined,
    );
  }

  setupController(
    controller: IndexController,
    model: ReturnType<StoreService['get']>,
    transition: Transition,
  ) {
    super.setupController(controller, model, transition);
    this.consumeProfileSettingsDeepLink();
  }

  // Query params to carry onto a redirect rule's target, read from the
  // transition rather than `window.location.search` — with
  // HistoryLocation the location still points at the URL being navigated
  // away from while the transition is in flight.
  //
  // The app's own params are dropped, matching what serve-index forwards
  // on the equivalent HTTP redirect. On this side there is an extra
  // reason to: the router hydrates every declared param onto
  // `transition.to.queryParams` using its controller default whether or
  // not it was in the URL, so forwarding them blind would append values
  // that were never there (`debug=false` on every redirect). Foreign
  // params (`utm_source` and friends) pass through untouched.
  private forwardableQueryParams(
    transition: Transition,
  ): Record<string, unknown> {
    let queryParams = transition.to?.queryParams ?? {};
    return Object.fromEntries(
      Object.entries(queryParams).filter(
        ([key]) => !HOST_APP_QUERY_PARAMS.includes(key),
      ),
    );
  }

  async afterModel(
    model: ReturnType<StoreService['get']>,
    transition: Transition,
  ) {
    await super.afterModel(model, transition);

    if (!this.hostModeService.isActive) {
      return;
    }

    let stackParam = transition.to?.queryParams?.hostModeStack as
      | string
      | undefined;
    let primaryCardId = (model && 'id' in model ? model.id : null) as
      | string
      | null;
    let routePath = (transition.to?.params?.path as string) ?? '';

    this.hostModeStateService.restore({
      primaryCardId,
      routePath,
      serializedStack: stackParam,
    });

    let stackItems = this.hostModeStateService.stackItems;
    let headCardId =
      stackItems.length > 0 ? stackItems[stackItems.length - 1] : primaryCardId;
    // A page whose card is not found or failed shows the realm's 404 or
    // 500 page, so the page's head, its title included, is that card's.
    let statusCardId =
      stackItems.length === 0 && model
        ? this.hostModeService.statusCardIdFor(
            primaryCardId,
            isCardErrorJSONAPI(model) ? model : undefined,
          )
        : undefined;

    await this.hostModeService.updateHeadTemplate(statusCardId ?? headCardId, {
      statusPage: Boolean(statusCardId),
    });
  }

  private async resolvePathToStackItem(
    cardPath: string,
  ): Promise<{ id: string; type: StackItemType } | undefined> {
    let cardUrl;
    if (hostsOwnAssets) {
      // availableRealmIdentifiers is set in matrixService.start(), so we can use it here
      // The question here is which realm *serves* this card path, so the
      // comparison is against each realm's mounted URL path. A registered
      // prefix does not carry one: `@cardstack/base/` names two namespace
      // segments while the realm it maps to is mounted at `/base/`, so
      // comparing the prefix directly matches nothing. Resolve first, then
      // match — and the match doubles as the base below, which `new URL`
      // accepts only in URL form.
      let vn = this.network.virtualNetwork;
      let realmUrl = this.realmServer.availableRealmIdentifiers
        .map((identifier) => resolvedRealmURLHref(vn, identifier))
        .find((resolvedRealmUrl) => {
          let realmPathParts = new URL(resolvedRealmUrl).pathname
            .split('/')
            .filter((part) => part !== '');
          let cardPathParts = cardPath!
            .split('/')
            .filter((part) => part !== '');
          let isMatch = false;
          for (let i = 0; i < realmPathParts.length; i++) {
            if (realmPathParts[i] === cardPathParts[i]) {
              isMatch = true;
            } else {
              isMatch = false;
              break;
            }
          }
          return isMatch;
        });
      // The fallback is a realm identifier as well: `defaultReadableRealm.path`
      // is a key of `realm.realms`, which is keyed by whatever spelling created
      // each resource, or else the configured base realm URL. So it gets the
      // same resolution as the entries above rather than being assumed a URL.
      cardUrl = new URL(
        `/${cardPath}`,
        realmUrl ??
          resolvedRealmURLHref(vn, this.realm.defaultReadableRealm.path),
      ).href;
    } else {
      cardUrl = new URL(cardPath, window.location.origin).href;
    }

    // we only get an instance to understand its canonical URL so it's ok to
    // fetch one that is detached from the store as we only care about its id.
    // For a URL pointing at a binary file (e.g. an image), the store's card
    // path auto-reroutes to a file-meta load and returns a FileDef — so the
    // resulting stack item lands on FileDef isolated rendering instead of
    // failing to hydrate the URL as a CardDef.
    let resolved = await this.store.get(cardUrl);
    let canonicalUrl = resolved?.id;
    if (!canonicalUrl) {
      // TODO: show a 404 page
      // https://linear.app/cardstack/issue/CS-7364/show-user-a-clear-message-when-they-try-to-access-a-realm-they-cannot
      alert(`Card not found: ${cardUrl}`);
      return undefined;
    }
    return {
      id: canonicalUrl,
      type: isFileDefInstance(resolved) ? 'file' : 'card',
    };
  }
}
