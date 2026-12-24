import { module, test } from 'qunit';

import { IconButton as BaseIconButton } from '@cardstack/base/components/icon-button';
import { IconButton as PretUIIconButton } from '@cardstack/pretui/components/icon-button';

import { IconButton } from './icon-button';

module('local-mode relative imports', function () {
  test('a relative import loads the workspace source', function (assert) {
    assert.strictEqual(
      IconButton,
      'workspace source',
      './icon-button is the file beside this one, not the bundled Pret UI module',
    );
  });

  test("a base module's Pret UI import loads the CLI's copy", function (assert) {
    assert.strictEqual(
      typeof BaseIconButton,
      'function',
      'base re-exports the Pret UI component',
    );
    assert.strictEqual(
      PretUIIconButton,
      BaseIconButton,
      'an import by the Pret UI prefix is the same component',
    );
  });
});
