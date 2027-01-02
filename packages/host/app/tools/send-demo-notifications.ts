import { service } from '@ember/service';

import { NOTIFICATIONS_PATH } from '@cardstack/runtime-common/notifications';

import HostBaseTool, { type ClickReason } from '../lib/host-base-tool';

import type RealmServerService from '../services/realm-server';
import type * as BaseToolModule from '@cardstack/base/command';

// Asks the realm server to send its own user a made-up notification, for the
// Notification Lab card. Only a local realm server started with
// NOTIFICATION_DEMO answers: any other says 404, which the card explains.
//
// Card code calls this tool. It isn't one of the assistant's workspace
// capabilities (ADR 022 §1.1): no skill offers it to the model.
export default class SendDemoNotificationsTool extends HostBaseTool<
  typeof BaseToolModule.SendDemoNotificationsInput,
  typeof BaseToolModule.SendDemoNotificationsResult
> {
  @service declare private realmServer: RealmServerService;

  static actionVerb = 'Send';

  description =
    'Send the signed-in user a made-up notification, on a local realm server that allows it.';

  static clickReasonsFor(): ClickReason[] {
    return [
      {
        call: 'Send a made-up notification',
        reason: 'It adds to your notifications.',
      },
    ];
  }

  async getInputType() {
    let { SendDemoNotificationsInput } = await this.loadToolModule();
    return SendDemoNotificationsInput;
  }

  requireInputFields = ['sample'];

  protected async run({
    sample,
  }: BaseToolModule.SendDemoNotificationsInput): Promise<BaseToolModule.SendDemoNotificationsResult> {
    let { SendDemoNotificationsResult } = await this.loadToolModule();
    let response = await this.realmServer.authedFetch(
      new URL(`${NOTIFICATIONS_PATH.slice(1)}/_demo`, this.realmServer.url)
        .href,
      {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ sample }),
      },
    );
    return new SendDemoNotificationsResult({
      ok: response.ok,
      status: response.status,
    });
  }
}
