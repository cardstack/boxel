// Request-scoped query-plan collector for realm-server.
//
// Uses Node's AsyncLocalStorage (kept in realm-server so @cardstack/runtime-common
// stays browser-safe) to collect QueryPlanObservations emitted during a search
// request and format them into the `X-Boxel-Query-Plan` diagnostic response header.

import { AsyncLocalStorage } from 'node:async_hooks';
import {
  formatQueryPlanHeader,
  setQueryPlanObserver,
  type QueryPlanObservation,
} from '@cardstack/runtime-common';

const queryPlanStorage = new AsyncLocalStorage<QueryPlanObservation[]>();
let observerInstalled = false;

function ensureObserverInstalled(): void {
  if (observerInstalled) return;
  observerInstalled = true;
  setQueryPlanObserver((obs) => {
    let list = queryPlanStorage.getStore();
    if (list) {
      list.push(obs);
    }
  });
}

export async function withQueryPlanTracking<T>(fn: () => Promise<T>): Promise<{
  result: T;
  header: string | undefined;
  observations: QueryPlanObservation[];
}> {
  ensureObserverInstalled();
  let observations: QueryPlanObservation[] = [];
  let result = await queryPlanStorage.run(observations, fn);
  let header =
    observations.length > 0 ? formatQueryPlanHeader(observations) : undefined;
  return { result, header, observations };
}
