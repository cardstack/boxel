import { on } from '@ember/modifier';
import type Owner from '@ember/owner';
import { tracked } from '@glimmer/tracking';
import { Component, primitive, FieldDef } from './card-api';
import { restartableTask } from 'ember-concurrency';
import { consume } from 'ember-provide-consume-context';
import {
  type DefinitionKind,
  type ResolvedCodeRef,
  isPrefixForm,
  isUrlLike,
  trimExecutableExtension,
  CardURLContextName,
  RealmURLContextName,
  fieldSerializer,
  CodeRefSerializer,
  resolveRRIReference,
  rri,
} from '@cardstack/runtime-common';
import { not } from '@cardstack/boxel-ui/helpers';
import { BoxelInput } from '@cardstack/boxel-ui/components';
import { Button } from '@cardstack/pretui/components/button';
import { ignoredByPasswordManagers } from './components/password-managers';
import CodeIcon from '@cardstack/boxel-icons/code';
import FolderSearchIcon from '@cardstack/boxel-icons/folder-search';
import { CodeRefBrowseDialog } from './code-ref-browser';

class BaseView extends Component<typeof CodeRefField> {
  <template>
    <div data-test-ref>
      Module:
      {{@model.module}}
      Name:
      {{@model.name}}
    </div>
  </template>
}

// What a field's configuration can say about choosing its type: `kinds` are
// the kinds of type the Browse dialog offers from the realm's modules, card
// and file types unless it says otherwise, and `suggestedTypes` are types the
// dialog offers first, such as base types no realm module defines. Neither
// limits what the author can type into the field.
export interface CodeRefConfiguration {
  kinds?: DefinitionKind[];
  suggestedTypes?: ResolvedCodeRef[];
}

const DEFAULT_KINDS: DefinitionKind[] = ['card-def', 'file-def'];

class EditView extends Component<typeof CodeRefField> {
  @consume(CardURLContextName) declare cardURL: string | undefined;
  @consume(RealmURLContextName) declare realmURL: URL | undefined;
  @tracked validationState: 'initial' | 'valid' | 'invalid' = 'initial';
  // Why the entry is invalid, shown under the input.
  @tracked private errorMessage: string | undefined;
  @tracked private maybeCodeRef: string | undefined =
    CodeRefSerializer.queryableValue(this.args.model ?? undefined);
  @tracked private browsing = false;
  // Whether the dialog has opened yet: see `CodeRefBrowseDialog`.
  @tracked private browsed = false;

