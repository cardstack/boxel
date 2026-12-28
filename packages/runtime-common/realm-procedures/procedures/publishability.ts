// `publishability`: whether a realm can be published as it stands, as a
// procedure (ADR 055 §1.1, §1.3). The work of the publishability report
// (`GET _publishability`), which the route serves through `Realm.serve`,
// under the clearance the realm's Clear granted the call.
//
// The report scans the realm's indexed instances for dependencies on private
// realms and for error documents. It waits first, bounded, for the caller's
// in-flight indexing (see `RealmProcedureHost.drainForIndexReport`): a
// card+source write indexes deferred, so a report asked for straight after
// one could otherwise miss a violation that just landed. A report answered
// while indexing is still in flight says so with `meta.indexPending` and the
// `index-pending` warning, and is not publishable: the rows a pending pass
// rewrites can add a violation the scan could not see.
//
// A run that has staged a file or a removal in the realm is refused the report
// (`run-staged`, ADR 027 §1.3): the index holds only what the realm made from
// its committed files.

import type {
  PublishabilityViolation,
  PublishabilityWarningType,
} from '../../publishability.ts';
import type { Clearance } from '../clearance.ts';
import { defineProcedure } from '../contract.ts';
import type { Refusal } from '../refusal-value.ts';
import type {
  RealmDescriptor,
  RealmProcedure,
  RealmProcedureHost,
} from '../procedure.ts';
import { runStagedRefusal } from './indexing-errors.ts';

export interface PublishabilityInput {
  // The URL the call named, which a refusal names.
  url: string;
  // Answer from the index as it stands, without waiting on indexing.
  skipIndexWait: boolean;
}

// What the realm's index says about its instances, for the report.
export interface PublishabilityScan {
  // How many of the realm's instances were scanned.
  instances: number;
  // How many of them failed to index.
  errorRows: number;
  // Each instance that depends, directly or through its dependencies, on a
  // resource in a realm that isn't public.
  privateDependencyViolations: PublishabilityViolation[];
  // Each instance whose index row holds an error document.
  errorViolations: PublishabilityViolation[];
}

// The report, as the route's JSON:API document.
export interface PublishabilityReport {
  meta?: { indexPending: true };
  data: {
    type: 'realm-publishability';
    id: string;
    attributes: {
      publishable: boolean;
      realmURL: string;
      violations: PublishabilityViolation[];
      warningTypes: PublishabilityWarningType[] | undefined;
    };
  };
}

// The report answers for the whole realm at once, which no policy grant
// reaches, so the realm ACL alone decides who may read it
// (`RouteOptions.aclOnly`).
export const PUBLISHABILITY: RealmDescriptor = {
  name: 'publishability.read',
  level: 'read',
  posture: { aclOnly: true },
};

// What the procedure reads of the realm.
type Reads = Pick<
  RealmProcedureHost,
  | 'realmURL'
  | 'info'
  | 'runHasStaged'
  | 'drainForIndexReport'
  | 'publishabilityScan'
>;

export const publishability: RealmProcedure<
  PublishabilityInput,
  PublishabilityReport,
  Reads
> = defineProcedure(PUBLISHABILITY, report);

async function report(
  { url, skipIndexWait }: PublishabilityInput,
  clearance: Clearance,
  host: Reads,
): Promise<PublishabilityReport | Refusal> {
  let { run } = clearance;
  if (run && (await host.runHasStaged(run))) {
    return runStagedRefusal(clearance, url, 'publishability report');
  }
  let drainStartMs = Date.now();
  let { indexPending } = await host.drainForIndexReport({
    user: clearance.effectiveUser,
    anonymous: clearance.anonymous === true,
    skipWait: skipIndexWait,
  });
  let drainMs = Date.now() - drainStartMs;
  let realmURL = host.realmURL;
  let scan = await host.publishabilityScan();
  let { privateDependencyViolations, errorViolations } = scan;

  let warningTypes: PublishabilityWarningType[] = [];
  if (privateDependencyViolations.length > 0) {
    warningTypes.push('has-private-dependencies');
  }
  if (errorViolations.length > 0) {
    warningTypes.push('has-error-card-documents');
  }
  if (indexPending) {
    warningTypes.push('index-pending');
  }
  let publishable =
    !indexPending &&
    privateDependencyViolations.length === 0 &&
    errorViolations.length === 0;

  // Attributes a slow report to the wait or to the scan itself.
  host.info(
    `publishability for ${realmURL}: drained incremental indexing ` +
      `in ${drainMs}ms; ${scan.instances} instances scanned, ` +
      `${scan.errorRows} error rows, ` +
      `${privateDependencyViolations.length} private-dependency violations, ` +
      `publishable=${publishable} indexPending=${indexPending}`,
  );

  return {
    ...(indexPending ? { meta: { indexPending: true as const } } : {}),
    data: {
      type: 'realm-publishability',
      id: realmURL,
      attributes: {
        publishable,
        realmURL,
        violations: [...privateDependencyViolations, ...errorViolations],
        warningTypes: warningTypes.length ? warningTypes : undefined,
      },
    },
  };
}
