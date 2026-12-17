import { service } from '@ember/service';

import { rri } from '@cardstack/runtime-common';

import HostBaseTool from '../lib/host-base-tool';

import type OperatorModeStateService from '../services/operator-mode-state-service';
import type * as BaseToolModule from '@cardstack/base/command';

export default class OpenCardHistoryTool extends HostBaseTool<
  typeof BaseToolModule.OpenCardHistoryInput
> {
  @service declare private operatorModeStateService: OperatorModeStateService;

  description =
    "Open a card's version history: who changed it and when, any earlier version, and a guarded restore. The cardId must be a fully qualified URL.";

  async getInputType() {
    let commandModule = await this.loadToolModule();
    const { OpenCardHistoryInput } = commandModule;
    return OpenCardHistoryInput;
  }

  requireInputFields = ['cardId'];

  protected async run(
    input: BaseToolModule.OpenCardHistoryInput,
  ): Promise<undefined> {
    if (
      !this.operatorModeStateService.showCardHistory({
        cardId: rri(input.cardId),
      })
    ) {
      throw new Error(
        'A restore is running in the history panel; open the history again when it finishes.',
      );
    }
  }
}
