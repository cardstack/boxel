import type { CodeRef, ResolvedCodeRef } from '../code-ref.ts';
import { computeContentHash } from '../content-hash.ts';
import type {
  ResolvedDefinition,
  ResolverContext,
} from '../definition-resolver/types.ts';
import type { DefinitionKind } from '../definitions.ts';
import type { SerializedError } from '../error.ts';
import {
  extractFile,
  type FileTypeStep,
} from '../file-extract/extract-file.ts';
import type { ByteStream } from '../file-extract/types.ts';
import { resolveFileDefCodeRef } from '../file-def-code-ref.ts';
import type {
  NodeIndexVisitTimings,
  QueryFieldMeta,
  RenderError,
  RenderResponse,
} from '../index.ts';
import type { NodeIndexResultFacts } from '../index-runner/compare-index-results.ts';
import type {
  IndexVisitInput,
  IndexVisitOutput,
  IndexVisitProducer,
} from '../index-runner/index-visit-producer.ts';
import type { LinkedCardReader } from '../index-runner/linked-card-reader.ts';
import { internalKeyOf } from '../internal-key.ts';
import { rri } from '../realm-identifiers.ts';
import type { LooseCardResource } from '../resource-types.ts';
import type { ComputedFieldContext } from './base-computeds.ts';
import { computeCardRow, lineageOf, typesOf } from './card-row.ts';
import {
  ComputedFieldsPass,
  EvaluationTimeoutError,
  type FailedField,
} from './computed-fields.ts';
import {
  DefinitionUnavailableError,
  DefinitionUnsupportedError,
} from './definition-errors.ts';
import {
  computeCardDeps,
  ModuleGraph,
  SEARCHABLE_MODULE,
  type CardSource,
} from './index-deps.ts';
import { readStoredFields } from './stored-fields.ts';
import { VisitClock } from './visit-clock.ts';

// `built` says that the definition cache didn't hold what the lookup needed,
// so the lookup waited for it to be built.
export type DefinitionRead = { built: boolean } & (
  | { definition: ResolvedDefinition }
  // The definition can't be built. `error` names the modules it depends on in
  // its `deps`, so that mending one indexes the card again.
  | { error: SerializedError }
);

// Where a Node index visit reads definitions and modules, as the indexing
// realm's user. A read that fails for a reason that says nothing about the
// definition or the module throws.
export interface VisitDefinitions extends Pick<
  ResolverContext,
  'lookupModule' | 'lookupIconModuleIR'
> {
  // The definition a code ref names. Its module is absolute, in URL or prefix
  // form.
  lookup(codeRef: CodeRef): Promise<DefinitionRead>;
}

export interface NodeIndexVisitOptions extends Pick<
  ComputedFieldContext,
  'resolveURL'
> {
  // The running build's `indexer_version`.
  version: string;
  definitions: VisitDefinitions;
  // What the realm says of itself. Its name is what a card reads when the
  // realm's `realm.json` can't be read.
  realmInfo: Record<string, unknown>;
  // A URL in the prefix form of the realm it is in, when that realm has one.
  unresolveURL(url: string): string;
  // Where the host's icon modules are served, without a trailing slash.
  iconsURL: string;
  // The environment's file-size ceiling, which bounds what some extractors
  // read. Without one, they use the platform's default.
  fileSizeLimitBytes?: number;
}

// What a Node visit gives beside a browser visit's output.
export interface NodeIndexVisitOutput
  extends IndexVisitOutput, NodeIndexResultFacts {
  // Set when a definition the card needs is one the Node indexer can't compute
  // rows for, with why. `card` is then an error that says so, which is not the
  // card's fault: a comparison takes the visit as `rejected`.
  rejected?: { reasons: string[] };
  // Set when a formula the card needs ran out of time. That depends on how busy
  // the process is and says nothing about the card, so there is no `card`, and
  // nothing may be written for it: a comparison takes the visit as `timeout`.
  // The file's extract stands.
  timedOut?: { field: string; message: string };
  // The card's fields that are `null` because their formula failed, by path as
  // in `nulledFields`. The browser gives `null` only for a spreadsheet error,
  // such as `#DIV/0!`, and for any other fails to index the card.
  failedFields?: FailedField[];
  // The exported definitions the visit used, those of the linked cards it
  // read and of the file's own type included. A card's own type is the first.
  definitions: ResolvedCodeRef[];
  // Set when the file's extract lacks something that takes running realm code
  // or a browser to make, with what: `skill-tool-definitions` for a skill that
  // declares tools, and `audio-waveform` for audio that only a browser decodes.
  // The file's half of a comparison can't be a match then.
  fileRejected?: { reasons: string[] };
  // Cards read whose files no longer hold the bytes their committed rows were
  // built from. They read as broken links, so the result can't be compared.
  supersededReads?: string[];
  // Cards and files whose read failed for a reason that says nothing about
  // them, such as a realm that didn't answer or an id that resolves to no URL.
  // They read as broken links, as they do in the browser, which may have got an
  // answer, so the result can't be compared.
  failedReads?: string[];
}

