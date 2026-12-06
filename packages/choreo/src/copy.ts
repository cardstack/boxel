/**
 * Copies, and things lifted out of their place (ADR 007 §1.7). Whatever the
 * engine flies in place of something (a face carried inside a flight, a
 * skin, a leaver lifted into a layer of its own) must look exactly like it
 * on every frame. Out of its place it loses what the place gave it: the
 * styles that placed and sized it, inherited type and colour, theme
 * variables, and a scale fitting it to a narrow place. Everything here
 * carries those with it, so every copy is made the same way.
 */

/** what a frozen copy never takes: motion of its own, and what moves it */
const UNFROZEN = new Set([
  'animation',
  'transition',
  'view-transition-name',
  'will-change',
]);

/**
 * what a lift writes itself: where the lifted element stands in its new
 * layer, and what the engine animates on it
 */
const LIFTED = new Set([
  'bottom',
  'height',
  'inset',
  'left',
  'margin',
  'margin-block',
  'margin-block-end',
  'margin-block-start',
  'margin-bottom',
  'margin-inline',
  'margin-inline-end',
  'margin-inline-start',
  'margin-left',
  'margin-right',
  'margin-top',
  'opacity',
  'position',
  'right',
  'rotate',
  'scale',
  'top',
  'transform',
  'transform-origin',
  'translate',
  'visibility',
  'width',
  'z-index',
]);

/** the most elements a lift freezes below the one it lifts */
const LIFT_BUDGET = 240;

const moving = (name: string) =>
  UNFROZEN.has(name) ||
  name.startsWith('animation-') ||
  name.startsWith('transition-');

/**
 * `el`'s computed style as declarations, but what `skip` names. Custom
 * properties (a page's theme variables, hundreds of them) only on a root:
 * they inherit, so every element below takes them from the root, or from
 * rules of its own that still match it by its own classes and attributes.
 */
function frozenText(
  el: Element,
  root: boolean,
  declared: readonly (readonly [string, string | undefined])[],
  skip?: (name: string) => boolean,
): string {
  const computed = getComputedStyle(el);
  const color = computed.color;
  let text = '';
  const part = (name: string, value: string) => {
    text += `${name}:${
      FOLLOWS_COLOR.has(name) && value === color ? 'currentcolor' : value
    };`;
  };
  if (root) {
    for (let k = 0; k < computed.length; k++) {
      const name = computed[k]!;
      if (moving(name) || skip?.(name)) {
        continue;
      }
      part(name, computed.getPropertyValue(name));
    }
    return text;
  }
  // Below the root, only a property some rule or inline style could have
  // set is read, and only one away from its initial value is written: the
  // same tag takes the same defaults in the copy, a rule that set a value
  // here sets it there by the element's own classes and attributes, and
  // what it inherits comes from a parent frozen above it, the root
  // carrying everything. Reading every computed property of every element
  // was a freeze's whole cost, and nearly all of them were at their
  // initial value.
  for (const [name, initial] of declared) {
    const value = computed.getPropertyValue(name);
    if (value && initial !== value) {
      part(name, value);
    }
  }
  const own = (el as HTMLElement).style;
  for (let k = 0; own && k < own.length; k++) {
    const name = own[k]!;
    if (name.startsWith('--') || moving(name)) {
      continue;
    }
    part(name, computed.getPropertyValue(name));
  }
  return text;
}

const declaredByDocument = new WeakMap<
  Document,
  { names: Set<string>; sheets: number }
>();
/** one sheet's declared longhands, walked once for the life of the sheet */
const declaredBySheet = new WeakMap<CSSStyleSheet, Set<string>>();

/**
 * Properties a presentational attribute can set, which no rule names: the
 * HTML attributes a card's markup may carry (`width`, `align`, `bgcolor`,
 * `hidden`, a table's `cellspacing`)
 */
const PRESENTATIONAL = [
  'background-color',
  'border-spacing',
  'color',
  'display',
  'float',
  'font-family',
  'font-size',
  'text-align',
  'vertical-align',
  'white-space',
];

