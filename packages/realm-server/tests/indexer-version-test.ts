import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename, dirname, join } from 'path';
import fsExtra from 'fs-extra';
const {
  copySync,
  ensureDirSync,
  moveSync,
  removeSync,
  symlinkSync,
  writeFileSync,
  writeJSONSync,
} = fsExtra;
import { dirSync } from 'tmp';
import { INDEXER_VERSION_INPUTS } from '@cardstack/runtime-common/indexer-version';
import { computeIndexerVersion } from '../lib/indexer-version.ts';

function write(root: string, path: string, contents: string) {
  ensureDirSync(dirname(join(root, path)));
  writeFileSync(join(root, path), contents);
}

// A checkout with one file under each input path, and files next to them
// that aren't inputs: bxl's manifest and tests, and other runtime-common code.
function makeCheckout(): string {
  let root = dirSync({ unsafeCleanup: true }).name;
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
  return computeIndexerVersion({ repoRoot: root, dependenciesOf: [] });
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
      dependenciesOf: [],
    });
    write(root, join(first, 'code.ts'), ``);
    assert.notStrictEqual(
      computeIndexerVersion({
        repoRoot: root,
        inputs: [first, ...rest],
        dependenciesOf: [],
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

  test('changes when an installed dependency of bxl changes', function (assert) {
    let root = makeCheckout();
    writeJSONSync(join(root, 'packages/bxl/package.json'), {
      name: '@cardstack/bxl',
      dependencies: { jstat: 'catalog:' },
    });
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
        dependenciesOf: ['packages/bxl'],
      });
    install('jstat@1.9.6');
    let before = version();
    install('jstat@1.9.7');
    assert.notStrictEqual(version(), before);
  });
});
