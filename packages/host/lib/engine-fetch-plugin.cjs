const path = require('node:path');

// Points the unbound `fetch(…)` calls in the modules `include` accepts at the
// function `exportName` of the module at `wrapper`, which it imports by
// relative path. The realm's compiler rewrites the same calls to
// `import.meta.loader.fetch` (runtime-common/loader-plugin.ts); a module
// compiled into the host bundle is evaluated by the platform instead, so
// without this its `fetch` skips the virtual network.
//
// Only calls are rewritten, and only of a `fetch` nothing in the module
// declares: `typeof fetch` still asks about the page's, and a local `fetch`
// keeps its meaning.
module.exports = function engineFetchPlugin(babel) {
  let t = babel.types;
  return {
    name: 'engine-fetch',
    visitor: {
      Program(programPath, state) {
        let file = state.filename?.split('?')[0];
        if (!file || !state.opts.include(file)) {
          return;
        }
        let local;
        programPath.traverse({
          CallExpression(callPath) {
            let callee = callPath.get('callee');
            if (
              !callee.isIdentifier({ name: 'fetch' }) ||
              callee.scope.getBinding('fetch')
            ) {
              return;
            }
            local ??= programPath.scope.generateUidIdentifier(
              state.opts.exportName,
            );
            callee.replaceWith(t.identifier(local.name));
          },
        });
        if (!local) {
          return;
        }
        let source = path
          .relative(path.dirname(file), state.opts.wrapper)
          .split(path.sep)
          .join('/')
          .replace(/\.(gts|ts|js)$/, '');
        programPath.unshiftContainer(
          'body',
          t.importDeclaration(
            [t.importSpecifier(local, t.identifier(state.opts.exportName))],
            t.stringLiteral(source.startsWith('.') ? source : `./${source}`),
          ),
        );
      },
    },
  };
};
