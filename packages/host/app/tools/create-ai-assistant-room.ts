import { service } from '@ember/service';

import format from 'date-fns/format';
import { sortBy, uniqBy } from 'lodash-es';

import {
  APP_BOXEL_ACTIVE_LLM,
  APP_BOXEL_LLM_MODE,
  APP_BOXEL_ROOM_SKILLS_EVENT_TYPE,
  DEFAULT_FALLBACK_MODEL_ID,
  DEFAULT_FALLBACK_MODELS,
} from '@cardstack/runtime-common/matrix-constants';

import { isSkillCard } from '../lib/file-def-manager';

import HostBaseTool from '../lib/host-base-tool';
import {
  getSkillSourceTools,
  loadSkillSource,
  type SkillSource,
} from '../lib/skill-tools';

import type MatrixService from '../services/matrix-service';
import type NetworkService from '../services/network';
import type StoreService from '../services/store';
import type { CardDef } from '@cardstack/base/card-api';
import type * as BaseToolModule from '@cardstack/base/command';
import type { FileDef } from '@cardstack/base/file-api';
import type * as SkillModule from '@cardstack/base/skill';

// The skills could not be prepared, so the room was not asked for. Any other
// failure can come after Matrix has made it.
export class PrepareSkillsError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

export default class CreateAiAssistantRoomTool extends HostBaseTool<
  typeof BaseToolModule.CreateAIAssistantRoomInput,
  typeof BaseToolModule.CreateAIAssistantRoomResult
