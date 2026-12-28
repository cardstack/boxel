// `RealmAccess`: the one interface the server's tools reach Boxel through.
// One call per route-shaped operation a tool needs, each taking the verified
// caller and returning its result or a `RealmRefusal` as a value (ADR 057
// §1.1). Whoever mounts the handler implements it: the realm server does so
// in its own process, over the procedures its routes share, so a call and its
// route give one answer for one caller; a standalone server would do so over
// HTTP, mapping each call to its route, which is why every input and result
// mirrors the route's request and response.
//
// The types here import nothing from the realm's code (ADR 053 §1.2), so they
// are the contract, not a view of an implementation. Each call's input and
// result mirror its route's bodies, under the route's name, and a call an
// implementation does not serve is refused `not-implemented`.

import type { McpCaller } from './types.ts';

// Why a call was refused, as a code a tool passes on to the model (ADR 057
// §1.2). The first eleven are the refusals a realm or the realm server makes,
// named as the connector names them (`already-exists`: what a create or an
// add would make is there already, as it is for a retry whose first attempt
// landed; `render-credential-unavailable`: the call would run code the caller
// chose in a render, which nothing the connection's grant could limit exists
// for yet); `rate-limit-unavailable` is for a call whose connection's rate
// could not be counted, so it was not made;
// `render-failed` is a capture whose source was found and may be read but
// could not be drawn (its template threw, say, or the render could not read
// what it shows), which trying again won't change until the source does;
// `not-implemented` is this contract's own, for a call the implementation
// does not serve; `unavailable` is for a call the implementation could not
// make at all, or not yet, which trying again later may.
export const REALM_REFUSAL_CODES = [
  'authentication-required',
  'forbidden',
  'read-only-session',
  'ceiling-exceeded',
  'not-found',
  'archived',
  'rate-limited',
  'version-conflict',
  'already-exists',
  'invalid-input',
  'render-credential-unavailable',
  'rate-limit-unavailable',
  'render-failed',
  'not-implemented',
  'unavailable',
] as const;

export type RealmRefusalCode = (typeof REALM_REFUSAL_CODES)[number];

// A refusal as a value: the code, and a message worded for the model. No
// result of any call has a `refused` key holding one of the codes, which is
// how a refusal is told from a result.
export interface RealmRefusal {
  refused: RealmRefusalCode;
  message: string;
  // What the model should do now, where the refusal says more than its
  // message: how long to wait before calling again, say.
  next?: string;
  // For `rate-limited`: the seconds until a call may be made again.
  retryAfterSeconds?: number;
  // For a batch of card operations the realm refused: the realm's own code
  // for the refusal, which says more than `refused` does: a batch naming an
  // operation its target doesn't have is `not-found` with the reason
  // `unknown-operation`, where one whose target isn't there is `not-found`
  // with `target-not-found`.
  reason?: string;
  // For a batch refused with the reason `unknown-operation`: the operations
  // the caller may run on that target, as the realm's capability check
  // allows them. Absent where the realm listed none.
  available?: string[];
  // For a batch the realm refused after it had committed: the write landed,
  // and what was refused is the answer an operation's `output` projects
  // from it.
  landed?: true;
  // For `version-conflict` from a batch that enforces its base versions
  // (`boxel:enforceBaseVersions`): every card whose entry named a version the
  // card has moved from. The batch wrote nothing.
  stale?: StaleCard[];
}

// A card a batch found moved: its URL, and the version it holds now, which
// is absent where the card no longer exists. A tool that named the card by
// its path in the workspace adds the path it was sent.
export interface StaleCard {
  path?: string;
  url: string;
  contentVersion?: string;
}

export type Outcome<T> = T | RealmRefusal;

export function isRealmRefusal(value: unknown): value is RealmRefusal {
  return (
    typeof value === 'object' &&
    value !== null &&
    'refused' in value &&
    (REALM_REFUSAL_CODES as readonly unknown[]).includes(
      (value as { refused: unknown }).refused,
    )
  );
}

// --- listWorkspaces: the list-realms route (`GET /_user-realms`) ------------

// The call names nothing but its caller.
export type ListWorkspacesInput = Record<string, never>;

// One workspace the caller can open on this realm server: what the route
// lists as a reachable realm, with what the caller's connection may do there.
// `write` includes reading. A realm the connection can't read is not a
// workspace of the connection, and is left out. The URL ends in `/`; the
// workspace's index card is at `<url>index`.
export interface Workspace {
  url: string;
  archived: boolean;
  permission: 'read' | 'write';
}