/**
 * The longhand properties any stylesheet of this document declares, read
 * once per document and again when its sheets change (a component's
 * scoped styles mounting). A property no rule names is at its default on
 * every element, in a copy as in its source. Each sheet is walked once:
 * a card's modules mount their styles one after another through an open,
 * and walking every sheet again for each was 10–18 ms of every freeze
 * taken while they arrived. A rule inserted into a sheet already walked
 * is not seen; a sheet's rules are read as they stood when it mounted.
 */
function declaredProperties(doc: Document): Set<string> {
  const count = doc.styleSheets.length + (doc.adoptedStyleSheets?.length ?? 0);
  const cached = declaredByDocument.get(doc);
  if (cached && cached.sheets === count) {
    return cached.names;
  }
  const list = [
    ...Array.from(doc.styleSheets),
    ...(doc.adoptedStyleSheets ?? []),
  ];
  const names = new Set<string>(PRESENTATIONAL);
  const walk = (rules: CSSRuleList, into: Set<string>) => {
    for (const rule of Array.from(rules)) {
      const style = (rule as CSSStyleRule).style as
        | CSSStyleDeclaration
        | undefined;
      if (style) {
        for (let k = 0; k < style.length; k++) {
          const name = style[k]!;
          if (!name.startsWith('--')) {
            into.add(name);
          }
        }
      }
      const inner = (rule as CSSGroupingRule).cssRules as
        | CSSRuleList
        | undefined;
      if (inner) {
        walk(inner, into);
      }
    }
  };
  for (const sheet of list) {
    let own = declaredBySheet.get(sheet);
    if (!own) {
      own = new Set<string>();
      try {
        walk(sheet.cssRules, own);
      } catch {
        // a cross-origin sheet: its rules cannot be read, and cannot match
        // a card's markup by anything a copy would lose
      }
      declaredBySheet.set(sheet, own);
    }
    for (const name of own) {
      names.add(name);
    }
  }
  declaredByDocument.set(doc, { names, sheets: list.length });
  return names;
}

/**
 * What a freeze reads below its root, per declared set: each declared
 * property that is not motion, with its initial value to compare against
 */
const declaredReads = new WeakMap<
  Set<string>,
  (readonly [string, string | undefined])[]
>();
function readsOf(doc: Document): (readonly [string, string | undefined])[] {
  const names = declaredProperties(doc);
  let reads = declaredReads.get(names);
  if (!reads) {
    const initial = initialValues(doc);
    reads = [...names]
      .filter((name) => !moving(name))
      .map((name) => [name, initial.get(name)] as const);
    declaredReads.set(names, reads);
  }
  return reads;
}

const initialsByDocument = new WeakMap<Document, Map<string, string>>();

/**
 * Every property's initial value as this document computes it, read once
 * from a bare element with `all: initial` mounted for the read
 */
function initialValues(doc: Document): Map<string, string> {
  let initials = initialsByDocument.get(doc);
  if (initials) {
    return initials;
  }
  initials = new Map();
  const probe = doc.createElement('div');
  probe.style.cssText = 'all:initial;position:absolute;';
  doc.body.appendChild(probe);
  const computed = getComputedStyle(probe);
  for (let k = 0; k < computed.length; k++) {
    const name = computed[k]!;
    if (name !== 'position') {
      initials.set(name, computed.getPropertyValue(name));
    }
  }
  probe.remove();
  initialsByDocument.set(doc, initials);
  return initials;
}

/**
 * Inherited properties that default to `currentcolor` and compute to the
 * colour it resolved to. Frozen as that colour on a root, every element
 * below inherits the root's colour instead of following its own: text a
 * rule colours light on a dark pill is filled dark, and disappears.
 */
const FOLLOWS_COLOR = new Set([
  '-webkit-text-fill-color',
  '-webkit-text-stroke-color',
  'caret-color',
  'text-emphasis-color',
]);

let copies = 0;

/**
 * Give every id inside `copy` a name of its own, and point the copy's own
 * references (`url(#…)` in attributes and frozen styles, `href="#…"`) at
 * the renamed ones. A clone keeps its source's ids, and a reference
 * resolves to the first element in the document with that id, which is
 * the source's: an SVG's clip path, gradient or mask in the copy then
 * draws from the source, and once the source is hidden behind the copy a
 * clip draws nothing at all (a glass whose liquid is clipped to its bowl
 * shows empty).
 */
