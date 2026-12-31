import { service } from '@ember/service';

import HostBaseTool from '../lib/host-base-tool';
import { mountHostURLOfKind } from '../utils/host-urls';

import type RealmServerService from '../services/realm-server';
import type * as BaseToolModule from '@cardstack/base/command';

// Mounts a realm at a host URL, so the realm is also served at that address.
// `mountHostURLOfKind` says how the kind and the name give the URL.
export default class MountHostURLTool extends HostBaseTool<
  typeof BaseToolModule.MountHostURLInput,
  typeof BaseToolModule.MountHostURLResult
> {
  @service declare private realmServer: RealmServerService;

  static actionVerb = 'Mount';
  description =
    'Mount a realm at a host URL (a Boxel Space, a site name or a custom domain), so the realm is also served at that address. Visitors who are not signed in must be able to view the home page of the realm.';

  async getInputType() {
    let commandModule = await this.loadToolModule();
    return commandModule.MountHostURLInput;
  }

  requireInputFields = ['realmURL', 'kind'];

  protected async run(
    input: BaseToolModule.MountHostURLInput,
  ): Promise<BaseToolModule.MountHostURLResult> {
    let commandModule = await this.loadToolModule();
    let { MountHostURLResult } = commandModule;

    let hostURL = await mountHostURLOfKind(
      this.realmServer,
      input.realmURL,
      input.kind,
      input.name,
    );

    return new MountHostURLResult({
      hostURLId: hostURL.id,
      url: hostURL.url,
      kind: hostURL.kind,
      isCanonical: hostURL.isCanonical,
    });
  }
}
