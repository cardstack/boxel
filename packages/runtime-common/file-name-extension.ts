import { lastSegmentOfIdentifier } from './realm-identifiers.ts';

// The extension of a file's last path segment as the FileDef tables key on it:
// lowercase with the leading dot, or '' for none. A leading dot alone
// (`.gitignore`) names a file, not an extension.
export function extensionOfName(name: string): string {
  let dot = name.lastIndexOf('.');
  return dot <= 0 ? '' : name.slice(dot).toLowerCase();
}

// A file name without the extension `extensionOfName` reads from it.
export function nameWithoutExtension(name: string): string {
  let dot = name.lastIndexOf('.');
  return dot <= 0 ? name : name.slice(0, dot);
}

// The extension of an identifier's last path segment, in either form, as
// `extensionOfName` spells it. An identifier that ends in a slash names a
// directory, so it has no extension.
export function extensionOfIdentifier(identifier: string): string {
  let path = identifier.split(/[?#]/, 1)[0];
  return path.endsWith('/')
    ? ''
    : extensionOfName(lastSegmentOfIdentifier(path));
}
