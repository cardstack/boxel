import { beforeEach, describe, it } from 'node:test';
import { generateRuleTests } from 'ember-template-lint';
import plugin from '../plugin.mjs';

const UNSCOPED_MESSAGE =
  'A `<style>` element must not render a `{{…}}` value: CSS built at runtime applies to the whole page, host app included. To theme a card, link a Theme card through `cardInfo.theme`. Component code that applies theme CSS itself passes it through `themeScopedCss`, which scopes it to one container.';

const SCOPED_MESSAGE =
  "A `{{…}}` value inside `<style scoped>` is dropped: scoped CSS is compiled at build time. Set the value as a CSS custom property in an element's `style` attribute instead.";

const SCOPED_BLOCK_MESSAGE =
  'A `{{#…}}` block inside `<style scoped>` is dropped with the CSS in it: scoped CSS is compiled at build time. Write the CSS outside the block and switch it with a class or `data-*` attribute selector instead.';

generateRuleTests({
  name: 'no-dynamic-style-content',
  config: true,
  plugins: [plugin],
  groupMethodBefore: beforeEach,
  groupingMethod: describe,
  testMethod: it,
  focusMethod: it.only,

  good: [
    {
      name: 'a static scoped style',
      template: '<style scoped>.card { color: red; }</style>',
    },
    {
      name: 'a static print style',
      template: `{{! template-lint-disable require-scoped-style }}
<style>
  @media print {
    .app-chrome { display: none; }
  }
</style>`,
    },
    {
      name: 'theme CSS through themeScopedCss',
      template: `<style data-boxel-theme-style>
  {{themeScopedCss this.themeScopeId this.themeCss}}
</style>`,
    },
    {
      name: 'theme font imports',
      template: `<style>
  {{#each this.themeImports as |url|}}
    @import url('{{sanitizeHtml url}}');
  {{/each}}
</style>`,
    },
    {
      name: 'an @import URL in double quotes',
      template: '<style>@import url("{{this.fontUrl}}");</style>',
    },
    {
      name: 'an unquoted @import URL',
      template: '<style>@import url({{this.fontUrl}});</style>',
    },
    {
      name: 'static CSS inside a block',
      template:
        '<style>{{#if this.dark}}.card { color: white; }{{else}}.card { color: black; }{{/if}}</style>',
    },
    {
      name: 'theme styles in a .gts file',
      meta: { filePath: 'theme-frame.gts' },
      template: `<template>
  <div data-boxel-theme-scope={{this.themeScopeId}}>
    {{#if this.themeImports.length}}
      {{! template-lint-disable require-scoped-style }}
      <style>
        {{#each this.themeImports as |url|}}
          @import url('{{sanitizeHtml url}}');
        {{/each}}
      </style>
      {{! template-lint-enable require-scoped-style }}
    {{/if}}
    {{#if this.themeCss}}
      {{! template-lint-disable require-scoped-style }}
      <style data-boxel-theme-style>
        {{themeScopedCss this.themeScopeId this.themeCss}}
      </style>
      {{! template-lint-enable require-scoped-style }}
    {{/if}}
  </div>
</template>`,
    },
  ],

  bad: [
    {
      name: 'a theme stylesheet copied into a plain style',
      template: `{{! template-lint-disable require-scoped-style }}
<style>
  {{this.themeStyle}}
</style>`,
      result: {
        message: UNSCOPED_MESSAGE,
        line: 3,
        column: 2,
        source: '{{this.themeStyle}}',
      },
    },
    {
      name: 'a value in a plain style declaration',
      template: '<style>.card { color: {{@model.color}}; }</style>',
      result: {
        message: UNSCOPED_MESSAGE,
        line: 1,
        column: 22,
        source: '{{@model.color}}',
      },
    },
    {
      name: 'a triple-curly value in a plain style',
      template: '<style>{{{this.css}}}</style>',
      result: {
        message: UNSCOPED_MESSAGE,
        line: 1,
        column: 7,
        source: '{{{this.css}}}',
      },
    },
    {
      name: 'a value inside a block in a plain style',
      template:
        '<style>{{#each this.rules as |rule|}}{{rule}}{{/each}}</style>',
      result: {
        message: UNSCOPED_MESSAGE,
        line: 1,
        column: 37,
        source: '{{rule}}',
      },
    },
    {
      name: 'a value in a scoped style declaration',
      template: '<style scoped>.card { color: {{@model.color}}; }</style>',
      result: {
        message: SCOPED_MESSAGE,
        line: 1,
        column: 29,
        source: '{{@model.color}}',
      },
    },
    {
      name: 'themeScopedCss in a scoped style',
      template: '<style scoped>{{themeScopedCss this.scope this.css}}</style>',
      result: {
        message: SCOPED_MESSAGE,
        line: 1,
        column: 14,
        source: '{{themeScopedCss this.scope this.css}}',
      },
    },
    {
      name: 'static CSS inside a block in a scoped style',
      template:
        '<style scoped>{{#if this.dark}}.card { color: white; }{{/if}}</style>',
      result: {
        message: SCOPED_BLOCK_MESSAGE,
        line: 1,
        column: 14,
        source: '{{#if this.dark}}.card { color: white; }{{/if}}',
      },
    },
    {
      name: 'a value inside a block in a scoped style',
      template:
        '<style scoped>{{#each this.rules as |rule|}}{{rule}}{{/each}}</style>',
      result: {
        message: SCOPED_BLOCK_MESSAGE,
        line: 1,
        column: 14,
        source: '{{#each this.rules as |rule|}}{{rule}}{{/each}}',
      },
    },
    {
      name: 'an @import URL in a scoped style',
      template: "<style scoped>@import url('{{this.fontUrl}}');</style>",
      result: {
        message: SCOPED_MESSAGE,
        line: 1,
        column: 27,
        source: '{{this.fontUrl}}',
      },
    },
    {
      name: 'a theme stylesheet copied into a plain style in a .gts file',
      meta: { filePath: 'blog-post.gts' },
      template: `<template>
  <article>
    {{! template-lint-disable require-scoped-style }}
    <style>
      {{this.themeStyle}}
    </style>
  </article>
</template>`,
      result: {
        message: UNSCOPED_MESSAGE,
        filePath: 'blog-post.gts',
        line: 5,
        column: 6,
        source: '{{this.themeStyle}}',
      },
    },
  ],
});
