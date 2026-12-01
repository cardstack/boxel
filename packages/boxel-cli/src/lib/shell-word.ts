// `value` as one word of a shell command a message suggests: as it is when
// it holds nothing a shell reads specially, otherwise single-quoted, which a
// shell reads literally (history expansion's `!` included), with each `'`
// inside closed, escaped and reopened.
export function shellWord(value: string): string {
  if (/^[\w@%+=:,./-]+$/.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
