import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename, join, relative } from 'path';
import { readdirSync, readFileSync, statSync } from 'fs';
import ts from 'typescript';

// Every change the realm makes to a file on disk goes through its adapter,
// and only the realm's write primitives call the adapter's methods that
// change files. Each primitive appends the write's change event in the
// write's own transaction, which `realm-history-journal-test.ts` checks
// primitive by primitive ("every primitive that changes a file leaves
// exactly one event"). This test fails when any other code calls one of
// those methods: a new code path that changes a file must go through a
// primitive, or append its own event and be added here and to that test.
//
// It reads the source rather than running it, so it covers code paths no
// test drives. It finds a call by its receiver's name, such as
// `this.#adapter.write(...)` or `realm.adapter.remove(...)`, so an adapter
// held under a name without "adapter" in it isn't seen. `stage` and
// `disposeStaged` aren't counted: a staged file carries the partial-write
// suffix, which the realm and history both treat as no part of the realm,
// until `commitStaged` moves it into place.
//
// Writers outside the realm server, such as the deploy's rsync and the
// scripts that edit realm directories with `fs`, don't use the adapter.
// They append a `scan` event instead (`realm-history-scan-test.ts`), and
// the sweep records what any of them leaves unannounced
// (`realm-history-out-of-band-test.ts`).

const MUTATING = new Set([
  'write',
  'commitStaged',
  'writeSpliced',
  'append',
  'remove',
]);

// The packages whose code runs in the realm server's process, or can hold a
// realm's adapter.
const PACKAGES = [
  'runtime-common',
  'realm-server',
  'realm-historian',
  'postgres',
];
const SKIPPED = new Set(['node_modules', 'tests', 'dist', '.test-pg-cache']);

// The calls the realm's write primitives make, by file, method and adapter
// method, one entry per call, so a second call inside a primitive fails the
// test too. `#writeSplicedUnlocked` is reached only from the batch.
const PRIMITIVES = [
  'runtime-common/realm.ts #commitBatchUnlockedInner append',
  'runtime-common/realm.ts #commitBatchUnlockedInner commitStaged',
  'runtime-common/realm.ts #commitBatchUnlockedInner remove',
  'runtime-common/realm.ts #commitBatchUnlockedInner write',
  'runtime-common/realm.ts #writeSplicedUnlocked writeSpliced',
  'runtime-common/realm.ts _deleteAllUnlocked remove',
  'runtime-common/realm.ts _deleteUnlocked remove',
];

function* sources(directory: string): Generator<string> {
  for (let name of readdirSync(directory)) {
    if (SKIPPED.has(name)) {
      continue;
    }
    let path = join(directory, name);
    if (statSync(path).isDirectory()) {
      yield* sources(path);
    } else if (/\.(ts|mts|gts)$/.test(name) && !name.endsWith('.d.ts')) {
      yield path;
    }
  }
}

// Each call of a mutating method on an adapter, once per call, as
// `<file> <enclosing method or function> <adapter method>`.
function adapterMutations(packagesRoot: string): string[] {
  let found: string[] = [];
  for (let pkg of PACKAGES) {
    for (let file of sources(join(packagesRoot, pkg))) {
      let source = ts.createSourceFile(
        file,
        readFileSync(file, 'utf8'),
        ts.ScriptTarget.Latest,
        true,
      );
      let name = relative(packagesRoot, file);
      let visit = (node: ts.Node, enclosing: string): void => {
        if (
          (ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node)) &&
          node.name
        ) {
          enclosing = node.name.getText(source);
        }
        if (
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          MUTATING.has(node.expression.name.text) &&
          /adapter/i.test(node.expression.expression.getText(source))
        ) {
          found.push(`${name} ${enclosing} ${node.expression.name.text}`);
        }
        ts.forEachChild(node, (child) => visit(child, enclosing));
      };
      visit(source, '(top level)');
    }
  }
  return found.sort();
}

module(basename(import.meta.filename), function () {
  test("only the realm's write primitives change files through its adapter", function (assert) {
    let packagesRoot = join(import.meta.dirname, '..', '..');
    assert.deepEqual(
      adapterMutations(packagesRoot),
      PRIMITIVES,
      'every call that changes a file through an adapter is in a primitive that appends a change event',
    );
  });
});
