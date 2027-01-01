import type { TemplateOnlyComponent } from '@ember/component/template-only';

import { Alert } from '@cardstack/pretui/components/alert';
import { Code } from '@cardstack/pretui/components/typography';

import type { HostURLHomePage } from '@cardstack/runtime-common/realm-operations';

// Says why visitors who aren't signed in can't view a workspace's home page,
// which keeps the workspace from being mounted at a host URL.

interface Signature {
  Args: {
    homePage: HostURLHomePage;
  };
  Blocks: {
    // What the owner can do about it, when a policy can fix it.
    default: [];
  };
}

const HostURLHomePageProblem: TemplateOnlyComponent<Signature> = <template>
  <Alert
    @tone='warning'
    @title='Visitors can’t see your home page'
    data-test-home-page-not-viewable
  >
    {{#if @homePage.redirectTo}}
      It redirects to
      {{@homePage.redirectTo}}, so there is no home page to show.
    {{else}}
      {{#unless @homePage.homeCardReadable}}
        They can’t read the home card,
        {{@homePage.homeCardId}}.
      {{/unless}}
      {{#if @homePage.unloadableModules.length}}
        They can’t load this code, which needs a
        <Code>readSource</Code>
        grant:
        <ul class='modules' data-test-unloadable-modules>
          {{#each @homePage.unloadableModules as |module|}}
            <li><Code>{{module.url}}</Code></li>
          {{/each}}
        </ul>
      {{/if}}
      {{yield}}
    {{/if}}
  </Alert>

  <style scoped>
    .modules {
      margin: var(--boxel-sp-2xs) 0 0;
      padding-inline-start: var(--boxel-sp);
    }
  </style>
</template>;

export default HostURLHomePageProblem;
