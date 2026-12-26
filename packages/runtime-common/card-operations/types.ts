import type { Readable } from 'stream';
import type { CodeRef } from '../code-ref.ts';
import type { JsonValue } from '../json-validation.ts';
import type { CaptureManifest } from '../capture-spec.ts';
import type { DeclaredDirectory } from './create-placement.ts';
import type { RenderErrorSummary } from '../error.ts';
import type {
  SingleCardDocument,
  SingleFileMetaDocument,
} from '../document-types.ts';
import type {
  SearchEntryWireFilter,
  SearchEntryWireQuery,
} from '../search-entry.ts';
import { CAPABILITY_CHECK_CAP } from './capability-wire.ts';
import {
  DEFINITION_NOT_READY_CODE,
  DEFINITION_NOT_READY_TITLE,
  DEFINITION_RETRY_AFTER_SECONDS,
} from '../definition-not-ready.ts';
import type { OperationDiagnostics, PolicyRoute } from './telemetry.ts';
import {
  PRERENDERED_HTML_FORMATS,
  type PrerenderedHtmlFormat,
} from '../prerendered-html-format.ts';
import type { CallApiKeyKind } from '../call-api-key-kind.ts';
import type {
  BaseOperationName,
  CallApiMethod,
  HtmlDeclaration,
  HtmlSharing,
  LinkStrategy,
  ReadLinkStrategy,
} from '@cardstack/base/operations';

// ============================================================================
// The lowered form of a card's `@operation` declarations.
//
// A declaration as an author writes it references JavaScript — `StringField`
// the class, `ClassroomActivity` the class, `params('body')` the marker — and
// spells its work in convenience clauses. Lowering translates that into the
// plain JSON below: classes become code refs, the clauses become one
// canonical BXL program, and the query becomes an entry-wire query template.
//
// The realm executes an operation from this form alone. It is stored in the
// `operations` member of a type's definition-cache entry, which is reachable
// from a card's `adoptsFrom` without loading the card's module — the whole
// point of the shape, since card modules are author-written and the realm is
// a trusted context.
// ============================================================================

// What the caller must send, keyed by param name. `field` is a scalar the
// named field class serializes; `link` is a card identity — the URL of a
// saved card, or the `lid` of one being created in the same atomic batch.
export type OperationParamDefinition =
  | { kind: 'field'; codeRef: CodeRef }
  | { kind: 'link'; codeRef: CodeRef };

// BXL as lowering emits it: already canonical, so a consumer parses it with
// `syntax: 'solidified'` and no readable-syntax schema. Author programs are
// canonicalized on the way in, so one program shape reaches the realm
// whichever spelling produced it.
export interface OperationProgram {
  source: string;
  syntax: 'solidified';
}

// A JSON tree that still carries typed-reference markers where an invocation
// supplies the value — `{ $ref: 'params', key: 'body' }` and friends, exactly
// as the declaration wrote them. Substituting them is the invocation's job:
// only then are the payload and the actor known.
export type OperationTemplate =
  | string
  | number
  | boolean
  | null
  | OperationTemplate[]
  | { [key: string]: OperationTemplate };

// A `SearchEntryWireQuery` with the value slots an invocation fills still
// holding their markers. Defined against the realm's own wire types rather
// than restated, so a change to the search grammar reaches a declared query
// too; the only relaxation is where a marker can legally stand — a full-text
// term, and the values inside the field-keyed operators, which the wire
// grammar already types as `unknown`.
export interface OperationQueryTemplate extends Omit<
  SearchEntryWireQuery,
  'filter'
> {
  filter?: OperationQueryFilterTemplate;
}

// The members that make a search request a named one: the declared query
// operation to run, the type it is invoked on, and the params to fill it
// with. The realm resolves the query from its own definition of that type, so
// a request carrying these is answered with the declaration's query whatever
// else the request carries — see `resolveNamedQuery`.
export interface NamedQueryInvocation {
  operation: string;
  // A declaration the type inherits resolves the same as its own.
  on: CodeRef;
  params?: Record<string, unknown>;
}

export type OperationQueryFilterTemplate = Omit<
  SearchEntryWireFilter,
  'any' | 'every' | 'not' | 'matches'
> & {
  any?: OperationQueryFilterTemplate[];
  every?: OperationQueryFilterTemplate[];
  not?: OperationQueryFilterTemplate;
  matches?: string | OperationTemplate;
};

// How far each link strategy reaches, widest first.
//
// Written as a total map over the union rather than as a list, so a strategy
// added to `LinkStrategy` without a reach is a type error here rather than a
// value that compares as widest. It lives in runtime-common rather than beside
// the union it keys, because a realm module may only take types from
// `@cardstack/base` — a value import from there breaks the host build.
const LINK_STRATEGY_REACH: Record<LinkStrategy, number> = {
  full: 0,
  ids: 1,
  none: 2,
};

export function isLinkStrategy(value: unknown): value is LinkStrategy {
  return (
    typeof value === 'string' &&
    Object.prototype.hasOwnProperty.call(LINK_STRATEGY_REACH, value)
  );
}

// What a stored definition's `links` means. Absent is `full`, the whole
// closure, which is the default for every read. A `read` definition's is read
// through `readLinkStrategyOf`, which never answers `none`.
//
// Anything else is JSON the realm reads back, so it is only as good as what
// wrote it. Lowering records an unrecognized value rather than storing one,
// which leaves the last branch unreachable through the path definitions
// actually take — and reads as the narrowest strategy if something ever gets
// around it, because a narrowing the realm cannot interpret is not a reason to
// serve more.
export function linkStrategyOf(value: unknown): LinkStrategy {
  if (value === undefined) {
    return 'full';
  }
  return isLinkStrategy(value) ? value : 'none';
}

// What a stored `read` definition's `links` means. `none` is a query's
// strategy: a read's governs the card's plain GET, which the host loads a card
// with to render and edit it, and a card loaded without its links has them
// replaced by the first edit to a link field. Lowering refuses `none` on a
// read, so a stored one predates that rule or got around it, and an
// unrecognized value has the same origin. Both read as `ids`, the narrowest
// strategy a read serves: it still withholds the closure, and it still tells
// the host what the card links to.
export function readLinkStrategyOf(value: unknown): ReadLinkStrategy {
  let links = linkStrategyOf(value);
  return links === 'none' ? 'ids' : links;
}

// Whichever of the two withholds more.
function narrowerLinkStrategy(a: LinkStrategy, b: LinkStrategy): LinkStrategy {
  return LINK_STRATEGY_REACH[a] >= LINK_STRATEGY_REACH[b] ? a : b;
}

// How much of the card's link graph a read carries, or how much of each
// result's a named query's results carry, from the two places that may narrow
// it. The one function the read executor, the card+json validator built ahead
// of it, and both search endpoints call, so the body and the validator that
// describes it cannot disagree about the shape, and neither can a query's
// results served from a realm's own `_search` and from `_federated-search`.
//
// The operation declares one, and it is the author's statement about what this
// card's representation — or this query's results — is allowed to reach,
// uniform across callers, because the serving path never asks how a caller was
// authorized.
//
// The request carries the other. `resolveLinksOnly` is how the realm sheds
// load, or how a consumer says it will resolve the links it displays itself;
// either way it asks for less than the whole closure.
//
// Both only ever narrow, so the answer is whichever of them narrows further.
// Composing them any other way would let one widen the other: a request that
// asked for the full closure would defeat a declaration written to withhold
// it, and the declaration is the half a policy author reasons about.
export function effectiveLinkStrategy(
  declared: unknown,
  resolveLinksOnly: boolean | undefined,
): LinkStrategy {
  return narrowerLinkStrategy(
    linkStrategyOf(declared),
    resolveLinksOnly ? 'ids' : 'full',
  );
}

// The two answers an `html` declaration gives a format, as a total map over the
// union for the same reason `LINK_STRATEGY_REACH` is one.
const HTML_SHARING: Record<HtmlSharing, true> = {
  shareable: true,
  unshareable: true,
};

// Whether a value is an `html` declaration the serving path can act on: an
// object naming prerendered formats, each shareable or not.
export function isHtmlDeclaration(value: unknown): value is HtmlDeclaration {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  return Object.entries(value).every(
    ([format, sharing]) =>
      PRERENDERED_HTML_FORMATS.includes(format as PrerenderedHtmlFormat) &&
      typeof sharing === 'string' &&
      Object.prototype.hasOwnProperty.call(HTML_SHARING, sharing),
  );
}

// The formats a stored definition's `html` serves data-only, in the realm's
// own format order. Absent, there are none: every format is shareable, which
// is the default for every read and query.
//
// Anything else is JSON the realm reads back, so it is only as good as what
// wrote it. Lowering records an unrecognized declaration rather than storing
// one, which leaves the last branch unreachable through the path definitions
// actually take — and reads as every format withheld if something ever gets
// around it, because a withholding the realm cannot interpret is not a reason
// to serve more.
export function unshareableFormatsOf(value: unknown): PrerenderedHtmlFormat[] {
  if (value === undefined) {
    return [];
  }
  if (!isHtmlDeclaration(value)) {
    return [...PRERENDERED_HTML_FORMATS];
  }
  return PRERENDERED_HTML_FORMATS.filter(
    (format) => value[format] === 'unshareable',
  );
}

