import { DEFAULT_FILE_SIZE_LIMIT_BYTES } from '../constants.ts';
import { extensionOfIdentifier } from '../file-name-extension.ts';
import { byteStreamToUint8Array } from './byte-stream.ts';
import { FileContentMismatchError } from './file-content-mismatch-error.ts';
import { extractFileDefAttributes } from './file-def.ts';
import type { ByteStream, ExtractOptions, SerializedFile } from './types.ts';
import {
  parseGltf,
  isGlbContainer,
  type GltfMetadata,
} from './gltf-meta-extractor.ts';
import { parseStl, type StlMetadata } from './stl-meta-extractor.ts';
import {
  parseThreeMf,
  type ThreeMfMetadata,
} from './three-mf-meta-extractor.ts';

// The wire shape a leaf's `extractAttributes` projects onto the shared `model3d`
// field. Every key is optional: a leaf sets only what its header carries, and
// `model3dAttributes` drops the rest so an absent fact never overwrites the
// field with an empty value.
export interface SerializedModel3d {
  format?: string;
  meshes?: number;
  triangles?: number;
  vertices?: number;
  materials?: number;
  materialNames?: string[];
  unit?: string;
  nodes?: number;
  animations?: number;
  textures?: number;
  dimensions?: string;
  generator?: string;
  solidName?: string;
  designer?: string;
  license?: string;
  plateCount?: number;
  printPartCount?: number;
  extruderCount?: number;
  hasColorData?: boolean;
}

// Prune undefined / empty facts, then wrap the result as the `model3d`
// attribute — omitting it entirely when the leaf extracted nothing, so an
// unparseable-but-still-3D file keeps identity-only rather than a blank panel.
export function model3dAttributes(facts: SerializedModel3d): {
  model3d?: SerializedModel3d;
} {
  let model3d: SerializedModel3d = {};
  for (let [key, value] of Object.entries(facts)) {
    if (value === undefined || value === null || value === '') {
      continue;
    }
    if (Array.isArray(value) && value.length === 0) {
      continue;
    }
    (model3d as Record<string, unknown>)[key] = value;
  }
  return Object.keys(model3d).length > 0 ? { model3d } : {};
}

// Project the STL header sniff onto the shared `model3d` field. An STL file is
// exactly one solid, so `meshes` is always 1 — which also keeps the isolated
// shell's `3D model` section visible for ASCII STL, whose header carries no
// facet count.
function stlToModel3d(s: StlMetadata): SerializedModel3d {
  return {
    format: s.encoding === 'binary' ? 'Binary STL' : 'ASCII STL',
    meshes: 1,
    triangles: s.facetCount,
    solidName: s.solidName,
    generator: s.binaryHeader,
    hasColorData: s.hasColorData ? true : undefined,
  };
}

export async function extractStlAttributes(
  url: string,
  getStream: () => Promise<ByteStream>,
  options: ExtractOptions = {},
): Promise<SerializedFile<Partial<{ model3d: SerializedModel3d }>>> {
  let extension = extensionOfIdentifier(url);
  if (extension !== '.stl') {
    throw new FileContentMismatchError(
      `Expected .stl file extension, got "${extension || 'none'}"`,
    );
  }

  let bytesPromise: Promise<Uint8Array> | undefined;
  let memoizedStream = async () => {
    bytesPromise ??= byteStreamToUint8Array(await getStream());
    return bytesPromise;
  };

  let base = await extractFileDefAttributes(url, memoizedStream, options);
  let bytes = await memoizedStream();
  // Over the size cap, skip the sniff but keep the StlDef type — the file
  // still renders via the live client-side viewer (which parses its own
  // geometry); it just has an empty inspector panel and the cube placeholder.
  // Do NOT throw FileContentMismatchError here: that would demote the file to
  // a plain FileDef and lose the 3D card entirely.
  let sizeCap = options.fileSizeLimitBytes ?? DEFAULT_FILE_SIZE_LIMIT_BYTES;
  if (bytes.byteLength > sizeCap) {
    console.warn(
      `[StlDef] skipping metadata extraction for ${url}: ${bytes.byteLength} bytes exceeds cap ${sizeCap}`,
    );
    return { ...base };
  }
  let parsed = parseStl(
    bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer,
  );
  if (!parsed) {
    throw new FileContentMismatchError(
      'File does not contain parseable STL geometry',
    );
  }
  return { ...base, ...model3dAttributes(stlToModel3d(parsed.stlMetadata)) };
}

// Project the 3MF package header + slicer config onto the shared `model3d`
// field. Triangle and mesh counts come from the slicer config (`printParts` /
// summed configured face count) when present; a package without one keeps its
// material and provenance facts but reports no geometry counts, which is the
// honest header-only answer.
function threeMfToModel3d(t: ThreeMfMetadata): SerializedModel3d {
  return {
    format: '3MF package',
    meshes: t.printPartCount,
    triangles: t.configuredFaceCount,
    materials: t.materialNames?.length || undefined,
    materialNames: t.materialNames,
    unit: t.unit,
    generator: t.application,
    designer: t.designer,
    license: t.licenseTerms,
    plateCount: t.plateCount,
    printPartCount: t.printPartCount,
    extruderCount: t.extruderCount,
  };
}

