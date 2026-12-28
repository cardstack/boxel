// `cardTypeSummary`: every type a realm holds, with how many of each, as a
// procedure (ADR 055 §1.1, §1.3). The work of the card type summary route
// (`GET _types`). The route serves it through `Realm.serve`, under the
// clearance the realm's Clear granted the call.
//
// The summary is read from the index, for the whole realm at once. A run that
// has staged a file or a removal in the realm is refused it (`run-staged`,
// ADR 027 §1.3): the index holds only what the realm made from its committed
// files, so the summary would count files the run no longer sees.

import type { CardTypeSummaryEntry } from '../../document-types.ts';
import { makeCardTypeSummaryDoc } from '../../document-types.ts';
import type { Clearance } from '../clearance.ts';
import { defineProcedure } from '../contract.ts';
import type { Refusal } from '../refusal-value.ts';
import type {
  RealmDescriptor,
  RealmProcedure,
  RealmProcedureHost,
} from '../procedure.ts';
import { runStagedRefusal } from './indexing-errors.ts';

export interface CardTypeSummaryInput {
  // The URL the call named, which a refusal names.
  url: string;
}

// The summary, as the route's document.
export interface CardTypeSummary {
  data: CardTypeSummaryEntry[];
}

// The summary answers for the whole realm, which no policy grant reaches, so
// the realm ACL alone decides who may read it (`RouteOptions.aclOnly`).
export const CARD_TYPE_SUMMARY: RealmDescriptor = {
  name: 'types.read',
  level: 'read',
  posture: { aclOnly: true },
};

// What the procedure reads of the realm.
type Reads = Pick<RealmProcedureHost, 'runHasStaged' | 'cardTypeSummary'>;

export const cardTypeSummary: RealmProcedure<
  CardTypeSummaryInput,
  CardTypeSummary,
  Reads
> = defineProcedure(CARD_TYPE_SUMMARY, summarize);

async function summarize(
  { url }: CardTypeSummaryInput,
  clearance: Clearance,
  host: Reads,
): Promise<CardTypeSummary | Refusal> {
  let { run } = clearance;
  if (run && (await host.runHasStaged(run))) {
    return runStagedRefusal(clearance, url, 'card type summary');
  }
  return makeCardTypeSummaryDoc(await host.cardTypeSummary());
}
