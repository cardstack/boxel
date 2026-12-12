import {
  decodeVector,
  encodeVector,
  MAX_VECTOR_DIMENSIONS,
} from './serializers/vector.ts';
import { spaceDimensions } from './vector-space.ts';

// A card's vectors live beside it, never inside its JSON:
//
//   Talk/keynote.json             the card: no key for any vector field
//   Talk/keynote.vectors.jsonl    one line per vector
//
//   {"field":"segments.vector","item":"s7","space":"…","sourceHash":"sha256:…",
//    "credits":0,"at":"2026-11-08T21:04:00Z","values":"<base64 float32 LE>"}
//
// `field` is the vector field's schema path; `item` is the stable id of the
// list item that holds it (absent or empty for a single field); `space` is
// the full space string (vector-space.ts); `values` is the vectorizer's
// output as float32, little-endian, base64, or, for a vector that was only
// ever kept quantized, int8 with `encoding: "int8"` and its `scale`.
//
// The backfill script reads sidecars into `card_embeddings`. This codec
// only handles the sidecar format. It does not manage file lifecycles.

export const VECTOR_SIDECAR_SUFFIX = '.vectors.jsonl';

export function isVectorSidecar(url: string | URL): boolean {
  let href = typeof url === 'string' ? url : url.href;
  return href.endsWith(VECTOR_SIDECAR_SUFFIX);
}

// `Talk/keynote.json` (or `Talk/keynote`) → `Talk/keynote.vectors.jsonl`
export function vectorSidecarFor(cardURL: string): string {
  let base = cardURL.endsWith('.json') ? cardURL.slice(0, -5) : cardURL;
  return `${base}${VECTOR_SIDECAR_SUFFIX}`;
}

// `Talk/keynote.vectors.jsonl` → `Talk/keynote.json`
export function cardForVectorSidecar(sidecarURL: string): string {
  return `${sidecarURL.slice(0, -VECTOR_SIDECAR_SUFFIX.length)}.json`;
}

export interface VectorSidecarLine {
  field: string;
  item?: string;
  space: string;
  sourceHash?: string;
  credits?: number;
  at?: string;
  // float32 (the default) or int8 with its scale, for a vector that was
  // quantized when it was written.
  encoding?: 'float32' | 'int8';
  scale?: number;
  values: string;
}

export interface ParsedSidecarVector {
  field: string;
  item: string;
  space: string;
  sourceHash: string | undefined;
  components: Float32Array;
}

export interface SidecarLineError {
  line: number;
  field?: string;
  item?: string;
  code: string;
  message: string;
}

