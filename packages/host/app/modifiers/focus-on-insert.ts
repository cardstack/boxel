import { modifier } from 'ember-modifier';

// Moves focus to an element when it renders, so a keyboard or screen reader
// user is taken to what an action opened, such as a confirmation.
export default modifier((element: HTMLElement) => {
  element.focus();
});