export interface WorkspaceList {
  workspaces: Workspace[];
}

// --- The other calls, typed from their routes' bodies ----------------------
//
// A change to one is a change to this file and the contract suite alone. A
// JSON:API body is carried as it is.

export interface JsonApiResource {
  id?: string;
  type: string;
  attributes?: Record<string, unknown>;
  relationships?: Record<string, unknown>;
  meta?: Record<string, unknown>;
  links?: Record<string, unknown>;
}

export interface JsonApiDocument {
  data: JsonApiResource | JsonApiResource[] | null;
  included?: JsonApiResource[];
  meta?: Record<string, unknown>;
  links?: Record<string, unknown>;
}

// A realm's card query, as `/_search` and `/_federated-search` take one in
// their query string or body. The realm parses and validates it.
export type CardQuery = Record<string, unknown>;

// `/_federated-search`: the realms to search are the caller's readable
// realms when none are named.
export interface SearchCardsInput {
  query: CardQuery;
  realms?: readonly string[];
}

// `/_federated-search` (entry search).
export interface SearchEntriesInput {
  query: CardQuery;
  realms?: readonly string[];
}

// Card `GET`, by the card's URL. A `.json` spelling names the card the file
// holds.
export interface ReadCardInput {
  url: string;
}

// What card `GET` answers: the card's document, as its body carries it, and
// the validator its `ETag` header carries, which a later card write names in
// `ifMatch`. The route folds a digest of its reader into the header, which a
// conditional write takes off again; the validator here is the card's alone.
// The route sends none where a validator would be unsafe (the card reads
// another realm, say), and none for a path that holds a file rather than a
// card, which is answered with the file's metadata document. The document's
// `data.meta.version` is the content hash of the stored file, which an
// `/_operations` write names as its base version.
//
// The realm says which of these it answered, so a reader never tells them
// apart by the document's shape: `file` marks a file's metadata document, and
// `projected` a card document a `read` operation's `output` reshaped, which
// is held only to a `data` object and may lack a card's `id`, `type` or
// members. A projected read still carries the card's validator.
export interface CardDocument extends ReadWhere {
  document: JsonApiDocument;
  etag?: string;
  file?: true;
  projected?: true;
}

// Where a card read was answered: the card's URL as the realm that holds it
// names it (the URL the call gave, in that realm's scheme, with no `.json`),
// which a file's metadata leaves out, and that realm's URL. A reader names the card and asks what it may do to it by these,
// rather than by the spelling the call sent or by what the document claims
// (ADR 057 §1.6), which a reshaped document may leave out or change.
export interface ReadWhere {
  url?: string;
  realm?: string;
}

// A card whose own index row records an error, because it failed to index:
// the route answers the error, with its status, title and message, rather
// than the card. It is a result, not a refusal, since it says what is wrong
// with the card, which a fix to its source changes. A read refused with no
// row behind it is a refusal.
export interface CardError extends ReadWhere {
  cardError: {
    status: number;
    title?: string;
    message: string;
  };
}

export type CardRead = CardDocument | CardError;

export function isCardError(read: CardRead): read is CardError {
  return 'cardError' in read;
}

// Source `GET`, by the file's URL. `maxBytes`, a positive whole number,
// bounds how much of the file the read takes: a tool keeps its result within
// the connector's size limit by truncating (ADR 057 §1.5), and the bound has
// to reach the read itself, since a tool that cut the result afterwards would
// already have had the whole file read and encoded for it. An access may
// take less than `maxBytes`, and takes some bound when it is left out: the
// realm server's reads stop at what a result can hold (`readBytesWithin`)
// when it is left out, and at the largest text file a write holds when it is
// set. `offset`, a whole number, is where in the file the read starts, in
// bytes, so a file longer than one read is read in pages.
export interface ReadFileInput {
  url: string;
  maxBytes?: number;
  offset?: number;
}

