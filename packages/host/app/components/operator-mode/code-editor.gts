import { registerDestructor } from '@ember/destroyable';
import { hash } from '@ember/helper';
import { on } from '@ember/modifier';
import { action } from '@ember/object';
import type Owner from '@ember/owner';
import { service } from '@ember/service';
import Component from '@glimmer/component';
import { cached, tracked } from '@glimmer/tracking';

import { Alert } from '@cardstack/pretui/components/alert';
import { Button } from '@cardstack/pretui/components/button';
import {
  task,
  dropTask,
  restartableTask,
  timeout,
  all,
  didCancel,
} from 'ember-concurrency';

import perform from 'ember-concurrency/helpers/perform';

import { isEqual } from 'lodash-es';

import { Position } from 'monaco-editor';

import { LoadingIndicator } from '@cardstack/boxel-ui/components';
import { Warning as WarningIcon } from '@cardstack/boxel-ui/icons';

import {
  hasExecutableExtension,
  logger,
  isSingleCardDocument,
  isCardInstance,
  MAX_LINT_SOURCE_BYTES,
  meta as metaSymbol,
  codeRefWithAbsoluteIdentifier,
  type SingleCardDocument,
  type PatchData,
  type RealmResourceIdentifier,
} from '@cardstack/runtime-common';
import { getName } from '@cardstack/runtime-common/schema-analysis-plugin';

import monacoModifier from '@cardstack/host/modifiers/monaco';
import {
  isReady,
  type FileResource,
  type Ready,
} from '@cardstack/host/resources/file';
import type {
  ModuleAnalysis,
  ModuleDeclaration,
} from '@cardstack/host/resources/module-contents';
import type { SaveType } from '@cardstack/host/services/card-service';
import type EnvironmentService from '@cardstack/host/services/environment-service';
import { findDeclarationByName } from '@cardstack/host/services/module-contents-service';
import type MonacoService from '@cardstack/host/services/monaco-service';
import type { MonacoSDK } from '@cardstack/host/services/monaco-service';
import type NetworkService from '@cardstack/host/services/network';
import {
  SourceChangedError,
  type FileVersion,
  type default as OpenFileSavesService,
} from '@cardstack/host/services/open-file-saves';
import type OperatorModeStateService from '@cardstack/host/services/operator-mode-state-service';
import type RecentFilesService from '@cardstack/host/services/recent-files-service';
import type StoreService from '@cardstack/host/services/store';
import type ToolService from '@cardstack/host/services/tool-service';
import LintAndFixTool from '@cardstack/host/tools/lint-and-fix';
import { applyBoxelFormatting } from '@cardstack/host/utils/editor/boxel-formatter';
import { lintFilenameOf } from '@cardstack/host/utils/lint-formatting';

import BinaryFileInfo from './binary-file-info';

import type { CardDef } from '@cardstack/base/card-api';

interface Signature {
  Args: {
    file: FileResource | undefined;
    moduleAnalysis: ModuleAnalysis | undefined;
    selectedDeclaration: ModuleDeclaration | undefined;
    isReadOnly: boolean;
    saveSourceOnClose: (
      id: RealmResourceIdentifier,
      content: string,
      version: FileVersion,
    ) => void;
    selectDeclaration: (declaration: ModuleDeclaration) => void;
    onFileSave: (status: 'started' | 'finished') => void;
    onSetup: (
      updateCursorByName: (name: string, fieldName?: string) => void,
    ) => void;
    onWriteError?: (message: string | undefined) => void;
  };
}

const log = logger('component:code-editor');

export default class CodeEditor extends Component<Signature> {
  @service declare private monacoService: MonacoService;
  @service declare private openFileSaves: OpenFileSavesService;
  @service declare private operatorModeStateService: OperatorModeStateService;
  @service declare private environmentService: EnvironmentService;
  @service declare private recentFilesService: RecentFilesService;
  @service declare private store: StoreService;
  @service declare private toolService: ToolService;
  @service declare private network: NetworkService;

  @tracked private maybeMonacoSDK: MonacoSDK | undefined;
  @tracked private isFormatting = false;
  @tracked private formattingError: string | undefined;
  // Why the last attempt to settle refused edits failed.
  @tracked private resolveError: string | undefined;
  // The UTF-8 size of what the editor holds, after an edit made against the
  // file as it was then (`editedFrom`). It answers until the edit autosaves or
  // a newer version of the file replaces the editor's content, and the file's
  // own size answers after that.
  @tracked private editorContentSize:
    | {
        editedFrom: { content: string; lastModified: string | undefined };
        bytes: number;
      }
    | undefined;

