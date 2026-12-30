import { registerDestructor } from '@ember/destroyable';
import type Owner from '@ember/owner';
import Service, { service } from '@ember/service';

import {
  NotAvailableInWidget,
  rri,
  SupportedMimeType,
  type OperationsAnswer,
  type OperationsEnvelope,
  type OperationsMethod,
  type OperationsSearch,
  type OperationsTransport,
  type SearchEntries,
  type SearchEntryWireQuery,
  type WireNode,
} from '@cardstack/runtime-common';

import { refusal } from '../lib/operations-refusal';
import { getSearchEntriesResource } from '../resources/search-entries';

import type NetworkService from '../services/network';
import type RealmService from '../services/realm';

// The kernel's stand-in for the app's operations transport
// (`services/operations.ts`), registered where a card's `operations(card)…`
// looks for one.
//
// The kernel renders cards read-only, so a batch that writes is refused with
// `NotAvailableInWidget`, before anything is sent. A batch that only reads is
// sent to the realm as a `QUERY`, as the app sends it, and a saved search runs
// through the same live search resource the app's does. None of the app
// transport's write machinery (client request ids, the optimistic ledger, the
// store's mutation locks) is needed for that, which keeps it out of the
// kernel's bundle.
export default class KernelOperationsTransport
  extends Service
  implements OperationsTransport
{
  @service declare private network: NetworkService;
  @service declare private realm: RealmService;

  constructor(owner: Owner) {
    super(owner);
    (globalThis as any)._CARDSTACK_OPERATIONS_TRANSPORT = this;
    registerDestructor(this, () => {
      if ((globalThis as any)._CARDSTACK_OPERATIONS_TRANSPORT === this) {
        delete (globalThis as any)._CARDSTACK_OPERATIONS_TRANSPORT;
      }
    });
  }

  async send(
    realmURL: string,
    method: OperationsMethod,
    envelope: OperationsEnvelope,
  ): Promise<OperationsAnswer> {
    if (method === 'POST') {
      throw new NotAvailableInWidget(describeBatch(envelope));
    }
    let response = await this.network.authedFetch(`${realmURL}_operations`, {
      method: 'POST',
      headers: {
        Accept: SupportedMimeType.BoxelOperations,
        'Content-Type': SupportedMimeType.BoxelOperations,
        // The method the realm reads as "authorized to read", spelled the way
        // every QUERY the host sends is.
        'X-HTTP-Method-Override': 'QUERY',
      },
      body: JSON.stringify(envelope),
    });
    if (!response.ok) {
      throw await refusal(response);
    }
    return (await response.json()) as OperationsAnswer;
  }

  // Nothing is created from the kernel, so there is no realm to create in.
  defaultWritableRealm(): string | undefined {
    return undefined;
  }

  search: OperationsSearch = {
    // The kernel holds realm tokens rather than a signed-in session, so it
    // can't say who the caller is: a saved search that compares against the
    // caller answers no rows, and every other saved search is unaffected.
    actor: () => undefined,
    realmFor: (identifier: string) => this.realm.realmOf(rri(identifier)),
    entries: (
      getQuery: () => SearchEntryWireQuery | undefined,
      opts?: { owner?: object },
    ): SearchEntries => getSearchEntriesResource(opts?.owner ?? this, getQuery),
  };
}

// What the refusal names: the operations the batch would have run, groups
// included.
function describeBatch(envelope: OperationsEnvelope): string {
  let names: string[] = [];
  let collect = (nodes: WireNode[]) => {
    for (let node of nodes) {
      if (node.op === 'invoke') {
        names.push(node['boxel:name']);
      } else {
        collect(node['boxel:operations']);
      }
    }
  };
  collect(envelope['boxel:operations']);
  return `the ${names.join(', ')} operation${names.length === 1 ? '' : 's'}`;
}
