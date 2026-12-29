import { registerDestructor } from '@ember/destroyable';
import { service } from '@ember/service';
import { isTesting } from '@embroider/macros';

import { restartableTask, timeout } from 'ember-concurrency';
import Modifier from 'ember-modifier';

import * as MonacoSDK from 'monaco-editor';

import config from '@cardstack/host/config/environment';
import type MonacoService from '@cardstack/host/services/monaco-service';
import { createMonacoWaiterManager } from '@cardstack/host/utils/editor/monaco-test-waiter';

interface Signature {
  Args: {
    Named: {
      content: string;
      contentChanged: (text: string) => void;
      initialCursorPosition?: MonacoSDK.Position;
      onCursorPositionChange?: (position: MonacoSDK.Position) => void;
      onSetup?: (editor: MonacoSDK.editor.IStandaloneCodeEditor) => void;
      onDispose?: () => void;
      language?: string;
      readOnly?: boolean;
      monacoSDK: typeof MonacoSDK;
      editorDisplayOptions?: MonacoEditorOptions;
    };
  };
}

const { monacoDebounceMs, monacoCursorDebounceMs } = config;

// Saves that can still be in flight at once; older ones have come back or
// been superseded.
const MAX_SENT_CONTENT = 20;

export type MonacoEditorOptions =
  MonacoSDK.editor.IStandaloneEditorConstructionOptions;

export default class Monaco extends Modifier<Signature> {
  private model: MonacoSDK.editor.ITextModel | undefined;
  private editor: MonacoSDK.editor.IStandaloneCodeEditor | undefined;
  private lastLanguage: string | undefined;
  private lastContent: string | undefined;
  private lastContentArg: string | undefined;
  private lastReadOnly: boolean | undefined;
  // Content this editor sent through contentChanged that has not come back as
  // the content arg yet. A save comes back as exactly the text that was sent,
  // so an incoming value found here is an echo of our own save and is not
  // applied: applying it would replace newer typing and move the cursor. Any
  // other incoming value is a change from somewhere else and is applied.
  private sentContent: string[] = [];
  private lastCursorPosition: MonacoSDK.Position | undefined;
  private waiterManager = createMonacoWaiterManager();
  private onDispose: (() => void) | undefined;
  private disposables: MonacoSDK.IDisposable[] = [];
  @service declare private monacoService: MonacoService;

  modify(
    element: HTMLElement,
    _positional: [],
    {
      content,
      language,
      contentChanged,
      initialCursorPosition,
      onCursorPositionChange,
      onSetup,
      onDispose,
      readOnly,
      monacoSDK,
      editorDisplayOptions,
    }: Signature['Args']['Named'],
  ) {
    if (this.editor && this.model) {
      if (language && language !== this.lastLanguage) {
        monacoSDK.editor.setModelLanguage(this.model, language);
      }
      // modify also runs when another arg changes. The content arg is then
      // the same as before, and can be older than what the user has typed.
      if (content !== this.lastContentArg) {
        let sentIndex = this.sentContent.lastIndexOf(content);
        if (sentIndex !== -1) {
          // Saves come back in the order they were sent, so the ones sent
          // before this one won't come back now.
          this.sentContent = this.sentContent.slice(sentIndex + 1);
        } else if (content !== this.model.getValue()) {
          this.lastContent = content;
          // Nothing sent before this change still comes back as a save's
          // echo. The same text coming back later is a change of its own, as
          // when an edit whose save was refused is shown again.
          this.sentContent = [];
          this.model.setValue(content);
        }
      }
      if (readOnly !== this.lastReadOnly) {
        this.editor.updateOptions({ readOnly });
        this.lastReadOnly = readOnly;
      }
    } else {
      this.setupEditor({
        element,
        content,
        language,
        readOnly,
        editorDisplayOptions,
        monacoSDK,
        contentChanged,
        onCursorPositionChange,
        onSetup,
      });
    }
    this.lastLanguage = language;
    this.lastContentArg = content;

    if (initialCursorPosition != null) {
      this.initializeCursorPosition.perform(initialCursorPosition);
    }
    this.onDispose = onDispose;
  }

