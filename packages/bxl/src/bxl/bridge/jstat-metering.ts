// See formulajs/bessel.ts for why this is a reference rather than a tsconfig
// include or an import.
// eslint-disable-next-line @typescript-eslint/triple-slash-reference
/// <reference path="../../types/jstat.d.ts" />
import jStatImport from 'jstat';
import { chargeWork } from '../../jqtools/evaluate/runtimeState.ts';

/**
 * Meters the jstat routines whose running time depends on their arguments,
 * for the statistical formulas built on them.
 *
 * jstat is a dependency, so its loops can't charge the evaluator themselves,
 * and the formulajs layer that calls it doesn't import the evaluator. jstat
 * looks these routines up as properties of `jStat` on every call, so wrapping
 * the properties once meters every caller: the distributions' own CDFs and
 * inverses, and the loops in formulajs/statistical.ts that call a PDF or CDF
 * once per value up to an argument (BINOM.INV, HYPGEOM.DIST, NEGBINOM.DIST).
 * Outside an evaluation a charge does nothing, so other users of jstat in the
 * same process are unaffected.
 */

const jStat = jStatImport as any;

// The incomplete gamma function runs about 0.4·a iterations, each a few
// nanoseconds: a work unit is about 50ns, so 25 iterations cost one.
function lowRegGammaCost(a: number): number {
  const iterations = Math.log(a >= 1 ? a : 1 / a) * 8.5 + a * 0.4 + 17;
  return Number.isFinite(iterations) ? Math.ceil(iterations / 25) : 1;
}

function meter<F extends (...args: any[]) => unknown>(
  owner: Record<string, unknown>,
  name: string,
  cost: (...args: Parameters<F>) => number,
): void {
  const original = owner[name] as F & { metered?: true };
  if (typeof original !== 'function' || original.metered) return;
  const metered = function (this: unknown, ...args: Parameters<F>) {
    chargeWork(Math.max(1, cost(...args)));
    return original.apply(this, args);
  } as F & { metered?: true };
  metered.metered = true;
  owner[name] = metered;
}

// The count a CDF that sums its PDF loops up to, charged before it runs.
const upTo = (x: number) =>
  Number.isFinite(x) && x > 0 ? Math.floor(x) + 1 : 1;

meter(jStat, 'lowRegGamma', (a: number) => lowRegGammaCost(a));
meter(jStat.poisson, 'cdf', (x: number) => upTo(x));
meter(jStat.negbin, 'cdf', (x: number) => upTo(x));
// Called once per iteration of a formulajs loop. Each call takes about 270ns
// (binomial.cdf, negbin.pdf) or 30ns (hypgeom.pdf), measured on Node 24.
meter(jStat.binomial, 'cdf', () => 5);
meter(jStat.hypgeom, 'pdf', () => 1);
meter(jStat.negbin, 'pdf', () => 5);
