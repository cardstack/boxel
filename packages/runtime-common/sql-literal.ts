import type { DBAdapter } from './db.ts';

// Renders `value` as a SQL text literal, for the rare place a statement needs
// text that a bound parameter cannot carry. Prefer a bound parameter wherever
// one fits: this exists so that the remaining places quote rather than splice.
//
// Each single quote is doubled. On Postgres a value holding a backslash becomes
// an escape string (`E'…'`) with each backslash doubled, which reads the same
// whether or not `standard_conforming_strings` is on, as `quote_literal` does.
// SQLite gives a backslash no meaning inside a literal, so only the quotes are
// doubled there. A NUL character is refused, since Postgres text cannot hold
// one.
export function sqlTextLiteral(
  value: string,
  dialect: DBAdapter['kind'],
): string {
  if (typeof value !== 'string') {
    throw new Error(`a SQL text literal must be a string, not ${typeof value}`);
  }
  if (value.includes('\0')) {
    throw new Error('a SQL text literal cannot hold a NUL character');
  }
  let quoted = value.replace(/'/g, "''");
  if (dialect === 'pg' && value.includes('\\')) {
    return `E'${quoted.replace(/\\/g, '\\\\')}'`;
  }
  return `'${quoted}'`;
}
