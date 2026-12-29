import type { CodeRef, ResolvedCodeRef } from '../code-ref.ts';
import { baseFileRef, baseRRI } from '../constants.ts';
import type { QueryFieldMeta, RenderError } from '../index.ts';
import { internalKeyOf } from '../internal-key.ts';
import { extractZipAttributes } from './archive.ts';
import {
  extractFlacAttributes,
  extractM4aAttributes,
  extractMidiAttributes,
  extractMp3Attributes,
  extractOggAttributes,
  extractWavAttributes,
} from './audio.ts';
import {
  extractDocxAttributes,
  extractPdfAttributes,
  extractPptxAttributes,
  extractXlsxAttributes,
} from './document.ts';
import { runExtractChain, type FileDefExtractResult } from './extract-chain.ts';
import { extractFileDefAttributes } from './file-def.ts';
import { extractFontAttributes } from './font.ts';
import {
  extractAvifAttributes,
  extractGifAttributes,
  extractJpgAttributes,
  extractPngAttributes,
  extractSvgAttributes,
  extractWebpAttributes,
} from './image.ts';
import {
  extractMarkdownAttributes,
  plainFrontmatterMapper,
  type FrontmatterMapper,
} from './markdown.ts';
import {
  extractGlbModelAttributes,
  extractGltfModelAttributes,
  extractStlAttributes,
  extractThreeMfAttributes,
} from './model3d.ts';
import {
  extractCsvFileAttributes,
  extractHtmlFileAttributes,
  extractJsonFileAttributes,
  extractTextFileAttributes,
  extractTsFileAttributes,
} from './text.ts';
import type { ByteStream, ExtractFn, ExtractOptions } from './types.ts';
import { extractMp4Attributes, extractWebmAttributes } from './video.ts';

// One class in a file type's lineage, as its definition describes it.
export interface FileTypeStep {
  ref: ResolvedCodeRef;
  // The class's adoption chain, the class first and `BaseDef` last.
  types: CodeRef[];
  // Each level's display name, without `BaseDef`'s.
  displayNames: string[];
  // The class's query-backed field definitions, when it has any.
  queryFieldDefs?: Record<string, QueryFieldMeta>;
}

export type FileExtractResult = FileDefExtractResult & {
  // Set when the result lacks something the browser's extract of the same
  // file would hold, with what: `skill-tool-definitions` for a skill that
  // declares tools, whose generated definitions take running the tools' code,
  // and `audio-waveform` for audio that takes a browser to decode.
  unsupported?: { reason: 'skill-tool-definitions' | 'audio-waveform' };
};

type RegistryExtract = (
  url: string,
  getStream: () => Promise<ByteStream>,
  options: ExtractOptions,
  mapFrontmatter: FrontmatterMapper,
) => Promise<Record<string, any>>;

function entry(module: string, name: string, extract: RegistryExtract) {
  return [internalKeyOf({ module: baseRRI(module), name }), extract] as const;
}

// The base realm's FileDef classes that have an `extractAttributes` of their
// own, by type key, each with the function it calls. A class whose static
// `extractAttributes` reads a static the class sets (`textExtensions`,
// `validExtensions`, `containerLabel`) has an entry for each class that sets
// it, holding the value the class sets.
const EXTRACTS: ReadonlyMap<string, RegistryExtract> = new Map([
  entry('card-api', 'FileDef', (u, g, o) => extractFileDefAttributes(u, g, o)),
  entry('png-image-def', 'PngDef', (u, g, o) => extractPngAttributes(u, g, o)),
  entry('jpg-image-def', 'JpgDef', (u, g, o) => extractJpgAttributes(u, g, o)),
  entry('gif-image-def', 'GifDef', (u, g, o) => extractGifAttributes(u, g, o)),
  entry('webp-image-def', 'WebpDef', (u, g, o) =>
    extractWebpAttributes(u, g, o),
  ),
  entry('avif-image-def', 'AvifDef', (u, g, o) =>
    extractAvifAttributes(u, g, o),
  ),
  entry('svg-image-def', 'SvgDef', (u, g, o) => extractSvgAttributes(u, g, o)),
  entry('markdown-file-def', 'MarkdownDef', (u, g, o, map) =>
    extractMarkdownAttributes(u, g, o, map),
  ),
  entry('html-file-def', 'HtmlDef', (u, g, o) =>
    extractHtmlFileAttributes(u, g, o),
  ),
  entry('ts-file-def', 'TsFileDef', (u, g, o) =>
    extractTsFileAttributes(u, g, o, new Set(['.ts'])),
  ),
  entry('gts-file-def', 'GtsFileDef', (u, g, o) =>
    extractTsFileAttributes(u, g, o, new Set(['.gts'])),
  ),
  entry('text-file-def', 'TextFileDef', (u, g, o) =>
    extractTextFileAttributes(u, g, o, ['.txt', '.text']),
  ),
  entry('log-file-def', 'LogFile', (u, g, o) =>
    extractTextFileAttributes(u, g, o, ['.log']),
  ),
  entry('jsonl-file-def', 'JSONLFile', (u, g, o) =>
    extractTextFileAttributes(u, g, o, ['.jsonl']),
  ),
  entry('json-file-def', 'JsonFileDef', (u, g, o) =>
    extractJsonFileAttributes(u, g, o),
  ),
  entry('csv-file-def', 'CsvFileDef', (u, g, o) =>
    extractCsvFileAttributes(u, g, o),
  ),
  entry('pdf-file-def', 'PdfDef', (u, g, o) => extractPdfAttributes(u, g, o)),
  entry('docx-file-def', 'DocxDef', (u, g, o) =>
    extractDocxAttributes(u, g, o),
  ),
  entry('pptx-file-def', 'PptxDef', (u, g, o) =>
    extractPptxAttributes(u, g, o),
  ),
  entry('xlsx-file-def', 'XlsxDef', (u, g, o) =>
    extractXlsxAttributes(u, g, o),
  ),
  entry('mp3-audio-def', 'Mp3Def', (u, g, o) => extractMp3Attributes(u, g, o)),
  entry('wav-audio-def', 'WavDef', (u, g, o) => extractWavAttributes(u, g, o)),
  entry('ogg-audio-def', 'OggDef', (u, g, o) => extractOggAttributes(u, g, o)),
  entry('m4a-audio-def', 'M4aDef', (u, g, o) => extractM4aAttributes(u, g, o)),
  entry('flac-audio-def', 'FlacDef', (u, g, o) =>
    extractFlacAttributes(u, g, o),
  ),
  entry('midi-audio-def', 'MidiDef', (u, g, o) =>
    extractMidiAttributes(u, g, o),
  ),
  entry('mp4-video-def', 'Mp4Def', (u, g, o) =>
    extractMp4Attributes(u, g, o, 'MP4'),
  ),
  entry('mov-video-def', 'MovDef', (u, g, o) =>
    extractMp4Attributes(u, g, o, 'QuickTime'),
  ),
  entry('webm-video-def', 'WebmDef', (u, g, o) =>
    extractWebmAttributes(u, g, o),
  ),
  entry('stl-model-def', 'StlDef', (u, g, o) => extractStlAttributes(u, g, o)),
  entry('three-mf-def', 'ThreeMfDef', (u, g, o) =>
    extractThreeMfAttributes(u, g, o),
  ),
  entry('gltf-model-def', 'GltfDef', (u, g, o) =>
    extractGltfModelAttributes(u, g, o),
  ),
  entry('gltf-model-def', 'GlbDef', (u, g, o) =>
    extractGlbModelAttributes(u, g, o),
  ),
  entry('zip-file-def', 'ZipDef', (u, g, o) => extractZipAttributes(u, g, o)),
  entry('font-file-def', 'FontDef', (u, g, o) =>
    extractFontAttributes(u, g, o),
  ),
]);

