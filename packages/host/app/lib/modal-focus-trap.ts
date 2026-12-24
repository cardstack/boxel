interface ModalFocusArgs {
  onClose: () => void;
  returnFocusTarget?: () => HTMLElement | undefined;
}

// Options for the `focusTrap` modifier on a modal whose element has the id
// `dialogId`. Focus opens on the modal itself, stays in the modal, and on
// close goes to `returnFocusTarget` or back to where it was. Escape closes the
// modal.
export function modalFocusTrapOptions(dialogId: string, args: ModalFocusArgs) {
  return {
    initialFocus: `#${dialogId}`,
    fallbackFocus: `#${dialogId}`,
    allowOutsideClick: true,
    escapeDeactivates: () => {
      args.onClose();
      return false;
    },
    setReturnFocus: (previous: HTMLElement | SVGElement) =>
      args.returnFocusTarget?.() ?? previous,
  };
}

// The element when it's still on the page, for a `returnFocusTarget` whose
// opener may have been replaced or removed while the modal was open.
export function ifConnected(
  element: HTMLElement | undefined,
): HTMLElement | undefined {
  return element?.isConnected ? element : undefined;
}
