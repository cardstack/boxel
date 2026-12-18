export default function setCssVar(
  element: HTMLElement,
  values: Record<string, string>,
): void {
  for (let [name, value] of Object.entries(values)) {
    element.style.setProperty(`--${name}`, value);
  }
}
