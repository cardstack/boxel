import { module, test } from 'qunit';

import { VirtualNetwork } from '@cardstack/runtime-common';

const virtualRealmURL = 'https://virtual.example/realm/';
const realRealmURL = 'https://real.example/realm/';

module('Unit | VirtualNetwork response url', function () {
  // The network's fetch constructs every response, so a response carries no
  // url of its own until a layer of the network gives it one.
  test('answers a URL-mapped request under the URL the caller asked for, each time it is made', async function (assert) {
    let vn = new VirtualNetwork(
      async () => new Response('served', { status: 200 }),
    );
    vn.addURLMapping(new URL(virtualRealmURL), new URL(realRealmURL));
    let url = `${virtualRealmURL}thing`;

    let first = await vn.fetch(url);
    let second = await vn.fetch(url);

    assert.true(first.ok, 'the first request is answered');
    assert.strictEqual(first.url, url);
    assert.strictEqual(await first.text(), 'served');
    assert.true(second.ok, 'the second request is answered');
    assert.strictEqual(second.url, url);
  });
});
