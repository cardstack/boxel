import { defaultClientConditions, defineConfig } from 'vite';
import {
  extensions as _extensions,
  classicEmberSupport,
  ember,
} from '@embroider/vite';
import { babel } from '@rollup/plugin-babel';
import { readdirSync, readFileSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scopedCSS } from 'glimmer-scoped-css/rollup';

import { bundledScopedCSS } from './lib/bundled-scoped-css.mjs';
import { boxelUIChecksumPlugin } from './lib/build/boxel-ui-checksum-plugin.mjs';
import { versionStableShellReferencesPlugin } from './lib/build/version-stable-shell-references.mjs';
import { glimmerMotionSource } from '../glimmer-motion/scripts/source-resolution.mjs';

// Local HTTPS dev access: the realm-server speaks HTTPS+HTTP/2 in local
// dev (see `infra:ensure-dev-cert`), and the browser hits both Vite and
// the realm-server in the same page. Mixing schemes triggers CORS
// preflight failures ("Redirect is not allowed for a preflight
// request" when the http→https redirect runs) and mixed-content
// blocking. When the same TLS cert/key the realm-server reads via
// REALM_SERVER_TLS_CERT_FILE / _KEY_FILE is available, terminate TLS
// in Vite too so http://localhost:4200 becomes https://localhost:4200
// and both origins share the scheme. `env-vars.sh` exports those env
// vars whenever the cert exists; absent the cert, the dev stack stays
// on HTTP end-to-end and this falls through to Vite's default.
function devHttpsConfig() {
  // Env mode: Traefik terminates TLS in front of a plain-HTTP vite, so
  // we must NOT enable HTTPS here even if the TLS env vars are still
  // set (e.g. inherited from a previous standard-mode shell session,
  // or from a parent zsh that ran env-vars.sh before BOXEL_ENVIRONMENT
  // was exported). Without this guard, vite expects a TLS handshake on
  // its upstream port and Traefik's plain-HTTP proxy hits
  // "HTTP/0.9 when not allowed" → 502 Bad Gateway in the browser.
  if (process.env.BOXEL_ENVIRONMENT) return undefined;
  let certPath = process.env.REALM_SERVER_TLS_CERT_FILE;
  let keyPath = process.env.REALM_SERVER_TLS_KEY_FILE;
  if (!certPath || !keyPath) return undefined;
  try {
    return {
      cert: readFileSync(certPath),
      key: readFileSync(keyPath),
    };
  } catch {
    return undefined;
  }
}
const _devHttps = devHttpsConfig();

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const require = createRequire(import.meta.url);

// Pret UI's library modules are bundled too (app/lib/bundled-pretui.ts), and
// one of them imports base. Pret UI can't depend on base, which depends on it,
// so nothing resolves `@cardstack/base/` from packages/pretui. Host depends on
// both: resolve a Pret UI module's base import as host's own, so it reaches the
// same bundled base module.
function pretuiBaseImports() {
  let pretuiDir = path.join(__dirname, '..', 'pretui') + path.sep;
  let hostImporter = path.join(__dirname, 'app', 'app.ts');
  return {
    name: 'pretui-base-imports',
    enforce: 'pre',
    resolveId(id, importer, options) {
      if (
        id.startsWith('@cardstack/base/') &&
        importer?.split('?')[0].startsWith(pretuiDir)
      ) {
        return this.resolve(id, hostImporter, { ...options, skipSelf: true });
      }
      return null;
    },
  };
}

// Base-realm modules served from the host bundle (see shimBundledBase in
// app/lib/bundled-base.ts) import host tools as
// `@cardstack/boxel-host/tools/<name>` or
// `@cardstack/boxel-host/commands/<name>`. At runtime the virtual network
// shims those specifiers to modules under app/tools (see app/tools/index.ts),
// where a tool is registered under its bare name wherever its file sits — a
// tool in a subdirectory is registered under the bare name too. Read the real
// layout rather than assuming the directory is flat, so the bundler resolves
// every tool the runtime serves.
function hostToolAliases() {
  let root = path.join(__dirname, 'app', 'tools');
  let byName = new Map();
  let walk = (dir) => {
    for (let entry of readdirSync(dir, { withFileTypes: true })) {
      let full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      let name = entry.name.replace(/\.(gts|gjs|ts|js)$/, '');
      if (name === entry.name || name === 'index') {
        continue;
      }
      // A file directly under app/tools wins: it is what a flat specifier
      // names, and nothing deeper can be reached by that name as well.
      let existing = byName.get(name);
      if (!existing || path.dirname(full) === root) {
        byName.set(name, full);
      }
    }
  };
  walk(root);
  return [...byName].flatMap(([name, file]) =>
    ['tools', 'commands'].map((segment) => ({
      find: `@cardstack/boxel-host/${segment}/${name}`,
      replacement: file,
    })),
  );
}