export interface OperationDefinition {
  // The built-in behavior that carries this operation out. The name the
  // operation is invoked under is the key it is stored under, and the two are
  // read separately: a `delete` built on `transform` is a soft delete.
  base: BaseOperationName;
  params?: Record<string, OperationParamDefinition>;
  // The transformation stage — the clauses and any raw program, lowered to a
  // single BXL mutation program.
  program?: OperationProgram;
  // Whether the program needs the target's values gathered before it runs.
  // A program reads the target's stored document, which holds neither a
  // computed value nor a linked card's fields, so an assertion over one is
  // only checkable against a snapshot. Gathering costs reads, so it is never
  // inferred: this is set only where a declaration asked for it with
  // `assert: { snapshot: true }` over a path that actually needs it.
  snapshot?: true;
  // The raw program's payload-shaping stage, and its result projection.
  input?: OperationProgram;
  output?: OperationProgram;
  // The type a `create` mints.
  of?: CodeRef;
  // The attributes a named `create` stages, as a marker-carrying template
  // rather than a program: the coordinator resolves it by substitution, and a
  // link-typed param's value becomes a relationship.
  fill?: Record<string, OperationTemplate>;
  // Where a named `create` stores its cards when the caller names neither a
  // directory nor a creation path, and always for a caller who can't read the
  // realm unless they name a creation path this create allows: a realm setting
  // and a default (ADR 038 §1.4). The realm resolves it for each create; the
  // card lands at `<directory>/<type directory>/<id>.json`.
  directory?: DeclaredDirectory;
  // Whether a caller who can't read the realm may name a creation path through
  // this `create`. A caller who can read the realm may always name one. Such a
  // caller learns whether a path is taken, since a create at a taken path is
  // refused, so a declaration opts in to that (ADR 038 §1.4).
  allowCreationPath?: true;
  // The item a named `appendContainsMany` appends, keyed by the `containsMany`
  // field it goes into — a declaration naming several fields carries one entry
  // per field. Templates for the same reason `fill` is one: an append
  // substitutes values into a stored document and runs no program.
  //
  // Which members of an item are links, and so become relationship keys rather
  // than array members, is not recorded here. The executor splits an item
  // against the definition of the *stored card's* type, which a subclass makes
  // a different type from the one this operation was lowered on — so the split
  // is read where the card is, from the same definition cache, rather than
  // frozen here.
  items?: Record<string, OperationTemplate>;
  // A saved search, as an entry-wire query whose value slots may still hold
  // markers.
  query?: OperationQueryTemplate;
  // How much of the target's link graph this read carries, or how much of each
  // result's link graph this query's results carry: the whole assembled
  // closure, the relationships naming their targets with nothing assembled, or
  // no relationship data at all. Absent is `full`. Only a `read` or a `query`
  // carries one.
  //
  // On a query it governs every result row alike, whatever type the row is and
  // whatever that type's own `read` declares, and it narrows the row's card
  // rather than the entry the row is delivered in: the entry still names its
  // card and carries its renderings.
  //
  // It applies to every caller alike. The serving path never asks how a caller
  // was authorized, so a realm writer and a caller reached by a policy grant
  // receive the same document from the same request — which is what keeps a
  // response's shape independent of the authorization behind it.
  //
  // What it narrows is assembly. A computed value deriving from a card the
  // caller could not fetch on its own still carries its value under every
  // strategy: the value is computed when the card is indexed, under the realm's
  // own authority, and sits in the card's own attributes rather than in the
  // link closure.
  links?: LinkStrategy;
  // Which prerendered formats this read, or every row of this query, serves
  // data-only: by format, `unshareable` to withhold the format's prerendered
  // HTML and `shareable` (the same as leaving it out) to serve it. Absent,
  // every format is served. Only a `read` or a `query` carries one.
  //
  // On a read it governs reads rooted at the target — its single-card HTML
  // read, the last-known-good markup an errored read carries, and the markup
  // a host-mode page for it is served with. On a query it governs every row
  // alike, whatever type the row is and whatever that type's own `read`
  // declares, as `links` does.
  //
  // It applies to every caller alike, for the reason `links` does: prerendered
  // HTML is rendered once per card and format, under the realm's own
  // authority, and shared by every viewer — so a format is either served to
  // everyone or to no one, and the response never depends on how its caller
  // was authorized.
  html?: HtmlDeclaration;
  // The request a `callApi` sends, with the values an invocation fills still
  // holding their markers and every credential still a slot.
  callApi?: OperationCallApi;
  // The author's short, plain-text phrase for people, shown wherever the
  // operation is presented to someone. Read as data and acted on by nothing.
  // Absent, the operation is shown under its name split into words.
  label?: string;
  // The author's override of the client's optimistic eligibility.
  optimistic?: boolean;
  // Whether every program this operation runs yields the same result for the
  // same input. A volatile call (`NOW`, `TODAY`, `RAND`, `RANDBETWEEN`,
  // `ISAFTER`, `ISBEFORE`) is what makes one false; `params()`, `actor()` and
  // `instance()` do not, since they are fixed for a given request. The
  // client's optimistic ledger only applies a program locally when this
  // holds — a non-deterministic one would land a different value locally than
  // the server computes, and reconciliation would report a phantom conflict.
  deterministic: boolean;
  // Whether carrying this operation out needs to know who the caller is:
  // whether any program it runs calls `actor()`, or any template it fills
  // carries an actor marker. Recorded here rather than asked at invocation
  // because it is a property of the declaration, fixed from the moment the
  // module is indexed — so a transport can refuse a request that authenticated
  // nobody before any of the batch runs, instead of part-way through by
  // whichever entry reached the actor first.
  //
  // Absent means no, which is also what an entry built before this was
  // recorded reports. A definition-cache entry is rebuilt on demand, so such
  // an entry is replaced rather than corrected.
  readsActor?: true;
  // Whether a realm's policy may grant this operation. Set, it may not: the
  // operation is invocable only by a caller the realm's own ACL allows,
  // whatever any policy says. It marks the operations that edit or disclose
  // authorization itself, since a grant that reached one could widen every
  // other grant.
  //
  // Absent means grantable, which is what every operation is unless its
  // declaration asks otherwise, and what a built-in behavior nothing declared
  // reports.
  nonGrantable?: true;
  // Set when lowering found problems. The operation is stored either way, so
  // invoking it reports what is wrong with it rather than "unknown
  // operation".
  invalid?: true;
  issues?: OperationLoweringIssue[];
}

export type OperationLoweringIssueCode =
  // A clause names a field the type does not have.
  | 'unknown-field'
  // A clause appends to, or asserts uniqueness over, a field that holds one
  // value rather than a collection.
  | 'not-a-collection'
  // `params('x')` for a key the `params` schema does not declare.
  | 'undeclared-param'
  // A write into a computed field. Its value comes from its `computeVia`, so
  // a write would be overwritten by the next read.
  | 'computed-write'
  // A write into a field nothing may write: one whose value is resolved by a
  // `query`, or the card's own `id`.
  | 'read-only-write'
  // A `set` that would replace a whole link collection. A relationship
  // collection is changed one edge at a time, so this is `append`'s job.
  | 'link-collection-replace'
  // A dotted path that crosses a collection. Which item it means is not
  // something a declaration can say, so the path addresses nothing.
  | 'path-crosses-collection'
  // A value in a link position that is not a card identity. A link holds the
  // identity of a card — a URL, or a marker resolving to one — and the
  // executor requires that for a relationship write, so anything else would
  // fail on every invocation. It also covers the comparison side: a value
  // that is not an identity can never equal one, so an `assert` over a link
  // collection would hold for every item and guard nothing.
  | 'link-requires-identity'
  // A write whose path crosses a `linksTo` / `linksToMany`. An operation
  // binds only to the target card's own stored values; the linked card is a
  // separate document with its own operations.
  | 'write-through-link'
  // A read that crosses a link not marked `searchable`. Those values are not
  // available to an operation, so the read yields nothing.
  | 'unsearchable-read'
  // An `assert` over a computed or linked path that did not declare
  // `{ snapshot: true }`. The program reads the target's stored document,
  // which holds neither a computed value nor a linked card's fields, so the
  // assertion needs the author to ask for the values to be gathered first.
  | 'unsnapshotted-assert'
  // A class reference that no module exports under a name, so there is no
  // code ref to store.
  | 'unresolved-type'
  // An `actor()` where a card identity belongs: a link field, a `by` on a link
  // collection, or inside `card(…)`. The realm authenticates a caller as a
  // user id and no card represents a user, so the link would name a card that
  // does not exist.
  | 'actor-not-a-card'
  // A `links` strategy on a base other than `read` or `query`. The strategy
  // narrows the link closure a read of the target or a query's results
  // assemble, and no other base assembles one: a write answers without
  // assembling the card's closure, and a `readSource` serves stored bytes.
  | 'links-without-assembly'
  // A `links` value that is not one of the strategies its base can apply,
  // including `none` on a `read`: `none` is a query's strategy, since a card
  // the host loads without its links would have them replaced by an edit.
  | 'invalid-link-strategy'
  // A `label` that is not a short line of plain text: empty, longer than the
  // limit, or carrying markup, a line break or another control character.
  | 'invalid-label'
  // A create's `directory` that doesn't name a realm setting and a default
  // directory, or whose default isn't a directory a create can store cards
  // in, or an `allowCreationPath` that isn't a boolean. Also either key on a
  // base other than `create`, which stores no new card.
  | 'invalid-create-placement'
  // An `html` declaration on a base other than `read` or `query`. It withholds
  // prerendered HTML a read of the target or a query's rows are served with,
  // and no other base serves any: a write answers with the card's data, and a
  // `readSource` serves stored bytes.
  | 'html-without-rendering'
  // An `output` on a card's `create`, `update` or `delete`. Those are what a
  // card's write routes carry out, and each route answers as it always does,
  // so the projection would reshape an `/_operations` call's answer alone.
  | 'output-on-card-route-write'
  // An `html` declaration that is not an object naming prerendered formats,
  // each `shareable` or `unshareable`.
  | 'invalid-html-declaration'
  // A raw BXL program that does not parse.
  | 'invalid-program'
  // A declared query the realm's own query grammar refuses.
  | 'invalid-query'
  // An operation declared under a name the realm resolves without reading a
  // definition. Such a name is answered before a stored entry is consulted, so
  // an operation kept under it would never run.
  | 'reserved-name'
  // A declaration built on a behavior its def type does not carry — an
  // `appendLine` on a card, a `transform` on a file, anything at all on a
  // field. The behavior is not there to specialize, so the operation has no
  // runnable form.
  | 'base-not-carried'
  // A raw program declared on a base that runs none. The two appends edit the
  // stored file and a file's content is replaced wholesale, so a program
  // stored for one of them would never be reached. So is a payload stage, a
  // `params` schema or an `input` program, declared on a base that takes no
  // payload.
  | 'unrunnable-program'
  // An `appendContainsMany` that does not say what to append where: no field,
  // no item for a field it names, or both spellings at once with no rule for
  // which wins. The decorator refuses each, so one only reaches a stored
  // entry — where appending nothing, or a literal `null`, is worse than
  // refusing.
  | 'incomplete-append'
  // Lowering itself failed on this operation, rather than finding something
  // wrong with it. The entry is stored as invalid so that invoking it says so.
  | 'lowering-failed'
  // An `instance(…)` inside an `appendContainsMany` item. An append edits the
  // card's stored bytes without ever assembling its document, which is the
  // whole reason the behavior exists, so the card's own values are not there
  // to read — an item that needs one belongs on a `transform`.
  | 'instance-out-of-scope'
  // A request a `callApi` declares that cannot be sent as written: a URL that
  // is not absolute, a `{name}` segment `path` does not fill or a `path` value
  // no segment takes, a value that is not text where text is sent, or a
  // program where a value belongs.
  | 'invalid-request'
  // A `{{…}}` that is not a slot the request can fill.
  | 'invalid-slot'
  // One slot written in two places. A credential goes to one place in the
  // request, so a second placement is a second copy of it to leak.
  | 'slot-placed-twice'
  // Two different slots under one name. A slot's name is what a binding fills
  // it by, so two of them under one name would be filled with the same key.
  | 'slot-name-reused'
  // A slot outside a header value, a query value, a path value and a string in
  // the body: in the URL as written, in a header, parameter or form field name,
  // or in a GraphQL document. Those are recorded or routed on as they stand, so a
  // credential there would be logged or would choose the destination.
  | 'slot-out-of-place'
  // A path segment filled other than through `path`: a `{name}` that is not a
  // whole segment, or a value spliced into the URL's text. Only a value that
  // fills a whole segment is encoded as one.
  | 'unencoded-path-parameter'
  // A GraphQL document assembled from values rather than written as one fixed
  // string. Values travel as variables, so a payload can never change what the
  // document asks for.
  | 'string-built-graphql';

// A problem found while lowering one operation. Recorded, never thrown:
// definition build is decoupled in time from the edit that introduced the
// problem, so a throw would fail the whole module's definitions over one bad
// declaration and surface at a confusing moment.
export interface OperationLoweringIssue {
  code: OperationLoweringIssueCode;
  // The operation the problem is in.
  operation: string;
  // Where in the declaration, as a dotted path — `append.to`, `set.status`,
  // `query.filter`.
  path: string;
  message: string;
}

export interface LowerOperationDeclarationsResult {
  operations: Record<string, OperationDefinition>;
  // Every issue across every operation, in the order they were found. The
  // same issues are on the operations that carry them; this is the flat view
  // a module's diagnostics are built from.
  issues: OperationLoweringIssue[];
}

