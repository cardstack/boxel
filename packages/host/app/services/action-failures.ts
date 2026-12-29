import type Owner from '@ember/owner';
import Service, { service } from '@ember/service';

import { ToastStore } from '@cardstack/pretui/components/toaster';
import { didCancel } from 'ember-concurrency';

import type {
  MenuItem,
  MenuItemOptions as BoxelUIMenuItemOptions,
} from '@cardstack/boxel-ui/helpers';
import { toMenuItems } from '@cardstack/boxel-ui/helpers';

import type ClientTelemetryService from './client-telemetry';
import type SessionService from './session';
import type { MenuItemOptions } from '@cardstack/base/card-api';

// Fails the typecheck unless base's MenuItemOptions and boxel-ui's have the same
// fields. boxel-ui's MenuItem keeps only the fields it knows, so the menu would
// drop a field that only base has. Required makes a missing optional field an
// error.
type Assignable<From extends To, To> = From;
export type MenuItemOptionsMatch = [
  Assignable<Required<MenuItemOptions>, Required<BoxelUIMenuItemOptions>>,
  Assignable<Required<BoxelUIMenuItemOptions>, Required<MenuItemOptions>>,
];

// The HTTP status of a failure, from the error or from what caused it.
function statusOf(error: unknown): number | undefined {
  for (let current = error, depth = 0; current && depth < 5; depth++) {
    let status = (current as { status?: unknown }).status;
    if (typeof status === 'number') {
      return status;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

// What the toast tells the user. The error itself can carry a server's stack
// trace and file paths, so the toast leaves it out: it goes only to the console,
// to client telemetry and to Copy details.
function messageFor(error: unknown): string {
  let status = statusOf(error);
  if (status === 403) {
    return "You don't have permission to change this workspace. Ask its owner for access.";
  }
  return 'Something went wrong. Try again.';
}

function messageText(error: unknown): string {
  if (error == null) {
    return '';
  }
  let message = (error as { message?: unknown }).message;
  if (typeof message === 'string') {
    return message;
  }
  try {
    return typeof error === 'object' ? JSON.stringify(error) : String(error);
  } catch {
    return '';
  }
}

// What Copy details puts on the clipboard, for pasting into a bug report: what
// failed, the HTTP status when known, and the error's message, which can carry
// the server's response. The error's own stack is left out.
function detailsOf(title: string, error: unknown): string {
  let lines = [title];
  let status = statusOf(error);
  if (status !== undefined) {
    lines.push(`Status: ${status}`);
  }
  let message = messageText(error);
  if (message) {
    lines.push(`Error: ${message}`);
  }
  return lines.join('\n');
}

// One id for how a copy went, so copying again replaces the toast that says so.
const COPY_RESULT_ID = 'action-failure-copy-result';

// Shows the user a toast when an action they started fails where nothing else
// on screen can say so, such as an item of a menu that has already closed.
export default class ActionFailuresService extends Service {
  @service declare private clientTelemetry: ClientTelemetryService;
  @service declare private session: SessionService;

  readonly toasts = new ToastStore();

  constructor(owner: Owner) {
    super(owner);
    this.session.register(this);
  }

  // Counts resets, so a copy refused after one doesn't bring back a toast
  // from before it.
  private resets = 0;

  resetState() {
    this.resets++;
    this.toasts.clear();
  }

  // `subject` names what the action was on, such as the card's title, so
  // the toast says which card failed when several are open. The toast offers no
  // retry: the user tries again from the menu, against the card as it is now.
  report(actionLabel: string, error: unknown, opts: { subject?: string } = {}) {
    let title = opts.subject
      ? `${actionLabel} failed for ${opts.subject}`
      : `${actionLabel} failed`;
    console.error(title, error);
    this.showFailure(title, error);
    // After the toast, so telemetry can't stop it, and without the title, which
    // can name the user's card.
    this.clientTelemetry.reportCaughtError(error);
  }

  private showFailure(title: string, error: unknown) {
    this.toasts.show({
      // A repeat of the same failure replaces the toast already showing.
      id: title,
      title,
      message: messageFor(error),
      tone: 'danger',
      icon: true,
      // An error stays until it is dismissed.
      duration: 0,
      actionLabel: 'Copy details',
      onAction: () => void this.copyDetails(title, error),
    });
  }

  // The Toaster closes the toast once its action returns, so a toast of its
  // own says how the copy went. A refused copy also brings the failure back,
  // so the user keeps its message and can try again.
  private async copyDetails(title: string, error: unknown) {
    let resets = this.resets;
    try {
      // Called at once, so the copy stays inside the click.
      await navigator.clipboard.writeText(detailsOf(title, error));
    } catch (copyError) {
      console.warn('copying the failure details failed', copyError);
      // Even a copy that threw at once (no clipboard API) is answered a tick
      // later, after the Toaster has closed the toast.
      await Promise.resolve();
      if (resets !== this.resets) {
        return;
      }
      this.toasts.show({
        id: COPY_RESULT_ID,
        title: "Couldn't copy the details",
        message: 'Allow clipboard access for this site, then try again.',
        tone: 'warning',
        // The failure was announced as an alert; this only follows it up.
        priority: 'low',
        icon: true,
      });
      // Not over a newer toast with the same title.
      if (!this.toasts.items.some((item) => item.id === title)) {
        this.showFailure(title, error);
      }
      return;
    }
    if (resets === this.resets) {
      this.toasts.show({
        id: COPY_RESULT_ID,
        title: 'Details copied',
        tone: 'success',
        icon: true,
      });
    }
  }

  // The menu calls an item's action without awaiting it, so a failure here
  // would otherwise be an uncaught error the user never sees.
  menuItems(
    options: MenuItemOptions[],
    opts: { subject?: string } = {},
  ): MenuItem[] {
    return toMenuItems(
      options.map((item) => ({
        ...item,
        action: () => this.run(item.label, item.action, opts.subject),
      })),
    );
  }

  private run(label: string, action: () => unknown, subject?: string) {
    let report = (error: unknown) => this.report(label, error, { subject });
    try {
      let result = action();
      // A thenable, not only a native Promise: tasks and RSVP promises too.
      if (
        typeof (result as PromiseLike<unknown> | undefined)?.then === 'function'
      ) {
        // A canceled task didn't fail.
        Promise.resolve(result).catch((error: unknown) => {
          if (!didCancel(error)) {
            report(error);
          }
        });
      }
    } catch (error) {
      report(error);
    }
  }
}

declare module '@ember/service' {
  interface Registry {
    'action-failures': ActionFailuresService;
  }
}
