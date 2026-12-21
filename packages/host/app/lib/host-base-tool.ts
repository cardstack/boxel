import { getOwner, setOwner } from '@ember/-internals/owner';
import { service } from '@ember/service';

import { Command, type ToolContext } from '@cardstack/runtime-common';

import type LoaderService from '../services/loader-service';
import type ToolService from '../services/tool-service';
import type { CardDefConstructor } from '@cardstack/base/card-api';
import type * as BaseToolModule from '@cardstack/base/command';

// A file a tool's result attaches for the model to see with it. A file with a
// `url` is already uploaded to the room's media and rides as it is; one with
// only a `sourceUrl` is a realm file, uploaded when the result is sent.
export interface ResultAttachment {
  sourceUrl: string;
  url?: string;
  name?: string;
  contentType?: string;
  contentHash?: string;
  contentSize?: number;
}

const AI_TOOL_CALL = Symbol('ai-tool-call');

export interface AiToolCall {
  roomId: string;
  toolCallId: string;
}

// A tool context for running a tool that answers the AI assistant's
// `aiToolCall`. A tool hands its own context to each tool it builds, so every
// write of the run, however deep, is marked as the assistant's.
export function aiToolContext(
  context: ToolContext,
  aiToolCall: AiToolCall,
): ToolContext {
  let result = { ...context, [AI_TOOL_CALL]: aiToolCall };
  setOwner(result, getOwner(context)!);
  return result;
}

// A call in a tool's input that makes the tool wait for the user's click, and
// the reason the approval panel shows for it.
export interface ClickReason {
  call: string;
  reason: string;
}

export default abstract class HostBaseTool<
  CardInputType extends CardDefConstructor | undefined,
  CardResultType extends CardDefConstructor | undefined = undefined,
> extends Command<CardInputType, CardResultType> {
  constructor(toolContext: ToolContext) {
    super(toolContext);
    setOwner(this, getOwner(toolContext)!);
  }

  @service declare protected loaderService: LoaderService;

  // The AI assistant's tool call this run answers, from the context the tool
  // service runs it with (`aiToolContext`). A tool that writes marks its
  // writes with it, so the realm records them as the assistant's.
  get aiToolCall(): AiToolCall | undefined {
    return (this.toolContext as { [AI_TOOL_CALL]?: AiToolCall })[AI_TOOL_CALL];
  }

  // Marks a write this run sends as the assistant's when the run answers a
  // tool call, and answers the client request id to send it with:
  // `clientRequestId`, which keeps the meaning its prefix has for the index
  // event, or a `bot-patch:` id for a write that names none. Undefined when
  // the run answers no tool call, for the write to go out as it would.
  protected aiWriteClientRequestId(
    action: string,
    clientRequestId?: string,
  ): string | undefined {
    if (!this.aiToolCall) {
      return undefined;
    }
    let toolService = getOwner(this)!.lookup(
      'service:tool-service',
    ) as ToolService;
    return toolService.aiAssistantWriteClientRequestId({
      action,
      ...this.aiToolCall,
      clientRequestId,
    });
  }

  // A tool that must always wait for the user's click before it runs, even
  // in a mode that otherwise runs tools without approval, sets this to true.
  // Reserved for actions that destroy data and cannot be undone.
  static neverAutoExecutes = false;

  // The same rule for one call, for a tool where only some inputs need the
  // click. It gets the call's input attributes as the model sent them, and is
  // asked again whenever they change, so a call whose input is still
  // streaming is never judged early. A call waits exactly when its input has a
  // click reason, so the rule and the reasons the panel shows cannot disagree:
  // a tool overrides `clickReasonsFor`, not this.
  static neverAutoExecutesFor(
    this: Pick<typeof HostBaseTool, 'clickReasonsFor'>,
    attributes: Record<string, unknown> | undefined,
  ): boolean {
    return this.clickReasonsFor(attributes).length > 0;
  }

  // Why this call waits for the user's click, one entry for each part of its
  // input that needs the click. The approval panel shows them, so the user
  // knows what the click allows.
  static clickReasonsFor(
    _attributes: Record<string, unknown> | undefined,
  ): ClickReason[] {
    return [];
  }

  // Time this call may take beyond the tool service's execute timeout, for a
  // tool where some inputs do slow work, such as generating images. It gets
  // the call's input attributes as the model sent them.
  static extraExecuteTimeMsFor(
    _attributes: Record<string, unknown> | undefined,
  ): number {
    return 0;
  }

  // The files this tool's result attaches for the model, such as files it
  // saved or images it captured. The tool service asks only tools the host
  // itself provides, so a command loaded from a realm cannot attach files
  // this way.
  resultAttachments(
    _result: CardResultType extends CardDefConstructor
      ? InstanceType<CardResultType>
      : never,
  ): ResultAttachment[] {
    return [];
  }

  protected loadToolModule(): Promise<typeof BaseToolModule> {
    return this.loaderService.loader.import<typeof BaseToolModule>(
      '@cardstack/base/command',
    );
  }
}