// The base realm's `file-api`, which the browser records as a dependency of
// every file extract: the indexer invalidates file extracts by it.
const FILE_API_MODULE = baseRRI('file-api');

// Computes a file's extract in this process, as the browser's file extract
// does, but with the base realm's FileDef extract functions rather than the
// classes: no card code runs. `chain` is the file's type and each FileDef
// type it extends, ending at the base FileDef, as its definitions describe
// them. A class without an extract of its own in the registry uses the nearest
// one after it in the chain, as static inheritance does.
//
// A skill whose frontmatter declares tools gets its tools as authored, and the
// result says it is `unsupported`: generating their definitions means loading
// the tools' modules. So does the result for a FLAC, Ogg or M4A file, whose
// waveform is read from audio that only a browser's decoder gives.
export async function extractFile(
  fileURL: string,
  getStream: () => Promise<ByteStream>,
  {
    chain,
    fileDefCodeRef,
    contentHash,
    contentSize,
    lastModified,
    createdAt,
    fileSizeLimitBytes,
    buildError,
    typeKey = (ref) => internalKeyOf(ref),
  }: {
    chain: FileTypeStep[];
    // The file's type, as `resolveFileDefCodeRef` gives it.
    fileDefCodeRef: ResolvedCodeRef;
    contentHash?: string;
    contentSize?: number;
    // The file's server-side timestamps (epoch seconds), stamped onto the
    // resource's `meta`.
    lastModified?: number;
    createdAt?: number;
    // The realm's configured file-size ceiling.
    fileSizeLimitBytes?: number;
    // The error a failed extract reports, as the browser builds it.
    buildError: (url: string, error: unknown) => RenderError;
    // The key a type is recorded under in `types`.
    typeKey?: (ref: CodeRef) => string;
  },
): Promise<FileExtractResult> {
  let unsupported: FileExtractResult['unsupported'];
  let mapFrontmatter = plainFrontmatterMapper(() => {
    unsupported = { reason: 'skill-tool-definitions' };
  });
  let extracts = chain.map(({ ref }) => EXTRACTS.get(internalKeyOf(ref)));
  let base = chain[chain.length - 1];
  let deps = [fileDefCodeRef.module];
  if (
    fileDefCodeRef.module !== baseFileRef.module ||
    fileDefCodeRef.name !== baseFileRef.name
  ) {
    deps.push(baseFileRef.module);
  }
  let steps = chain.map((step, index) => {
    let extract = extracts.slice(index).find(Boolean);
    let fn: ExtractFn | undefined = extract
      ? (url, stream, options = {}) =>
          extract(url, stream, options, mapFrontmatter)
      : undefined;
    return {
      extract: fn,
      missingMessage:
        step === base
          ? 'Base FileDef module did not export extractAttributes'
          : 'FileDef module did not export extractAttributes',
      label: step.displayNames[0] ?? step.ref.name,
      types: () => step.types,
      displayNames: () => step.displayNames,
      queryFieldDefs: async () => step.queryFieldDefs,
    };
  });
  let result = await runExtractChain({
    fileURL,
    fileDefCodeRef,
    steps,
    deps,
    getStream,
    options: { contentHash, contentSize, fileSizeLimitBytes },
    timestamps: () => ({ lastModified, createdAt }),
    buildError,
    typeKey,
  });
  if (result.resource?.attributes?.waveform?.decodeStatus === 'unsupported') {
    unsupported = { reason: 'audio-waveform' };
  }
  return {
    ...result,
    deps: [...new Set([...result.deps, FILE_API_MODULE])],
    ...(unsupported && result.status === 'ready' ? { unsupported } : {}),
  };
}