export function ownIds(copy: Element) {
  const named = [...copy.querySelectorAll('[id]')];
  if (!named.length) {
    return;
  }
  const suffix = `-choreo-copy-${++copies}`;
  const renamed = new Map(named.map((el) => [el.id, `${el.id}${suffix}`]));
  const urls = /url\((['"]?)#([^'")]+)\1\)/g;
  for (const el of [copy, ...copy.querySelectorAll('*')]) {
    for (const attr of [...el.attributes]) {
      if (attr.name === 'id') {
        continue;
      }
      let value = attr.value.includes('#')
        ? attr.value.replace(urls, (whole, quote: string, id: string) =>
            renamed.has(id)
              ? `url(${quote}#${renamed.get(id)}${quote})`
              : whole,
          )
        : attr.value;
      if (
        attr.localName === 'href' &&
        value.startsWith('#') &&
        renamed.has(value.slice(1))
      ) {
        value = `#${renamed.get(value.slice(1))}`;
      }
      if (value !== attr.value) {
        attr.value = value;
      }
    }
  }
  for (const el of named) {
    el.id = renamed.get(el.id)!;
  }
}

/**
 * Write every computed style of `source` and its descendants onto the same
 * elements of `copy`, a clone of it (or `source` itself, to freeze it in
 * place). Below the root, `budget` caps how many elements are frozen; a
 * larger subtree keeps its own rules, which still match it by its own
 * classes and attributes.
 *
 * Every style is read before any is written: a write invalidates the
 * document's styles, so reading the next element after it recalculates the
 * whole page, and on a heavy page that is tens of milliseconds an element.
 * Each element then takes its declarations in one write.
 */
/**
 * What freezing has cost since the last reading: how many elements, and
 * how long, for the devtools' account of a pass (ADR 015 §1.1)
 */
export const freezeStats = { elements: 0, ms: 0 };

export function freeze(
  source: Element,
  copy: Element,
  options: { budget?: number; skipRoot?: (name: string) => boolean } = {},
) {
  const started = performance.now();
  try {
    freezeInto(source, copy, options);
  } finally {
    freezeStats.ms += performance.now() - started;
  }
}

function freezeInto(
  source: Element,
  copy: Element,
  options: { budget?: number; skipRoot?: (name: string) => boolean },
) {
  writeFrozen(copy, frozenTexts(source, copy, options));
}

/** the reads of a freeze: each element's declarations, in `source` order */
function frozenTexts(
  source: Element,
  copy: Element,
  options: { budget?: number; skipRoot?: (name: string) => boolean },
): (string | undefined)[] {
  const from = [source, ...source.querySelectorAll('*')];
  const to = [copy, ...copy.querySelectorAll('*')];
  if (from.length !== to.length) {
    return [];
  }
  const below = from.length - 1;
  const deep = options.budget === undefined || below <= options.budget;
  freezeStats.elements += deep ? from.length : 1;
  const declared = readsOf(source.ownerDocument);
  return from.map((el, i) =>
    (to[i] as HTMLElement).style && (i === 0 || deep)
      ? frozenText(
          el,
          i === 0,
          declared,
          i === 0 ? options.skipRoot : undefined,
        )
      : undefined,
  );
}

/** the writes of a freeze: each element takes its declarations in one write */
function writeFrozen(copy: Element, texts: (string | undefined)[]) {
  if (!texts.length) {
    return;
  }
  const to = [copy, ...copy.querySelectorAll('*')];
  texts.forEach((text, i) => {
    if (text && to[i]) {
      (to[i] as HTMLElement).style.cssText += text;
    }
  });
}

/**
 * A copy of `source` that looks exactly like it anywhere it is mounted:
 * cloned, its computed styles frozen into it, and, while the source still
 * stands, copied again once the source has settled (the pass that makes a
 * copy can catch the source mid-layout). A detached source (gone by the
 * pass that asks) is cloned as it is.
 *
 * With `size`, the box it is seen at: the copy is laid out at the source's
 * own layout size and zoomed to that box, since a source inside something
 * scaled is laid out larger than it shows, and its frozen styles are in
 * that layout.
 */
export function copyOf(
  source: HTMLElement,
  size?: { height: number; width: number },
): HTMLElement {
  const copy = source.cloneNode(true) as HTMLElement;
  copy.removeAttribute('id');
  copy.setAttribute('aria-hidden', 'true');
  copy.setAttribute('inert', '');
  if (!source.isConnected) {
    return copy;
  }
  freeze(source, copy, { budget: STILL_BUDGET });
  ownIds(copy);
  if (size) {
    fit(source, copy, size);
  }
  // Copied again once the source has settled, only when it has changed:
  // the freeze is the cost (every computed style of every element), and
  // a source that stands as it was is not paid for twice. What a settle
  // changes is read cheaply (the source's size and shape), on the next
  // frame and once more a little later, for content that lands late.
  let seen = shapeOf(source);
  const again = () => {
    if (!source.isConnected || !copy.isConnected) {
      return;
    }
    const now = shapeOf(source);
    if (now === seen) {
      return;
    }
    seen = now;
    // the source's layout size is read before the copy is touched: a
    // write into the mounted copy would make the read a layout of the page
    const box = { height: source.offsetHeight, width: source.offsetWidth };
    const fresh = source.cloneNode(true) as HTMLElement;
    freeze(source, fresh, { budget: STILL_BUDGET });
    ownIds(fresh);
    copy.replaceChildren(...fresh.childNodes);
    if (size) {
      fitTo(copy, box, size);
    }
  };
  requestAnimationFrame(() => requestAnimationFrame(again));
  setTimeout(again, 120);
  return copy;
}

/**
 * A copy of `source` that is not seen at first (a header that comes in
 * over the later part of a flight), frozen once the frame it was made in
 * has painted: freezing reads every computed style of its root, and the
 * pass that makes it, and the frame that first shows the flight, need not
 * pay for a copy nobody sees yet. Until then it is a bare clone, hidden.
 * With `size`, it is fitted to that box as `copyOf` fits one.
 * What is written on it meanwhile (the layer it is locked in) stands over
 * what the freeze writes.
 */
export function copyAfterPaint(
  source: HTMLElement,
  size?: { height: number; width: number },
): HTMLElement {
  const copy = source.cloneNode(true) as HTMLElement;
  copy.removeAttribute('id');
  copy.setAttribute('aria-hidden', 'true');
  copy.setAttribute('inert', '');
  ownIds(copy);
  if (!source.isConnected) {
    return copy;
  }
  if (size) {
    fit(source, copy, size);
  }
  copy.style.visibility = 'hidden';
  const settle = () => {
    copy.style.removeProperty('visibility');
    if (!source.isConnected || !copy.isConnected) {
      return;
    }
    const own = copy.style.cssText;
    freeze(source, copy, { budget: STILL_BUDGET });
    copy.style.cssText += own;
    // Never inherit `visibility: hidden` from a recently-buried ancestor card
    // when cloning a fitted tile for the return-flight crossfade.
    copy.style.visibility = 'visible';
  };
  // a task after the frame's callbacks runs once that frame has painted
  requestAnimationFrame(() => setTimeout(settle));
  return copy;
}

/** a cheap print of what a source looks like: its size, and how much is in it */
function shapeOf(source: HTMLElement): string {
  return `${source.offsetWidth},${source.offsetHeight},${source.getElementsByTagName('*').length},${source.textContent?.length ?? 0}`;
}

/** below a still's or a copy's root, how many elements are frozen; the rest keep their own rules */
const STILL_BUDGET = 120;

/**
 * A still of `source`: a copy of it as it stands right now, frozen once and
 * never refreshed, for a flight that carries what something looked like
 * before a render changed it (a card stepping back into a stack flies as it
 * was, as one unit). Taken before that render, so the source has not yet
 * changed; refreshing it afterwards, as `copyOf` does, would copy the new
 * look. Below the root the freeze is capped, since a still is taken on a
 * press and a press should cost little: deeper elements keep matching their
 * own rules by their own classes and attributes, and inherit from the root,
 * which carries the type, colour and theme variables of its place. Its ids
 * are its source's until it is mounted (`ownIds` then): most stills are
 * never taken, and renaming every id and reference in a card is the larger
 * part of what a press would cost.
 */
export function stillOf(source: HTMLElement): HTMLElement {
  const copy = source.cloneNode(true) as HTMLElement;
  copy.removeAttribute('id');
  copy.setAttribute('aria-hidden', 'true');
  copy.setAttribute('inert', '');
  copy.setAttribute('data-choreo-still', '');
  if (source.isConnected) {
    freeze(source, copy, { budget: STILL_BUDGET });
  }
  stillMedia(source, copy);
  return copy;
}

/**
 * A still is a picture, never a second running card: a frame copied would
 * load its page again once the still is mounted, a canvas copies blank and a
 * video may start. Frames stand as blanks of their size, canvases carry the
 * pixels they showed where they can be read, and videos keep their poster.
 */
function stillMedia(source: HTMLElement, copy: HTMLElement) {
  const frames = [...source.querySelectorAll('iframe')];
  copy.querySelectorAll('iframe').forEach((frame, i) => {
    const blank = document.createElement('div');
    const r = frames[i]?.getBoundingClientRect();
    blank.style.cssText = frame.style.cssText;
    if (r) {
      blank.style.width = `${frames[i]!.offsetWidth || r.width}px`;
      blank.style.height = `${frames[i]!.offsetHeight || r.height}px`;
    }
    frame.replaceWith(blank);
  });
  const canvases = [...source.querySelectorAll('canvas')];
  copy.querySelectorAll('canvas').forEach((canvas, i) => {
    const from = canvases[i];
    try {
      if (from && from.width && from.height) {
        canvas.width = from.width;
        canvas.height = from.height;
        canvas.getContext('2d')?.drawImage(from, 0, 0);
      }
    } catch {
      // a tainted or WebGL canvas can't be read: it stays blank
    }
  });
  copy.querySelectorAll('video').forEach((video) => {
    video.removeAttribute('autoplay');
    video.preload = 'none';
  });
}

/** lay `copy` out at `source`'s layout size, zoomed to the box it is seen at */
function fit(
  source: HTMLElement,
  copy: HTMLElement,
  size: { height: number; width: number },
) {
  fitTo(copy, { height: source.offsetHeight, width: source.offsetWidth }, size);
}

/** lay `copy` out at `box` (the source's own layout size) and zoom it to `size` */
function fitTo(
  copy: HTMLElement,
  box: { height: number; width: number },
  size: { height: number; width: number },
) {
  const { height, width } = box;
  if (!width || !height) {
    return;
  }
  copy.style.width = `${width}px`;
  copy.style.height = `${height}px`;
  copy.style.zoom = String(size.width / width);
}

/**
 * Before `el` itself is lifted out of its place into a layer of the
 * engine's (a leaver into the orphan layer or its crop scope, a raised
 * participant): freeze what its place gave it onto it, so it looks the
 * same in the layer. Where it stands and what the engine animates are left
 * to the lift. Read while `el` is still in place; a caller that puts it
 * back restores its own `style` text.
 */
export function carryContext(
  el: HTMLElement,
  { deep = true }: { deep?: boolean } = {},
) {
  carriedContext(el, { deep })();
}

/**
 * `carryContext` in two halves: the computed styles are read now, while
 * `el` stands in its place and before anything in the pass is written,
 * and the function returned writes them, with the other writes of the
 * pass. A read after a write lays the page out again.
 */
export function carriedContext(
  el: HTMLElement,
  { deep = true }: { deep?: boolean } = {},
): () => void {
  if (!el.isConnected) {
    return () => {};
  }
  const started = performance.now();
  const texts = frozenTexts(el, el, {
    budget: deep ? LIFT_BUDGET : 0,
    skipRoot: (n) => LIFTED.has(n),
  });
  freezeStats.ms += performance.now() - started;
  return () => {
    writeFrozen(el, texts);
  };
}