  // The latest edit, and the version of the file it was made against, until the
  // edit is saved or refused. A newer version loaded meanwhile doesn't replace
  // it in the editor.
  @tracked private latestEdit:
    | { content: string; version: FileVersion }
    | undefined;
  // The version an edit not yet sent to the realm was made against.
  private unsavedEditVersion: FileVersion | undefined;
  private hasSavedUnsavedSourceOnClose = false;
  private codePath;
  // `codePath` as the identifier the realm knows the file by.
  private fileId: RealmResourceIdentifier | null;
  private formatContextKey:
    | ReturnType<
        import('monaco-editor').editor.IStandaloneCodeEditor['createContextKey']
      >
    | undefined;
  private formatActionDisposable:
    | import('monaco-editor').IDisposable
    | undefined;

  constructor(owner: Owner, args: Signature['Args']) {
    super(owner, args);
    // note that we actually set our own `codePath` property because within
    // onEditorDispose we actually can no longer see the codePath that pertains
    // to the component that is being destroyed--rather we see the new codePath
    // that we are transitioning to.
    let codePath = this.operatorModeStateService.state.codePath;
    this.fileId = codePath;
    this.codePath = codePath
      ? this.network.virtualNetwork.toURL(codePath)
      : null;

    registerDestructor(this, () => {
      this.saveUnsavedSourceOnClose();
      if (this.fileId) {
        this.openFileSaves.editorClosed(this.fileId, this);
      }
      this.formatActionDisposable?.dispose();
      this.formatActionDisposable = undefined;
      this.formatContextKey = undefined;
    });

    if (this.fileId) {
      this.openFileSaves.editorOpened(this.fileId, this);
    }

    this.loadMonaco.perform();

    this.args.onSetup(this.updateMonacoCursorPositionByName);
  }

  private onEditorDispose = () => {
    this.saveUnsavedSourceOnClose();
  };

  private get isReady() {
    return this.maybeMonacoSDK && isReady(this.args.file);
  }

  private get isLoading() {
    return this.loadMonaco.isRunning || this.args.moduleAnalysis?.isLoading;
  }

  private get declarations() {
    return this.args.moduleAnalysis?.declarations || [];
  }

  private loadMonaco = task(async () => {
    this.maybeMonacoSDK = await this.monacoService.getMonacoContext();
  });

  private get monacoSDK() {
    if (this.maybeMonacoSDK) {
      return this.maybeMonacoSDK;
    }
    throw new Error(`cannot use monaco SDK before it has loaded`);
  }

  private get readyFile() {
    if (isReady(this.args.file)) {
      return this.args.file;
    }
    throw new Error(
      `cannot access file contents ${this.codePath} before file is open`,
    );
  }

  @cached
  private get initialMonacoCursorPosition() {
    if (this.codePath) {
      let recentFile = this.recentFilesService.findRecentFileByURL(
        this.codePath.toString(),
      );
      if (recentFile?.cursorPosition) {
        return new Position(
          recentFile.cursorPosition.line,
          recentFile.cursorPosition.column,
        );
      }
    }

    let selectedFieldName = this.operatorModeStateService.state.fieldSelection;
    let { selectedDeclaration } = this.args;
    if (
      selectedFieldName &&
      selectedDeclaration &&
      'possibleFields' in selectedDeclaration &&
      selectedDeclaration.possibleFields
    ) {
      let possibleFields = selectedDeclaration.possibleFields;
      let field = possibleFields.get(selectedFieldName);
      let loc =
        field?.path?.node && 'loc' in field.path.node && field.path.node.loc
          ? field.path.node.loc
          : undefined;
      if (loc) {
        let { start } = loc;
        let { line, column } = start;
        // Adjusts column to make cursor position right after the field name
        let fieldDecoratorTextLength = 8;
        column = column + fieldDecoratorTextLength + selectedFieldName.length;
        return new Position(line, column);
      }
    }

    let loc =
      selectedDeclaration?.path?.node &&
      'body' in selectedDeclaration.path.node &&
      'loc' in selectedDeclaration.path.node.body! &&
      selectedDeclaration.path.node.body.loc
        ? selectedDeclaration?.path?.node.body.loc
        : undefined;
    if (loc) {
      let { start } = loc;
      return new Position(start.line, start.column);
    }
    return undefined;
  }

