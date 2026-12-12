import { fn, hash } from '@ember/helper';
import { on } from '@ember/modifier';
import { action } from '@ember/object';
import type Owner from '@ember/owner';
import { service } from '@ember/service';
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';

import { and, eq, not, or } from '@cardstack/pretui/helpers';
import { ignoredByPasswordManagers } from '@cardstack/pretui/password-managers';
import camelCase from 'camelcase';
import { restartableTask, enqueueTask, timeout } from 'ember-concurrency';
import perform from 'ember-concurrency/helpers/perform';
import focusTrap from 'ember-focus-trap/modifiers/focus-trap';
import onKeyMod from 'ember-keyboard/modifiers/on-key';
import { consume } from 'ember-provide-consume-context';
import { trackedFunction } from 'reactiveweb/function';

import {
  FieldContainer,
  Button,
  BoxelInput,
  BoxelSelect,
  LoadingIndicator,
  Pill,
  RealmIcon,
} from '@cardstack/boxel-ui/components';
import {
  type Icon,
  CardDefinition,
  CardInstance,
  File,
  Field,
  Sparkle,
} from '@cardstack/boxel-ui/icons';

import {
  baseRRI,
  chooseCard,
  Deferred,
  ensureTrailingSlash,
  getCardDirectoryName,
  GetCardContextName,
  isCardInstance,
  portableReference,
  RealmPaths,
  ri,
  rri,
  specRef,
  SupportedMimeType,
  type CardErrorJSONAPI,
  type getCard,
  type LocalPath,
  type LooseSingleCardDocument,
  type RealmIdentifier,
  type RealmResourceIdentifier,
  type ResolvedCodeRef,
} from '@cardstack/runtime-common';
import { codeRefWithAbsoluteIdentifier } from '@cardstack/runtime-common/code-ref';

import RealmURLTooltip from '@cardstack/host/components/realm-url-tooltip';
import config from '@cardstack/host/config/environment';

import type RealmService from '@cardstack/host/services/realm';
import CopyCardToRealmTool from '@cardstack/host/tools/copy-card';

import { cleanseString } from '../../lib/utils';

import ModalContainer from '../modal-container';

import RealmDropdown, { type RealmDropdownItem } from '../realm-dropdown';

import WithKnownRealmsLoaded from '../with-known-realms-loaded';

import CardErrorDetail from './card-error-detail';

import type CapabilitiesService from '../../services/capabilities';
import type CardService from '../../services/card-service';
import type NetworkService from '../../services/network';
import type StoreService from '../../services/store';
import type ToolService from '../../services/tool-service';
import type { CardDef } from '@cardstack/base/card-api';
import type { SpecType } from '@cardstack/base/spec';
import type { Spec } from '@cardstack/base/spec';

export type NewFileType =
  | 'duplicate-instance'
  | 'card-instance'
  | 'card-definition'
  | 'field-definition'
  | 'file-definition'
  | 'text-file'
  | 'skill'
  | 'spec-instance';

export const newFileTypes: {
  id: NewFileType;
  icon?: Icon;
  description?: string;
  extension?: string;
}[] = [
  {
    id: 'duplicate-instance',
    extension: '.json',
  },
  {
    id: 'card-definition',
    icon: CardDefinition,
    description: 'For making apps or templates',
    extension: '.gts',
  },
  {
    id: 'field-definition',
    icon: Field,
    description: 'For structuring data input',
    extension: '.gts',
  },
  {
    id: 'file-definition',
    icon: File,
    description: 'For defining file types',
    extension: '.gts',
  },
  {
    id: 'card-instance',
    icon: CardInstance,
    description: 'For storing data or content',
    extension: '.json',
  },
  {
    id: 'text-file',
    icon: File,
    description: 'For plain text or markdown',
    extension: '.txt/.md',
  },
  {
    id: 'skill',
    icon: Sparkle,
    description: 'For teaching the AI assistant',
    extension: '.md',
  },
  { id: 'spec-instance', extension: '.json' },
];

export interface FileType {
  id: NewFileType;
  displayName: string;
}

const TEXT_FILE_EXTENSIONS = ['.txt', '.md'];

// How long typing in the directory field pauses before the realm is asked
// whether the card can be created there.
const DIRECTORY_CHECK_DELAY_MS = 300;

function textFileExtensionFromInput(input: string) {
  let lower = input.toLowerCase();
  return TEXT_FILE_EXTENSIONS.find((extension) => lower.endsWith(extension));
}

interface Signature {
  Args: {
    owner: object;
    onCreate: (instance: CreateFileModal) => void;
  };
}

