// Reads the psql output run.sh writes for each query: the connection's
// sanity row, then `COPY … TO STDOUT` text rows, then the completion marker.
import { createReadStream } from 'node:fs';

export const EXPECTED_SANITY = 'claude_readonly_user|t';
// run.sh's last statement on each connection; psql skips it when the query
// before it fails, so a stream without it is incomplete.
export const COMPLETE_MARKER = 'measure:complete';

// Unescapes one field of COPY's text format.
export function unescapeCopyField(field: string): string | null {
  if (field === '\\N') {
    return null;
  }
  return field.replace(
    /\\(x[0-9a-fA-F]{1,2}|[0-7]{1,3}|.)/g,
    (_, esc: string) => {
      switch (esc[0]) {
        case 'b':
          return '\b';
        case 'f':
          return '\f';
        case 'n':
          return '\n';
        case 'r':
          return '\r';
        case 't':
          return '\t';
        case 'v':
          return '\v';
        case 'x':
          return String.fromCharCode(parseInt(esc.slice(1), 16));
        default:
          return /^[0-7]/.test(esc)
            ? String.fromCharCode(parseInt(esc, 8))
            : esc;
      }
    },
  );
}

// Splits on `\n` only. COPY escapes the newlines inside a field but not
// U+2028 or U+2029, which `node:readline` would also treat as line breaks.
async function* lines(file: string): AsyncGenerator<string> {
  let rest = '';
  for await (let chunk of createReadStream(file, { encoding: 'utf8' })) {
    let parts = (rest + (chunk as string)).split('\n');
    rest = parts.pop()!;
    yield* parts;
  }
  if (rest !== '') {
    yield rest;
  }
}

// Resolves to the number of rows read.
export async function readCopyRows(
  file: string,
  label: string,
  onRow: (fields: (string | null)[]) => void,
  // the script's last statement on each connection; count-js-definitions
  // uses its own
  marker = COMPLETE_MARKER,
): Promise<number> {
  let first = true;
  let complete = false;
  let rows = 0;
  for await (let line of lines(file)) {
    if (first) {
      first = false;
      if (line.trim() !== EXPECTED_SANITY) {
        throw new Error(
          `${label}: the connection's sanity check didn't come back as ${EXPECTED_SANITY}; stopping`,
        );
      }
      continue;
    }
    if (line === '') {
      continue;
    }
    if (complete) {
      throw new Error(`${label}: output after the completion marker; stopping`);
    }
    if (line === marker) {
      complete = true;
      continue;
    }
    onRow(line.split('\t').map(unescapeCopyField));
    rows++;
  }
  if (first) {
    throw new Error(`${label}: no output (did psql fail?)`);
  }
  if (!complete) {
    throw new Error(
      `${label}: the query didn't finish (no completion marker after ${rows} rows); stopping`,
    );
  }
  return rows;
}
