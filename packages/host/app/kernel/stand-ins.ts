import Service from '@ember/service';

import type HostModeService from '@cardstack/host/services/host-mode-service';
import type MatrixService from '@cardstack/host/services/matrix-service';
import type OperatorModeStateService from '@cardstack/host/services/operator-mode-state-service';
import type ToolService from '@cardstack/host/services/tool-service';

import { standInToolContext } from './stand-in-tools';

// The kernel renders a card without the Boxel app around it, so it has no
// Matrix client, no app tools, no published-realm routing and no operator
// mode. The real services it reuses still inject these by name, so each is
// registered as an inert stand-in. Each one implements only the members the
// reused services read while rendering a card, typed as a `Pick` of the real
// service, so a new use of a member the stand-in lacks fails the type check
// instead of failing at run time.

export class MatrixServiceStandIn
  extends Service
  implements Pick<MatrixService, never> {}

// Its tool context is what a card is handed to build tools with; every tool a
// card can build in the kernel is a stand-in that answers
// `NotAvailableInWidget` (see `stand-in-tools.ts`).
export class ToolServiceStandIn
  extends Service
  implements Pick<ToolService, 'toolContext' | 'commandContext'>
{
  toolContext = standInToolContext;
  // Pre-rename spelling realm content still reads.
  commandContext = standInToolContext;
}

export class HostModeServiceStandIn
  extends Service
  implements Pick<HostModeService, never> {}

export class OperatorModeStateServiceStandIn
  extends Service
  implements Pick<OperatorModeStateService, never> {}
