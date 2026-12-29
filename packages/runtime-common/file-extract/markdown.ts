import {
  extractCardReferenceUrls,
  extractFileReferenceUrls,
} from '../bfm-card-references.ts';
import type { CodeRef, ResolvedCodeRef } from '../code-ref.ts';
import { baseRRI } from '../constants.ts';
import {
  extensionOfIdentifier,
  nameWithoutExtension,
} from '../file-name-extension.ts';
import { parseFrontmatter } from '../frontmatter-parse.ts';
import type {
  Diagnostics,
  FrontmatterParseError,
  ToolContext,
} from '../index.ts';
import { byteStreamToUint8Array } from './byte-stream.ts';
import { truncateExcerpt } from './excerpt.ts';
import { FileContentMismatchError } from './file-content-mismatch-error.ts';
import { extractFileDefAttributes } from './file-def.ts';
import {
  FILE_FIELD_META_SYMBOL,
  FRONTMATTER_DIAGNOSTICS_SYMBOL,
  FRONTMATTER_FILE_META_VALUE_SYMBOL,
  FRONTMATTER_PARSE_ERROR_SYMBOL,
} from './symbols.ts';
import type { ByteStream, ExtractOptions, SerializedFile } from './types.ts';

// What a frontmatter mapper makes of a markdown file's parsed frontmatter: the
// shape `FrontmatterField.fromFrontmatter` returns, plus the type the
// `frontmatter` field rehydrates as.
export interface FrontmatterMapping {
  // The frontmatter field's serialized attributes — the value that lands in
  // the search doc and, absent `fileMetaAttributes`, in the file-meta
  // resource too.
  attributes: Record<string, unknown>;
  // Index-only enrichment of `attributes` (e.g. a skill's generated tool
  // definitions) destined for the file-meta resource. Kept separate because
  // multi-KB generated content must never land in `search_doc`.
  fileMetaAttributes?: Record<string, unknown>;
  // Diagnostics findings this frontmatter contributes to the indexed row.
  diagnostics?: Partial<Diagnostics>;
  // The `frontmatter` field's concrete type, when `boxel.kind` names a
  // recognized kind. Left out, the field rehydrates as its declared type.
  adoptsFrom?: CodeRef;
}

// Maps a markdown file's parsed frontmatter, given its `boxel.kind`, into the
// `frontmatter` field's value.
export type FrontmatterMapper = (
  frontmatter: Record<string, unknown>,
  kind: string | undefined,
  context: { fileURL: string; toolContext?: ToolContext },
) => Promise<FrontmatterMapping>;

// Best-effort structured view of a YAML parse failure. The `yaml` library
// throws a `YAMLParseError` carrying `linePos` (`[{ line, col }, …]`); read it
// defensively so a non-YAMLParseError still yields a usable message.
function toFrontmatterParseError(err: unknown): FrontmatterParseError {
  let message =
    err instanceof Error ? err.message : `Frontmatter parse failed: ${err}`;
  let pos = (err as { linePos?: Array<{ line?: number; col?: number }> })
    ?.linePos?.[0];
  return {
    message,
    ...(typeof pos?.line === 'number' ? { line: pos.line } : {}),
    ...(typeof pos?.col === 'number' ? { column: pos.col } : {}),
  };
}

const MARKDOWN_EXTENSIONS = new Set(['.md', '.markdown']);

