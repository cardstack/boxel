import { service } from '@ember/service';

import HostBaseTool from '../lib/host-base-tool';
import {
  SECURE_WINDOW_MODES,
  isSecureWindowMode,
  isSecureWindowName,
  secureWindowURL,
  type SecureWindowRequest,
  type SecureWindowTarget,
} from '../lib/secure-window';

import type OAuthProviderService from '../services/oauth-provider';
import type SecureWindowService from '../services/secure-window';
import type * as BaseToolModule from '@cardstack/base/command';

// Opens the secure window, where the user enters, replaces, shares or swaps in a key,
// connects an account at a service by signing in there through an OAuth
// app, or sees and disconnects the apps connected to their Boxel account
// (only while the realm server's OAuth provider is on). This is the one way
// the app, a card and the AI assistant start that,
// so a user learns one flow and nothing builds a form of its own for a
// credential. The caller names what the key is for; it passes no destination
// and gets no value back, only whether the window opened. When the browser
// blocks the popup, the app shows a button that opens it on the user's click,
// and the result says so.
export default class OpenSecureWindowTool extends HostBaseTool<
  typeof BaseToolModule.OpenSecureWindowInput,
  typeof BaseToolModule.OpenSecureWindowResult
> {
  @service declare private secureWindow: SecureWindowService;
  @service declare private oauthProvider: OAuthProviderService;

  static actionVerb = 'Open';

  description = `Open the Boxel popup, a window on Boxel's secure address and the only place a user enters or shares an API key, connects an account at a service, or disconnects an app connected to their Boxel account. In the chat, call the window "the Boxel popup" or "the popup", never "the secure window". Call it once when an operation is refused "Binding not approved" and the refusal names a credential slot "for the invoking user's own key", or a card says it needs the user's own key, and tell the user in the chat what you are opening and why. A stored key does not by itself fill the slot, so never reopen the popup when the same refusal comes back. Never ask the user for a key, token, password or other credential in the chat. mode "enter-key": add a key, for an operation on a card instance (cardId and operation) or on a card type (module, name, realm and operation). mode "replace-key": replace the key an operation sends, when it is refused "Credential rejected", for an operation on a card instance (cardId and operation) or on a card type (module, name, realm and operation); the popup finds the key from the user's approval, and when a workspace's shared key fills the slot the popup tells the user who can replace the key. mode "share-key": share one of the user's keys into a workspace (realm). Where that workspace's policy lets people who aren't signed in make calls that send a shared key (its realm.json policy card has a grant whose where is actor() == "anonymous" on a callApi whose every slot is {{apiKey}}), sharing a key there means they will use it, and only a key whose owner allows anonymous use (on the key's page) can be shared there: tell the user so in the same reply before opening it. mode "connect": connect the user's account at a service that signs in with OAuth (such as GitHub), where the user signs in at the service itself instead of pasting a key; pass the same cardId and operation, or module, name, realm and operation, as for "enter-key", or a realm alone to offer the apps shared into that workspace, or reconnect alone (the key id of one of the user's connections that a service no longer accepts) to sign that connection in again. mode "swap-key": put one of the user's keys into a workspace's (realm) share that is suspended or whose key the service refused (share, the share's id). mode "share-limits": change the limits of a workspace's (realm) share (share, the share's id) of one of the user's own keys. mode "approve": approve the operation a card is blocked on when its readiness answers "needs-approval", passing that one operation and its cardId (or module, name and realm); the popup gathers every other operation on the card that needs approving into the same confirmation, so call it once, never once per operation. For switched-on automations waiting for key approval, first call list-waiting-automation-approvals for the workspace, tell the user in a few short lines what changed (its changes) and quote its code, saying the popup must show the same code and to close it if it doesn't; then pass mode "approve" with automations (every automation card id it listed) and nothing else, once: the popup approves them all in one confirmation. For one automation alone, call list-waiting-automation-approvals with automation set to its card id, quote the code that answers, and pass automation (the same card id) here instead of automations: a code covers exactly the automations listed, so the code for the whole workspace does not match a popup opened for one. Never approve on the user's behalf: only their click in the popup approves. mode "review-changes": the same, when readiness answers "needs-reapproval", to review what changed. mode "connected-apps": show the apps connected to the user's Boxel account (such as an AI assistant or boxel-cli signed in with OAuth), where the user can disconnect one; open it only when the user asks to see or disconnect them, and pass nothing else. reason: one short line the popup shows as the opener's words. The result says only whether the popup opened ("opened") or the browser blocked the popup ("blocked"), and never says what the user did in the popup. On "blocked", the app shows the user a dialog with an "Open the popup" button: tell the user to click "Open the popup" to continue.`;

  async getInputType() {
    let commandModule = await this.loadToolModule();
    const { OpenSecureWindowInput } = commandModule;
    return OpenSecureWindowInput;
  }

  requireInputFields = ['mode'];

  protected async run(
    input: BaseToolModule.OpenSecureWindowInput,
  ): Promise<BaseToolModule.OpenSecureWindowResult> {
    let request = secureWindowRequest(input);
    if (request.mode === 'connected-apps') {
      // A known answer is read without waiting, so the window opens in the
      // same task as the click that asked for it, which a browser needs to
      // let a popup through. Only an unknown answer waits on the realm
      // server; a popup that is blocked then still opens from the fallback's
      // button.
      let isOn = this.oauthProvider.isOn ?? (await this.oauthProvider.check());
      if (isOn === undefined) {
        throw new Error(
          'Could not check whether Connected apps is available: the realm server did not answer. Try again',
        );
      }
      if (!isOn) {
        throw new Error(
          'Connected apps is not available on this server: apps cannot connect to Boxel accounts here',
        );
      }
    }
    let status = this.secureWindow.open(secureWindowURL(request));
    let commandModule = await this.loadToolModule();
    const { OpenSecureWindowResult } = commandModule;
    return new OpenSecureWindowResult({ status });
  }
}

