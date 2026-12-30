import type { CodeRef, ResolvedCodeRef } from '../code-ref.ts';
import { fileMetaTimestamps } from '../file-meta-timestamps.ts';
import type {
  Diagnostics,
  FileMetaResource,
  FrontmatterParseError,
  QueryFieldMeta,
  RealmResourceIdentifier,
  RenderError,
} from '../index.ts';
import { inferContentType } from '../infer-content-type.ts';
import {
  FILE_FIELD_META_SYMBOL,
  FRONTMATTER_DIAGNOSTICS_SYMBOL,
  FRONTMATTER_FILE_META_VALUE_SYMBOL,
  FRONTMATTER_PARSE_ERROR_SYMBOL,
} from './symbols.ts';
import type { ByteStream, ExtractFn, ExtractOptions } from './types.ts';

export type FileExtractFields = {
  searchDoc: Record<string, any> | null;
  resource?: FileMetaResource;
  displayNames?: string[];
  deps: string[];
  error?: RenderError;
  mismatch?: true;
  // The frontmatter YAML wouldn't parse. The extract still succeeds (the file
  // indexes body-only); lifted out of the searchDoc here so the indexer can
  // persist it onto `diagnostics.frontmatterParseError`. See markdown.ts.
  frontmatterParseError?: FrontmatterParseError;
  // Diagnostics findings the frontmatter contributed (e.g. a skill's
  // `toolSchemaErrors`). The extract still succeeds; the indexer merges the
  // bag onto the row's `diagnostics`.
  frontmatterDiagnostics?: Partial<Diagnostics>;
};
// A ready result always carries `types`, the ancestor chain of the class whose
// extraction succeeded.
export type FileDefExtractResult =
  | (FileExtractFields & { status: 'ready'; types: string[] })
  | (FileExtractFields & { status: 'error'; types?: string[] });

// One class in the chain a file's extract walks: the file's FileDef type, then
// each supertype in turn. What describes the class is read only for the step
// whose extract succeeds.
export interface ExtractStep {
  // The class's own extract, or undefined when it has none.
  extract: ExtractFn | undefined;
  // The error a step without an extract records.
  missingMessage: string;
  // How a failed attempt names the class in its warning.
  label: string;
  // The class's adoption chain, the class first and `BaseDef` last.
  types(): CodeRef[];
  // Each level's display name, without `BaseDef`'s.
  displayNames(): string[];
  // The class's query-backed field definitions, when it has any.
  queryFieldDefs(): Promise<Record<string, QueryFieldMeta> | undefined>;
}

