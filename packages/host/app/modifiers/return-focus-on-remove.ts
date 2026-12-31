import { scheduleOnce } from '@ember/runloop';

import { modifier } from 'ember-modifier';

// For a Pret UI Dialog that is removed without being closed, so the browser has
// nowhere to return focus. Once the render that removed it finishes, focus goes
// to `target`.
export default modifier(
  (_element: HTMLElement, [target]: [() => HTMLElement | undefined]) =>
    () =>
      scheduleOnce('afterRender', null, focusTarget, target),
);

function focusTarget(target: () => HTMLElement | undefined) {
  target()?.focus();
}
