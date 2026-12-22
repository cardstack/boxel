import type { BuiltinLibrary } from '../../jqtools/evaluate/filters/registry.ts';
import { jsSemanticsNativeFilters } from '../bridge/js-semantics-native.ts';

export const jsSemanticsLibrary: BuiltinLibrary = {
  jq: {},
  native: jsSemanticsNativeFilters,
};
