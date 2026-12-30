import type { TemplateOnlyComponent } from '@ember/component/template-only';

import { Alert } from '@cardstack/pretui/components/alert';

// Shown above an open legacy published workspace: a published copy looks like
// the workspace it was made from, and saving in it does something else.
const LegacyWorkspaceNotice: TemplateOnlyComponent = <template>
  <Alert
    class='legacy-workspace-notice'
    @toneLabel='Note'
    data-test-legacy-workspace-notice
  >
    Legacy published workspace: edits here are public as soon as they’re saved.
    They don’t reach the original workspace, and publishing the original again
    can replace them.
  </Alert>

  <style scoped>
    /* A strip across the top, so it has no corners. */
    .legacy-workspace-notice {
      flex: none;
      border-radius: 0;
    }
  </style>
</template>;

export default LegacyWorkspaceNotice;
