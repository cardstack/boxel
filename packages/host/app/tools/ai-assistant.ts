import { service } from '@ember/service';

import { isCardInstance } from '@cardstack/runtime-common';

import HostBaseTool from '../lib/host-base-tool';

import CreateAiAssistantRoomTool, {
  PrepareSkillsError,
} from './create-ai-assistant-room';
import OpenAiAssistantRoomTool from './open-ai-assistant-room';

import SendAiAssistantMessageTool from './send-ai-assistant-message';
import SetActiveLLMTool, { checkActiveLLMInput } from './set-active-llm';
import UpdateRoomSkillsTool from './update-room-skills';

import type MatrixService from '../services/matrix-service';
import type OperatorModeStateService from '../services/operator-mode-state-service';
import type StoreService from '../services/store';
import type * as CardAPI from '@cardstack/base/card-api';
import type * as BaseToolModule from '@cardstack/base/command';
import type { Skill } from '@cardstack/base/skill';

export default class UseAiAssistantTool extends HostBaseTool<
  typeof BaseToolModule.UseAiAssistantInput,
  typeof BaseToolModule.SendAiAssistantMessageResult
> {
  @service declare private store: StoreService;
  @service declare private operatorModeStateService: OperatorModeStateService;
  @service declare private matrixService: MatrixService;

  #cardAPI?: typeof CardAPI;

  static actionVerb = 'Send';

  async getInputType() {
    let commandModule = await this.loadToolModule();
    const { UseAiAssistantInput } = commandModule;
    return UseAiAssistantInput;
  }

  async loadCardAPI() {
    if (!this.#cardAPI) {
      this.#cardAPI = await this.loaderService.loader.import<typeof CardAPI>(
        '@cardstack/base/card-api',
      );
    }
    return this.#cardAPI;
  }

  protected async run(
    input: BaseToolModule.UseAiAssistantInput,
  ): Promise<BaseToolModule.SendAiAssistantMessageResult> {
    // Checked before the room is made or changed, so that a refused model or
    // mode leaves no new room behind.
    let llm = await checkActiveLLMInput(
      this.matrixService,
      this.existingRoomId(input),
      { model: input.llmModel, mode: input.llmMode },
    );
    let skillIdsToAdd = this.requestedSkillIds(input);
    let roomId = this.existingRoomId(input);
    if (!roomId) {
      try {
        // A new room is created with the requested skills, so none are left to
        // add to it.
        roomId = await this.createRoom(input, skillIdsToAdd);
        skillIdsToAdd = [];
      } catch (e) {
        // Once Matrix has been asked for the room it may exist, so only a
        // failure before that is safe to try again.
        if (skillIdsToAdd.length === 0 || !(e instanceof PrepareSkillsError)) {
          throw e;
        }
        // A requested skill with a broken tool, or one that can't be uploaded,
        // must not leave the user without a room. Create and open one with the
        // default skills, then reject: the prompt isn't sent without the
        // skills it was meant for.
        console.warn(
          `[UseAiAssistantTool] creating the room without the requested skills: ${e}`,
        );
        roomId = await this.createRoom(input, []);
        await Promise.all([
          this.maybeOpenRoom(input, roomId),
          this.maybeSetActiveLLM(llm, roomId),
        ]);
        throw e;
      }
    }

    let openRoomPromise = this.maybeOpenRoom(input, roomId);
    let loadSkillsPromise = this.maybeLoadSkillCards(skillIdsToAdd, roomId);
    let attachedCardsPromise = this.ensureAttachedCardsLoaded(input);
    let openCardsPromise = this.maybeGetOpenCards(input);
    let setActiveLLMPromise = this.maybeSetActiveLLM(llm, roomId);
    await Promise.all([
      openRoomPromise,
      loadSkillsPromise,
      attachedCardsPromise,
      openCardsPromise,
      setActiveLLMPromise,
    ]);

    // Only send message if prompt is provided
    if (input.prompt && input.prompt.trim() !== '') {
      let openCards = await openCardsPromise;
      let attachedCards = new Set([
        ...(await attachedCardsPromise),
        ...openCards,
      ]);
      let openCardIds = Array.from(
        new Set([
          ...(input.openCardIds ?? []),
          ...openCards
            .map((c) => c.id)
            .filter((id): id is NonNullable<typeof id> => Boolean(id)),
        ]),
      );
      let sendMessageCommand = new SendAiAssistantMessageTool(this.toolContext);
      let sendMessageResult = await sendMessageCommand.execute({
        roomId,
        prompt: input.prompt,
        clientGeneratedId: input.clientGeneratedId,
        attachedCards: [...attachedCards],
        attachedFileIdentifiers: input.attachedFileIdentifiers,
        openCardIds: openCardIds.length ? openCardIds : input.openCardIds,
        realmIdentifier: this.operatorModeStateService.realmURL,
      });
      return sendMessageResult;
    }

    // Return a result indicating no message was sent
    let commandModule = await this.loadToolModule();
    const { SendAiAssistantMessageResult } = commandModule;
    return new SendAiAssistantMessageResult({ roomId });
  }

  // The room the call goes to, when it is one that exists already.
  private existingRoomId(
    input: BaseToolModule.UseAiAssistantInput,
  ): string | undefined {
    // If a specific roomId is provided and it's not 'new', use that room
    if (input.roomId && input.roomId !== 'new') {
      return input.roomId;
    }
    // Check if there's a current room open (only when roomId is not 'new')
    if (input.roomId !== 'new') {
      return this.matrixService.currentRoomId;
    }
    return undefined;
  }

  // Creates a room for a call that names none, when no room is open. It gets
  // the default skills, as a room the user opens does: the model changes cards
  // through the tools those skills provide, and the message carries none of
  // its own. The skills the input names go in with them, because adding them
  // to the room afterwards takes another round of Matrix requests.
  private async createRoom(
    input: BaseToolModule.UseAiAssistantInput,
    skillIds: string[],
  ): Promise<string> {
    let createAIAssistantRoomCommand = new CreateAiAssistantRoomTool(
      this.toolContext,
    );
    let createRoomResult = await createAIAssistantRoomCommand.execute({
      name: input.roomName,
      enabledSkillIds: [
        ...(await this.matrixService.loadDefaultSkills()),
        ...skillIds,
      ],
    });
    return createRoomResult.roomId;
  }

  async maybeOpenRoom(
    input: BaseToolModule.UseAiAssistantInput,
    roomId: string,
  ): Promise<void> {
    if (input.openRoom) {
      let openAiAssistantRoomCommand = new OpenAiAssistantRoomTool(
        this.toolContext,
      );
      await openAiAssistantRoomCommand.execute({
        roomId,
      });
    }
  }

  private requestedSkillIds(
    input: BaseToolModule.UseAiAssistantInput,
  ): string[] {
    let skillCardIds = new Set<string>(input.skillCardIds ?? []);
    for (let skillCard of (input.skillCards ?? []) as Skill[]) {
      if (skillCard.id) {
        skillCardIds.add(skillCard.id);
      }
    }
    return [...skillCardIds];
  }

  async maybeLoadSkillCards(skillIds: string[], roomId: string): Promise<void> {
    if (skillIds.length === 0) {
      return;
    }

    let updateRoomSkillsCommand = new UpdateRoomSkillsTool(this.toolContext);
    await updateRoomSkillsCommand.execute({
      roomId,
      skillCardIdsToActivate: skillIds,
    });
  }

  async maybeGetOpenCards(
    input: BaseToolModule.UseAiAssistantInput,
  ): Promise<CardAPI.CardDef[]> {
    if (!input.attachOpenCards) {
      return [];
    }
    return (await this.operatorModeStateService.getOpenCards.perform()) ?? [];
  }

  async ensureAttachedCardsLoaded(
    input: BaseToolModule.UseAiAssistantInput,
  ): Promise<Set<CardAPI.CardDef>> {
    let attachedCards = new Set<CardAPI.CardDef>(input.attachedCards ?? []);
    let attachedCardIds = input.attachedCardIds ?? [];
    let loadAttachedCardPromises = attachedCardIds.map(
      async (attachedCardId) => {
        return this.store.get(attachedCardId);
      },
    );
    let loadedAttachedCardOrErrors = await Promise.all(
      loadAttachedCardPromises,
    );
    for (const loadedAttachedCardOrError of loadedAttachedCardOrErrors) {
      if (isCardInstance(loadedAttachedCardOrError)) {
        attachedCards.add(loadedAttachedCardOrError);
      } else {
        console.warn(
          'Failed to load attached card',
          loadedAttachedCardOrError.id,
          loadedAttachedCardOrError.message,
        );
      }
    }
    return attachedCards;
  }

  // The model and the mode go in one call, after `checkActiveLLMInput`.
  async maybeSetActiveLLM(
    { model, mode }: { model?: string; mode?: 'act' | 'ask' },
    roomId: string,
  ): Promise<void> {
    if (model || mode) {
      await new SetActiveLLMTool(this.toolContext).execute({
        roomId,
        model,
        mode,
      });
    }
  }
}

// Pre-rename spellings: realm content references these classes by named
// export in imports and codeRefs, so the old names stay importable.
export { UseAiAssistantTool as UseAiAssistantCommand };
