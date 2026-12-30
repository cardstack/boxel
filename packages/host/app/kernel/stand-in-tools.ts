import {
  NotAvailableInWidget,
  Tool,
  ToolContextStamp,
  type ToolContext,
  type VirtualNetwork,
} from '@cardstack/runtime-common';
import { fallbackShim } from '@cardstack/runtime-common/package-shim-handler';

import { HOST_TOOL_NAMES } from '../lib/host-tool-names';

// The tool context a card is handed in the kernel, as `toolContext` and its
// older spelling `commandContext`. Cards check that one is present before they
// show a button that runs a tool, so the kernel hands them one, and every tool
// they can build with it is a stand-in below: the button shows, and clicking
// it answers `NotAvailableInWidget`.
export const standInToolContext: ToolContext = Object.freeze({
  [ToolContextStamp]: true,
});

// A tool-shaped class whose every run is refused. It extends `Tool` so card
// code that checks `instanceof Command` or reads a tool's members sees what it
// expects; `execute` refuses before it reads its input, since there is no input
// card type to build one with.
function standInTool(name: string): typeof Tool<undefined, undefined> {
  return class NotAvailableTool extends Tool<undefined, undefined> {
    async getInputType(): Promise<undefined> {
      return undefined;
    }
    override async execute(): Promise<undefined> {
      throw new NotAvailableInWidget(`the ${name} tool`);
    }
    protected async run(): Promise<undefined> {
      throw new NotAvailableInWidget(`the ${name} tool`);
    }
  };
}

// A module that answers the stand-in class for whatever name is imported from
// it. Host tool modules export a default class and, in some modules, named
// classes (`GetCardCommand`, `SearchCardsByQueryCommand`); answering every name
// keeps each card that imports one loading without a list of each module's
// exports to keep up to date. Names the runtime probes on any object rather
// than imports (`then`, `__esModule`, `toJSON`, Object's own methods) keep their
// ordinary answers, so the module isn't taken for a promise when awaited.
const PROBED_NAMES = new Set(['then', '__esModule', 'toJSON']);

function standInToolModule(name: string): object {
  let Stand = standInTool(name);
  return new Proxy(fallbackShim(), {
    get(target, prop, receiver) {
      if (
        typeof prop !== 'string' ||
        PROBED_NAMES.has(prop) ||
        prop in Object.prototype
      ) {
        return Reflect.get(target, prop, receiver);
      }
      return Stand;
    },
  });
}

// Registers a stand-in under every host tool's name, in both spellings the app
// registers its tools under (see `shimHostTools`).
export function shimStandInTools(virtualNetwork: VirtualNetwork) {
  for (let name of HOST_TOOL_NAMES) {
    let module = standInToolModule(name);
    virtualNetwork.shimModule(`@cardstack/boxel-host/tools/${name}`, module);
    virtualNetwork.shimModule(`@cardstack/boxel-host/commands/${name}`, module);
  }
}