export async function extractThreeMfAttributes(
  url: string,
  getStream: () => Promise<ByteStream>,
  options: ExtractOptions = {},
): Promise<SerializedFile<Partial<{ model3d: SerializedModel3d }>>> {
  let extension = extensionOfIdentifier(url);
  if (extension !== '.3mf') {
    throw new FileContentMismatchError(
      `Expected .3mf file extension, got "${extension || 'none'}"`,
    );
  }

  let bytesPromise: Promise<Uint8Array> | undefined;
  let memoizedStream = async () => {
    bytesPromise ??= byteStreamToUint8Array(await getStream());
    return bytesPromise;
  };

  let base = await extractFileDefAttributes(url, memoizedStream, options);
  let bytes = await memoizedStream();
  // Over the size cap, skip the read but keep the ThreeMfDef type — the file
  // still renders via the live client-side viewer (which parses its own
  // geometry); it just has an empty inspector panel and the cube placeholder.
  // Do NOT throw FileContentMismatchError here: that would demote the file to
  // a plain FileDef and lose the 3D card entirely.
  let sizeCap = options.fileSizeLimitBytes ?? DEFAULT_FILE_SIZE_LIMIT_BYTES;
  if (bytes.byteLength > sizeCap) {
    console.warn(
      `[ThreeMfDef] skipping metadata extraction for ${url}: ${bytes.byteLength} bytes exceeds cap ${sizeCap}`,
    );
    return { ...base };
  }
  let parsed = parseThreeMf(
    bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer,
  );
  if (!parsed) {
    throw new FileContentMismatchError('File is not a parseable 3MF package');
  }
  return {
    ...base,
    ...model3dAttributes(threeMfToModel3d(parsed.threeMfMetadata)),
  };
}

// Project the glTF header read onto the shared `model3d` field. A `.glb` is the
// same glTF document in a binary wrapper, so both leaves share this mapping and
// differ only in the container label. Unlike STL/3MF, a glTF header enumerates
// its scene graph directly, so vertex/dimension facts sit cheaply in the JSON
// chunk and are honest header-only answers.
function gltfToModel3d(g: GltfMetadata): SerializedModel3d {
  let containerLabel = g.container === 'glb' ? 'Binary glTF' : 'glTF JSON';
  return {
    format: g.gltfVersion
      ? `${containerLabel} ${g.gltfVersion}`
      : containerLabel,
    meshes: g.meshCount,
    triangles: g.triangleCount,
    vertices: g.vertexCount,
    materials: g.materialCount,
    nodes: g.nodeCount,
    animations: g.animationCount,
    textures: g.textureCount,
    dimensions: g.dimensions,
    generator: g.generator,
  };
}

// The extract both glTF leaves share: the container form is auto-detected by
// `parseGltf`, so the only per-format difference is which extension is
// accepted and how a parse failure is described.
async function extractGltfAttributes(
  expectedExtension: '.gltf' | '.glb',
  containerLabel: string,
  url: string,
  getStream: () => Promise<ByteStream>,
  options: ExtractOptions,
): Promise<SerializedFile<Partial<{ model3d: SerializedModel3d }>>> {
  let extension = extensionOfIdentifier(url);
  if (extension !== expectedExtension) {
    throw new FileContentMismatchError(
      `Expected ${expectedExtension} file extension, got "${extension || 'none'}"`,
    );
  }

  let bytesPromise: Promise<Uint8Array> | undefined;
  let memoizedStream = async () => {
    bytesPromise ??= byteStreamToUint8Array(await getStream());
    return bytesPromise;
  };

  let base = await extractFileDefAttributes(url, memoizedStream, options);
  let bytes = await memoizedStream();
  // Over the size cap, skip the sniff but keep the model type — the file still
  // renders via the live client-side viewer (which parses its own geometry);
  // it just has an empty inspector panel and the cube placeholder. Do NOT
  // throw FileContentMismatchError here: that would demote the file to a plain
  // FileDef and lose the 3D card entirely.
  let sizeCap = options.fileSizeLimitBytes ?? DEFAULT_FILE_SIZE_LIMIT_BYTES;
  if (bytes.byteLength > sizeCap) {
    console.warn(
      `[GltfModelDef] skipping metadata extraction for ${url}: ${bytes.byteLength} bytes exceeds cap ${sizeCap}`,
    );
    return { ...base };
  }
  let parsed = parseGltf(bytes);
  if (!parsed) {
    // A GLB whose bytes announce the container but can't be summarized (glTF
    // 1.0, truncated, chunks out of order) is still a real 3D file the live
    // viewer may render — keep the 3D card, mirroring the size-cap branch,
    // rather than demoting it. Only bytes that aren't a glTF container at all
    // fall back to a plain FileDef via the mismatch error.
    if (isGlbContainer(bytes)) {
      return { ...base };
    }
    throw new FileContentMismatchError(
      `File does not contain a parseable ${containerLabel}`,
    );
  }
  return { ...base, ...model3dAttributes(gltfToModel3d(parsed.gltfMetadata)) };
}

// The JSON form (`.gltf`).
export async function extractGltfModelAttributes(
  url: string,
  getStream: () => Promise<ByteStream>,
  options: ExtractOptions = {},
): Promise<SerializedFile<Partial<{ model3d: SerializedModel3d }>>> {
  return extractGltfAttributes(
    '.gltf',
    'glTF JSON document',
    url,
    getStream,
    options,
  );
}

// The binary form (`.glb`).
export async function extractGlbModelAttributes(
  url: string,
  getStream: () => Promise<ByteStream>,
  options: ExtractOptions = {},
): Promise<SerializedFile<Partial<{ model3d: SerializedModel3d }>>> {
  return extractGltfAttributes(
    '.glb',
    'GLB container',
    url,
    getStream,
    options,
  );
}
