import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { runSharedTest } from '@cardstack/runtime-common/helpers';
import hostRouteSitemapTests from '@cardstack/runtime-common/tests/host-route-sitemap-test';

module(basename(import.meta.filename), function () {
  test('hostRouteSitemap: lists each address once, never at an alias', async function (assert) {
    await runSharedTest(hostRouteSitemapTests, assert, {});
  });

  test('hostRouteSitemap: reads a field match from its list', async function (assert) {
    await runSharedTest(hostRouteSitemapTests, assert, {});
  });

  test('hostRouteSitemap: stops at the cap', async function (assert) {
    await runSharedTest(hostRouteSitemapTests, assert, {});
  });
});
