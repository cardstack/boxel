import Service from '@ember/service';

import type HostModeService from '@cardstack/host/services/host-mode-service';
import type MatrixService from '@cardstack/host/services/matrix-service';
import type OperatorModeStateService from '@cardstack/host/services/operator-mode-state-service';
import type ToolService from '@cardstack/host/services/tool-service';

// The kernel renders a card without the Boxel app around it, so it has no
// Matrix client, no app tools, no published-realm routing and no operator
// mode. The real services it reuses still inject these by name, so each is
// registered as an inert stand-in that answers the members those services
// read today (realm.ts reads the Matrix ones, boxel-connect.ts the host-mode
// ones) as a signed-out page outside host mode would. Each is typed as a
// `Pick` of the real service, so its members keep the real types. The
// reused services type their injections as the real services, so a new read
// of a member a stand-in lacks is not a type error: it reads `undefined`.
// Add that member here when a reused service starts reading it.

export class MatrixServiceStandIn
  extends Service
  implements
    Pick<
      MatrixService,
      'isLoggedIn' | 'persistedUserId' | 'userName' | 'createRealmSession'
    >
{
  readonly isLoggedIn = false;
  readonly persistedUserId = undefined;
  readonly userName = null;

  async createRealmSession(realmURL: URL): Promise<string> {
    throw new Error(
      `This page has no Matrix session, so it cannot sign in to ${realmURL.href}`,
    );
  }
}

export class ToolServiceStandIn
  extends Service
  implements Pick<ToolService, never> {}

export class HostModeServiceStandIn
  extends Service
  implements Pick<HostModeService, 'isActive' | 'hostModeOrigin'>
{
  readonly isActive = false;
  readonly hostModeOrigin = null;
}

export class OperatorModeStateServiceStandIn
  extends Service
  implements Pick<OperatorModeStateService, never> {}