  @action
  private updateMonacoCursorPositionByName(name: string, fieldName?: string) {
    let declaration = findDeclarationByName(name, this.declarations);
    if (declaration === undefined) return;
    return this.updateMonacoCursorPositionByDeclaration(declaration, fieldName);
  }

  @action
  private updateMonacoCursorPositionByDeclaration(
    declaration: ModuleDeclaration,
    fieldName?: string,
  ) {
    if (
      fieldName &&
      'possibleFields' in declaration &&
      declaration.possibleFields
    ) {
      let possibleFields = declaration.possibleFields;
      let field = possibleFields.get(fieldName);
      let loc =
        field?.path?.node && 'loc' in field.path.node && field.path.node.loc
          ? field.path.node.loc
          : undefined;
      if (loc) {
        // Adjusts column to make cursor position right after the field name
        let fieldDecoratorTextLength = 8;
        let columnAdjustment = fieldDecoratorTextLength + fieldName.length;
        this.monacoService.updateCursorPosition(
          new Position(loc.start.line, loc.start.column + columnAdjustment),
        );
      }
    } else if (
      declaration.path?.node &&
      'body' in declaration.path.node &&
      'loc' in declaration.path.node.body! &&
      declaration.path.node.body.loc
    ) {
      let { start, end } = declaration.path.node.body.loc;
      let currentCursorPosition = this.monacoService.getCursorPosition();
      if (
        currentCursorPosition &&
        (currentCursorPosition.lineNumber < start.line ||
          currentCursorPosition.lineNumber > end.line)
      ) {
        this.monacoService.updateCursorPosition(
          new Position(start.line, start.column),
        );
      }
    } else if (
      declaration.path?.node &&
      'loc' in (declaration.path?.node || {}) &&
      declaration.path.node.loc
    ) {
      //This is a fallback path if we cannot find declaration / code for element
      if (declaration.path?.isExportNamedDeclaration()) {
        //capturing position of named export declarations
        //this will always divert to the end of the specifier
        let specifier = declaration.path?.node.specifiers.find(
          (specifier) => getName(specifier.exported) === declaration.exportName,
        );
        if (
          specifier &&
          specifier.exported.loc !== null &&
          specifier.exported.loc !== undefined
        ) {
          let { start, end } = specifier.exported.loc;
          this.monacoService.updateCursorPosition(
            new Position(start.line, end.column + 1), //need to +1 for specifier positions
          );
        }
      } else if (declaration.path.isExportDefaultDeclaration()) {
        let { start, end } = declaration.path.node.loc;
        this.monacoService.updateCursorPosition(
          new Position(start.line, end.column),
        );
      }
    }
  }

  @action
  private onCursorPositionChange(position: Position) {
    this.selectDeclarationByMonacoCursorPosition(position);

    if (!this.codePath) {
      return;
    }
    this.recentFilesService.updateCursorPositionByURL(
      this.codePath.toString(),
      {
        line: position.lineNumber,
        column: position.column,
      },
    );
  }

  @action
  private selectDeclarationByMonacoCursorPosition(position: Position) {
    let declarationCursorOn = this.declarations.find(
      (declaration: ModuleDeclaration) => {
        if (
          declaration.path?.node &&
          'body' in declaration.path.node &&
          'loc' in declaration.path.node.body! &&
          declaration.path.node.body.loc
        ) {
          let { start, end } = declaration.path.node.body.loc;
          return (
            position.lineNumber >= start.line && position.lineNumber <= end.line
          );
        }
        return false;
      },
    );

    if (
      declarationCursorOn &&
      declarationCursorOn !== this.args.selectedDeclaration
    ) {
      this.args.selectDeclaration(declarationCursorOn);
    }
  }

  // Edits whose save was refused because the file has a newer version. They
  // stay in the editor, and aren't saved, until the person picks a version.
  private get refusedText(): string | undefined {
    return this.fileId
      ? this.openFileSaves.refusedText(this.fileId)
      : undefined;
  }

  private get hasRefusedText() {
    return this.refusedText !== undefined;
  }

