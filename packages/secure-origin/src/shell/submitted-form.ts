// The fields of a form being submitted, as they show on screen. A form reads
// them here rather than from what its input events tracked: an autofill or a
// password manager can fill a field without one, so a submit button gated on
// that tracked state stays disabled and Enter does nothing.
export function submittedForm(event: Event) {
  let form = event.currentTarget as HTMLFormElement;
  let data = new FormData(form);
  return {
    value: (name: string) => String(data.get(name) ?? ''),
    // Whether a field no longer holds what was submitted.
    changed: () =>
      [...new FormData(form)].some(([name, value]) => value !== data.get(name)),
    focus: (name: string) =>
      (form.elements.namedItem(name) as HTMLElement | null)?.focus(),
  };
}