// TODO: working around possible upstream problem. The app blueprint uses this
// for guiding babel, but it includes '.json' which doesn't work in babel.
const extensions = _extensions.filter((e) => e !== '.json');

// Workaround for embroider-build/embroider#2703: the embroider resolver that
// @embroider/vite pushes into optimizeDeps.rolldownOptions.plugins does not
// do extension resolution for relative requires, so postcss's
// `require('./terminal-highlight')` fails to load during dep optimization.
// This plugin runs first and adds the `.js` extension for that specific case.
const postcssTerminalHighlightResolver = {
  name: 'postcss-terminal-highlight-resolver',
  resolveId(id, importer) {
    if (
      id === './terminal-highlight' &&
      importer &&
      importer.includes('/postcss/lib/')
    ) {
      return importer.replace(/[^/]+$/, 'terminal-highlight.js');
    }
    return null;
  },
};

// resolve.alias does not apply during optimizeDeps pre-bundling, so we
// stub out Node built-ins here too. recast eagerly requires 'fs' (for a
// CLI helper we never call) and ast-types-browser's package.json has a
// "browser" field for fs that Rolldown doesn't honor. postcss requires
// 'url' for optional fileURLToPath/pathToFileURL helpers and guards
// their usage with truthy checks, so an empty module is safe.
const emptyFsPath = require.resolve('./lib/empty-fs.js');
const nodeBuiltinStubResolver = {
  name: 'node-builtin-stub-resolver',
  resolveId(id) {
    if (id === 'fs' || id === 'node:fs' || id === 'url' || id === 'node:url') {
      return emptyFsPath;
    }
    return null;
  },
};

// pnpm keeps source-map-js nested under postcss's own node_modules, so
// bare `require('source-map-js')` from postcss can't resolve from the
// host package root during optimizeDeps pre-bundling. Point rolldown at
// the actual install so it inlines the module instead of emitting a
// runtime __require that throws in the browser.
const sourceMapJsPath = require.resolve('source-map-js', {
  paths: [require.resolve('postcss/package.json')],
});
const sourceMapJsResolver = {
  name: 'source-map-js-resolver',
  resolveId(id) {
    if (id === 'source-map-js') {
      return sourceMapJsPath;
    }
    return null;
  },
};

const optimizedDepRE = /[/\\]node_modules[/\\]\.vite[/\\]deps[/\\].+\.js$/;
const optimizedDepUrlRE = /^\/node_modules\/\.vite\/deps\/.+\.js$/;

// Per-process cache so we touch each map file at most once per dev server.
const paddedMapPaths = new Set();

async function padOptimizedDepSourcemap(file) {
  if (!optimizedDepRE.test(file)) {
    return;
  }

  let mapPath = `${file}.map`;
  if (paddedMapPaths.has(mapPath)) {
    return;
  }
  paddedMapPaths.add(mapPath);

  let map;
  try {
    map = JSON.parse(await readFile(mapPath, 'utf8'));
  } catch {
    return;
  }

  if (!Array.isArray(map.sources) || map.sources.length === 0) {
    return;
  }

  let mapDir = path.dirname(mapPath);
  let sourceRoot = typeof map.sourceRoot === 'string' ? map.sourceRoot : '';
  let sourcesContent = Array.isArray(map.sourcesContent)
    ? [...map.sourcesContent]
    : [];
  let changed = false;
  for (let i = 0; i < map.sources.length; i++) {
    if (sourcesContent[i] != null) {
      continue;
    }
    // Vite refuses to hydrate sourcesContent from paths that escape the
    // optimized-dep package boundary, which is why these slots come back
    // null. We can read the file ourselves to preserve DevTools source
    // viewing for vendor code; if the read fails, fall back to an empty
    // string so the slot is at least populated and the warning stays quiet.
    let srcPath = map.sources[i];
    let resolved =
      typeof srcPath === 'string'
        ? path.resolve(mapDir, sourceRoot, srcPath)
        : null;
    let content = '';
    if (resolved) {
      try {
        content = await readFile(resolved, 'utf8');
      } catch {
        content = '';
      }
    }
    sourcesContent[i] = content;
    changed = true;
  }

  if (!changed) {
    return;
  }

  map.sourcesContent = sourcesContent;
  await writeFile(mapPath, JSON.stringify(map));
}

