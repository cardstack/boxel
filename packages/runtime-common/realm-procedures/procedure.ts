import type { LocalPath, RealmPaths } from '../paths.ts';
import type { RouteDescriptor } from '../router.ts';
import type { AutomationRunCall, Kind, RequestContext } from '../realm.ts';
import type { Clearance } from './clearance.ts';
import type { Procedure, ProcedureCall } from './contract.ts';
import type {
  IndexingErrorRow,
  StaleRenderingRow,
} from './procedures/indexing-errors.ts';
import type { Refusal } from './refusal.ts';

// What a realm procedure declares about itself, beside its code: its name,
// the level it needs, and its posture, which is how it wants clearance's
// answer treated, as the route options a route registers with. A route's
// registration reads the level and the posture from here, so the two cannot
// drift apart (ADR 055 §1.2). It is the route's own descriptor shape: a
// procedure registered as a route declares the one value for both.
export type RealmDescriptor = RouteDescriptor;

// What a realm's Clear judges a call by, beyond the requester and the
// descriptor: the URL the call names, in the realm that clears it. The
// posture is the descriptor's, and the scopes of the OAuth resource a token
// was issued for are the requester's (`UserRequester.oauth.resourceScopes`).
export interface RealmTarget {
  url: string;
}

// A call to a realm procedure, as `Realm.execute` takes it: the shared
// `ProcedureCall` (`contract.ts`) whose target is the URL the call names.
export type RealmCall<I> = ProcedureCall<I, RealmTarget>;

// What a realm's procedures read of it, together (`Realm.execute` hands
// every procedure the one value). A procedure declares the members it reads
// as a `Pick` of this, and imports nothing else of the realm (ADR 055 §1.3).
export interface RealmProcedureHost {
  paths: RealmPaths;
  // The realm's entries directly under a directory, or undefined where it
  // holds no such directory (or ignores it).
  directoryEntries(
    url: URL,
  ): Promise<{ name: string; kind: Kind; path: LocalPath }[] | undefined>;
  // The paths a run staged under a directory in this realm, none for a run
  // that may only read it.
  stagedPathsUnder(run: AutomationRunCall, dir: LocalPath): Promise<string[]>;
  // The paths a run staged the removal of under a directory in this realm,
  // none for a run that may only read it.
  stagedRemovalsUnder(
    run: AutomationRunCall,
    dir: LocalPath,
  ): Promise<string[]>;
  // When a file was last written, and when it was first created, as the
  // realm records them.
  lastModified(path: LocalPath): Promise<number | undefined>;
  createdAt(path: LocalPath): Promise<number | undefined>;
  warn(message: string): void;
  // Whether the run has staged a file or a removal in this realm; never for
  // a run that may only read it.
  runHasStaged(run: AutomationRunCall): Promise<boolean>;
  // The wait a report on the realm's index takes before reading it, and
  // whether indexing was still in flight when it stopped waiting (see
  // `Realm.#drainForIndexReport`).
  drainForIndexReport(
    wait: IndexReportWait,
  ): Promise<{ indexPending: boolean }>;
  // The realm's index rows that failed to index or carry a finding, and its
  // renderings whose transient render failures used up their retries, each
  // ordered by type and URL.
  indexingErrorRows(): Promise<IndexingErrorRow[]>;
  staleRenderingRows(): Promise<StaleRenderingRow[]>;
}

// What the wait before a report on the realm's index is scoped by: `user` is
// the user the call acts as; `anonymous` is a caller that presented no
// credential, which has no pass of its own to wait on. A call with neither, a
// realm-internal dispatch, waits on every pass. `skipWait` answers from the
// index as it stands.
export interface IndexReportWait {
  user: string | undefined;
  anonymous: boolean;
  skipWait: boolean;
}

// A realm procedure, as `executeProcedure` runs it: its descriptor and its
// work, run under a realm's `Clearance` with the host it declares, a `Pick`
// of `RealmProcedureHost`. A target that isn't there is part of the result
// (`O` includes `undefined`), which each adapter words as it words a missing
// target.
export type RealmProcedure<
  I,
  O,
  H extends Partial<RealmProcedureHost> = RealmProcedureHost,
> = Procedure<I, O, Clearance, RealmDescriptor, H>;

// What a realm route served from a procedure (`Realm.serve`) reads of a
// request and writes back: the procedure's input, decoded from the request,
// and the response for its result. A refusal, from the decode or the work, is
// answered by the realm's one mapper, never here.
export interface RealmCodec<I, O> {
  // What the call is about, read from the request before Clear.
  target(request: Request): RealmTarget;
  // The rest of the input, decoded only once Clear admits the call. An input
  // that is malformed is a refusal (`invalid-input`), never a throw.
  input(request: Request): Promise<I | Refusal>;
  // The response for a result.
  encode(
    result: O,
    answering: {
      request: Request;
      requestContext: RequestContext;
      clearance: Clearance;
    },
  ): Response | Promise<Response>;
}
