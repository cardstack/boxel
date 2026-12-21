import type { DefAst } from '../../../parser/AST.ts';
import type { Item, ItemIterator } from '../../utils/utils.ts';
import { collectValues, generateItems } from '../../utils/utils.ts';

export type NativeFilter = (input: Item, ...args: Item[]) => ItemIterator;
export type BareNativeFilter = (
  input: any,
  ...args: any[]
) => IterableIterator<any>;

export interface WrappedBareNativeFilter extends NativeFilter {
  bareNativeFilter: BareNativeFilter;
}

export function getBareNativeFilter(
  filter: NativeFilter,
): BareNativeFilter | undefined {
  return (filter as Partial<WrappedBareNativeFilter>).bareNativeFilter;
}

export function wrapBareNativeFilters(
  impls: Record<string, BareNativeFilter>,
): Record<string, NativeFilter> {
  return Object.fromEntries(
    Object.entries(impls).map(([key, bareFilter]) => {
      const wrapped = ((input: Item, ...args: Item[]) =>
        generateItems(
          bareFilter(input.value, ...collectValues(args)),
        )) as unknown as WrappedBareNativeFilter;
      wrapped.bareNativeFilter = bareFilter;
      return [key, wrapped];
    }),
  );
}

/**
 * A filter argument handed to a native filter unevaluated, the way jq passes a
 * parameter without `$`: each call runs the argument against `input` in the
 * caller's scope, and yields lazily.
 */
export type FilterArgument = (input: Item) => ItemIterator;

/**
 * A native filter that takes its arguments as {@link FilterArgument}s rather
 * than as values the evaluator computed first. It's for builtins whose jq
 * definition runs an argument many times against changing inputs, such as a
 * loop's condition and update.
 */
export type ClosureNativeFilter = (
  input: Item,
  ...args: FilterArgument[]
) => ItemIterator;

interface MarkedClosureNativeFilter extends NativeFilter {
  takesFilterArguments: true;
}

export function closureNativeFilters(
  impls: Record<string, ClosureNativeFilter>,
): Record<string, NativeFilter> {
  return Object.fromEntries(
    Object.entries(impls).map(([key, filter]) => [
      key,
      Object.assign(filter, {
        takesFilterArguments: true,
      }) as unknown as MarkedClosureNativeFilter,
    ]),
  );
}

// The evaluator calls the filter itself rather than a handle stamped on it, so
// a wrapper that intercepts calls (such as the coverage suite's recorder)
// still sees each one.
export function takesFilterArguments(filter: NativeFilter): boolean {
  return (
    (filter as Partial<MarkedClosureNativeFilter>).takesFilterArguments === true
  );
}

export function isNativeFilter(
  val: DefAst | NativeFilter,
): val is NativeFilter {
  return typeof val === 'function';
}
