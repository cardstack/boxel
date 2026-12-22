import { service } from '@ember/service';

import type { ResolvedCodeRef } from '@cardstack/runtime-common';
import {
  identifyCard,
  internalKeyFor,
  isCardErrorJSONAPI,
  rri,
} from '@cardstack/runtime-common';

import HostBaseTool from '../lib/host-base-tool';

import { codeSubmodeUnavailable } from '../services/operator-mode-state-service';

import type { StackItem } from '../lib/stack-item';

import type NetworkService from '../services/network';
import type OperatorModeStateService from '../services/operator-mode-state-service';
import type PlaygroundPanelService from '../services/playground-panel-service';
import type StoreService from '../services/store';
import type { CardDef, Format } from '@cardstack/base/card-api';
import type * as BaseToolModule from '@cardstack/base/command';

export default class ShowCardTool extends HostBaseTool<
  typeof BaseToolModule.ShowCardInput,
  typeof CardDef
> {
  @service declare private network: NetworkService;
  @service declare private operatorModeStateService: OperatorModeStateService;
  @service declare private playgroundPanelService: PlaygroundPanelService;
  @service declare private store: StoreService;

  description =
    'Show a card in the UI. The cardId must be a fully qualified URL.';

  static actionVerb = 'Show Card';

  async getInputType() {
    let commandModule = await this.loadToolModule();
    const { ShowCardInput } = commandModule;
    return ShowCardInput;
  }

  requireInputFields = ['cardId'];

  // `reopen` is for callers inside the app, not the model.
  ignoreInputFields = ['cardInfo', 'reopen'];

  protected async run(input: BaseToolModule.ShowCardInput): Promise<CardDef> {
    let { operatorModeStateService } = this;
    if (operatorModeStateService.workspaceChooserOpened) {
      operatorModeStateService.closeWorkspaceChooser();
    }
    if (operatorModeStateService.state?.submode === 'interact') {
      // A phone-width viewport shows only the first stack, so a card opened
      // beside it would be out of sight.
      let newStackIndex = operatorModeStateService.isMobileViewport
        ? 0
        : Math.min(operatorModeStateService.numberOfStacks(), 1);
      let format = (input.format as 'isolated' | 'edit') || 'isolated';
      let newStackItem = await operatorModeStateService.createStackItem(
        input.cardId,
        newStackIndex,
        format,
      );
      // A card already open in any stack is shown in that stack rather than
      // opened a second time. A card buried in its stack is shown again on
      // top: the cards above it close, and the card opens fresh in its place.
      // Leaving it as it is would keep the card under whatever covers it. A
      // card already on top stays as it is, with its format and scroll
      // position, unless the caller asks for it to reopen. The card is
      // replaced where it is, not closed and added back, so its stack stays
      // open and keeps its place among the other stacks. The target stack is
      // searched first: a card open in more than one stack is shown in the
      // stack this tool opens cards in, and the other stacks only when the
      // target stack doesn't hold it. A phone-width viewport searches only the
      // first stack, since a card found in a hidden stack would stay hidden.
      let stacks = operatorModeStateService.state?.stacks ?? [];
      let stack: StackItem[] | undefined;
      let existing: StackItem | undefined;
      for (let candidate of [
        stacks[newStackIndex],
        ...(operatorModeStateService.isMobileViewport
          ? []
          : stacks.filter((_, index) => index !== newStackIndex)),
      ]) {
        if (!candidate) {
          continue;
        }
        existing = candidate.find((item) => item.id === newStackItem.id);
        if (existing) {
          stack = candidate;
          break;
        }
      }
      if (!existing || !stack) {
        operatorModeStateService.addItemToStack(newStackItem);
      } else if (input.reopen || existing !== stack[stack.length - 1]) {
        let above = stack[stack.indexOf(existing) + 1];
        if (above) {
          operatorModeStateService.trimItemsFromStack(above);
        }
        operatorModeStateService.replaceItemInStack(
          existing,
          await operatorModeStateService.createStackItem(
            input.cardId,
            existing.stackIndex,
            format,
          ),
        );
      }
      return await this.loadCard(input.cardId);
    } else if (operatorModeStateService.state?.submode === 'code') {
      let cardInstance = await this.loadCard(input.cardId);
      let cardDefRef = identifyCard(
        cardInstance.constructor as typeof CardDef,
      ) as ResolvedCodeRef;
      if (!cardDefRef) {
        throw new Error(`Card definition for ${input.cardId} not found.`);
      }
      if (
        !operatorModeStateService.state.codePath?.startsWith(
          cardDefRef.module,
        ) ||
        operatorModeStateService.state.codeSelection !== cardDefRef.name
      ) {
        if (!operatorModeStateService.codeSubmodeOffered(cardDefRef.module)) {
          throw new Error(codeSubmodeUnavailable(`${cardDefRef.module}.gts`));
        }
        await operatorModeStateService.updateCodePath(
          rri(`${cardDefRef.module}.gts`),
          'preview',
        );
      }
      this.playgroundPanelService.persistSelections(
        internalKeyFor(cardDefRef, undefined, this.network.virtualNetwork),
        rri(input.cardId),
        (input.format as Format) || 'isolated',
        undefined,
      );
      return cardInstance;
    } else {
      console.error(
        'Unknown submode:',
        this.operatorModeStateService.state?.submode,
      );
      return await this.loadCard(input.cardId);
    }
  }

  private async loadCard(cardId: string): Promise<CardDef> {
    let maybeCard = await this.store.get(cardId);
    if (isCardErrorJSONAPI(maybeCard)) {
      throw new Error(maybeCard.message);
    }
    return maybeCard;
  }
}

// Pre-rename spellings: realm content references these classes by named
// export in imports and codeRefs, so the old names stay importable.
export { ShowCardTool as ShowCardCommand };
