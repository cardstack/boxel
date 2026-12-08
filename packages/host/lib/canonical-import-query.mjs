// Gives every dev-server module one browser URL.
//
// Vite marks an import of a file whose extension it does not know as
// JavaScript (`.gts`, `.gjs`) with an `import` query, and marks an import of a
// module that changed since the server started with a `t=<timestamp>` query.
// It writes the two in a different order depending on how it produced the
// importing module:
//
//   - a module it transforms from source gets `x.gts?import&t=<timestamp>`
//     (the import analysis plugin), and the HMR client asks for the same;
//   - a module it "soft-invalidates" — one whose own source did not change, so
//     Vite reuses the previous transform and only rewrites the timestamps of
//     its imports — gets `x.gts?t=<timestamp>&import`
//     (handleModuleSoftInvalidation in vite's server/transformRequest.ts).
//
// A browser keys its module map by URL, so those are two modules: `x.gts` is
// evaluated twice and every importer holds one of two copies of each class it
// exports. For a base module such as `card-api` that breaks every `instanceof`
// and identity check across the two halves of the graph — "the @operation
// decorator can only be used on static properties of classes that extend
// BaseDef" — and a page reload does not clear it, because the timestamps live
// in the server's module graph until it restarts.
//
// Both spellings name the same module to the server, so rewrite the second
// into the first in what the server hands out. The transform result is edited
// in place: it is the object the module graph caches, and Vite calls its own
// transformRequest directly when it pre-transforms a module's imports, so the
// cached copy is what a later browser request is answered from. The two
// spellings have the same length, which keeps the source map valid.
const TIMESTAMP_BEFORE_IMPORT = /\?t=(\d{13})&import(?=["'`&])/g;

export function canonicalImportQueryOrder(code) {
  return code.replace(TIMESTAMP_BEFORE_IMPORT, '?import&t=$1');
}

export function canonicalImportQuery() {
  return {
    name: 'boxel-canonical-import-query',
    apply: 'serve',
    configureServer(server) {
      let environment = server.environments.client;
      let transformRequest = environment.transformRequest.bind(environment);
      environment.transformRequest = async (url) => {
        let result = await transformRequest(url);
        if (result?.code) {
          result.code = canonicalImportQueryOrder(result.code);
        }
        return result;
      };
    },
  };
}
