export type BoxelButtonKind = 'primary' | 'secondary';

<template>
  <button class='boxel-button' ...attributes>{{yield}}</button>
  <style scoped>
    .boxel-button {
      min-width: var(--boxel-button-min-width);
      padding: var(--boxel-sp);
      background-color: var(--boxel-button-color);
      color: var(--boxel-button-text-color);
      font: var(--boxel-button-font);
    }
    .secondary {
      background-color: var(--boxel-button-secondary-background);
    }
    .extra-small {
      height: var(--boxel-button-xs);
    }
  </style>
</template>
