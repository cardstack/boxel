import type Owner from '@ember/owner';
import Service, { service } from '@ember/service';

import { ToastStore } from '@cardstack/pretui/components/toaster';

import type { MenuItem } from '@cardstack/boxel-ui/helpers';
import { toMenuItems, type MenuItemOptions } from '@cardstack/boxel-ui/helpers';

import type SessionService from './session';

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
  // the toast says which card failed when several are open.
  report(
    actionLabel: string,
    error: unknown,
    opts: { subject?: string; retry?: () => void } = {},
  ) {
    let title = opts.subject
      ? `${actionLabel} failed for ${opts.subject}`
      : `${actionLabel} failed`;
    console.error(title, error);
    this.toasts.show({
      title,
      message: error instanceof Error ? error.message : String(error),
      tone: 'danger',
      icon: true,
      // An error stays until it is dismissed, so it can be read in full.
      duration: 0,
      ...(opts.retry ? { actionLabel: 'Try again', onAction: opts.retry } : {}),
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
    let report = (error: unknown) =>
      this.report(label, error, {
        subject,
        retry: () => this.run(label, action, subject),
      });
    try {
      let result = action();
      if (result instanceof Promise) {
        result.catch(report);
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
