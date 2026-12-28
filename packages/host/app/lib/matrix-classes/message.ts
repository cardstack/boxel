import { guidFor } from '@ember/object/internals';
import { cached, tracked } from '@glimmer/tracking';

import { TrackedArray } from 'tracked-built-ins';

import { aiBotUsername, getMatrixUsername } from '@cardstack/runtime-common';
import { escapeHtmlOutsideCodeBlocks } from '@cardstack/runtime-common/helpers/html';
import { markdownToHtml } from '@cardstack/runtime-common/marked-sync';

import {
  parseHtmlContent,
  type HtmlTagGroup,
} from '@cardstack/host/lib/formatted-message/utils';

import type { RoomMember } from './member';

import type MessageTool from './message-tool';
import type { FileDef } from '@cardstack/base/file-api';
import type { TokenUsage } from '@cardstack/base/matrix-event';
import type { EventStatus } from 'matrix-js-sdk';

// A compaction ai-bot runs before this answer: it summarizes the earlier
// conversation when the prompt is too long for the model.
export interface MessageCompaction {
  status: 'running' | 'done' | 'failed';
  summary?: string;
}

const ErrorMessage: Record<string, string> = {
  ['M_TOO_LARGE']: 'Message is too large',
};

type RoomMessageInterface = RoomMessageRequired & RoomMessageOptional;

interface RoomMessageRequired {
  roomId: string;
  author: RoomMember;
  created: Date;
  updated: Date;
  body: string;
  eventId: string;
  status: EventStatus | null;
}

interface RoomMessageOptional {
  transactionId?: string | null;
  attachedCardIds?: string[] | null;
  attachedFiles?: FileDef[];
  isStreamingFinished?: boolean;
  index?: number;
  errorMessage?: string;
  clientGeneratedId?: string | null;
  reasoningContent?: string | null;
  isDebugMessage?: boolean;
  reloadBillingData?: boolean;
  hasContinuation?: boolean;
  continuationOf?: string | null;
  agentId?: string;
  isCodePatchCorrectness?: boolean;
  usage?: TokenUsage;
}

export class Message implements RoomMessageInterface {
  @tracked _body: string;
  @tracked _reasoningContent?: string | null;
  @tracked _tools: TrackedArray<MessageTool>;
  @tracked created: Date;
  /** the server time of the latest event that built this message (its last
   * streamed edit): when a reply finished, where `created` is when it began */
  @tracked lastEventAt?: Date;
  @tracked _isStreamingFinished?: boolean;
  @tracked _isCanceled?: boolean;
  @tracked hasContinuation?: boolean;
  @tracked continuedInMessage?: Message | null;
  @tracked continuationOf?: string | null;

  // tracked: the server's copy of a message this client sent replaces the
  // optimistic copy's attachments, which name cards from their URLs only
  @tracked attachedCardIds?: string[] | null;
  @tracked attachedFiles?: FileDef[];
  @tracked attachedCardsAsFiles?: FileDef[];
  // the attachments the fields above were read from, as sent
  attachmentsKey?: string;
  attachedSkillCardIds?: string[] | null;
  index?: number;
  transactionId?: string | null;
  @tracked private _errorMessage?: string;
  clientGeneratedId?: string;
  // The chat composer sent this message: the user typed it (see
  // BoxelContext.typedByUser).
  typedByUser?: boolean;
  isDebugMessage?: boolean;
  reloadBillingData?: boolean;
  isCodePatchCorrectness?: boolean;

  author: RoomMember;
  @tracked status: EventStatus | null;
  @tracked _updated: Date;
  eventId: string;
  roomId: string;
  agentId?: string;
  // Tracked because the counts arrive on a late streamed edit, after the
  // message is already rendered.
  @tracked private _usage?: TokenUsage;
  // Set from the room's compaction events, which arrive while the answer is
  // already rendered.
  @tracked compaction?: MessageCompaction;

  //This property is used for testing purpose
  instanceId: string;

  constructor(init: RoomMessageInterface) {
    this._body = init.body;
    this._reasoningContent = init.reasoningContent;
    this._tools = new TrackedArray<MessageTool>();
    this.author = init.author;
    this.eventId = init.eventId;
    this.created = init.created;
    this._updated = init.updated;
    this.status = init.status;
    this.roomId = init.roomId;
    this.agentId = init.agentId;
    this._usage = init.usage;
    this.attachedFiles = init.attachedFiles;
    this.hasContinuation = init.hasContinuation;
    this.continuationOf = init.continuationOf;
    this._reasoningContent = init.reasoningContent;
    this._tools = new TrackedArray<MessageTool>();
    this.instanceId = guidFor(this);
    this.isCodePatchCorrectness = false;
  }

