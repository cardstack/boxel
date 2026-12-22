import { render } from '@ember/test-helpers';

import Abacus from '@cardstack/boxel-icons/abacus';
import Palette from '@cardstack/boxel-icons/palette';
import { module, test } from 'qunit';

import { AiBw, BoxelIcon, GoogleColor } from '@cardstack/boxel-ui/icons';

import { parseModuleIR } from '@cardstack/runtime-common/module-ir/parse';

import { setupRenderingTest } from '../helpers/setup';

import type { ComponentLike } from '@glint/template';

// The icon modules' authored source, read at build time. Vite compiles this
// module as ES, where `import.meta.glob` is defined; the package type-checks
// under `nodenext` as CommonJS, which rejects the syntax.
// @ts-expect-error TS1470
const SOURCES: Record<string, string> = import.meta.glob<string>(
  [
    '../../../boxel-icons/src/icons/{abacus,palette}.gts',
    '../../../boxel-ui/src/icons/{ai-bw,boxel-icon,google-color}.gts',
  ],
  { query: '?raw', import: 'default', eager: true },
);

const ICONS: [path: string, component: ComponentLike][] = [
  ['boxel-icons/src/icons/abacus.gts', Abacus],
  ['boxel-icons/src/icons/palette.gts', Palette],
  ['boxel-ui/src/icons/ai-bw.gts', AiBw],
  ['boxel-ui/src/icons/boxel-icon.gts', BoxelIcon],
  ['boxel-ui/src/icons/google-color.gts', GoogleColor],
];

module('Integration | module IR icons', function (hooks) {
  setupRenderingTest(hooks);

  for (let [path, Icon] of ICONS) {
    test(`the markup lifted from ${path} is what the browser renders`, async function (assert) {
      let ir = await parseModuleIR(
        `https://icons.example/${path}`,
        SOURCES[`../../../${path}`],
      );
      let entry = ir.exports.find((e) => e.exported === 'default');
      let markup =
        entry && 'local' in entry ? ir.icons[entry.local] : undefined;
      assert.ok(markup, 'the default export is lifted');

      await render(
        <template>
          <div data-test-icon><Icon /></div>
        </template>,
      );

      // The lifted markup is as written, so it is read back through the
      // browser's parser to compare the elements rather than the quoting.
      let lifted = document.createElement('div');
      lifted.innerHTML = markup ?? '';
      assert
        .dom('[data-test-icon] svg')
        .exists({ count: 1 }, 'the component renders one svg');
      assert.strictEqual(
        lifted.innerHTML,
        document.querySelector('[data-test-icon] svg')?.outerHTML,
      );
    });
  }
});