function quietOptimizedDepSourcemapWarnings() {
  return {
    name: 'boxel-quiet-optimized-dep-sourcemap-warnings',
    apply: 'serve',
    configureServer(server) {
      let depsDir = path.resolve(server.config.root, 'node_modules/.vite/deps');
      server.middlewares.use(async (req, _res, next) => {
        try {
          let pathname = decodeURI((req.url ?? '').split('?')[0]);
          if (optimizedDepUrlRE.test(pathname)) {
            let file = path.resolve(server.config.root, pathname.slice(1));
            if (file.startsWith(`${depsDir}${path.sep}`)) {
              await padOptimizedDepSourcemap(file);
            }
          }
        } catch {
          // This only quiets optional sourcemap hydration; never block requests.
        }
        next();
      });
    },
  };
}

// A built host links its stylesheets from index.html, so a page the realm
// server prerenders is styled before the app boots. The dev server instead
// injects each stylesheet from JavaScript, which leaves a prerendered page
// unstyled until the app takes over. This serves every stylesheet the dev
// server has compiled for a browser so far, in roughly the order it discovered
// them (not exactly the order a browser applies them), as one file
// the realm server links from a prerendered page in development. The
// prerenderer runs this same host, so by the time a page is prerendered its
// stylesheets are among them. serve-index.ts in the realm server names the
// same path.
const DEV_HOST_STYLES_PATH = '/_dev-host-styles.css';

// Hot updates change only the stylesheets the app injected, so this module,
// which the dev index.html loads, drops the linked snapshot at the first one.
// Otherwise a rule taken out of a stylesheet would stay applied.
const DEV_HOST_STYLES_RETIRE_ID = 'virtual:boxel-dev-host-styles-retire';

function devHostStyles() {
  return {
    name: 'boxel-dev-host-styles',
    apply: 'serve',
    resolveId(id) {
      return id === DEV_HOST_STYLES_RETIRE_ID ? `\0${id}` : undefined;
    },
    load(id) {
      if (id !== `\0${DEV_HOST_STYLES_RETIRE_ID}`) {
        return undefined;
      }
      return `import.meta.hot?.on('vite:beforeUpdate', () => {
  document.querySelector('link[data-boxel-dev-host-styles]')?.remove();
});
`;
    },
    transformIndexHtml() {
      return [
        {
          tag: 'script',
          attrs: {
            type: 'module',
            src: `/@id/__x00__${DEV_HOST_STYLES_RETIRE_ID}`,
          },
          injectTo: 'head',
        },
      ];
    },
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if ((req.url ?? '').split('?')[0] !== DEV_HOST_STYLES_PATH) {
          return next();
        }
        try {
          // Each stylesheet is read out of the module the dev server already
          // compiled for the browser, which carries it as a string literal.
          // Scoped stylesheets are virtual modules that resolve only from the
          // component importing them, so they can't be requested afresh.
          let sheets = [];
          for (let mod of server.environments.client.moduleGraph.idToModuleMap.values()) {
            let match = mod.transformResult?.code.match(
              /const __vite__css = ("(?:[^"\\]|\\.)*")/,
            );
            if (match) {
              sheets.push(JSON.parse(match[1]));
            }
          }
          res.setHeader('Content-Type', 'text/css');
          res.setHeader('Cache-Control', 'no-cache');
          res.setHeader('Access-Control-Allow-Origin', '*');
          res.end(sheets.join('\n'));
        } catch (e) {
          next(e);
        }
      });
    },
  };
}

// In environment mode (BOXEL_ENVIRONMENT set), scripts/vite-with-traefik.js
// exposes the public Traefik hostname via BOXEL_HOST_HOSTNAME so we can let it
// through Vite's host check (for both `vite` and `vite preview`) and tell the
// HMR client where to reconnect (dev only).
const envHostname = process.env.BOXEL_HOST_HOSTNAME;

// Test fixture images live in `public/` so the test browser can reach them at
// a root-relative URL, which also means Vite copies them into `dist/` like any
// other public asset. Nothing a deployed host serves requests them, so the
// production build removes them again instead of carrying them into every
// deploy; the development build testem runs against keeps them.
function excludeTestFixturesFromProduction(mode) {
  let outDir;
  return {
    name: 'exclude-test-fixtures-from-production',
    apply: 'build',
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
    },
    async closeBundle() {
      // Only an explicit production build drops them, so that an unrecognised
      // mode errs towards keeping them: a build that should carry the images
      // and does not fails every test that renders a realm, while an extra
      // copy costs only bytes.
      if (mode !== 'production') {
        return;
      }
      await rm(path.join(outDir, 'test-fixtures'), {
        recursive: true,
        force: true,
      });
    },
  };
}

