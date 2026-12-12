import { waitForPromise } from '@ember/test-waiters';

import type { VirtualNetwork } from '@cardstack/runtime-common';

// Written by the `bundled-base-scoped-css` vite plugin: each bundled base
// module registers the scoped-CSS specifiers its compiled source imports and
// the sibling base modules it pulls in, as it is evaluated.
// See packages/host/lib/bundled-base-scoped-css.mjs.
interface BundledBaseModuleImports {
  css: string[];
  imports: string[];
}

const scopedCSSRegistry = () =>
  (
    globalThis as {
      __boxelBundledBaseScopedCSS?: Record<string, BundledBaseModuleImports>;
    }
  ).__boxelBundledBaseScopedCSS;

// The stylesheet specifiers of `name` together with those of every base module
// reachable from it. A module the loader is never asked for — one only ever
// reached from inside another module's chunk — gets no chance to declare its
// own stylesheet, so whatever pulls it in declares it on its behalf.
function scopedCSSDepsFor(name: string): string[] {
  let registry = scopedCSSRegistry();
  if (!registry) {
    return [];
  }
  let deps: string[] = [];
  let seen = new Set<string>();
  let queue = [name];
  while (queue.length) {
    let current = queue.shift()!;
    if (seen.has(current)) {
      continue;
    }
    seen.add(current);
    let entry = registry[current];
    if (!entry) {
      continue;
    }
    for (let specifier of entry.css) {
      deps.push(rebaseSpecifier(name, current, specifier));
    }
    queue.push(...entry.imports);
  }
  return deps;
}

// A declared dep is resolved against the URL of the module that declared it,
// so a specifier borrowed from elsewhere in the bundle has to be rewritten to
// point at the same file from the borrower's directory. `./embedded.gts…css`,
// as `default-templates/embedded` spells it, becomes `./default-templates/
// embedded.gts…css` when `card-api` declares it.
function rebaseSpecifier(
  fromName: string,
  declaringName: string,
  specifier: string,
): string {
  if (fromName === declaringName) {
    return specifier;
  }
  let target = declaringName.split('/').slice(0, -1);
  for (let part of specifier.split('/')) {
    if (part === '.' || part === '') {
      continue;
    } else if (part === '..') {
      target.pop();
    } else {
      target.push(part);
    }
  }
  let up = fromName
    .split('/')
    .slice(0, -1)
    .map(() => '..');
  return [...(up.length ? up : ['.']), ...target].join('/');
}

// Base modules compiled into the host bundle, keyed by their path under
// `@cardstack/base/`. Each is served to the loader in place of a fetch of the
// module from the base realm; the literal `import()` per entry is what lets
// Vite give each module its own chunk.
//
// Registered from a table, as the host tools are, rather than as literal
// `shimAsyncModule` calls in externals.ts: the boxel-cli guard that reads
// literal shim ids out of that file covers `@cardstack/base/*` through its
// path alias already, so nothing is lost to it here.
//
// One precondition is not checked by `lint:bundled-base`: the host's static
// module graph must contain no top-level `await`. Safari before 27 can
// otherwise evaluate a bundled chunk before its imports are initialized, so
// a field module calls `contains(X)` while `X` is still undefined. See
// runtime-common/content-tag-loader.ts.

export const BUNDLED_BASE_MODULES: Record<
  string,
  () => Promise<Record<string, unknown>>
