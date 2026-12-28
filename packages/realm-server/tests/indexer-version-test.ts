import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename, dirname, join, relative, resolve, sep } from 'path';
import { fileURLToPath } from 'url';
import fsExtra from 'fs-extra';
const {
  copySync,
  ensureDirSync,
  existsSync,
  moveSync,
  readdirSync,
  readFileSync,
  removeSync,
  statSync,
  symlinkSync,
  writeFileSync,
  writeJSONSync,
} = fsExtra;
import { dirSync } from 'tmp';
import ts from 'typescript';
import { Preprocessor } from 'content-tag';
import {
  CODEMOD_VERSION_INPUTS,
  INDEXER_VERSION_ICON_MODULES,
  INDEXER_VERSION_INPUTS,
  INDEXER_VERSION_OPERATION_LOWERING,
  INDEXER_VERSION_PACKAGES,
  INDEXER_VERSION_UNHASHED_IMPORTS,
} from '@cardstack/runtime-common/indexer-version';
import {
  computeCodemodVersion,
  computeIndexerVersion,
} from '../lib/indexer-version.ts';

function write(root: string, path: string, contents: string) {
  ensureDirSync(dirname(join(root, path)));
  writeFileSync(join(root, path), contents);
}

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));

// A checkout with one file under each input path, and files next to them
// that aren't inputs: bxl's manifest and tests, and other runtime-common code.
// It sits under a dot-directory, which only files inside an input path are
// left out for.
function makeCheckout(): string {
  let root = join(dirSync({ unsafeCleanup: true }).name, '.checkout');
  for (let input of INDEXER_VERSION_INPUTS) {
    write(root, join(input, 'nested', 'code.ts'), `export const a = 1;`);
  }
  writeJSONSync(join(root, 'packages/bxl/package.json'), {
    name: '@cardstack/bxl',
    version: '1.0.0',
  });
  write(root, 'packages/bxl/tests/compiler-test.ts', `test();`);
  write(root, 'packages/runtime-common/realm.ts', `export class Realm {}`);
  write(root, 'packages/host/app/app.ts', `export default 1;`);
  return root;
}

// What the realm server and worker compute, over the checkout's files only.
function versionOf(root: string): string {
  return computeIndexerVersion({ repoRoot: root, packages: [] });
}