// What compiling a realm's policy found wrong with it, or found worth telling
// its author. Each is recorded against the part of the policy that caused it,
// and its `severity` says what became of that part. Most leave it inactive: a
// problem with the card as a whole leaves the policy with no rules, one with a
// rule leaves that rule out, and one with a grant leaves that grant out, or,
// for `policy-not-filterable` and `grant-paths-outside-rule`, keeps it with
// nothing it can admit. The rest of the policy applies. The codes in `KEEPS_ITS_PART` leave their part live.
export type PolicyIssueCode =
  // The realm's `policy` pointer names a card the index does not hold.
  | 'policy-card-missing'
  // The pointer names a card the index holds only as an error, or one whose
  // latest index visit failed with the failure kept off its row, so that what
  // the index holds is an earlier visit's.
  | 'policy-card-unloadable'
  // The pointer names a card that is not a `RealmPolicy`.
  | 'not-a-policy'
  // A card whose `rules` is not a list, or a rule whose `targetType` is not a
  // code ref or whose `grants` is not a list.
  | 'invalid-rule'
  // A rule whose `targetType` does not resolve against the policy card, or
  // resolves to no definition. And a grant on a rule whose type descends from
  // a type the realm has no definition of, a class its module does not export
  // among them: that type might declare the operation `nonGrantable`, so the
  // gate refuses it whatever a compiled policy holds.
  | 'unresolved-type'
  // A grant with no operation name, or a `where` that is neither BXL source
  // nor the annotated `{ bxl, snapshot }` form.
  | 'invalid-grant'
  // A rule or grant whose `paths` isn't a list of prefixes, or holds a prefix
  // the path specifier refuses. Recorded once for each such prefix. The whole
  // rule or grant is left out: leaving out only the bad prefixes could leave
  // an empty list, which means no path limit.
  | 'invalid-paths'
  // A grant whose `paths` share no path with its rule's. A target has to be
  // under both, so the grant admits nothing. It is kept.
  | 'grant-paths-outside-rule'
  // A grant on a declared create whose paths, with its rule's, don't cover
  // the directory the realm stores that create's cards in (its declared
  // directory, as the realm's settings resolve it), on a create that doesn't
  // let a caller name a creation path. A caller who can't read the realm
  // always creates in that directory, so the grant never admits one. It is
  // kept for callers who can read the realm and name a directory it covers.
  | 'grant-misses-declared-directory'
  // A grant naming an operation its rule's type neither declares nor carries
  // as a built-in behavior. A grant matches the name a caller invokes, so such
  // a grant would match nothing.
  | 'unknown-operation'
  // A grant of a history operation on `RealmPath` whose `where` reads the
  // target. A path has no fields, so the grant is left out.
  | 'path-grant-reads-target'
  // A grant naming an operation its rule's type declares but that failed to
  // lower. Invoking it is refused for every caller, so the grant would admit
  // nothing. The declaration's own issues are on the type's definition; this
  // says so where the author wrote the grant.
  | 'grants-invalid-operation'
  // A grant of authorization infrastructure: an operation declared
  // `nonGrantable` on its rule's type or on any type that type descends from,
  // or any grant on a rule whose type is a `RealmPolicy`. The gate refuses
  // both whatever a compiled policy holds, so the grant could admit nothing,
  // and recording it says so where the author wrote it. A query grant on a
  // policy type is recorded too, since it would contribute a filter that
  // lists policy cards.
  | 'grants-authorization-infrastructure'
  // A `where` that does not parse, or that the `policy` profile refuses.
  | 'invalid-predicate'
  // A `where` that calls a builtin which can hold for a value it matches only
  // in part: `contains`, a regex, a wildcard pattern, a lookup that settles
  // for the nearest value, or `startswith` and its kin anchored at anything
  // but a fixed string. `contains` holds for a caller whose id is only part of
  // a listed one, so such a grant would admit callers it does not name.
  | 'partial-match'
  // A grant on a query whose `where` does not compile to a search filter. The
  // grant is kept without one, and so admits nothing: the gate grants no
  // query, and a search reaches a query grant only through its filter.
  | 'policy-not-filterable'
  // A `where` that reads a computed value or a linked card's field without
  // the `snapshot` annotation, or that reads one no snapshot holds: a linked
  // card's field behind a list of links, a link not marked `searchable`, or a
  // link inside a contained value, a computed value inside a list, or a
  // relationship a query fills. Also a `create` grant whose `where` is judged
  // against the snapshot, since the card a create mints has no index row. The
  // grant is left out in both lanes.
  | 'unsnapshotted-policy-read'
  // A `read` or `query` grant whose document, under the link strategy that
  // governs it, carries cards of a type no rule lets a caller read, so the
  // grant hands those cards to every caller it admits. A type that is
  // authorization infrastructure counts as unreadable whatever the rules say.
  // The grant is kept: the reach is often deliberate, and this tells the
  // author it is there.
  | 'grant-reaches-ungranted-type'
  // A `query` grant whose rows' prerendered HTML can draw cards of a type no
  // rule lets a caller read. Search rows carry their renderings, and a render
  // draws the card's links whatever strategy the grant's document is served
  // under, so this is recorded independently of
  // `grant-reaches-ungranted-type`. The grant is kept, for the same reason.
  | 'render-reaches-ungranted-type'
  // A `read` or `query` grant on cards of a type the governed realm defines,
  // in a policy whose `readSource` grants reach none of the realm's code: no
  // rule on `TsFileDef` or `GtsFileDef` grants it. A caller who reaches the
  // realm only through the policy can read or find such a card, and can't load
  // the module that renders it. Also such a grant that opens to callers who
  // aren't signed in, where no code grant opens to them. The grant is kept: it
  // does what it says, and this tells the author what else the callers need.
  | 'module-not-granted'
  // A grant whose `where` names the caller who isn't signed in
  // (`"anonymous"`) on an operation whose base isn't one of
  // `ANONYMOUS_ELIGIBLE_OPERATIONS`, or on a named query. An operation a type
  // declares on an eligible base, under its own name or a base operation's, is
  // eligible. The grant is left out.
  | 'anonymous-not-base-operation'
  // A grant on a write whose `where` names the caller who isn't signed in, and
  // that has no `actingUser` saying which user such a caller's writes are made
  // as. The grant is kept for signed-in callers, and admits no write by a
  // caller who isn't signed in.
  | 'anonymous-write-without-acting-user'
  // A grant whose `where` names the caller who isn't signed in, on an operation
  // whose program, template or output reads `actor()`. The realm refuses such
  // an operation to a caller who isn't signed in before it runs, so the grant
  // never admits one. It is kept for signed-in callers.
  | 'anonymous-grant-reads-actor'
  // A grant whose `where` names the caller who isn't signed in, on a
  // `callApi` with a credential slot for the invoking user's own key
  // (`{{userKey}}`). Such a caller has no key of their own, so the realm
  // refuses them before anything is sent, and the grant never admits one. It
  // is kept for signed-in callers.
  | 'anonymous-grant-user-key'
  // An `actingUser` that is never used: on a grant whose `where` never names
  // the caller who isn't signed in, whose writes are made as themselves, or on
  // a grant for an operation that doesn't write. The grant is kept.
  | 'acting-user-never-used'
  // An `actingUser` that reads the target (`instance()`) on a grant that
  // creates cards, where the target is the card the caller sends, so the
  // caller chooses who their write is made as from among the users who may
  // write the realm. The grant is kept.
  | 'acting-user-from-submitted-card'
  // An `actingUser`, `blocklist`, `rateLimitRequests` or
  // `rateLimitWindowSeconds` that doesn't parse, is empty, or uses something a
  // grant can't use. The grant is left out.
  | 'invalid-grant-expression'
  // A `blocklist` or rate-limit expression that reads the target
  // (`instance()`), or any of them that reads `actor()`. They are settled
  // before the target is read, for a caller whose actor is always
  // `"anonymous"`. The grant is left out.
  | 'grant-expression-reads-target'
  // An expression that is a single value of the wrong kind for its field, so
  // it can never do what the field is for. The grant is kept: a blocklist
  // that can't be read refuses every caller the grant would admit, an acting
  // user that can't be one admits no write, and a rate limit that can't be one
  // is the platform's.
  | 'grant-expression-wrong-type';

// The base operations a grant may open to callers who aren't signed in, under
// their own names or through an operation a type declares on one of them. Such
// an operation is one invocation of its base, and a write it makes is made as
// the user the grant's `actingUser` names. A named query
// is the exception: it runs a stored query on the search lane, and stays a
// contract for signed-in callers. A `callApi` may be opened too, where it
// sends no key or only keys shared with the realm (`{{apiKey}}`): a shared key
// serves such a caller only where its owner allows anonymous use on the key
// itself, and counts them by address against the share's per-person rate,
// against their part of the share's daily budget, and against the key's
// anonymous cap where one is set. One that sends no
// key is limited only by the grant's own rate limit and blocklist, as any
// other operation opened to them is, and goes through the outbound guard as
// every `callApi` does.
export const ANONYMOUS_ELIGIBLE_OPERATIONS: readonly BaseOperationName[] = [
  'read',
  'readSource',
  'query',
  'create',
  'update',
  'delete',
  'transform',
  'appendContainsMany',
  'appendLine',
];

// The codes that leave the part of the policy they are recorded against live.
export const KEEPS_ITS_PART: ReadonlySet<PolicyIssueCode> = new Set([
  'grant-reaches-ungranted-type',
  'grant-misses-declared-directory',
  'render-reaches-ungranted-type',
  'module-not-granted',
  'anonymous-write-without-acting-user',
  'anonymous-grant-reads-actor',
  'anonymous-grant-user-key',
  'acting-user-never-used',
  'acting-user-from-submitted-card',
  'grant-expression-wrong-type',
]);

export type PolicyIssueSeverity = 'inactive' | 'warning';

export function policyIssueSeverity(
  code: PolicyIssueCode,
): PolicyIssueSeverity {
  return KEEPS_ITS_PART.has(code) ? 'warning' : 'inactive';
}

// A problem found while compiling a realm's policy. Recorded, never thrown,
// for the reason lowering records rather than throws: the edit that caused it
// is not the request that finds it.
export interface PolicyIssue {
  code: PolicyIssueCode;
  // Where in the policy card, as a path into its attributes —
  // `rules[0].targetType`, `rules[1].grants[0].where` — or the empty string
  // for a problem with the card as a whole.
  path: string;
  message: string;
  // What became of the part of the policy the issue is recorded against. That
  // part is the rule or grant `path` falls under rather than the leaf it
  // names: `rules[0].grants[1].where` is the grant `rules[0].grants[1]`,
  // `rules[0].targetType` is the rule `rules[0]`, and the empty path is the
  // whole policy. `inactive` means that part admits nothing: it was left out,
  // or kept with nothing it can admit. `warning` means it is live, and the
  // issue says something the author should know about what it grants.
  severity: PolicyIssueSeverity;
}

// ============================================================================
// Invoking an operation.
//
// Everything above describes an operation as it is *stored*. What follows
// describes one being *run*: what a caller names, what comes back, and how a
// refusal is spelled. The two are separate on purpose — a stored definition is
// built once when a module is indexed, while a request carries the actor and
// the payload, which are known only at invocation.
// ============================================================================

// The built-in behaviors, under the operation runtime's own name. The
// authoring API owns the list because that is where a declaration names one;
// re-stating it here lets a consumer of the runtime types stay clear of the
// card authoring surface, which only loads inside a card module.
export type BaseOperation = BaseOperationName;

// The base operations the realm resolves without reading a definition, which
// is also the set of names nothing may be declared under: the realm answers
// one of these before it would consult a type's entry, so an operation stored
// under the name would be dispatched straight past rather than run.
//
// Stated here because both ends of that rule need it and this module is the
// one both can reach — dispatch, which does the resolving, and lowering, which
// keeps such a name out of a stored entry. The authoring decorator enforces
// the same list from inside a card module, where it can refuse the
// declaration outright.
export const DEFINITION_FREE_BASE_OPERATIONS: readonly BaseOperation[] = [
  'readSource',
  'readHistory',
  'readAtRevision',
  'dryRunRevert',
  'revertHistory',
];

// The operations that run against a path in a realm rather than a card or a
// file: the realm's history operations, carried by `RealmPath` alone. Their
// target names a file, a directory (its URL ends in `/`) or the realm's root,
// and they are granted by a policy rule on `RealmPath`, narrowed by paths.
export const REALM_PATH_OPERATIONS: readonly BaseOperation[] = [
  'readHistory',
  'readAtRevision',
  'dryRunRevert',
  'revertHistory',
];

export function isRealmPathOperation(name: string): boolean {
  return (REALM_PATH_OPERATIONS as readonly string[]).includes(name);
}

export function isDefinitionFreeBaseOperation(name: string): boolean {
  return (DEFINITION_FREE_BASE_OPERATIONS as readonly string[]).includes(name);
}

// The behaviors that change stored state, which is what decides the permission
// the request needed and therefore which method may carry the batch.
//
// Exhaustive over the base operations on purpose: a further behavior has to
// say here whether it writes, rather than defaulting to "read" and reaching a
// commit from a request that was only authorized to read.
const WRITES: Readonly<Record<BaseOperation, boolean>> = {
  read: false,
  readSource: false,
  query: false,
  create: true,
  update: true,
  delete: true,
  transform: true,
  appendContainsMany: true,
  appendLine: true,
  explain: false,
  validate: false,
  // A request sent outside the realm changes nothing the realm stores.
  callApi: false,
  readHistory: false,
  readAtRevision: false,
  dryRunRevert: false,
  // A revert changes stored files, but no entry stages it: it reads the
  // realm's files and its history itself and commits its own batch under
  // its own locks (see `revert-history.ts`), so it travels in a batch of its
  // own, as a `callApi` does, and `REQUIRED_ACCESS` is what asks for write.
  revertHistory: false,
};

