import type { TemplateOnlyComponent } from '@ember/component/template-only';

import { LoadingIndicator } from '@cardstack/boxel-ui/components';

import CardRenderer from '@cardstack/host/components/card-renderer';

import type { FileDef } from '@cardstack/base/file-api';

interface Signature {
  Element: HTMLElement;
  Args: {
    // The file under the tree's cursor, once loaded. While the next one
    // loads, the previous file stays up, dimmed, so stepping through the
    // tree doesn't flash a spinner between files.
    file?: FileDef;
    fileName?: string;
    isLoading: boolean;
    hasError: boolean;
  };
}

// Shows the file under the file tree's cursor in its family's fitted format,
// so a chooser shows what a file looks like, not only its name. It's a visual
// aid beside the tree and never takes focus, so the keyboard stays in the
// tree.
const FileChooserPreview: TemplateOnlyComponent<Signature> = <template>
  <section
    class='file-chooser-preview'
    aria-label='Preview'
    data-test-file-chooser-preview
    ...attributes
  >
    {{#if @hasError}}
      <p class='message' data-test-file-chooser-preview-error>
        Couldn't load a preview of
        {{@fileName}}.
      </p>
    {{else if @file}}
      <div
        class='frame {{if @isLoading "is-loading"}}'
        data-test-file-chooser-preview-file={{@file.id}}
      >
        <CardRenderer
          @card={{@file}}
          @format='fitted'
          @displayContainer={{false}}
        />
      </div>
    {{else if @isLoading}}
      <LoadingIndicator
        class='spinner'
        data-test-file-chooser-preview-loading
      />
    {{else}}
      <p class='message' data-test-file-chooser-preview-empty>
        Select a file to preview it.
      </p>
    {{/if}}
  </section>
  <style scoped>
    .file-chooser-preview {
      display: flex;
      align-items: center;
      justify-content: center;
      overflow: hidden;
      border: var(--boxel-border);
      border-radius: var(--boxel-border-radius);
      background-color: var(--muted);
    }
    .frame {
      width: 100%;
      height: 100%;
      transition: opacity var(--boxel-transition);
    }
    .frame.is-loading {
      opacity: 0.5;
    }
    .message {
      margin: 0;
      padding: var(--boxel-sp);
      color: var(--muted-foreground);
      font: var(--boxel-font-sm);
      text-align: center;
      overflow-wrap: anywhere;
    }
    .spinner {
      --boxel-loading-indicator-size: 1.5rem;
    }
  </style>
</template>;

export default FileChooserPreview;