// What a sidecar holds, line by line. A malformed line is an error on that
// line alone; the rest still load.
export function parseVectorSidecar(text: string): {
  vectors: ParsedSidecarVector[];
  errors: SidecarLineError[];
} {
  let vectors: ParsedSidecarVector[] = [];
  let errors: SidecarLineError[] = [];
  let seen = new Set<string>();
  let lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    let raw = lines[i].trim();
    if (!raw) {
      continue;
    }
    let line: Partial<VectorSidecarLine>;
    try {
      line = JSON.parse(raw);
    } catch {
      line = undefined as unknown as Partial<VectorSidecarLine>;
    }
    // Valid JSON that isn't an object (`null`, a number, a list) is a bad
    // line too, recorded like one rather than thrown on below.
    if (typeof line !== 'object' || line === null || Array.isArray(line)) {
      errors.push({
        line: i + 1,
        code: 'invalid-sidecar-line',
        message: 'not a JSON object',
      });
      continue;
    }
    let fail = (code: string, message: string) =>
      errors.push({
        line: i + 1,
        field: typeof line.field === 'string' ? line.field : undefined,
        item: typeof line.item === 'string' ? line.item : undefined,
        code,
        message,
      });
    if (typeof line.field !== 'string' || !line.field) {
      fail('invalid-sidecar-line', 'field must name a vector field');
      continue;
    }
    if (typeof line.space !== 'string' || !line.space) {
      fail('invalid-sidecar-line', 'space must be the full space string');
      continue;
    }
    if (typeof line.values !== 'string') {
      fail('invalid-sidecar-line', 'values must be base64 float32');
      continue;
    }
    let item = typeof line.item === 'string' ? line.item : '';
    let key = `${line.field}\u0000${item}`;
    if (seen.has(key)) {
      fail(
        'invalid-sidecar-line',
        `a second vector for ${line.field}${item ? ` item ${item}` : ''}`,
      );
      continue;
    }
    // Values are the vectorizer's output as float32. A vector that only ever
    // existed as int8 (quantized when it was written) may stay int8 with its
    // scale: widening it to float32 would quadruple its size and add no
    // precision.
    let encoding = line.encoding ?? 'float32';
    if (encoding !== 'float32' && encoding !== 'int8') {
      fail('invalid-sidecar-line', 'encoding is float32 or int8');
      continue;
    }
    if (
      encoding === 'int8' &&
      (typeof line.scale !== 'number' || !Number.isFinite(line.scale))
    ) {
      fail('invalid-sidecar-line', 'an int8 line needs its scale');
      continue;
    }
    let components: Float32Array;
    try {
      components = decodeVector({
        dims: 0,
        encoding,
        ...(encoding === 'int8' ? { scale: line.scale } : {}),
        data: line.values,
      } as any);
    } catch {
      fail('invalid-sidecar-line', `values are not base64 ${encoding}`);
      continue;
    }
    let dims = components.length;
    if (dims < 1 || dims > MAX_VECTOR_DIMENSIONS) {
      fail('invalid-sidecar-line', `a vector of ${dims} components`);
      continue;
    }
    if (spaceDimensions(line.space) !== dims) {
      fail(
        'vector-space-mismatch',
        `${dims} components in a space of ${spaceDimensions(line.space) ?? 'unknown'} dimensions`,
      );
      continue;
    }
    let bad = components.findIndex((c) => !Number.isFinite(c));
    if (bad >= 0) {
      fail('invalid-sidecar-line', `component ${bad} is not a finite number`);
      continue;
    }
    seen.add(key);
    vectors.push({
      field: line.field,
      item,
      space: line.space,
      sourceHash:
        typeof line.sourceHash === 'string' ? line.sourceHash : undefined,
      components,
    });
  }
  return { vectors, errors };
}

// One sidecar line, ready to append: `values` as float32.
export function vectorSidecarLine(vector: {
  field: string;
  item?: string;
  space: string;
  sourceHash?: string;
  credits?: number;
  at?: string;
  components: ArrayLike<number>;
}): string {
  let encoded = encodeVector(vector.components, { encoding: 'float32' });
  let line: VectorSidecarLine = {
    field: vector.field,
    ...(vector.item ? { item: vector.item } : {}),
    space: vector.space,
    ...(vector.sourceHash ? { sourceHash: vector.sourceHash } : {}),
    credits: vector.credits ?? 0,
    at: vector.at ?? new Date().toISOString(),
    values: encoded.data,
  };
  return JSON.stringify(line);
}

export async function sidecarHash(text: string): Promise<string> {
  let digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)),
  );
  return `sha256:${Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

/**
 * Fills `card_embeddings` directly from a card's `.vectors.jsonl` sidecar
 * without re-encoding or calling any embedding API. Safe to call on every
 * card index/update (replaces existing sidecar rows for the card atomically).
 */
export async function upsertSidecarVectorsPostgres(
  dbAdapter: {
    kind: string;
    execute: (sql: string, opts?: { bind?: unknown[] }) => Promise<unknown>;
  },
  realmURL: string,
  cardURL: string,
  sidecarText: string,
): Promise<number> {
  if (dbAdapter.kind !== 'pg') return 0;
  let { vectors } = parseVectorSidecar(sidecarText);
  if (vectors.length === 0) return 0;
  let normalizedRealm = realmURL.endsWith('/') ? realmURL : `${realmURL}/`;
  let normalizedCard = cardURL.endsWith('.json') ? cardURL : `${cardURL}.json`;
  for (let v of vectors) {
    let fieldPath = v.item ? `${v.field}[${v.item}]` : v.field;
    let arr = Array.from(v.components, (n) => Number(n.toPrecision(7)));
    await dbAdapter.execute(
      `INSERT INTO card_embeddings (realm_url, url, type, field_path, model, dims, vec)
       VALUES ($1, $2, 'instance', $3, 'default', $4, $5::double precision[])
       ON CONFLICT (realm_url, url, type, field_path, model) DO UPDATE SET
         dims = EXCLUDED.dims,
         vec = EXCLUDED.vec`,
      {
        bind: [normalizedRealm, normalizedCard, fieldPath, arr.length, arr],
      },
    );
  }
  return vectors.length;
}