// The kernel (kernel.html, app/kernel/) is the Boxel app's card runtime
// without the app around it, built as a second entry of this package.
// @embroider/vite builds index.html (and tests/index.html) unless the config
// takes charge of the inputs, so this adds the kernel to the inputs it set
// (an object keyed by entry name, as of @embroider/vite 1.7).
function kernelEntry() {
  return {
    name: 'boxel-kernel-entry',
    config(config) {
      let input = config.build?.rolldownOptions?.input;
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw new Error(
          'boxel-kernel-entry expected @embroider/vite to set build.rolldownOptions.input to an object of entries',
        );
      }
      input.kernel = 'kernel.html';
    },
  };
}

// Embroider fills each page's `{{content-for}}` placeholders from the entries
// it records for index.html and tests/index.html, and throws on any other
// page. The kernel takes the Boxel app's own entries, so its page carries the
// same config meta tag. 'embroider-content-for' is @embroider/vite's internal
// plugin name (1.7); if it changes, Embroider throws on kernel.html as on
// any page it has no entries for.
function withKernelContentFor(plugins) {
  return plugins.flat().map((plugin) => {
    if (plugin?.name !== 'embroider-content-for') {
      return plugin;
    }
    let transformIndexHtml = plugin.transformIndexHtml;
    return {
      ...plugin,
      transformIndexHtml(html, ctx) {
        return transformIndexHtml.call(
          this,
          html,
          ctx.path === '/kernel.html' ? { ...ctx, path: '/index.html' } : ctx,
        );
      },
    };
  });
}

