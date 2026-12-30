import { service } from '@ember/service';

import {
  confirmHeldPolicyOpenings,
  heldPolicyOpenings,
} from '../lib/held-policy-openings';
import HostBaseTool from '../lib/host-base-tool';

import type PolicyAuditConfirmationService from '../services/policy-audit-confirmation';
import type RealmServerService from '../services/realm-server';
import type * as BaseToolModule from '@cardstack/base/command';

// Shows a workspace's direct writer the shared keys its policy holds back
// from people who aren't signed in, in the same modal a policy save asks
// with, and allows them only if the person does. Nothing is allowed without
// that click, whoever runs the tool.
export default class ConfirmHeldPolicyOpeningsTool extends HostBaseTool<
  typeof BaseToolModule.RealmKeySharesInput,
  typeof BaseToolModule.ConfirmHeldPolicyOpeningsResult
> {
  @service declare private realmServer: RealmServerService;
  @service
  declare private policyAuditConfirmation: PolicyAuditConfirmationService;

  static actionVerb = 'Review';

  // Allowing this puts people's keys in front of anyone on the internet, so
  // the tool always waits for the user's click, even in a mode that runs
  // other tools on its own.
  static neverAutoExecutes = true;

  description =
    "Show the user the shared API keys a workspace's (realm) policy holds back from people who aren't signed in, and allow them only if the user confirms in the dialog. Only the workspace's direct writers can.";

  async getInputType() {
    let commandModule = await this.loadToolModule();
    const { RealmKeySharesInput } = commandModule;
    return RealmKeySharesInput;
  }

  requireInputFields = ['realm'];

  protected async run(
    input: BaseToolModule.RealmKeySharesInput,
  ): Promise<BaseToolModule.ConfirmHeldPolicyOpeningsResult> {
    let commandModule = await this.loadToolModule();
    const { ConfirmHeldPolicyOpeningsResult } = commandModule;
    let audit = await heldPolicyOpenings(this.realmServer, input.realm);
    if (!audit) {
      return new ConfirmHeldPolicyOpeningsResult({ confirmed: false });
    }
    let confirmed = await this.policyAuditConfirmation.confirm(audit, {
      held: true,
    });
    if (confirmed) {
      await confirmHeldPolicyOpenings(this.realmServer, input.realm, audit);
    }
    return new ConfirmHeldPolicyOpeningsResult({ confirmed });
  }
}
