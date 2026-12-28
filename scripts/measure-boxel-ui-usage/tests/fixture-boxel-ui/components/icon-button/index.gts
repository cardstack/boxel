<template>
  <button class='icon-button' ...attributes>{{yield}}</button>
  <style scoped>
    .icon-button {
      width: var(--boxel-button-mini);
    }
  </style>
</template>
