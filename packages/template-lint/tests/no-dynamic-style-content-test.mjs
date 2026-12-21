import { beforeEach, describe, it } from 'node:test';
import { generateRuleTests } from 'ember-template-lint';
import plugin from '../plugin.mjs';

const UNSCOPED_MESSAGE =
  'A `<style>` element must not render a `{{…}}` value: CSS built at runtime applies to the whole page, host app included. To theme a card, link a Theme card through `cardInfo.theme`. Component code that applies theme CSS itself passes it through `themeScopedCss`, which scopes it to one container.';

const SCOPED_MESSAGE =
  'A `{{…}}` value inside `<style scoped>` is dropped: scoped CSS is compiled at build time. To theme a card, link a Theme card through `cardInfo.theme`.';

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
      name: 'a static plain style',
      template: `{{! template-lint-disable require-scoped-style }}
<style>
  @media print {
    .app-chrome { display: none; }
  }
</style>`,
    },
    {
      name: 'theme CSS through themeScopedCss in a plain style',
      template: `<style data-boxel-theme-style>
  {{themeScopedCss this.themeScopeId this.themeCss}}
</style>`,
    },
    {
      name: 'static CSS in both branches of a block in a plain style',
      template:
        '<style>{{#if this.dark}}.card { color: white; }{{else}}.card { color: black; }{{/if}}</style>',
    },
    {
      name: 'a comment inside a scoped style',
      template:
        '<style scoped>{{! a note about the rule }}.card { color: red; }</style>',
    },
  ],

  bad: [
    {
      name: 'a value in a plain style',
      template: '<style>.card { color: {{@model.color}}; }</style>',
      result: {
        message: UNSCOPED_MESSAGE,
        line: 1,
        column: 22,
        source: '{{@model.color}}',
      },
    },
    {
      name: 'values in both branches of a block in a plain style',
      template:
        '<style>{{#if this.dark}}{{this.darkCss}}{{else}}{{this.lightCss}}{{/if}}</style>',
      results: [
        {
          message: UNSCOPED_MESSAGE,
          line: 1,
          column: 24,
          source: '{{this.darkCss}}',
        },
        {
          message: UNSCOPED_MESSAGE,
          line: 1,
          column: 48,
          source: '{{this.lightCss}}',
        },
      ],
    },
    {
      name: 'a value in a scoped style',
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
      name: 'a value inside a block in a scoped style is reported once, as the block',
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