export function isWrite(base: BaseOperation): boolean {
  return WRITES[base];
}

// The realm permission a caller needs to invoke a behavior, which the realm
// checks whatever HTTP method carries it: a batch holding an entry that needs
// `write` travels as a `POST`, which the realm ACL judges as a write, and a
// `QUERY` batch holding one is refused. A caller the ACL declines that
// permission reaches the behavior only through a policy grant.
//
// Every write needs `write`. So do a few behaviors that change nothing the
// realm stores, which is why this is a table of its own rather than read off
// `WRITES`, and why it is exhaustive over the base operations too:
//
//   * a `callApi` acts outside the realm on the realm's behalf, which a
//     caller only permitted to read the realm may not do;
//   * the history operations show every past version of every file, deleted
//     ones among them, and who wrote each, which reading the realm as it is
//     now does not show.
//
// What needs `write` and writes nothing is not staged or committed, so the
// two questions are asked separately.
export type RequiredAccess = 'read' | 'write';

const REQUIRED_ACCESS: Readonly<Record<BaseOperation, RequiredAccess>> = {
  read: 'read',
  readSource: 'read',
  query: 'read',
  create: 'write',
  update: 'write',
  delete: 'write',
  transform: 'write',
  appendContainsMany: 'write',
  appendLine: 'write',
  explain: 'read',
  validate: 'read',
  callApi: 'write',
  readHistory: 'write',
  readAtRevision: 'write',
  dryRunRevert: 'write',
  revertHistory: 'write',
};

export function requiredAccess(base: BaseOperation): RequiredAccess {
  return REQUIRED_ACCESS[base];
}

// Whether invoking the behavior needs the realm's write authority, which is
// what decides the method a batch carrying it travels on and the permission
// the realm checks for it (see `REQUIRED_ACCESS`).
export function travelsAsWrite(base: BaseOperation): boolean {
  return REQUIRED_ACCESS[base] === 'write';
}

// What an operation runs against. An `instance` target is an existing card or
// file, addressed by URL — the identity of a thing that already has stored
// state. A `type` target names a class instead, for the operations that have
// no instance to bind to yet: a plain `create` mints a card of that type in
// that realm, and a `query` is rooted in the type it searches for.
//
// `url` is an absolute, unmapped URL. A result's ids are canonicalized to
// registered-prefix form on the way out (`@cardstack/skills/foo`), so an id
// read off one response is not usable as the next request's target without
// resolving it back — which the caller does, since resolving a prefix is the
// realm's own fetch-layer concern and no operation reaches that.
export type OperationTarget =
  | { kind: 'instance'; url: string }
  | { kind: 'type'; codeRef: CodeRef; realm: string };

export interface OperationRequest {
  target: OperationTarget;
  // The name the operation is invoked under — a declared name, or a base name
  // for the built-in behavior. Never `base`: a `delete` built on `transform`
  // is invoked as `delete`.
  name: string;
  // The payload, keyed the way the definition's `params` schema declares it.
  params?: Record<string, unknown>;
  // The invoking user, as the identity `actor()` resolves to.
  actor: string;
  // The invoking user as a session the realm vouched for end to end: not
  // revoked, not delegated to one realm, not an assumed identity. Absent for
  // anything less. `actor` is an identity to record and compare. This is the
  // one to judge a caller by in another realm, which is what an explain and a
  // validate do, and nothing else reads it.
  principal?: string;
  // The caller's own id for this request. Echoed on the realm's index event so
  // a client can tell its own write's event from anyone else's, which is what
  // lets it retire the matching optimistic entry rather than reloading.
  clientRequestId: string;
  // The version the caller believes it is writing on top of. Absent means an
  // unconditional write; present makes the write conditional, and the result's
  // `baseMatched` reports whether the target was still at that version.
  baseVersion?: string;
  // Set when the realm ACL declined this request's caller. That is the one
  // case the realm's policy decides whether the operation runs. Absent means
  // the ACL allowed the caller, or never judged the request, as with a
  // realm-internal dispatch.
  coarseDeclined?: true;
  // The refusal an archived realm answers with, for a caller its ACL declined.
  // An invocation the policy gate admits is refused with it instead of
  // running. One the gate refuses is refused as it is in an active realm, so
  // a caller no grant admits is not told the realm is archived.
  seal?: Error;
  // The request surface and route the invocation arrived on, which a policy
  // decision record names. Absent for a dispatch the realm makes itself.
  route?: PolicyRoute;
}

// A read's answer: the assembled JSON:API document, exactly as the card+json
// GET serves it — or, where the operation declares an `output`, that document
// as the projection left it.
export interface OperationDocumentResult {
  // What the caller is served. A projection replaces the assembled document
  // rather than travelling beside it, so a consumer that forgot the stage
  // exists serves the projection rather than the document it was meant to
  // replace. A projection is still a JSON:API document — the read executor
  // requires an object with an object `data`, since this is what a card+json
  // response carries — but nothing below `data` is the platform's to promise,
  // so read `projected` before reading into the document's own shape.
  document: SingleCardDocument | SingleFileMetaDocument;
  // Whether `document` is an `output` projection. A projected body is not the
  // realm's canonical representation of the card: it is per-operation, it may
  // be per-actor, and the validator the index row yields describes the
  // unprojected document, so a caller emitting HTTP headers has to keep it out
  // of every shared cache and out of the conditional fast path.
  projected: boolean;
  // The link strategy this read actually applied — the narrower of what the
  // operation declares and what the request asked for. Reported rather than
  // recomputed by a caller, because a validator has to describe the body it is
  // sent with: two strategies serve different representations of the same card
  // at the same `indexed_at`, so a caller building one folds this in.
  links: LinkStrategy;
  // What the index row this document was assembled from says about itself, in
  // the shape a headers-only read answers with. A caller computing HTTP
  // response headers needs both halves out of one read: a validator has to
  // describe the bytes it is sent with, and peeking again to obtain one lets a
  // write land in between and pairs a body with a validator for a different
  // one.
  headers: OperationRowHeaders;
  // Whether assembling this document applied a query-backed field. Such a
  // document is not a function of its own index row — a write to some other
  // card that enters or leaves the query changes it without moving this card's
  // `deps` or `indexed_at` — so nothing a caller keys on its validator would
  // ever become unreachable, and it cannot be retained.
  queryBacked: boolean;
}

// What the index row behind a read says about itself: the values the card+json
// response headers are computed from — the validator, the modification time,
// and the index-data generation and capture manifest that go into it.
// Carried by both read modes, since the document mode reports the row its body
// came from alongside the body.
export interface OperationRowHeaders {
  // Which representation these headers describe, the same discrimination
  // `data.type` makes on the document a full read answers with. A caller
  // sending them has to know: a file's metadata document is derived from the
  // bytes on disk and has no index row behind it, so it carries no validator
  // and no cache directive, while a card's does.
  type: 'card' | 'file-meta';
  indexedAt: number | null;
  lastModified: number | null;
  generation: number | null;
  captures: CaptureManifest | null;
  // The card's current render error, served as the document's
  // `meta.renderError`. It lands on the render channel without moving
  // `indexedAt`, so the validator has to carry it, as it carries `captures`.
  renderError: RenderErrorSummary | null;
  // The target's index-row dependencies. Carried because a validator is only
  // safe when none of them live in another realm: cross-realm invalidation
  // does not cascade `indexed_at`, so a stable local one does not mean the
  // assembled `included[]` is current, and a caller that emitted an ETag
  // anyway would serve a 304 against stale foreign content. Whoever computes
  // the headers makes that call, so they need what it rests on.
  deps: string[] | null;
}

// A headers-only read's answer: the row, and nothing assembled from it. No
// body is produced, which is the whole difference between the two modes.
export interface OperationHeadResult extends OperationRowHeaders {
  // Whether the full read of this target would answer with an `output`
  // projection. Reported by the headers mode although it projects nothing,
  // because a `HEAD` states the headers the `GET` would send and those differ
  // for a projected body — see `projected` on the document result.
  projected: boolean;
  // The link strategy the full read of this target would apply. Reported by
  // the headers mode although it assembles nothing, for the same reason
  // `projected` is: a `HEAD` states the headers a `GET` would send, and the
  // validator among them names the shape the body would take.
  links: LinkStrategy;
}

// The stored bytes of a resource, and what the byte-serve headers are computed
// from. This is the representation the source and byte-serve routes answer
// with: a card instance's `.json`, a module's text, an image's bytes — the
// resource exactly as it sits on disk, with no assembly and no index read
// behind it.
export interface OperationSourceResult {
  // Inferred from the path's extension by `inferContentType`, which is what
  // both byte routes infer theirs with. A path with no extension the platform
  // knows resolves to `application/octet-stream`, the byte-preserving
  // default.
  contentType: string;
  lastModified: number;
  // When the realm first saw this path, in epoch seconds, and null where it
  // holds no record of it — a file written outside the realm's own write path,
  // say. The byte serve omits `x-created` in that case rather than
  // substituting the modification time, so this reports the absence rather
  // than filling it in.
  created: number | null;
  // The content hash of the stored bytes — the same identity the rest of the
  // project calls `version`.
  //
  // Two things a facade building a validator from it has to know. It is not by
  // itself the byte routes' `ETag`: the source route builds one from a hash for
  // a `.json` or an executable extension and from `lastModified` for
  // everything else, so which of the two to reproduce is the facade's choice
  // — but a content identity is reported for every path, whether or not the
  // route serving it asks for one, so the choice is never forced by an absent
  // value. Null means only that the realm could neither recall a fingerprint
  // nor read one within a bounded cost. And `computeContentHash` samples above
  // its whole-content limit, so a large file's hash covers its head, tail and
  // length rather than all of it — `isSampledContentHash` tells one from the
  // other, and the realm's own `ETag` joins a sampled hash with `lastModified`
  // rather than trusting it alone.
  version: string | null;
  // The byte size, where the adapter knew it from the stat it already
  // performed, and null where knowing it would cost reading the bytes — the
  // same way the two values above report what the realm cannot say. A facade
  // needs it for `Content-Length` and to decide whether it can offer a `Range`
  // at all. The bounded-read capability itself does not travel here — it is a
  // function on the adapter's handle — so a facade serving 206s reads from the
  // handle rather than from this result.
  size: number | null;
  // The bytes. Absent in the headers-only mode, which is the whole difference
  // between the two: a `HEAD` reports the metadata above and would discard
  // this. Whatever form the realm's file adapter produced — a string, a byte
  // array, or an unread stream — so a caller hands it to a response body
  // rather than materializing it.
  //
  // Reading this property is what opens a streaming adapter's stream, so it is
  // the caller's decision when — and whether — that happens. The bytes mode
  // reports the same metadata as the headers-only mode whether or not anything
  // reads this, which is what lets a caller ask for the bytes and then answer
  // 304, or serve a range from the handle, without stranding a stream it never
  // sends.
  //
  // The metadata above describes the handle as it opened; the bytes are read
  // from it afterwards. A write landing in between pairs one with the other,
  // the same way it does for a byte route reading the same handle.
  body?: OperationSourceBody;
  // Opens `body` and reports the byte length of exactly what it delivers,
  // where the adapter can measure the bytes it opened. `size` above comes
  // from the stat the handle opened with, and on a network filesystem that
  // stat can describe a version of the file another host has since replaced;
  // a response that declares it as `Content-Length` while streaming the
  // current bytes declares a length its body does not have. A facade sending
  // the whole body takes the length from here. The content returned is the
  // same stream `body` yields, so reading both opens one stream. Absent in
  // the headers-only mode and for an adapter that cannot measure what it
  // opens.
  // `lastModifiedMs` is the opened content's modification time, which tells a
  // facade whether the validators it built from the handle's stat describe
  // these bytes. Undefined when the open finds the file gone: another host's
  // delete can be invisible to the handle's stat until the file is opened.
  openBody?: () => Promise<
    | {
        body: OperationSourceBody;
        size?: number;
        lastModifiedMs?: number;
      }
    | undefined
  >;
}