// What source `GET` answers: the file's stored bytes, as text where they are
// text (a module, a card's document, a stylesheet's module) and as base64
// where they are not (an image, say); the media type they are stored as; and
// their version, the content hash a write names in `ifMatch`. `url` is the
// file read, which a name with no extension resolves to as the route
// redirects it.
//
// A read from `offset` that stops short of the file's end is `truncated`:
// `content` holds `maxBytes` bytes from `offset`, cut back to a whole
// character at its end where they are text. A read that stops short or starts
// past 0 gives `size`, the file's full length, where the realm knows it. An
// `offset` inside a character of a text file is refused as `invalid-input`.
// `version` is always the whole file's, never the part read: an edit names it
// and changes the whole file by exact text, and a write of the part read
// alone is no edit any tool makes. A read that stops short or starts past 0
// may carry none: the realm gives the version it recorded, and hashes the
// file itself only where it held all of it.
export interface SourceFile {
  url: string;
  content: string;
  encoding?: 'base64';
  contentType: string;
  version?: string;
  truncated?: true;
  size?: number;
}

// Directory `GET`, by the directory's URL (ending in `/`). `page` answers
// `size` entries of the sorted listing from entry `number * size`, and the
// answer's `meta.total` counts the whole listing. `omitDates` leaves out each
// file's dates. `omitNames` leaves out the entries of those names, a file's
// or a folder's (without its trailing `/`), before the listing is counted
// and paged.
export interface ListDirectoryInput {
  url: string;
  page?: { number: number; size: number };
  omitDates?: boolean;
  omitNames?: readonly string[];
}

// `GET <realm>/_definition`: a card, field or file type's definition, by its
// module, as an absolute URL or in prefix form (`@cardstack/base/string`, as a
// definition names a field's type), and the name the module exports it under.
export interface ReadDefinitionInput {
  module: string;
  name: string;
}

// Every call that writes takes the write's id, `writeId`, which the
// connector mints (`write-core.ts`) and the implementation sends as the
// route's client request id. So the connector knows the id before the write
// is made, and can name it when the write's answer never comes back; and
// `indexingErrors` takes it as `touchedBy` to report on what the write's
// indexing found.

// `POST`/`QUERY /_operations`: one batch of card operations in the realm that
// holds `realm`, as the route's body carries them (`boxel:operations`).
// `realm` may be the workspace's URL or any URL in it, such as a card's, for a
// caller who can't read the card to learn its workspace. `mode` is
// the route's entry mode: `read` is its `QUERY`, which refuses an entry that
// writes as `invalid-input`, and `write` its `POST`, which a connection
// without `boxel:write` is refused (`ceiling-exceeded`). A batch is all or
// nothing over its entries. It waits for its own indexing for at most a few
// seconds; an entry whose indexing hadn't finished by then says so
// (`meta.indexPending`). An entry that sends a request outside the realm
// (`callApi`) is refused `forbidden`: it spends stored credentials, which
// no OAuth scope covers. A batch whose body sets
// `boxel:enforceBaseVersions` and has an `update` entry whose
// `data.meta.baseVersion` its card has moved from writes nothing, and is
// refused `version-conflict` with every such card in `stale`.
export interface RunOperationsInput {
  realm: string;
  mode: 'read' | 'write';
  body: Record<string, unknown>;
  writeId: string;
}

// The route's answer: one result per entry, in the shape the batch was sent
// in (`atomic:results`), and the batch's id, the one `indexingErrors` takes
// as `touchedBy` to report on what its writes' indexing found. A read
// batch has an id too, which touched nothing. A write entry's `data.id` is a
// URL, even from a realm that names its cards in prefix form. `realm` is the
// URL of the workspace that ran it.
export interface OperationsResults {
  'atomic:results': unknown[];
  writeId: string;
  realm: string;
}

// `POST /_atomic`: one batch of files, each added (`add`, refused
// `already-exists` where the path holds other content; an `add` of what the
// path already holds changes nothing and succeeds, so a caller may retry one
// it never heard back from) or replaced (`update`, refused `not-found` where
// the path holds nothing), written all or nothing in the
// realm at `realm`. `href` is the file's path in the realm, or its URL; `data`
// is a card resource (`type: 'card'`) or a source resource (`type: 'source'`,
// its text in `attributes.content`). An `update` carries no version, so it
// replaces whatever the path holds: `writeSource` is the write that checks one.
export interface AtomicWriteOperation {
  op: 'add' | 'update';
  href: string;
  data?: JsonApiResource;
}

export interface AtomicWriteInput {
  realm: string;
  operations: readonly AtomicWriteOperation[];
  writeId: string;
}

export interface AtomicResult {
  data: { id: string };
  meta?: Record<string, unknown>;
}

export interface AtomicResults {
  'atomic:results': AtomicResult[];
}