function normalizeMarkdown(markdown: string): string {
  return markdown.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

const FENCED_CODE_RE = new RegExp('```[\\s\\S]*?```', 'g');
const INLINE_CODE_RE = new RegExp('`([^`]+)`', 'g');

function stripMarkdown(text: string): string {
  return text
    .replace(FENCED_CODE_RE, '')
    .replace(INLINE_CODE_RE, '$1')
    .replace(/!\[[^\]]*\]\([^)]+\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^\s*#{1,6}\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/[*_~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractTitle(markdown: string, fallback: string): string {
  let normalized = normalizeMarkdown(markdown);
  for (let line of normalized.split('\n')) {
    let match = line.match(/^\s*#{1,6}\s+(.+?)\s*#*\s*$/);
    if (match?.[1]) {
      let title = stripMarkdown(match[1]);
      if (title) {
        return title;
      }
    }
  }
  return fallback;
}

const HEADING_RE = /^\s*#{1,6}\s+/;

function extractExcerpt(markdown: string): string {
  let normalized = normalizeMarkdown(markdown);
  let paragraphs = normalized.split(/\n\s*\n/);
  for (let paragraph of paragraphs) {
    let trimmed = paragraph.trim();
    if (!trimmed) {
      continue;
    }
    let lines = trimmed.split('\n');
    let hasNonHeading = lines.some((line) => !HEADING_RE.test(line));
    if (!hasNonHeading) {
      continue;
    }
    let withoutHeadings = lines
      .filter((line) => !HEADING_RE.test(line))
      .join(' ');
    let excerpt = stripMarkdown(withoutHeadings);
    if (excerpt) {
      return truncateExcerpt(excerpt);
    }
  }
  return '';
}

// The skill frontmatter field (`boxel.kind: skill`).
export const skillFrontmatterFieldRef: ResolvedCodeRef = {
  module: baseRRI('skill-frontmatter-field'),
  name: 'SkillFrontmatterField',
};

// A skill's frontmatter mapped onto `SkillFrontmatterField`'s typed fields, on
// top of `base`, the base `FrontmatterField`'s value: `name`/`description`
// come from the shared top-level frontmatter keys, `tools` from the `boxel:`
// namespace (`boxel.tools`, with the pre-rename `boxel.commands` key still
// accepted; `tools` wins when both are present). `authoredTools` is the
// `tools` value as authored.
export function skillFrontmatterAttributes(
  base: Record<string, unknown>,
  frontmatter: Record<string, unknown>,
): { attributes: Record<string, unknown>; authoredTools: unknown } {
  let boxel =
    frontmatter.boxel &&
    typeof frontmatter.boxel === 'object' &&
    !Array.isArray(frontmatter.boxel)
      ? (frontmatter.boxel as Record<string, unknown>)
      : undefined;
  let authored = boxel?.tools ?? boxel?.commands;
  return {
    attributes: {
      ...base,
      name: frontmatter.name,
      description: frontmatter.description,
      tools: authored,
    },
    authoredTools: authored,
  };
}

// A frontmatter mapper that runs no card code, for the Node indexer: it gives
// the same `attributes` and `adoptsFrom` as the base realm's field classes,
// and never generates a skill's tool definitions, which means loading each
// tool's module. It calls `onToolDefinitions` for a skill that declares tools,
// the case in which the browser's indexing path generates them, so the caller
// knows its result lacks them.
export function plainFrontmatterMapper(
  onToolDefinitions?: () => void,
): FrontmatterMapper {
  return async (frontmatter, kind) => {
    let base = { rawContent: frontmatter };
    if (kind !== 'skill') {
      return { attributes: base };
    }
    let { attributes, authoredTools } = skillFrontmatterAttributes(
      base,
      frontmatter,
    );
    if (Array.isArray(authoredTools) && authoredTools.length > 0) {
      onToolDefinitions?.();
    }
    return { attributes, adoptsFrom: skillFrontmatterFieldRef };
  };
}

// The markdown family's extract. `mapFrontmatter` maps the parsed frontmatter
// into the `frontmatter` field's value.
export async function extractMarkdownAttributes(
  url: string,
  getStream: () => Promise<ByteStream>,
  options: ExtractOptions | undefined,
  mapFrontmatter: FrontmatterMapper,
): Promise<
  SerializedFile<{
    title: string;
    excerpt: string;
    content: string;
    lineCount: number;
    cardReferenceUrls: string[];
    fileReferenceUrls: string[];
    // The frontmatter's `boxel.kind`, as a direct searchable field (e.g.
    // `searchFiles({ filter: { eq: { kind: 'skill' } } })`).
    kind?: string;
    // The `frontmatter` field value: `{ rawContent, … }`, typed by
    // `boxel.kind` via the mapper.
    frontmatter?: Record<string, unknown>;
  }>
> {
  let extension = extensionOfIdentifier(url);
  if (!MARKDOWN_EXTENSIONS.has(extension)) {
    throw new FileContentMismatchError(
      `Expected markdown file extension, got "${extension || 'none'}"`,
    );
  }

  let bytesPromise: Promise<Uint8Array> | undefined;
  let memoizedStream = async () => {
    bytesPromise ??= byteStreamToUint8Array(await getStream());
    return bytesPromise;
  };

  let base = await extractFileDefAttributes(url, memoizedStream, options);
  let bytes = await memoizedStream();
  let markdown = new TextDecoder().decode(bytes);
  let fallbackTitle = nameWithoutExtension(base.name ?? '');

  let frontmatterData: Record<string, unknown> = {};
  let body = markdown;
  let frontmatterParseError: FrontmatterParseError | undefined;
  try {
    let parsed = parseFrontmatter(normalizeMarkdown(markdown));
    frontmatterData = parsed.data;
    body = parsed.body;
  } catch (err) {
    // Invalid YAML: index the markdown without frontmatter rather than fail
    // the whole file, but capture the failure so it surfaces via indexing
    // diagnostics (CS-11548) instead of silently dropping whatever the
    // frontmatter declared (e.g. a skill's commands). Routed out-of-band via
    // `FRONTMATTER_PARSE_ERROR_SYMBOL`, picked up by the host file extractor.
    frontmatterParseError = toFrontmatterParseError(err);
    console.warn(
      `[markdown-file-def] frontmatter parse failed for ${url}:`,
      err,
    );
  }

  let attributes: SerializedFile<{
    title: string;
    excerpt: string;
    content: string;
    lineCount: number;
    cardReferenceUrls: string[];
    fileReferenceUrls: string[];
    kind?: string;
    frontmatter?: Record<string, unknown>;
  }> = {
    ...base,
    title: extractTitle(body, fallbackTitle),
    excerpt: extractExcerpt(body),
    // The body with any frontmatter block stripped — what the markdown /
    // isolated / embedded paths render. The parsed frontmatter lives in
    // `frontmatter.rawContent`, and the verbatim file is always served from
    // the realm, so nothing is lost.
    content: body,
    // Counted over the rendered body, not the frontmatter; a trailing newline
    // shouldn't inflate it and empty content is zero lines.
    lineCount: body ? body.replace(/\n$/, '').split('\n').length : 0,
    cardReferenceUrls: extractCardReferenceUrls(body, url),
    fileReferenceUrls: extractFileReferenceUrls(body, url),
  };

  // Boxel-specific frontmatter is namespaced under `boxel:`; generic
  // top-level keys (shared with Claude Code) never trigger Boxel behavior.
  let boxelNamespace =
    frontmatterData.boxel &&
    typeof frontmatterData.boxel === 'object' &&
    !Array.isArray(frontmatterData.boxel)
      ? (frontmatterData.boxel as Record<string, unknown>)
      : undefined;
  let kind =
    typeof boxelNamespace?.kind === 'string' ? boxelNamespace.kind : undefined;
  if (kind !== undefined) {
    attributes.kind = kind; // direct, indexed, searchable
  }

  // `boxel.kind` selects how the parsed frontmatter maps into the
  // `frontmatter` field's value (the base keeps the raw copy) and any
  // index-time enrichment of it (e.g. a skill's generated tool definitions);
  // `mapFrontmatter` knows the kinds and their schemas, so this stays ignorant
  // of them. A recognized kind is recorded so the field rehydrates as that
  // kind's subclass on read; the enriched copy and any diagnostics findings
  // ride out-of-band on the same symbol channels the parse error uses, so
  // neither leaks into the flat `search_doc`.
  if (Object.keys(frontmatterData).length > 0) {
    let frontmatterResult = await mapFrontmatter(frontmatterData, kind, {
      fileURL: url,
      toolContext: options?.toolContext,
    });
    attributes.frontmatter = frontmatterResult.attributes;
    let bag = attributes as Record<PropertyKey, unknown>;
    if (frontmatterResult.fileMetaAttributes) {
      bag[FRONTMATTER_FILE_META_VALUE_SYMBOL] =
        frontmatterResult.fileMetaAttributes;
    }
    if (frontmatterResult.diagnostics) {
      bag[FRONTMATTER_DIAGNOSTICS_SYMBOL] = frontmatterResult.diagnostics;
    }
    if (frontmatterResult.adoptsFrom) {
      bag[FILE_FIELD_META_SYMBOL] = {
        frontmatter: { adoptsFrom: frontmatterResult.adoptsFrom },
      };
    }
  }

  if (frontmatterParseError) {
    (attributes as Record<PropertyKey, unknown>)[
      FRONTMATTER_PARSE_ERROR_SYMBOL
    ] = frontmatterParseError;
  }

  return attributes;
}