> {
  @service declare private matrixService: MatrixService;
  @service declare private network: NetworkService;
  @service declare private store: StoreService;

  static actionVerb = 'Create';

  private async getDefaultModelConfiguration() {
    let systemCard = await this.matrixService.systemCardReady();
    return (
      systemCard?.defaultModelConfiguration ??
      systemCard?.modelConfigurations?.[0]
    );
  }

  private async getDefaultLLMDetails() {
    let configuration = await this.getDefaultModelConfiguration();
    let model = configuration?.modelId ?? DEFAULT_FALLBACK_MODEL_ID;
    let fallback = DEFAULT_FALLBACK_MODELS.find((m) => m.modelId === model);
    return {
      model,
      toolsSupported:
        configuration?.toolsSupported ?? fallback?.toolsSupported ?? false,
      inputModalities:
        configuration?.inputModalities ?? fallback?.inputModalities,
      reasoningEffort: configuration?.reasoningEffort ?? undefined,
    };
  }

  async getInputType() {
    let commandModule = await this.loadToolModule();
    const { CreateAIAssistantRoomInput } = commandModule;
    return CreateAIAssistantRoomInput;
  }

  private keyOf = (id: string | null | undefined) =>
    this.network.virtualNetwork.keyForIdentifier(id ?? '');

  // Collect skill ids from both the id fields (preferred, kind-agnostic) and
  // the legacy loaded-`Skill`-card fields, de-duped. Two ids are the same skill
  // when they fold to the same key: a caller can name one by its URL and
  // another by its prefix-form id. A skill listed as both enabled and disabled
  // is treated as enabled.
  private collectSkillIds(input: BaseToolModule.CreateAIAssistantRoomInput): {
    enabledIds: string[];
    disabledIds: string[];
  } {
    let idsOf = (
      ids: string[] | undefined,
      cards: SkillModule.Skill[] | undefined,
    ): string[] => [
      ...(ids ?? []),
      ...(cards ?? [])
        .map((c) => c.id)
        .filter((id): id is NonNullable<typeof id> => Boolean(id)),
    ];

    let enabledIds = uniqBy(
      idsOf(input.enabledSkillIds, input.enabledSkills),
      this.keyOf,
    );
    let enabledKeys = new Set(enabledIds.map(this.keyOf));
    let disabledIds = uniqBy(
      idsOf(input.disabledSkillIds, input.disabledSkills),
      this.keyOf,
    ).filter((id) => !enabledKeys.has(this.keyOf(id)));

    return { enabledIds, disabledIds };
  }

  // Load the skills the ids name, in the order of the ids. Two ids that load
  // the same skill, such as a card's with and without `.json`, give one entry.
  private async loadSkills(ids: string[]): Promise<SkillSource[]> {
    let loaded = await Promise.all(
      ids.map(async (id) => {
        try {
          let source = await loadSkillSource(this.store, id);
          if (!source) {
            console.warn(
              `[CreateAiAssistantRoomTool] skipping skill "${id}": not a skill card or skill markdown file`,
            );
          }
          return source;
        } catch (e) {
          console.warn(
            `[CreateAiAssistantRoomTool] skipping skill "${id}": ${e}`,
          );
          return undefined;
        }
      }),
    );
    return uniqBy(
      loaded.filter((source): source is SkillSource => Boolean(source)),
      (source) => this.keyOf(source.id),
    );
  }

  // Upload skills as their room-skills-config file defs, skill cards and `.md`
  // skill files by their respective paths (mirrors the split in
  // `UpdateRoomSkillsTool`). The file defs are in the order of the skills,
  // because the bot puts skills in the system prompt in the room's order.
  private async uploadSkills(sources: SkillSource[]): Promise<FileDef[]> {
    let skillCardsToUpload: SkillModule.Skill[] = [];
    let markdownSkillsToUpload: FileDef[] = [];
    for (let source of sources) {
      if (isSkillCard in source) {
        skillCardsToUpload.push(source as SkillModule.Skill);
      } else {
        markdownSkillsToUpload.push(source as FileDef);
      }
    }

    let fileDefs: FileDef[] = [];
    if (skillCardsToUpload.length) {
      fileDefs = fileDefs.concat(
        await this.matrixService.uploadCards(skillCardsToUpload as CardDef[]),
      );
    }
    if (markdownSkillsToUpload.length) {
      fileDefs = fileDefs.concat(
        await this.matrixService.uploadFiles(markdownSkillsToUpload),
      );
    }
    let order = sources.map((source) => this.keyOf(source.id));
    return sortBy(fileDefs, (fileDef) =>
      order.indexOf(this.keyOf(fileDef.sourceUrl)),
    );
  }

  // Uploads the skills and the definitions of their tools.
  private async prepareSkills(enabledIds: string[], disabledIds: string[]) {
    let { matrixService } = this;
    let [enabledSources, loadedDisabled] = await Promise.all([
      this.loadSkills(enabledIds),
      this.loadSkills(disabledIds),
    ]);
    // Two ids with different keys can still load one skill, so enabled wins
    // over disabled here too.
    let enabledKeys = new Set(enabledSources.map((s) => this.keyOf(s.id)));
    let disabledSources = loadedDisabled.filter(
      (source) => !enabledKeys.has(this.keyOf(source.id)),
    );
    let [enabled, disabled] = await Promise.all([
      this.uploadSkills(enabledSources),
      this.uploadSkills(disabledSources),
    ]);

    let toolDefinitionFileDefs = [
      ...enabledSources,
      ...disabledSources,
    ].flatMap((source) => getSkillSourceTools(source));
    let toolFileDefs: FileDef[] = [];
    if (toolDefinitionFileDefs.length) {
      toolFileDefs = await matrixService.uploadToolDefinitions(
        matrixService.getUniqueToolDefinitions(toolDefinitionFileDefs),
      );
    }
    return { enabled, disabled, toolFileDefs };
  }

  protected async run(
    input: BaseToolModule.CreateAIAssistantRoomInput,
  ): Promise<BaseToolModule.CreateAIAssistantRoomResult> {
    let { matrixService } = this;
    let userId = matrixService.userId;
    let aiBotFullId = matrixService.aiBotUserId;

    if (!userId) {
      throw new Error('Requires userId to execute CreateAiAssistantRoomTool');
    }

    let { enabledIds, disabledIds } = this.collectSkillIds(input);
    let { enabled, disabled, toolFileDefs } = await this.prepareSkills(
      enabledIds,
      disabledIds,
    ).catch((e) => {
      throw new PrepareSkillsError(e);
    });

    let defaultLLMDetails = await this.getDefaultLLMDetails();

    // Run room creation and module loading in parallel
    const [roomResult, commandModule] = await Promise.all([
      matrixService.createRoom({
        preset: matrixService.privateChatPreset,
        invite: [aiBotFullId],
        name: input.name,
        room_alias_name: encodeURIComponent(
          `${input.name} - ${format(
            new Date(),
            "yyyy-MM-dd'T'HH:mm:ss.SSSxxx",
          )} - ${userId}`,
        ),
        power_level_content_override: {
          users: {
            [userId]: 100,
            [aiBotFullId]: matrixService.aiBotPowerLevel,
          },
        },
        initial_state: [
          {
            type: APP_BOXEL_ACTIVE_LLM,
            content: {
              ...defaultLLMDetails,
            },
          },
          {
            type: APP_BOXEL_LLM_MODE,
            content: {
              mode: input.llmMode || 'ask',
            },
          },
          {
            type: APP_BOXEL_ROOM_SKILLS_EVENT_TYPE,
            content: {
              enabledSkillCards: enabled.map((fileDef) => fileDef.serialize()),
              disabledSkillCards: disabled.map((fileDef) =>
                fileDef.serialize(),
              ),
              toolDefinitions: toolFileDefs.map((commandFileDef) =>
                commandFileDef.serialize(),
              ),
            },
          },
        ],
      }),
      this.loadToolModule(),
    ]);

    const { room_id: roomId } = roomResult;
    const { CreateAIAssistantRoomResult } = commandModule;
    return new CreateAIAssistantRoomResult({ roomId });
  }
}

// Pre-rename spellings: realm content references these classes by named
// export in imports and codeRefs, so the old names stay importable.
export { CreateAiAssistantRoomTool as CreateAiAssistantRoomCommand };