// Visits a file in this process, without loading any realm code: a card's row
// comes from its file and its definitions, and a file's from the platform's
// extractors.
//
// It keeps the definitions, modules and linked cards it reads for the visits
// after, so it must not outlive the snapshot its visits read from: make one for
// each index pass, whose visits all read linked cards through one reader. It
// visits one file at a time, and a visit asked for meanwhile waits, so that each
// visit's timings are its own.
export class NodeIndexVisitProducer implements IndexVisitProducer {
  readonly kind = 'node';
  readonly version: string;
  #options: NodeIndexVisitOptions;
  #graph: ModuleGraph;
  #definitions = new Map<string, Promise<DefinitionRead>>();
  // The pass that computes cards, and the reader it reads linked cards from.
  #pass: { computed: ComputedFieldsPass; links: LinkedCardReader } | undefined;
  #last: Promise<unknown> = Promise.resolve();
  #clock = new VisitClock();
  // What the running visit has looked up, by the definition's key, and whether
  // it had to be built.
  #lookups = new Map<string, boolean>();
  // The exported definitions it has used, by key.
  #used = new Map<string, ResolvedCodeRef>();
  #linkLoads = 0;
  // What a lookup or a link read threw, which is no fault of the card's.
  #failures = new WeakSet<object>();

  constructor(options: NodeIndexVisitOptions) {
    this.version = options.version;
    this.#options = options;
    this.#graph = new ModuleGraph({
      ...options.definitions,
      lookupModule: (module) =>
        this.#read('definitions', () =>
          options.definitions.lookupModule(module),
        ),
      iconsURL: options.iconsURL,
    });
  }

  // Rejects when something other than the file or its definitions kept the
  // visit from a result, such as a database that didn't answer. A linked card
  // whose realm didn't is a broken link, which `failedReads` names.
  produce(input: IndexVisitInput): Promise<NodeIndexVisitOutput> {
    let visit = this.#last.then(() => this.#visit(input));
    this.#last = visit.catch(() => undefined);
    return visit;
  }

  async #visit(input: IndexVisitInput): Promise<NodeIndexVisitOutput> {
    let { fileRead } = input;
    let startedAt = performance.now();
    this.#clock.take();
    this.#lookups.clear();
    this.#used.clear();
    this.#linkLoads = 0;
    // The browser's store keeps no load that failed, so the next card there
    // tries it again. Whether this one's reader does is for the reader to say.
    if (this.#pass?.computed.hasFailedReads) {
      this.#pass.computed = this.#computedFieldsFrom(this.#pass.links);
    }
    let statsBefore = this.#pass?.computed.stats();

    let resource = fileRead.parsedCardResource;
    let { brokenLinks, ...result } = resource
      ? await this.#visitCard(input, resource).catch((error) => {
          if (isTimeout(error)) {
            return {
              card: undefined,
              timedOut: { field: error.field, message: error.message },
              brokenLinks: [],
            };
          }
          throw error;
        })
      : { brokenLinks: [] };
    // Looked up ahead of the extract, whose time then has none of the lookups'.
    let fileType = await this.#fileType(input.url);
    let extractStartedAt = performance.now();
    let { unsupported, ...fileExtract } = await this.#extract(input, fileType);
    let endedAt = performance.now();

    let spent = this.#clock.take();
    let stats = this.#pass?.computed.stats();
    let done = (key: 'evaluations' | 'memoHits') =>
      (stats?.[key] ?? 0) - (statsBefore?.[key] ?? 0);
    let built = [...this.#lookups.values()].filter(Boolean).length;
    let readMs = fileRead.endedAt - fileRead.startedAt;
    let nodeVisit: NodeIndexVisitTimings = {
      totalMs: round(readMs + endedAt - startedAt),
      fileReadMs: round(readMs),
      definitionsMs: round(spent.definitions),
      definitionHits: this.#lookups.size - built,
      definitionMisses: built,
      evaluationMs: round(spent.evaluation),
      evaluations: done('evaluations'),
      memoHits: done('memoHits'),
      linksMs: round(spent.links),
      linkLoads: this.#linkLoads,
      fileExtractMs: round(endedAt - extractStartedAt),
    };
    return {
      card: undefined,
      ...result,
      fileExtract: { id: input.url.href, nonce: '', ...fileExtract },
      ...(unsupported
        ? { fileRejected: { reasons: [unsupported.reason] } }
        : {}),
      definitions: [...this.#used.values()],
      // The worker takes a row's icon from its definition.
      fileRender: undefined,
      pageUnusableError: undefined,
      diagnostics: {
        ...(brokenLinks.length > 0 ? { brokenLinks } : {}),
        indexVisitReadMs: fileRead.readSteps,
        nodeVisit,
      },
    };
  }

  async #visitCard(
    { url, realmURL, fileRead, links }: IndexVisitInput,
    resource: LooseCardResource,
  ): Promise<
    Omit<
      NodeIndexVisitOutput,
      | 'definitions'
      | 'diagnostics'
      | 'fileExtract'
      | 'fileRender'
      | 'pageUnusableError'
    > & {
      brokenLinks: NonNullable<
        RenderResponse['diagnostics']
      >['brokenLinks'] & {};
    }
  > {
    if (!links) {
      throw new Error(
        `the visit of ${url.href} was given no linked-card reader`,
      );
    }
    let { resolveURL, unresolveURL } = this.#options;
    let card: CardSource = {
      id: rri(unresolveURL(url.href.replace(/\.json$/, ''))),
      resource,
      lookupDefinition: (codeRef) => this.#lookupDefinition(codeRef),
    };
    let pass = this.#passFor(links);
    let row: Awaited<ReturnType<typeof computeCardRow>>;
    try {
      row = await computeCardRow({
        ...card,
        realmURL,
        resolveURL,
        meta: { lastModified: fileRead.lastModified },
        pass,
      });
    } catch (error) {
      if (this.#isFailure(error) || isTimeout(error)) {
        throw error;
      }
      let failed = await this.#cardError(card, pass, error);
      return {
        card: failed.response,
        renderEdgeModules: failed.renderEdgeModules,
        brokenLinks: [],
        ...(error instanceof DefinitionUnsupportedError
          ? { rejected: { reasons: error.reasons } }
          : {}),
      };
    }
    let { deps, renderEdgeModules } = await computeCardDeps(
      card,
      row.linkedReads,
      this.#graph,
    );
    let read = new Set(row.linkedReads.map(({ id }) => id));
    // The reader names what it read by URL, for every card of the pass.
    let isRead = (id: string) => read.has(unresolveURL(id));
    let canonical = <T extends { id: string }>(reads: readonly T[]) =>
      reads
        .filter(({ id }) => isRead(id))
        .map((entry) => ({ ...entry, id: unresolveURL(entry.id) }));
    return {
      card: {
        ...noHTML,
        serialized: row.serialized,
        searchDoc: row.searchDoc,
        displayNames: row.displayNames,
        types: row.types,
        deps,
        sourceContentHash: computeContentHash(fileRead.content),
      },
      brokenLinks: row.brokenLinks,
      renderEdgeModules,
      nulledFields: row.nulledFields,
      failedFields: row.failedFields,
      undefinedReads: row.undefinedReads,
      unexpandedLinks: row.unexpandedLinks,
      errorRowReads: row.errorRowReads,
      linkChecks: row.linkChecks,
      supersededReads: row.supersededReads,
      failedReads: row.failedReads,
      unreadableUnderPolicyReads: row.unreadableUnderPolicyReads,
      offSnapshotReads: links.offSnapshotReads.filter(isRead).map(unresolveURL),
      crossRealmReads: canonical(links.crossRealmReads),
      sameRealmReads: canonical(links.sameRealmReads),
    };
  }

  // A card that couldn't be computed, with what it depends on, so that a change
  // to any of it indexes the card again. The worker adds the errors of the
  // modules it reaches.
  async #cardError(
    card: CardSource,
    pass: ComputedFieldsPass,
    error: unknown,
  ): Promise<{ response: RenderResponse; renderEdgeModules: string[] }> {
    let { resolveURL, unresolveURL } = this.#options;
    let types: string[] | undefined;
    let reads: Awaited<ReturnType<typeof pass.linksReadBy>> = [];
    try {
      let stored = await readStoredFields(card.resource, card);
      types = typesOf(stored.definition);
      reads = await pass.linksReadBy(
        stored,
        { ...card, resolveURL },
        (failure) => this.#isFailure(failure) || isTimeout(failure),
      );
    } catch (readError) {
      if (this.#isFailure(readError) || isTimeout(readError)) {
        throw readError;
      }
      // What failed the card failed this too.
    }
    let { deps, renderEdgeModules } = await computeCardDeps(
      card,
      reads,
      this.#graph,
    );
    // No search doc was written, so its rules decided nothing here.
    deps = deps.filter((dep) => dep !== SEARCHABLE_MODULE);
    let cause: SerializedError =
      error instanceof DefinitionUnavailableError
        ? error.error
        : errorOf(error);
    let response: RenderResponse = {
      ...noHTML,
      serialized: null,
      searchDoc: null,
      displayNames: null,
      deps,
      types: types ?? null,
      error: {
        type: 'instance-error',
        error: {
          ...cause,
          id: card.id,
          deps: [
            ...new Set([...(cause.deps ?? []).map(unresolveURL), ...deps]),
          ],
        },
        ...(types ? { types } : {}),
      },
    };
    return { response, renderEdgeModules };
  }

  // The type a file gets from its extension, then each type that one extends,
  // through the base `FileDef`.
  async #fileType(url: URL): Promise<FileTypeStep[]> {
    let ref = resolveFileDefCodeRef(url);
    let definition = await this.#definitionOf(ref);
    let lineage = [
      definition,
      ...(await Promise.all(
        definition.extends.map((ancestor) => this.#definitionOf(ancestor)),
      )),
    ];
    return lineage.map((step) => ({
      ref: step.codeRef as ResolvedCodeRef,
      types: lineageOf(step),
      displayNames: step.displayNames,
      queryFieldDefs: queryFieldDefsOf(step),
    }));
  }

  async #extract(
    { url, fileRead, openFile }: IndexVisitInput,
    chain: FileTypeStep[],
  ) {
    let { content, fileContentHash, fileContentSize } = fileRead;
    // The bytes the text was decoded from, unless decoding lost some of them.
    let bytes = new TextEncoder().encode(content);
    let isWhole =
      fileContentHash !== undefined &&
      computeContentHash(bytes) === fileContentHash;
    // An extractor takes a read that fails, at the start or partway, for a file
    // it can't make sense of, and leaves it to a supertype that may not need
    // the bytes.
    let failure: { error: unknown } | undefined;
    let onFailure = (error: unknown) => {
      failure ??= { error };
    };
    let extracted = await extractFile(
      url.href,
      async (): Promise<ByteStream> => {
        if (isWhole) {
          return bytes;
        }
        try {
          return watched(await openFile(), onFailure);
        } catch (error) {
          onFailure(error);
          throw error;
        }
      },
      {
        chain,
        fileDefCodeRef: chain[0].ref,
        contentHash: fileContentHash,
        contentSize: fileContentSize,
        lastModified: fileRead.lastModified,
        createdAt: fileRead.resourceCreatedAt,
        fileSizeLimitBytes: this.#options.fileSizeLimitBytes,
        buildError: (id, error): RenderError => ({
          type: 'instance-error',
          error: { ...errorOf(error), id },
        }),
      },
    );
    if (failure) {
      throw failure.error;
    }
    return extracted;
  }

  #passFor(links: LinkedCardReader): ComputedFieldsPass {
    if (this.#pass && this.#pass.links !== links) {
      throw new Error(
        'a Node index visit producer reads linked cards through one reader: make a producer for each index pass',
      );
    }
    if (!this.#pass) {
      this.#pass = { links, computed: this.#computedFieldsFrom(links) };
    }
    return this.#pass.computed;
  }

  #computedFieldsFrom(links: LinkedCardReader): ComputedFieldsPass {
    return new ComputedFieldsPass({
      ...this.#options,
      lookupDefinition: (codeRef) => this.#lookupDefinition(codeRef),
      kindOf: (codeRef) => this.#kindOf(codeRef),
      links: this.#measured(links),
      clock: this.#clock,
    });
  }

  #measured(links: LinkedCardReader): LinkedCardReader {
    let load = <T>(read: () => Promise<T>) => {
      this.#linkLoads++;
      return this.#read('links', read);
    };
    return {
      read: (id) => load(() => links.read(id)),
      readFile: (id) => load(() => links.readFile(id)),
      realmOf: (id) => this.#read('links', () => links.realmOf(id)),
      linkStatuses: (targets) =>
        this.#read('links', () => links.linkStatuses(targets)),
      get offSnapshotReads() {
        return links.offSnapshotReads;
      },
      get crossRealmReads() {
        return links.crossRealmReads;
      },
      get sameRealmReads() {
        return links.sameRealmReads;
      },
    };
  }

  // Whether a link's type is a card's or a file's. A rejected definition says,
  // unless its parents couldn't be followed to either. The row takes nothing
  // else from the definition, so it isn't one the visit used.
  async #kindOf(codeRef: CodeRef): Promise<DefinitionKind> {
    let read = await this.#readDefinition(codeRef);
    return 'error' in read || read.definition.type === 'field-def'
      ? (await this.#lookupDefinition(codeRef)).type
      : read.definition.type;
  }

  // The definition of a type whose fields the row is computed from.
  async #lookupDefinition(codeRef: CodeRef): Promise<ResolvedDefinition> {
    let definition = await this.#definitionOf(codeRef);
    if (definition.translation.status === 'rejected') {
      let { reasons } = definition.translation;
      let codes = [...new Set(reasons.map(({ code }) => code))];
      throw new DefinitionUnsupportedError(
        `the Node indexer cannot index cards that use ${internalKeyOf(definition.codeRef)}: ${codes.join(', ')}`,
        codes,
      );
    }
    return definition;
  }

  async #definitionOf(codeRef: CodeRef): Promise<ResolvedDefinition> {
    let read = await this.#readDefinition(codeRef);
    let usedRef = 'error' in read ? codeRef : read.definition.codeRef;
    if (!('type' in usedRef)) {
      this.#used.set(internalKeyOf(usedRef), usedRef as ResolvedCodeRef);
    }
    if ('error' in read) {
      throw new DefinitionUnavailableError(read.error);
    }
    return read.definition;
  }

  async #readDefinition(codeRef: CodeRef) {
    let key = internalKeyOf(codeRef);
    let pending = this.#definitions.get(key);
    let isNew = !pending;
    if (!pending) {
      pending = this.#read('definitions', () =>
        this.#options.definitions.lookup(codeRef),
      );
      this.#definitions.set(key, pending);
      pending.catch(() => this.#definitions.delete(key));
    }
    let read = await pending;
    if (!this.#lookups.has(key)) {
      this.#lookups.set(key, isNew && read.built);
    }
    return read;
  }

  async #read<T>(
    phase: 'definitions' | 'links',
    read: () => Promise<T>,
  ): Promise<T> {
    try {
      return await this.#clock.measure(phase, read);
    } catch (error) {
      let failure = error instanceof Error ? error : new Error(String(error));
      this.#failures.add(failure);
      throw failure;
    }
  }

  #isFailure(error: unknown): boolean {
    return (
      typeof error === 'object' && error !== null && this.#failures.has(error)
    );
  }
}

