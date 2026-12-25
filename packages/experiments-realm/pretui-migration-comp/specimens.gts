import type { TemplateOnlyComponent } from '@ember/component/template-only';
import { on } from '@ember/modifier';
import { eq } from '@cardstack/pretui/helpers';
import GlimmerComponent from '@glimmer/component';
import { tracked } from '@glimmer/tracking';

import type { Format } from '@cardstack/base/card-api';
import { Button } from '@cardstack/pretui/components/button';

interface SectionSignature {
  Args: { sectionId: string; title: string; note?: string };
  Blocks: { default: [] };
  Element: HTMLElement;
}

export const CompSection: TemplateOnlyComponent<SectionSignature> = <template>
  <section
    class='comp-section'
    tabindex='-1'
    aria-label={{@title}}
    data-comp-section={{@sectionId}}
    ...attributes
  >
    <header class='section-header'>
      <h2>{{@title}}</h2>
      {{#if @note}}<p>{{@note}}</p>{{/if}}
    </header>
    {{yield}}
  </section>
  <style scoped>
    .comp-section {
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      scroll-margin-top: var(--boxel-sp);
    }
    .section-header {
      padding-block-end: var(--boxel-sp-sm);
    }
    p {
      max-width: 70ch;
      color: var(--muted-foreground);
    }
  </style>
</template>;

interface FieldSpecimenSignature {
  Args: {
    label: string;
    fieldName: string;
    formats: Format[];
    // Stack the formats at full width, for a field too wide for a column.
    wide?: boolean;
    // Draw the edit form only when asked, for a field with dozens of editors.
    editOnDemand?: boolean;
  };
  Blocks: { default: [format: Format] };
  Element: HTMLElement;
}

export class FieldSpecimen extends GlimmerComponent<FieldSpecimenSignature> {
  @tracked private editShown = false;

  private isHeld = (format: Format) =>
    format === 'edit' && Boolean(this.args.editOnDemand) && !this.editShown;

  private showEdit = () => {
    this.editShown = true;
  };

  <template>
    <article class='specimen' data-comp-field={{@fieldName}} ...attributes>
      <h3>{{@label}}</h3>
      <div class='formats' data-wide={{if @wide 'true'}}>
        {{#each @formats as |format|}}
          <div
            class='format'
            role='group'
            aria-label='{{@label}}, {{format}}'
            data-comp-format={{format}}
          >
            <span class='format-name'>{{format}}</span>
            <div class='render' data-fitted={{if (eq format 'fitted') 'true'}}>
              {{#if (this.isHeld format)}}
                <Button
                  @tone='neutral'
                  @appearance='outlined'
                  @size='s'
                  {{on 'click' this.showEdit}}
                >Show edit form</Button>
              {{else}}
                {{yield format}}
              {{/if}}
            </div>
          </div>
        {{/each}}
      </div>
    </article>
    <style scoped>
      .specimen {
        --_comp-label-w: 9rem;
        --_comp-fitted-w: 10rem;
        --_comp-fitted-h: 4rem;
        display: grid;
        grid-template-columns: var(--_comp-label-w) minmax(0, 1fr);
        gap: var(--boxel-sp-xs) var(--boxel-sp-lg);
        padding-block: var(--boxel-sp);
        border-block-start: 1px solid var(--border);
      }
      h3 {
        font-size: var(--boxel-font-size-sm);
        line-height: var(--boxel-line-height-sm);
        font-weight: 600;
      }
      .formats {
        display: grid;
        grid-template-columns: repeat(3, minmax(0, 1fr));
        gap: var(--boxel-sp) var(--boxel-sp-lg);
        align-items: start;
      }
      .formats[data-wide] {
        grid-template-columns: minmax(0, 1fr);
      }
      .format {
        display: grid;
        grid-template-columns: minmax(0, 1fr);
        gap: var(--boxel-sp-3xs);
      }
      .format-name {
        color: var(--muted-foreground);
        font-size: var(--boxel-font-size-xs);
        line-height: var(--boxel-line-height-xs);
      }
      .render {
        min-height: 1.5rem;
        overflow-wrap: break-word;
      }
      .render[data-fitted] {
        width: var(--_comp-fitted-w);
        height: var(--_comp-fitted-h);
      }
      @container comp (width < 72rem) {
        .specimen {
          grid-template-columns: minmax(0, 1fr);
        }
        .formats {
          grid-template-columns: repeat(2, minmax(0, 1fr));
        }
      }
      @container comp (width < 44rem) {
        .formats {
          grid-template-columns: minmax(0, 1fr);
        }
      }
    </style>
  </template>
}

interface ComponentSpecimenSignature {
  Args: { label: string; from?: string; to: string };
  Blocks: { before: []; after: [] };
  Element: HTMLElement;
}

export const ComponentSpecimen: TemplateOnlyComponent<ComponentSpecimenSignature> =
  <template>
    <article class='specimen' data-comp-component={{@label}} ...attributes>
      <h3>{{@label}}</h3>
      {{#if (has-block 'before')}}
        <div class='side'>
          <span class='source'>boxel-ui {{@from}}</span>
          <div class='states'>{{yield to='before'}}</div>
        </div>
      {{/if}}
      <div class='side' data-only={{unless (has-block 'before') 'true'}}>
        <span class='source'>{{@to}}</span>
        <div class='states'>{{yield to='after'}}</div>
      </div>
    </article>
    <style scoped>
      .specimen {
        --_comp-label-w: 9rem;
        display: grid;
        grid-template-columns: var(--_comp-label-w) repeat(2, minmax(0, 1fr));
        gap: var(--boxel-sp) var(--boxel-sp-lg);
        padding-block: var(--boxel-sp);
        border-block-start: 1px solid var(--border);
      }
      h3 {
        font-size: var(--boxel-font-size-sm);
        line-height: var(--boxel-line-height-sm);
        font-weight: 600;
      }
      .side {
        display: grid;
        grid-template-columns: minmax(0, 1fr);
        align-content: start;
        gap: var(--boxel-sp-xs);
      }
      .side[data-only] {
        grid-column: 2 / -1;
      }
      .source {
        color: var(--muted-foreground);
        font-size: var(--boxel-font-size-xs);
        line-height: var(--boxel-line-height-xs);
      }
      .states {
        display: grid;
        grid-template-columns: minmax(0, 1fr);
        justify-items: start;
        gap: var(--boxel-sp-sm);
      }
      @container comp (width < 44rem) {
        .specimen {
          grid-template-columns: minmax(0, 1fr);
        }
        .side[data-only] {
          grid-column: auto;
        }
      }
    </style>
  </template>;