export type OperationSourceBody =
  | string
  | Uint8Array
  | ReadableStream<Uint8Array>
  | Readable;

// A write's answer: the identity of what was written and the version it now
// holds, without reprinting the document. A caller that wants the new state
// reads it; a caller that wrote it already has it, and the common case is a
// client reconciling its own optimistic entry, which needs the version and
// nothing else.
export interface OperationIdentityResult {
  id: string;
  // Echoed by a create, so a caller can match the URL the realm minted back to
  // the `lid` it named the card with. A `lid` is the caller's own id for a card
  // that does not exist yet, so this is the only thing that ties the two
  // together — nothing in the minted URL carries it once the realm has chosen
  // one.
  lid?: string;
  meta: {
    // The token a later request passes as `baseVersion`.
    version: string;
    generation: number | null;
    // The batch answered before its index pass landed, so `generation` is not
    // known yet. The pass still lands, and the index event it broadcasts
    // carries the generation. Its absence does not say the index is current:
    // a write that left the file's bytes as they were queues no pass of its
    // own and reports `generation: null` without it, while an earlier write's
    // pass for the same file may still be in flight.
    indexPending?: true;
    lastModified: number | null;
    // When the file behind this entry was first written, as the realm
    // recorded it. Reported for the same reason as `lastModified` beside it:
    // both are facts about the stored file that the commit already holds, and
    // reading either back afterwards would be a second query against a row a
    // concurrent removal may have taken away. A file is created once, so this
    // does not move when the file is rewritten. Null where the realm has no
    // record of one.
    created: number | null;
    // Whether this entry left the file holding something other than what it
    // held when the entry staged. False where the work came out identical to
    // what was already stored — a patch that changes nothing — which the
    // commit leaves alone, modification time and all.
    changed: boolean;
    // The bytes the file now holds, for a caller that asked for them with
    // `reportStoredContent`. Absent otherwise, and absent for an entry whose
    // content is not a document the caller could read.
    storedContent?: string;
    // The fields the entry's card was sent that its type doesn't declare, so
    // the write left them out, on a create or an update. Absent when it left
    // out none. Each names at most 100, and `droppedFieldsTruncated` is set
    // when more were left out than they name.
    droppedAttributes?: string[];
    droppedRelationships?: string[];
    droppedFieldsTruncated?: true;
    // Present only on a conditional write: whether the target was still at
    // the `baseVersion` the request named. A false here is not an error — the
    // write happened, and the caller decides what a moved base means.
    baseMatched?: boolean;
    // What running the operation read, for the operations that run a program.
    // A program reads from three layers and only one of them is the card's own
    // stored document, so this is how a caller tells a value that was stale
    // from one that was never there.
    diagnostics?: OperationDiagnostics;
  };
}

// An explain's answer: what the policy gate of the target's realm decides for
// the question it was asked, and why. It is carried on the wire as it is here,
// so a card reading it back reads this shape.
export interface OperationExplainResult {
  explanation: PolicyExplanation;
}

// A listing explain's answer: one page of the target realm's cards, each
// explained as the single question would explain it. Carried on the wire as
// `{ explanations, page }`.
export interface OperationExplainListingResult {
  listing: PolicyExplanationListing;
}

export interface PolicyExplanationListing {
  // One per card on the page, in the page's order.
  explanations: PolicyExplanation[];
  // The page this is, and how many cards the listing pages through. `size` is
  // the size asked for, so a last page can hold fewer, as can a page a card
  // was removed from while it was explained.
  page: { number: number; size: number; total: number };
  // Present where the listing was answered against a draft, as on a single
  // explanation.
  draft?: { issues: PolicyIssue[] };
}

// The most questions one request may have explained: one listing's page, or,
// inside a batch, the questions of every explain entry in it together, where
// a listing entry counts as the page it asks for. An explain answers per
// question what a capability check answers per pair, and more, so a request
// explains no more questions than a capability check checks pairs. Refused
// whole above it, before anything is explained: who can read a card is every
// actor, and what an actor can reach is every card, so an uncapped explain is
// an enumeration.
export const EXPLAIN_CAP = CAPABILITY_CHECK_CAP;

// ============================================================================
// What an explain says.
//
// A realm's policy widens what its ACL allows, and a policy wider than its
// author meant produces no error anywhere: nothing fails, so nothing reports.
// An explain is how a realm owner asks instead. Given an actor, a target and
// an operation, it runs the target realm's policy gate exactly as an
// invocation would, stops at the decision, and reports how the gate reached
// it: whether the realm's ACL settled the question before any policy was
// consulted, which of the policy's rules govern the target's type, what each
// of their grants for the operation said, and what the gate decided.
//
// Nothing is invoked and nothing is written. The decision is the gate's own,
// reached along the same code path, so an explain and the invocation it
// describes agree for as long as nothing they read changes in between. A
// write's predicate is the exception to "the same moment": an invocation
// decides it under the write lock, and an explain against the card as it is
// stored now, which is the card the lock would hold if no other write landed
// first.
// ============================================================================

export interface PolicyExplanation {
  // The question, as the realm read it. `actor` is null for a caller who
  // presents no credentials, and `target` is the card's URL.
  actor: string | null;
  target: string;
  operation: string;
  // What the target realm's own ACL allows the actor. Where it allows the
  // lane the operation is in, the policy is never consulted, and `rules` is
  // empty.
  acl: { read: boolean; write: boolean };
  decision: PolicyExplanationDecision;
  reason: PolicyExplanationReason;
  // The refusal the invocation would answer the actor with, exactly as the
  // actor would receive it: a 404 for an actor who may not read the target's
  // realm, whatever the reason, and the reason's own status and code for one
  // who may. Absent where the invocation would be admitted.
  refusal?: { status: number; code: OperationErrorCode };
  // Every rule whose `targetType` is the target's type or one it descends
  // from, in the order the policy lists them, each with the grants in it that
  // name the operation. A rule governing the type with no grant for the
  // operation is here with no grants, since that is what an author looking
  // for the missing grant needs to see.
  rules: ExplainedPolicyRule[];
  // The grant that admitted the invocation, where one did: its position in
  // `rules`, and in that rule's `grants`.
  admittedBy?: { rule: number; grant: number };
  // Present where the question was answered against a draft rather than the
  // policy in force: what compiling the draft recorded against it, in the
  // shape the policy's own issues take. A draft is compiled in memory for this
  // answer alone, and nothing about the policy in force changes.
  draft?: { issues: PolicyIssue[] };
  // Present for a question asked about a search: what the target realm's
  // policy composes into it.
  search?: ExplainedSearch;
  // Present for a question asked about a caller who isn't signed in: the
  // rate limit a grant that sets none counts such callers against.
  anonymous?: ExplainedAnonymousAccess;
  // Present for a question about a create of a type, asked where nothing is
  // stored yet: where the realm would store the card, worked out as the create
  // would work it out for the actor.
  placement?: ExplainedPlacement;
}

// Where a create would store its card, as an explain reports it.
export interface ExplainedPlacement {
  // Realm-relative: the card's file where its path is fixed, as a creation
  // path fixes it, and otherwise the directory it lands in, where the realm
  // picks its id. Absent where the realm can't place the card, which
  // `refusal` then explains.
  path?: string;
  kind?: 'file' | 'directory';
  // What decided the path: the default path at the realm's root, a directory
  // the question named, a creation path it named, or the directory the create
  // declares.
  from: 'default' | 'directory' | 'creation-path' | 'declared-directory';
  // For a declared directory: the realm setting it is read from, and whether
  // the realm sets it, or the declaration's default applied.
  setting?: { name: string; set: boolean };
}

// How a realm treats callers who aren't signed in, as an explain reports it.
export interface ExplainedAnonymousAccess {
  // The platform's limit, which applies to every grant that leaves a rate-limit
  // expression out, or whose expression produces no limit.
  platformLimit: { requests: number; windowSeconds: number };
}

// ============================================================================
// The search lane, as an explain reports it.
//
// A search is not decided by the gate. It is authorized on the search engine,
// which composes the grants that admit it into its filter, so it answers with
// the rows those grants admit rather than admitting or refusing a card. And it
// reads the index, so it is only as fresh as the index: a write the direct
// lane sees on the next request, a search sees once the index has it. An
// explain of a search reports both, so the answer says what the search would
// return and how stale that could be.
//
// `decision` reads accordingly: `allowed` is a search that runs, unscoped where
// the realm's ACL lets the actor read the realm (`reason` is `acl`, with no
// fragment) and scoped by the fragment where a grant admits it (`granted`).
// `denied` is a search that answers with no rows, which is no refusal, so no
// `refusal` accompanies it.
// ============================================================================
export interface ExplainedSearch {
  // The name a grant must carry to contribute: a named query's own name, or
  // `query` for an ad-hoc search.
  operation: string;
  // The types whose rules the policy consults: the one a named query is
  // declared on, or each type an ad-hoc search's filter anchors to. Empty for a
  // filter that anchors to none, which no grant reaches.
  types: CodeRef[];
  // The search's own filter, as the realm runs it: a named query's declaration
  // lowered with its params and the actor, or an ad-hoc search's filter as it
  // was sent. Absent for a declaration that filters on nothing.
  filter?: SearchEntryWireFilter;
  // What the policy composes into the search, in the grammar a search is
  // written in: the filter of every grant that admits it, any-composed. The
  // search runs `{ every: [filter, fragment] }`. Absent where the policy
  // contributes nothing: the realm's ACL lets the actor read the realm, so no
  // policy is consulted, or no grant admits the search, so it has no rows.
  fragment?: SearchEntryWireFilter;
  // How far behind its source the index the search reads is, as the realm's
  // queue records it.
  index: ExplainedIndexLag;
}

export interface ExplainedIndexLag {
  // The passes that write the realm's index and have yet to land. Until one
  // lands, a search answers from the index as it was before the change it
  // carries: a card written since can still match, or fail to, as it did.
  pending: number;
  // How long the oldest of them has been waiting, in milliseconds. Absent
  // where none is.
  oldestPendingMs?: number;
}

export type PolicyExplanationDecision =
  // The invocation would be admitted. It can still refuse for reasons of its
  // own, which are no part of authorization: a param it was not sent, an
  // assertion the card does not satisfy.
  | 'allowed'
  // The invocation would be refused.
  | 'denied'
  // Deciding it fails: the policy would not load, or a predicate threw. The
  // invocation would be refused with a 500, and so would every other
  // invocation that reached the same fault.
  | 'failed'
  // Asked about a path where nothing is stored yet: no grant admits it
  // whatever the card, and a grant whose `where` reads the card matches its
  // type and paths, so the answer depends on the card the caller would send or
  // the card that would be there. Never the answer about a stored target.
  | 'depends-on-card';

