'use strict';

const process = require('node:process');

// The rollout stage of indexing cards in Node instead of a browser tab, which
// decides what a card definition outside the supported syntax means (ADR 066
// §1.10). Every consumer reads it here: lint takes its severity from it, and
// whatever routes a definition to an indexer must too, so that a definition
// lint only warns about always has an indexer that accepts it.
//
//   shadow            The browser indexes every card. Node runs beside it.
//   browser-fallback  Node indexes the definitions it can read, and the
//                     browser the rest.
//   node-only         Node indexes every card.
//
// `INDEXING_STAGE` sets it for one environment. Unset, as in an editor, it is
// the default below.
//
// This is CommonJS because ESLint configs load it, in editors whose Node can't
// run TypeScript.

/** @typedef {'shadow' | 'browser-fallback' | 'node-only'} IndexingStage */

/** @type {readonly IndexingStage[]} */
const INDEXING_STAGES = ['shadow', 'browser-fallback', 'node-only'];

/** @type {IndexingStage} */
const DEFAULT_INDEXING_STAGE = 'shadow';

/** @returns {IndexingStage} */
function indexingStage() {
  let value = process.env.INDEXING_STAGE || DEFAULT_INDEXING_STAGE;
  let stage = INDEXING_STAGES.find((s) => s === value);
  if (!stage) {
    throw new Error(
      `INDEXING_STAGE is "${value}"; it must be one of ${INDEXING_STAGES.join(', ')}`,
    );
  }
  return stage;
}

module.exports = { INDEXING_STAGES, indexingStage };