module(basename(import.meta.filename), function () {
  test('is short hex, and the same each time for this checkout', function (assert) {
    let version = computeIndexerVersion();
    assert.true(/^[0-9a-f]{16}$/.test(version), 'short hex');
    assert.strictEqual(computeIndexerVersion(), version, 'stable');
  });

  test('changes when any file under an input path changes', function (assert) {
    let root = makeCheckout();
    for (let input of INDEXER_VERSION_INPUTS) {
      let before = versionOf(root);
      write(root, join(input, 'nested', 'code.ts'), `export const a = 2;`);
      assert.notStrictEqual(versionOf(root), before, `an edit under ${input}`);
    }
  });

  test('changes when a file under an input path is added or renamed', function (assert) {
    let root = makeCheckout();
    let input = INDEXER_VERSION_INPUTS[0];
    let before = versionOf(root);
    write(root, join(input, 'added.ts'), ``);
    let afterAdd = versionOf(root);
    assert.notStrictEqual(afterAdd, before, 'an empty new file');
    moveSync(join(root, input, 'added.ts'), join(root, input, 'renamed.ts'));
    assert.notStrictEqual(versionOf(root), afterAdd, 'a rename');
  });

  test('changes when an input path that did not exist is created', function (assert) {
    let root = makeCheckout();
    let [first, ...rest] = INDEXER_VERSION_INPUTS;
    removeSync(join(root, first));
    let before = computeIndexerVersion({
      repoRoot: root,
      inputs: [first, ...rest],
      packages: [],
    });
    write(root, join(first, 'code.ts'), ``);
    assert.notStrictEqual(
      computeIndexerVersion({
        repoRoot: root,
        inputs: [first, ...rest],
        packages: [],
      }),
      before,
    );
  });

  test('stays the same when a file outside the input paths changes', function (assert) {
    let root = makeCheckout();
    let before = versionOf(root);
    writeJSONSync(join(root, 'packages/bxl/package.json'), {
      name: '@cardstack/bxl',
      version: '1.1.0',
    });
    write(root, 'packages/bxl/tests/compiler-test.ts', `test(); test();`);
    write(root, 'packages/runtime-common/realm.ts', `export class Realm2 {}`);
    write(root, 'packages/host/app/app.ts', `export default 2;`);
    let input = INDEXER_VERSION_INPUTS[0];
    write(root, join(input, '.DS_Store'), `finder`);
    write(root, join(input, 'node_modules/dep/index.js'), `installed`);
    assert.strictEqual(versionOf(root), before);
  });

  test('is the same for two copies of one build at different paths', function (assert) {
    // The realm server and the worker are separate images built from one
    // commit, so they see the same files under different roots.
    let root = makeCheckout();
    let copy = join(dirSync({ unsafeCleanup: true }).name, 'elsewhere');
    copySync(root, copy);
    assert.strictEqual(versionOf(copy), versionOf(root));
  });

  test('changes when an installed package it imports changes', function (assert) {
    let root = makeCheckout();
    // pnpm's layout: the store entry's directory name carries the version,
    // and the package links to it from its own node_modules.
    let install = (storeName: string) => {
      let dir = join(
        root,
        'node_modules/.pnpm',
        storeName,
        'node_modules/jstat',
      );
      ensureDirSync(dir);
      writeJSONSync(join(dir, 'package.json'), { name: 'jstat' });
      let link = join(root, 'packages/bxl/node_modules/jstat');
      ensureDirSync(dirname(link));
      removeSync(link);
      symlinkSync(dir, link, 'dir');
    };
    let version = () =>
      computeIndexerVersion({
        repoRoot: root,
        packages: [{ from: 'packages/bxl', names: ['jstat'] }],
      });
    install('jstat@1.9.6');
    let before = version();
    install('jstat@1.9.7');
    assert.notStrictEqual(version(), before);
  });

  test("the codemod's version changes with its own files and with the indexer version, which its files leave alone", function (assert) {
    let root = makeCheckout();
    let [input] = CODEMOD_VERSION_INPUTS;
    write(root, join(input, 'code.ts'), `export const a = 1;`);
    let indexer = versionOf(root);
    let before = computeCodemodVersion(indexer, root);

    write(root, join(input, 'code.ts'), `export const a = 2;`);

    assert.notStrictEqual(computeCodemodVersion(indexer, root), before);
    assert.strictEqual(versionOf(root), indexer);
    assert.notStrictEqual(
      computeCodemodVersion('another', root),
      computeCodemodVersion(indexer, root),
    );
  });

  test('refuses a symlink under an input path', function (assert) {
    let root = makeCheckout();
    write(root, 'elsewhere/code.ts', ``);
    symlinkSync(
      join(root, 'elsewhere/code.ts'),
      join(root, INDEXER_VERSION_INPUTS[0], 'link.ts'),
    );
    assert.throws(() => versionOf(root), /can't hash the symlink/);
  });

  test('covers bxl, the Module IR parser, the definition resolver, the translator, the Node indexer and the icons', function (assert) {
    for (let path of [
      'packages/bxl/src',
      'packages/runtime-common/module-ir',
      'packages/runtime-common/definition-resolver',
      'packages/runtime-common/translator',
      'packages/runtime-common/node-indexer',
      'packages/boxel-icons/src/icons',
      'packages/boxel-ui/src/icons',
      'packages/boxel-ui/src/icons.gts',
    ]) {
      assert.true(INDEXER_VERSION_INPUTS.includes(path), path);
      assert.true(existsSync(join(repoRoot, path)), `${path} exists`);
    }
  });

  // A file under an input that runs code the hash doesn't cover would let
  // that code change without changing the version.
  test('the inputs import only code the hash covers', function (assert) {
    let packages = new Set(INDEXER_VERSION_PACKAGES.flatMap((p) => p.names));
    let inputs = [...INDEXER_VERSION_INPUTS, ...CODEMOD_VERSION_INPUTS];
    let inInputs = (path: string) =>
      inputs.some((input) => path === input || path.startsWith(`${input}/`));
    let uncovered: string[] = [];
    let uncoveredByLowering = new Set<string>();
    for (let input of inputs) {
      let path = join(repoRoot, input);
      if (
        !existsSync(path) ||
        // Read as source, never run.
        INDEXER_VERSION_ICON_MODULES.includes(input)
      ) {
        continue;
      }
      let isLowering = INDEXER_VERSION_OPERATION_LOWERING.includes(input);
      let files = statSync(path).isFile()
        ? [path]
        : readdirSync(path, { recursive: true, withFileTypes: true })
            .filter((e) => e.isFile())
            .map((e) => join(e.parentPath, e.name))
            .filter((file) => !file.includes(`${sep}node_modules${sep}`));
      files = files.filter((file) => /\.(m?[jt]s|gts|gjs)$/.test(file));
      for (let file of files) {
        for (let specifier of runtimeSpecifiers(file)) {
          let covered;
          let imported = specifier;
          if (specifier === undefined) {
            uncovered.push(
              `${relative(repoRoot, file)} has a dynamic import whose specifier isn't a string literal`,
            );
            continue;
          } else if (specifier.startsWith('node:')) {
            covered = true;
          } else if (specifier.startsWith('.')) {
            imported = relative(repoRoot, resolve(dirname(file), specifier))
              .split(sep)
              .join('/');
            covered = inInputs(imported);
          } else if (packageName(specifier) === '@cardstack/bxl') {
            covered = inInputs('packages/bxl/src');
          } else {
            covered = packages.has(packageName(specifier));
          }
          if (!covered && isLowering) {
            uncoveredByLowering.add(imported!);
          } else if (!covered) {
            uncovered.push(`${relative(repoRoot, file)} imports ${specifier}`);
          }
        }
      }
    }
    assert.deepEqual(uncovered, []);
    assert.deepEqual(
      [...uncoveredByLowering].sort(),
      [...INDEXER_VERSION_UNHASHED_IMPORTS].sort(),
      'what lowering imports and the hash leaves out is listed',
    );
  });
});

// The specifiers a file loads at run time, read from its syntax tree: static
// imports and re-exports other than type-only ones, side-effect imports, and
// dynamic imports. A dynamic import whose specifier isn't a string literal is
// `undefined`, since nothing can say what it loads.
function runtimeSpecifiers(file: string): (string | undefined)[] {
  let source = readFileSync(file, 'utf8');
  if (/\.g[jt]s$/.test(file)) {
    source = new Preprocessor().process(source, { filename: file }).code;
  }
  let sourceFile = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    false,
    /\.m?js$|\.gjs$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS,
  );
  let specifiers = new Set<string | undefined>();
  let visit = (node: ts.Node) => {
    if (
      ts.isImportDeclaration(node) &&
      !node.importClause?.isTypeOnly &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      specifiers.add(node.moduleSpecifier.text);
    } else if (
      ts.isExportDeclaration(node) &&
      !node.isTypeOnly &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      specifiers.add(node.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword
    ) {
      let [arg] = node.arguments;
      specifiers.add(arg && ts.isStringLiteralLike(arg) ? arg.text : undefined);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return [...specifiers];
}

function packageName(specifier: string): string {
  let parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}