export type PolicyExplanationReason =
  // The realm's ACL allows the actor this operation's lane, so the policy is
  // not consulted.
  | 'acl'
  // A grant admits it: one with no condition, or one whose predicate held.
  | 'granted'
  // No rule governing the target's type has a grant for the operation. On the
  // search lane, none has one that compiled to a search filter.
  | 'no-grant'
  // Grants for the operation match the target's type, but none of them has
  // both its own paths and its rule's covering the target's path, or where a
  // create would store its card.
  | 'outside-paths'
  // Grants for the operation matched, and none of their predicates held.
  | 'predicate-false'
  // A predicate threw. Grants union, so this is the answer only where no
  // other matching grant held.
  | 'predicate-threw'
  // The operation is kept out of every policy's reach: declared
  // `nonGrantable` on the target's type or a type it descends from, or an
  // explain or a validate, which no grant reaches.
  | 'non-grantable'
  // The operation is a query. A query is not invoked on a card: it is named,
  // with the type that declares it, in a search, and the search decides what
  // it returns by composing into it the filter of each grant the actor holds
  // on it. So invoking it on the card is refused whatever the policy grants,
  // and this explanation reports no rule for it.
  | 'query-lane'
  // Any operation on the realm's policy card or on its config card, or one
  // that reads, changes or mints any policy card, which no grant reaches
  // whatever the card's type declares.
  | 'authorization-infrastructure'
  // An update of the script file a switched-on automation names, which only
  // the realm's direct writers may change, whatever the grants say (ADR 028
  // §1.2).
  | 'automation-script'
  // The target is nothing a rule can be matched against for this operation:
  // a card whose index row records an error, so its type is unknown; a file,
  // for anything but a read of its stored bytes; or stored bytes with no type
  // to match, which is what an empty path is.
  | 'unmatchable-target'
  // The operation is not one the target carries: resolving it refused before
  // the policy could be consulted. `refusal` says how. It is absent for a
  // search naming a query on a type whose module the actor may not read: that
  // search is answered with no rows, as a declared query that admits nothing
  // is, rather than with a refusal that would describe what the type declares.
  | 'not-resolved'
  // The actor presented no credentials, and the ACL does not allow an
  // anonymous caller this lane. The policy admits only an authenticated
  // caller, so the invocation is answered with a 401 before anything about
  // the target is read.
  | 'actor-required'
  // The operation, as the target's type declares it, reads `actor()`, and
  // the caller isn't signed in, so has no actor for it to read. Where a grant
  // opens the operation to such callers, the grant doesn't apply to them.
  // Where the ACL lets anyone invoke it, the realm refuses the invocation
  // with a 401 before it runs.
  | 'reads-actor'
  // The realm names a policy it cannot load.
  | 'policy-unloadable'
  // The decision is `depends-on-card`.
  | 'depends-on-card';

export interface ExplainedPolicyRule {
  targetType: { module: string; name: string };
  // Where the rule is in the policy card, as a path into its attributes in
  // the form a policy issue's `path` takes: `rules[2]`.
  path: string;
  // The prefixes every grant in the rule is limited to, as the author wrote
  // them. Absent for a rule with no path limit.
  paths?: string[];
  grants: ExplainedGrant[];
}

export interface ExplainedGrant {
  // Where the grant is in the policy card, as `rules[2].grants[1]`, so an
  // explanation and an issue name the same grant the same way.
  path: string;
  // The prefixes the grant is limited to, as the author wrote them. Absent for
  // a grant with no path limit.
  paths?: string[];
  // The predicate as the author wrote it. Absent for a grant with no
  // condition.
  where?: string;
  // What the predicate reads. `stored` is the target's own stored source
  // (tier 0): its scalars, contained values and relationship links, as fresh
  // as the last write. `snapshot` is a predicate annotated as reading computed
  // values or linked cards (tiers 1 and 2), judged against the stored source
  // with the index's values for those laid under it. The index lags the
  // stored source, so such a grant decides on what the card held when it was
  // last indexed.
  tier?: 'stored' | 'snapshot';
  outcome: ExplainedGrantOutcome;
  // On the search lane, whether the grant compiled to a search filter, which
  // is what it composes into the search: as it is, or, for a predicate that
  // reads nothing of the card, only where its `outcome` is `held`. One whose
  // predicate has none admits no search (`policy-not-filterable`). Absent on
  // the direct lane.
  filterable?: boolean;
  // Present where the grant's `where` names the caller who isn't signed in:
  // each of its expressions as written, and what it produced.
  anonymous?: ExplainedGrantAnonymous;
  // What compiling the policy recorded against this grant: the warnings it
  // still applies under. A grant an issue left out of the policy isn't here
  // to carry it, and appears only in the policy's own issues.
  issues?: PolicyIssue[];
}

export interface ExplainedGrantAnonymous {
  // For a grant on a write: the user such a caller's writes are made as, or
  // why its `actingUser` names no one who may write the realm. An expression
  // that reads the target is reported with what it produced for the target
  // the question named, where the gate got as far as asking.
  actingUser?: {
    expression?: string;
    user?: string;
    failure?: ActingUserFailure;
  };
  // The addresses the grant refuses. `invalid` holds what isn't an address or
  // a range, and `failed` says why the expression produced nothing; with
  // either, the grant admits no caller who isn't signed in.
  blocklist?: {
    expression: string;
    entries?: string[];
    invalid?: string[];
    failed?: string;
  };
  // The limit the grant counts such callers against, each half from its
  // expression where that produced one and from the platform's limit
  // otherwise.
  rateLimit: {
    requests: number;
    windowSeconds: number;
    requestsFrom: 'grant' | 'platform';
    windowSecondsFrom: 'grant' | 'platform';
    requestsExpression?: string;
    windowSecondsExpression?: string;
  };
}

// Why a grant's `actingUser` names no one a write can be made as:
// - `expression-failed`: the expression produced no value.
// - `not-a-matrix-id`: it produced something that isn't a Matrix user id.
// - `no-write`: the user it names may not write the realm.
export type ActingUserFailure =
  | 'expression-failed'
  | 'not-a-matrix-id'
  | 'no-write';

export type ExplainedGrantOutcome =
  // A grant with no condition. It admits the invocation outright.
  | 'unconditional'
  | 'held'
  | 'did-not-hold'
  | 'threw'
  // The grant's paths, or its rule's, don't cover the target's path, or where
  // a create would store its card, so the gate set it aside without
  // evaluating it.
  | 'outside-paths'
  // The gate decided without evaluating it: an earlier grant admitted the
  // invocation, or a refusal came first. On the search lane every predicate
  // that reads the card is this: a search runs a grant's filter over the index
  // rather than evaluating its predicate per card. One that reads nothing of
  // the card is settled once for the actor, and answers `held`,
  // `did-not-hold` or `threw`. It is also a predicate the realm failed to
  // evaluate, by failing to load the evaluator or to read the settings or
  // index row the predicate reads, where another grant admitted the
  // invocation. Where none did, the explain fails as the gate did.
  | 'not-evaluated'
  // Asked about a path where nothing is stored yet: the grant's type and
  // paths match, and its `where` reads the card, which there isn't one of to
  // read, so it wasn't evaluated.
  | 'depends-on-card';

// A validate's answer: what the policy card it was invoked on compiles to, or,
// invoked on a realm's config card, what the card its pointer names compiles
// to there. It
// is carried on the wire as it is here, so a card reading it back reads this
// shape.
export interface OperationValidateResult {
  validation: PolicyValidation;
}

// ============================================================================
// What a validate says.
//
// A policy that compiles in part is in force in part: a grant that does not
// compile is inactive, and the rest of the policy applies. That is exactly
// what an author misreads when the only record of it is a log line the
// operator reads. A validate is how the card tells its author instead. It
// compiles the card as a realm that names it compiles it, and reports every
// issue compiling recorded and every rule and grant that compiled.
//
// The card is compiled as it stands, from what its latest index visit
// recorded, and from nothing earlier. Nothing is cached and nothing is
// activated, so a realm's compiled policy is unaffected by one. A realm that
// names the card holds its own compilation, revalidated within a few seconds
// of any change to the card or to a type its rules name, so a fix the card
// shows here is in force there within that bound.
//
// Every realm that names the card compiles it mostly from what a validate
// reads: the card's row, and the definitions of the types its rules name. So
// what a validate reports is, almost always, what each of them holds, however
// many there are, and a card no realm names yet reports the same, which is how
// a draft is checked before any realm is pointed at it. Two inputs can differ.
// A type in a realm the server has not mounted, such as one another realm
// server serves, is read by each realm as its own owner, so a realm whose
// owner may not read it there holds the rule as unresolved where a validate
// does not. And a query grant whose filter compares a field is checked against
// the descendants of its rule's type that the compiling realm holds cards of.
// A validate compiles in the card's own realm and checks against that realm's
// cards, so a realm naming the card that holds a descendant the card's realm
// does not can record `policy-not-filterable` where a validate does not.
//
// Invoked on a realm's config card, a validate answers for the card that
// realm's pointer names instead, compiled as that realm compiles it: with the
// realm's own compile environment, which its policy cache compiles with too.
// So neither input above differs, and what it reports is what that realm
// holds. That is also where the problems with the pointer show, which have no
// policy card to land on: a pointer naming a card the index does not hold, or
// one that is not a RealmPolicy. The pointer can name a card in any realm, and
// whether a card is there is what a refusal withholds from a caller who cannot
// read its realm. So the realm holding the card must be one the caller reads,
// judged before anything about the card is read, as well as every other realm
// compiling read.
// ============================================================================

export interface PolicyValidation {
  // The policy card, and the `meta.version` of the stored source compiling
  // read. Absent when what the index holds of the card is an earlier visit's.
  //
  // `card` is absent only on a validate of a realm's config card, for a realm
  // that names no policy, including one whose pointer the realm could not
  // read as a card's id. Such a realm is governed by its permissions alone,
  // and `realms`, `issues` and `rules` are empty.
  card?: string;
  version?: string;
  // The realms this server serves whose index compiling read: the card's own,
  // and each one a type its rules name, or a type those descend from, is
  // defined in. A change indexed in any of them can change what the card
  // compiles to, so a view that shows a validation asks again when one of them
  // is indexed. The caller may read every one of them, since a validate is
  // refused to anyone who may not.
  realms: string[];
  // Set when the policy as a whole did not compile. A realm that names it
  // grants nothing through it, and refuses every caller its ACL declines with
  // a 500. `issues` says why, and `rules` is empty.
  uncompilable?: true;
  // Every issue compiling recorded, in the order it found them, each with the
  // rule and grant its `path` falls under.
  issues: ValidatedPolicyIssue[];
  // The rules that compiled, in the order the card lists them, each with its
  // grants that compiled. This is what a realm naming the card puts in force.
  // A rule or grant the card holds that is not here is inactive, and an issue
  // says why. A grant here can still admit nothing, and says so with
  // `admitsNothing`.
  rules: ValidatedPolicyRule[];
}

export interface ValidatedPolicyIssue extends PolicyIssue {
  // The position in the card's `rules` of the rule the issue is recorded
  // against, and in that rule's `grants` of the grant. Absent where the issue
  // is about the card as a whole, or, for `grant`, about a rule.
  rule?: number;
  grant?: number;
}

export interface ValidatedPolicyRule {
  // Where the rule is in the policy card, as `rules[2]`.
  path: string;
  grants: ValidatedGrant[];
}

export interface ValidatedGrant {
  // Where the grant is in the policy card, as `rules[2].grants[1]`.
  path: string;
  // Set on a grant that compiled and can admit nothing, with the reason. The
  // policy keeps such a grant exactly as it compiled, so it is in force, and it
  // has no invocation to admit.
  admitsNothing?: ValidatedGrantInertia;
}

// ============================================================================
// callApi: a declared request to a service outside the realm.
// ============================================================================

// Whose key a slot is filled with: the invoking user's own (`userKey`), or one
// the realm holds (`apiKey`).
export type CallApiSlotKey = 'userKey' | 'apiKey';

// Where in the request a slot stands, which is also where its value is sent.
export type CallApiSlotPlacement = 'header' | 'query' | 'path' | 'body';

// One credential the request carries, as lowering found it written. The
// request template keeps the slot's text exactly where the author put it; this
// is the index of them, read without walking the template.
export interface CallApiSlot {
  // What a binding fills it by: the name after the colon, or the key's own
  // name for a slot written without one.
  name: string;
  key: CallApiSlotKey;
  // Applied to the value before it is sent. `basic` is the base64 of the value
  // as HTTP Basic authentication takes it.
  transform?: 'basic';
  placement: CallApiSlotPlacement;
  // The dotted path to the string that carries it — `headers.authorization`,
  // `json.auth.token`.
  at: string;
  // The kind of key the declaration says fills it. Absent, the kinds that fit
  // follow from where it stands (`slotKeyKinds`).
  keyKind?: CallApiKeyKind;
}

export type CallApiBodyTemplate =
  | { kind: 'json'; value: OperationTemplate }
  // Sent as `application/x-www-form-urlencoded`: each member a name and its
  // value, nested members named with brackets (`encodeFormBody`).
  | { kind: 'form'; fields: Record<string, OperationTemplate> }
  | {
      kind: 'graphql';
      document: string;
      variables?: Record<string, OperationTemplate>;
    };