  // Like tools, body, and usage, an error that ends a split answer (e.g. the
  // provider's output-token limit) rides the final part of the continuation
  // chain; the head chases it so the one rendered message shows it.
  get errorMessage(): string | undefined {
    return this.continuedInMessage?.errorMessage ?? this._errorMessage;
  }

  set errorMessage(errorMessage: string | undefined) {
    this._errorMessage = errorMessage;
  }

  get isRetryable() {
    return (
      this.errorMessage === undefined ||
      (this.errorMessage && this.errorMessage !== ErrorMessage['M_TOO_LARGE'])
    );
  }

  get reasoningContent(): string {
    return [this._reasoningContent, this.continuedReasoningContent]
      .filter(Boolean)
      .join('');
  }

  setReasoningContent(reasoningContent: string | null) {
    if (this._reasoningContent !== reasoningContent) {
      this._reasoningContent = reasoningContent;
    }
  }

  get continuedReasoningContent() {
    return this.continuedInMessage?.reasoningContent ?? '';
  }

  get body(): string {
    return [this._body, this.continuedBody].filter(Boolean).join('');
  }

  setBody(body: string) {
    if (this._body !== body) {
      this._body = body;
    }
  }

  get continuedBody() {
    return this.continuedInMessage?.body;
  }

  get tools(): MessageTool[] {
    return (this.continuedInMessage?.tools?.length ?? 0) > 0
      ? this.continuedInMessage!.tools
      : (this._tools ?? []);
  }

  setTools(tools: MessageTool[]) {
    this._tools = new TrackedArray<MessageTool>(tools);
  }

  get continuedCommands() {
    return this.continuedInMessage?.tools;
  }

  // Like tools and body, the usage of a split answer lives on the final part
  // of the continuation chain; the head chases it so callers see one value
  // per answer.
  get usage(): TokenUsage | undefined {
    return this.continuedInMessage?.usage ?? this._usage;
  }

  setUsage(usage: TokenUsage) {
    this._usage = usage;
  }

  setIsStreamingFinished(isStreamingFinished: boolean | undefined) {
    if (this._isStreamingFinished !== isStreamingFinished) {
      this._isStreamingFinished = isStreamingFinished;
    }
  }

  setIsCanceled(isCanceled: boolean | undefined) {
    if (this._isCanceled !== isCanceled) {
      this._isCanceled = isCanceled;
    }
  }

  get isCanceled(): boolean {
    return this._isCanceled ?? false;
  }

  get isStreamingFinished(): boolean | undefined {
    if (this.hasContinuation) {
      return this.continuedInMessage?.isStreamingFinished ?? false;
    }
    return this._isStreamingFinished;
  }

  get isStreamingOfEventFinished(): boolean {
    return this._isStreamingFinished === true;
  }

  get updated(): Date {
    return this.continuedInMessage?.updated ?? this._updated;
  }

  setUpdated(updated: Date) {
    if (this._updated.getTime() !== updated.getTime()) {
      this._updated = updated;
    }
  }

  @cached
  get bodyHTML() {
    // message is expected to be in markdown so we need to convert the markdown to html when the message is sent by the ai bot
    if (!this.body) {
      return this.body;
    }
    // Sanitized like every other markdown render: a markdown link can carry
    // a `javascript:` URL that escaping `<` and `>` does not touch.
    return markdownToHtml(escapeHtmlOutsideCodeBlocks(this.body)!, {
      escapeHtmlInCodeBlocks: true,
      // A person's Shift+Enter in the composer is one newline, and the
      // message shows it as typed. The bot writes markdown, where a single
      // newline joins the lines.
      breaks: getMatrixUsername(this.author.userId) !== aiBotUsername,
    });
  }

  /*
    We are splitting the html into parts so that we can target the
    code blocks (<pre> tags) and apply Monaco editor to them. Here is an
    example of the html argument:

    <p>Here is some code for you.</p>
    <pre data-codeblock="javascript">const x = 1;</pre>
    <p>I hope you like this code. But here is some more!</p>
    <pre data-codeblock="javascript">const y = 2;</pre>
    <p>Feel free to use it in your project.</p>

    A drawback of this approach is that we can't render monaco editors for
    code blocks that are nested inside other elements. We should make sure
    our skills teach the model to respond with code blocks that are not nested
    inside other elements.
  */
  @cached
  get htmlParts(): HtmlTagGroup[] {
    let htmlParts = parseHtmlContent(this.bodyHTML, this.roomId, this.eventId);
    if (this._isCanceled) {
      htmlParts.push({
        type: 'non_pre_tag',
        content: `<p class="generation-cancelled" data-test-generation-stopped>${
          this.body?.trim()
            ? '■ Stopped · partial answer kept'
            : '■ Stopped before it answered'
        }</p>`,
        codeData: null,
      });
    }
    return htmlParts;
  }
}
