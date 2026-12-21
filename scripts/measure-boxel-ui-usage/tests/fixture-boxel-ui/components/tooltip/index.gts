<template>
  <span class='tooltip' ...attributes>{{yield}}</span>
  <style scoped>
    .tooltip {
      color: var(--boxel-tooltip-text-color);
    }
  </style>
</template>
