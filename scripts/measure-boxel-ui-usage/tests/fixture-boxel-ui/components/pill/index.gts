<template>
  <span class='pill' ...attributes>{{yield}}</span>
  <style scoped>
    .pill {
      gap: var(--boxel-pill-gap);
      min-height: var(--boxel-button-mini);
      --icon-size: var(--boxel-pill-icon-size);
    }
  </style>
</template>