// Source `POST`: the file's new text, which creates the file where there is
// none. `ifMatch` is the version the caller read, sent as the route's
// `If-Match`: the realm refuses the write `version-conflict` when the file is
// no longer at that version, or is not there at all, and writes nothing.
export interface WriteSourceInput {
  url: string;
  content: string;
  ifMatch?: string;
  writeId: string;
}

// Binary `POST`: the file's new bytes, as `WriteSourceInput` otherwise. The
// realm stores them under the media type the file's name implies.
//
// The bytes are given, or opened by `open`, which the write calls only when
// the realm reads the body, once it has admitted the write, so a caller who
// may not write the file costs nothing to open (a download, say). `open` answers the bytes as a stream, or
// its refusal; a stream that errors with a `BodyRefused` mid-read is that
// refusal. Either way the write answers the refusal and writes nothing.
export type WriteBinaryInput = {
  url: string;
  contentType: string;
  ifMatch?: string;
  writeId: string;
} & (
  | { bytes: Uint8Array }
  | { open: () => Promise<Outcome<ReadableStream<Uint8Array>>> }
);

// The error a body opened for a write errors with when its source refuses
// partway through, carrying the refusal the write answers.
export class BodyRefused extends Error {
  readonly refusal: RealmRefusal;
  constructor(refusal: RealmRefusal) {
    super(refusal.message);
    this.refusal = refusal;
    this.name = 'BodyRefused';
  }
}

// What a write answers: the written file's URL (where the card's type
// declares its own `create`, where that put the card) and its new version,
// the one a read of the file reports.
export interface WriteResult {
  url: string;
  version?: string;
}

// Card `DELETE` and source `DELETE`, by URL. `ifMatch` is sent as the route's
// `If-Match`: for a card, the validator `readCard` answered (`etag`); for a
// file, the version `readFile` answered. The realm refuses the removal
// `version-conflict` when what it names is no longer at that version, and
// removes nothing. A URL that ends in `/` names a folder, which neither
// removes: it is refused `invalid-input`.
export interface DeleteInput {
  url: string;
  ifMatch?: string;
  writeId: string;
}

// A call that answers nothing beyond having been done.
export type Done = Record<string, never>;

// What a file removal answers: the URL of the file it removed, which the
// realm's fallbacks may have resolved an extensionless URL to.
export interface DeleteFileResult {
  url: string;
}

// `QUERY _lint`: the file's text under its name, which picks the parser and
// the rules. A source that is empty, or only whitespace, is refused
// `invalid-input`.
export interface LintInput {
  realm: string;
  filename: string;
  source: string;
}

// One finding of a lint, as the route reports it: ESLint's severity (1 a
// warning, 2 an error) and where in the file it is.
export interface LintMessage {
  ruleId: string | null;
  severity: 1 | 2;
  message: string;
  line: number;
  column: number;
  endLine?: number;
  endColumn?: number;
  source?: 'eslint' | 'template-lint';
}

// `_lint`'s report, as the route answers it: the source as autofix left it
// (`output`), whether autofix changed it (`fixed`), what is left to report,
// whether none of that is an error (`passed`), and why the modules the source
// imports weren't looked up, when the lookup was given up on
// (`importsNotChecked`).
export interface LintReport {
  output: string;
  fixed: boolean;
  messages: LintMessage[];
  passed?: boolean;
  importsNotChecked?: string;
}

// `POST /_capabilities`: what the caller may do in the workspace, asked
// ahead of the calls, as the route's body asks it. `checks` are
// `{ target, operation }` pairs, a target being a card's URL or a type's
// `{ module, name }`; `grantedPaths` asks under which paths the caller may
// invoke an operation on a type. Together they carry at most 100 questions;
// a call that asks neither is answered with no answers. Questions the route
// would reject, malformed or over that cap, are refused `invalid-input`.
export interface CheckCapabilitiesInput {
  realm: string;
  checks?: CapabilityQuestion[];
  grantedPaths?: GrantedPathsQuestion[];
}

// A type, as a code ref names it.
export interface TypeRef {
  module: string;
  name: string;
}

// One pair. A pair about a type may say where the card a create would make
// goes: the `directory` it is aimed at, or the `creationPath` it is stored
// at. `readiness` also asks whether a `callApi` would have the credentials
// it sends.
export interface CapabilityQuestion {
  target: string | TypeRef;
  operation: string;
  readiness?: true;
  directory?: string;
  creationPath?: string;
}

