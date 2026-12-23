import type { TemplateOnlyComponent } from '@ember/component/template-only';

import { Badge } from '@cardstack/pretui/components/badge';

interface WorkspaceIconCountSignature {
  Args: { count: number };
  Blocks: { default: [] };
  Element: HTMLSpanElement;
}

// A workspace's icon with the count of its automation notices on its corner.
// The count is only seen here: the workspace's own button carries the spoken
// count as a description (see `Workspace`), so this mark is hidden from
// assistive tech and never becomes part of the button's name.
export const WorkspaceIconCount: TemplateOnlyComponent<WorkspaceIconCountSignature> =
  <template>
    <span class='icon-with-count' ...attributes>
      {{yield}}
      {{#if @count}}
        <span class='count-mark' aria-hidden='true'>
          <Badge @count={{@count}} @tone='attention' class='count-badge'>
            <span class='count-anchor'></span>
          </Badge>
        </span>
      {{/if}}
    </span>
    <style scoped>
      .icon-with-count {
        position: relative;
        display: inline-flex;
      }
      .count-mark {
        position: absolute;
        inset: 0;
        pointer-events: none;
      }
      .count-badge,
      .count-anchor {
        display: block;
        inline-size: 100%;
        block-size: 100%;
      }
    </style>
  </template>;
