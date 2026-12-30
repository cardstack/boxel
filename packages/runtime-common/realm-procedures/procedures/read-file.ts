// `readFile` and `headFile`: a file's stored bytes, and the headers their read
// sends, as procedures (ADR 055 §1.1, §1.3). The work of the card+source read
// (`GET` with `application/vnd.card+source`) and of its `HEAD`, and of the
// hashed stylesheet serve, which answers a source read of a stylesheet's URL
// on its path alone. The routes serve them through `Realm.serve`, and `/mcp`'s
// in-process access runs `readFile` through `Realm.execute`, each under the
// clearance the realm's Clear granted the call, so both give one answer for
// one requester (ADR 057 §1.1).
//
// Clear judges a read by its posture, which depends on the path it names: a
// file's bytes are what a `readSource` grant can reach, the realm's root names
// no file, the permissions path asks for administer, and a stylesheet goes
// with the markup that references it. Each of those is its own procedure value
// with its own descriptor (ADR 055 §1.2), picked from the path alone, before
// Clear: `readFileFor` gives the HTTP choice, and `connectorReadFor` gives
// `/mcp`'s, which differs from it only at the permissions path (ADR 057 §1.1).
//
// The read answers a run from what it staged, resolves a name with no
// executable extension among the files the caller may be redirected to, and
// reads the bytes through the `readSource` operation, whose policy gate
// decides what a caller the ACL declined may see. What stays HTTP-shaped
// belongs to the route's codec (ADR 055 §1.1): the source cache, the
// validator a conditional request is answered from, and every header. The
// codec reaches into the read at the one point the cache needs, through the
// `SourceReadShortcut` it puts in the input: once a run's staged files are
// ruled out, and before the stored bytes are read.
//
// What isn't there is a result, not a refusal, which each adapter words.

import {
  ANONYMOUS_BYTES_READ,
  ANONYMOUS_CAPTURE,
  ANONYMOUS_STYLESHEET,
} from '../../anonymous-admission.ts';
import type { AnonymousRequest } from '../../card-operations/anonymous-request.ts';
import type { OperationSourceResult } from '../../card-operations/types.ts';
import {
  executableExtensions,
  hasExecutableExtension,
} from '../../executable-extensions.ts';
import {
  isCaptureServingPath,
  isPartialWritePath,
  type LocalPath,
} from '../../paths.ts';
import type { FileRef } from '../../realm.ts';
import {
  SCOPED_CSS_SERVING_PREFIX,
  isHashedScopedCSSRequest,
  parseScopedCSSRequest,
  scopedCSSInjectorSource,
} from '../../scoped-css.ts';
import { refusalOfWork, type Clearance } from '../clearance.ts';
import { defineProcedure } from '../contract.ts';
import {
  PERMISSIONS_PATH,
  PERMISSIONS_PATH_HEAD,
  PERMISSIONS_PATH_READ,
} from '../permissions-path.ts';
import type {
  RealmDescriptor,
  RealmProcedure,
  RealmProcedureHost,
} from '../procedure.ts';
import type { Refusal } from '../refusal.ts';

// A file's stored bytes are what a `readSource` grant opens, so the read of
// one consumes the ACL's outcome: a caller the ACL declined is handed to the
// realm's policy, whose gate decides the read, and a caller who isn't signed
// in is admitted where the policy opens `readSource` to one.
export const READ_FILE: RealmDescriptor = {
  name: 'source.read',
  level: 'read',
  posture: { consumesCoarseOutcome: true, anonymous: ANONYMOUS_BYTES_READ },
};

// The read's `HEAD`. The ACL lets every `HEAD` through, so Clear asks the read
// question for it (`RouteOptions.headAsksRead`), admitting the callers the
// read admits and giving everyone else the discovery answer. A realm-internal
// dispatch, which the ACL does not judge, is not asked.
export const HEAD_FILE: RealmDescriptor = {
  name: 'source.head',
  level: 'read',
  posture: {
    consumesCoarseOutcome: true,
    anonymous: ANONYMOUS_BYTES_READ,
    headAsksRead: { anonymous: ANONYMOUS_BYTES_READ, skipsRealmInternal: true },
  },
};

