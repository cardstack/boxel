import type { BuiltinLibrary } from '../../jqtools/evaluate/filters/registry.ts';
import { cardInputNativeFilters } from '../bridge/card-input-native.ts';

export const cardInputLibrary: BuiltinLibrary = {
  jq: {},
  native: cardInputNativeFilters,
};