export interface GrantedPathsQuestion {
  type: TypeRef;
  operation: string;
}

// The route's answer: one answer per pair and per path question, in the
// order asked. An answer is advisory: the call is judged again when it is
// made. `reason` and `conditional` are withheld from a caller who may not
// read the workspace, and so is `grantedPaths`.
export interface Capabilities {
  checks: CapabilityAnswer[];
  grantedPaths?: GrantedPathsAnswer[];
}

export interface CapabilityAnswer {
  operation: string;
  target: string | TypeRef;
  directory?: string;
  creationPath?: string;
  allowed: boolean;
  // A grant matched whose predicate runs against the card a create would
  // make, so the call may still be refused.
  conditional?: true;
  // Why the call would be refused, as the code the call itself would carry.
  reason?: string;
  // Whether the call would have the credentials it sends, for a pair that
  // asked and is allowed.
  readiness?: string;
}

// `paths`: `none`, `every`, or the workspace-relative paths, a directory
// ending in `/`.
export interface GrantedPathsAnswer {
  type: TypeRef;
  operation: string;
  paths: 'none' | 'every' | string[];
}

// `_indexing-errors`: what is wrong in the workspace's index. `touchedBy`
// (a write's client request id) narrows it to what that write's indexing
// rewrote, its dependents included, waiting on it for at most `waitMs` (0 to
// 50 000; 10 000 when absent). The answer then carries `meta.write`:
// `{ touchedBy, outcome, indexedURLs?, complete?, failure?, withheld? }`, where
// `outcome` is `clean`, `errors` (the findings are in `data`), `incomplete`
// (the write's indexing took more jobs than one report follows, with no
// finding in the part it followed; `complete: false` marks such a partial
// report, `errors` included), `pending` (not indexed within the wait),
// `index-failed` (`failure` says why) or `no-index-pass`
// (no indexing carries that id: the write changed nothing, or the id names no
// write of this workspace). For a caller a realm policy admits, the report is
// only on writes of their own, and `withheld` counts the findings on files
// their policy doesn't let them read, which `data` leaves out. `waitMs`
// without `touchedBy`, or out of range, is refused `invalid-input`.
// `touchedBy` as a list (1 to 20 distinct ids) reports on each of those
// writes within one wait: the answer carries `meta.writes`, one such report
// per distinct id in the list's order, and `data` lists each finding on what
// any of them rewrote once. A list that is empty, longer, or names an empty
// id is refused `invalid-input`, and for a caller a realm policy admits, a
// list with any write not theirs alone is refused as the realm ACL refuses
// them.
export interface IndexingErrorsInput {
  realm: string;
  touchedBy?: string | string[];
  waitMs?: number;
}

// `/_create-realm`: the workspace's endpoint (its path segment under the
// user's prefix) and name, with the route's optional appearance fields.
export interface CreateWorkspaceInput {
  endpoint: string;
  name: string;
  backgroundURL?: string;
  iconURL?: string;
}

// `/_capture`: a card, or a file, rendered to an image or a document, by the
// route's `data.attributes` (`realm` is its `realmURL`), with `format`
// `isolated` where the call names none. A call that names no `realm` is
// about the workspace on this server that holds the card or file it names:
// a name that is no URL is `invalid-input`, and one no workspace here holds
// is `not-found`. The result is the capture's bytes: a batch's first, as the
// route's top-level `base64` is. A capture of a card or file that isn't
// there is `not-found`.
export interface CaptureInput {
  realm?: string;
  cardId?: string;
  fileURL?: string;
  format?: string;
  includeBase64?: boolean;
  captureSpec?: {
    viewport?: { width: number; height: number };
    // The box a `fitted` capture is laid out in, which it requires and no
    // other format takes; the capture's viewport is this box.
    envelope?: { width: number; height: number };
    deviceScaleFactor?: number;
    fullPage?: boolean;
    clip?: { x: number; y: number; width: number; height: number };
  };
}

export interface CaptureResult {
  contentType: string;
  bytes: Uint8Array;
}

// `/_prerender-module`: load the module at `url` in a render of the realm
// that holds it, and answer whether it evaluates. An OAuth caller's render
// holds read-only tab tokens its grant bounds (ADR 021 §1.5).
export interface PrerenderModuleInput {
  url: string;
}