function secureWindowRequest(
  input: BaseToolModule.OpenSecureWindowInput,
): SecureWindowRequest {
  let { mode } = input;
  if (!isSecureWindowMode(mode)) {
    throw new Error(
      `mode must be one of ${SECURE_WINDOW_MODES.map((m) => `"${m}"`).join(', ')}`,
    );
  }
  let automations = (input.automations ?? [])
    .map((a) => a?.trim())
    .filter((a): a is string => Boolean(a));
  if ((input.automation?.trim() || automations.length) && mode !== 'approve') {
    throw new Error('automation and automations are for the approve mode only');
  }
  if (mode === 'connected-apps') {
    // The page lists every app on the account, so it is opened for nothing
    // in particular, and with no line from its opener.
    return { mode };
  }
  let reason = input.reason?.trim() || undefined;
  if (mode === 'share-key') {
    return { mode, realm: name('realm', input.realm), reason };
  }
  if (mode === 'swap-key' || mode === 'share-limits') {
    let share = input.share?.trim();
    if (!share) {
      throw new Error('share is required');
    }
    return { mode, realm: name('realm', input.realm), share, reason };
  }
  if (mode === 'connect' && input.reconnect?.trim()) {
    if (targetOf(input) || input.realm?.trim()) {
      throw new Error(
        'a reconnect names the connection (reconnect, its key id) alone, without cardId, module, name or realm',
      );
    }
    return { mode, reconnect: input.reconnect.trim(), reason };
  }
  if (input.reconnect?.trim()) {
    throw new Error('reconnect is for the connect mode only');
  }
  if (mode === 'connect') {
    let target = targetOf(input);
    // A type target names its realm; otherwise a realm alone is what the
    // account is connected for.
    if (!target && input.realm?.trim()) {
      return { mode, realm: name('realm', input.realm), reason };
    }
    return { mode, target, reason };
  }
  let target = targetOf(input);
  if (mode === 'replace-key') {
    if (!target?.operation) {
      throw new Error(
        'replace-key is for an operation on a card (cardId and operation) or a card type (module, name, realm and operation)',
      );
    }
    return {
      mode,
      target: target as SecureWindowTarget & { operation: string },
      reason,
    };
  }
  if (mode === 'approve' && automations.length) {
    if (target || input.automation?.trim()) {
      throw new Error(
        'an approval of several automations names their automation cards (automations) alone',
      );
    }
    return {
      mode,
      automations: automations.map((a) => name('automations', a)),
      reason,
    };
  }
  if (mode === 'approve' && input.automation?.trim()) {
    if (target) {
      throw new Error(
        "an automation's approval names the automation card (automation) alone, without cardId, module or name",
      );
    }
    return {
      mode,
      automation: name('automation', input.automation),
      reason,
    };
  }
  if (mode === 'approve' || mode === 'review-changes') {
    if (!target?.operation) {
      throw new Error(
        'an approval names the operation, on the card (cardId) or card type (module, name and realm) it is blocked on',
      );
    }
    return { mode, target, reason };
  }
  return { mode, target, reason };
}

function targetOf(
  input: BaseToolModule.OpenSecureWindowInput,
): SecureWindowTarget | undefined {
  let operation = input.operation?.trim() || undefined;
  if (input.cardId) {
    return {
      kind: 'instance',
      card: name('cardId', input.cardId),
      operation,
    };
  }
  if (input.module || input.name) {
    if (!input.name?.trim()) {
      throw new Error('a card type needs its export name (name)');
    }
    return {
      kind: 'type',
      module: name('module', input.module),
      name: input.name.trim(),
      realm: name('realm', input.realm),
      operation,
    };
  }
  if (operation) {
    throw new Error(
      'an operation needs the card (cardId) or card type (module, name and realm) it is on',
    );
  }
  return undefined;
}

// A realm, card or module, as the window reads one: an http(s) URL or a
// prefix-form id.
function name(field: string, value: string | undefined): string {
  let trimmed = value?.trim();
  if (!trimmed) {
    throw new Error(`${field} is required`);
  }
  if (!isSecureWindowName(trimmed)) {
    throw new Error(`${field} must be a URL or a prefix-form id`);
  }
  return trimmed;
}
