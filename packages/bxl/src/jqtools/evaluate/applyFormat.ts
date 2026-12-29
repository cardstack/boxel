import type { FormatAst } from '../parser/AST.ts';
import { JqEvaluateError } from '../errors.ts';
import { notDefinedError } from './evaluateErrors.ts';
import { toString, Type, typeOf } from './utils/utils.ts';
import {
  chargeAllocation,
  chargeJsonEncoding,
  chargeWork,
  sizeOfString,
} from './runtimeState.ts';

// For each format that can make its output much larger than its input, or
// that loops over its input in JavaScript, the most characters it can write
// per character it reads, and the `chargeWork` units it spends per
// character, measured on Node 24 at about 50ns a unit. A format is charged
// for both before it runs, so it never builds more than the allocation limit
// allows or runs long between two checks of the clock.
const FORMAT_COSTS: Record<string, { growth: number; work: number }> = {
  html: { growth: 6, work: 1 },
  uri: { growth: 9, work: 6 },
  urid: { growth: 1, work: 1 },
  base64: { growth: 4, work: 2 },
  base64d: { growth: 1, work: 1 },
  csv: { growth: 2, work: 1 },
  tsv: { growth: 2, work: 1 },
  sh: { growth: 4, work: 1 },
};
// What a format may write for one cell or value besides its characters:
// quotes, a separator, or a number.
const PER_VALUE = 24;

function chargeFormat(name: string, characters: number, values = 1): void {
  const cost = FORMAT_COSTS[name];
  if (!cost) return;
  chargeAllocation(sizeOfString(characters * cost.growth + values * PER_VALUE));
  chargeWork(Math.ceil(characters * cost.work));
}

// The characters of the strings in a csv, tsv or sh row.
function rowCharacters(value: unknown): [number, number] {
  const values = Array.isArray(value) ? value : [value];
  let characters = 0;
  for (const entry of values) {
    if (typeof entry === 'string') characters += entry.length;
  }
  return [characters, values.length];
}

const URI_UNRESERVED = /^[A-Za-z0-9\-._~]$/;

function typeDescription(value: unknown): string {
  return `${typeOf(value)} (${toString(value)})`;
}

function jsonEncode(value: unknown): string {
  chargeJsonEncoding(value);
  const encoded = JSON.stringify(value);
  return encoded ?? 'null';
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/'/g, '&apos;')
    .replace(/"/g, '&quot;');
}

function percentEncode(value: string): string {
  let output = '';
  for (const byte of new TextEncoder().encode(value)) {
    const char = String.fromCharCode(byte);
    if (URI_UNRESERVED.test(char)) {
      output += char;
    } else {
      output += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
    }
  }
  return output;
}

function percentDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch (_error) {
    throw new JqEvaluateError(
      `${typeDescription(value)} is not a valid uri encoding`,
    );
  }
}

function encodeBase64(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

function decodeBase64(value: string): string {
  try {
    const binary = atob(value);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  } catch (_error) {
    throw new JqEvaluateError(
      `${typeDescription(value)} is not valid base64 data`,
    );
  }
}

function formatTabularValue(value: unknown, mode: 'csv' | 'tsv'): string {
  if (typeOf(value) !== Type.array) {
    throw new JqEvaluateError(
      `${typeDescription(value)} cannot be ${mode}-formatted, only array`,
    );
  }

  return (value as unknown[])
    .map((cell) => {
      switch (typeOf(cell)) {
        case Type.null:
          return '';
        case Type.boolean:
          return jsonEncode(cell);
        case Type.number:
          return Number.isNaN(cell) ? '' : jsonEncode(cell);
        case Type.string:
          if (mode === 'csv') {
            return `"${(cell as string).replace(/"/g, '""')}"`;
          }
          return (cell as string)
            .replace(/\\/g, '\\\\')
            .replace(/\t/g, '\\t')
            .replace(/\r/g, '\\r')
            .replace(/\n/g, '\\n');
        default:
          throw new JqEvaluateError(
            `${typeDescription(cell)} is not valid in a ${mode} row`,
          );
      }
    })
    .join(mode === 'csv' ? ',' : '\t');
}

function formatShellValue(value: unknown): string {
  const values = typeOf(value) === Type.array ? (value as unknown[]) : [value];

  return values
    .map((entry) => {
      switch (typeOf(entry)) {
        case Type.null:
        case Type.boolean:
        case Type.number:
          return jsonEncode(entry);
        case Type.string:
          return `'${(entry as string).replace(/'/g, `'\\''`)}'`;
        default:
          throw new JqEvaluateError(
            `${typeDescription(entry)} can not be escaped for shell`,
          );
      }
    })
    .join(' ');
}

function formatterFor(name: string): ((value: unknown) => string) | undefined {
  const format = name.startsWith('@') ? name.slice(1) : name;
  // Formats the text form of the value, charged for its length first.
  const text = (encode: (text: string) => string) => (value: unknown) => {
    const input = toString(value);
    chargeFormat(format, input.length);
    return encode(input);
  };
  // Formats a row, charged for the strings in it first.
  const row = (encode: (value: unknown) => string) => (value: unknown) => {
    chargeFormat(format, ...rowCharacters(value));
    return encode(value);
  };
  switch (format) {
    case 'text':
      return (value) => toString(value);
    case 'json':
      return (value) => jsonEncode(value);
    case 'html':
      return text(escapeHtml);
    case 'uri':
      return text(percentEncode);
    case 'urid':
      return text(percentDecode);
    case 'csv':
      return row((value) => formatTabularValue(value, 'csv'));
    case 'tsv':
      return row((value) => formatTabularValue(value, 'tsv'));
    case 'sh':
      return row(formatShellValue);
    case 'base64':
      return text(encodeBase64);
    case 'base64d':
      return text(decodeBase64);
    default:
      return undefined;
  }
}

export function applyNamedFormat(name: string, value: unknown): string {
  const formatter = formatterFor(name);
  if (!formatter) {
    throw new JqEvaluateError(`${name} is not a valid format`);
  }
  return formatter(value);
}

export function applyFormat(format: FormatAst | undefined, value: unknown) {
  if (format === undefined) return toString(value);
  const formatter = formatterFor(format.name);
  if (!formatter) throw notDefinedError(format.name);
  return formatter(value);
}