export default class CreateFileModal extends Component<Signature> {
  <template>
    <WithKnownRealmsLoaded>
      <:default>
        <ModalContainer
          class='create-file-modal'
          @cardContainerClass='create-file'
          @title='{{if
            (eq this.maybeFileType.id "duplicate-instance")
            "Duplicate"
            "New"
          }} {{this.maybeFileType.displayName}}'
          @size='medium'
          @isOpen={{this.isModalOpen}}
          @onClose={{this.onCancel}}
          @isCloseDisabled={{this.isCreateRunning}}
          {{focusTrap
            isActive=this.isReady
            focusTrapOptions=(hash
              initialFocus=this.initialFocusSelector allowOutsideClick=true
            )
          }}
          data-test-ready={{this.isReady}}
          data-create-file-modal
          data-test-create-file-modal
        >
          <:content>
            {{#if this.isModalOpen}}
              {{#if (not this.isReady)}}
                <LoadingIndicator />
              {{else}}
                <FieldContainer @label='Create In' @tag='label' class='field'>
                  <RealmDropdown
                    class='realm-dropdown'
                    @selectedRealmURL={{this.selectedRealmURL}}
                    @onSelect={{this.onSelectRealm}}
                    @includeRealm={{this.includeRealm}}
                  />
                </FieldContainer>
                {{#if (eq this.fileType.id 'card-instance')}}
                  <FieldContainer
                    @label='Directory'
                    @tag='label'
                    class='field'
                    data-test-directory-field
                  >
                    <BoxelInput
                      data-test-directory-input
                      placeholder='Realm root'
                      @value={{this.directory}}
                      @state={{this.directoryInputState}}
                      @errorMessage={{this.directoryError}}
                      @onInput={{this.typeDirectory}}
                      {{ignoredByPasswordManagers}}
                    />
                  </FieldContainer>
                  {{#if this.grantedDirectories.length}}
                    <div
                      class='granted-directories'
                      role='group'
                      aria-labelledby='granted-directories-label'
                      data-test-granted-directories
                    >
                      <span id='granted-directories-label'>You can create this
                        card in</span>
                      {{#each this.grantedDirectories as |granted|}}
                        <Button
                          @kind='secondary'
                          @size='extra-small'
                          @disabled={{this.isCreateRunning}}
                          {{on 'click' (fn this.setDirectory granted)}}
                          data-test-granted-directory={{granted}}
                        >
                          {{if granted granted 'the realm root'}}
                        </Button>
                      {{/each}}
                    </div>
                  {{/if}}
                {{/if}}
                {{#if
                  (and
                    (not (eq this.fileType.id 'duplicate-instance'))
                    (not (eq this.fileType.id 'text-file'))
                    (not (eq this.fileType.id 'skill'))
                  )
                }}
                  <FieldContainer
                    @label={{this.refLabel}}
                    class='field'
                    data-test-inherits-from-field
                  >
                    <div class='field-contents'>
                      {{#if this.definitionClass}}
                        <SelectedTypePill
                          @title={{this.definitionClass.displayName}}
                          @id={{this.definitionClass.ref.module}}
                        />
                      {{else}}
                        {{#if this.selectedSpecResource.card}}
                          <SelectedTypePill
                            @title={{this.selectedSpecResource.card.cardTitle}}
                            @id={{this.selectedSpecResource.card.id}}
                          />
                        {{/if}}
                        <Button
                          @kind='text-only'
                          @size='small'
                          @disabled={{this.isCreateRunning}}
                          {{on 'click' (perform this.chooseType)}}
                          data-test-select-card-type
                        >
                          {{if this.selectedSpecResource 'Change' 'Select'}}
                        </Button>
                      {{/if}}
                    </div>
                  </FieldContainer>
                {{/if}}
                {{#if (eq this.fileType.id 'skill')}}
                  <FieldContainer
                    @label='Skill Name'
                    @tag='label'
                    class='field'
                  >
                    <BoxelInput
                      data-skill-name-field
                      data-test-skill-name-field
                      placeholder='Trip Planner'
                      @value={{this.displayName}}
                      @state={{this.fileNameInputState}}
                      @errorMessage={{this.fileNameError}}
                      @onInput={{this.setDisplayName}}
                      {{ignoredByPasswordManagers}}
                    />
                  </FieldContainer>
                  {{#if this.skillFilePath}}
                    <p class='skill-file-path' data-test-skill-file-path>
                      Will be created as
                      <code>{{this.skillFilePath}}</code>
                    </p>
                  {{/if}}
                {{/if}}
                {{#if (eq this.fileType.id 'text-file')}}
                  <FieldContainer @label='File Name' @tag='label' class='field'>
                    <BoxelInput
                      data-text-file-name-field
                      data-test-text-file-name-field
                      placeholder='notes'
                      @value={{this.fileName}}
                      @state={{this.fileNameInputState}}
                      @errorMessage={{this.fileNameError}}
                      @onInput={{this.setFileName}}
                      {{ignoredByPasswordManagers}}
                    />
                  </FieldContainer>
                  <FieldContainer @label='Extension' @tag='label' class='field'>
                    <BoxelSelect
                      @options={{this.textFileExtensionOptions}}
                      @selected={{this.selectedTextFileExtension}}
                      @onChange={{this.handleTextFileExtensionChange}}
                      @searchEnabled={{false}}
                      @matchTriggerWidth={{true}}
                      @renderInPlace={{true}}
                      data-test-text-file-extension-select
                      as |option|
                    >
                      <span data-test-text-file-extension-option={{option}}>
                        {{option}}
                      </span>
                    </BoxelSelect>
                  </FieldContainer>
                {{/if}}
                {{#if
                  (or
                    (eq this.fileType.id 'card-definition')
                    (eq this.fileType.id 'field-definition')
                    (eq this.fileType.id 'file-definition')
                  )
                }}
                  <FieldContainer
                    @label='Display Name'
                    @tag='label'
                    class='field'
                  >
                    <BoxelInput
                      data-test-display-name-field
                      placeholder={{if
                        (eq this.fileType.id 'card-definition')
                        'My Card'
                        (if
                          (eq this.fileType.id 'field-definition')
                          'My Field'
                          'My File Def'
                        )
                      }}
                      @value={{this.displayName}}
                      @onInput={{this.setDisplayName}}
                      {{ignoredByPasswordManagers}}
                    />
                  </FieldContainer>
                  <FieldContainer
                    @label='File Name'
                    @tag='label'
                    class='field gts-extension'
                  >
                    <BoxelInput
                      data-test-file-name-field
                      placeholder={{if
                        (eq this.fileType.id 'card-definition')
                        'my-card.gts'
                        (if
                          (eq this.fileType.id 'field-definition')
                          'my-field.gts'
                          'my-file-def.gts'
                        )
                      }}
                      @value={{this.fileName}}
                      @state={{this.fileNameInputState}}
                      @errorMessage={{this.fileNameError}}
                      @onInput={{this.setFileName}}
                      {{ignoredByPasswordManagers}}
                    />
                  </FieldContainer>
                {{/if}}
              {{/if}}
            {{/if}}
            {{#if this.saveError}}
              <CardErrorDetail
                class='create-file-error-detail'
                @error={{this.saveError}}
                @headerText={{this.errorHeaderText}}
                data-test-error-container
              />
            {{/if}}
          </:content>
          <:footer>
            {{#if this.isModalOpen}}
              {{#if this.isReady}}
                <div class='footer-buttons'>
                  <Button
                    {{on 'click' this.onCancel}}
                    {{onKeyMod 'Escape'}}
                    @size='tall'
                    @disabled={{this.isCreateRunning}}
                    data-test-cancel-create-file
                  >
                    Cancel
                  </Button>
                  {{#if (eq this.fileType.id 'card-instance')}}
                    <Button
                      @kind='primary'
                      @size='tall'
                      @loading={{this.createCardInstance.isRunning}}
                      @disabled={{this.isCreateCardInstanceButtonDisabled}}
                      {{on 'click' (perform this.createCardInstance)}}
                      {{onKeyMod 'Enter'}}
                      data-test-create-card-instance
                    >
                      Create
                    </Button>
                  {{else if (eq this.fileType.id 'duplicate-instance')}}
                    <Button
                      @kind='primary'
                      @size='tall'
                      @loading={{this.duplicateCardInstance.isRunning}}
                      @disabled={{this.isDuplicateCardInstanceButtonDisabled}}
                      {{on 'click' (perform this.duplicateCardInstance)}}
                      {{onKeyMod 'Enter'}}
                      data-test-duplicate-card-instance
                    >
                      Duplicate
                    </Button>
                  {{else if
                    (or
                      (eq this.fileType.id 'card-definition')
                      (eq this.fileType.id 'field-definition')
                      (eq this.fileType.id 'file-definition')
                    )
                  }}
                    <Button
                      @kind='primary'
                      @size='tall'
                      @loading={{this.createDefinition.isRunning}}
                      @disabled={{this.isCreateDefinitionButtonDisabled}}
                      {{on 'click' (perform this.createDefinition)}}
                      {{onKeyMod 'Enter'}}
                      data-test-create-definition
                    >
                      Create
                    </Button>
                  {{else if (eq this.fileType.id 'text-file')}}
                    <Button
                      @kind='primary'
                      @size='tall'
                      @loading={{this.createTextFile.isRunning}}
                      @disabled={{this.isCreateTextFileButtonDisabled}}
                      {{on 'click' (perform this.createTextFile)}}
                      {{onKeyMod 'Enter'}}
                      data-test-create-text-file
                    >
                      Create
                    </Button>
                  {{else if (eq this.fileType.id 'skill')}}
                    <Button
                      @kind='primary'
                      @size='tall'
                      @loading={{this.createSkillFile.isRunning}}
                      @disabled={{this.isCreateSkillFileButtonDisabled}}
                      {{on 'click' (perform this.createSkillFile)}}
                      {{onKeyMod 'Enter'}}
                      data-test-create-skill-file
                    >
                      Create
                    </Button>
                  {{/if}}
                </div>
              {{/if}}
            {{/if}}
          </:footer>
        </ModalContainer>
      </:default>
      <:loading></:loading>
    </WithKnownRealmsLoaded>
    <style scoped>
      .create-file-modal {
        --horizontal-gap: var(--boxel-sp-xs);
        --stack-card-footer-height: auto;
      }
      .create-file-modal > :deep(.boxel-modal__inner) {
        display: flex;
      }
      .create-file-modal :deep(.dialog-box__content) {
        display: flex;
        flex-direction: column;
      }

      :deep(.create-file) {
        height: 32rem;
      }
      .field + .field {
        margin-top: var(--boxel-sp-sm);
      }
      .field {
        display: flex;
        flex-wrap: wrap;
        gap: var(--boxel-sp-xxxs) var(--horizontal-gap);
      }
      .field :deep(.label-container) {
        width: 8rem;
      }
      .field :deep(.content) {
        flex-grow: 1;
        max-width: 100%;
        min-width: 13rem;
      }
      .field .realm-dropdown {
        flex: initial;
      }
      .field-contents {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--horizontal-gap);
      }
      .footer-buttons {
        display: flex;
        margin-left: auto;
        gap: var(--horizontal-gap);
      }
      .gts-extension {
        --gts-label-width: var(--boxel-sp-xxl);
        position: relative;
      }
      .gts-extension input {
        padding-right: var(--gts-label-width);
      }
      .gts-extension:after {
        content: '.gts';
        width: var(--gts-label-width);
        position: absolute;
        display: block;
        right: 0;
        top: var(--boxel-sp-sm);
        color: var(--boxel-450);
        font: 500 var(--boxel-font-sm);
        text-transform: uppercase;
        letter-spacing: var(--boxel-lsp-lg);
      }
      .create-file-error-detail {
        margin-top: var(--boxel-sp);
      }
      .granted-directories {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--boxel-sp-2xs);
        margin: var(--boxel-sp-xs) 0 0 calc(8rem + var(--horizontal-gap));
        color: var(--muted-foreground);
        font: var(--boxel-font-sm);
      }
      .granted-directories + .field {
        margin-top: var(--boxel-sp-sm);
      }
      .skill-file-path {
        margin: var(--boxel-sp-xs) 0 0;
        color: var(--boxel-450);
        font: var(--boxel-font-sm);
      }
      .skill-file-path code {
        color: var(--boxel-600);
      }
    </style>
  </template>

  @consume(GetCardContextName) declare private getCard: getCard<Spec>;

  @service declare private capabilities: CapabilitiesService;
  @service declare private cardService: CardService;
  @service declare private realm: RealmService;
  @service declare private toolService: ToolService;
  @service declare private network: NetworkService;
  @service declare private store: StoreService;

  @tracked private defaultSpecResource: ReturnType<getCard<Spec>> | undefined;
  @tracked private chosenSpecResource: ReturnType<getCard<Spec>> | undefined;
  @tracked private displayName = '';
  @tracked private fileName = '';
  @tracked private hasUserEditedFileName = false;
  @tracked private fileNameError: string | undefined;
  @tracked private selectedTextFileExtension = '.txt';
  // The directory a card instance is created in, once the user has chosen
  // one; until then the `directory` getter works out where it starts.
  @tracked private chosenDirectory: string | undefined;
  @tracked private saveError: CardErrorJSONAPI | undefined;
  @tracked private currentRequest:
    | {
        fileType: FileType;
        newFileDeferred: Deferred<URL | undefined>; // user may close the modal without creating a new file
        realmURL?: URL;
        // The realm the request opened in, which the realm list offers even
        // where this session may not write it: one whose policy lets it
        // create the card in some of its directories.
        openedInRealmURL?: URL;
        // Where a card instance is created until the user chooses, such as
        // the directory being browsed.
        directory?: string;
        definitionClass?: {
          displayName: string;
          ref: ResolvedCodeRef;
          specType?: SpecType;
        };
        sourceInstance?: CardDef;
      }
    | undefined;

  constructor(owner: Owner, args: Signature['Args']) {
    super(owner, args);
    this.args.onCreate(this);
  }

  get refLabel() {
    return this.maybeFileType?.id === 'card-instance'
      ? 'Adopted From'
      : this.maybeFileType?.id === 'spec-instance'
        ? 'Code Ref'
        : 'Inherits From';
  }

  // public API for callers to use this component
  async createNewFile(
    fileType: FileType,
    realmURL?: URL,
    definitionClass?: {
      displayName: string;
      ref: ResolvedCodeRef;
      specType?: SpecType;
    },
    sourceInstance?: CardDef,
    opts?: { directory?: string },
  ) {
    return await this.makeCreateFileRequest.perform(
      fileType,
      realmURL,
      definitionClass,
      sourceInstance,
      opts,
    );
  }

  private get isModalOpen() {
    return !!this.currentRequest;
  }

  private get isReady() {
    return (
      !this.defaultSpecResource || Boolean(this.defaultSpecResource.isLoaded)
    );
  }

  private get selectedSpecResource() {
    return this.chosenSpecResource || this.defaultSpecResource;
  }

  // URL of the spec to preselect when opening the modal. `default` covers
  // card-definition, card-instance, duplicate-instance, and spec-instance —
  // all of which start from a Card spec.
  private getDefaultSpecId(): string | undefined {
    switch (this.fileType.id) {
      case 'text-file':
      case 'skill':
      case 'file-definition':
        return undefined;
      case 'field-definition':
        return config.defaultFieldSpecId;
      default:
        return baseRRI('types/card');
    }
  }

  private makeCreateFileRequest = enqueueTask(
    async (
      fileType: FileType,
      realmURL?: URL,
      definitionClass?: {
        displayName: string;
        ref: ResolvedCodeRef;
        specType?: SpecType;
      },
      sourceInstance?: CardDef,
      opts?: { directory?: string },
    ) => {
      this.currentRequest = {
        fileType,
        newFileDeferred: new Deferred(),
        realmURL,
        openedInRealmURL: realmURL,
        // As the realm names a directory: no leading or trailing slash.
        directory: opts?.directory?.replace(/^\/+|\/+$/g, ''),
        definitionClass,
        sourceInstance,
      };
      if (!this.definitionClass) {
        let defaultSpecId = this.getDefaultSpecId();
        if (defaultSpecId) {
          this.defaultSpecResource = this.getCard(this, () => defaultSpecId);
        }
      }
      let url = await this.currentRequest.newFileDeferred.promise;
      this.clearState();
      return url;
    },
  );

  private clearState() {
    this.defaultSpecResource = undefined;
    this.chosenSpecResource = undefined;
    this.currentRequest = undefined;
    this.fileNameError = undefined;
    this.displayName = '';
    this.fileName = '';
    this.hasUserEditedFileName = false;
    this.selectedTextFileExtension = '.txt';
    this.chosenDirectory = undefined;
    this.#typingDirectory = false;
    this.clearSaveError();
  }

  private clearSaveError() {
    this.saveError = undefined;
  }

  private get errorHeaderText() {
    if (!this.maybeFileType || this.maybeFileType.id === 'duplicate-instance') {
      return undefined;
    }
    let fileType = this.maybeFileType.displayName.toLowerCase();
    return `Error creating ${fileType}: `;
  }

  private get fileNameInputState() {
    return this.fileNameError ? 'invalid' : 'initial';
  }

  @action private onCancel() {
    if (this.isCreateRunning) {
      return;
    }
    this.currentRequest?.newFileDeferred.fulfill(undefined);
    this.clearState();
  }

  @action private onSelectRealm({ path }: RealmDropdownItem) {
    if (!this.currentRequest) {
      throw new Error(
        `Cannot select realm when there is no this.currentRequest`,
      );
    }
    this.clearSaveError();
    this.currentRequest = { ...this.currentRequest, realmURL: new URL(path) };
    this.chosenDirectory = undefined;
    this.#typingDirectory = false;
  }

  @action private setDirectory(directory: string) {
    this.#typingDirectory = false;
    this.clearSaveError();
    this.chosenDirectory = directory;
  }

  @action private typeDirectory(directory: string) {
    this.setDirectory(directory);
    this.#typingDirectory = true;
  }

  // Whether the directory last changed by a keystroke, which the realm is
  // asked about only once typing pauses. Read alongside `chosenDirectory`,
  // which is what makes a change rerun the check.
  #typingDirectory = false;

  private includeRealm = (url: string) => {
    let opened = this.currentRequest?.openedInRealmURL;
    return Boolean(opened) && ensureTrailingSlash(opened!.href) === url;
  };

  @action private setDisplayName(name: string) {
    this.clearSaveError();
    this.displayName = name;
    if (!this.hasUserEditedFileName) {
      // the file name still derives from the display name (always true for
      // skills, which have no separate filename field), so a filename error
      // no longer applies once the name changes
      this.fileNameError = undefined;
      // if the user starts typing in the filename field, then stop helping them
      this.fileName = cleanseString(name);
    }
  }

  @action private setFileName(name: string) {
    this.hasUserEditedFileName = true;
    this.clearSaveError();
    this.fileNameError = undefined;
    if (this.fileType.id === 'text-file') {
      let extension = textFileExtensionFromInput(name);
      if (extension) {
        this.selectedTextFileExtension = extension;
        this.fileName = name.slice(0, -extension.length);
        return;
      }
    }
    this.fileName = name;
  }

  @action private handleTextFileExtensionChange(extension: string | null) {
    if (extension == null) {
      return;
    }
    this.clearSaveError();
    this.fileNameError = undefined;
    this.selectedTextFileExtension = extension;
  }

  private get initialFocusSelector() {
    switch (this.maybeFileType?.id) {
      case 'card-instance':
      case 'card-definition':
      case 'field-definition':
      case 'file-definition':
      case 'duplicate-instance':
        return '[data-create-file-modal] [data-realm-dropdown-trigger]';
      case 'text-file':
        return '[data-create-file-modal] [data-text-file-name-field]';
      case 'skill':
        return '[data-create-file-modal] [data-skill-name-field]';
      default:
        return false;
    }
  }

  private get maybeFileType() {
    return this.currentRequest?.fileType;
  }

  private get fileType() {
    if (!this.currentRequest) {
      throw new Error(
        `Cannot determine fileType when there is no this.currentRequest`,
      );
    }
    return this.currentRequest.fileType;
  }

  private get selectedRealmURL() {
    if (!this.currentRequest) {
      throw new Error(
        `Cannot determine selectedRealmURL when there is no this.currentRequest`,
      );
    }
    return this.currentRequest.realmURL?.href;
  }

  private get definitionClass() {
    if (!this.currentRequest) {
      throw new Error(
        `Cannot determine definitionClass when there is no this.currentRequest`,
      );
    }
    return this.currentRequest.definitionClass;
  }

  private get isCreateCardInstanceButtonDisabled() {
    return (
      (!this.selectedSpecResource && !this.definitionClass) ||
      !this.selectedRealmURL ||
      (this.createsThroughPolicy &&
        (this.createAllowed === undefined ||
          this.createAllowed === 'refused')) ||
      this.createCardInstance.isRunning
    );
  }

  // The type a card instance would adopt, with an absolute module, so the
  // realm can be asked about it.
  private get instanceTypeRef(): ResolvedCodeRef | undefined {
    let spec = this.selectedSpecResource?.card;
    let ref = this.definitionClass?.ref ?? spec?.ref;
    if (!ref) {
      return undefined;
    }
    let absolute = codeRefWithAbsoluteIdentifier(
      ref,
      spec?.id,
      undefined,
      this.network.virtualNetwork,
    );
    return 'name' in absolute && 'module' in absolute
      ? (absolute as ResolvedCodeRef)
      : undefined;
  }

  // Whether the card would be created in a realm this session may not write,
  // where only the realm's policy can let it, and only in the directories its
  // grants name.
  private get createsThroughPolicy() {
    let realmURL = this.selectedRealmURL;
    return (
      this.fileType.id === 'card-instance' &&
      Boolean(realmURL) &&
      !this.realm.canWrite(realmURL!)
    );
  }

  // The directory the user typed or picked, as the realm names a directory:
  // relative to the realm, with no leading or trailing slash, and the realm
  // root as ''.
  private get localDirectory(): string {
    return this.directory.trim().replace(/^\/+/, '').replace(/\/+$/, '');
  }

  // What the realm says about creating the card in the chosen directory:
  // `allowed`, `refused`, or `unanswered` where it didn't answer, which
  // leaves the create to the realm to decide. Undefined while it is being
  // asked, and where the policy doesn't decide, since a writer may create
  // anywhere. Asked once typing pauses, and nothing is held for the
  // directories typed along the way.
  private createAllowedResource = trackedFunction(
    this,
    async (): Promise<'allowed' | 'refused' | 'unanswered' | undefined> => {
      let ref = this.instanceTypeRef;
      let realmURL = this.selectedRealmURL;
      if (!this.createsThroughPolicy || !ref || !realmURL) {
        return undefined;
      }
      let directory = this.localDirectory;
      if (this.#typingDirectory) {
        await timeout(DIRECTORY_CHECK_DELAY_MS);
        // A later keystroke started its own check, which asks instead.
        if (directory !== this.localDirectory) {
          return undefined;
        }
      }
      try {
        let [answer] = await this.capabilities.check(
          ensureTrailingSlash(realmURL),
          [
            {
              target: { module: ref.module, name: ref.name },
              operation: 'create',
              ...(directory ? { directory: `${directory}/` } : {}),
            },
          ],
        );
        return answer?.allowed ? 'allowed' : 'refused';
      } catch {
        return 'unanswered';
      }
    },
  );

  private get createAllowed() {
    return this.createAllowedResource.value ?? undefined;
  }

  // The directories this session's grants let it create the card in, as
  // directories a create is aimed at, for a caller who may read the realm.
  // A grant names where a card lands, which is beneath its type's directory
  // in the directory the create is aimed at, so a grant on that type
  // directory is offered as the directory above it.
  private grantedDirectoriesResource = trackedFunction(this, async () => {
    let ref = this.instanceTypeRef;
    let realmURL = this.selectedRealmURL;
    if (
      !this.createsThroughPolicy ||
      !ref ||
      !realmURL ||
      !this.realm.canRead(realmURL)
    ) {
      return undefined;
    }
    let paths = await this.capabilities.grantedPaths(
      ensureTrailingSlash(realmURL),
      ref,
      'create',
    );
    if (!Array.isArray(paths)) {
      return undefined;
    }
    let typeDirectory = `${getCardDirectoryName(ref)}/`;
    let aimedAt = paths
      .filter((path) => path.endsWith('/'))
      .map((path) =>
        path === typeDirectory
          ? ''
          : path.endsWith(`/${typeDirectory}`)
            ? path.slice(0, -typeDirectory.length)
            : path,
      );
    return [...new Set(aimedAt)];
  });

  private get grantedDirectories(): string[] | undefined {
    return this.grantedDirectoriesResource.value ?? undefined;
  }

  // Where the card is created: the user's choice, or else the directory the
  // request opened with. Where the policy refuses that directory and grants
  // others, the first granted one, so the dialog opens somewhere the card
  // can be created.
  private get directory(): string {
    if (this.chosenDirectory !== undefined) {
      return this.chosenDirectory;
    }
    let initial = this.createsThroughPolicy
      ? (this.currentRequest?.directory ?? '')
      : '';
    let granted = this.grantedDirectories;
    let covered = granted?.some((dir) =>
      dir === '' ? initial === '' : `${initial}/`.startsWith(dir),
    );
    if (granted?.length && !covered) {
      return granted[0];
    }
    return initial;
  }

  private get directoryError() {
    return this.createsThroughPolicy && this.createAllowed === 'refused'
      ? "You can't create this card in this directory."
      : undefined;
  }

  private get directoryInputState() {
    return this.directoryError ? 'invalid' : 'initial';
  }

  private get isDuplicateCardInstanceButtonDisabled() {
    return !this.selectedRealmURL || this.duplicateCardInstance.isRunning;
  }

  private get isCreateDefinitionButtonDisabled() {
    return (
      (!this.selectedSpecResource && !this.definitionClass) ||
      !this.selectedRealmURL ||
      !this.fileName ||
      !this.displayName ||
      this.createDefinition.isRunning
    );
  }

  private get isCreateTextFileButtonDisabled() {
    return (
      !this.selectedRealmURL ||
      !this.fileName?.trim() ||
      this.createTextFile.isRunning
    );
  }

  // The slug the skill name cleanses down to — the directory segment of the
  // conventional `skills/<slug>/SKILL.md` path.
  private get skillSlug() {
    return cleanseString(this.displayName);
  }

  private get skillFilePath() {
    return this.skillSlug ? `skills/${this.skillSlug}/SKILL.md` : undefined;
  }

  private get isCreateSkillFileButtonDisabled() {
    return (
      !this.selectedRealmURL ||
      !this.skillSlug ||
      this.createSkillFile.isRunning
    );
  }

  private get isCreateRunning() {
    return (
      this.createCardInstance.isRunning ||
      this.createDefinition.isRunning ||
      this.createTextFile.isRunning ||
      this.createSkillFile.isRunning ||
      this.duplicateCardInstance.isRunning
    );
  }

  private get textFileExtensionOptions() {
    return TEXT_FILE_EXTENSIONS;
  }

  private getTextFileNameForSave() {
    let trimmed = this.fileName.trim().replace(/^\//, '');
    if (!trimmed) {
      return undefined;
    }
    let extension = textFileExtensionFromInput(trimmed);
    if (extension) {
      return trimmed;
    }
    return `${trimmed}${this.selectedTextFileExtension}`;
  }

  private chooseType = restartableTask(async () => {
    this.clearSaveError();
    let isField = this.fileType.id === 'field-definition';
    let isFile = this.fileType.id === 'file-definition';

    let specId = await chooseCard({
      filter: {
        on: specRef,
        every: [
          { eq: { specType: isFile ? 'file' : isField ? 'field' : 'card' } },
        ],
      },
    });
    this.chosenSpecResource = this.getCard(this, () => specId);
  });

  // this can be used for CardDefs or FieldDefs
  private createDefinition = restartableTask(async () => {
    if (!this.currentRequest) {
      throw new Error(
        `Cannot createDefinition when there is no this.currentRequest`,
      );
    }
    if (!this.selectedRealmURL) {
      throw new Error(
        `bug: cannot call createDefinition without a selected realm URL`,
      );
    }
    if (!this.selectedSpecResource && !this.definitionClass) {
      throw new Error(
        `bug: cannot call createDefinition without a selected spec or definitionClass `,
      );
    }
    if (!this.fileName) {
      throw new Error(`bug: cannot call createDefinition without a file name`);
    }
    if (!this.displayName) {
      throw new Error(
        `bug: cannot call createDefinition without a display name`,
      );
    }

    let isField = this.fileType.id === 'field-definition';
    let isFileDef = this.fileType.id === 'file-definition';

    let realmPath = new RealmPaths(ri(this.selectedRealmURL));
    // assert that filename is a GTS file and is a LocalPath
    let fileName: LocalPath = `${this.fileName.replace(
      /\.[^.].+$/,
      '',
    )}.gts`.replace(/^\//, '');
    let url = realmPath.fileURL(fileName);

    try {
      let response = await this.network.authedFetch(url, {
        headers: { Accept: SupportedMimeType.CardSource },
      });
      if (response.ok) {
        this.fileNameError = `This file already exists`;
        return;
      }
    } catch (err: any) {
      // we expect a 404 here
    }

    let spec: Spec | undefined;
    if (this.selectedSpecResource?.id) {
      let maybeSpec = await this.store.get(this.selectedSpecResource.id);
      if (maybeSpec && !isCardInstance<Spec>(maybeSpec)) {
        throw new Error(`Failed to load spec ${maybeSpec.id}`);
      }
      spec = maybeSpec;
    }

    let {
      ref: { name: exportName, module },
    } = (this.definitionClass ?? spec)!; // we just checked above to make sure one of these exists
    let className = convertToClassName(this.displayName);
    const absoluteModuleHref = (
      codeRefWithAbsoluteIdentifier(
        {
          module: (spec?.moduleHref ?? module) as RealmResourceIdentifier,
          name: exportName,
        },
        new URL(this.selectedRealmURL),
        undefined,
        this.network.virtualNetwork,
      ) as ResolvedCodeRef
    ).module;
    // `codeRefWithAbsoluteIdentifier` returns the resolved real URL for
    // prefix-form input; `portableReference` writes it relative, by prefix
    // (matching the `Component` import emitted below) or by URL.
    let moduleURL = portableReference(
      rri(absoluteModuleHref),
      url,
      new URL(this.selectedRealmURL),
      this.network.virtualNetwork,
    );
    let src: string[] = [];

    let componentImport = isFileDef
      ? ''
      : `\nimport { Component } from '@cardstack/base/card-api';`;

    // There is actually only one possible declaration collision: `className` and `parent`,
    // reconcile that particular collision as necessary.
    if (className === exportName) {
      src.push(`
import { ${exportName} as ${exportName}Parent } from '${moduleURL}';${componentImport}
export class ${className} extends ${exportName}Parent {
  static displayName = "${this.displayName}";`);
    } else if (exportName === 'default') {
      let parent = camelCase(
        module
          .split('/')
          .pop()!
          .replace(/\.[^.]+$/, ''),
        { pascalCase: true },
      );
      // check for parent/className declaration collision
      parent = parent === className ? `${parent}Parent` : parent;
      src.push(`
import ${parent} from '${moduleURL}';${componentImport}
export class ${className} extends ${parent} {
  static displayName = "${this.displayName}";`);
    } else {
      src.push(`
import { ${exportName} } from '${moduleURL}';${componentImport}
export class ${className} extends ${exportName} {
  static displayName = "${this.displayName}";`);
    }
    src.push(`  <schema>\n  </schema>\n}`);

    try {
      await this.cardService.saveSource(
        url,
        src.join('\n').trim(),
        'create-file',
      );
      this.currentRequest.newFileDeferred.fulfill(url);
    } catch (e: any) {
      let typeLabel = isFileDef ? 'file' : isField ? 'field' : 'card';
      console.log(`Error saving ${typeLabel} definition`, e);
      this.saveError = e;
    }
  });

  private duplicateCardInstance = restartableTask(async () => {
    if (!this.currentRequest) {
      throw new Error(
        `Cannot duplicateCardInstance when there is no this.currentRequest`,
      );
    }
    if (!this.currentRequest.sourceInstance) {
      throw new Error(
        `Cannot duplicateCardInstance when there is no sourceInstance`,
      );
    }
    if (!this.selectedRealmURL) {
      throw new Error(
        `Cannot duplicateCardInstance where where is no selected realm URL`,
      );
    }
    let { newCardId } = await new CopyCardToRealmTool(
      this.toolService.toolContext,
    ).execute({
      sourceCard: this.currentRequest.sourceInstance,
      targetRealm: this.selectedRealmURL,
    });
    this.currentRequest.newFileDeferred.fulfill(new URL(`${newCardId}.json`));
  });

  private createCardInstance = restartableTask(async () => {
    if (!this.currentRequest) {
      throw new Error(
        `Cannot createCardInstance when there is no this.currentRequest`,
      );
    }
    let spec: Spec | undefined;
    if (this.selectedSpecResource?.id) {
      let maybeSpec = await this.store.get(this.selectedSpecResource.id);
      if (maybeSpec && !isCardInstance<Spec>(maybeSpec)) {
        throw new Error(`Failed to load spec ${maybeSpec.id}`);
      }
      spec = maybeSpec;
    }

    if ((!spec?.ref && !this.definitionClass) || !this.selectedRealmURL) {
      throw new Error(
        `bug: cannot create card instance with out adoptsFrom ref and selected realm URL`,
      );
    }

    let { ref } = (this.definitionClass ? this.definitionClass : spec)!; // we just checked above to make sure one of these exist

    let relativeTo = spec?.id;
    // we make the code ref use an absolute URL for safety in
    // the case it's being created in a different realm than where the card
    // definition comes from. The server will make relative URL if appropriate after creation
    let maybeRef = codeRefWithAbsoluteIdentifier(
      ref,
      relativeTo,
      undefined,
      this.network.virtualNetwork,
    );
    if ('name' in maybeRef && 'module' in maybeRef) {
      ref = maybeRef;
    }

    let doc: LooseSingleCardDocument = {
      data: {
        meta: {
          adoptsFrom: ref,
          realmURL: this.selectedRealmURL as RealmIdentifier,
        },
      },
    };

    try {
      let localDir = this.localDirectory;
      let maybeId = await this.store.create(doc, {
        relativeTo,
        realm: this.selectedRealmURL,
        ...(localDir ? { localDir } : {}),
      });
      if (typeof maybeId !== 'string') {
        let error = maybeId;
        throw error;
      }
      this.currentRequest.newFileDeferred.fulfill(new URL(`${maybeId}.json`));
    } catch (e: any) {
      console.log('Error saving', e);
      this.saveError = e;
    }
  });

  private createTextFile = restartableTask(async () => {
    if (!this.currentRequest) {
      throw new Error(
        `Cannot createTextFile when there is no this.currentRequest`,
      );
    }
    if (!this.selectedRealmURL) {
      throw new Error(
        `bug: cannot call createTextFile without a selected realm URL`,
      );
    }
    if (!this.fileName) {
      throw new Error(`bug: cannot call createTextFile without a file name`);
    }

    let fileName = this.getTextFileNameForSave();
    if (!fileName) {
      return;
    }

    let realmPath = new RealmPaths(ri(this.selectedRealmURL));
    let filePath: LocalPath = fileName as LocalPath;
    let url = realmPath.fileURL(filePath);

    try {
      let response = await this.network.authedFetch(url, {
        headers: { Accept: SupportedMimeType.CardSource },
      });
      if (response.ok) {
        this.fileNameError = `This file already exists`;
        return;
      }
    } catch (_err: any) {
      // we expect a 404 here
    }

    try {
      await this.cardService.saveSource(url, '', 'create-file');
      this.currentRequest.newFileDeferred.fulfill(url);
    } catch (e: any) {
      console.log('Error saving text file', e);
      this.saveError = e;
    }
  });

  // Creates `skills/<slug>/SKILL.md` with starter frontmatter. The
  // `boxel.kind: skill` key is what makes the file a skill the AI assistant
  // can load — the path is only a convention (discovery is by the indexed
  // `kind` field), but following it keeps workspaces legible.
  private createSkillFile = restartableTask(async () => {
    if (!this.currentRequest) {
      throw new Error(
        `Cannot createSkillFile when there is no this.currentRequest`,
      );
    }
    if (!this.selectedRealmURL) {
      throw new Error(
        `bug: cannot call createSkillFile without a selected realm URL`,
      );
    }
    let slug = this.skillSlug;
    if (!slug) {
      return;
    }

    let realmPath = new RealmPaths(ri(this.selectedRealmURL));
    let url = realmPath.fileURL(`skills/${slug}/SKILL.md` as LocalPath);

    try {
      let response = await this.network.authedFetch(url, {
        headers: { Accept: SupportedMimeType.CardSource },
      });
      if (response.ok) {
        this.fileNameError = `This skill already exists`;
        return;
      }
    } catch (_err: any) {
      // we expect a 404 here
    }

    let name = this.displayName.trim();
    let content = [
      '---',
      `name: ${slug}`,
      'description: Describe when the assistant should use this skill.',
      'boxel:',
      '  kind: skill',
      '---',
      `# ${name}`,
      '',
      'Write the instructions the assistant should follow when this skill is active.',
      '',
    ].join('\n');

    try {
      await this.cardService.saveSource(url, content, 'create-file');
      this.currentRequest.newFileDeferred.fulfill(url);
    } catch (e: any) {
      console.log('Error saving skill file', e);
      this.saveError = e;
    }
  });
}

export function convertToClassName(input: string) {
  // \p{L}: a letter
  let invalidLeadingCharactersRemoved = camelCase(
    input.replace(/^[^\p{L}_$]+/u, ''),
    { pascalCase: true },
  );

  if (!invalidLeadingCharactersRemoved) {
    let prefixedInput = `Class${input}`;
    invalidLeadingCharactersRemoved = camelCase(
      prefixedInput.replace(/^[^\p{L}_$]+/u, ''),
      { pascalCase: true },
    );
  }

  let className = invalidLeadingCharactersRemoved.replace(
    // \p{N}: a number
    /[^\p{L}\p{N}_$]+/gu,
    '',
  );

  // make sure we don't collide with a javascript built-in object
  if (typeof (globalThis as any)[className] !== 'undefined') {
    className = `${className}0`;
  }

  return className;
}

interface SelectedTypePillSignature {
  Args: {
    title: string;
    id: string;
  };
}

export class SelectedTypePill extends Component<SelectedTypePillSignature> {
  @service declare private realm: RealmService;

  <template>
    <Pill class='selected-type' data-test-selected-type={{@title}}>
      <:iconLeft>
        <RealmURLTooltip @urlInRealm={{@id}}>
          <RealmIcon @realmInfo={{this.realm.info @id}} />
        </RealmURLTooltip>
      </:iconLeft>
      <:default>
        <span class='boxel-contents-only' data-test-selected-type-display-name>
          {{@title}}
        </span>
      </:default>
    </Pill>
    <style scoped>
      .selected-type {
        --pill-gap: var(--boxel-sp-xxs);
        --pill-padding: var(--boxel-sp-5xs) var(--boxel-sp-xxs);
        min-height: 2rem;
      }
    </style>
  </template>
}
