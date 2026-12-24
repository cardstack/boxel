import { find, triggerEvent } from '@ember/test-helpers';

// Focus leaving a field for another element of the page, as a real blur
// carries it. The fields check themselves only when it goes to another field.
export function leaveField(field: string, to: string) {
  return triggerEvent(field, 'blur', { relatedTarget: find(to) });
}
