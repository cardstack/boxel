// The base package's markdown template and CodeMirrorEditor component load
// KaTeX, Mermaid and CodeMirror through these globals, so card code never
// imports them itself. Each loader imports its library lazily.
export function installContentLoaders(): void {
  // Lazy-load KaTeX for math rendering in markdown content.
  (globalThis as any).__loadKatex ??= async () => {
    let mod = await import('katex');
    return mod.default;
  };
  // Lazy-load Mermaid.js for diagram rendering in markdown content.
  (globalThis as any).__loadMermaid ??= async () => {
    let mod = await import('mermaid');
    return mod.default;
  };
  // Lazy-load CodeMirror for WYSIWYG editing in RichMarkdownField.
  (globalThis as any).__loadCodeMirror ??= async () => {
    // @ts-expect-error dynamic import resolved by Ember's build pipeline
    let mod = await import('@cardstack/host/lib/codemirror-context');
    return mod.default;
  };
}

export function removeContentLoaders(): void {
  delete (globalThis as any).__loadKatex;
  delete (globalThis as any).__loadMermaid;
  delete (globalThis as any).__loadCodeMirror;
}
