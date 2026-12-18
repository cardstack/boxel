import { on } from '@ember/modifier';
import { action } from '@ember/object';
import { service } from '@ember/service';
import Component from '@glimmer/component';

import { tracked } from '@glimmer/tracking';

import Copy from '@cardstack/boxel-icons/copy';

import Undo2 from '@cardstack/boxel-icons/undo-2';

import { dropTask } from 'ember-concurrency';
import perform from 'ember-concurrency/helpers/perform';
import ToElsewhere from 'ember-elsewhere/components/to-elsewhere';

import { BoxelDropdown, Menu } from '@cardstack/boxel-ui/components';
import { MenuItem } from '@cardstack/boxel-ui/helpers';

import { IconCode } from '@cardstack/boxel-ui/icons';

import { hasExecutableExtension } from '@cardstack/runtime-common';

import RestorePatchedFileModal from '@cardstack/host/components/ai-assistant/restore-file-modal';
import ContextButton from '@cardstack/host/components/context-button';
import type CardService from '@cardstack/host/services/card-service';
import type MatrixService from '@cardstack/host/services/matrix-service';
import type OperatorModeStateService from '@cardstack/host/services/operator-mode-state-service';
import type ToolService from '@cardstack/host/services/tool-service';

import type { FileDef } from '@cardstack/base/file-api';

export default class AttachedFileDropdownMenu extends Component<{
  Args: {
    file: FileDef;
    isNewFile: boolean;
    isCardInstance?: boolean;
  };
}> {
  @service declare operatorModeStateService: OperatorModeStateService;
  @service declare matrixService: MatrixService;
  @service declare cardService: CardService;
  @service declare toolService: ToolService;
  @tracked isRestorePatchedFileModalOpen = false;
  @tracked fileContent: string | null = null;
  @action private openInCodeMode() {
    if (this.args.file.sourceUrl) {
      this.operatorModeStateService.openFileInCodeMode(
        this.args.file.sourceUrl,
      );
    }
  }

  copySubmittedContentTask = dropTask(async () => {
    if (this.loadFileContent.isRunning) {
      await this.loadFileContent.perform(); // Should be dropped if loading is already running
    }
    if (this.fileContent === null) {
      return;
    }
    navigator.clipboard.writeText(this.fileContent);
  });

  toggleRestorePatchedFileModal = () => {
    this.isRestorePatchedFileModalOpen = !this.isRestorePatchedFileModalOpen;
  };

  private get menuItems(): MenuItem[] {
    let sourceUrl = this.args.file?.sourceUrl;
    const items = [
      ...(!sourceUrl ||
      this.operatorModeStateService.codeSubmodeOffered(sourceUrl)
        ? [
            new MenuItem({
              label: 'Open in Code Mode',
              action: this.openInCodeMode,
              icon: IconCode,
              disabled: !sourceUrl,
            }),
          ]
        : []),
      new MenuItem({
        label: 'Copy Submitted Content',
        action: this.copySubmittedContentTask.perform,
        icon: Copy,
        disabled: !this.args.file?.sourceUrl || this.args.isNewFile,
      }),
      new MenuItem({
        label: 'Restore Submitted Content',
        action: this.toggleRestorePatchedFileModal,
        icon: Undo2,
        dangerous: true,
        disabled: !this.args.file?.sourceUrl || this.args.isNewFile,
      }),
    ];

    return items;
  }

  restoreContent = dropTask(async () => {
    if (this.loadFileContent.isRunning) {
      await this.loadFileContent.perform(); // Should be dropped if loading is already running
    }

    let content = this.fileContent;
    if (content === null) {
      return;
    }
    let roomId = this.matrixService.currentRoomId;

    await this.cardService.saveSource(
      new URL(
        this.args.isCardInstance && !this.args.file.sourceUrl!.endsWith('.json')
          ? this.args.file.sourceUrl! + '.json'
          : this.args.file.sourceUrl!,
      ),
      content,
      'bot-patch',
      {
        resetLoader: hasExecutableExtension(this.args.file.sourceUrl!),
        // The restore undoes the assistant's changes from within the room,
        // so the realm records it as the room's AI write, like the changes
        // it undoes.
        clientRequestId: roomId
          ? this.toolService.aiAssistantWriteClientRequestId({
              action: 'restore',
              roomId,
            })
          : undefined,
      },
    );

    this.isRestorePatchedFileModalOpen = false;
  });

  // Copy and Restore act only on content that loaded: when the download fails,
  // `fileContent` stays null and both do nothing.
  private loadFileContent = dropTask(async () => {
    if (!this.args.file?.sourceUrl) {
      return;
    }

    try {
      let response = await this.matrixService.fetchMatrixHostedFile(
        this.args.file.url,
      );
      this.fileContent = await response.text();
    } catch (error) {
      console.error(
        `Could not load the submitted content of ${this.args.file.name}:`,
        error,
      );
    }
  });

  <template>
    {{#if this.isRestorePatchedFileModalOpen}}
      <ToElsewhere
        @named='modal-elsewhere'
        @send={{component
          RestorePatchedFileModal
          onConfirm=(perform this.restoreContent)
          onCancel=this.toggleRestorePatchedFileModal
          isRestoreRunning=this.restoreContent.isRunning
        }}
      />
    {{/if}}
    <BoxelDropdown>
      <:trigger as |bindings|>
        <ContextButton
          @size='extra-small'
          @label='file options'
          @icon='context-menu-vertical'
          data-test-attached-file-dropdown-button={{@file.name}}
          data-test-copy-file-content={{this.fileContent}}
          {{bindings}}
          {{on 'click' (perform this.loadFileContent)}}
        />
      </:trigger>
      <:content as |dd|>
        <Menu
          class='context-menu-list'
          @items={{this.menuItems}}
          @closeMenu={{dd.close}}
        />
      </:content>
    </BoxelDropdown>
  </template>
}
