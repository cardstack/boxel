import { module, test } from 'qunit';

import {
  Loader,
  VirtualNetwork,
  isNotAvailableInWidget,
  type Command,
} from '@cardstack/runtime-common';

import {
  shimStandInTools,
  standInToolContext,
} from '@cardstack/host/kernel/stand-in-tools';
import { shimCardExternals } from '@cardstack/host/lib/card-externals';
import { HOST_TOOL_NAMES } from '@cardstack/host/lib/host-tool-names';
import { shimHostTools } from '@cardstack/host/tools';

const MODULE_URL = 'http://kernel-test.example/tool-user.js';

// A card-shaped module using Boxel app tools the ways catalog cards do: a
// default import under the older `commands` spelling, and a named import under
// the current `tools` spelling.
const TOOL_USER = `
  import PatchThemeCommand from '@cardstack/boxel-host/commands/patch-theme';
  import { GetCardCommand } from '@cardstack/boxel-host/tools/get-card';
  import { Command } from '@cardstack/runtime-common';

  export function build(context) {
    return {
      patchTheme: new PatchThemeCommand(context),
      getCard: new GetCardCommand(context),
      isCommand: new PatchThemeCommand(context) instanceof Command,
    };
  }
`;

module('Unit | kernel stand-in tools', function (hooks) {
  let loader: Loader;

  hooks.beforeEach(function () {
    let virtualNetwork = new VirtualNetwork();
    shimCardExternals(virtualNetwork);
    shimStandInTools(virtualNetwork);
    virtualNetwork.mount(async (request) =>
      request.url === MODULE_URL
        ? new Response(TOOL_USER, {
            headers: { 'content-type': 'text/javascript' },
          })
        : null,
    );
    loader = new Loader(virtualNetwork.fetch, virtualNetwork.resolveImport, {
      virtualNetwork,
    });
  });

  test('a card that imports app tools loads, and running one answers NotAvailableInWidget', async function (assert) {
    let { build } = await loader.import<{
      build: (context: unknown) => {
        patchTheme: Command<undefined, undefined>;
        getCard: Command<undefined, undefined>;
        isCommand: boolean;
      };
    }>(MODULE_URL);
    let tools = build(standInToolContext);

    assert.true(tools.isCommand, 'a stand-in is a Command to card code');
    for (let [tool, name] of [
      [tools.patchTheme, 'patch-theme'],
      [tools.getCard, 'get-card'],
    ] as const) {
      try {
        await tool.execute();
        assert.ok(false, `${name} should have been refused`);
      } catch (error) {
        assert.true(
          isNotAvailableInWidget(error),
          `${name} answers NotAvailableInWidget`,
        );
        assert.strictEqual(
          (error as Error).message,
          `the ${name} tool isn't available here: open this card in Boxel to use it`,
          `the refusal names ${name}`,
        );
      }
    }
  });

  test('the kernel shims a stand-in under every name the app shims a tool under', function (assert) {
    let shimmedBy = (shim: (network: VirtualNetwork) => void) => {
      let ids: string[] = [];
      shim({
        shimModule: (id: string) => ids.push(id),
      } as unknown as VirtualNetwork);
      return [...new Set(ids)].sort();
    };
    let appIds = shimmedBy(shimHostTools);
    assert.deepEqual(shimmedBy(shimStandInTools), appIds);
    assert.strictEqual(
      appIds.length,
      HOST_TOOL_NAMES.length * 2,
      'each name in both spellings',
    );
  });
});
