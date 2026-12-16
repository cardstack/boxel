// Pure-JS deterministic SQLite scalar UDFs for Query 2.2 parity:
//   - `boxel_regexp(pattern, value, caseInsensitive)` -> 1 | 0
//   - `boxel_cosine_distance(vecAJson, vecBJson)`     -> double | null
//   - `boxel_word_similarity(query, text)`            -> double [0, 1]
//
// Works identically on `node:sqlite` (`DatabaseSync.function`) and browser
// `@sqlite.org/sqlite-wasm` (`db.createFunction`).

export function boxelRegexp(
  pattern: unknown,
  value: unknown,
  caseInsensitive: unknown,
): number {
  if (typeof pattern !== 'string' || value == null) {
    return 0;
  }
  try {
    let flags = Number(caseInsensitive) ? 'i' : '';
    let re = new RegExp(pattern, flags);
    return re.test(String(value)) ? 1 : 0;
  } catch {
    return 0;
  }
}

function parseVectorArg(raw: unknown): number[] | null {
  if (raw == null) return null;
  if (Array.isArray(raw)) {
    return raw as number[];
  }
  let text =
    raw instanceof Uint8Array
      ? new TextDecoder().decode(raw)
      : typeof raw === 'string'
        ? raw
        : null;
  if (!text) return null;
  try {
    let parsed = JSON.parse(text);
    return Array.isArray(parsed) ? (parsed as number[]) : null;
  } catch {
    return null;
  }
}

export function boxelCosineDistance(
  vecA: unknown,
  vecB: unknown,
): number | null {
  let a = parseVectorArg(vecA);
  let b = parseVectorArg(vecB);
  if (!a || !b || a.length === 0 || a.length !== b.length) {
    return null;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    let x = a[i];
    let y = b[i];
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA === 0 || normB === 0) {
    return 1;
  }
  let sim = dot / (Math.sqrt(normA) * Math.sqrt(normB));
  // Clamp against float drift outside [-1, 1]
  let dist = 1 - Math.max(-1, Math.min(1, sim));
  return dist;
}

function trigrams(s: string): Set<string> {
  let normalized = `  ${s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()} `;
  let out = new Set<string>();
  for (let i = 0; i + 3 <= normalized.length; i++) {
    out.add(normalized.slice(i, i + 3));
  }
  return out;
}

/**
 * Approximates Postgres `pg_trgm`'s `word_similarity(query, text)` in [0, 1].
 */
export function boxelWordSimilarity(query: unknown, text: unknown): number {
  if (typeof query !== 'string' || typeof text !== 'string') {
    return 0;
  }
  let q = query.trim();
  let t = text.trim();
  if (!q || !t) return 0;
  let qTrigrams = trigrams(q);
  if (qTrigrams.size === 0) return 0;

  // Compare query against full text AND each word window, taking the max
  let candidates = [t, ...t.split(/\s+/).filter(Boolean)];
  let best = 0;
  for (let cand of candidates) {
    let cTrigrams = trigrams(cand);
    if (cTrigrams.size === 0) continue;
    let shared = 0;
    for (let g of qTrigrams) {
      if (cTrigrams.has(g)) shared++;
    }
    let score = shared / qTrigrams.size;
    if (score > best) best = score;
  }
  return best;
}

export type SqliteFunctionRegistrar = (
  name: string,
  fn: (...args: any[]) => any,
) => void;

export function registerBoxelSqliteFunctions(
  register: SqliteFunctionRegistrar,
): void {
  register('boxel_regexp', (pattern: unknown, value: unknown, ci: unknown) =>
    boxelRegexp(pattern, value, ci),
  );
  register('boxel_cosine_distance', (a: unknown, b: unknown) =>
    boxelCosineDistance(a, b),
  );
  register('boxel_word_similarity', (q: unknown, t: unknown) =>
    boxelWordSimilarity(q, t),
  );
}