// Tries each step's extract in order until one succeeds, and assembles the
// search doc and file-meta resource from it. A step that fails records the
// first failure as the result's error, and a `FileContentMismatchError` marks
// the result `mismatch`, so a file whose bytes aren't its type's format still
// indexes as the supertype that could read it. A file that couldn't be read is
// an error instead (`stopError`).
export async function runExtractChain({
  fileURL,
  fileDefCodeRef,
  steps,
  deps,
  priorErrors = [],
  getStream,
  options,
  afterAttempt,
  stopError,
  timestamps,
  buildError,
  typeKey,
}: {
  fileURL: string;
  // The file's own type; a step with no types adopts from it.
  fileDefCodeRef: ResolvedCodeRef;
  steps: ExtractStep[];
  // The modules the extract depends on, reported on the result.
  deps: string[];
  // Failures met before the walk, recorded ahead of any the steps meet.
  priorErrors?: unknown[];
  // The stream each attempt reads the file from.
  getStream: () => Promise<ByteStream>;
  options: ExtractOptions;
  // Runs after every attempt, whether it succeeded or not.
  afterAttempt?: () => Promise<void>;
  // An error that, once an attempt has met it, says nothing about the file's
  // type, such as a read that failed: the walk stops there and reports it.
  stopError?: () => unknown;
  // The file's timestamps for the resource's `meta`, read once a step has
  // succeeded.
  timestamps: () => { lastModified?: number; createdAt?: number };
  buildError: (url: string, error: unknown) => RenderError;
  // The key a type is recorded under in `types`.
  typeKey: (ref: CodeRef) => string;
}): Promise<FileDefExtractResult> {
  let error: RenderError | undefined;
  let mismatch = false;

  let recordError = (err: unknown) => {
    if (!error) {
      error = buildError(fileURL, err);
    }
    if ((err as any)?.name === 'FileContentMismatchError') {
      mismatch = true;
    }
  };

  let tryExtract = async (step: ExtractStep) => {
    if (!step.extract) {
      recordError(new Error(step.missingMessage));
      return undefined;
    }
    try {
      return await step.extract(fileURL, getStream, options);
    } catch (err) {
      console.warn(
        `[file-extract] ${step.label}.extractAttributes failed for ${fileURL}:`,
        err,
      );
      recordError(err);
      return undefined;
    } finally {
      await afterAttempt?.();
    }
  };

  for (let err of priorErrors) {
    recordError(err);
  }

  for (let step of steps) {
    let searchDoc = await tryExtract(step);
    // A failed read says nothing about the file's type, so what a class makes
    // without its bytes isn't the file's extract: neither an ancestor that
    // needs no read, nor a class that carries on after a failed one.
    let stop = stopError?.();
    if (stop) {
      error = buildError(fileURL, stop);
      break;
    }
    if (searchDoc) {
      let typeCodeRefs = step.types();
      let types = typeCodeRefs.map((type) => typeKey(type));
      let displayNames = step.displayNames();
      let adoptsFrom = typeCodeRefs[0] ?? fileDefCodeRef;
      let queryFieldDefs = await step.queryFieldDefs();
      // `extractAttributes` may route per-field meta (the concrete subclass of
      // a nested polymorphic field) via this global symbol. Lift it out so it
      // lands in the resource's `meta.fields` and never in the flat
      // `search_doc`.
      let cleanedDoc: Record<string, any> = { ...searchDoc };
      let cleanedBag = cleanedDoc as Record<PropertyKey, any>;
      let fieldsMeta = cleanedBag[FILE_FIELD_META_SYMBOL] as
        | NonNullable<FileMetaResource['meta']['fields']>
        | undefined;
      if (fieldsMeta) {
        delete cleanedBag[FILE_FIELD_META_SYMBOL];
      }
      // Same out-of-band lift for a frontmatter parse failure: keep it off
      // the flat `search_doc` and hand it back so the indexer can persist it
      // onto `diagnostics.frontmatterParseError`.
      let frontmatterParseError = cleanedBag[FRONTMATTER_PARSE_ERROR_SYMBOL] as
        | FrontmatterParseError
        | undefined;
      if (frontmatterParseError) {
        delete cleanedBag[FRONTMATTER_PARSE_ERROR_SYMBOL];
      }
      // And for any diagnostics findings the frontmatter contributed,
      // merged onto the row's `diagnostics` by the indexer.
      let frontmatterDiagnostics = cleanedBag[
        FRONTMATTER_DIAGNOSTICS_SYMBOL
      ] as Partial<Diagnostics> | undefined;
      if (frontmatterDiagnostics) {
        delete cleanedBag[FRONTMATTER_DIAGNOSTICS_SYMBOL];
      }
      // A frontmatter value enriched for the index (e.g. a skill's
      // generated tool definitions) replaces the resource's `frontmatter`
      // only; the search doc keeps the value as authored, because multi-KB
      // generated content must never land in `search_doc`.
      let fileMetaFrontmatter = cleanedBag[
        FRONTMATTER_FILE_META_VALUE_SYMBOL
      ] as Record<string, unknown> | undefined;
      if (fileMetaFrontmatter) {
        delete cleanedBag[FRONTMATTER_FILE_META_VALUE_SYMBOL];
      }
      let resource = buildFileResource(
        fileURL,
        cleanedDoc,
        adoptsFrom,
        queryFieldDefs,
        fieldsMeta,
        timestamps(),
      );
      if (fileMetaFrontmatter) {
        (resource.attributes as Record<string, unknown>).frontmatter =
          fileMetaFrontmatter;
      }
      return {
        status: 'ready',
        searchDoc: cleanedDoc,
        resource,
        types,
        displayNames,
        deps,
        ...(error ? { error } : {}),
        ...(mismatch ? { mismatch: true } : {}),
        ...(frontmatterParseError ? { frontmatterParseError } : {}),
        ...(frontmatterDiagnostics ? { frontmatterDiagnostics } : {}),
      };
    }
  }

  return {
    status: 'error',
    searchDoc: null,
    deps,
    error: error ?? buildError(fileURL, new Error('File extract failed')),
  };
}

export function buildFileResource(
  fileURL: string,
  attributes: Record<string, any>,
  adoptsFrom: CodeRef,
  queryFieldDefs?: Record<string, QueryFieldMeta>,
  fieldsMeta?: NonNullable<FileMetaResource['meta']['fields']>,
  // Stamped through `fileMetaTimestamps` like every other file-meta producer,
  // so a FileDef hydrated from this resource reads them through the same
  // `meta` keys as one hydrated from a served document. Left off entirely
  // when neither is known.
  timestamps?: { lastModified?: number; createdAt?: number },
): FileMetaResource {
  let name = new URL(fileURL).pathname.split('/').pop() ?? fileURL;
  let baseAttributes = {
    name: attributes.name ?? name,
    url: attributes.url ?? fileURL,
    sourceUrl: attributes.sourceUrl ?? fileURL,
    contentType: attributes.contentType ?? inferContentType(name),
  };
  let mergedAttributes: Record<string, unknown> = { ...baseAttributes };
  for (let [key, value] of Object.entries(attributes)) {
    if (value !== undefined && !(key in mergedAttributes)) {
      mergedAttributes[key] = value;
    }
  }
  return {
    id: fileURL as RealmResourceIdentifier,
    type: 'file-meta',
    attributes: mergedAttributes,
    meta: {
      adoptsFrom,
      ...(timestamps?.lastModified !== undefined ||
      timestamps?.createdAt !== undefined
        ? fileMetaTimestamps(timestamps.lastModified, timestamps.createdAt)
        : {}),
      // Per-field subclass overrides for nested polymorphic fields (e.g.
      // `frontmatter` → SkillFrontmatterField). Without this the field rehydrates
      // as its declared base type. Supplied by `extractAttributes` (see above).
      ...(fieldsMeta ? { fields: fieldsMeta } : {}),
      ...(queryFieldDefs ? { queryFieldDefs } : {}),
    },
    links: { self: fileURL },
  };
}