export interface OperationCallApi {
  method: CallApiMethod;
  // Absolute and serialized as the URL parser does, with each segment `path`
  // fills still written `{name}`.
  url: string;
  // Where the request goes: the origin and the path up to and including the
  // last `/` before the first `{name}` segment, or the path's last `/` when it
  // has none, serialized as the URL parser does. Every request this
  // declaration builds must stay under it (`destinationCovers`), and it is the
  // unit a key is approved for: nothing reads it for that until a binding
  // fills a slot.
  destination: string;
  path?: Record<string, OperationTemplate>;
  headers?: Record<string, OperationTemplate>;
  query?: Record<string, OperationTemplate>;
  body?: CallApiBodyTemplate;
  slots: CallApiSlot[];
  // Each instance is approved on its own: the binding that fills a slot names
  // the card the operation is invoked on, so one card's key is never another
  // card's (a webhook per channel card, say). Absent, one binding per realm
  // serves every invocation there, on any instance or on the type.
  perInstance?: true;
}

// What a `callApi` answers with: the vendor's response, whatever its status.
// A 404 or a 500 from the vendor is an answer the card reads, not a refusal
// the realm makes.
export interface CallApiResponse {
  status: number;
  // The response headers that describe the body rather than the vendor's
  // infrastructure or session, lower-cased.
  headers: Record<string, string>;
  // Parsed when the vendor sends JSON, text otherwise, and null when there is
  // no body. Every credential the request carried is removed from it.
  body: JsonValue | string | null;
}

// A `callApi`'s answer as an operation result: the response, or what the
// declaration's `output` maps it to.
export interface OperationCallApiResult {
  callApi: unknown;
}

// A history operation's answer: what the realm's history holds for the path,
// with how far recording has got (see `read-history.ts`).
export interface OperationHistoryResult {
  history: Record<string, unknown>;
}

export type ValidatedGrantInertia =
  // A grant on a query whose `where` compiled no search filter. A query is
  // authorized only by composing a grant's filter into the search, and the
  // gate refuses every invocation built on one, so the grant has nothing to
  // compose. `policy-not-filterable` says why there is no filter.
  | 'unfilterable'
  // A grant whose paths share none with its rule's. A target has to be under
  // both, so no target is. `grant-paths-outside-rule` says so.
  | 'outside-rule-paths';

// A `delete` answers with `null`: there is no state left to describe.
export type OperationResult =
  | OperationDocumentResult
  | OperationHeadResult
  | OperationIdentityResult
  | OperationSourceResult
  | OperationExplainResult
  | OperationExplainListingResult
  | OperationValidateResult
  | OperationCallApiResult
  | OperationHistoryResult
  | null;

export function isDocumentResult(
  result: OperationResult,
): result is OperationDocumentResult {
  return result != null && 'document' in result;
}

export function isHeadResult(
  result: OperationResult,
): result is OperationHeadResult {
  return result != null && 'indexedAt' in result;
}

export function isIdentityResult(
  result: OperationResult,
): result is OperationIdentityResult {
  return result != null && 'id' in result;
}

// Keyed on `contentType` rather than on `body`, which the headers-only mode
// leaves out: a guard that read the body would report false for exactly the
// result a `HEAD` asks for.
export function isSourceResult(
  result: OperationResult,
): result is OperationSourceResult {
  return result != null && 'contentType' in result;
}

export function isExplainResult(
  result: OperationResult,
): result is OperationExplainResult {
  return result != null && 'explanation' in result;
}

export function isExplainListingResult(
  result: OperationResult,
): result is OperationExplainListingResult {
  return result != null && 'listing' in result;
}

export function isValidateResult(
  result: OperationResult,
): result is OperationValidateResult {
  return result != null && 'validation' in result;
}

export function isCallApiResult(
  result: OperationResult,
): result is OperationCallApiResult {
  return result != null && 'callApi' in result;
}

export function isHistoryResult(
  result: OperationResult,
): result is OperationHistoryResult {
  return result != null && 'history' in result;
}

export type OperationErrorCode =
  // No operation of that name, and the name is not a base operation the
  // target's def type carries.
  | 'unknown-operation'
  // The name resolves to a behavior the target's def type does not carry — a
  // `transform` on a file, anything at all on a field.
  | 'operation-not-allowed'
  // The stored definition is flagged `invalid`: lowering recorded findings
  // against the declaration, so there is an operation by that name but no
  // runnable form of it. Distinct from `unknown-operation` so an author sees
  // what is wrong with the declaration rather than being told it does not
  // exist.
  | 'invalid-operation'
  // The payload does not satisfy the definition's `params` schema, or a
  // marker in the operation references something this invocation cannot
  // supply.
  | 'invalid-params'
  // Nothing at the target's URL.
  | 'target-not-found'
  // The target's source file is on disk but the realm has not indexed it yet.
  // Separate from `target-not-found` because waiting resolves it: the write
  // landed and the index row is coming. It is about the target's index row
  // alone; a type definition the request is waiting on is
  // `definition-not-ready`.
  | 'target-not-indexed'
  // A type definition the request needs can't be read just now. Definitions
  // come from the realm's definition cache, not from the index: on a miss the
  // realm renders the module, and a render that has not finished within the
  // request's deadline turns the request away rather than holding it open, as
  // does a lookup that failed transiently (its module's render timed out, or
  // the prerenderer was unavailable). Nothing was done and nothing the caller
  // sent is wrong, so it carries a 503 with `meta.retryAfterSeconds`, and a
  // retry gets a fresh lookup: the render keeps going, and a transient
  // failure's cached error expires within that interval.
  | 'definition-not-ready'
  // The target exists but its index row is an error row, so there is no clean
  // state to work from. The row's own HTTP status carries through, which is
  // why this is distinct from `internal-error`: a recorded 403 is the caller's
  // to act on, not the realm's.
  | 'target-errored'
  // A precondition the operation's program asserts did not hold.
  | 'assertion-failed'
  // The request named a `baseVersion` the target is no longer at, on an
  // operation that requires the base to match.
  | 'version-conflict'
  // A conditional request could not be decided, as distinct from being
  // decided against: the realm could not establish that the state it would
  // compare is current, so it refused rather than answer from state it knows
  // may be behind. Carries a 5xx rather than a 412 because nothing about the
  // caller's request is wrong and repeating it unchanged is the remedy.
  //
  // Internal taxonomy on the card verbs. Those refusals reach a client as a
  // status and a sentence — `#cardWriteRefusalValue` carries the status and the
  // detail, not this — so a caller there tells this from any other 5xx by
  // what the detail says. It is on the wire only where an operation result
  // carries its own error, which is the envelope.
  | 'precondition-unverifiable'
  // The operation reads the invoking actor and the request authenticated
  // nobody. Distinct from `invalid-params` because nothing the caller sent is
  // wrong: the remedy is credentials, which is what its 401 says.
  | 'actor-required'
  // The realm ACL declined the caller, and no grant in the realm's policy
  // admits this operation on this target. The detail is the same whether the
  // target exists or not, and whatever the policy holds, so the refusal says
  // nothing about the realm beyond the fact of the refusal. It reaches the
  // wire only for a caller who may read the realm: one who may not is told
  // `target-not-found` instead (see `refusalForNonReader`).
  | 'operation-not-permitted'
  // The realm ACL declined the caller, no grant in the realm's policy admits
  // this operation on this target, and a predicate threw while the gate was
  // deciding. That is a fault in the policy rather than anything the caller
  // did, so it carries a 500. It is distinct from `internal-error` because it
  // is a refusal too, and one only a card or type a rule names can raise: a
  // caller who may not read the realm is told `target-not-found` instead (see
  // `refusalForNonReader`).
  | 'policy-predicate-failed'
  // An explain was asked about a target whose realm does not name the policy
  // card it was invoked on. The card governs nothing there, so there is
  // nothing for it to explain: the explain belongs on the card that realm's
  // `policy` key names.
  | 'policy-not-in-force'
  // The bytes an operation would store are over the realm's ceiling for a
  // card or a file of that kind. Separate from `invalid-params` because the
  // payload is well formed and the remedy is to send less of it, and because
  // it carries the realm's own 413.
  | 'payload-too-large'
  // The operation is sound but is not carried out here. A `query` is the case:
  // it is planned and run on the search engine, so reaching the operation core
  // with one means the caller used the wrong entry point.
  | 'wrong-entry-point'
  // An automation run's batch removes a file, or writes a realm the run may
  // only read. A run's writes are staged in its own realm's overlay, which
  // holds a file's bytes with nothing to mark a removal. Carries a 403.
  // Nothing was staged.
  | 'run-write-not-staged'
  // An automation run's batch sends a `callApi` in a realm other than its
  // automation's own. A run's calls are metered and reported in its own
  // realm, so a run sends them only there. Carries a 403. Nothing was sent
  // or counted.
  | 'run-call-not-own-realm'
  // An automation run's batch whose result its overlay refuses for a reason
  // the run's commit has no code of its own for: the overlay's byte bound,
  // or a run that is no longer running (401). Nothing was staged.
  | 'run-write-refused'
  // An automation run's batch writes a file the run's commit would refuse
  // for its path: a reserved path, `realm.json`, a module, the realm's policy
  // card, a RealmPolicy card or an automation card. Carries a 403, as the
  // commit does. Nothing was staged.
  | 'forbidden-path'
  // An automation run's batch writes a file where the realm, or the run's
  // own staged files, hold a file or directory that would make one path both.
  // Carries a 409, as the commit does. Nothing was staged.
  | 'path-clash'
  // An automation run's batch stages more files than the run's `writes` cap
  // allows. Carries a 403, as the commit does. Nothing was staged, and the
  // run has ended.
  | 'writes-cap'
  // Two entries of one parallel group stage a change to the same file. The
  // members of a parallel group are evaluated against the state the group
  // started from, so neither of the two composes over the other and only one
  // of them could land. Serial order is how a batch says that two entries
  // touch the same target.
  | 'conflicting-targets'
  // A caller who isn't signed in, admitted by the realm's policy, has used up
  // the invocations the realm allows their address in the current window; or
  // an interactive `callApi` caller has made as many calls with a share or key
  // as its owner's per-caller limit allows for now. Nothing was done. Carries
  // a 429 with `Retry-After`, and `meta.retryAfterSeconds`.
  | 'rate-limited'
  // An interactive `callApi` whose share or key has served its owner's daily
  // or monthly budget of calls. Nothing was sent. Carries a 429 with
  // `Retry-After` at the period's reset, and `meta.retryAfterSeconds`.
  | 'over-budget'
  // The realm couldn't count an invocation by a caller who isn't signed in,
  // or an interactive `callApi` against its key's limits, so it turned the
  // caller away rather than let it through uncounted. Nothing was done.
  // Carries a 503 with `Retry-After`, and `meta.retryAfterSeconds`.
  | 'rate-limit-unavailable'
  // A write that waited longer than the realm server allows for the locks over
  // the files or realm it writes, because another writer held them. Nothing
  // was done, and nothing the caller sent is wrong. Carries a 503 with
  // `Retry-After`, and `meta.retryAfterSeconds`.
  | 'write-lock-timeout'
  // A write that waited longer than the realm allows for indexing already in
  // flight over a changed module or the realm's config document, which it
  // waits for before staging. Nothing was written, and nothing the caller sent
  // is wrong. Carries a 503 with `Retry-After`, and `meta.retryAfterSeconds`.
  | 'staging-wait-timeout'
  // A `callApi` whose request carries a credential slot that no binding fills:
  // none was approved for the operation in this realm (for the caller, for a
  // `{{userKey}}` slot), or the key or grant it named was removed. Nothing was
  // sent.
  | 'binding-not-approved'
  // A `callApi` slot's binding names a share the realm suspended. Nothing was
  // sent.
  | 'share-suspended'
  // A `callApi` whose request differs from the one its key's owner approved:
  // the declaration was edited since. Nothing was sent until they approve it
  // again.
  | 'binding-needs-reapproval'
  // A `callApi` invoked interactively — from a browser, the AI assistant or
  // the CLI — whose binding was approved for automations only, or by a Preview
  // or a Run now whose starter doesn't own the key and has no automation
  // approval as payer. Nothing was sent.
  | 'interactive-use-not-approved'
  // A `callApi` of a run of an automation's triggers whose binding has no
  // approval for that automation matching it as the run read it: the approval
  // ended, or the automation changed after its key's owner approved it.
  // Nothing was sent.
  | 'key-approval-ended'
  // A `callApi` invoked by a caller who isn't signed in, filled from a share
  // whose key doesn't allow anonymous use. Carries a 401:
  // signing in is what serves the caller. Nothing was sent.
  | 'anonymous-use-not-approved'
  // A `callApi` slot has no usable credential: its key was rejected, or it
  // mints its access token and minting failed. Carries a 424 and
  // `meta.slot`. For a stored key the vendor answered 401 at the slot's
  // destination (`meta.destination`); nothing is sent there except a periodic
  // probe, and the key's owner replaces it or a probe the vendor accepts
  // brings it back. For a minted token `meta.reason` says why: `rejected`
  // (the vendor refused it, as an OAuth refresh answered `invalid_grant` or
  // Google's token endpoint refused a service-account key; its owner
  // reconnects or replaces it, and a refused service-account key is sent to
  // Google only as a periodic probe), `needs-admin` (the OAuth client it mints through was
  // deleted, unshared, suspended or answered `invalid_client`) or
  // `unavailable` (the token endpoint kept failing after retries), and
  // nothing was sent.
  | 'credential-rejected'
  // A `callApi` invoked while a card is being rendered. A render is replayed
  // and cached, and must not send requests to the world on anyone's behalf.
  // Nothing was sent.
  | 'not-during-render'
  // The realm server's outbound guard refused the destination: not https, an
  // address that is not public, or too many redirects. Nothing reached the
  // vendor, or nothing past the refused hop.
  | 'guard-refused'
  // The vendor did not connect or did not finish answering in time.
  | 'upstream-timeout'
  // The vendor's response was larger than the realm server carries for a
  // `callApi`.
  | 'response-too-large'
  // An automation run's `callApi` for an operation its automation doesn't
  // declare, or whose declaration can't be read. Nothing was sent.
  | 'operation-not-declared'
  // An automation run's call past one of the run's caps, named in `meta.cap`.
  // The run has ended as an error, reason `hit-a-cap`.
  | 'run-cap-reached'
  // An automation run's call made once the run had stopped running, or after
  // another attempt took it over.
  | 'run-not-running'
  // The operation could not be carried out for a reason that is not the
  // caller's — an unreadable definition, an errored index row, a failure
  // inside the executor.
  | 'internal-error';

