// `value` as one word of a shell command a message suggests: as it is when
// it holds nothing a shell reads specially, otherwise double-quoted with the
// characters a shell still reads there escaped.
export function shellWord(value: string): string {
  if (/^[\w@%+=:,./-]+$/.test(value)) {
    return value;
  }
  return `"${value.replace(/(["\\$`])/g, '\\$1')}"`;
}
