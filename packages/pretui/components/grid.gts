// Pretui — Grid: a card grid whose tiles take a fitted format's size.
import Component from '@glimmer/component';
import type { TemplateOnlyComponent } from '@ember/component/template-only';
import type { ComponentLike } from '@glint/template';
import { FITTED_FORMATS, type FittedFormatId } from '@cardstack/runtime-common';
import { keepStyle, type KeptProperty } from '../internal/keep-style';

export type { FittedFormatId };

const FORMAT_SIZES = new Map<string, { width: number; height: number }>(
  FITTED_FORMATS.flatMap((group) => [...group.specs]).map((spec) => [
    spec.id,
    spec,
  ]),
);

export interface GridCellSignature {
  Blocks: { default: [] };
  Element: HTMLDivElement;
}

export interface GridSignature<T = unknown> {
  Args: {
    /** the tiles to lay out — yielded back in the caller's own row type */
    items: T[];
    /** fitted format id — sets column width and row height */
    size?: FittedFormatId;
    /** 'grid' (default) auto-fills columns; 'list' stacks one column */
    viewFormat?: 'list' | 'grid';
    /** stretch each item to full row width (height still from @size) */
    fullWidthItem?: boolean;
  };
  Blocks: {
    default: [item: T, Cell: ComponentLike<GridCellSignature>];
  };
  Element: HTMLDivElement;
}

const GridCell: TemplateOnlyComponent<GridCellSignature> = <template>
  <div class='pretui-grid-cell' data-test-pretui-grid-cell ...attributes>
    {{yield}}
  </div>
  <style scoped>
    @layer PretComponent {
      .pretui-grid-cell {
        inline-size: var(--_cell-width);
        max-inline-size: 100%;
        block-size: var(--_tile-height);
      }
    }
  </style>
</template>;

export class Grid<T = unknown> extends Component<GridSignature<T>> {
  // Without a size each property is `initial`, which makes the rules that read
  // it fall back to one column of content-sized cells, and keeps a grid nested
  // in a cell from inheriting the outer grid's size.
  get keptStyle(): KeptProperty[] {
    let { size, fullWidthItem } = this.args;
    let format = size === undefined ? undefined : FORMAT_SIZES.get(size);
    if (size !== undefined && !format) {
      console.error(
        `Grid: "${size}" is not a fitted format. Use one of ${[...FORMAT_SIZES.keys()].join(', ')}`,
      );
    }
    let width = format ? `${format.width}px` : 'initial';
    return [
      { property: '--_tile-width', value: width, strength: 'arg' },
      {
        property: '--_tile-height',
        value: format ? `${format.height}px` : 'initial',
        strength: 'arg',
      },
      {
        property: '--_cell-width',
        value: format && fullWidthItem ? '100%' : width,
        strength: 'arg',
      },
    ];
  }

  <template>
    <div
      class='pretui-grid'
      data-view={{if @viewFormat @viewFormat 'grid'}}
      {{keepStyle this.keptStyle}}
      data-test-pretui-grid
      ...attributes
    >
      {{#each @items as |item|}}
        {{yield item GridCell}}
      {{/each}}
    </div>
    <style scoped>
      @layer PretComponent {
        .pretui-grid {
          display: grid;
          /* a column narrows with a container slimmer than the format */
          grid-template-columns: repeat(
            auto-fill,
            minmax(min(100%, var(--_tile-width)), var(--_tile-width))
          );
          gap: var(--pretui-grid-gap, var(--boxel-sp-sm));
          inline-size: 100%;
        }
        .pretui-grid[data-view='list'] {
          grid-template-columns: minmax(0, 1fr);
        }
      }
    </style>
  </template>
}