  <template>
    <div class='code-ref-edit'>
      <div class='code-ref-input'>
        <BoxelInput
          data-test-hasValidated={{this.setIfValid.isIdle}}
          @value={{this.maybeCodeRef}}
          @state={{this.validationState}}
          @errorMessage={{this.errorMessage}}
          @helperText={{this.helperText}}
          @placeholder='./module/ExportName'
          @onInput={{this.onInput}}
          @disabled={{not @canEdit}}
          {{ignoredByPasswordManagers}}
          data-test-code-ref-input
        />
      </div>
      {{#if @canEdit}}
        <Button
          @icon={{FolderSearchIcon}}
          @appearance='outlined'
          @size='s'
          class='browse'
          {{on 'click' this.openBrowser}}
          data-test-code-ref-browse
        >
          Browse
        </Button>
        {{#if this.browsed}}
          <CodeRefBrowseDialog
            @open={{this.browsing}}
            @onClose={{this.closeBrowser}}
            @realm={{this.realm}}
            @cardPath={{this.cardPath}}
            @kinds={{this.kinds}}
            @suggestedTypes={{this.suggestedTypes}}
            @onPick={{this.pick}}
          />
        {{/if}}
      {{/if}}
    </div>
    <style scoped>
      .code-ref-edit {
        display: flex;
        align-items: flex-start;
        gap: var(--boxel-sp-xs);
      }
      .code-ref-input {
        flex: 1 1 auto;
        min-width: 0;
      }
      /* Level with the input beside it. */
      .browse {
        --pretui-button-h: var(--boxel-form-control-height);
        flex: none;
      }
    </style>
  </template>

  constructor(owner: Owner, args: any) {
    super(owner, args);
    if (this.maybeCodeRef != null) {
      this.setIfValid.perform(this.maybeCodeRef, { checkOnly: true });
    }
  }

  private get configuration(): CodeRefConfiguration {
    return (this.args.configuration ?? {}) as CodeRefConfiguration;
  }

  private get kinds(): DefinitionKind[] {
    return this.configuration.kinds ?? DEFAULT_KINDS;
  }

  private get suggestedTypes(): ResolvedCodeRef[] {
    return this.configuration.suggestedTypes ?? [];
  }

  // The realm the dialog browses: the card's own, or else the realm of the
  // stack item showing it.
  private get realm(): string | undefined {
    return this.realmURL?.href ?? this.cardURL;
  }

  // The help says how to write an entry, until an error says what is wrong
  // with this one.
  private get helperText() {
    return this.validationState === 'invalid'
      ? undefined
      : 'The module, then the name it exports the type under.';
  }

  private openBrowser = () => {
    this.browsing = true;
    this.browsed = true;
  };

  private closeBrowser = () => {
    this.browsing = false;
  };

  // The card's path in its realm, without the extension, which the dialog
  // names a picked module relative to. A card in a realm registered under a
  // prefix has an id in prefix form, `@scope/name/<path>`.
  private get cardPath(): string | undefined {
    let card = this.cardURL;
    if (!card) {
      return undefined;
    }
    let realm = this.realmURL?.href;
    let path =
      realm && card.startsWith(realm)
        ? card.slice(realm.length)
        : isPrefixForm(card)
          ? card.split('/').slice(2).join('/')
          : undefined;
    return path === undefined ? undefined : trimExecutableExtension(path);
  }

  private pick = (entry: string) => {
    this.browsing = false;
    this.onInput(entry);
  };

  private onInput = (inputVal: string) => {
    this.maybeCodeRef = inputVal;
    this.setIfValid.perform(this.maybeCodeRef);
  };

  private invalid(message: string) {
    this.validationState = 'invalid';
    this.errorMessage = message;
  }

  private setIfValid = restartableTask(
    async (maybeCodeRef: string, opts?: { checkOnly?: true }) => {
      this.validationState = 'initial';
      this.errorMessage = undefined;
      if (maybeCodeRef.length === 0) {
        if (!opts?.checkOnly) {
          this.args.set(undefined);
        }
        return;
      }

      let parts = maybeCodeRef.split('/');
      let name = parts.pop()!;
      let typedModule = parts.join('/');
      if (parts.length === 0 || !name || !typedModule) {
        this.invalid(
          'Enter the module, a slash, then the export name, like ./post/Post.',
        );
        return;
      }

      let module = typedModule;
      // The card's id is canonical RRI (prefix form for a mapped realm), so a
      // relative module resolves against it in RRI space and is stored that way.
      if (isUrlLike(module) && this.cardURL) {
        module = resolveRRIReference(module, rri(this.cardURL));
      }
      let exports: Record<string, any>;
      try {
        // Through the loader, not a bare `import()`: the specifier is a realm
        // module, which only the loader can resolve. A bare dynamic import is
        // rewritten to the loader when the realm transpiles this file, but when
        // this module is compiled into the host bundle the bundler owns that
        // call instead and the specifier reaches the platform unresolved.
        // @ts-expect-error TS1470: tsc checks base as CommonJS, which has no `import.meta`
        let loader = import.meta.loader;
        exports = await loader.import<Record<string, any>>(module);
      } catch (err) {
        this.invalid(`Can't load the module ${typedModule}.`);
        return;
      }
      // The loader's module throws, rather than answering undefined, for a
      // name it doesn't export.
      let code: unknown;
      try {
        code = exports[name];
      } catch {
        code = undefined;
      }
      if (!code) {
        this.invalid(`${typedModule} has no export named ${name}.`);
        return;
      }
      this.validationState = 'valid';
      if (!opts?.checkOnly) {
        this.args.set({ module, name });
      }
    },
  );
}

export default class CodeRefField extends FieldDef {
  static displayName = 'CodeRef';
  static icon = CodeIcon;
  static [primitive]: ResolvedCodeRef;
  static [fieldSerializer] = 'code-ref';
  static embedded = class Embedded extends BaseView {};
  static edit = EditView;

  // CS-10786: emit the code reference as an inline code span — `module/name`
  // is the canonical serialization. Wrapping in backticks avoids having to
  // escape any module-path characters.
  static markdown = class Markdown extends Component<typeof CodeRefField> {
    get text() {
      let model = this.args.model;
      if (!model?.module || !model?.name) {
        return '';
      }
      // Combine module + name into the same string the edit input shows,
      // then wrap in a fence of sufficient width to contain any backticks
      // in the module path.
      let raw = `${model.module}/${model.name}`;
      let longestRun = 0;
      let match = raw.match(/`+/g);
      if (match) {
        for (let run of match) {
          if (run.length > longestRun) longestRun = run.length;
        }
      }
      let fence = '`'.repeat(Math.max(1, longestRun + 1));
      // Pad with spaces when the content starts/ends with a backtick so the
      // inline-code-span parser doesn't consume the delimiter.
      let needsPad =
        raw.startsWith('`') || raw.endsWith('`') || /^\s|\s$/.test(raw);
      return needsPad ? `${fence} ${raw} ${fence}` : `${fence}${raw}${fence}`;
    }
    <template>{{this.text}}</template>
  };
}

export class AbsoluteCodeRefField extends CodeRefField {
  static [fieldSerializer] = 'absolute-code-ref';
}