  // The latest edit, when the file was loaded again after the edit was made.
  private get editFromOlderVersion() {
    return this.latestEdit && this.latestEdit.version !== this.readyFile.version
      ? this.latestEdit
      : undefined;
  }

  private get refusalTitle() {
    let { name, isDeleted } = this.readyFile;
    return isDeleted
      ? `${name} no longer exists`
      : `${name} changed after you opened the file`;
  }

  private get editorContent() {
    return (
      this.refusedText ??
      this.editFromOlderVersion?.content ??
      this.readyFile.content
    );
  }

  // Text typed while refused edits are being settled would be in neither the
  // version saved nor the one loaded.
  private get isEditorReadOnly() {
    return (
      this.args.isReadOnly ||
      this.loadNewerVersion.isRunning ||
      this.saveOverNewerVersion.isRunning
    );
  }

  private loadNewerVersion = dropTask(async () => {
    let file = this.readyFile;
    this.keepEditorText();
    // An autosave still to come would bring the discarded edits back.
    this.dropUnsavedEdit();
    this.args.onWriteError?.(undefined);
    this.resolveError = undefined;
    try {
      await file.loadNewerVersion();
    } catch (error) {
      console.error(error);
      this.resolveError =
        "Boxel couldn't load the newer version. Your edits are still in the editor. Try again.";
      return;
    }
    this.focusEditor();
    // A card's edits are shown in its preview before they are saved, so the
    // card is loaded again too.
    if (isReady(file) && file.url.endsWith('.json')) {
      let instance = this.store.peek(file.url.replace(/\.json$/, ''));
      if (instance && isCardInstance(instance)) {
        await this.store.reloadForRollback(instance as CardDef);
      }
    }
  });

  private saveOverNewerVersion = dropTask(async () => {
    this.keepEditorText();
    let content = this.refusedText;
    if (content === undefined) {
      return;
    }
    this.args.onWriteError?.(undefined);
    this.resolveError = undefined;
    let file = this.readyFile;
    if (file.name.endsWith('.json') && !this.safeJSONParse(content)) {
      this.resolveError =
        "Your edits aren't valid JSON. Fix the JSON, then save again.";
      return;
    }
    this.syncWithStore.perform(content);
    try {
      let writing = file.write(content, {
        flushLoader: hasExecutableExtension(file.name),
        saveType: this.canSyncWithStore(content)
          ? 'editor-with-instance'
          : 'editor',
        overwrite: true,
      });
      this.waitForSourceCodeWrite.perform();
      await writing;
    } catch (error) {
      console.error(error);
      this.resolveError =
        "Boxel couldn't save your edits. Your edits are still in the editor. Try again.";
      return;
    }
    this.unsavedEditVersion = undefined;
    this.focusEditor();
  });

  // The kept text trails the editor by the time a change takes to settle, so
  // it is brought up to date before the refusal ends.
  private keepEditorText() {
    let content = this.monacoService.getMonacoContent();
    if (this.fileId && this.hasRefusedText && content !== null) {
      this.openFileSaves.keepRefusedText(this.fileId, content);
    }
  }

  // Called by the open-file-saves service too.
  dropUnsavedEdit() {
    this.contentChangedTask.cancelAll();
    this.latestEdit = undefined;
    this.unsavedEditVersion = undefined;
  }

  // The buttons that settle a refusal leave with it, so focus goes back to
  // the text.
  private focusEditor() {
    this.monacoService.editor?.focus();
  }

  private contentChangedTask = restartableTask(async (content: string) => {
    this.hasSavedUnsavedSourceOnClose = false;
    if (this.fileId && this.hasRefusedText) {
      this.resolveError = undefined;
      this.openFileSaves.keepRefusedText(this.fileId, content);
      return;
    }
    // Held from here on: the file may be read again before the save is sent,
    // and neither this edit nor the ones that follow it are based on what that
    // read finds.
    let version: FileVersion | undefined;
    if (isReady(this.args.file)) {
      if (content === this.args.file.content) {
        version = this.args.file.version;
        this.latestEdit = undefined;
      } else {
        version = this.latestEdit?.version ?? this.args.file.version;
        this.latestEdit = { content, version };
      }
    }
    this.unsavedEditVersion = version;
    if (isReady(this.args.file)) {
      this.editorContentSize = {
        editedFrom: {
          content: this.args.file.content,
          lastModified: this.args.file.lastModified,
        },
        bytes: utf8ByteLength(content),
      };
    }
    if (!isReady(this.args.file) || content === this.args.file?.content) {
      return;
    }

    // intentionally not awaiting this
    this.syncWithStore.perform(content);

    await timeout(this.environmentService.autoSaveDelayMs);
    this.args.onWriteError?.(undefined);
    this.writeSourceCodeToFile(
      this.args.file,
      content,
      this.canSyncWithStore(content) ? 'editor-with-instance' : 'editor',
      version,
    );
    this.waitForSourceCodeWrite.perform();
    this.unsavedEditVersion = undefined;
    this.hasSavedUnsavedSourceOnClose = false;
  });

