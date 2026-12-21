<template>
  <div class='card-container' ...attributes>{{yield}}</div>
  <style scoped>
    .card-container {
      padding: var(--boxel-sp);
    }
  </style>
</template>