// A path ending in `/`, the realm's root or any directory, names no file, so no
// grant reaches it: the read of it is coarse read only
// (`RouteOptions.coarseReadOnly`), and a caller the ACL does not let read the
// realm is refused as the ACL refused them.
export const READ_DIRECTORY_PATH: RealmDescriptor = {
  name: 'source.read',
  level: 'read',
  posture: { coarseReadOnly: true },
};
export const HEAD_DIRECTORY_PATH: RealmDescriptor = {
  name: 'source.head',
  level: 'read',
  posture: { coarseReadOnly: true },
};

// The hashed stylesheet serve, a `GET` only. A stylesheet goes with the markup
// that references it, so it consumes the ACL's outcome and serves every caller
// the realm's policy judges, without asking the gate, and applies the archived
// seal itself where it would serve one.
export const READ_SCOPED_CSS: RealmDescriptor = {
  name: 'stylesheet.serve',
  level: 'read',
  posture: {
    consumesCoarseOutcome: true,
    appliesArchivedSeal: true,
    anonymous: ANONYMOUS_STYLESHEET,
  },
};

// The paths a source read reaches that no file serve answers, each judged as
// the realm's dispatch on that path judges it: the capture serve, a `GET`
// only, and a file the realm is part way through writing, which is never
// served. Over HTTP the capture serve answers its path with a capture
// (`capture` is its own `RealmAccess` call); a source read of either finds
// nothing.
//
// The capture serve consumes the ACL's outcome, so a caller who isn't signed
// in reaches it wherever the realm's policy opens `read` to such callers, and
// a signed-in caller the ACL refuses reaches it wherever the realm names a
// policy. It serves anyone the ACL declined only a card's capture drawn as a
// visitor who isn't signed in, which exists only for a card a grant opens to
// such visitors, and nothing to a signed-in caller (see
// `Realm.serveCapture`).
export const CAPTURE_SERVE: RealmDescriptor = {
  name: 'capture.serve',
  level: 'read',
  posture: { consumesCoarseOutcome: true, anonymous: ANONYMOUS_CAPTURE },
};
export const PARTIAL_WRITE_PATH_READ: RealmDescriptor = {
  name: 'partial-write-path.read',
  level: 'read',
  posture: {},
};
export const PARTIAL_WRITE_PATH_HEAD: RealmDescriptor = {
  name: 'partial-write-path.head',
  level: 'read',
  posture: { coarseReadOnly: true },
};

export interface ReadFileInput {
  // The file's URL, in the realm the clearance is for.
  url: string;
  // The caller's own handle on the call, echoed on what the read reports.
  clientRequestId: string;
  // The read wants the metadata alone (a `HEAD` the route sends no body for,
  // and serves from no cache).
  headersOnly?: true;
  // The HTTP route's way into the read, between a run's staged files and the
  // stored bytes. `/mcp` passes none.
  shortcut?: SourceReadShortcut;
}

// The HTTP route's part of the read (ADR 055 §1.1): its source cache, which
// answers a name from what an earlier read of it found, and keeps what this
// one finds. `may` says whether this caller may be answered from it and fill
// it: never a caller the ACL declined, whom only the gated read answers.
// `name` is the path the read was asked for, which the cache is keyed on.
export interface SourceReadShortcut {
  answer(asked: {
    name: LocalPath;
    read: () => Promise<StoredRead>;
    may: boolean;
  }): Promise<StoredRead | { kind: 'cached' }>;
}

// What reading the stored bytes found: nothing; another name the asked-for
// one resolves to, which a reader is redirected to; or the file, with the
// handle the name resolved to and what the `readSource` operation read of it.
export type StoredRead =
  | { kind: 'missing' }
  | { kind: 'redirect'; to: LocalPath }
  | { kind: 'file'; handle: FileRef; source: OperationSourceResult };

