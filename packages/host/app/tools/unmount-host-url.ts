import { service } from '@ember/service';

import HostBaseTool from '../lib/host-base-tool';
import { unmountHostURLAt } from '../utils/host-urls';

import type RealmServerService from '../services/realm-server';
import type * as BaseToolModule from '@cardstack/base/command';

// Unmounts a host URL of a realm, so the realm is no longer served at that
// address. `unmountHostURLAt` says how the host URL is found.
export default class UnmountHostURLTool extends HostBaseTool<
  typeof BaseToolModule.UnmountHostURLInput,
  typeof BaseToolModule.UnmountHostURLResult
> {
  @service declare private realmServer: RealmServerService;

  static actionVerb = 'Unmount';
  description =
    'Unmount a host URL of a realm, so the realm is no longer served at that address.';

  async getInputType() {
    let commandModule = await this.loadToolModule();
    return commandModule.UnmountHostURLInput;
  }

  requireInputFields = ['realmURL', 'url'];

  protected async run(
    input: BaseToolModule.UnmountHostURLInput,
  ): Promise<BaseToolModule.UnmountHostURLResult> {
    let commandModule = await this.loadToolModule();
    let { UnmountHostURLResult } = commandModule;

    let hostURL = await unmountHostURLAt(
      this.realmServer,
      input.realmURL,
      input.url,
    );

    return new UnmountHostURLResult({
      url: hostURL.url,
      status: 'unmounted',
    });
  }
}