  private setupEditor({
    element,
    content,
    language,
    readOnly,
    editorDisplayOptions,
    monacoSDK,
    contentChanged,
    onCursorPositionChange,
    onSetup,
  }: Omit<Signature['Args']['Named'], 'initialCursorPosition'> & {
    element: HTMLElement;
  }) {
    monacoSDK.editor.defineTheme('boxel-monaco-dark-theme', {
      base: 'vs-dark', // base themes: vs, vs-dark
      inherit: true,
      rules: [],
      colors: {
        'editor.background': readOnly ? '#606060' : '#413e4e',
      },
    });

    let editorOptions: MonacoEditorOptions = {
      readOnly,
      value: content,
      language,
      scrollBeyondLastLine: true,
      automaticLayout: true,
      minimap: {
        enabled: false,
      },
      theme: 'boxel-monaco-dark-theme',
      // Monaco skips invisible characters in comments and strings in a trusted
      // workspace, but lint flags them in comments and template literals. The
      // flags also box ambiguous characters there, so allow common typography.
      unicodeHighlight: {
        includeComments: true,
        includeStrings: true,
        allowedCharacters: Object.fromEntries(
          [...'’‘“”–—×…'].map((char) => [char, true]),
        ),
      },
      ...editorDisplayOptions,
    };

    // Code rendering is inconsistently wrapped without this, producing spurious visual diffs
    if (isTesting()) {
      editorOptions.wordWrap = 'on';
    }

    this.editor = monacoSDK.editor.create(element, editorOptions);
    this.lastReadOnly = readOnly;

    // Track editor initialization for test waiters
    if (this.waiterManager) {
      const operationId = `monaco-modifier-init-${this.editor.getId()}`;
      this.waiterManager.trackEditorInit(this.editor, operationId);
    }

    onSetup?.(this.editor);

    registerDestructor(this, () => {
      this.onDispose?.();
      let model = this.model;
      this.model = undefined;
      let editor = this.editor;
      this.editor = undefined;
      for (let d of this.disposables) {
        try {
          d.dispose();
        } catch {
          // listener disposal during teardown races with Monaco's own dispose;
          // ignore so one bad listener doesn't block the rest
        }
      }
      this.disposables.length = 0;
      if (editor) {
        this.disposeEditorAfterInitialLayout(editor, model);
      }
    });

    this.model = this.editor.getModel()!;

    this.disposables.push(
      this.model.onDidChangeContent(() =>
        this.onContentChanged.perform(contentChanged),
      ),
      this.editor.onDidChangeCursorSelection((event) => {
        if (
          this.editor &&
          event.source !== 'model' &&
          event.selection.startLineNumber === event.selection.endLineNumber &&
          event.selection.startColumn === event.selection.endColumn
        ) {
          let position = this.editor.getPosition();
          if (position) {
            onCursorPositionChange?.(position);
            this.lastCursorPosition = position;
          }
        }
      }),
    );
  }

  private onContentChanged = restartableTask(
    async (contentChanged: (text: string) => void) => {
      let content = this.model?.getValue();
      if (this.lastContent === content) {
        return;
      }
      await timeout(monacoDebounceMs);
      if (this.model) {
        this.lastContent = this.model.getValue();
        this.sentContent = [
          ...this.sentContent.slice(-(MAX_SENT_CONTENT - 1)),
          this.lastContent,
        ];
        contentChanged(this.lastContent);
      }
    },
  );

  // Initialize cursor position asynchronously
  // to avoid potential effects on other elements.
  // If this affects other elements, there is a potential double update to a value in the same computation,
  // leading to an infinite Glimmer invalidation error.
  private initializeCursorPosition = restartableTask(
    async (position?: MonacoSDK.Position) => {
      await timeout(monacoCursorDebounceMs);
      if (!position) {
        position = new MonacoSDK.Position(1, 1);
      }
      if (!this.lastCursorPosition) {
        this.monacoService.updateCursorPosition(position);
      }
    },
  );

  private disposeEditorAfterInitialLayout(
    editor: MonacoSDK.editor.IStandaloneCodeEditor,
    model: MonacoSDK.editor.ITextModel | undefined,
  ) {
    // Monaco can still be instantiating editor contributions in the same turn
    // that Glimmer tears the modifier down. Disposing on the next paint avoids
    // tearing down the instantiation service mid-bootstrap without introducing
    // an arbitrary timer. In tests, rAF may never fire between teardown and
    // the next test — dispose synchronously there so Monaco's
    // _codeEditors/_diffEditors registry releases its reference and internal
    // DOMTimers stop retaining the owner.
    let dispose = () => {
      try {
        editor.dispose();
      } catch {
        // partially-instantiated editor — best-effort cleanup
      }
      if (model && !model.isDisposed() && !model.isAttachedToEditor()) {
        model.dispose();
      }
    };
    if (isTesting()) {
      dispose();
    } else {
      // eslint-disable-next-line @cardstack/boxel/no-raf-for-state -- Monaco dispose must wait for paint to avoid bootstrap race
      requestAnimationFrame(dispose);
    }
  }
}