// --- The interface -----------------------------------------------------------

// Every call takes the verified caller, never a token. The caller is whatever
// whoever mounted the handler verified (`McpCaller` and more): an
// implementation names the caller type it needs.
export interface RealmAccess<C extends McpCaller = McpCaller> {
  listWorkspaces(
    input: ListWorkspacesInput,
    caller: C,
  ): Promise<Outcome<WorkspaceList>>;
  searchCards(
    input: SearchCardsInput,
    caller: C,
  ): Promise<Outcome<JsonApiDocument>>;
  searchEntries(
    input: SearchEntriesInput,
    caller: C,
  ): Promise<Outcome<JsonApiDocument>>;
  readCard(input: ReadCardInput, caller: C): Promise<Outcome<CardRead>>;
  readFile(input: ReadFileInput, caller: C): Promise<Outcome<SourceFile>>;
  listDirectory(
    input: ListDirectoryInput,
    caller: C,
  ): Promise<Outcome<JsonApiDocument>>;
  readDefinition(
    input: ReadDefinitionInput,
    caller: C,
  ): Promise<Outcome<JsonApiDocument>>;
  runOperations(
    input: RunOperationsInput,
    caller: C,
  ): Promise<Outcome<OperationsResults>>;
  atomicWrite(
    input: AtomicWriteInput,
    caller: C,
  ): Promise<Outcome<AtomicResults>>;
  writeSource(
    input: WriteSourceInput,
    caller: C,
  ): Promise<Outcome<WriteResult>>;
  writeBinary(
    input: WriteBinaryInput,
    caller: C,
  ): Promise<Outcome<WriteResult>>;
  deleteCard(input: DeleteInput, caller: C): Promise<Outcome<Done>>;
  deleteFile(input: DeleteInput, caller: C): Promise<Outcome<DeleteFileResult>>;
  lint(input: LintInput, caller: C): Promise<Outcome<LintReport>>;
  checkCapabilities(
    input: CheckCapabilitiesInput,
    caller: C,
  ): Promise<Outcome<Capabilities>>;
  indexingErrors(
    input: IndexingErrorsInput,
    caller: C,
  ): Promise<Outcome<JsonApiDocument>>;
  createWorkspace(
    input: CreateWorkspaceInput,
    caller: C,
  ): Promise<Outcome<JsonApiDocument>>;
  capture(input: CaptureInput, caller: C): Promise<Outcome<CaptureResult>>;
  prerenderModule(
    input: PrerenderModuleInput,
    caller: C,
  ): Promise<Outcome<JsonApiDocument>>;
}

export type RealmAccessCall = keyof RealmAccess;

// Every call of the interface, by name, so an implementation can be completed
// (`realmAccessWith`) and the contract suite can call each. A call added to
// the interface without being listed fails to compile here.
export const REALM_ACCESS_CALLS = [
  'listWorkspaces',
  'searchCards',
  'searchEntries',
  'readCard',
  'readFile',
  'listDirectory',
  'readDefinition',
  'runOperations',
  'atomicWrite',
  'writeSource',
  'writeBinary',
  'deleteCard',
  'deleteFile',
  'lint',
  'checkCapabilities',
  'indexingErrors',
  'createWorkspace',
  'capture',
  'prerenderModule',
] as const satisfies readonly RealmAccessCall[];

type UnlistedCall = Exclude<
  RealmAccessCall,
  (typeof REALM_ACCESS_CALLS)[number]
>;
const everyCallListed: [UnlistedCall] extends [never] ? true : never = true;
void everyCallListed;

// A whole `RealmAccess` from the calls an implementation serves: every other
// call refuses `not-implemented`, as a value a tool can pass on, rather than
// being missing. So the interface stays the full contract while
// implementations grow call by call.
export function realmAccessWith<C extends McpCaller>(
  served: Partial<RealmAccess<C>>,
): RealmAccess<C> {
  let access: Partial<RealmAccess<C>> = {};
  for (let call of REALM_ACCESS_CALLS) {
    let implementation = served[call];
    // The calls' signatures differ only in their types, which the caller of
    // each sees through `RealmAccess<C>`; here each is the same shape.
    (access as Record<RealmAccessCall, unknown>)[call] =
      implementation ??
      (async (): Promise<RealmRefusal> => ({
        refused: 'not-implemented',
        message: `${call} is not supported by this server`,
      }));
  }
  return access as RealmAccess<C>;
}
