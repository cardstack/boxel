import { service } from '@ember/service';

import { heldPolicyOpenings } from '../lib/held-policy-openings';
import HostBaseTool from '../lib/host-base-tool';

import type RealmServerService from '../services/realm-server';
import type * as BaseToolModule from '@cardstack/base/command';

// Whether a workspace's policy holds back calls that people who aren't signed
// in would make with a key shared into the workspace, and how many keys
// allowing them would put in front of such callers. A policy whose rules its
// code computes can come to open such calls without a save that asks first,
// and the workspace holds them back until one of its direct writers allows
// them. Only a direct writer sees this; for anyone else it isn't visible.
export default class ListHeldPolicyOpeningsTool extends HostBaseTool<
  typeof BaseToolModule.RealmKeySharesInput,
  typeof BaseToolModule.HeldPolicyOpeningsResult
> {
  @service declare private realmServer: RealmServerService;

  static actionVerb = 'List';

  description =
    "Say whether a workspace's (realm) policy holds back calls that people who aren't signed in would make with its shared API keys, waiting for one of its direct writers to allow them, and how many keys allowing them would expose. Only the workspace's direct writers see this; for anyone else the result is not visible.";

  async getInputType() {
    let commandModule = await this.loadToolModule();
    const { RealmKeySharesInput } = commandModule;
    return RealmKeySharesInput;
  }

  requireInputFields = ['realm'];

  protected async run(
    input: BaseToolModule.RealmKeySharesInput,
  ): Promise<BaseToolModule.HeldPolicyOpeningsResult> {
    let commandModule = await this.loadToolModule();
    const { HeldPolicyOpeningsResult } = commandModule;
    let audit = await heldPolicyOpenings(this.realmServer, input.realm);
    return new HeldPolicyOpeningsResult({
      visible: audit !== undefined,
      keys: audit?.entries.length ?? 0,
    });
  }
}