// What `readFile` and `headFile` answer: a run's own staged file; nothing the
// run sees at the path; another name the run sees, which it is redirected to;
// a realm whose policy did not compile, for a caller the policy is judging
// (a result rather than a thrown `ProcedureFailure`, so that each adapter
// keeps its own wording of it: the HTTP route's 500 titled "Policy
// unavailable", as every operation words it, and `/mcp`'s `unavailable`);
// what reading the stored bytes found; or the source cache's answer, which
// only the route's codec reads.
export type FileRead =
  | { kind: 'staged'; path: LocalPath; content: Uint8Array<ArrayBuffer> }
  | { kind: 'run-missing' }
  | { kind: 'run-redirect'; to: LocalPath }
  | { kind: 'policy-unavailable' }
  | StoredRead
  | { kind: 'cached' };

// What `readScopedCSS` answers: the module that injects the stylesheet, or
// nothing where this realm holds no stylesheet with the hash.
export type ScopedCSSRead = { kind: 'stylesheet'; source: string } | undefined;

// Who a read is run for, as the `readSource` operation takes it.
export interface SourceReader {
  actor: string;
  clientRequestId: string;
  coarseDeclined?: true;
  anonymousRequest?: AnonymousRequest;
  headersOnly?: true;
}

// What the procedures read of the realm.
type Reads = Pick<
  RealmProcedureHost,
  | 'paths'
  | 'stagedFile'
  | 'runSees'
  | 'policyUncompilable'
  | 'findFile'
  | 'readStoredSource'
>;

export const readFile: RealmProcedure<ReadFileInput, FileRead, Reads> =
  defineProcedure(READ_FILE, read);
export const headFile: RealmProcedure<ReadFileInput, FileRead, Reads> =
  defineProcedure(HEAD_FILE, read);
export const readDirectoryPath: RealmProcedure<ReadFileInput, FileRead, Reads> =
  defineProcedure(READ_DIRECTORY_PATH, read);
export const headDirectoryPath: RealmProcedure<ReadFileInput, FileRead, Reads> =
  defineProcedure(HEAD_DIRECTORY_PATH, read);
// The same read, at the level an HTTP request to the realm's permissions path
// asks for (ADR 055 §1.2). Only route choice serves it: `/mcp` names a file,
// never an endpoint's URL, and reads it at its own level (ADR 057 §1.1).
export const readPermissionsPathFile: RealmProcedure<
  ReadFileInput,
  FileRead,
  Reads
> = defineProcedure(PERMISSIONS_PATH_READ, read);
export const headPermissionsPathFile: RealmProcedure<
  ReadFileInput,
  FileRead,
  Reads
> = defineProcedure(PERMISSIONS_PATH_HEAD, read);
// A source read of a path no file serve answers finds nothing.
const readCapturePath: RealmProcedure<ReadFileInput, FileRead, Reads> =
  defineProcedure(CAPTURE_SERVE, nothingThere);
const readPartialWritePath: RealmProcedure<ReadFileInput, FileRead, Reads> =
  defineProcedure(PARTIAL_WRITE_PATH_READ, nothingThere);
const headPartialWritePath: RealmProcedure<ReadFileInput, FileRead, Reads> =
  defineProcedure(PARTIAL_WRITE_PATH_HEAD, nothingThere);

export const readScopedCSS: RealmProcedure<
  { url: string },
  ScopedCSSRead,
  Pick<RealmProcedureHost, 'scopedCSS'>
> = defineProcedure(READ_SCOPED_CSS, readStylesheet);

// The procedure that answers an HTTP source read of `localPath`, for a `GET`
// or a `HEAD`, chosen from the path alone in the order the realm's dispatch
// tries them (see `Realm.#chooseRoute`): a capture or a hashed stylesheet on
// its path prefix (a `GET` only), and a partially written file, which the
// realm's dispatch answers before any route; then what the card+source route
// serves the path with (`sourceRouteReadFor`).
export function readFileFor(
  localPath: LocalPath,
  method: 'GET' | 'HEAD',
): RealmProcedure<ReadFileInput, FileRead, Reads> | typeof readScopedCSS {
  let get = method === 'GET';
  if (get && isCaptureServingPath(localPath)) {
    return readCapturePath;
  }
  if (get && namesStylesheet(localPath)) {
    return readScopedCSS;
  }
  if (isPartialWritePath(localPath)) {
    return get ? readPartialWritePath : headPartialWritePath;
  }
  return sourceRouteReadFor(localPath, method);
}

