import { getService } from '@universal-ember/test-support';
import { module, test } from 'qunit';

import { getField, identify } from '@cardstack/runtime-common';

import { getTypes } from '@cardstack/host/utils/file-def-attributes-extractor';

import { setupRenderingTest } from '../helpers/setup';

module('Integration | bundled base oracle', function (hooks) {
  setupRenderingTest(hooks);

  test('the loader names a class in a module it was never asked for', async function (assert) {
    let loader = getService('loader-service').loader;
    let { DocxDef } = await loader.import<any>('@cardstack/base/docx-file-def');
    let officeField = getField(DocxDef, 'officeMetadata');

    assert.deepEqual(
      identify(officeField!.card),
      {
        module: '@cardstack/base/file-formats/metadata-fields',
        name: 'OfficeMetadataField',
      },
      'OfficeMetadataField is named by the module that declares it',
    );
  });

  // The payoff. A level the loader doesn't name is indexed as an unexported
  // class, so a file tree filtering on `FileDef` shows nothing when bundling a
  // leaf def beside its parent loses the parent's name. Both are bundled here,
  // and every level is pinned: a length check would pass on a chain whose
  // middle names the wrong module.
  test('an adoption chain stays whole when parent and leaf are both bundled', async function (assert) {
    let loader = getService('loader-service').loader;
    let { PngDef } = await loader.import<any>('@cardstack/base/png-image-def');

    assert.deepEqual(
      getTypes(PngDef).map((t: any) => `${t.module}#${t.name}`),
      [
        '@cardstack/base/png-image-def#PngDef',
        '@cardstack/base/image-file-def#RasterImageDef',
        '@cardstack/base/card-api#ImageDef',
        '@cardstack/base/card-api#FileDef',
        '@cardstack/base/card-api#BaseDef',
      ],
      'every level names the module that declares it',
    );
  });

  // A module that re-exports a class it did not declare must not take the
  // credit for it, whichever module the loader was asked for first.
  // `image-file-def` is that shape — `import { ImageDef } from './card-api';
  // export { ImageDef }; export default ImageDef;` — and it is bundled here.
  // The identity is compiled into the class where it is declared, so loading
  // it through the re-exporter cannot change it.
  test('a re-exporter does not take the credit for a class it borrows', async function (assert) {
    let loader = getService('loader-service').loader;
    let { ImageDef } = await loader.import<any>(
      '@cardstack/base/image-file-def',
    );

    assert.deepEqual(
      identify(ImageDef),
      { module: '@cardstack/base/card-api', name: 'ImageDef' },
      'the ref names card-api, though the class was loaded through image-file-def',
    );
  });
});