  private canSyncWithStore(content: string): boolean {
    if (!isReady(this.args.file) || !this.args.file.url.endsWith('.json')) {
      return false;
    }

    let json: Record<string, any> | undefined;
    try {
      json = JSON.parse(content);
    } catch (e) {
      return false;
    }

    if (!json || !isSingleCardDocument(json)) {
      return false;
    }

    let instance = this.store.peek(this.args.file.url.replace(/\.json$/, ''));
    if (!instance || !isCardInstance(instance)) {
      return false;
    }

    let { adoptsFrom } = instance[metaSymbol] ?? {};
    if (!adoptsFrom) {
      return false;
    }
    // `codeRefWithAbsoluteIdentifier` takes an identifier or a URL, so the
    // file's own identifier goes through as it is. Parsing it first would
    // throw for a file in a realm reached through a registered prefix.
    adoptsFrom = codeRefWithAbsoluteIdentifier(
      adoptsFrom,
      this.args.file.url,
      undefined,
      this.network.virtualNetwork,
    );
    if (
      !isEqual(
        adoptsFrom,
        codeRefWithAbsoluteIdentifier(
          json.data.meta.adoptsFrom,
          this.args.file.url,
          undefined,
          this.network.virtualNetwork,
        ),
      )
    ) {
      return false;
    }

    return true;
  }

  private syncWithStore = restartableTask(async (content: string) => {
    if (!isReady(this.args.file)) {
      return;
    }

    if (!this.canSyncWithStore(content)) {
      return;
    }

    // we checked above to make sure that we are dealing with a SingleCardDocument
    let doc: SingleCardDocument = JSON.parse(content);
    let patch: PatchData = {
      ...(doc.data.attributes ? { attributes: doc.data.attributes } : {}),
      ...(doc.data.relationships
        ? { relationships: doc.data.relationships }
        : {}),
      ...(doc.data.meta.fields
        ? { meta: { fields: doc.data.meta.fields } }
        : {}),
    };
    await this.store.patch(this.args.file.url.replace(/\.json$/, ''), patch, {
      doNotPersist: true,
    });
  });

  // these saves can happen so fast that we'll make sure to wait at
  // least 500ms for human consumption
  private waitForSourceCodeWrite = restartableTask(async () => {
    if (isReady(this.args.file)) {
      this.args.onFileSave('started');
      try {
        await all([this.args.file.writing, timeout(500)]);
      } catch {
        // Errors are surfaced via writeError banners, so don't rethrow.
      }
      this.args.onFileSave('finished');
    }
  });

  private writeSourceCodeToFile(
    file: FileResource,
    content: string,
    saveType: SaveType,
    version: FileVersion | undefined,
  ) {
    if (file.state !== 'ready') {
      throw new Error('File is not ready to be written to');
    }

    let isJSON = file.name.endsWith('.json');
    let validJSON = isJSON && this.safeJSONParse(content);

    if (isJSON && !validJSON) {
      log.warn(
        `content for ${this.codePath} is not valid JSON, skipping write`,
      );
      return;
    }

    let edit = this.latestEdit;
    let settleEdit = () => {
      // An edit made since is still to be saved.
      if (this.latestEdit === edit) {
        this.latestEdit = undefined;
      }
    };

    // flush the loader so that the preview (when card instance data is shown),
    // or schema editor (when module code is shown) gets refreshed on save
    return file
      .write(content, {
        flushLoader: hasExecutableExtension(file.name),
        saveType,
        version,
      })
      .then(settleEdit)
      .catch((error) => {
        // The editor shows the refused text and what to do with it.
        if (error instanceof SourceChangedError) {
          settleEdit();
          return;
        }
        // Task cancellations are expected when the restartable contentChangedTask is
        // performed again while still running - this is normal behaviour, not an error
        if (didCancel(error)) {
          return;
        }

        if (error?.status === 413 && error?.title) {
          this.args.onWriteError?.(error.title);
          return;
        }
        let message =
          error?.message ??
          (error?.title ? `${error.title}: ${error.message ?? ''}` : undefined);
        this.args.onWriteError?.(message ? message.trim() : String(error));
      });
  }