function isTimeout(error: unknown): error is EvaluationTimeoutError {
  return error instanceof EvaluationTimeoutError;
}

// The same bytes, telling `onFailure` of a read that fails. It reads no further
// ahead than it is read, so a failure past what the reader needs isn't one.
function watched(
  stream: ByteStream,
  onFailure: (error: unknown) => void,
): ByteStream {
  if (stream instanceof Uint8Array) {
    return stream;
  }
  let reader = stream.getReader();
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          let { done, value } = await reader.read();
          if (done) {
            controller.close();
          } else {
            controller.enqueue(value);
          }
        } catch (error) {
          onFailure(error);
          throw error;
        }
      },
      cancel: (reason) => reader.cancel(reason),
    },
    { highWaterMark: 0 },
  );
}

const noHTML = {
  isolatedHTML: null,
  headHTML: null,
  atomHTML: null,
  embeddedHTML: null,
  fittedHTML: null,
  iconHTML: null,
  markdown: null,
};

function errorOf(error: unknown): SerializedError {
  return {
    message: error instanceof Error ? error.message : String(error),
    status: 500,
    additionalErrors: null,
    ...(error instanceof Error && error.stack ? { stack: error.stack } : {}),
  };
}

// The query-backed links of a file type, which its file's document carries so
// that serving one looks up no definition.
function queryFieldDefsOf({
  fields,
  fieldDefs,
}: ResolvedDefinition): Record<string, QueryFieldMeta> | undefined {
  let found: Record<string, QueryFieldMeta> = {};
  for (let [name, id] of Object.entries(fields)) {
    let { type, query, fieldOrCard } = fieldDefs[id];
    if (query && (type === 'linksTo' || type === 'linksToMany')) {
      found[name] = { type, query, fieldOrCard };
    }
  }
  return Object.keys(found).length > 0 ? found : undefined;
}

// Milliseconds, to a hundredth.
function round(ms: number): number {
  return Math.round(ms * 100) / 100;
}
