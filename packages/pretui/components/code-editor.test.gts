// CodeEditor unit tests. CodeMirror reaches the component through
// `globalThis.__loadCodeMirror`; these tests install a small stand-in that
// keeps the document in a <textarea>, so they exercise the component's own
// contract (loading, the fallback, reporting edits, outside values, read-only
// and rebuilding on a configuration change) without the host's CodeMirror.
// The host suite covers the real editor.
import { module, test } from 'qunit';
import { tracked } from '@glimmer/tracking';
import { fillIn, render, settled, waitFor } from '@ember/test-helpers';
import { setupCardTest } from '@cardstack/host/tests/helpers';
import { CodeEditor } from './code-editor';

interface StubOptions {
  doc: string;
  language?: string;
  readOnly?: boolean;
  lineNumbers?: boolean;
  controlId?: string;
  label?: string;
  labelledBy?: string;
  describedBy?: string;
  dark?: boolean;
  theme?: Record<string, Record<string, string>>;
  onDocChange?: (text: string) => void;
}

let created: StubOptions[] = [];

class StubView {
  dom: HTMLTextAreaElement;
  private options: StubOptions;
  constructor({ state, parent }: { state: StubOptions; parent: Element }) {
    this.options = state;
    this.dom = document.createElement('textarea');
    this.dom.setAttribute('data-test-stub-editor', '');
    this.dom.value = state.doc;
    this.dom.readOnly = Boolean(state.readOnly);
    if (state.controlId) {
      this.dom.id = state.controlId;
    }
    if (state.label) {
      this.dom.setAttribute('aria-label', state.label);
    }
    this.dom.addEventListener('input', () =>
      this.options.onDocChange?.(this.dom.value),
    );
    parent.append(this.dom);
  }
  get state() {
    let text = this.dom.value;
    return { doc: { toString: () => text, length: text.length } };
  }
  dispatch(spec: { changes: { insert: string } }) {
    this.dom.value = spec.changes.insert;
    this.options.onDocChange?.(this.dom.value);
  }
  destroy() {
    this.dom.remove();
  }
}

const stub = {
  EditorView: StubView,
  Transaction: { addToHistory: { of: (value: boolean) => ({ value }) } },
  createCodeEditorState(options: StubOptions) {
    created.push(options);
    return options;
  },
};

type Loader = { __loadCodeMirror?: () => Promise<unknown> };

function installLoader(loader: (() => Promise<unknown>) | undefined) {
  let global = globalThis as Loader;
  let previous = global.__loadCodeMirror;
  if (loader) {
    global.__loadCodeMirror = loader;
  } else {
    delete global.__loadCodeMirror;
  }
  return () => {
    if (previous) {
      global.__loadCodeMirror = previous;
    } else {
      delete global.__loadCodeMirror;
    }
  };
}

const SOURCE = "const answer = 42;\nconsole.log('answer', answer);";

// Runs `body` with console.warn captured, and returns each call's arguments.
async function capturingWarnings(body: () => Promise<void>): Promise<unknown[][]> {
  let warned: unknown[][] = [];
  let originalWarn = console.warn;
  console.warn = (...args: unknown[]) => warned.push(args);
  try {
    await body();
  } finally {
    console.warn = originalWarn;
  }
  return warned;
}