  private safeJSONParse(content: string) {
    try {
      return JSON.parse(content);
    } catch (err) {
      log.warn(
        `content for ${this.codePath} is not valid JSON, skipping write`,
      );
      return;
    }
  }

  private saveUnsavedSourceOnClose() {
    // The component destructor and the Monaco modifier's onDispose callback can
    // both run during the same file switch. We only want to persist the pending
    // buffer once for that transition.
    let version = this.unsavedEditVersion;
    if (
      this.hasSavedUnsavedSourceOnClose ||
      !this.fileId ||
      (!version && !this.hasRefusedText)
    ) {
      return;
    }

    let monacoContent = this.monacoService.getMonacoContent();
    if (!monacoContent) {
      return;
    }

    this.hasSavedUnsavedSourceOnClose = true;
    this.unsavedEditVersion = undefined;
    if (this.hasRefusedText) {
      this.openFileSaves.keepRefusedText(this.fileId, monacoContent);
    } else if (version) {
      this.args.saveSourceOnClose(this.fileId, monacoContent, version);
    }
  }

  private get language(): string | undefined {
    if (this.codePath) {
      const editorLanguages = this.monacoSDK.languages.getLanguages();
      let extension = '.' + this.codePath.href.split('.').pop();
      let language = editorLanguages.find((lang) =>
        lang.extensions?.find((ext) => ext === extension),
      );
      return language?.id ?? 'plaintext';
    }
    return undefined;
  }

  private setupFormatAction = (
    editor: import('monaco-editor').editor.IStandaloneCodeEditor,
  ) => {
    this.formatContextKey = editor.createContextKey(
      'boxelFormatSupported',
      this.computeFormatSupport(),
    );
    this.formatActionDisposable = editor.addAction({
      id: 'boxel-format-with-boxel',
      label: 'Format with Boxel',
      contextMenuGroupId: '1_modification',
      contextMenuOrder: 0.5,
      precondition: 'boxelFormatSupported',
      run: () => this.formatWithBoxel.perform(),
    });
    this.updateFormatActionAvailability();
  };

  private isFormatSupported(file: Ready) {
    if (this.args.isReadOnly || file.isBinary) {
      return false;
    }
    let normalizedName = file.name.toLowerCase();
    return normalizedName.endsWith('.gts') || normalizedName.endsWith('.ts');
  }

  private updateFormatActionAvailability() {
    if (!this.formatContextKey) {
      return;
    }
    let supports = this.computeFormatSupport();
    if (!supports) {
      this.formattingError = undefined;
    }
    this.formatContextKey.set(supports && !this.isFormatting);
  }

  private formatWithBoxel = restartableTask(async () => {
    if (this.isFormatting || !this.computeFormatSupport()) {
      return;
    }
    if (!this.monacoService.editor) {
      return;
    }

    let model = this.monacoService.editor.getModel();
    if (!model) {
      return;
    }

    let content = model.getValue();
    let readyFile = this.readyFile;
    this.isFormatting = true;
    this.formattingError = undefined;
    this.updateFormatActionAvailability();

    try {
      let lintCommand = new LintAndFixTool(this.toolService.toolContext);
      await applyBoxelFormatting({
        lintAndFix: (input) => lintCommand.execute(input),
        realm: readyFile.realmURL,
        filename: lintFilenameOf(readyFile.url, readyFile.realmURL),
        fileContent: content,
        editor: this.monacoService.editor,
        model,
      });
    } catch (error) {
      console.error(error);
      this.formattingError =
        error instanceof Error ? error.message : String(error);
    } finally {
      this.isFormatting = false;
      this.updateFormatActionAvailability();
    }
  });

