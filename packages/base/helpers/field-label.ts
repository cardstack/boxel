import { startCase } from 'lodash-es';

// The words the edit form shows for a field, for its controls' hidden labels.
// An item in a list is named by its index, which names nothing, so it takes
// the fallback.
export function fieldLabel(fieldName: string | undefined, fallback: string) {
  return fieldName && !/^\d+$/.test(fieldName)
    ? startCase(fieldName)
    : fallback;
}