// Where an entry sits in the batch the caller composed.
//
// A batch is a tree: the top-level list is a serial group, and an entry in it
// may be a group whose members are entries in their own right. A top-level
// entry is named by its index, which is what a caller that sent a flat list
// means by "the third one"; a nested one is named by the path down to it —
// `[2].boxel:operations[0]` — since no single number reaches it.
export type EntryPosition = number | string;

// A refusal, shaped like a JSON:API error object so an HTTP surface can put it
// straight into an `errors` array. `status` is the number the realm's own
// error bodies carry rather than JSON:API's string, so the two agree.
export interface OperationError {
  // The target the operation ran against, where there was one.
  id?: string;
  status: number;
  code: OperationErrorCode;
  title: string;
  detail: string;
  meta?: Record<string, unknown>;
}

// How a refusal travels. Thrown rather than returned: a batch of operations is
// all-or-nothing, so the first refusal has to abandon the rest, and an
// exception is what unwinds the work already staged.
export class OperationFailure extends Error {
  readonly error: OperationError;

  constructor(error: OperationError) {
    super(`${error.code}: ${error.detail}`);
    this.name = 'OperationFailure';
    this.error = error;
  }

  // The same failure answering `error`, such as with the batch entry it
  // came from added. A subclass keeps what it carries beyond the error.
  withError(error: OperationError): OperationFailure {
    return new OperationFailure(error);
  }
}

export function isOperationFailure(err: unknown): err is OperationFailure {
  return err instanceof OperationFailure;
}

// The answer of a definition read, or undefined when the type cannot be
// resolved: its module is missing or fails to build, or names no such export.
// A refusal the read itself raised passes through instead. Such a refusal
// names its own answer — a definition the realm has not produced yet, to be
// retried — and an `undefined` in its place would be reported as a type that
// does not exist.
export async function unresolvableAsUndefined<T>(
  read: () => Promise<T>,
): Promise<T | undefined> {
  try {
    return await read();
  } catch (err: unknown) {
    if (isOperationFailure(err)) {
      throw err;
    }
    return undefined;
  }
}

export { DEFINITION_RETRY_AFTER_SECONDS };

// A refusal over a type definition the realm can't read just now. Either a
// miss in its definition cache is rendering behind other work and did not
// finish within the request's deadline, or the lookup failed in a way that
// says nothing about whether the type exists (`transientDefinitionRefusal`).
// Nothing was done, and nothing the caller sent is wrong, so it is a
// `definition-not-ready` 503 with `meta.retryAfterSeconds`, which the
// operations response and the card+json read turn into a `Retry-After`.
export function definitionNotReady(
  id: string | undefined,
  codeRef: unknown,
  reason = 'is still being rendered',
): OperationFailure {
  return new OperationFailure({
    ...(id ? { id } : {}),
    status: 503,
    code: DEFINITION_NOT_READY_CODE,
    title: DEFINITION_NOT_READY_TITLE,
    detail: `the definition of ${JSON.stringify(codeRef)} ${reason}; retry shortly`,
    meta: { retryAfterSeconds: DEFINITION_RETRY_AFTER_SECONDS },
  });
}

// The refusal for a definition lookup that failed transiently
// (`isTransientDefinitionLookupError`): a failure that says nothing about
// whether the type exists. The request path's lookup and the router both
// answer such a failure with it.
export function transientDefinitionRefusal(codeRef: unknown): OperationFailure {
  return definitionNotReady(undefined, codeRef, 'could not be read just now');
}

// How long a writer turned away by `WriteLockTimeoutError` is told to wait
// before it tries again. The writers that wait out the budget are queued
// behind a holder that is itself slow to finish, so an immediate retry would
// only join the same queue.
export const WRITE_LOCK_RETRY_AFTER_SECONDS = 5;

// A writer that could not take its write locks within the realm server's
// budget, because another writer held them for longer. The database adapter
// raises it before the write's own work begins, so nothing was written; every
// HTTP write surface answers it as a 503 with `Retry-After`.
export class WriteLockTimeoutError extends OperationFailure {
  constructor(realmUrl: string, waitMs: number) {
    super({
      status: 503,
      code: 'write-lock-timeout',
      title: 'Write lock unavailable',
      detail: `another write to ${realmUrl} held the files this write needs for longer than ${waitMs} ms; retry shortly`,
      meta: { retryAfterSeconds: WRITE_LOCK_RETRY_AFTER_SECONDS },
    });
    this.name = 'WriteLockTimeoutError';
  }
}

export function isWriteLockTimeout(err: unknown): err is OperationFailure {
  return isOperationFailure(err) && err.error.code === 'write-lock-timeout';
}

// How long a writer turned away by `StagingWaitTimeoutError` is told to wait
// before it tries again. The pass it gave up on has already run past the
// limit, so an immediate retry would most likely wait on the same pass.
export const STAGING_WAIT_RETRY_AFTER_SECONDS = 5;

// A writer that spent its whole limit waiting for indexing already in flight
// that can move what it stages (see `StagingWaitLimit`). Every such wait comes
// before the write's first byte, so nothing was written; every HTTP write
// surface answers it as a 503 with `Retry-After`.
export class StagingWaitTimeoutError extends OperationFailure {
  constructor(limitMs: number) {
    super({
      status: 503,
      code: 'staging-wait-timeout',
      title: 'Indexing in progress',
      detail: `this write waited longer than ${limitMs} ms for indexing already in progress over changed modules or the realm's config; nothing was written; retry shortly`,
      meta: { retryAfterSeconds: STAGING_WAIT_RETRY_AFTER_SECONDS },
    });
    this.name = 'StagingWaitTimeoutError';
  }
}

// A refusal as a caller the realm ACL would not let read the realm is told it.
//
// Such a caller is not told which cards exist. A card no grant admits and a
// card that is not there get one answer, the same byte for byte: the same
// code, title and detail, and no `id` or `meta` beyond the entry position the
// caller sent. The places that raise `target-not-found` write their details for
// someone debugging the realm, and those details differ with where the absence
// was noticed. So they are replaced here, where a refusal is serialized, rather
// than flattened where each is raised. A caller who may read the realm can list
// it anyway, so they get every detail, and the gate's own refusal as a 403.
//
// A predicate that threw gets the same answer. The gate raises that fault only
// against a card or type a rule names, and whether a predicate throws depends
// on the card's stored values. So a 500 would tell such a caller that the card
// is there, and something about what it holds. The gate logs the fault where
// the predicate throws. A caller who may read the realm is told it as the 500
// it is.
//
// A refusal over a card not indexed yet, or a definition that can't be read
// just now, keeps its status, its code and its retry hint and loses the rest:
// the detail of a definition's names its type, which is the realm's module
// path and export name, and the id names a card. Such a caller may be told to
// wait, not what they are waiting for.
//
// A refusal of any other kind passes through. Such a caller is refused, as
// the target is resolved, every invocation the gate did not admit outright, a
// write whose predicate is still to run included. So nothing past that point
// is about a target they were not admitted to.
export function refusalForNonReader(error: OperationError): OperationError {
  if (
    error.code === 'target-not-indexed' ||
    error.code === 'definition-not-ready'
  ) {
    let { entry, awaitingIndex, retryAfterSeconds } = error.meta ?? {};
    return {
      status: error.status,
      code: error.code,
      title: error.title,
      detail:
        error.code === 'definition-not-ready'
          ? 'a definition this request needs could not be read just now; retry shortly'
          : 'what this request needs is not indexed yet; retry shortly',
      meta: {
        ...(entry !== undefined ? { entry } : {}),
        ...(awaitingIndex !== undefined ? { awaitingIndex } : {}),
        ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
      },
    };
  }
  if (
    error.code !== 'target-not-found' &&
    error.code !== 'operation-not-permitted' &&
    error.code !== 'policy-predicate-failed'
  ) {
    return error;
  }
  let entry = error.meta?.entry;
  return {
    status: 404,
    code: 'target-not-found',
    title: 'Not found',
    detail: 'no such target',
    ...(entry !== undefined ? { meta: { entry } } : {}),
  };
}

// What a realm with a policy tells a request that authenticated nobody,
// wherever nothing admits it: to authenticate. The detail is the realm's
// missing-credentials message (`AuthenticationErrorMessages.MissingAuthHeader`).
export const AUTHENTICATION_REQUIRED: OperationError = {
  status: 401,
  code: 'actor-required',
  title: 'Authentication required',
  detail: 'Missing Authorization header',
};

// An operation's refusal as its caller is told it. A caller the realm ACL
// would not let read the realm is never told which cards exist (see
// `refusalForNonReader`), and one of them who isn't signed in is told to
// authenticate wherever such a caller is told nothing is there, since that is
// the answer every request that authenticated nobody gets. A caller the ACL
// lets read the realm is told the refusal as it is, where the realm asks: it
// asks whether a caller it declined a write could read only of a signed-in
// caller, so a visitor's refused write is told as a non-reader's even on a
// realm anyone may read.
//
// The operations envelope and the card+json writes answer their callers with
// this, and an explain reports it as the refusal its actor would receive. The
// card+json read and HEAD and the byte serves apply `refusalForNonReader`
// themselves, and give a caller who isn't signed in the same answer by their
// own route.
export function refusalSeenBy(
  error: OperationError,
  caller: { readDeclined: boolean; signedIn: boolean },
): OperationError {
  if (!caller.readDeclined) {
    return error;
  }
  let seen = refusalForNonReader(error);
  return !caller.signedIn && seen.code === 'target-not-found'
    ? AUTHENTICATION_REQUIRED
    : seen;
}