// The procedure the card+source route serves `localPath` with: at the
// permissions path, the read at the level an HTTP request there asks for;
// anywhere else, the file read (`fileReadFor`).
export function sourceRouteReadFor(
  localPath: LocalPath,
  method: 'GET' | 'HEAD',
): RealmProcedure<ReadFileInput, FileRead, Reads> {
  if (localPath === PERMISSIONS_PATH) {
    return method === 'GET' ? readPermissionsPathFile : headPermissionsPathFile;
  }
  return fileReadFor(localPath, method);
}

// The procedure `/mcp`'s `readFile` runs for `localPath`: the HTTP `GET`'s,
// but at the permissions path the file read, at its own level, since a call
// names a file and never an endpoint's URL (ADR 057 §1.1).
export function connectorReadFor(
  localPath: LocalPath,
): RealmProcedure<ReadFileInput, FileRead, Reads> | typeof readScopedCSS {
  return localPath === PERMISSIONS_PATH
    ? fileReadFor(localPath, 'GET')
    : readFileFor(localPath, 'GET');
}

// The file read of `localPath`: a path ending in `/`, which names no file, or
// any other path, which names a file whose bytes a `readSource` grant can
// reach (see `namesFile`).
export function fileReadFor(
  localPath: LocalPath,
  method: 'GET' | 'HEAD',
): RealmProcedure<ReadFileInput, FileRead, Reads> {
  if (!namesFile(localPath)) {
    return method === 'GET' ? readDirectoryPath : headDirectoryPath;
  }
  return method === 'GET' ? readFile : headFile;
}

// Whether a byte read of `localPath` is one a `readSource` grant can reach:
// any file, typed as the gate types it (see `policyFileDefCodeRef`). It is
// decided from the name alone, before anything is read, so it says nothing
// about what the path holds. The realm's root names no file at all. The
// realm's fallback file and module serve divides its `GET` and `HEAD` the
// same way.
//
// A name this admits can still be one a reader's read would extend: the byte
// reads try module extensions on a name that has none of its own, so a
// reader's `./classroom` is the transpiled module and a reader's `room.v2` can
// be redirected to `room.v2.json`. For a caller the ACL declined, the module
// serve extends a name as it does for a reader, so the name a module is
// imported by reaches it, and the gate judges the module it resolved to. The
// card+source read reads the name exactly as named, so it reaches no redirect.
export function namesFile(localPath: LocalPath): boolean {
  return localPath.slice(localPath.lastIndexOf('/') + 1) !== '';
}

// Whether a path names a hashed stylesheet under the realm's serving prefix,
// which the stylesheet serve answers rather than the file it might name.
export function namesStylesheet(localPath: LocalPath): boolean {
  return (
    localPath.startsWith(SCOPED_CSS_SERVING_PREFIX) &&
    isHashedScopedCSSRequest(localPath)
  );
}