  // The lint endpoint passes a source over its size limit through unlinted,
  // so Format with Boxel and the lint fixes applied when the assistant writes
  // the file both leave it as it is. Say so up front, rather than letting a
  // format quietly do nothing.
  private get lintSizeWarning(): { size: string; limit: string } | undefined {
    if (!this.computeFormatSupport()) {
      return undefined;
    }
    let file = this.readyFile;
    let edited = this.editorContentSize;
    let bytes =
      edited &&
      (this.editFromOlderVersion ||
        (edited.editedFrom.content === file.content &&
          edited.editedFrom.lastModified === file.lastModified))
        ? edited.bytes
        : file.size;
    if (bytes <= MAX_LINT_SOURCE_BYTES) {
      return undefined;
    }
    return {
      size: formatSize(bytes),
      limit: `${Math.round(MAX_LINT_SOURCE_BYTES / 1024)} KB`,
    };
  }

  private computeFormatSupport(): boolean {
    if (!isReady(this.args.file)) {
      return false;
    }
    return this.isFormatSupported(this.args.file);
  }

  <template>
    {{#if this.isReady}}
      {{#if this.readyFile.isBinary}}
        <BinaryFileInfo @readyFile={{this.readyFile}} />
      {{else}}
        <div class='monaco-wrapper'>
          {{#if this.hasRefusedText}}
            <div class='refused-save' data-theme='dark'>
              <Alert
                @tone={{if this.resolveError 'danger' 'warning'}}
                @title={{this.refusalTitle}}
                role='alert'
                data-test-refused-save
              >
                <:default>
                  {{#if this.resolveError}}
                    <span
                      data-test-refused-save-error
                    >{{this.resolveError}}</span>
                  {{else if this.readyFile.isDeleted}}
                    Boxel hasn't saved your edits. You can discard your edits,
                    or save your edits as a new file with the same name.
                  {{else}}
                    Boxel hasn't saved your edits. You can load the newer
                    version, which discards your edits, or save your edits over
                    the newer version.
                  {{/if}}
                </:default>
                <:action>
                  <div class='refused-save-actions'>
                    <Button
                      @tone='neutral'
                      @appearance='filled'
                      @size='s'
                      @busy={{this.loadNewerVersion.isRunning}}
                      @disabled={{this.saveOverNewerVersion.isRunning}}
                      {{on 'click' (perform this.loadNewerVersion)}}
                      data-test-load-newer-version
                    >{{if
                        this.readyFile.isDeleted
                        'Discard edits'
                        'Discard edits and load newer version'
                      }}</Button>
                    <Button
                      @tone={{if this.readyFile.isDeleted 'neutral' 'danger'}}
                      @appearance='accent'
                      @size='s'
                      @busy={{this.saveOverNewerVersion.isRunning}}
                      @disabled={{this.loadNewerVersion.isRunning}}
                      {{on 'click' (perform this.saveOverNewerVersion)}}
                      data-test-save-over-newer-version
                    >{{if
                        this.readyFile.isDeleted
                        'Save as new file'
                        'Save over newer version'
                      }}</Button>
                  </div>
                </:action>
              </Alert>
            </div>
          {{/if}}
          {{#let this.lintSizeWarning as |warning|}}
            {{#if warning}}
              <div
                class='lint-size-warning'
                data-test-lint-size-warning
                role='status'
              >
                <WarningIcon
                  class='lint-size-warning-icon'
                  width='14'
                  height='14'
                />
                <span>
                  <strong>Boxel can't lint this file.</strong>
                  At
                  {{warning.size}}
                  it's over the
                  {{warning.limit}}
                  limit, so Boxel won't fix or format it. Split it into smaller
                  modules to turn linting back on.
                </span>
              </div>
            {{/if}}
          {{/let}}
          {{#if this.isFormatting}}
            <div
              class='formatting-status'
              data-test-formatting-status
              aria-live='assertive'
            >
              Formatting with Boxel…
            </div>
          {{/if}}
          {{#if this.formattingError}}
            <div
              class='formatting-error'
              data-test-formatting-error
              role='alert'
            >
              {{this.formattingError}}
            </div>
          {{/if}}
          <div
            class='monaco-container {{if @isReadOnly "readonly"}}'
            data-test-editor
            data-test-percy-hide
            data-monaco-container-operator-mode
            {{monacoModifier
              content=this.editorContent
              contentChanged=(perform this.contentChangedTask)
              monacoSDK=this.monacoSDK
              language=this.language
              initialCursorPosition=this.initialMonacoCursorPosition
              onCursorPositionChange=this.onCursorPositionChange
              onSetup=this.setupFormatAction
              onDispose=this.onEditorDispose
              readOnly=this.isEditorReadOnly
              editorDisplayOptions=(hash lineNumbersMinChars=3 fontSize=12)
            }}
          ></div>
        </div>
      {{/if}}
    {{else if this.isLoading}}
      <div class='loading'>
        <LoadingIndicator />
      </div>
    {{/if}}

    <style scoped>
      .monaco-wrapper {
        position: relative;
        height: 100%;
        display: flex;
        flex-direction: column;
      }

      .refused-save {
        flex: none;
        padding: var(--boxel-sp-xs);
      }

      .refused-save-actions {
        display: flex;
        flex-wrap: wrap;
        gap: var(--boxel-sp-2xs);
      }

      .lint-size-warning {
        flex: none;
        display: flex;
        align-items: flex-start;
        gap: var(--boxel-sp-xs);
        padding: var(--boxel-sp-xs) var(--boxel-sp-sm);
        border-bottom: 1px solid rgba(255, 186, 0, 0.3);
        box-shadow: inset 3px 0 0 var(--boxel-warning-200);
        background: rgba(255, 186, 0, 0.1);
        color: rgba(255, 255, 255, 0.78);
        font: var(--boxel-font-xs);
        letter-spacing: var(--boxel-lsp-xs);
      }

      .lint-size-warning strong {
        font-weight: 600;
        color: var(--boxel-light);
      }

      .lint-size-warning-icon {
        flex: none;
        margin-top: 1px;
        fill: var(--boxel-warning-200);
      }

      .formatting-status,
      .formatting-error {
        position: absolute;
        top: var(--boxel-sp-xs);
        left: var(--boxel-sp-xs);
        z-index: 1;
        padding: var(--boxel-sp-xxs) var(--boxel-sp-xs);
        border-radius: var(--boxel-border-radius-sm);
        font: 600 var(--boxel-font-sm);
      }

      .formatting-status {
        background: rgba(49, 132, 255, 0.9);
        color: white;
      }

      .formatting-error {
        top: calc(var(--boxel-sp-xs) + var(--boxel-sp-sm));
        background: rgba(220, 53, 69, 0.9);
        color: white;
        max-width: 60ch;
      }

      .monaco-container {
        flex: 1;
        min-height: 0;
        width: 100%;
        min-width: 100%;
        padding-top: var(--boxel-sp-xxs);
        background-color: var(--monaco-background);
        font-family: var(--boxel-monospace-font-family);
        font-size: var(--boxel-caption-font-size);
        font-weight: 500;
      }
      .monaco-container:not(.readonly) {
        filter: contrast(1.05) brightness(1.05);
      }
      .monaco-container.readonly {
        --monaco-background: var(--monaco-readonly-background);
        filter: contrast(1.1) saturate(1.1);
      }
      .monaco-container :deep(.monaco-editor) {
        --vscode-editor-background: var(--monaco-background);
        --vscode-editor-selectionBackground: var(--monaco-selection-background);
        --vscode-editor-inactiveSelectionBackground: var(
          --monaco-inactive-selection-background
        );

        --vscode-editorStickyScroll-background: var(--monaco-background);
        --vscode-editorGutter-background: var(--monaco-background);
        --vscode-editorStickyScroll-shadow: rgba(0 0 0 / 40%);
        --vscode-scrollbar-shadow: rgba(0 0 0 / 20%);
      }
      .monaco-container :deep(.monaco-editor .sticky-widget) {
        box-shadow: 0 1px 15px -2px var(--vscode-editorStickyScroll-shadow);
      }
      .monaco-container.readonly
        :deep(.monaco-editor .view-overlays .current-line-exact) {
        border-color: #454545;
      }
      .loading {
        display: flex;
        justify-content: center;
        align-items: center;
        height: 100%;
      }
    </style>
  </template>
}

function utf8ByteLength(content: string): number {
  return new TextEncoder().encode(content).length;
}

// One decimal place, so a file just over the limit never reads as the limit
// itself.
function formatSize(bytes: number): string {
  let kb = bytes / 1024;
  return kb >= 1024 ? `${(kb / 1024).toFixed(1)} MB` : `${kb.toFixed(1)} KB`;
}
