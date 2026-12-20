// The realm's dependency reports, as procedures (ADR 055 §1.1, §1.3): the
// work of `GET _dependencies` (`dependencies`), which reports what the index
// rows for a resource depend on, and of `GET _card-dependencies`
// (`cardDependencies`), which reports what a card's instance depends on. Code
// mode reads both. The routes serve them through `Realm.serve`, under the
// clearance the realm's Clear granted the call.
//
// Each names the resource it reports on in its `url` parameter, which a call
// without one is refused for (`invalid-input`). A run's report on a path it
// staged, or on one whose index rows depend on a file it staged, is answered
// as what it meets there (`StagedRendering`): the index holds only what the
// realm made from the committed files.

import { ensureTrailingSlash } from '../../paths.ts';
import type { Clearance } from '../clearance.ts';
import { defineProcedure } from '../contract.ts';
import type { Refusal } from '../refusal-value.ts';
import type {
  DependencyRow,
  RealmDescriptor,
  RealmProcedure,
  RealmProcedureHost,
} from '../procedure.ts';
import { invalidInput } from '../work-refusal.ts';
import { dependencyPathsOf, type StagedRendering } from './staged-rendering.ts';

export interface DependenciesInput {
  // The resource the report is about, from the `url` parameter.
  href: string | undefined;
  // The `type` parameter: the index row type to report on, or with an
  // `-error` suffix, only that type's rows that failed.
  type: string | undefined;
  // Answer from the index as it stands, without waiting on indexing.
  skipIndexWait: boolean;
}

export interface DependenciesReport {
  meta?: { indexPending: true };
  data: {
    type: 'dependencies';
    id: string;
    attributes: {
      canonicalUrl: string;
      realmUrl: string;
      entryType: string;
      hasError: boolean;
      dependencies: string[];
    };
  }[];
}

export interface CardDependenciesInput {
  // The card the report is about, from the `url` parameter.
  href: string | undefined;
}

// What a run's report meets at a path it staged something for, beside the
// URL it was asked about, which the answer names.
export interface StagedReport {
  kind: 'staged';
  staged: StagedRendering;
  href: string;
}

export type DependenciesRead =
  | StagedReport
  | { kind: 'report'; report: DependenciesReport };

export type CardDependenciesRead =
  | StagedReport
  // The index has no instance for the URL.
  | { kind: 'missing' }
  | { kind: 'report'; dependencies: string[] };

// Both reports analyze the realm's modules for code mode, which a caller
// works in only with the realm's own read, so the realm ACL alone decides who
// may read them (`RouteOptions.aclOnly`).
export const DEPENDENCIES: RealmDescriptor = {
  name: 'dependencies.read',
  level: 'read',
  posture: { aclOnly: true },
};

export const CARD_DEPENDENCIES: RealmDescriptor = {
  name: 'card-dependencies.read',
  level: 'read',
  posture: { aclOnly: true },
};

type Reads = Pick<
  RealmProcedureHost,
  | 'paths'
  | 'toURL'
  | 'stagedRendering'
  | 'drainForIndexReport'
  | 'dependencyRows'
>;

type CardReads = Pick<
  RealmProcedureHost,
  'paths' | 'toURL' | 'stagedRendering' | 'cardDependencies'
>;

export const dependencies: RealmProcedure<
  DependenciesInput,
  DependenciesRead,
  Reads
> = defineProcedure(DEPENDENCIES, report);

export const cardDependencies: RealmProcedure<
  CardDependenciesInput,
  CardDependenciesRead,
  CardReads
> = defineProcedure(CARD_DEPENDENCIES, reportCard);

// What a run meets at the resource a report names, or undefined for a call
// that isn't a run's and for one that depends on nothing the run staged.
async function stagedReport(
  clearance: Clearance,
  host: Pick<RealmProcedureHost, 'paths' | 'toURL' | 'stagedRendering'>,
  href: string,
): Promise<StagedReport | undefined> {
  let { run } = clearance;
  if (!run) {
    return undefined;
  }
  let paths = dependencyPathsOf(host.paths, (h) => host.toURL(h), href);
  if (!paths) {
    return undefined;
  }
  let staged = await host.stagedRendering(run, paths);
  return staged ? { kind: 'staged', staged, href } : undefined;
}

async function report(
  { href, type, skipIndexWait }: DependenciesInput,
  clearance: Clearance,
  host: Reads,
): Promise<DependenciesRead | Refusal> {
  if (href === undefined) {
    return invalidInput(
      clearance,
      'The request is missing the url query parameter',
    );
  }
  let wantsErrorOnly = type?.endsWith('-error') ?? false;
  let normalizedType = wantsErrorOnly ? type?.replace(/-error$/, '') : type;
  let acceptedTypes = normalizedType ? [normalizedType] : ['instance', 'file'];
  let staged = await stagedReport(clearance, host, href);
  if (staged) {
    return staged;
  }
  // The answer comes after the caller's own indexing settles, so a module
  // edit that adds an import is reflected in the rows of the cards that load
  // it, as with the publishability report. See `drainForIndexReport` for how
  // long it waits and what `meta.indexPending` says.
  let { indexPending } = await host.drainForIndexReport({
    user: clearance.effectiveUser,
    anonymous: clearance.anonymous === true,
    skipWait: skipIndexWait,
  });
  let rows: DependencyRow[] = await host.dependencyRows({
    url: href,
    types: acceptedTypes,
    errorsOnly: wantsErrorOnly,
  });
  return {
    kind: 'report',
    report: {
      ...(indexPending ? { meta: { indexPending: true } } : {}),
      data: rows.map((row) => ({
        type: 'dependencies',
        id: row.url,
        attributes: {
          canonicalUrl: row.url,
          realmUrl: ensureTrailingSlash(row.realmURL),
          entryType: row.type,
          hasError: row.hasError,
          dependencies: row.deps,
        },
      })),
    },
  };
}

async function reportCard(
  { href }: CardDependenciesInput,
  clearance: Clearance,
  host: CardReads,
): Promise<CardDependenciesRead | Refusal> {
  if (href === undefined) {
    return invalidInput(
      clearance,
      'The request body is missing the url parameter',
    );
  }
  let staged = await stagedReport(clearance, host, href);
  if (staged) {
    return staged;
  }
  try {
    return {
      kind: 'report',
      dependencies: await host.cardDependencies(new URL(href)),
    };
  } catch (e) {
    // A URL that doesn't parse, or one the index holds no instance for.
    if (e instanceof Error) {
      return { kind: 'missing' };
    }
    throw e;
  }
}
