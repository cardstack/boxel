import { modifier } from 'ember-modifier';

// Zooms content laid out as a page `pageWidth` design pixels wide into the
// frame it's drawn in, so prerendered HTML shows as a miniature of how it
// really looks rather than reflowing to the frame. Sets on the frame:
//   --page-width   the page's width in design pixels
//   --page-height  the frame's height in design pixels, so the page fills it
//   --page-zoom    the scale from design pixels to the frame
// The page inside takes `width: var(--page-width)`,
// `height: var(--page-height)` and `transform: scale(var(--page-zoom))` from
// a top-left origin. Layout sizes ignore transforms, so the zoom is read
// from the frame's untransformed box.
const fitPage = modifier((element: HTMLElement, [pageWidth]: [number]) => {
  element.style.setProperty('--page-width', `${pageWidth}px`);
  let lastWidth = -1;
  let lastHeight = -1;
  let applyBox = (width: number, height: number) => {
    if (width > 0 && (width !== lastWidth || height !== lastHeight)) {
      lastWidth = width;
      lastHeight = height;
      let zoom = width / pageWidth;
      element.style.setProperty('--page-zoom', String(zoom));
      element.style.setProperty('--page-height', `${height / zoom}px`);
    }
  };
  let observer = new ResizeObserver((entries) => {
    let entry = entries[entries.length - 1];
    if (!entry) {
      return;
    }
    let box = entry.borderBoxSize?.[0];
    let width = box ? box.inlineSize : entry.contentRect.width;
    let height = box ? box.blockSize : entry.contentRect.height;
    applyBox(width, height);
  });
  observer.observe(element);
  return () => observer.disconnect();
});

export default fitPage;