> = {
  '-private': () => import('@cardstack/base/-private'),
  address: () => import('@cardstack/base/address'),
  'ai-app-generator': () => import('@cardstack/base/ai-app-generator'),
  'amount-with-currency': () => import('@cardstack/base/amount-with-currency'),
  'audio-file-def': () => import('@cardstack/base/audio-file-def'),
  'audio-metadata': () => import('@cardstack/base/audio-metadata'),
  'audio-waveform': () => import('@cardstack/base/audio-waveform'),
  'avif-image-def': () => import('@cardstack/base/avif-image-def'),
  'avif-meta-extractor': () => import('@cardstack/base/avif-meta-extractor'),
  'base64-image': () => import('@cardstack/base/base64-image'),
  'big-integer': () => import('@cardstack/base/big-integer'),
  boolean: () => import('@cardstack/base/boolean'),
  'brand-functional-palette': () =>
    import('@cardstack/base/brand-functional-palette'),
  'brand-guide': () => import('@cardstack/base/brand-guide'),
  'brand-logo': () => import('@cardstack/base/brand-logo'),
  'card-api': () => import('@cardstack/base/card-api'),
  'card-serialization': () => import('@cardstack/base/card-serialization'),
  'cards-grid': () => import('@cardstack/base/cards-grid'),
  'code-ref': () => import('@cardstack/base/code-ref'),
  'codemirror-editor': () => import('@cardstack/base/codemirror-editor'),
  color: () => import('@cardstack/base/color'),
  'color-field/components/advanced-color-picker': () =>
    import('@cardstack/base/color-field/components/advanced-color-picker'),
  'color-field/components/color-picker-field': () =>
    import('@cardstack/base/color-field/components/color-picker-field'),
  'color-field/components/color-wheel-picker': () =>
    import('@cardstack/base/color-field/components/color-wheel-picker'),
  'color-field/components/contrast-checker-addon': () =>
    import('@cardstack/base/color-field/components/contrast-checker-addon'),
  'color-field/components/recent-colors-addon': () =>
    import('@cardstack/base/color-field/components/recent-colors-addon'),
  'color-field/components/slider-picker': () =>
    import('@cardstack/base/color-field/components/slider-picker'),
  'color-field/components/swatches-picker': () =>
    import('@cardstack/base/color-field/components/swatches-picker'),
  'color-field/modifiers/setup-element-modifier': () =>
    import('@cardstack/base/color-field/modifiers/setup-element-modifier'),
  'color-field/util/color-field-signature': () =>
    import('@cardstack/base/color-field/util/color-field-signature'),
  'color-field/util/color-utils': () =>
    import('@cardstack/base/color-field/util/color-utils'),
  'color-field/util/css-color-parsers': () =>
    import('@cardstack/base/color-field/util/css-color-parsers'),
  command: () => import('@cardstack/base/command'),
  'command-field': () => import('@cardstack/base/command-field'),
  'commands/search-card-result': () =>
    import('@cardstack/base/commands/search-card-result'),
  'commands/search-entry-result': () =>
    import('@cardstack/base/commands/search-entry-result'),
  'commands/search-result-list': () =>
    import('@cardstack/base/commands/search-result-list'),
  'components/age': () => import('@cardstack/base/components/age'),
  'components/business-days': () =>
    import('@cardstack/base/components/business-days'),
  'components/card-list': () => import('@cardstack/base/components/card-list'),
  'components/cards-grid-layout': () =>
    import('@cardstack/base/components/cards-grid-layout'),
  'components/countdown': () => import('@cardstack/base/components/countdown'),
  'components/expiration-warning': () =>
    import('@cardstack/base/components/expiration-warning'),
  'components/icon-button': () =>
    import('@cardstack/base/components/icon-button'),
  'components/markdown-editor-mode-select': () =>
    import('@cardstack/base/components/markdown-editor-mode-select'),
  'components/password-managers': () =>
    import('@cardstack/base/components/password-managers'),
  'components/resize-handle': () =>
    import('@cardstack/base/components/resize-handle'),
  'components/sidebar': () => import('@cardstack/base/components/sidebar'),
  'components/time-ago': () => import('@cardstack/base/components/time-ago'),
  'components/time-slots': () =>
    import('@cardstack/base/components/time-slots'),
  'components/timeline': () => import('@cardstack/base/components/timeline'),
  'components/tooltip': () => import('@cardstack/base/components/tooltip'),
  'computed-turn-memo': () => import('@cardstack/base/computed-turn-memo'),
  'contains-many-component': () =>
    import('@cardstack/base/contains-many-component'),
  coordinate: () => import('@cardstack/base/coordinate'),
  country: () => import('@cardstack/base/country'),
  'css-value': () => import('@cardstack/base/css-value'),
  'csv-file-def': () => import('@cardstack/base/csv-file-def'),
  currency: () => import('@cardstack/base/currency'),
  date: () => import('@cardstack/base/date'),
  'date-range-field': () => import('@cardstack/base/date-range-field'),
  'date/day': () => import('@cardstack/base/date/day'),
  'date/month': () => import('@cardstack/base/date/month'),
  'date/month-day': () => import('@cardstack/base/date/month-day'),
  'date/month-year': () => import('@cardstack/base/date/month-year'),
  'date/quarter': () => import('@cardstack/base/date/quarter'),
  'date/week': () => import('@cardstack/base/date/week'),
  'date/year': () => import('@cardstack/base/date/year'),
  datetime: () => import('@cardstack/base/datetime'),
  'datetime-stamp': () => import('@cardstack/base/datetime-stamp'),
  'default-templates/atom': () =>
    import('@cardstack/base/default-templates/atom'),
  'default-templates/card-info': () =>
    import('@cardstack/base/default-templates/card-info'),
  'default-templates/embedded': () =>
    import('@cardstack/base/default-templates/embedded'),
  'default-templates/field-edit': () =>
    import('@cardstack/base/default-templates/field-edit'),
  'default-templates/file-def-atom': () =>
    import('@cardstack/base/default-templates/file-def-atom'),
  'default-templates/file-def-edit': () =>
    import('@cardstack/base/default-templates/file-def-edit'),
  'default-templates/file-def-embedded': () =>
    import('@cardstack/base/default-templates/file-def-embedded'),
  'default-templates/file-def-fitted': () =>
    import('@cardstack/base/default-templates/file-def-fitted'),
  'default-templates/file-def-isolated': () =>
    import('@cardstack/base/default-templates/file-def-isolated'),
  'default-templates/fitted': () =>
    import('@cardstack/base/default-templates/fitted'),
  'default-templates/head': () =>
    import('@cardstack/base/default-templates/head'),
  'default-templates/isolated-and-edit': () =>
    import('@cardstack/base/default-templates/isolated-and-edit'),
  'default-templates/markdown': () =>
    import('@cardstack/base/default-templates/markdown'),
  'default-templates/markdown-fallback': () =>
    import('@cardstack/base/default-templates/markdown-fallback'),
  'default-templates/missing-template': () =>
    import('@cardstack/base/default-templates/missing-template'),
  'default-templates/theme-dashboard': () =>
    import('@cardstack/base/default-templates/theme-dashboard'),
  'detailed-style-reference': () =>
    import('@cardstack/base/detailed-style-reference'),
  'docx-file-def': () => import('@cardstack/base/docx-file-def'),
  'docx-meta-extractor': () => import('@cardstack/base/docx-meta-extractor'),
  email: () => import('@cardstack/base/email'),
  enum: () => import('@cardstack/base/enum'),
  'ethereum-address': () => import('@cardstack/base/ethereum-address'),
  'exif-meta-extractor': () => import('@cardstack/base/exif-meta-extractor'),
  'field-component': () => import('@cardstack/base/field-component'),
  'field-support': () => import('@cardstack/base/field-support'),
  'file-api': () => import('@cardstack/base/file-api'),
  'file-formats/audio-preview': () =>
    import('@cardstack/base/file-formats/audio-preview'),
  'file-formats/file-image': () =>
    import('@cardstack/base/file-formats/file-image'),
  'file-formats/file-presentation': () =>
    import('@cardstack/base/file-formats/file-presentation'),
  'file-formats/file-preview-stage': () =>
    import('@cardstack/base/file-formats/file-preview-stage'),
  'file-formats/file-resources': () =>
    import('@cardstack/base/file-formats/file-resources'),
  'file-formats/file-revision': () =>
    import('@cardstack/base/file-formats/file-revision'),
  'file-formats/file-shell-atom': () =>
    import('@cardstack/base/file-formats/file-shell-atom'),
  'file-formats/file-shell-embedded': () =>
    import('@cardstack/base/file-formats/file-shell-embedded'),
  'file-formats/file-shell-fitted': () =>
    import('@cardstack/base/file-formats/file-shell-fitted'),
  'file-formats/file-shell-isolated': () =>
    import('@cardstack/base/file-formats/file-shell-isolated'),
  'file-formats/file-type-profile': () =>
    import('@cardstack/base/file-formats/file-type-profile'),
  'file-formats/file-view-model': () =>
    import('@cardstack/base/file-formats/file-view-model'),
  'file-formats/font-specimen': () =>
    import('@cardstack/base/file-formats/font-specimen'),
  'file-formats/html-preview': () =>
    import('@cardstack/base/file-formats/html-preview'),
  'file-formats/image-captures': () =>
    import('@cardstack/base/file-formats/image-captures'),
  'file-formats/image-preview': () =>
    import('@cardstack/base/file-formats/image-preview'),
  'file-formats/index': () => import('@cardstack/base/file-formats/index'),
  'file-formats/markdown-preview': () =>
    import('@cardstack/base/file-formats/markdown-preview'),
  'file-formats/metadata-fields': () =>
    import('@cardstack/base/file-formats/metadata-fields'),
  'file-formats/midi-preview': () =>
    import('@cardstack/base/file-formats/midi-preview'),
  'file-formats/model3d-captures': () =>
    import('@cardstack/base/file-formats/model3d-captures'),
  'file-formats/model3d-preview': () =>
    import('@cardstack/base/file-formats/model3d-preview'),
  'file-formats/office-captures': () =>
    import('@cardstack/base/file-formats/office-captures'),
  'file-formats/office-preview': () =>
    import('@cardstack/base/file-formats/office-preview'),
  'file-formats/pdf-captures': () =>
    import('@cardstack/base/file-formats/pdf-captures'),
  'file-formats/pdf-viewer': () =>
    import('@cardstack/base/file-formats/pdf-viewer'),
  'file-formats/video-captures': () =>
    import('@cardstack/base/file-formats/video-captures'),
  'file-formats/video-preview': () =>
    import('@cardstack/base/file-formats/video-preview'),
  'file-menu-items': () => import('@cardstack/base/file-menu-items'),
  'flac-audio-def': () => import('@cardstack/base/flac-audio-def'),
  'flac-meta-extractor': () => import('@cardstack/base/flac-meta-extractor'),
  'font-file-def': () => import('@cardstack/base/font-file-def'),
  'font-meta-extractor': () => import('@cardstack/base/font-meta-extractor'),
  'frontmatter-field': () => import('@cardstack/base/frontmatter-field'),
  'frontmatter-kinds': () => import('@cardstack/base/frontmatter-kinds'),
  'frontmatter-parse': () => import('@cardstack/base/frontmatter-parse'),
  'gif-image-def': () => import('@cardstack/base/gif-image-def'),
  'gif-meta-extractor': () => import('@cardstack/base/gif-meta-extractor'),
  'gltf-meta-extractor': () => import('@cardstack/base/gltf-meta-extractor'),
  'gltf-model-def': () => import('@cardstack/base/gltf-model-def'),
  'gts-file-def': () => import('@cardstack/base/gts-file-def'),
  'helpers/clock': () => import('@cardstack/base/helpers/clock'),
  'helpers/country': () => import('@cardstack/base/helpers/country'),
  'helpers/currency-symbols': () =>
    import('@cardstack/base/helpers/currency-symbols'),
  'helpers/sanitized-html': () =>
    import('@cardstack/base/helpers/sanitized-html'),
  'helpers/set-background-image': () =>
    import('@cardstack/base/helpers/set-background-image'),
  'host-routes-editor': () => import('@cardstack/base/host-routes-editor'),
  'href-to': () => import('@cardstack/base/href-to'),
  'html-file-def': () => import('@cardstack/base/html-file-def'),
  'html-meta-extractor': () => import('@cardstack/base/html-meta-extractor'),
  'id3v2-parser': () => import('@cardstack/base/id3v2-parser'),
  image: () => import('@cardstack/base/image'),
  'image-animation': () => import('@cardstack/base/image-animation'),
  'image-color-profile': () => import('@cardstack/base/image-color-profile'),
  'image-file-def': () => import('@cardstack/base/image-file-def'),
  index: () => import('@cardstack/base/index'),
  'iso-bmff': () => import('@cardstack/base/iso-bmff'),
  'join-the-community': () => import('@cardstack/base/join-the-community'),
  'jpg-image-def': () => import('@cardstack/base/jpg-image-def'),
  'jpg-meta-extractor': () => import('@cardstack/base/jpg-meta-extractor'),
  'json-field': () => import('@cardstack/base/json-field'),
  'json-file-def': () => import('@cardstack/base/json-file-def'),
  'jsonl-file-def': () => import('@cardstack/base/jsonl-file-def'),
  'links-to-editor': () => import('@cardstack/base/links-to-editor'),
  'links-to-many-component': () =>
    import('@cardstack/base/links-to-many-component'),
  'llm-model': () => import('@cardstack/base/llm-model'),
  'log-file-def': () => import('@cardstack/base/log-file-def'),
  'm4a-audio-def': () => import('@cardstack/base/m4a-audio-def'),
  'm4a-meta-extractor': () => import('@cardstack/base/m4a-meta-extractor'),
  'mark-definition': () => import('@cardstack/base/mark-definition'),
  markdown: () => import('@cardstack/base/markdown'),
  'markdown-file-def': () => import('@cardstack/base/markdown-file-def'),
  'markdown-helpers': () => import('@cardstack/base/markdown-helpers'),
  'matrix-event': () => import('@cardstack/base/matrix-event'),
  'menu-items': () => import('@cardstack/base/menu-items'),
  'midi-audio-def': () => import('@cardstack/base/midi-audio-def'),
  'midi-meta-extractor': () => import('@cardstack/base/midi-meta-extractor'),
  'mov-video-def': () => import('@cardstack/base/mov-video-def'),
  'mp3-audio-def': () => import('@cardstack/base/mp3-audio-def'),
  'mp3-meta-extractor': () => import('@cardstack/base/mp3-meta-extractor'),
  'mp4-meta-extractor': () => import('@cardstack/base/mp4-meta-extractor'),
  'mp4-video-def': () => import('@cardstack/base/mp4-video-def'),
  number: () => import('@cardstack/base/number'),
  'number/components/badge-counter': () =>
    import('@cardstack/base/number/components/badge-counter'),
  'number/components/badge-metric': () =>
    import('@cardstack/base/number/components/badge-metric'),
  'number/components/badge-notification': () =>
    import('@cardstack/base/number/components/badge-notification'),
  'number/components/gauge': () =>
    import('@cardstack/base/number/components/gauge'),
  'number/components/number-input': () =>
    import('@cardstack/base/number/components/number-input'),
  'number/components/progress-bar': () =>
    import('@cardstack/base/number/components/progress-bar'),
  'number/components/progress-circle': () =>
    import('@cardstack/base/number/components/progress-circle'),
  'number/components/score': () =>
    import('@cardstack/base/number/components/score'),
  'number/components/stat': () =>
    import('@cardstack/base/number/components/stat'),
  'number/util/index': () => import('@cardstack/base/number/util/index'),
  'office-extract': () => import('@cardstack/base/office-extract'),
  'ogg-audio-def': () => import('@cardstack/base/ogg-audio-def'),
  'ogg-meta-extractor': () => import('@cardstack/base/ogg-meta-extractor'),
  ooxml: () => import('@cardstack/base/ooxml'),
  operations: () => import('@cardstack/base/operations'),
  'otf-font-def': () => import('@cardstack/base/otf-font-def'),
  passage: () => import('@cardstack/base/passage'),
  'path-specifier': () => import('@cardstack/base/path-specifier'),
  'pdf-file-def': () => import('@cardstack/base/pdf-file-def'),
  'pdf-meta-extractor': () => import('@cardstack/base/pdf-meta-extractor'),
  percentage: () => import('@cardstack/base/percentage'),
  'phone-number': () => import('@cardstack/base/phone-number'),
  'png-image-def': () => import('@cardstack/base/png-image-def'),
  'png-meta-extractor': () => import('@cardstack/base/png-meta-extractor'),
  'positioned-card': () => import('@cardstack/base/positioned-card'),
  'pptx-file-def': () => import('@cardstack/base/pptx-file-def'),
  'pptx-meta-extractor': () => import('@cardstack/base/pptx-meta-extractor'),
  'process-card': () => import('@cardstack/base/process-card'),
  'query-field-support': () => import('@cardstack/base/query-field-support'),
  realm: () => import('@cardstack/base/realm'),
  'realm-api-keys': () => import('@cardstack/base/realm-api-keys'),
  'realm-automations': () => import('@cardstack/base/realm-automations'),
  'realm-config': () => import('@cardstack/base/realm-config'),
  'realm-extension': () => import('@cardstack/base/realm-extension'),
  'realm-path': () => import('@cardstack/base/realm-path'),
  'realm-path-browser': () => import('@cardstack/base/realm-path-browser'),
  'remix-card': () => import('@cardstack/base/remix-card'),
  'render-context': () => import('@cardstack/base/render-context'),
  'resources/command-data': () =>
    import('@cardstack/base/resources/command-data'),
  'response-field': () => import('@cardstack/base/response-field'),
  'rich-markdown': () => import('@cardstack/base/rich-markdown'),
  searchable: () => import('@cardstack/base/searchable'),
  'shared-state': () => import('@cardstack/base/shared-state'),
  skill: () => import('@cardstack/base/skill'),
  'skill-frontmatter-field': () =>
    import('@cardstack/base/skill-frontmatter-field'),
  'skill-plus': () => import('@cardstack/base/skill-plus'),
  'skill-reference': () => import('@cardstack/base/skill-reference'),
  'skill-set': () => import('@cardstack/base/skill-set'),
  spec: () => import('@cardstack/base/spec'),
  'stl-meta-extractor': () => import('@cardstack/base/stl-meta-extractor'),
  'stl-model-def': () => import('@cardstack/base/stl-model-def'),
  'streaming-envelope': () => import('@cardstack/base/streaming-envelope'),
  string: () => import('@cardstack/base/string'),
  'structured-theme': () => import('@cardstack/base/structured-theme'),
  'structured-theme-variables': () =>
    import('@cardstack/base/structured-theme-variables'),
  'style-reference': () => import('@cardstack/base/style-reference'),
  'svg-image-def': () => import('@cardstack/base/svg-image-def'),
  'svg-meta-extractor': () => import('@cardstack/base/svg-meta-extractor'),
  'system-card': () => import('@cardstack/base/system-card'),
  tag: () => import('@cardstack/base/tag'),
  'text-area': () => import('@cardstack/base/text-area'),
  'text-file-def': () => import('@cardstack/base/text-file-def'),
  'text-input-validator': () => import('@cardstack/base/text-input-validator'),
  theme: () => import('@cardstack/base/theme'),
  'three-d-model-def': () => import('@cardstack/base/three-d-model-def'),
  'three-mf-def': () => import('@cardstack/base/three-mf-def'),
  'three-mf-meta-extractor': () =>
    import('@cardstack/base/three-mf-meta-extractor'),
  time: () => import('@cardstack/base/time'),
  'time/duration': () => import('@cardstack/base/time/duration'),
  'time/relative-time': () => import('@cardstack/base/time/relative-time'),
  'time/time-range': () => import('@cardstack/base/time/time-range'),
  'tool-field': () => import('@cardstack/base/tool-field'),
  'ts-file-def': () => import('@cardstack/base/ts-file-def'),
  'ts-highlight': () => import('@cardstack/base/ts-highlight'),
  'ttf-font-def': () => import('@cardstack/base/ttf-font-def'),
  typography: () => import('@cardstack/base/typography'),
  'untitled-card-title': () => import('@cardstack/base/untitled-card-title'),
  url: () => import('@cardstack/base/url'),
  vector: () => import('@cardstack/base/vector'),
  vectorizer: () => import('@cardstack/base/vectorizer'),
  'video-file-def': () => import('@cardstack/base/video-file-def'),
  'video-metadata': () => import('@cardstack/base/video-metadata'),
  'vorbis-comment-parser': () =>
    import('@cardstack/base/vorbis-comment-parser'),
  'watched-array': () => import('@cardstack/base/watched-array'),
  'wav-audio-def': () => import('@cardstack/base/wav-audio-def'),
  'wav-meta-extractor': () => import('@cardstack/base/wav-meta-extractor'),
  'webm-meta-extractor': () => import('@cardstack/base/webm-meta-extractor'),
  'webm-video-def': () => import('@cardstack/base/webm-video-def'),
  'webp-image-def': () => import('@cardstack/base/webp-image-def'),
  'webp-meta-extractor': () => import('@cardstack/base/webp-meta-extractor'),
  website: () => import('@cardstack/base/website'),
  'welcome-to-boxel': () => import('@cardstack/base/welcome-to-boxel'),
  'woff-font-def': () => import('@cardstack/base/woff-font-def'),
  'woff2-font-def': () => import('@cardstack/base/woff2-font-def'),
  workspace: () => import('@cardstack/base/workspace'),
  'xlsx-file-def': () => import('@cardstack/base/xlsx-file-def'),
  'xlsx-meta-extractor': () => import('@cardstack/base/xlsx-meta-extractor'),
  'zip-archive': () => import('@cardstack/base/zip-archive'),
  'zip-file-def': () => import('@cardstack/base/zip-file-def'),
};

// Registers on the virtual network, so every loader that shares it serves the
// bundled modules. Must run after the `@cardstack/base/` realm mapping is
// registered: a shim id resolves at registration time, and it has to land on
// the same realm URL a loader import of the id resolves to.
export function shimBundledBase(virtualNetwork: VirtualNetwork) {
  for (let [name, resolve] of Object.entries(BUNDLED_BASE_MODULES)) {
    // Each bundled module registers its own scoped-CSS specifiers as it is
    // evaluated, so this reads them only once the module has been served —
    // which is exactly when the loader asks what it consumed.
    virtualNetwork.shimAsyncModule({
      id: `@cardstack/base/${name}`,
      // A module served from the bundle resolves without touching the network,
      // so nothing about it reaches the runloop and a test settles before the
      // module has been evaluated. Naming the import to the test waiters keeps
      // `settled()` waiting for it, as it waits for the fetch this replaces.
      resolve: () => waitForPromise(resolve(), `bundled base: ${name}`),
      deps: () => scopedCSSDepsFor(name),
    });
  }
}
