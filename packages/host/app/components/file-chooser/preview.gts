import type { TemplateOnlyComponent } from '@ember/component/template-only';

import { on } from '@ember/modifier';

import { Button } from '@cardstack/pretui/components/button';
import { Spinner } from '@cardstack/pretui/components/spinner';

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
    onRetry: (event: Event) => void;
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
    {{! Always present and filled only on failure: screen readers often
        skip a live region that arrives with its text already in it. }}
    <p
      class='boxel-sr-only'
      role='status'
      data-test-file-chooser-preview-status
    >{{#if @hasError}}Couldn't load a preview of {{@fileName}}.{{/if}}</p>
    {{#if @hasError}}
      <div class='failed'>
        <p
          class='message'
          aria-hidden='true'
          data-test-file-chooser-preview-error
        >
          Couldn't load a preview of
          {{@fileName}}.
        </p>
        <Button
          @variant='secondary'
          @size='s'
          {{on 'click' @onRetry}}
          data-test-file-chooser-preview-retry
        >Try again</Button>
      </div>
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
      <Spinner
        class='spinner'
        @size={{24}}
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
    /* A fitted image fills its cell edge to edge, cropping what doesn't fit.
       Here the picture is how someone tells similar photos apart, so it shows
       whole. The fitted format offers no argument for this, and the stage's
       thumbnail and the image renderer are both inside it. */
    .frame :deep(.generated-thumbnail),
    .frame :deep(.image-preview[data-image-fit='cover']) {
      object-fit: contain;
    }
    .failed {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: var(--boxel-sp-xs);
      padding: var(--boxel-sp);
    }
    .failed .message {
      padding: 0;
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
      color: var(--muted-foreground);
    }
  </style>
</template>;

export default FileChooserPreview;
