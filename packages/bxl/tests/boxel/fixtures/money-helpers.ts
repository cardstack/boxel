// Helper modules for the `bxl.with` cases in expression-factory.ts: each
// export is an `fx` or `jq` literal holding one `def`, exported under the
// def's name, as a realm module would export it.
import { fx, jq } from '../../../src/index.ts';

export const netOf = fx`def netOf(amount; pct): amount - amount * pct / 100;`;

// `floor` is also a builtin; the parameter must shadow it in the body.
export const clampMin = fx`def clampMin(val; floor): IF(val < floor, floor, val);`;

// Calls netOf, so a formula reaches it only by passing netOf too.
export const netWithFee = jq`def netWithFee(amount; pct): netOf(amount; pct) + fee;`;

export const fee = fx`def fee: 5;`;
