import { service } from '@ember/service';

import HostBaseTool from '../lib/host-base-tool';
import { waitingAutomationApprovals } from '../lib/key-shares';

import type RealmServerService from '../services/realm-server';
import type * as BaseToolModule from '@cardstack/base/command';

// The automations of a workspace that wait for the user's key approval, what
// changed in them since the user last approved them, and the code the
// approve page shows: what the assistant explains before it opens the popup
// once for all of them. It approves nothing.
export default class ListWaitingAutomationApprovalsTool extends HostBaseTool<
  typeof BaseToolModule.WaitingAutomationApprovalsInput,
  typeof BaseToolModule.WaitingAutomationApprovalsResult
> {
  @service declare private realmServer: RealmServerService;

  static actionVerb = 'List';

  description =
    'List the switched-on automations in a workspace (realm) that wait for the user to approve sending their keys, what changed in them since the user last approved them (changes, short lines to explain in the chat), how many calls the approval covers, and the code the Boxel popup will show beside its Approve button. Explain the changes in a few lines and quote the code, then open the popup once with open-secure-window mode "approve" and automations set to every automation id listed. To approve one automation alone, pass its card id as automation here, and as automation to open-secure-window: the code covers exactly the automations listed, so a code listed for the whole workspace does not match a popup opened for one of them. It approves nothing. Only the workspace\'s direct writers see them; for anyone else the result is not visible.';

  async getInputType() {
    let commandModule = await this.loadToolModule();
    const { WaitingAutomationApprovalsInput } = commandModule;
    return WaitingAutomationApprovalsInput;
  }

  requireInputFields = ['realm'];

  protected async run(
    input: BaseToolModule.WaitingAutomationApprovalsInput,
  ): Promise<BaseToolModule.WaitingAutomationApprovalsResult> {
    let commandModule = await this.loadToolModule();
    const { WaitingAutomationApprovalsResult, WaitingAutomationField } =
      commandModule;
    let waiting = await waitingAutomationApprovals(
      this.realmServer,
      input.realm,
      input.automation?.trim() || undefined,
    );
    return new WaitingAutomationApprovalsResult({
      visible: Boolean(waiting),
      automations: (waiting?.automations ?? []).map(
        (a) =>
          new WaitingAutomationField({ id: a.id, title: a.title ?? undefined }),
      ),
      changes: waiting?.changes?.lines ?? [],
      code: waiting?.changes?.code,
      calls: waiting?.operations.length ?? 0,
      remaining: waiting?.remaining ?? 0,
    });
  }
}