async function read(
  input: ReadFileInput,
  clearance: Clearance,
  host: Reads,
): Promise<FileRead> {
  let url = new URL(input.url);
  let name = host.paths.local(url);
  // A caller the realm ACL declined, whose read the policy gate decides. A
  // policy that did not compile is their answer before the read opens
  // anything, as the operations envelope answers it before it resolves a
  // target, so it is the same for every path whether or not it holds a file.
  let gated = clearance.gateInputs.coarseDeclined === 'all';
  if (gated && (await host.policyUncompilable())) {
    return { kind: 'policy-unavailable' };
  }
  // A run reads its own writes: a file it staged is served from its overlay,
  // at the exact path it wrote.
  let { run } = clearance;
  if (run && !run.readOnly) {
    let staged = await host.stagedFile(run, name);
    if (staged?.kind === 'removed') {
      return { kind: 'run-missing' };
    }
    if (staged) {
      return { kind: 'staged', path: name, content: staged.content };
    }
    // A path with no executable extension resolves among the files the run
    // sees, with the fallbacks the realm's resolution tries below, in its
    // order. So a card only the run created is redirected to, and a fallback
    // the run removed isn't. A path the realm holds itself is served as the
    // realm serves it.
    if (!hasExecutableExtension(name)) {
      let seen: LocalPath | undefined;
      for (let candidate of [
        name,
        ...[...executableExtensions, '.json'].map(
          (extension) => `${name}${extension}` as LocalPath,
        ),
      ]) {
        if (await host.runSees(run, candidate)) {
          seen = candidate;
          break;
        }
      }
      if (!seen) {
        return { kind: 'run-missing' };
      }
      if (seen !== name) {
        return { kind: 'run-redirect', to: seen };
      }
    }
  }
  let reader: SourceReader = {
    actor: clearance.effectiveUser ?? '',
    clientRequestId: input.clientRequestId,
    ...(gated ? { coarseDeclined: true as const } : {}),
    ...(gated && clearance.gateInputs.anonymousRequest
      ? { anonymousRequest: clearance.gateInputs.anonymousRequest }
      : {}),
    ...(input.headersOnly ? { headersOnly: true as const } : {}),
  };
  let readStored = () => readStoredBytes(name, gated, reader, host);
  // A caller the ACL declined is answered only by the gated read, so the
  // route's cache neither answers them nor keeps what was read for them.
  return input.shortcut
    ? await input.shortcut.answer({ name, read: readStored, may: !gated })
    : await readStored();
}

// Reads the bytes `name` names. A caller the ACL declined reads the name
// exactly as named, with no extension fallback and so no redirect, so nothing
// read or validated for a reader reaches them before the gate has admitted
// them. Anyone else is redirected to the file a name with no executable
// extension resolves to: so that dotted names like `hello.test` resolve to
// `hello.test.gts`, the fallbacks are tried unless the name already has an
// executable extension.
async function readStoredBytes(
  name: LocalPath,
  gated: boolean,
  reader: SourceReader,
  host: Pick<Reads, 'findFile' | 'readStoredSource'>,
): Promise<StoredRead> {
  let alreadyHasExecutableExt = hasExecutableExtension(name);
  let handle = await host.findFile(
    name,
    alreadyHasExecutableExt || gated ? [] : [...executableExtensions, '.json'],
  );
  if (!handle) {
    return { kind: 'missing' };
  }
  if (handle.path !== name) {
    return alreadyHasExecutableExt || gated
      ? { kind: 'missing' }
      : { kind: 'redirect', to: handle.path };
  }
  let source = await host.readStoredSource(handle.path, reader);
  return source ? { kind: 'file', handle, source } : { kind: 'missing' };
}

async function nothingThere(): Promise<FileRead> {
  return { kind: 'missing' };
}

// The stylesheet a hashed URL names, looked up among this realm's own
// stylesheets, so a hash names only one this realm's index references. An
// archived realm seals a caller the ACL declined only where it would serve
// them a stylesheet, as the search seals them only where a grant would answer
// with a row, so a hash it holds no stylesheet for is not found whether or not
// the realm is archived.
async function readStylesheet(
  { url }: { url: string },
  clearance: Clearance,
  host: Pick<RealmProcedureHost, 'scopedCSS'>,
): Promise<ScopedCSSRead | Refusal> {
  let pathname = new URL(url).pathname;
  let parsed = parseScopedCSSRequest(pathname);
  if (parsed.form !== 'hashed') {
    return undefined;
  }
  let css = await host.scopedCSS(parsed.cssHash);
  if (css === undefined) {
    return undefined;
  }
  if (clearance.seal) {
    let refusal = refusalOfWork(clearance, clearance.seal);
    if (!refusal) {
      throw new Error(`bug: the archived seal is not a refusal`);
    }
    return refusal;
  }
  return { kind: 'stylesheet', source: scopedCSSInjectorSource(pathname, css) };
}