module('Pretui | components/code-editor', function (hooks) {
  setupCardTest(hooks);

  let restore: () => void;
  hooks.beforeEach(function () {
    created = [];
    restore = installLoader(async () => stub);
  });
  hooks.afterEach(function () {
    restore();
  });

  test('without a loader it shows the code read-only through CodeBlock', async function (assert) {
    restore();
    restore = installLoader(undefined);
    await render(
      <template>
        <CodeEditor @value={{SOURCE}} @language='javascript' />
      </template>,
    );
    assert
      .dom('[data-test-pretui-code-editor]')
      .hasAttribute('data-loaded', 'false')
      .hasAttribute('data-language', 'javascript');
    assert.dom('[data-test-pretui-code-editor] [data-test-pretui-code]').exists('CodeBlock renders');
    assert
      .dom('[data-test-pretui-code-editor] [data-test-pretui-code]')
      .includesText('const answer = 42;', 'the code is never blank');
  });

  test('the fallback is named and described like the editor', async function (assert) {
    restore();
    restore = installLoader(undefined);
    await render(
      <template>
        <span id='script-label'>Script</span>
        <span id='script-hint'>Runs on each trigger</span>
        <CodeEditor
          @value={{SOURCE}}
          @language='javascript'
          @labelledBy='script-label'
          @describedBy='script-hint'
        />
      </template>,
    );
    assert
      .dom('[data-test-pretui-code-editor] [data-test-pretui-code-body]')
      .hasAttribute('aria-labelledby', 'script-label')
      .hasAttribute('aria-describedby', 'script-hint')
      .doesNotHaveAttribute('aria-label', 'the label element names it');
  });

  test('a prerender keeps the read-only fallback', async function (assert) {
    let global = globalThis as { __boxelRenderContext?: unknown };
    global.__boxelRenderContext = {};
    try {
      await render(<template><CodeEditor @value={{SOURCE}} /></template>);
      await settled();
      assert.dom('[data-test-pretui-code-editor]').hasAttribute('data-loaded', 'false');
      assert.dom('[data-test-stub-editor]').doesNotExist();
      assert.dom('[data-test-pretui-code-editor] [data-test-pretui-code]').includesText('answer');
    } finally {
      delete global.__boxelRenderContext;
    }
  });

  // A host tab renders cards for its own index in an element it names, while
  // the editor a person has open elsewhere in the tab stays live.
  test('while the tab renders for its own index, only the editor inside that render keeps the fallback', async function (assert) {
    let global = globalThis as {
      __boxelRenderContext?: unknown;
      __boxelRenderContextScope?: unknown;
    };
    global.__boxelRenderContext = true;
    global.__boxelRenderContextScope = 'index-render';
    try {
      await render(
        <template>
          <div data-test-live><CodeEditor @value={{SOURCE}} /></div>
          <div id='index-render' data-test-indexed>
            <CodeEditor @value={{SOURCE}} />
          </div>
        </template>,
      );
      await settled();
      assert
        .dom('[data-test-live] [data-test-pretui-code-editor]')
        .hasAttribute('data-loaded', 'true', 'the editor outside the index render loads');
      assert.dom('[data-test-live] [data-test-stub-editor]').exists();
      assert
        .dom('[data-test-indexed] [data-test-pretui-code-editor]')
        .hasAttribute('data-loaded', 'false', 'the index render captures the fallback');
      assert.dom('[data-test-indexed] [data-test-stub-editor]').doesNotExist();
    } finally {
      delete global.__boxelRenderContext;
      delete global.__boxelRenderContextScope;
    }
  });

  test('a loader without a code editor keeps the fallback, and says so', async function (assert) {
    restore();
    restore = installLoader(async () => ({ EditorView: StubView }));
    let warned = await capturingWarnings(async () => {
      await render(<template><CodeEditor @value={{SOURCE}} /></template>);
      await settled();
    });
    assert.dom('[data-test-pretui-code-editor]').hasAttribute('data-loaded', 'false');
    assert.dom('[data-test-stub-editor]').doesNotExist();
    assert.true(
      warned.some((args) => String(args[0]).includes('returned no editor')),
      'the fallback is reported',
    );
  });

  test('a loader that fails keeps the fallback, and says why', async function (assert) {
    restore();
    let failure = new Error('chunk failed to load');
    restore = installLoader(() => Promise.reject(failure));
    let warned = await capturingWarnings(async () => {
      await render(<template><CodeEditor @value={{SOURCE}} /></template>);
      await settled();
    });
    assert.dom('[data-test-pretui-code-editor]').hasAttribute('data-loaded', 'false');
    assert.dom('[data-test-pretui-code-editor] [data-test-pretui-code]').includesText('answer');
    assert.true(
      warned.some(
        (args) => String(args[0]).includes('failed to load') && args[1] === failure,
      ),
      'the load failure is reported with its error',
    );
  });

  test('settling waits for a slow CodeMirror load', async function (assert) {
    restore();
    restore = installLoader(
      () => new Promise((resolve) => setTimeout(() => resolve(stub), 100)),
    );
    await render(<template><CodeEditor @value={{SOURCE}} /></template>);
    assert
      .dom('[data-test-pretui-code-editor]')
      .hasAttribute('data-loaded', 'true', 'render settles once CodeMirror has loaded');
    assert.dom('[data-test-stub-editor]').exists('the editor is mounted');
  });

  test('it mounts the editor with its configuration and reports edits', async function (assert) {
    let reported: string[] = [];
    let onInput = (value: string) => reported.push(value);
    await render(
      <template>
        <CodeEditor
          @value={{SOURCE}}
          @language='typescript'
          @lineNumbers={{false}}
          @controlId='script-source'
          @label='Script'
          @onInput={{onInput}}
        />
      </template>,
    );
    await waitFor('[data-test-stub-editor]');
    assert.dom('[data-test-pretui-code-editor]').hasAttribute('data-loaded', 'true');
    assert.deepEqual(
      {
        doc: created[0].doc,
        language: created[0].language,
        readOnly: created[0].readOnly,
        lineNumbers: created[0].lineNumbers,
        controlId: created[0].controlId,
        label: created[0].label,
      },
      {
        doc: SOURCE,
        language: 'typescript',
        readOnly: false,
        lineNumbers: false,
        controlId: 'script-source',
        label: 'Script',
      },
    );
    assert.dom('#script-source').exists('the control id lands on the editor');

    await fillIn('[data-test-stub-editor]', 'let x = 1;');
    assert.deepEqual(reported, ['let x = 1;']);
  });

  test('an unknown language is plain', async function (assert) {
    await render(
      <template><CodeEditor @value='x' @language='cobol' /></template>,
    );
    await waitFor('[data-test-stub-editor]');
    assert.dom('[data-test-pretui-code-editor]').hasAttribute('data-language', 'plain');
    assert.strictEqual(created[0].language, 'plain');
  });

  test('a file extension names its language, and a card definition reads as its script', async function (assert) {
    await render(
      <template>
        <CodeEditor @value='x' @language='gts' />
        <CodeEditor @value='x' @language='gjs' />
        <CodeEditor @value='x' @language='constructor' />
      </template>,
    );
    await waitFor('[data-test-stub-editor]');
    assert.deepEqual(
      created.map((c) => c.language),
      ['typescript', 'javascript', 'plain'],
      'a name that is only on a prototype is not an alias',
    );
  });

  test('a new value from outside replaces the document, and an echo of typing does not', async function (assert) {
    class State {
      @tracked value = 'one';
    }
    let state = new State();
    let builds = () => created.length;
    let onInput = (value: string) => (state.value = value);
    await render(
      <template>
        <CodeEditor @value={{state.value}} @onInput={{onInput}} />
      </template>,
    );
    await waitFor('[data-test-stub-editor]');

    // The user types; the caller passes the text straight back.
    await fillIn('[data-test-stub-editor]', 'one, two');
    await settled();
    assert.dom('[data-test-stub-editor]').hasValue('one, two');
    assert.strictEqual(builds(), 1, 'an echo neither rebuilds nor resets');

    // Another source changes the value.
    state.value = 'three';
    await settled();
    assert.dom('[data-test-stub-editor]').hasValue('three');
    assert.strictEqual(builds(), 1, 'the same view takes the new document');
  });

  test('read-only reaches the editor, and changing it rebuilds with the current text', async function (assert) {
    class State {
      @tracked readOnly = true;
    }
    let state = new State();
    await render(
      <template>
        <CodeEditor @value='draft' @readOnly={{state.readOnly}} />
      </template>,
    );
    await waitFor('[data-test-stub-editor]');
    assert.dom('[data-test-pretui-code-editor]').hasAttribute('data-read-only', 'true');
    assert.dom('[data-test-stub-editor]').hasAttribute('readonly');

    state.readOnly = false;
    await settled();
    assert.strictEqual(created.length, 2, 'the view is rebuilt');
    assert.false(created[1].readOnly);
    assert.dom('[data-test-stub-editor]').hasValue('draft');
    assert.dom('[data-test-stub-editor]').doesNotHaveAttribute('readonly');
  });

  test('a new value that arrives with a rebuild is the rebuilt editor\'s text', async function (assert) {
    class State {
      @tracked value = 'one';
      @tracked language = 'javascript';
    }
    let state = new State();
    let reported: string[] = [];
    let onInput = (value: string) => {
      reported.push(value);
      state.value = value;
    };
    await render(
      <template>
        <CodeEditor
          @value={{state.value}}
          @language={{state.language}}
          @onInput={{onInput}}
        />
      </template>,
    );
    await waitFor('[data-test-stub-editor]');
    await fillIn('[data-test-stub-editor]', 'one, typed');
    await settled();

    state.value = 'two';
    state.language = 'json';
    await settled();
    assert.strictEqual(created.length, 2, 'the view is rebuilt');
    assert.strictEqual(created[1].doc, 'two', 'it starts from the new value');
    assert.dom('[data-test-stub-editor]').hasValue('two');
    assert.deepEqual(reported, ['one, typed'], 'only the typing is reported');
  });

  test('the naming and description ids reach the editor', async function (assert) {
    await render(
      <template>
        <CodeEditor @value='x' @labelledBy='lbl' @describedBy='msg' />
      </template>,
    );
    await waitFor('[data-test-stub-editor]');
    assert.strictEqual(created[0].labelledBy, 'lbl');
    assert.strictEqual(created[0].describedBy, 'msg');
  });

  test('the height floor and ceiling are line counts on the root', async function (assert) {
    await render(
      <template>
        <CodeEditor @value='x' @minLines={{5}} @maxLines={{12}} />
      </template>,
    );
    let root = document.querySelector('[data-test-pretui-code-editor]') as HTMLElement;
    assert.strictEqual(
      root.style.getPropertyValue('--pretui-code-editor-min'),
      '5',
    );
    assert.strictEqual(
      root.style.getPropertyValue('--pretui-code-editor-max'),
      '12',
    );
  });
  test('dark reaches the editor with a dark theme, and changing it rebuilds', async function (assert) {
    class State {
      @tracked dark = true;
    }
    let state = new State();
    await render(
      <template>
        <CodeEditor @value='draft' @dark={{state.dark}} />
      </template>,
    );
    await waitFor('[data-test-stub-editor]');
    assert.dom('[data-test-pretui-code-editor]').hasAttribute('data-dark', 'true');
    assert.true(created[0].dark, 'the editor is told its theme is dark');
    let darkTheme = created[0].theme!;
    assert.strictEqual(
      darkTheme['.cm-content'].caretColor,
      'var(--pretui-code-editor-cursor)',
      "the theme reads code mode's colours from the frame",
    );

    state.dark = false;
    await settled();
    assert.strictEqual(created.length, 2, 'the view is rebuilt');
    assert.false(created[1].dark);
    assert.notStrictEqual(created[1].theme, darkTheme, 'with the light theme');
    assert.dom('[data-test-pretui-code-editor]').hasAttribute('data-dark', 'false');
    assert.dom('[data-test-stub-editor]').hasValue('draft');
  });

  test('each of light, dark, read-only and dark read-only has its own theme', async function (assert) {
    await render(
      <template>
        <CodeEditor @value='a' />
        <CodeEditor @value='b' @readOnly={{true}} />
        <CodeEditor @value='c' @dark={{true}} />
        <CodeEditor @value='d' @dark={{true}} @readOnly={{true}} />
      </template>,
    );
    await waitFor('[data-test-stub-editor]');
    let themes = new Set(created.map((options) => options.theme));
    assert.strictEqual(created.length, 4);
    assert.strictEqual(themes.size, 4, 'four distinct themes');
    let readOnly = created.find((o) => o.readOnly && !o.dark)!.theme!;
    assert.strictEqual(
      readOnly['.cm-activeLine, .cm-activeLineGutter'].backgroundColor,
      'transparent',
      'read-only marks no current line',
    );
  });

  test('without a loader, dark keeps its colours on the fallback', async function (assert) {
    restore();
    restore = installLoader(undefined);
    await render(
      <template><CodeEditor @value='x' @dark={{true}} /></template>,
    );
    assert.dom('[data-test-pretui-code-editor] [data-test-pretui-code]').exists();
    assert.dom('[data-test-pretui-code-editor]').hasAttribute('data-dark', 'true');
  });
});