export default defineConfig(({ mode }) => ({
  // Preserve function/class names. Boxel's card runtime introspects
  // `Class.name` in user-visible places — validation errors ("references
  // unknown path X on Person"), displayName fallbacks, the
  // query-field-schema checks — so mangled names break both tests and
  // production error messages. The rolldown output option preserves names
  // through Vite 8's production minifier (oxc-minifier), including classes
  // declared inside function bodies.
  //
  // We DO NOT enable esbuild here. With `esbuild: { keepNames: true }`,
  // vite routes .ts files through esbuild before rollup's babel plugin,
  // and esbuild converts class fields (`x = foo()`) into constructor
  // `__publicField(this, "x", foo())` calls. That breaks ember-concurrency's
  // async-arrow-task-transform, which only matches ClassProperty nodes.
  // Letting babel do all TypeScript handling keeps class fields intact
  // through the async-arrow transform.
  //
  // For production mode, disable Vite's built-in minifier (defaults to
  // terser, which fails to parse matrix-js-sdk's indexeddb-crypto-store
  // chunk because of Unicode identifiers like `ࢶ`) and instead use
  // rolldown's native oxc minifier via `rolldownOptions.output.minify`.
  // oxc handles the full Unicode identifier range and respects the
  // sibling `keepNames: true` so the card runtime's `Class.name`
  // introspection keeps working in production. Dev-mode builds (used by
  // test-web-assets, host tests, matrix tests, and software-factory
  // tests) skip minification entirely.
  build: {
    minify: false,
    rolldownOptions: {
      output: {
        keepNames: true,
        ...(mode === 'production' ? { minify: true } : {}),
      },
    },
  },
  // The built host is served from one origin (the configured assetsURL /
  // distURL, e.g. http://localhost:4200) while the HTML that boots it is
  // served from another origin (realm-server, e.g. http://localhost:4205).
  // Static <script>/<link> tags in index.html are rewritten to absolute
  // assetsURL by realm-server (see packages/realm-server/server.ts). But
  // Vite's runtime preload helper resolves dynamic-import chunk hrefs
  // against the document origin, so they 404 on the realm-server origin.
  // Emit a runtime expression for JS asset references so they resolve
  // against a globally-configured assets URL set by the inline bootstrap
  // script in index.html. When the global is unset (testem test runner,
  // vite dev server, any host that doesn't inject the bootstrap), fall
  // back to `/` so URLs stay root-absolute and resolve against the
  // document origin as Vite would by default.
  experimental: {
    renderBuiltUrl(filename, { hostType }) {
      if (hostType === 'js') {
        return {
          runtime: `(globalThis.__boxelAssetsURL||"/")+${JSON.stringify(filename)}`,
        };
      }
      // Leave HTML/CSS references alone (root-absolute `/assets/...`) so
      // realm-server's absolute-URL rewrite regex can prepend assetsURL.
      return undefined;
    },
  },
  resolve: {
    // glimmer-motion and @cardstack/choreo compile from their source through
    // the `developing:choreo` export condition, so neither needs building
    // first. npm consumers, which don't set it, get their built output.
    conditions: ['developing:choreo', ...defaultClientConditions],
    alias: [
      ...hostToolAliases(),
      // Bundled base modules import host library modules as
      // `@cardstack/boxel-host/lib/<name>`, the specifier app/lib/externals.ts
      // shims for the loader at runtime. Map it onto the same files so the
      // bundler resolves what the runtime serves.
      {
        find: /^@cardstack\/boxel-host\/lib\/(.*)$/,
        replacement: path.join(__dirname, 'app', 'lib', '$1'),
      },
      // The card runtime components, which externals.ts shims as
      // `@cardstack/boxel-host/components/<name>`.
      {
        find: /^@cardstack\/boxel-host\/components\/(card-container|realm-icon|broken-link)$/,
        replacement: path.join(__dirname, 'app', 'components', '$1'),
      },
      { find: 'path', replacement: require.resolve('path-browserify') },
      { find: 'stream', replacement: require.resolve('stream-browserify') },
      { find: /^util$/, replacement: require.resolve('util/') },
      // recast's main.js eagerly requires 'fs'; we stub it for the browser.
      { find: 'fs', replacement: require.resolve('./lib/empty-fs.js') },
    ],
  },
  plugins: [
    glimmerMotionSource(),
    pretuiBaseImports(),
    bundledScopedCSS(),
    scopedCSS(),
    withKernelContentFor(classicEmberSupport()),
    ember(),
    kernelEntry(),
    quietOptimizedDepSourcemapWarnings(),
    devHostStyles(),
    // extra plugins here
    babel({
      babelHelpers: 'runtime',
      extensions,
    }),
    boxelUIChecksumPlugin(__dirname),
    excludeTestFixturesFromProduction(mode),
    versionStableShellReferencesPlugin(),
  ],
  optimizeDeps: {
    exclude: ['@sqlite.org/sqlite-wasm', 'content-tag'],
    rolldownOptions: {
      plugins: [
        postcssTerminalHighlightResolver,
        nodeBuiltinStubResolver,
        sourceMapJsResolver,
      ],
    },
  },
  preview: {
    cors: true,
    headers: {
      'Cache-Control': 'no-store',
      'Document-Policy': 'js-profiling',
    },
    ...(envHostname ? { allowedHosts: [envHostname] } : {}),
    ...(_devHttps ? { https: _devHttps } : {}),
  },
  server: {
    ...(_devHttps ? { https: _devHttps } : {}),
    // Permit the JS Self-Profiling API in dev so client-telemetry's Tier-2
    // wedge stack sampling works when running the host from Vite locally.
    headers: {
      'Document-Policy': 'js-profiling',
    },
    // Pre-warm the dep optimizer at server boot so the prerender's first
    // `/_standby` navigation doesn't race a cold Vite optimize. The host
    // transitive graph is ~1000 packages, and a cold optimize routinely
    // exceeds the prerender's standby-load retry window (see
    // `STANDBY_TIMEOUT_MS` and `STANDBY_CREATION_RETRIES` in
    // packages/realm-server/prerender/page-pool.ts). HTTP readiness probes
    // against `/` only fetch the HTML shell — they never request modules,
    // so they don't kick the optimizer; only a browser-shaped navigation
    // does. Warming `./app/app.ts` here surfaces the full app graph
    // (Ember runtime, boxel-ui, plus `@embroider/virtual/compat-modules`
    // which fans out to every route, component, and template) at boot,
    // so optimization is already in flight by the time Puppeteer
    // connects. Async by design: server-ready isn't blocked, so devs
    // who don't run the prerender don't pay the cost upfront.
    warmup: {
      clientFiles: ['./app/app.ts'],
    },
    ...(envHostname && {
      allowedHosts: [envHostname],
      hmr: {
        host: envHostname,
        // The page is served by Traefik over https on :443, so the
        // HMR client must connect via wss:// on the same port. With
        // clientPort: 80, the browser opens `wss://host.<slug>.localhost:80/`
        // which Traefik's :80 entrypoint returns a 404 for — the HMR
        // WebSocket handshake fails, the prerender's standby load
        // never finishes initializing, and realm-server boot stalls
        // waiting on the prerender.
        clientPort: 443,
        protocol: 'wss',
      },
    }),
  },
}));
