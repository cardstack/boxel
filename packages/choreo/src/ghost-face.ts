/**
 * Faces for the ghost layer (ADR 017 §1.3, §1.4).
 *
 * `sanitizeFace` makes markup safe to show in the document that draws the
 * ghost, which may be the topmost, trusted one: a card's prerendered HTML
 * is still markup the card authored. It keeps structure, classes, inline
 * styles and images, and removes scripts, frames, forms, event handlers,
 * and every URL that isn't an image's own http(s) or data: source.
 *
 * The element registry lets a source hand the ghost layer its own element
 * when both share a document, without a DOM node going on the wire: the
 * face carries a `ref`, and only a ghost in the same document finds it.
 */

const DROPPED = new Set([
  'BASE',
  'EMBED',
  'FORM',
  'FRAME',
  'FRAMESET',
  'IFRAME',
  'INPUT',
  'LINK',
  'META',
  'NOSCRIPT',
  'OBJECT',
  'SCRIPT',
  'STYLE',
  'TEMPLATE',
  'TEXTAREA',
]);

const URL_ATTRIBUTES = new Set([
  'action',
  'background',
  'formaction',
  'href',
  'poster',
  'src',
  'srcset',
  'xlink:href',
]);

const IMAGE_SRC = /^(https?:|data:image\/(png|jpe?g|gif|webp|avif);)/i;
const UNSAFE_CSS = /url\s*\(|expression\s*\(|@import|javascript:/i;

/** markup made safe to draw: what the ghost layer shows for an `html` face */
export function sanitizeFace(html: string): DocumentFragment {
  let template = document.createElement('template');
  template.innerHTML = html;
  let walker = document.createTreeWalker(
    template.content,
    NodeFilter.SHOW_ELEMENT,
  );
  let doomed: Element[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    let el = node as Element;
    if (DROPPED.has(el.tagName.toUpperCase())) {
      doomed.push(el);
      continue;
    }
    for (let attr of [...el.attributes]) {
      let name = attr.name.toLowerCase();
      if (name.startsWith('on')) {
        el.removeAttribute(attr.name);
      } else if (URL_ATTRIBUTES.has(name)) {
        let keep =
          name === 'src' &&
          el.tagName.toUpperCase() === 'IMG' &&
          IMAGE_SRC.test(attr.value.trim());
        if (!keep) {
          el.removeAttribute(attr.name);
        }
      } else if (name === 'style' && UNSAFE_CSS.test(attr.value)) {
        el.removeAttribute(attr.name);
      }
    }
  }
  doomed.forEach((el) => el.remove());
  return template.content;
}

const elements = new Map<string, Element>();
let nextRef = 1;

/** register a source's element for a same-document ghost; returns its ref */
export function registerFaceElement(el: Element): string {
  let ref = `face-${nextRef++}`;
  elements.set(ref, el);
  return ref;
}

export function releaseFaceElement(ref: string): void {
  elements.delete(ref);
}

/** the element a ref names, when it is in this document */
export function faceElement(ref: string | undefined): Element | undefined {
  return ref ? elements.get(ref) : undefined;
}
