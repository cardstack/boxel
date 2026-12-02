import type Owner from '@ember/owner';
import Service, { service } from '@ember/service';

import { ToastStore } from '@cardstack/pretui/components/toaster';
import { didCancel } from 'ember-concurrency';

import type { MenuItem } from '@cardstack/boxel-ui/helpers';
import { toMenuItems, type MenuItemOptions } from '@cardstack/boxel-ui/helpers';

import type SessionService from './session';

// A card title longer than this is cut, so a long title can't fill the toast.
const MAX_SUBJECT_LENGTH = 40;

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
// trace and file paths, so it is only logged.
function messageFor(error: unknown): string {
  let status = statusOf(error);
  if (status === 403) {
    return "You don't have permission to change this workspace. Ask its owner for access.";
  }
  return 'Something went wrong. Try again.';
}

// Cut by code point, so an emoji is never split.
function shorten(text: string): string {
  let chars = Array.from(text);
  return chars.length > MAX_SUBJECT_LENGTH
    ? `${chars
        .slice(0, MAX_SUBJECT_LENGTH - 1)
        .join('')
        .trimEnd()}…`
    : text;
}

// Shows the user a toast when an action they started fails where nothing else
// on screen can say so, such as an item of a menu that has already closed.
export default class ActionFailuresService extends Service {
  @service declare private session: SessionService;

  readonly toasts = new ToastStore();

  constructor(owner: Owner) {
    super(owner);
    this.session.register(this);
  }

  resetState() {
    this.toasts.clear();
  }

  // `subject` names what the action was on, such as the card's title, so
  // the toast says which card failed when several are open. The toast offers no
  // retry: the user tries again from the menu, against the card as it is now.
  report(actionLabel: string, error: unknown, opts: { subject?: string } = {}) {
    let title = opts.subject
      ? `${actionLabel} failed for ${shorten(opts.subject)}`
      : `${actionLabel} failed`;
    console.error(title, error);
    this.toasts.show({
      // A repeat of the same failure replaces the toast already showing.
      id: title,
      title,
      message: messageFor(error),
      tone: 'danger',
      icon: true,
      // An error stays until it is dismissed.
      duration: 0,
    });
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
